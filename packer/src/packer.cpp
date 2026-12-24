#include "packer.hpp"
#include "bloom.hpp"
#include "format.hpp"
#include "vcf_reader.hpp"

#include <algorithm>
#include <chrono>
#include <cmath>
#include <condition_variable>
#include <cstdio>
#include <cstring>
#include <deque>
#include <fstream>
#include <iomanip>
#include <iostream>
#include <memory>
#include <mutex>
#include <sstream>
#include <stdexcept>
#include <sys/stat.h>
#include <thread>
#include <vector>

#include "openzl/codecs/zl_ace.h"
#include "openzl/codecs/zl_concat.h"
#include "openzl/codecs/zl_constant.h"
#include "openzl/codecs/zl_conversion.h"
#include "openzl/codecs/zl_delta.h"
#include "openzl/codecs/zl_entropy.h"
#include "openzl/codecs/zl_float_deconstruct.h"
#include "openzl/codecs/zl_generic.h"
#include "openzl/codecs/zl_tokenize.h"
#include "openzl/codecs/zl_transpose.h"
#include "openzl/codecs/zl_zstd.h"
#include "openzl/cpp/CCtx.hpp"
#include "openzl/cpp/Compressor.hpp"
#include "openzl/cpp/Input.hpp"
#include "openzl/zl_compress.h"
#include "openzl/zl_decompress.h"
#include "openzl/zl_errors.h"
#include "openzl/zl_graphs.h"
#include "openzl/zl_version.h"
#include "tools/training/train.h"

