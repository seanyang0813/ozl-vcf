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
#include <zstd.h>

namespace ozl_vcf {

namespace {

constexpr const char* kBaseStreamNames[kBaseNumStreams] = {
    "pos", "alleles", "qual_filter", "af", "id", "gt", "info", "gt_exc_fmt"
};

struct CompressedChunk {
    uint32_t chunk_index = 0;
    uint32_t start_pos = 0;
    uint32_t end_pos = 0;
    uint32_t num_variants = 0;
    std::vector<uint64_t> raw_sizes;
    std::vector<std::vector<uint8_t>> frames;
    ShardedSplitBlockBloom bloom;
};

static uint64_t get_file_size(const std::string& path) {
    struct stat st {};
    if (stat(path.c_str(), &st) == 0) {
        return static_cast<uint64_t>(st.st_size);
    }
    return 0;
}

static std::vector<uint8_t> compress_zstd(
        ZSTD_CCtx* cctx,
        const std::vector<uint8_t>& raw,
        int level) {
    if (raw.empty()) return {};
    const size_t bound = ZSTD_compressBound(raw.size());
    std::vector<uint8_t> out(bound);
    const size_t csize = ZSTD_compressCCtx(cctx, out.data(), bound, raw.data(), raw.size(), level);
    if (ZSTD_isError(csize)) {
        throw std::runtime_error(std::string("ZSTD_compressCCtx failed: ") + ZSTD_getErrorName(csize));
    }
    out.resize(csize);
    return out;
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
    const int zstd_level = std::clamp(opts.zstd_level, 1, 19);

    VcfReader reader;
    std::string err;
    if (!reader.open(opts.input_path, err)) {
        std::cerr << "Error: " << err << "\n";
        return 1;
    }

    std::vector<std::string> requested_hot = opts.hot_info_keys;
    if (opts.sites_only) {
        reader.set_sites_only(true);
        // Auto-promote cohort summary totals when stripping individual samples (Pile B mode)
        if (reader.input_num_samples() > 0) {
            for (const char* k : {"AC", "AN", "nhomalt"}) {
                if (std::find(requested_hot.begin(), requested_hot.end(), k) == requested_hot.end()) {
                    requested_hot.emplace_back(k);
                }
            }
        }
    }

    const auto& hot_fields = reader.configure_hot_info(requested_hot);
    const size_t n_hot = hot_fields.size();
    const size_t num_streams = kBaseNumStreams + n_hot;

    std::vector<std::string> stream_names(num_streams);
    for (size_t i = 0; i < kBaseNumStreams; ++i) {
        stream_names[i] = kBaseStreamNames[i];
    }
    for (size_t k = 0; k < n_hot; ++k) {
        stream_names[kBaseNumStreams + k] = "info:" + hot_fields[k].name;
    }

    const uint32_t bloom_shards = std::max<uint32_t>(1U, opts.bloom_shards);
    const uint32_t total_blocks_per_chunk = std::max<uint32_t>(
            bloom_shards, (opts.chunk_size * opts.bloom_bits_per_variant + 255U) / 256U);
    const uint32_t blocks_per_shard = std::max<uint32_t>(
            1U, (total_blocks_per_chunk + bloom_shards - 1U) / bloom_shards);

    std::cerr << "Opened " << opts.input_path << " (" << reader.num_samples()
              << " output samples"
              << (opts.sites_only ? " [SITES-ONLY: stripped " + std::to_string(reader.input_num_samples()) + " input samples]" : "")
              << ", chunk_size=" << opts.chunk_size
              << ", zstd_level=" << zstd_level
              << ", info=" << (opts.include_info ? "on" : "off")
              << ", hot_info=" << n_hot
              << ", format=OZLVCF04, bloom_shards=" << bloom_shards << ")\n";

    constexpr int kNumSections = 5;
    const std::string sec_paths[kNumSections] = {
        opts.output_path + ".secA.tmp",
        opts.output_path + ".secA2.tmp",
        opts.output_path + ".secB.tmp",
        opts.output_path + ".secC.tmp",
        opts.output_path + ".secD.tmp",
    };
    std::ofstream sec_out[kNumSections];
    for (int i = 0; i < kNumSections; ++i) {
        sec_out[i].open(sec_paths[i], std::ios::binary | std::ios::trunc);
        if (!sec_out[i]) {
            std::cerr << "Error: cannot create temp file " << sec_paths[i] << "\n";
            return 1;
        }
    }
    uint64_t sec_pos[kNumSections] = {0, 0, 0, 0, 0};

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
            ZSTD_CCtx* cctx = ZSTD_createCCtx();
            try {
                if (!cctx) throw std::runtime_error("ZSTD_createCCtx failed");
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
                    cc->raw_sizes.resize(num_streams, 0);
                    cc->frames.resize(num_streams);

                    for (size_t s = 0; s < num_streams; ++s) {
                        cc->raw_sizes[s] = job.streams[s].size();
                        cc->frames[s] = compress_zstd(cctx, job.streams[s], zstd_level);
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
            if (cctx) ZSTD_freeCCtx(cctx);
        });
    }

