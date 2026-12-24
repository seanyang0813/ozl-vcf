#pragma once

#include <cstdint>
#include <cstdio>
#include <cstring>
#include <sstream>
#include <string>
#include <vector>

namespace ozl_vcf {

inline constexpr char kMagicV2[8] = {'O', 'Z', 'L', 'V', 'C', 'F', '0', '2'};
inline constexpr uint16_t kFormatVersionV2 = 2;
inline constexpr uint16_t kFlagBloomCompressed = 1 << 0;
inline constexpr uint16_t kFlagSectionMajor = 1 << 1;
inline constexpr uint16_t kFlagHasInfo = 1 << 2;

// Stream indices in v0.2:
// Section A (Pan):    0=POS, 1=REF/ALT, 2=QUAL/FILTER, 3=AF
// Section B (Search): 4=ID
// Section C (Annot):  6=INFO (verbatim)
// Section D (GT):     5=GT_2BIT, 7=GT_EXCEPTIONS+EXTRA_FORMAT
inline constexpr size_t kNumStreams = 8;
inline constexpr size_t kChunkIndexEntryBytes = 108; // 3*u32 + 8*u64 + 8*u32 = 12 + 64 + 32

inline constexpr uint8_t kS7FlagHasGtExceptions = 1 << 0;
inline constexpr uint8_t kS7FlagHasExtraFormat = 1 << 1;
inline constexpr uint8_t kS7FlagDefaultUnphased = 1 << 2;

struct ChunkIndexEntry {
    uint32_t start_pos = 0;
    uint32_t end_pos = 0;
    uint32_t num_variants = 0;
    uint64_t stream_offsets[kNumStreams] = {0};
    uint32_t stream_lengths[kNumStreams] = {0};
};

inline void write_u16_le(std::vector<uint8_t>& out, uint16_t v) {
    out.push_back(static_cast<uint8_t>(v & 0xFF));
    out.push_back(static_cast<uint8_t>((v >> 8) & 0xFF));
}

inline void write_u32_le(std::vector<uint8_t>& out, uint32_t v) {
    out.push_back(static_cast<uint8_t>(v & 0xFF));
    out.push_back(static_cast<uint8_t>((v >> 8) & 0xFF));
    out.push_back(static_cast<uint8_t>((v >> 16) & 0xFF));
    out.push_back(static_cast<uint8_t>((v >> 24) & 0xFF));
}

inline void write_u64_le(std::vector<uint8_t>& out, uint64_t v) {
    for (int i = 0; i < 8; ++i) {
        out.push_back(static_cast<uint8_t>((v >> (i * 8)) & 0xFF));
    }
}

inline void write_uleb128(std::vector<uint8_t>& out, uint64_t v) {
    while (v >= 0x80ULL) {
        out.push_back(static_cast<uint8_t>((v & 0x7FULL) | 0x80ULL));
        v >>= 7;
    }
    out.push_back(static_cast<uint8_t>(v));
}

inline void serialize_chunk_index_entry(std::vector<uint8_t>& out, const ChunkIndexEntry& e) {
    write_u32_le(out, e.start_pos);
    write_u32_le(out, e.end_pos);
    write_u32_le(out, e.num_variants);
    for (size_t i = 0; i < kNumStreams; ++i) {
        write_u64_le(out, e.stream_offsets[i]);
    }
    for (size_t i = 0; i < kNumStreams; ++i) {
        write_u32_le(out, e.stream_lengths[i]);
    }
}

inline std::string json_escape(const std::string& s) {
    std::string res;
    res.reserve(s.size() + 2);
    for (unsigned char c : s) {
        switch (c) {
            case '"': res += "\\\""; break;
            case '\\': res += "\\\\"; break;
            case '\b': res += "\\b"; break;
            case '\f': res += "\\f"; break;
            case '\n': res += "\\n"; break;
            case '\r': res += "\\r"; break;
            case '\t': res += "\\t"; break;
            default:
                if (c < 0x20) {
                    char buf[8];
                    std::snprintf(buf, sizeof(buf), "\\u%04x", c);
                    res += buf;
                } else {
                    res.push_back(static_cast<char>(c));
                }
        }
    }
    return res;
}

struct ContainerHeaderV2 {
    std::string contig;
    uint32_t num_samples = 0;
    std::vector<std::string> sample_names;
    std::vector<std::string> filter_vocab;
    uint32_t chunk_variants = 3072;
    uint32_t num_chunks = 0;
    uint32_t gt_row_bytes = 0;
    bool has_info = true;
    uint64_t index_offset = 0;
    uint32_t index_len = 0;
    uint32_t bloom_shards = 16;
    uint32_t bloom_blocks_per_chunk_per_shard = 0;
    std::vector<uint64_t> bloom_shard_offsets;
    std::vector<uint32_t> bloom_shard_lengths;
    uint32_t vcf_meta_lines_count = 0;

    std::string to_json(size_t pad_to_size = 0) const {
        std::ostringstream os;
        os << "{"
           << "\"version\":2,"
           << "\"layout\":\"section-major\","
           << "\"contig\":\"" << json_escape(contig) << "\","
           << "\"num_samples\":" << num_samples << ","
           << "\"sample_names\":[";
        for (size_t i = 0; i < sample_names.size(); ++i) {
            if (i) os << ',';
            os << '"' << json_escape(sample_names[i]) << '"';
        }
        os << "],\"filter_vocab\":[";
        for (size_t i = 0; i < filter_vocab.size(); ++i) {
            if (i) os << ',';
            os << '"' << json_escape(filter_vocab[i]) << '"';
        }
        os << "],"
           << "\"chunk_variants\":" << chunk_variants << ","
           << "\"num_chunks\":" << num_chunks << ","
           << "\"gt_row_bytes\":" << gt_row_bytes << ","
           << "\"has_info\":" << (has_info ? "true" : "false") << ","
           << "\"index_offset\":" << index_offset << ","
           << "\"index_len\":" << index_len << ","
           << "\"bloom_shards\":" << bloom_shards << ","
           << "\"bloom_blocks_per_chunk_per_shard\":" << bloom_blocks_per_chunk_per_shard << ","
           << "\"bloom_shard_offsets\":[";
        for (size_t i = 0; i < bloom_shard_offsets.size(); ++i) {
            if (i) os << ',';
            os << bloom_shard_offsets[i];
        }
        os << "],\"bloom_shard_lengths\":[";
        for (size_t i = 0; i < bloom_shard_lengths.size(); ++i) {
            if (i) os << ',';
            os << bloom_shard_lengths[i];
        }
        os << "],\"vcf_meta_lines_count\":" << vcf_meta_lines_count
           << "}";
        std::string s = os.str();
        if (pad_to_size > s.size()) {
            s.append(pad_to_size - s.size(), ' ');
        }
        return s;
    }
};

} // namespace ozl_vcf
