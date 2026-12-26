#pragma once

#include <cstdint>
#include <string>
#include <unordered_map>
#include <vector>

namespace ozl_vcf {

struct BioRoleModel {
    std::string role;
    std::string description;
    std::string serialized_compressor;
    std::string graph_json;
    uint64_t train_raw_bytes = 0;
    uint64_t train_comp_bytes = 0;
    double train_secs = 0.0;
};

struct BioModelBundle {
    std::string name = "bio_vcf_ace_v1";
    std::vector<std::string> training_sources;
    std::unordered_map<std::string, BioRoleModel> roles;
};

struct TrainBioInput {
    std::string vcf_path;
    std::vector<std::string> hot_info_keys;
};

struct TrainBioOptions {
    std::vector<TrainBioInput> inputs;
    std::string output_path;
    uint32_t chunk_size = 3072;
    uint32_t chunks_per_file = 12;
    uint32_t max_time_per_role_secs = 20;
    uint32_t threads = 4;
};

std::string stream_role_for(size_t stream_idx, const std::string& hot_type);

bool save_bio_model(const std::string& path, const BioModelBundle& bundle, std::string& err);
bool load_bio_model(const std::string& path, BioModelBundle& bundle, std::string& err);

int run_train_bio(const TrainBioOptions& opts);

} // namespace ozl_vcf