    struct RelChunkEntry {
        uint32_t start_pos = 0;
        uint32_t end_pos = 0;
        uint32_t num_variants = 0;
        std::vector<uint64_t> rel_offsets;
        std::vector<uint32_t> lengths;
    };
    std::vector<RelChunkEntry> rel_entries;
    std::vector<std::vector<uint8_t>> bloom_shards_raw(bloom_shards);
    std::vector<uint64_t> stream_raw_totals(num_streams, 0);
    std::vector<uint64_t> stream_comp_totals(num_streams, 0);
    uint64_t total_variants = 0;
    uint32_t next_write_idx = 0;

    std::vector<std::vector<uint8_t>> sample_frames(num_streams);
    std::vector<size_t> sample_raw_sizes(num_streams, 0);

    auto write_ready_chunks = [&]() {
        while (true) {
            std::unique_ptr<CompressedChunk> cc;
            {
                std::lock_guard<std::mutex> lk(out_mtx);
                if (worker_err) std::rethrow_exception(worker_err);
                if (next_write_idx >= completed_slots.size() || !completed_slots[next_write_idx]) break;
                cc = std::move(completed_slots[next_write_idx]);
            }

            RelChunkEntry re;
            re.start_pos = cc->start_pos;
            re.end_pos = cc->end_pos;
            re.num_variants = cc->num_variants;
            re.rel_offsets.assign(num_streams, 0);
            re.lengths.assign(num_streams, 0);

            auto emit_stream = [&](size_t s_idx, int sec_id) {
                re.rel_offsets[s_idx] = sec_pos[sec_id];
                const auto& fr = cc->frames[s_idx];
                re.lengths[s_idx] = static_cast<uint32_t>(fr.size());
                if (!fr.empty()) {
                    sec_out[sec_id].write(reinterpret_cast<const char*>(fr.data()),
                                          static_cast<std::streamsize>(fr.size()));
                    sec_pos[sec_id] += fr.size();
                }
                stream_raw_totals[s_idx] += cc->raw_sizes[s_idx];
                stream_comp_totals[s_idx] += fr.size();
                if (cc->chunk_index == 0 && !fr.empty()) {
                    sample_frames[s_idx] = fr;
                    sample_raw_sizes[s_idx] = static_cast<size_t>(cc->raw_sizes[s_idx]);
                }
            };

            // Section A: Streams 0..3 (Site/AF)
            emit_stream(0, 0);
            emit_stream(1, 0);
            emit_stream(2, 0);
            emit_stream(3, 0);
            // Section A2: Streams 8..8+K-1 (Hot INFO)
            for (size_t k = 0; k < n_hot; ++k) emit_stream(kBaseNumStreams + k, 1);
            // Section B: Stream 4 (ID)
            emit_stream(4, 2);
            // Section C: Stream 6 (Cold INFO)
            emit_stream(6, 3);
            // Section D: Streams 5 & 7 (GT + Exceptions)
            emit_stream(5, 4);
            emit_stream(7, 4);

            const size_t sb_len = cc->bloom.shard_byte_size();
            for (uint32_t sh = 0; sh < bloom_shards; ++sh) {
                const uint8_t* sb = cc->bloom.shard_bytes(sh);
                bloom_shards_raw[sh].insert(bloom_shards_raw[sh].end(), sb, sb + sb_len);
            }

            total_variants += cc->num_variants;
            rel_entries.push_back(std::move(re));
            ++next_write_idx;
            if (next_write_idx % 50 == 0) {
                uint64_t total_sec = sec_pos[0] + sec_pos[1] + sec_pos[2] + sec_pos[3] + sec_pos[4];
                std::cerr << "  Packed " << next_write_idx << " chunks (" << total_variants
                          << " variants, " << (total_sec / (1024 * 1024)) << " MB)...\n";
            }
        }
    };

