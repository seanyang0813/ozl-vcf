#include "bio_model.hpp"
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
              << "  ozl-vcf pack <input.vcf.gz> -o <output.vcf.ozl> [options]\n"
              << "  ozl-vcf train-bio --input <vcf1.gz> [--hot-info K1,K2] [--input <vcf2.gz> ...] -o <model.ozlmodel> [options]\n\n"
              << "Pack Options:\n"
              << "  -o <path>                 Output .vcf.ozl file path (required)\n"
              << "  --bio-model <path>        Use a pre-trained general bio OpenZL ACE model (.ozlmodel)\n"
              << "  --bio-only                Apply --bio-model directly with 0s per-file training\n"
              << "  --chunk-size <N>          Variants per chunk (default: 3072)\n"
              << "  --train-chunks <N>        Chunks used to select OpenZL profiles (default: 10)\n"
              << "  --threads <N>             Worker threads (default: 4)\n"
              << "  --bloom-bits <N>          Bloom bits per variant (default: 18)\n"
              << "  --bloom-shards <N>        Bloom filter shards (default: 16)\n"
              << "  --hot-info <K1,K2,...>    Promote named INFO keys into typed Hot INFO streams (OZLVCF03)\n"
              << "                            Supports virtual key 'vep_summary' for gnomAD/VEP transcripts\n"
              << "  --no-info                 Omit cold/overflow INFO stream (Stream 6) for slim mode\n"
              << "  --benchmark-json <path>   Write JSON benchmark report to file\n\n"
              << "Train-Bio Options:\n"
              << "  --input <vcf.gz>          Add a VCF to the general bio OpenZL ACE training corpus (repeatable)\n"
              << "  --hot-info <K1,K2,...>    Hot INFO keys for the preceding --input\n"
              << "  -o <model.ozlmodel>       Output trained OpenZL bio model path\n"
              << "  --chunks-per-file <N>     Training chunks sampled per input file (default: 12)\n"
              << "  --max-time-per-role <S>   ACE evolutionary search seconds per stream role (default: 20)\n"
              << "  --threads <N>             Worker threads for ACE training (default: 4)\n";
}

int main(int argc, char** argv) {
    if (argc < 2) {
        print_usage();
        return 1;
    }
    std::string cmd = argv[1];

    if (cmd == "train-bio") {
        ozl_vcf::TrainBioOptions topts;
        for (int i = 2; i < argc; ++i) {
            std::string arg = argv[i];
            if (arg == "--input" && i + 1 < argc) {
                ozl_vcf::TrainBioInput ti;
                ti.vcf_path = argv[++i];
                topts.inputs.push_back(std::move(ti));
            } else if (arg == "--hot-info" && i + 1 < argc) {
                auto keys = split_csv(argv[++i]);
                if (!topts.inputs.empty()) {
                    topts.inputs.back().hot_info_keys = std::move(keys);
                }
            } else if ((arg == "-o" || arg == "--output") && i + 1 < argc) {
                topts.output_path = argv[++i];
            } else if (arg == "--chunk-size" && i + 1 < argc) {
                topts.chunk_size = static_cast<uint32_t>(std::strtoul(argv[++i], nullptr, 10));
            } else if (arg == "--chunks-per-file" && i + 1 < argc) {
                topts.chunks_per_file = static_cast<uint32_t>(std::strtoul(argv[++i], nullptr, 10));
            } else if (arg == "--max-time-per-role" && i + 1 < argc) {
                topts.max_time_per_role_secs = static_cast<uint32_t>(std::strtoul(argv[++i], nullptr, 10));
            } else if (arg == "--threads" && i + 1 < argc) {
                topts.threads = static_cast<uint32_t>(std::strtoul(argv[++i], nullptr, 10));
            } else {
                std::cerr << "Unknown or incomplete train-bio argument: " << arg << "\n";
                print_usage();
                return 1;
            }
        }
        return ozl_vcf::run_train_bio(topts);
    }

    if (cmd != "pack") {
        print_usage();
        return 1;
    }

    ozl_vcf::PackOptions opts;
    for (int i = 2; i < argc; ++i) {
        std::string arg = argv[i];
        if ((arg == "-o" || arg == "--output") && i + 1 < argc) {
            opts.output_path = argv[++i];
        } else if (arg == "--bio-model" && i + 1 < argc) {
            opts.bio_model_path = argv[++i];
        } else if (arg == "--bio-only") {
            opts.bio_only = true;
        } else if (arg == "--chunk-size" && i + 1 < argc) {
            opts.chunk_size = static_cast<uint32_t>(std::strtoul(argv[++i], nullptr, 10));
        } else if (arg == "--train-chunks" && i + 1 < argc) {
            opts.train_chunks = static_cast<uint32_t>(std::strtoul(argv[++i], nullptr, 10));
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
        std::cerr << "Error: both <input.vcf.gz> and -o <output.vcf.ozl> are required.\n";
        print_usage();
        return 1;
    }

    return ozl_vcf::run_pack(opts);
}
