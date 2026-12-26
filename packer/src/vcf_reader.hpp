#pragma once

#include <cstdint>
#include <string>
#include <unordered_map>
#include <vector>
#include <zlib.h>

#include "bloom.hpp"
#include "format.hpp"

namespace ozl_vcf {

struct RawChunk {
    uint32_t chunk_index = 0;
    uint32_t start_pos = 0;
    uint32_t end_pos = 0;
    uint32_t num_variants = 0;

    // 8 base streams + K named hot INFO streams ready for OpenZL compression
    std::vector<std::vector<uint8_t>> streams;
    ShardedSplitBlockBloom bloom;
};

class VcfReader {
public:
    VcfReader() = default;
    ~VcfReader();

    VcfReader(const VcfReader&) = delete;
    VcfReader& operator=(const VcfReader&) = delete;

    bool open(const std::string& path, std::string& err);
    void close();

    // Configure named hot INFO sub-streams (assigns stream indices 8..8+K-1)
    const std::vector<HotInfoFieldSpec>& configure_hot_info(
            const std::vector<std::string>& requested_keys);

    // Privacy-safe Pile B mode: strip 100% of individual sample names & genotypes
    // while computing cohort summary AC/AN/AF/nhomalt from the input genotypes.
    void set_sites_only(bool enabled) {
        sites_only_ = enabled;
        if (enabled) {
            sample_names_.clear();
            gt_row_bytes_ = 0;
        }
    }
    bool sites_only() const { return sites_only_; }
    uint32_t input_num_samples() const { return input_num_samples_; }

    const std::string& contig() const { return contig_; }
    uint32_t num_samples() const { return static_cast<uint32_t>(sample_names_.size()); }
    uint32_t gt_row_bytes() const { return gt_row_bytes_; }
    uint32_t meta_lines_count() const { return meta_lines_count_; }
    const std::vector<std::string>& sample_names() const { return sample_names_; }
    const std::vector<std::string>& filter_vocab() const { return filter_vocab_; }
    const std::vector<HotInfoFieldSpec>& hot_info_fields() const { return hot_info_fields_; }

    bool read_chunk(
            uint32_t max_variants,
            uint32_t bloom_shards,
            uint32_t bloom_blocks_per_shard,
            bool include_info,
            RawChunk& out_chunk,
            std::string& err);

private:
    bool read_line();
    uint32_t intern_filter(std::string_view flt);
    void parse_info_header_line(std::string_view line);
    std::string extract_vep_summary(std::string_view vep_val) const;

    gzFile gz_ = nullptr;
    std::vector<char> line_buf_;
    size_t line_len_ = 0;
    std::string contig_;
    std::vector<std::string> sample_names_;
    uint32_t input_num_samples_ = 0;
    bool sites_only_ = false;
    std::vector<std::string> filter_vocab_;
    std::unordered_map<std::string, uint32_t> filter_map_;
    std::unordered_map<std::string, std::string> info_type_map_; // INFO ID -> "u32"|"f32"|"flag"|"str"
    std::vector<HotInfoFieldSpec> hot_info_fields_;
    std::unordered_map<std::string, size_t> hot_info_lookup_; // INFO key -> index in hot_info_fields_
    int vep_summary_hot_idx_ = -1;
    std::string vep_info_key_ = "vep"; // "vep" or "CSQ"
    int vep_col_consequence_ = 1;
    int vep_col_impact_ = 2;
    int vep_col_symbol_ = 3;
    int vep_col_hgvsp_ = 11;
    int vep_col_canonical_ = -1;
    uint32_t gt_row_bytes_ = 0;
    uint32_t meta_lines_count_ = 0;
    bool eof_ = false;
};

} // namespace ozl_vcf