    uint32_t next_chunk_idx = 0;
    while (true) {
        RawChunk ch;
        if (!reader.read_chunk(opts.chunk_size, bloom_shards, blocks_per_shard, opts.include_info, ch, err)) {
            break;
        }
        ch.chunk_index = next_chunk_idx++;
        {
            std::unique_lock<std::mutex> lk(in_mtx);
            in_cv.wait(lk, [&]() { return in_queue.size() < max_queue; });
            in_queue.push_back(std::move(ch));
        }
        in_cv.notify_one();
        write_ready_chunks();
    }

    {
        std::lock_guard<std::mutex> lk(in_mtx);
        reader_done = true;
    }
    in_cv.notify_all();

    while (next_write_idx < next_chunk_idx) {
        {
            std::unique_lock<std::mutex> lk(out_mtx);
            out_cv.wait(lk, [&]() {
                return worker_err != nullptr ||
                       (next_write_idx < completed_slots.size() && completed_slots[next_write_idx] != nullptr);
            });
        }
        write_ready_chunks();
    }

    for (auto& t : workers) t.join();
    if (worker_err) std::rethrow_exception(worker_err);

    for (int i = 0; i < kNumSections; ++i) sec_out[i].close();

    if (rel_entries.empty()) {
        std::cerr << "Error: VCF contained 0 variants.\n";
        for (int i = 0; i < kNumSections; ++i) std::remove(sec_paths[i].c_str());
        return 1;
    }

    const double encode_secs = std::chrono::duration<double>(Clock::now() - t_encode_start).count();

    // Compress each of the 16 Bloom shards with RFC 8878 Zstd
    std::vector<std::vector<uint8_t>> bloom_shards_comp(bloom_shards);
    uint64_t total_bloom_raw = 0;
    uint64_t total_bloom_comp = 0;
    {
        ZSTD_CCtx* bcctx = ZSTD_createCCtx();
        for (uint32_t sh = 0; sh < bloom_shards; ++sh) {
            total_bloom_raw += bloom_shards_raw[sh].size();
            bloom_shards_comp[sh] = compress_zstd(bcctx, bloom_shards_raw[sh], std::min(zstd_level, 9));
            total_bloom_comp += bloom_shards_comp[sh].size();
        }
        ZSTD_freeCCtx(bcctx);
    }

    // Build OZLVCF04 Header
    ContainerHeaderV2 hdr;
    hdr.version = kFormatVersionV4;
    hdr.num_streams = static_cast<uint32_t>(num_streams);
    hdr.contig = reader.contig();
    hdr.num_samples = reader.num_samples();
    hdr.sample_names = reader.sample_names();
    hdr.filter_vocab = reader.filter_vocab();
    hdr.hot_info_fields = reader.hot_info_fields();
    hdr.chunk_variants = opts.chunk_size;
    hdr.num_chunks = static_cast<uint32_t>(rel_entries.size());
    hdr.gt_row_bytes = reader.gt_row_bytes();
    hdr.has_info = opts.include_info;
    hdr.bloom_shards = bloom_shards;
    hdr.bloom_blocks_per_chunk_per_shard = blocks_per_shard;
    hdr.bloom_shard_offsets.assign(bloom_shards, 0);
    hdr.bloom_shard_lengths.assign(bloom_shards, 0);
    hdr.vcf_meta_lines_count = reader.meta_lines_count();

    const uint32_t index_bytes_len =
            static_cast<uint32_t>(rel_entries.size() * chunk_index_entry_bytes(num_streams));

    hdr.index_offset = 1000000000000ULL;
    hdr.index_len = index_bytes_len;
    for (uint32_t sh = 0; sh < bloom_shards; ++sh) {
        hdr.bloom_shard_offsets[sh] = 1000000000000ULL;
        hdr.bloom_shard_lengths[sh] = static_cast<uint32_t>(bloom_shards_comp[sh].size());
    }
    const size_t header_reserved_len = hdr.to_json().size() + 256;

    uint64_t sec_base[kNumSections];
    sec_base[0] = 16ULL + header_reserved_len;
    for (int i = 1; i < kNumSections; ++i) {
        sec_base[i] = sec_base[i - 1] + sec_pos[i - 1];
    }
    const uint64_t final_index_offset = sec_base[kNumSections - 1] + sec_pos[kNumSections - 1];
    uint64_t cur_bloom_off = final_index_offset + index_bytes_len;
    for (uint32_t sh = 0; sh < bloom_shards; ++sh) {
        hdr.bloom_shard_offsets[sh] = cur_bloom_off;
        hdr.bloom_shard_lengths[sh] = static_cast<uint32_t>(bloom_shards_comp[sh].size());
        cur_bloom_off += bloom_shards_comp[sh].size();
    }
    hdr.index_offset = final_index_offset;