namespace ozl_vcf {

namespace {

constexpr const char* kStreamNames[kNumStreams] = {
    "pos", "alleles", "qual_filter", "af", "id", "gt", "info", "gt_exc_fmt"
};

struct TrainedStreamProfile {
    std::string serialized_compressor;
    std::string description;
    size_t sample_raw_bytes = 0;
    size_t sample_comp_bytes = 0;
};

struct CompressedChunk {
    uint32_t chunk_index = 0;
    uint32_t start_pos = 0;
    uint32_t end_pos = 0;
    uint32_t num_variants = 0;
    uint64_t raw_sizes[kNumStreams] = {0};
    std::vector<uint8_t> frames[kNumStreams];
    ShardedSplitBlockBloom bloom;
};

static uint64_t get_file_size(const std::string& path) {
    struct stat st {};
    if (stat(path.c_str(), &st) == 0) {
        return static_cast<uint64_t>(st.st_size);
    }
    return 0;
}

static void init_compressor_defaults(openzl::Compressor& comp) {
    comp.setParameter(openzl::CParam::FormatVersion, ZL_MAX_FORMAT_VERSION);
}

static std::string build_zstd_compressor(int level) {
    openzl::Compressor comp;
    init_compressor_defaults(comp);
    ZL_GraphID g = ZL_Compressor_registerZstdGraph_withLevel(comp.get(), level);
    comp.selectStartingGraph(g);
    return comp.serialize();
}

static std::string build_af_tokenize_entropy_compressor(std::string& err) {
    try {
        openzl::Compressor comp;
        init_compressor_defaults(comp);
        ZL_Compressor* c = comp.get();
        ZL_GraphID sel_num = ZL_MAKE_GRAPH_ID(ZL_StandardGraphID_select_numeric);
        ZL_GraphID alpha_g = comp.buildStaticGraph(ZL_NODE_DELTA_INT, {sel_num});
        ZL_GraphID idx_g = comp.buildStaticGraph(ZL_NODE_CONVERT_NUM_TO_STRUCT_LE, {ZL_GRAPH_ENTROPY});
        auto tok_res = ZL_Compressor_buildTokenizeGraph(c, ZL_Type_numeric, true, alpha_g, idx_g);
        if (ZL_RES_isError(tok_res)) {
            err = "buildTokenizeGraph(entropy) failed";
            return {};
        }
        ZL_GraphID root = comp.buildStaticGraph(
                ZL_NODE_CONVERT_SERIAL_TO_NUM_LE32, {ZL_RES_value(tok_res)});
        comp.selectStartingGraph(root);
        return comp.serialize();
    } catch (const std::exception& e) {
        err = e.what();
        return {};
    }
}

static std::string build_pos_partition_bitpack_compressor(std::string& err) {
    try {
        openzl::Compressor comp;
        init_compressor_defaults(comp);
        ZL_GraphID pbp = ZL_MAKE_GRAPH_ID(ZL_StandardGraphID_partition_bitpack);
        ZL_GraphID delta_g = comp.buildStaticGraph(ZL_NODE_DELTA_INT, {pbp});
        ZL_GraphID root = comp.buildStaticGraph(ZL_NODE_CONVERT_SERIAL_TO_NUM_LE32, {delta_g});
        comp.selectStartingGraph(root);
        return comp.serialize();
    } catch (const std::exception& e) {
        err = e.what();
        return {};
    }
}

static std::string build_pos_delta_zstd_compressor(std::string& err) {
    try {
        openzl::Compressor comp;
        init_compressor_defaults(comp);
        ZL_GraphID zstd9 = ZL_Compressor_registerZstdGraph_withLevel(comp.get(), 9);
        ZL_GraphID ser_g = comp.buildStaticGraph(ZL_NODE_CONVERT_NUM_TO_SERIAL_LE, {zstd9});
        ZL_GraphID delta_g = comp.buildStaticGraph(ZL_NODE_DELTA_INT, {ser_g});
        ZL_GraphID root = comp.buildStaticGraph(ZL_NODE_CONVERT_SERIAL_TO_NUM_LE32, {delta_g});
        comp.selectStartingGraph(root);
        return comp.serialize();
    } catch (const std::exception& e) {
        err = e.what();
        return {};
    }
}

static std::vector<uint8_t> compress_with_compressor(
        openzl::CCtx& cctx,
        const openzl::Compressor& comp,
        const std::vector<uint8_t>& raw) {
    if (raw.empty()) return {};
    cctx.refCompressor(comp);
    cctx.setParameter(openzl::CParam::FormatVersion, ZL_MAX_FORMAT_VERSION);
    cctx.setParameter(openzl::CParam::PermissiveCompression, 1);
    std::string out = cctx.compressSerial(
            openzl::poly::string_view(reinterpret_cast<const char*>(raw.data()), raw.size()));
    return std::vector<uint8_t>(out.begin(), out.end());
}

static bool verify_decompress_roundtrip(
        const std::vector<uint8_t>& frame,
        const std::vector<uint8_t>& expected_raw,
        std::string& err) {
    if (expected_raw.empty()) return frame.empty();
    ZL_Report dsize_r = ZL_getDecompressedSize(frame.data(), frame.size());
    if (ZL_isError(dsize_r)) {
        err = "ZL_getDecompressedSize failed";
        return false;
    }
    size_t dsize = ZL_validResult(dsize_r);
    if (dsize != expected_raw.size()) {
        err = "Decompressed size mismatch";
        return false;
    }
    std::vector<uint8_t> decoded(dsize);
    ZL_Report dec_r = ZL_decompress(decoded.data(), decoded.size(), frame.data(), frame.size());
    if (ZL_isError(dec_r)) {
        err = "ZL_decompress failed";
        return false;
    }
    if (ZL_validResult(dec_r) != expected_raw.size() ||
        std::memcmp(decoded.data(), expected_raw.data(), expected_raw.size()) != 0) {
        err = "Round-trip payload mismatch";
        return false;
    }
    return true;
}

static bool evaluate_serialized_compressor(
        const std::string& serialized,
        const std::vector<const std::vector<uint8_t>*>& samples,
        size_t& total_comp_bytes,
        std::string& err) {
    openzl::Compressor comp;
    try {
        comp.deserialize(serialized);
    } catch (const std::exception& e) {
        err = e.what();
        return false;
    }
    openzl::CCtx cctx;
    total_comp_bytes = 0;
    for (size_t i = 0; i < samples.size(); ++i) {
        if (samples[i]->empty()) continue;
        try {
            auto frame = compress_with_compressor(cctx, comp, *samples[i]);
            if (i == 0 && !verify_decompress_roundtrip(frame, *samples[i], err)) {
                return false;
            }
            total_comp_bytes += frame.size();
        } catch (const std::exception& e) {
            err = e.what();
            return false;
        }
    }
    return true;
}

static TrainedStreamProfile train_stream_profile(
        size_t stream_idx,
        const std::vector<RawChunk>& train_chunks) {
    TrainedStreamProfile profile;
    std::vector<const std::vector<uint8_t>*> samples;
    samples.reserve(train_chunks.size());
    for (const auto& ch : train_chunks) {
        samples.push_back(&ch.streams[stream_idx]);
        profile.sample_raw_bytes += ch.streams[stream_idx].size();
    }

    if (profile.sample_raw_bytes == 0) {
        profile.serialized_compressor = build_zstd_compressor(6);
        profile.description = "empty";
        return profile;
    }

    size_t best_bytes = std::numeric_limits<size_t>::max();
    std::string best_serialized;
    std::string best_desc;

    auto try_candidate = [&](const std::string& ser, const std::string& desc) {
        if (ser.empty()) return;
        size_t comp_bytes = 0;
        std::string err;
        if (evaluate_serialized_compressor(ser, samples, comp_bytes, err)) {
            std::cerr << "  [stream " << stream_idx << " " << kStreamNames[stream_idx]
                      << "] candidate '" << desc << "': " << comp_bytes << " B ("
                      << std::fixed << std::setprecision(2)
                      << (static_cast<double>(profile.sample_raw_bytes) / std::max<size_t>(1, comp_bytes))
                      << "x)\n";
            if (comp_bytes < best_bytes) {
                best_bytes = comp_bytes;
                best_serialized = ser;
                best_desc = desc;
            }
        }
    };

    try_candidate(build_zstd_compressor(6), "zstd(6)");
    try_candidate(build_zstd_compressor(9), "zstd(9)");

    if (stream_idx == 0) {
        std::string err;
        try_candidate(build_pos_partition_bitpack_compressor(err), "openzl_delta+partition_bitpack");
        try_candidate(build_pos_delta_zstd_compressor(err), "openzl_delta+zstd(9)");
    } else if (stream_idx == 3) {
        std::string err;
        try_candidate(build_af_tokenize_entropy_compressor(err), "openzl_tokenize+entropy");
    } else if (stream_idx == 1 || stream_idx == 4 || stream_idx == 5 || stream_idx == 6 || stream_idx == 7) {
        try_candidate(build_zstd_compressor(15), "zstd(15)");
    }

    if (best_serialized.empty()) {
        throw std::runtime_error("No valid OpenZL compressor found for stream " + std::to_string(stream_idx));
    }

    profile.serialized_compressor = std::move(best_serialized);
    profile.description = std::move(best_desc);
    profile.sample_comp_bytes = best_bytes;
    return profile;
}

static void copy_file_to_stream(const std::string& src_path, std::ostream& dst) {
    std::ifstream in(src_path, std::ios::binary);
    if (!in) throw std::runtime_error("Failed to open temp section file: " + src_path);
    std::vector<char> buf(4 * 1024 * 1024);
    while (in) {
        in.read(buf.data(), static_cast<std::streamsize>(buf.size()));
        std::streamsize got = in.gcount();
        if (got > 0) dst.write(buf.data(), got);
    }
}

} // namespace

int run_pack(const PackOptions& opts) {
    using Clock = std::chrono::steady_clock;
    const auto t_start = Clock::now();

    VcfReader reader;
    std::string err;
    if (!reader.open(opts.input_path, err)) {
        std::cerr << "Error: " << err << "\n";
        return 1;
    }

    const uint32_t bloom_shards = std::max<uint32_t>(1U, opts.bloom_shards);
    const uint32_t total_blocks_per_chunk = std::max<uint32_t>(
            bloom_shards, (opts.chunk_size * opts.bloom_bits_per_variant + 255U) / 256U);
    const uint32_t blocks_per_shard = std::max<uint32_t>(
            1U, (total_blocks_per_chunk + bloom_shards - 1U) / bloom_shards);

    std::cerr << "Opened " << opts.input_path << " (" << reader.num_samples()
              << " samples, chunk_size=" << opts.chunk_size
              << ", info=" << (opts.include_info ? "on" : "off")
              << ", bloom_shards=" << bloom_shards
              << ", blocks/chunk/shard=" << blocks_per_shard << ")\n";

    // Phase 1: Read training sample chunks
    std::vector<RawChunk> buffered_chunks;
    buffered_chunks.reserve(opts.train_chunks);
    uint32_t next_chunk_idx = 0;

    while (buffered_chunks.size() < opts.train_chunks) {
        RawChunk ch;
        if (!reader.read_chunk(opts.chunk_size, bloom_shards, blocks_per_shard, opts.include_info, ch, err)) {
            break;
        }
        ch.chunk_index = next_chunk_idx++;
        buffered_chunks.push_back(std::move(ch));
    }

    if (buffered_chunks.empty()) {
        std::cerr << "Error: VCF contained 0 variants.\n";
        return 1;
    }

    // Phase 2: Select optimal OpenZL stream profiles
    const auto t_train_start = Clock::now();
    TrainedStreamProfile profiles[kNumStreams];
    for (size_t s = 0; s < kNumStreams; ++s) {
        profiles[s] = train_stream_profile(s, buffered_chunks);
    }
    const double train_secs = std::chrono::duration<double>(Clock::now() - t_train_start).count();

    // Phase 3: Open 4 temp section files for section-major layout
    // SecA: [S0, S1, S2, S3] | SecB: [S4] | SecC: [S6] | SecD: [S5, S7]
    const std::string sec_paths[4] = {
        opts.output_path + ".secA.tmp",
        opts.output_path + ".secB.tmp",
        opts.output_path + ".secC.tmp",
        opts.output_path + ".secD.tmp",
    };
    std::ofstream sec_out[4];
    for (int i = 0; i < 4; ++i) {
        sec_out[i].open(sec_paths[i], std::ios::binary | std::ios::trunc);
        if (!sec_out[i]) {
            std::cerr << "Error: cannot create temp file " << sec_paths[i] << "\n";
            return 1;
        }
    }
    uint64_t sec_pos[4] = {0, 0, 0, 0};

    // Phase 4: Parallel chunk compression pipeline
    const auto t_encode_start = Clock::now();
    const uint32_t num_workers = std::max<uint32_t>(1U, opts.threads);
    const size_t max_queue = num_workers * 2;

    std::mutex in_mtx;
    std::condition_variable in_cv;
    std::deque<RawChunk> in_queue;
    bool reader_done = false;

    std::mutex out_mtx;
    std::condition_variable out_cv;
    std::vector<std::unique_ptr<CompressedChunk>> completed_slots;
    std::exception_ptr worker_err = nullptr;

    std::vector<std::thread> workers;
    workers.reserve(num_workers);
    for (uint32_t w = 0; w < num_workers; ++w) {
        workers.emplace_back([&]() {
            try {
                openzl::Compressor local_comps[kNumStreams];
                for (size_t s = 0; s < kNumStreams; ++s) {
                    local_comps[s].deserialize(profiles[s].serialized_compressor);
                }
                openzl::CCtx cctx;

                while (true) {
                    RawChunk job;
                    {
                        std::unique_lock<std::mutex> lk(in_mtx);
                        in_cv.wait(lk, [&]() { return !in_queue.empty() || reader_done; });
                        if (in_queue.empty()) break;
                        job = std::move(in_queue.front());
                        in_queue.pop_front();
                    }
                    in_cv.notify_all();

                    auto cc = std::make_unique<CompressedChunk>();
                    cc->chunk_index = job.chunk_index;
                    cc->start_pos = job.start_pos;
                    cc->end_pos = job.end_pos;
                    cc->num_variants = job.num_variants;
                    cc->bloom = std::move(job.bloom);

                    for (size_t s = 0; s < kNumStreams; ++s) {
                        cc->raw_sizes[s] = job.streams[s].size();
                        cc->frames[s] = compress_with_compressor(cctx, local_comps[s], job.streams[s]);
                    }

                    {
                        std::lock_guard<std::mutex> lk(out_mtx);
                        if (cc->chunk_index >= completed_slots.size()) {
                            completed_slots.resize(cc->chunk_index + 1);
                        }
                        completed_slots[cc->chunk_index] = std::move(cc);
                    }
                    out_cv.notify_one();
                }
            } catch (...) {
                std::lock_guard<std::mutex> lk(out_mtx);
                if (!worker_err) worker_err = std::current_exception();
                out_cv.notify_all();
            }
        });
    }

    // Per-chunk relative offsets inside their respective sections
    struct RelChunkEntry {
        uint32_t start_pos = 0;
        uint32_t end_pos = 0;
        uint32_t num_variants = 0;
        uint64_t rel_offsets[kNumStreams] = {0};
        uint32_t lengths[kNumStreams] = {0};
    };
    std::vector<RelChunkEntry> rel_entries;
    std::vector<std::vector<uint8_t>> bloom_shards_raw(bloom_shards);
    uint64_t total_variants = 0;
    uint64_t stream_raw_totals[kNumStreams] = {0};
    uint64_t stream_comp_totals[kNumStreams] = {0};

    struct DecodeSample {
        std::vector<uint8_t> frames[kNumStreams];
        size_t raw_sizes[kNumStreams] = {0};
    };
    std::vector<DecodeSample> decode_samples;

    uint32_t expected_next_write = 0;
    bool all_jobs_submitted = false;
    uint32_t total_submitted = 0;

    // Stream index -> section index (0=SecA, 1=SecB, 2=SecC, 3=SecD)
    auto stream_to_sec = [](size_t s) -> int {
        if (s <= 3) return 0; // SecA: POS, ALLELES, QUAL/FILTER, AF
        if (s == 4) return 1; // SecB: ID
        if (s == 6) return 2; // SecC: INFO
        return 3;             // SecD: GT (5), GT_EXC+FMT (7)
    };
    // Write order within each section so streams within a section are contiguous
    constexpr size_t kWriteOrder[kNumStreams] = {0, 1, 2, 3, 4, 6, 5, 7};

    std::thread writer_thread([&]() {
        while (true) {
            std::unique_ptr<CompressedChunk> cc;
            {
                std::unique_lock<std::mutex> lk(out_mtx);
                out_cv.wait(lk, [&]() {
                    if (worker_err) return true;
                    if (expected_next_write < completed_slots.size() &&
                        completed_slots[expected_next_write] != nullptr) {
                        return true;
                    }
                    return all_jobs_submitted && expected_next_write >= total_submitted;
                });
                if (worker_err) break;
                if (expected_next_write >= completed_slots.size() ||
                    completed_slots[expected_next_write] == nullptr) {
                    if (all_jobs_submitted && expected_next_write >= total_submitted) break;
                    continue;
                }
                cc = std::move(completed_slots[expected_next_write]);
            }

            RelChunkEntry re;
            re.start_pos = cc->start_pos;
            re.end_pos = cc->end_pos;
            re.num_variants = cc->num_variants;
            total_variants += cc->num_variants;

            bool save_sample = (decode_samples.size() < 5 && (expected_next_write % 20 == 0));
            DecodeSample ds;

            for (size_t s : kWriteOrder) {
                int sec = stream_to_sec(s);
                re.rel_offsets[s] = sec_pos[sec];
                re.lengths[s] = static_cast<uint32_t>(cc->frames[s].size());
                stream_raw_totals[s] += cc->raw_sizes[s];
                stream_comp_totals[s] += cc->frames[s].size();

                if (!cc->frames[s].empty()) {
                    sec_out[sec].write(reinterpret_cast<const char*>(cc->frames[s].data()),
                                       static_cast<std::streamsize>(cc->frames[s].size()));
                    sec_pos[sec] += cc->frames[s].size();
                }

                if (save_sample) {
                    ds.frames[s] = std::move(cc->frames[s]);
                    ds.raw_sizes[s] = cc->raw_sizes[s];
                }
            }
            if (save_sample) {
                decode_samples.push_back(std::move(ds));
            }

            rel_entries.push_back(re);
            const size_t sb_len = cc->bloom.shard_byte_size();
            for (uint32_t sh = 0; sh < bloom_shards; ++sh) {
                const uint8_t* ptr = cc->bloom.shard_bytes(sh);
                bloom_shards_raw[sh].insert(bloom_shards_raw[sh].end(), ptr, ptr + sb_len);
            }

            ++expected_next_write;
            if (expected_next_write % 50 == 0) {
                uint64_t sum_mb = (sec_pos[0] + sec_pos[1] + sec_pos[2] + sec_pos[3]) / (1024 * 1024);
                std::cerr << "  Packed " << expected_next_write << " chunks ("
                          << total_variants << " variants, " << sum_mb << " MB)...\n";
            }
        }
    });

    auto submit_chunk = [&](RawChunk&& ch) {
        std::unique_lock<std::mutex> lk(in_mtx);
        in_cv.wait(lk, [&]() { return in_queue.size() < max_queue; });
        in_queue.push_back(std::move(ch));
        ++total_submitted;
        lk.unlock();
        in_cv.notify_one();
    };

    for (auto& ch : buffered_chunks) {
        submit_chunk(std::move(ch));
    }
    buffered_chunks.clear();

    while (true) {
        RawChunk ch;
        if (!reader.read_chunk(opts.chunk_size, bloom_shards, blocks_per_shard, opts.include_info, ch, err)) {
            break;
        }
        ch.chunk_index = next_chunk_idx++;
        submit_chunk(std::move(ch));
    }

    const auto final_filter_vocab = reader.filter_vocab();
    const auto final_sample_names = reader.sample_names();
    const std::string final_contig = reader.contig();
    const uint32_t final_num_samples = reader.num_samples();
    const uint32_t final_gt_row_bytes = reader.gt_row_bytes();
    const uint32_t final_meta_lines = reader.meta_lines_count();
    reader.close();

    {
        std::lock_guard<std::mutex> lk(in_mtx);
        reader_done = true;
    }
    in_cv.notify_all();
    for (auto& t : workers) t.join();

    {
        std::lock_guard<std::mutex> lk(out_mtx);
        all_jobs_submitted = true;
    }
    out_cv.notify_all();
    writer_thread.join();

    for (int i = 0; i < 4; ++i) {
        sec_out[i].flush();
        sec_out[i].close();
    }

    if (worker_err) {
        for (int i = 0; i < 4; ++i) std::remove(sec_paths[i].c_str());
        try {
            std::rethrow_exception(worker_err);
        } catch (const std::exception& e) {
            std::cerr << "Worker error: " << e.what() << "\n";
            return 1;
        }
    }

    const double encode_secs = std::chrono::duration<double>(Clock::now() - t_encode_start).count();

    // Phase 5: Compress each of the 16 Bloom shards independently with OpenZL
    std::vector<std::vector<uint8_t>> bloom_shards_stored(bloom_shards);
    uint64_t bloom_raw_total = 0;
    uint64_t bloom_stored_total = 0;
    uint16_t final_flags = kFlagSectionMajor | kFlagBloomCompressed;
    if (opts.include_info) final_flags |= kFlagHasInfo;
    {
        openzl::Compressor bcomp;
        bcomp.deserialize(build_zstd_compressor(6));
        openzl::CCtx bcctx;
        for (uint32_t sh = 0; sh < bloom_shards; ++sh) {
            bloom_raw_total += bloom_shards_raw[sh].size();
            auto frame = compress_with_compressor(bcctx, bcomp, bloom_shards_raw[sh]);
            bloom_shards_stored[sh] = std::move(frame);
            bloom_stored_total += bloom_shards_stored[sh].size();
        }
    }

    // Phase 6: Assemble final section-major .vcf.ozl v0.2 file
    ContainerHeaderV2 hdr;
    hdr.contig = final_contig;
    hdr.num_samples = final_num_samples;
    hdr.sample_names = final_sample_names;
    hdr.filter_vocab = final_filter_vocab;
    hdr.chunk_variants = opts.chunk_size;
    hdr.num_chunks = static_cast<uint32_t>(rel_entries.size());
    hdr.gt_row_bytes = final_gt_row_bytes;
    hdr.has_info = opts.include_info;
    hdr.bloom_shards = bloom_shards;
    hdr.bloom_blocks_per_chunk_per_shard = blocks_per_shard;
    hdr.bloom_shard_offsets.assign(bloom_shards, 0);
    hdr.bloom_shard_lengths.assign(bloom_shards, 0);
    hdr.vcf_meta_lines_count = final_meta_lines;

    // Reserve fixed header size with generous headroom for final offsets
    const uint32_t reserved_header_len = static_cast<uint32_t>(hdr.to_json().size() + 1024);

    uint64_t sec_base[4];
    sec_base[0] = 16ULL + reserved_header_len;
    sec_base[1] = sec_base[0] + sec_pos[0];
    sec_base[2] = sec_base[1] + sec_pos[1];
    sec_base[3] = sec_base[2] + sec_pos[2];

    const uint64_t index_offset = sec_base[3] + sec_pos[3];
    const uint32_t index_len = static_cast<uint32_t>(rel_entries.size() * kChunkIndexEntryBytes);
    uint64_t bloom_cursor = index_offset + index_len;

    for (uint32_t sh = 0; sh < bloom_shards; ++sh) {
        hdr.bloom_shard_offsets[sh] = bloom_cursor;
        hdr.bloom_shard_lengths[sh] = static_cast<uint32_t>(bloom_shards_stored[sh].size());
        bloom_cursor += bloom_shards_stored[sh].size();
    }
    hdr.index_offset = index_offset;
    hdr.index_len = index_len;

    std::string final_json = hdr.to_json(reserved_header_len);
    if (final_json.size() != reserved_header_len) {
        std::cerr << "Error: final JSON header exceeded reserved size\n";
        for (int i = 0; i < 4; ++i) std::remove(sec_paths[i].c_str());
        return 1;
    }

    std::vector<uint8_t> index_buf;
    index_buf.reserve(index_len);
    for (const auto& re : rel_entries) {
        ChunkIndexEntry e;
        e.start_pos = re.start_pos;
        e.end_pos = re.end_pos;
        e.num_variants = re.num_variants;
        for (size_t s = 0; s < kNumStreams; ++s) {
            int sec = stream_to_sec(s);
            e.stream_offsets[s] = sec_base[sec] + re.rel_offsets[s];
            e.stream_lengths[s] = re.lengths[s];
        }
        serialize_chunk_index_entry(index_buf, e);
    }

    std::ofstream final_out(opts.output_path, std::ios::binary | std::ios::trunc);
    if (!final_out) {
        std::cerr << "Error: cannot open output file " << opts.output_path << "\n";
        for (int i = 0; i < 4; ++i) std::remove(sec_paths[i].c_str());
        return 1;
    }

    std::vector<uint8_t> preamble;
    preamble.insert(preamble.end(), kMagicV2, kMagicV2 + 8);
    write_u16_le(preamble, kFormatVersionV2);
    write_u16_le(preamble, final_flags);
    write_u32_le(preamble, reserved_header_len);

    final_out.write(reinterpret_cast<const char*>(preamble.data()), static_cast<std::streamsize>(preamble.size()));
    final_out.write(final_json.data(), static_cast<std::streamsize>(final_json.size()));
    for (int i = 0; i < 4; ++i) {
        copy_file_to_stream(sec_paths[i], final_out);
        std::remove(sec_paths[i].c_str());
    }
    final_out.write(reinterpret_cast<const char*>(index_buf.data()), static_cast<std::streamsize>(index_buf.size()));
    for (uint32_t sh = 0; sh < bloom_shards; ++sh) {
        final_out.write(reinterpret_cast<const char*>(bloom_shards_stored[sh].data()),
                        static_cast<std::streamsize>(bloom_shards_stored[sh].size()));
    }
    final_out.flush();
    final_out.close();

    // Phase 7: Measure decode MB/s on sampled chunks
    uint64_t sample_decoded_bytes = 0;
    const auto t_dec_start = Clock::now();
    ZL_DCtx* dctx = ZL_DCtx_create();
    std::vector<uint8_t> dec_buf;
    for (const auto& ds : decode_samples) {
        for (size_t s = 0; s < kNumStreams; ++s) {
            if (ds.frames[s].empty()) continue;
            if (dec_buf.size() < ds.raw_sizes[s]) dec_buf.resize(ds.raw_sizes[s]);
            ZL_Report r = ZL_DCtx_decompress(
                    dctx, dec_buf.data(), dec_buf.size(),
                    ds.frames[s].data(), ds.frames[s].size());
            if (ZL_isError(r)) {
                std::cerr << "Decode benchmark error on stream " << s << "\n";
                ZL_DCtx_free(dctx);
                return 1;
            }
            sample_decoded_bytes += ZL_validResult(r);
        }
    }
    ZL_DCtx_free(dctx);
    const double decode_secs = std::chrono::duration<double>(Clock::now() - t_dec_start).count();

    uint64_t total_raw_bytes = 0;
    for (size_t s = 0; s < kNumStreams; ++s) total_raw_bytes += stream_raw_totals[s];

    const uint64_t input_bytes = get_file_size(opts.input_path);
    const uint64_t output_bytes = bloom_cursor;
    const double total_secs = std::chrono::duration<double>(Clock::now() - t_start).count();
    const double encode_mb_s = (static_cast<double>(total_raw_bytes) / (1024.0 * 1024.0)) /
                               std::max(1e-6, encode_secs);
    const double decode_mb_s = (static_cast<double>(sample_decoded_bytes) / (1024.0 * 1024.0)) /
                               std::max(1e-6, decode_secs);

    std::ostringstream js;
    js << std::fixed << std::setprecision(2);
    js << "{\n"
       << "  \"format_version\": 2,\n"
       << "  \"layout\": \"section-major\",\n"
       << "  \"input_path\": \"" << json_escape(opts.input_path) << "\",\n"
       << "  \"output_path\": \"" << json_escape(opts.output_path) << "\",\n"
       << "  \"contig\": \"" << json_escape(hdr.contig) << "\",\n"
       << "  \"num_samples\": " << hdr.num_samples << ",\n"
       << "  \"num_variants\": " << total_variants << ",\n"
       << "  \"chunk_variants\": " << hdr.chunk_variants << ",\n"
       << "  \"num_chunks\": " << hdr.num_chunks << ",\n"
       << "  \"has_info\": " << (opts.include_info ? "true" : "false") << ",\n"
       << "  \"filter_vocab_size\": " << hdr.filter_vocab.size() << ",\n"
       << "  \"input_bgzip_bytes\": " << input_bytes << ",\n"
       << "  \"output_ozl_bytes\": " << output_bytes << ",\n"
       << "  \"ratio_vs_bgzip\": "
       << (output_bytes > 0 ? static_cast<double>(input_bytes) / static_cast<double>(output_bytes) : 0.0)
       << ",\n"
       << "  \"section_bytes\": {\"secA_site_af\": " << sec_pos[0]
       << ", \"secB_id\": " << sec_pos[1]
       << ", \"secC_info\": " << sec_pos[2]
       << ", \"secD_gt\": " << sec_pos[3] << "},\n"
       << "  \"index_bytes\": " << index_buf.size() << ",\n"
       << "  \"bloom_shards\": " << bloom_shards << ",\n"
       << "  \"bloom_raw_bytes\": " << bloom_raw_total << ",\n"
       << "  \"bloom_stored_bytes\": " << bloom_stored_total << ",\n"
       << "  \"train_secs\": " << train_secs << ",\n"
       << "  \"encode_secs\": " << encode_secs << ",\n"
       << "  \"total_secs\": " << total_secs << ",\n"
       << "  \"encode_mb_s\": " << encode_mb_s << ",\n"
       << "  \"decode_mb_s\": " << decode_mb_s << ",\n"
       << "  \"streams\": [\n";
    for (size_t s = 0; s < kNumStreams; ++s) {
        double ratio = stream_comp_totals[s] > 0
                           ? static_cast<double>(stream_raw_totals[s]) / static_cast<double>(stream_comp_totals[s])
                           : 0.0;
        js << "    {\"index\": " << s
           << ", \"name\": \"" << kStreamNames[s] << "\""
           << ", \"profile\": \"" << json_escape(profiles[s].description) << "\""
           << ", \"raw_bytes\": " << stream_raw_totals[s]
           << ", \"compressed_bytes\": " << stream_comp_totals[s]
           << ", \"ratio\": " << ratio
           << "}" << (s + 1 < kNumStreams ? "," : "") << "\n";
    }
    js << "  ]\n}\n";

    std::string report = js.str();
    std::cout << report;

    if (!opts.benchmark_json_path.empty()) {
        std::ofstream bf(opts.benchmark_json_path);
        bf << report;
    }

    return 0;
}

} // namespace ozl_vcf
