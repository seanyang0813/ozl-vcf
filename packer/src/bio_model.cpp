#include "bio_model.hpp"
#include "format.hpp"
#include "vcf_reader.hpp"

#include <algorithm>
#include <chrono>
#include <cstring>
#include <fstream>
#include <iomanip>
#include <iostream>
#include <limits>
#include <memory>
#include <stdexcept>
#include <vector>

#include "openzl/codecs/zl_ace.h"
#include "openzl/codecs/zl_conversion.h"
#include "openzl/codecs/zl_delta.h"
#include "openzl/codecs/zl_entropy.h"
#include "openzl/codecs/zl_float_deconstruct.h"
#include "openzl/codecs/zl_tokenize.h"
#include "openzl/codecs/zl_zstd.h"
#include "openzl/cpp/CCtx.hpp"
#include "openzl/cpp/Compressor.hpp"
#include "openzl/cpp/Input.hpp"
#include "openzl/zl_decompress.h"
#include "openzl/zl_errors.h"
#include "openzl/zl_graphs.h"
#include "openzl/zl_version.h"
#include "tools/json.hpp"
#include "tools/training/train.h"

namespace ozl_vcf {

namespace {

static const char kB64Table[] =
        "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

static std::string base64_encode(const std::string& in) {
    std::string out;
    out.reserve(((in.size() + 2) / 3) * 4);
    size_t i = 0;
    const auto* bytes = reinterpret_cast<const uint8_t*>(in.data());
    while (i + 3 <= in.size()) {
        uint32_t v = (uint32_t(bytes[i]) << 16) | (uint32_t(bytes[i + 1]) << 8) | uint32_t(bytes[i + 2]);
        out.push_back(kB64Table[(v >> 18) & 0x3F]);
        out.push_back(kB64Table[(v >> 12) & 0x3F]);
        out.push_back(kB64Table[(v >> 6) & 0x3F]);
        out.push_back(kB64Table[v & 0x3F]);
        i += 3;
    }
    if (i < in.size()) {
        uint32_t v = uint32_t(bytes[i]) << 16;
        if (i + 1 < in.size()) v |= uint32_t(bytes[i + 1]) << 8;
        out.push_back(kB64Table[(v >> 18) & 0x3F]);
        out.push_back(kB64Table[(v >> 12) & 0x3F]);
        out.push_back((i + 1 < in.size()) ? kB64Table[(v >> 6) & 0x3F] : '=');
        out.push_back('=');
    }
    return out;
}

static std::string base64_decode(const std::string& in) {
    int lut[256];
    std::fill(std::begin(lut), std::end(lut), -1);
    for (int i = 0; i < 64; ++i) lut[static_cast<uint8_t>(kB64Table[i])] = i;

    std::string out;
    out.reserve((in.size() / 4) * 3);
    int val = 0;
    int valb = -8;
    for (uint8_t c : in) {
        if (c == '=') break;
        if (lut[c] == -1) continue;
        val = (val << 6) + lut[c];
        valb += 6;
        if (valb >= 0) {
            out.push_back(static_cast<char>((val >> valb) & 0xFF));
            valb -= 8;
        }
    }
    return out;
}

static bool eval_and_verify_serialized(
        const std::string& serialized,
        const std::vector<std::vector<uint8_t>>& samples,
        uint64_t& total_comp_bytes,
        std::string& err) {
    try {
        openzl::Compressor comp;
        comp.deserialize(serialized);
        openzl::CCtx cctx;
        total_comp_bytes = 0;
        for (size_t i = 0; i < samples.size(); ++i) {
            if (samples[i].empty()) continue;
            cctx.refCompressor(comp);
            cctx.setParameter(openzl::CParam::FormatVersion, ZL_MAX_FORMAT_VERSION);
            cctx.setParameter(openzl::CParam::PermissiveCompression, 1);
            std::string frame = cctx.compressSerial(
                    openzl::poly::string_view(
                            reinterpret_cast<const char*>(samples[i].data()), samples[i].size()));
            // Verify lossless round-trip on first 2 and last sample
            if (i < 2 || i + 1 == samples.size()) {
                ZL_Report dsize_r = ZL_getDecompressedSize(frame.data(), frame.size());
                if (ZL_isError(dsize_r) || ZL_validResult(dsize_r) != samples[i].size()) {
                    err = "Decompressed size mismatch";
                    return false;
                }
                std::vector<uint8_t> dec(samples[i].size());
                ZL_Report dec_r = ZL_decompress(dec.data(), dec.size(), frame.data(), frame.size());
                if (ZL_isError(dec_r) || ZL_validResult(dec_r) != samples[i].size() ||
                    std::memcmp(dec.data(), samples[i].data(), samples[i].size()) != 0) {
                    err = "Round-trip payload mismatch";
                    return false;
                }
            }
            total_comp_bytes += frame.size();
        }
        return true;
    } catch (const std::exception& e) {
        err = e.what();
        return false;
    }
}

static std::unique_ptr<openzl::Compressor> default_compressor_gen(
        openzl::poly::string_view serialized,
        openzl::poly::string_view fatBundle) {
    auto comp = std::make_unique<openzl::Compressor>();
    comp->deserialize(serialized, fatBundle);
    return comp;
}

static std::string extract_short_graph_summary(const std::string& graph_json) {
    try {
        auto j = nlohmann::json::parse(graph_json);
        std::vector<std::string> names;
        if (j.contains("nodes") && j["nodes"].is_array()) {
            for (const auto& n : j["nodes"]) {
                if (n.contains("name") && n["name"].is_string()) {
                    names.push_back(n["name"].get<std::string>());
                }
            }
        }
        if (j.contains("graphs") && j["graphs"].is_array()) {
            for (const auto& g : j["graphs"]) {
                if (g.contains("name") && g["name"].is_string()) {
                    std::string gn = g["name"].get<std::string>();
                    if (gn.find("zl.ace") == std::string::npos) {
                        names.push_back(gn);
                    }
                }
            }
        }
        if (names.empty()) return "bio_ace";
        std::string out = "bio_ace(";
        size_t lim = std::min<size_t>(names.size(), 5);
        for (size_t i = 0; i < lim; ++i) {
            if (i > 0) out += "->";
            out += names[i];
        }
        if (names.size() > lim) out += "+...";
        out += ")";
        return out;
    } catch (...) {
        return "bio_ace";
    }
}

static bool run_ace_train_variant(
        openzl::Compressor& base_comp,
        const std::vector<std::vector<uint8_t>>& samples,
        uint32_t max_time_secs,
        uint32_t threads,
        std::string& best_serialized,
        uint64_t& best_bytes,
        std::string& best_desc,
        const std::string& label_prefix) {
    std::vector<openzl::training::MultiInput> train_inputs;
    train_inputs.reserve(samples.size());
    for (const auto& s : samples) {
        if (s.empty()) continue;
        openzl::training::MultiInput mi;
        mi.add(openzl::Input::refSerial(s.data(), s.size()));
        train_inputs.push_back(std::move(mi));
    }
    if (train_inputs.empty()) return false;

    openzl::training::TrainParams params;
    params.compressorGenFunc = default_compressor_gen;
    params.threads = threads;
    params.maxTimeSecs = max_time_secs;
    params.paretoFrontier = true;
    params.dictTraining = false; // Keep 100% self-describing frames for browser WASM!

    try {
        auto candidates = openzl::training::train(train_inputs, base_comp, params);
        bool improved = false;
        for (const auto& cand : candidates) {
            uint64_t cb = 0;
            std::string err;
            if (eval_and_verify_serialized(cand.serializedCompressor, samples, cb, err)) {
                if (cb < best_bytes) {
                    best_bytes = cb;
                    best_serialized = cand.serializedCompressor;
                    std::string gj;
                    try {
                        gj = openzl::Compressor::convertSerializedToJson(best_serialized);
                    } catch (...) {
                        gj = "{}";
                    }
                    best_desc = label_prefix + ":" + extract_short_graph_summary(gj);
                    improved = true;
                }
            }
        }
        return improved;
    } catch (const std::exception& e) {
        std::cerr << "    [warn] ACE training '" << label_prefix << "' skipped: " << e.what() << "\n";
        return false;
    }
}

static std::string build_zstd_ser(int level) {
    openzl::Compressor comp;
    comp.setParameter(openzl::CParam::FormatVersion, ZL_MAX_FORMAT_VERSION);
    ZL_GraphID g = ZL_Compressor_registerZstdGraph_withLevel(comp.get(), level);
    comp.selectStartingGraph(g);
    return comp.serialize();
}

static BioRoleModel train_single_bio_role(
        const std::string& role,
        const std::vector<std::vector<uint8_t>>& samples,
        uint32_t max_time_secs,
        uint32_t threads) {
    using Clock = std::chrono::steady_clock;
    auto t0 = Clock::now();

    BioRoleModel out;
    out.role = role;
    uint64_t raw_total = 0;
    for (const auto& s : samples) raw_total += s.size();
    out.train_raw_bytes = raw_total;

    std::cerr << "\n[train-bio] Role '" << role << "': " << samples.size()
              << " chunks, " << (raw_total / 1024.0) << " KB raw\n";

    uint64_t best_bytes = std::numeric_limits<uint64_t>::max();
    std::string best_ser;
    std::string best_desc;

    // Seed baseline with zstd(15) so ACE must strictly beat or match it
    {
        std::string z15 = build_zstd_ser(15);
        uint64_t cb = 0;
        std::string err;
        if (eval_and_verify_serialized(z15, samples, cb, err)) {
            best_bytes = cb;
            best_ser = z15;
            best_desc = "bio_zstd(15)";
            std::cerr << "  baseline zstd(15): " << cb << " B ("
                      << std::fixed << std::setprecision(2)
                      << (double(raw_total) / std::max<uint64_t>(1, cb)) << "x)\n";
        }
    }

    // Typed OpenZL ACE base graphs tailored to each universal bioinformatics stream type
    if (role == "pos" || role == "hot_u32") {
        // 1) Serial -> NumLE32 -> ACE
        openzl::Compressor c1;
        c1.setParameter(openzl::CParam::FormatVersion, ZL_MAX_FORMAT_VERSION);
        ZL_GraphID ace = ZL_Compressor_buildACEGraph(c1.get());
        ZL_GraphID root = c1.buildStaticGraph(ZL_NODE_CONVERT_SERIAL_TO_NUM_LE32, {ace});
        c1.selectStartingGraph(root);
        run_ace_train_variant(c1, samples, max_time_secs, threads, best_ser, best_bytes, best_desc, "num32");

        // 2) For sorted POS, also let ACE evolve AFTER delta_int!
        if (role == "pos") {
            openzl::Compressor c2;
            c2.setParameter(openzl::CParam::FormatVersion, ZL_MAX_FORMAT_VERSION);
            ZL_GraphID ace2 = ZL_Compressor_buildACEGraph(c2.get());
            ZL_GraphID delta_g = c2.buildStaticGraph(ZL_NODE_DELTA_INT, {ace2});
            ZL_GraphID root2 = c2.buildStaticGraph(ZL_NODE_CONVERT_SERIAL_TO_NUM_LE32, {delta_g});
            c2.selectStartingGraph(root2);
            run_ace_train_variant(c2, samples, max_time_secs, threads, best_ser, best_bytes, best_desc, "delta_num32");
        }
    } else if (role == "af" || role == "hot_f32") {
        // 1) Serial -> NumLE32 -> ACE (explores tokenize, bitpack, delta, transpose, fse, huffman, zstd)
        openzl::Compressor c1;
        c1.setParameter(openzl::CParam::FormatVersion, ZL_MAX_FORMAT_VERSION);
        ZL_GraphID ace1 = ZL_Compressor_buildACEGraph(c1.get());
        ZL_GraphID root1 = c1.buildStaticGraph(ZL_NODE_CONVERT_SERIAL_TO_NUM_LE32, {ace1});
        c1.selectStartingGraph(root1);
        run_ace_train_variant(c1, samples, max_time_secs, threads, best_ser, best_bytes, best_desc, "f32_num32");

        // 2) Serial -> NumLE32 -> FLOAT32_DECONSTRUCT -> [ACE_sign_mantissa, ACE_exponent]
        openzl::Compressor c2;
        c2.setParameter(openzl::CParam::FormatVersion, ZL_MAX_FORMAT_VERSION);
        ZL_GraphID ace_mant = ZL_Compressor_buildACEGraph(c2.get());
        ZL_GraphID ace_exp = ZL_Compressor_buildACEGraph(c2.get());
        ZL_GraphID fdec = c2.buildStaticGraph(ZL_NODE_FLOAT32_DECONSTRUCT, {ace_mant, ace_exp});
        ZL_GraphID root2 = c2.buildStaticGraph(ZL_NODE_CONVERT_SERIAL_TO_NUM_LE32, {fdec});
        c2.selectStartingGraph(root2);
        run_ace_train_variant(c2, samples, max_time_secs, threads, best_ser, best_bytes, best_desc, "f32_deconstruct");
    } else if (role == "qual_filter") {
        // Packed 5-byte structs: 4-byte float32 QUAL + 1-byte filter_id
        bool all_div5 = true;
        for (const auto& s : samples) {
            if (s.size() % 5 != 0) all_div5 = false;
        }
        if (all_div5) {
            openzl::Compressor c1;
            c1.setParameter(openzl::CParam::FormatVersion, ZL_MAX_FORMAT_VERSION);
            auto st_node_r = ZL_Compressor_parameterizeConvertSerialToStructNode(c1.get(), 5);
            if (!ZL_RES_isError(st_node_r)) {
                ZL_GraphID ace1 = ZL_Compressor_buildACEGraph(c1.get());
                ZL_GraphID root1 = c1.buildStaticGraph(ZL_RES_value(st_node_r), {ace1});
                c1.selectStartingGraph(root1);
                run_ace_train_variant(c1, samples, max_time_secs, threads, best_ser, best_bytes, best_desc, "struct5");
            }
        }
        openzl::Compressor c2;
        c2.setParameter(openzl::CParam::FormatVersion, ZL_MAX_FORMAT_VERSION);
        ZL_GraphID ace2 = ZL_Compressor_buildACEGraph(c2.get());
        c2.selectStartingGraph(ace2);
        run_ace_train_variant(c2, samples, std::max<uint32_t>(5, max_time_secs / 2), threads, best_ser, best_bytes, best_desc, "serial");
    } else {
        // Serial ACE search across alleles, id, gt, info, gt_exc_fmt, hot_str, hot_flag
        openzl::Compressor c1;
        c1.setParameter(openzl::CParam::FormatVersion, ZL_MAX_FORMAT_VERSION);
        ZL_GraphID ace = ZL_Compressor_buildACEGraph(c1.get());
        c1.selectStartingGraph(ace);
        run_ace_train_variant(c1, samples, max_time_secs, threads, best_ser, best_bytes, best_desc, "serial");
    }

    out.serialized_compressor = best_ser;
    out.description = best_desc;
    out.train_comp_bytes = best_bytes;
    out.train_secs = std::chrono::duration<double>(Clock::now() - t0).count();
    try {
        out.graph_json = openzl::Compressor::convertSerializedToJson(best_ser);
    } catch (...) {
        out.graph_json = "{}";
    }

    std::cerr << "  WINNER [" << role << "]: " << out.description
              << " -> " << best_bytes << " B ("
              << std::fixed << std::setprecision(2)
              << (double(raw_total) / std::max<uint64_t>(1, best_bytes)) << "x) in "
              << out.train_secs << "s\n";
    return out;
}

} // namespace

std::string stream_role_for(size_t stream_idx, const std::string& hot_type) {
    switch (stream_idx) {
        case 0: return "pos";
        case 1: return "alleles";
        case 2: return "qual_filter";
        case 3: return "af";
        case 4: return "id";
        case 5: return "gt";
        case 6: return "info";
        case 7: return "gt_exc_fmt";
        default:
            if (hot_type == "u32") return "hot_u32";
            if (hot_type == "f32") return "hot_f32";
            if (hot_type == "flag") return "hot_flag";
            return "hot_str";
    }
}

bool save_bio_model(const std::string& path, const BioModelBundle& bundle, std::string& err) {
    try {
        nlohmann::json j;
        j["format"] = "ozl-vcf-bio-model-v1";
        j["name"] = bundle.name;
        j["openzl_format_version"] = ZL_MAX_FORMAT_VERSION;
        j["training_sources"] = bundle.training_sources;
        nlohmann::json roles_j = nlohmann::json::object();
        for (const auto& kv : bundle.roles) {
            const auto& r = kv.second;
            nlohmann::json rj;
            rj["role"] = r.role;
            rj["description"] = r.description;
            rj["train_raw_bytes"] = r.train_raw_bytes;
            rj["train_comp_bytes"] = r.train_comp_bytes;
            rj["train_ratio"] = r.train_comp_bytes > 0 ? double(r.train_raw_bytes) / double(r.train_comp_bytes) : 0.0;
            rj["train_secs"] = r.train_secs;
            rj["compressor_b64"] = base64_encode(r.serialized_compressor);
            try {
                rj["graph_json"] = nlohmann::json::parse(r.graph_json);
            } catch (...) {
                rj["graph_json"] = r.graph_json;
            }
            roles_j[kv.first] = std::move(rj);
        }
        j["roles"] = std::move(roles_j);

        std::ofstream out(path, std::ios::binary | std::ios::trunc);
        if (!out) {
            err = "Cannot open output bio-model file: " + path;
            return false;
        }
        out << j.dump(2) << "\n";
        return true;
    } catch (const std::exception& e) {
        err = e.what();
        return false;
    }
}

bool load_bio_model(const std::string& path, BioModelBundle& bundle, std::string& err) {
    try {
        std::ifstream in(path, std::ios::binary);
        if (!in) {
            err = "Cannot open bio-model file: " + path;
            return false;
        }
        nlohmann::json j;
        in >> j;
        bundle.name = j.value("name", "bio_vcf_ace_v1");
        bundle.training_sources.clear();
        if (j.contains("training_sources") && j["training_sources"].is_array()) {
            for (const auto& s : j["training_sources"]) {
                bundle.training_sources.push_back(s.get<std::string>());
            }
        }
        bundle.roles.clear();
        if (j.contains("roles") && j["roles"].is_object()) {
            for (auto it = j["roles"].begin(); it != j["roles"].end(); ++it) {
                BioRoleModel rm;
                rm.role = it.key();
                rm.description = it.value().value("description", "bio_ace");
                rm.train_raw_bytes = it.value().value("train_raw_bytes", uint64_t(0));
                rm.train_comp_bytes = it.value().value("train_comp_bytes", uint64_t(0));
                rm.train_secs = it.value().value("train_secs", 0.0);
                rm.serialized_compressor = base64_decode(it.value().value("compressor_b64", ""));
                if (!rm.serialized_compressor.empty()) {
                    bundle.roles[rm.role] = std::move(rm);
                }
            }
        }
        return !bundle.roles.empty();
    } catch (const std::exception& e) {
        err = e.what();
        return false;
    }
}

int run_train_bio(const TrainBioOptions& opts) {
    if (opts.inputs.empty() || opts.output_path.empty()) {
        std::cerr << "Error: train-bio requires at least one --input and -o <model.ozlmodel>\n";
        return 1;
    }

    BioModelBundle bundle;
    std::unordered_map<std::string, std::vector<std::vector<uint8_t>>> role_samples;

    // Collect diverse training chunks across all bio VCF inputs
    for (const auto& inp : opts.inputs) {
        VcfReader reader;
        std::string err;
        if (!reader.open(inp.vcf_path, err)) {
            std::cerr << "Error opening " << inp.vcf_path << ": " << err << "\n";
            return 1;
        }
        const auto& hot_fields = reader.configure_hot_info(inp.hot_info_keys);
        bundle.training_sources.push_back(inp.vcf_path);

        uint32_t collected = 0;
        uint32_t read_idx = 0;
        // Stride every 3rd chunk after the first 2 so we cover broad genomic regions
        while (collected < opts.chunks_per_file) {
            RawChunk ch;
            if (!reader.read_chunk(opts.chunk_size, 16, 1, true, ch, err)) break;
            if (read_idx < 2 || (read_idx % 3 == 0)) {
                for (size_t s = 0; s < ch.streams.size(); ++s) {
                    if (ch.streams[s].empty()) continue;
                    std::string ht = (s >= kBaseNumStreams) ? hot_fields[s - kBaseNumStreams].type : "";
                    std::string role = stream_role_for(s, ht);
                    // Cap huge per-role sample pools (e.g. cold info/gt) to 12 chunks / <= 32 MB
                    // so ACE evolutionary search finishes quickly while seeing diverse cohorts.
                    auto& vec = role_samples[role];
                    uint64_t cur_bytes = 0;
                    for (const auto& b : vec) cur_bytes += b.size();
                    if (vec.size() < 20 && cur_bytes + ch.streams[s].size() <= 32ULL * 1024ULL * 1024ULL) {
                        vec.push_back(std::move(ch.streams[s]));
                    }
                }
                collected++;
            }
            read_idx++;
        }
        std::cerr << "[train-bio] Sampled " << collected << " chunks from " << inp.vcf_path << "\n";
    }

    // Train each universal bio stream role with OpenZL ACE
    const std::vector<std::string> role_order = {
        "pos", "alleles", "qual_filter", "af", "id",
        "hot_u32", "hot_f32", "hot_str", "hot_flag",
        "gt_exc_fmt", "gt", "info"
    };
    for (const auto& role : role_order) {
        auto it = role_samples.find(role);
        if (it == role_samples.end() || it->second.empty()) continue;
        bundle.roles[role] = train_single_bio_role(
                role, it->second, opts.max_time_per_role_secs, opts.threads);
    }

    std::string err;
    if (!save_bio_model(opts.output_path, bundle, err)) {
        std::cerr << "Error saving bio model: " << err << "\n";
        return 1;
    }
    std::cerr << "\n[train-bio] Saved general bio-trained OpenZL model ("
              << bundle.roles.size() << " stream roles) to " << opts.output_path << "\n";
    return 0;
}

} // namespace ozl_vcf