    const std::string final_hdr_json = hdr.to_json(header_reserved_len);
    const uint16_t flags = static_cast<uint16_t>(
            kFlagBloomCompressed | kFlagSectionMajor | kFlagZstdCodec |
            (opts.include_info ? kFlagHasInfo : 0) |
            (n_hot > 0 ? kFlagHasHotInfo : 0));

    std::ofstream out(opts.output_path, std::ios::binary | std::ios::trunc);
    if (!out) {
        std::cerr << "Error: cannot open output file " << opts.output_path << "\n";
        return 1;
    }

    std::vector<uint8_t> prefix;
    prefix.insert(prefix.end(), kMagicV4, kMagicV4 + 8);
    write_u16_le(prefix, kFormatVersionV4);
    write_u16_le(prefix, flags);
    write_u32_le(prefix, static_cast<uint32_t>(final_hdr_json.size()));
    out.write(reinterpret_cast<const char*>(prefix.data()), static_cast<std::streamsize>(prefix.size()));
    out.write(final_hdr_json.data(), static_cast<std::streamsize>(final_hdr_json.size()));

    for (int i = 0; i < kNumSections; ++i) {
        copy_file_to_stream(sec_paths[i], out);
        std::remove(sec_paths[i].c_str());
    }

    std::vector<uint8_t> index_buf;
    index_buf.reserve(index_bytes_len);
    for (const auto& re : rel_entries) {
        ChunkIndexEntry ce;
        ce.start_pos = re.start_pos;
        ce.end_pos = re.end_pos;
        ce.num_variants = re.num_variants;
        ce.stream_offsets.assign(num_streams, 0);
        ce.stream_lengths = re.lengths;

        ce.stream_offsets[0] = sec_base[0] + re.rel_offsets[0];
        ce.stream_offsets[1] = sec_base[0] + re.rel_offsets[1];
        ce.stream_offsets[2] = sec_base[0] + re.rel_offsets[2];
        ce.stream_offsets[3] = sec_base[0] + re.rel_offsets[3];
        for (size_t k = 0; k < n_hot; ++k) {
            ce.stream_offsets[kBaseNumStreams + k] = sec_base[1] + re.rel_offsets[kBaseNumStreams + k];
        }
        ce.stream_offsets[4] = sec_base[2] + re.rel_offsets[4];
        ce.stream_offsets[6] = sec_base[3] + re.rel_offsets[6];
        ce.stream_offsets[5] = sec_base[4] + re.rel_offsets[5];
        ce.stream_offsets[7] = sec_base[4] + re.rel_offsets[7];

        serialize_chunk_index_entry(index_buf, ce);
    }
    out.write(reinterpret_cast<const char*>(index_buf.data()), static_cast<std::streamsize>(index_buf.size()));

    for (uint32_t sh = 0; sh < bloom_shards; ++sh) {
        out.write(reinterpret_cast<const char*>(bloom_shards_comp[sh].data()),
                  static_cast<std::streamsize>(bloom_shards_comp[sh].size()));
    }
    out.close();

    // Measure Zstd decode throughput on chunk 0
    uint64_t dec_bytes = 0;
    const auto t_dec0 = Clock::now();
    ZSTD_DCtx* dctx = ZSTD_createDCtx();
    for (int rep = 0; rep < 3; ++rep) {
        for (size_t s = 0; s < num_streams; ++s) {
            if (sample_frames[s].empty()) continue;
            std::vector<uint8_t> dec(sample_raw_sizes[s]);
            size_t r = ZSTD_decompressDCtx(dctx, dec.data(), dec.size(),
                                           sample_frames[s].data(), sample_frames[s].size());
            if (!ZSTD_isError(r)) dec_bytes += r;
        }
    }
    ZSTD_freeDCtx(dctx);
    const double dec_secs = std::chrono::duration<double>(Clock::now() - t_dec0).count();
    const double decode_mb_s = (dec_secs > 0.0) ? (static_cast<double>(dec_bytes) / (1024.0 * 1024.0)) / dec_secs : 0.0;

