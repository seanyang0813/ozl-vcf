#pragma once

#include <cstdint>
#include <string>

namespace ozl_vcf {

struct PackOptions {
    std::string input_path;
    std::string output_path;
    std::string benchmark_json_path;
    uint32_t chunk_size = 3072;
    uint32_t train_chunks = 10;
    uint32_t threads = 4;
    uint32_t bloom_bits_per_variant = 18;
    uint32_t bloom_shards = 16;
    uint32_t max_train_time_secs = 8;
    bool include_info = true;
};

int run_pack(const PackOptions& opts);

} // namespace ozl_vcf
