#pragma once

#include <cstdint>
#include <cstdio>
#include <cstring>
#include <sstream>
#include <string>
#include <vector>

namespace ozl_vcf {

inline constexpr char kMagicV2[8] = {'O', 'Z', 'L', 'V', 'C', 'F', '0', '2'};
inline constexpr char kMagicV3[8] = {'O', 'Z', 'L', 'V', 'C', 'F', '0', '3'};
inline constexpr char kMagicV4[8] = {'O', 'Z', 'L', 'V', 'C', 'F', '0', '4'};
inline constexpr uint16_t kFormatVersionV2 = 2;
inline constexpr uint16_t kFormatVersionV3 = 3;
inline constexpr uint16_t kFormatVersionV4 = 4;
inline constexpr uint16_t kFlagBloomCompressed = 1 << 0;
inline constexpr uint16_t kFlagSectionMajor = 1 << 1;
inline constexpr uint16_t kFlagHasInfo = 1 << 2;
inline constexpr uint16_t kFlagHasHotInfo = 1 << 3;
inline constexpr uint16_t kFlagZstdCodec = 1 << 4;

// Base stream indices (0..7) + optional named Hot INFO streams (8..8+K-1):
// Section A  (Pan):      0=POS (ZigZag delta-varint in v4), 1=REF/ALT, 2=QUAL/FILTER, 3=AF
// Section A2 (Hot INFO): 8..8+K-1 (named typed INFO sub-streams)
// Section B  (Search):   4=ID
// Section C  (Cold INFO):6=INFO (remaining cold/overflow INFO)
// Section D  (GT):       5=GT_2BIT, 7=GT_EXCEPTIONS+EXTRA_FORMAT (empty when num_samples==0)
inline constexpr size_t kBaseNumStreams = 8;

inline constexpr uint8_t kS7FlagHasGtExceptions = 1 << 0;
inline constexpr uint8_t kS7FlagHasExtraFormat = 1 << 1;
inline constexpr uint8_t kS7FlagDefaultUnphased = 1 << 2;

struct HotInfoFieldSpec {
    std::string name;
    std::string type; // "u32" | "f32" | "flag" | "str"
    uint32_t stream_index = 0;
    bool is_virtual = false; // true for derived fields like vep_summary (keeps raw vep in Cold INFO)
};

struct ChunkIndexEntry {
    uint32_t start_pos = 0;
    uint32_t end_pos = 0;
    uint32_t num_variants = 0;
    std::vector<uint64_t> stream_offsets;
    std::vector<uint32_t> stream_lengths;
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

inline void write_zigzag_varint(std::vector<uint8_t>& out, int64_t d) {
    uint64_t zz = (static_cast<uint64_t>(d) << 1) ^ static_cast<uint64_t>(d >> 63);
    write_uleb128(out, zz);
}

inline size_t chunk_index_entry_bytes(size_t num_streams) {
    return 12 + num_streams * 12; // 3*u32 + N*u64 + N*u32
}

inline void serialize_chunk_index_entry(std::vector<uint8_t>& out, const ChunkIndexEntry& e) {
    write_u32_le(out, e.start_pos);
    write_u32_le(out, e.end_pos);
    write_u32_le(out, e.num_variants);
    for (uint64_t off : e.stream_offsets) {
        write_u64_le(out, off);
    }
    for (uint32_t len : e.stream_lengths) {
        write_u32_le(out, len);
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
    uint32_t version = 2;
    uint32_t num_streams = kBaseNumStreams;
    std::string contig;
    uint32_t num_samples = 0;
    std::vector<std::string> sample_names;
    std::vector<std::string> filter_vocab;
    std::vector<HotInfoFieldSpec> hot_info_fields;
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
           << "\"version\":" << version << ","
           << "\"layout\":\"section-major\",";
        if (version >= 4) {
            os << "\"codec\":\"zstd\",\"pos_encoding\":\"zigzag_delta_varint\",";
        }
        os << "\"num_streams\":" << num_streams << ","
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
        os << "],";
        if (!hot_info_fields.empty()) {
            os << "\"hot_info_fields\":[";
            for (size_t i = 0; i < hot_info_fields.size(); ++i) {
                if (i) os << ',';
                os << "{\"name\":\"" << json_escape(hot_info_fields[i].name)
                   << "\",\"type\":\"" << json_escape(hot_info_fields[i].type)
                   << "\",\"stream_index\":" << hot_info_fields[i].stream_index << "}";
            }
            os << "],";
        }
        os << "\"chunk_variants\":" << chunk_variants << ","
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
