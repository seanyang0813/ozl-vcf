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

    // 8 raw uncompressed stream payloads ready for OpenZL compression
    std::vector<uint8_t> streams[kNumStreams];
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

    const std::string& contig() const { return contig_; }
    uint32_t num_samples() const { return static_cast<uint32_t>(sample_names_.size()); }
    uint32_t gt_row_bytes() const { return gt_row_bytes_; }
    uint32_t meta_lines_count() const { return meta_lines_count_; }
    const std::vector<std::string>& sample_names() const { return sample_names_; }
    const std::vector<std::string>& filter_vocab() const { return filter_vocab_; }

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

    gzFile gz_ = nullptr;
    std::vector<char> line_buf_;
    size_t line_len_ = 0;
    std::string contig_;
    std::vector<std::string> sample_names_;
    std::vector<std::string> filter_vocab_;
    std::unordered_map<std::string, uint32_t> filter_map_;
    uint32_t gt_row_bytes_ = 0;
    uint32_t meta_lines_count_ = 0;
    bool eof_ = false;
};

} // namespace ozl_vcf
