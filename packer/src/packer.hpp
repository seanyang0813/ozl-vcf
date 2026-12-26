#pragma once

#include <cstdint>
#include <string>
#include <vector>

namespace ozl_vcf {

struct PackOptions {
    std::string input_path;
    std::string output_path;
    std::string benchmark_json_path;
    std::vector<std::string> hot_info_keys;
    uint32_t chunk_size = 3072;
    uint32_t threads = 4;
    uint32_t bloom_bits_per_variant = 18;
    uint32_t bloom_shards = 16;
    int zstd_level = 12;
    bool include_info = true;
    bool sites_only = false; // Pile B privacy mode: strip all individual sample IDs & genotypes, keep cohort AC/AN/AF/nhomalt
};

int run_pack(const PackOptions& opts);

} // namespace ozl_vcf