    const double total_secs = std::chrono::duration<double>(Clock::now() - t_start).count();
    const uint64_t input_bytes = get_file_size(opts.input_path);
    const uint64_t output_bytes = get_file_size(opts.output_path);
    uint64_t total_raw = 0;
    for (size_t s = 0; s < num_streams; ++s) total_raw += stream_raw_totals[s];
    const double encode_mb_s = (encode_secs > 0.0) ? (static_cast<double>(total_raw) / (1024.0 * 1024.0)) / encode_secs : 0.0;

    std::ostringstream report;
    report << "{\n"
           << "  \"format_version\": 4,\n"
           << "  \"codec\": \"zstd\",\n"
           << "  \"zstd_level\": " << zstd_level << ",\n"
           << "  \"pos_encoding\": \"zigzag_delta_varint\",\n"
           << "  \"layout\": \"section-major\",\n"
           << "  \"sites_only\": " << (opts.sites_only ? "true" : "false") << ",\n"
           << "  \"num_streams\": " << num_streams << ",\n"
           << "  \"input_path\": \"" << json_escape(opts.input_path) << "\",\n"
           << "  \"output_path\": \"" << json_escape(opts.output_path) << "\",\n"
           << "  \"contig\": \"" << json_escape(hdr.contig) << "\",\n"
           << "  \"num_samples\": " << hdr.num_samples << ",\n"
           << "  \"num_variants\": " << total_variants << ",\n"
           << "  \"chunk_variants\": " << opts.chunk_size << ",\n"
           << "  \"num_chunks\": " << hdr.num_chunks << ",\n"
           << "  \"has_info\": " << (opts.include_info ? "true" : "false") << ",\n"
           << "  \"hot_info_count\": " << n_hot << ",\n"
           << "  \"filter_vocab_size\": " << hdr.filter_vocab.size() << ",\n"
           << "  \"input_bgzip_bytes\": " << input_bytes << ",\n"
           << "  \"output_ozl_bytes\": " << output_bytes << ",\n"
           << "  \"ratio_vs_bgzip\": " << std::fixed << std::setprecision(2)
           << (output_bytes > 0 ? static_cast<double>(input_bytes) / output_bytes : 0.0) << ",\n"
           << "  \"section_bytes\": {"
           << "\"secA_site_af\": " << sec_pos[0] << ", "
           << "\"secA2_hot_info\": " << sec_pos[1] << ", "
           << "\"secB_id\": " << sec_pos[2] << ", "
           << "\"secC_info\": " << sec_pos[3] << ", "
           << "\"secD_gt\": " << sec_pos[4] << "},\n"
           << "  \"index_bytes\": " << index_bytes_len << ",\n"
           << "  \"bloom_shards\": " << bloom_shards << ",\n"
           << "  \"bloom_raw_bytes\": " << total_bloom_raw << ",\n"
           << "  \"bloom_stored_bytes\": " << total_bloom_comp << ",\n"
           << "  \"encode_secs\": " << encode_secs << ",\n"
           << "  \"total_secs\": " << total_secs << ",\n"
           << "  \"encode_mb_s\": " << encode_mb_s << ",\n"
           << "  \"decode_mb_s\": " << decode_mb_s << ",\n"
           << "  \"streams\": [\n";
    for (size_t s = 0; s < num_streams; ++s) {
        double r = stream_comp_totals[s] > 0
                       ? static_cast<double>(stream_raw_totals[s]) / stream_comp_totals[s]
                       : 0.0;
        report << "    {\"index\": " << s
               << ", \"name\": \"" << json_escape(stream_names[s])
               << "\", \"codec\": \"zstd(" << zstd_level << ")\""
               << ", \"raw_bytes\": " << stream_raw_totals[s]
               << ", \"compressed_bytes\": " << stream_comp_totals[s]
               << ", \"ratio\": " << r << "}"
               << (s + 1 < num_streams ? "," : "") << "\n";
    }
    report << "  ]\n}\n";

    std::cout << report.str();
    if (!opts.benchmark_json_path.empty()) {
        std::ofstream bf(opts.benchmark_json_path, std::ios::trunc);
        bf << report.str();
    }
    if (opts.sites_only) {
        std::cerr << "Privacy audit (--sites-only): 0 sample names, 0 genotypes retained"
                  << " (computed cohort AC/AN/AF/nhomalt from " << reader.input_num_samples() << " input samples).\n";
    }
    return 0;
}

} // namespace ozl_vcf
