#include "packer.hpp"

#include <cstdlib>
#include <iostream>
#include <sstream>
#include <string>

static std::vector<std::string> split_csv(const std::string& s) {
    std::vector<std::string> out;
    std::stringstream ss(s);
    std::string tok;
    while (std::getline(ss, tok, ',')) {
        if (!tok.empty()) out.push_back(tok);
    }
    return out;
}

static void print_usage() {
    std::cerr << "Usage:\n"
              << "  vcfdrop pack <input.vcf.gz> -o <output.zvcf> [options]\n\n"
              << "Options:\n"
              << "  -o <path>                 Output .zvcf (or .vcf.ozl) file path (required, OZLVCF04 RFC 8878 Zstd)\n"
              << "  --sites-only              Privacy-safe Pile B mode: strip 100% of sample IDs & genotypes,\n"
              << "                            auto-computing cohort AC/AN/AF/nhomalt summary totals\n"
              << "  --zstd-level <1..19>      Zstandard compression level (default: 12)\n"
              << "  --chunk-size <N>          Variants per chunk (default: 3072)\n"
              << "  --threads <N>             Worker threads (default: 4)\n"
              << "  --bloom-bits <N>          Bloom bits per variant (default: 18)\n"
              << "  --bloom-shards <N>        Bloom filter shards (default: 16)\n"
              << "  --hot-info <K1,K2,...>    Promote named INFO keys into typed Hot INFO streams\n"
              << "                            Supports virtual key 'vep_summary' for gnomAD/VEP transcripts\n"
              << "  --no-info                 Omit cold/overflow INFO stream (Stream 6) for slim mode\n"
              << "  --benchmark-json <path>   Write JSON benchmark report to file\n";
}

int main(int argc, char** argv) {
    if (argc < 2 || std::string(argv[1]) != "pack") {
        print_usage();
        return 1;
    }

    ozl_vcf::PackOptions opts;
    for (int i = 2; i < argc; ++i) {
        std::string arg = argv[i];
        if ((arg == "-o" || arg == "--output") && i + 1 < argc) {
            opts.output_path = argv[++i];
        } else if (arg == "--sites-only") {
            opts.sites_only = true;
        } else if (arg == "--zstd-level" && i + 1 < argc) {
            opts.zstd_level = std::atoi(argv[++i]);
        } else if (arg == "--chunk-size" && i + 1 < argc) {
            opts.chunk_size = static_cast<uint32_t>(std::strtoul(argv[++i], nullptr, 10));
        } else if (arg == "--train-chunks" && i + 1 < argc) {
            ++i; // accepted for CLI backward compatibility (Zstd requires 0s training)
        } else if (arg == "--threads" && i + 1 < argc) {
            opts.threads = static_cast<uint32_t>(std::strtoul(argv[++i], nullptr, 10));
        } else if (arg == "--bloom-bits" && i + 1 < argc) {
            opts.bloom_bits_per_variant = static_cast<uint32_t>(std::strtoul(argv[++i], nullptr, 10));
        } else if (arg == "--bloom-shards" && i + 1 < argc) {
            opts.bloom_shards = static_cast<uint32_t>(std::strtoul(argv[++i], nullptr, 10));
        } else if (arg == "--hot-info" && i + 1 < argc) {
            opts.hot_info_keys = split_csv(argv[++i]);
        } else if (arg == "--no-info") {
            opts.include_info = false;
        } else if (arg == "--benchmark-json" && i + 1 < argc) {
            opts.benchmark_json_path = argv[++i];
        } else if (arg[0] != '-' && opts.input_path.empty()) {
            opts.input_path = arg;
        } else {
            std::cerr << "Unknown or incomplete argument: " << arg << "\n";
            print_usage();
            return 1;
        }
    }

    if (opts.input_path.empty() || opts.output_path.empty()) {
        std::cerr << "Error: both <input.vcf.gz> and -o <output.zvcf> are required.\n";
        print_usage();
        return 1;
    }

    return ozl_vcf::run_pack(opts);
}
