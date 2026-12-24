#include "vcf_reader.hpp"
#include "format.hpp"

#include <algorithm>
#include <cmath>
#include <cstdlib>
#include <cstring>
#include <limits>

namespace ozl_vcf {

VcfReader::~VcfReader() {
    close();
}

void VcfReader::close() {
    if (gz_) {
        gzclose(gz_);
        gz_ = nullptr;
    }
}

uint32_t VcfReader::intern_filter(std::string_view flt) {
    if (flt.size() == 4 && std::memcmp(flt.data(), "PASS", 4) == 0) return 0;
    if (flt.size() == 1 && flt[0] == '.') return 1;
    std::string key(flt);
    auto it = filter_map_.find(key);
    if (it != filter_map_.end()) return it->second;
    uint32_t id = static_cast<uint32_t>(filter_vocab_.size());
    filter_vocab_.push_back(key);
    filter_map_.emplace(std::move(key), id);
    return id;
}

bool VcfReader::read_line() {
    if (!gz_ || eof_) return false;
    size_t offset = 0;
    while (true) {
        if (offset + 65536 > line_buf_.size()) {
            line_buf_.resize(std::max<size_t>(line_buf_.size() * 2, 262144));
        }
        char* res = gzgets(gz_, line_buf_.data() + offset, static_cast<int>(line_buf_.size() - offset));
        if (!res) {
            if (offset == 0) {
                eof_ = true;
                return false;
            }
            line_len_ = offset;
            return true;
        }
        size_t chunk_len = std::strlen(res);
        offset += chunk_len;
        if (chunk_len == 0 || line_buf_[offset - 1] == '\n') {
            while (offset > 0 && (line_buf_[offset - 1] == '\n' || line_buf_[offset - 1] == '\r')) {
                --offset;
            }
            line_buf_[offset] = '\0';
            line_len_ = offset;
            return true;
        }
    }
}

bool VcfReader::open(const std::string& path, std::string& err) {
    close();
    gz_ = gzopen(path.c_str(), "rb");
    if (!gz_) {
        err = "Failed to open VCF file: " + path;
        return false;
    }
    gzbuffer(gz_, 4 * 1024 * 1024);
    line_buf_.resize(512 * 1024);
    sample_names_.clear();
    filter_vocab_ = {"PASS", "."};
    filter_map_.clear();
    filter_map_["PASS"] = 0;
    filter_map_["."] = 1;
    contig_.clear();
    meta_lines_count_ = 0;
    eof_ = false;

    while (read_line()) {
        if (line_len_ >= 2 && line_buf_[0] == '#' && line_buf_[1] == '#') {
            ++meta_lines_count_;
            continue;
        }
        if (line_len_ >= 6 && std::strncmp(line_buf_.data(), "#CHROM", 6) == 0) {
            const char* p = line_buf_.data();
            const char* end = p + line_len_;
            int col = 0;
            while (p < end) {
                const char* tab = static_cast<const char*>(std::memchr(p, '\t', static_cast<size_t>(end - p)));
                const char* tok_end = tab ? tab : end;
                if (col >= 9) {
                    sample_names_.emplace_back(p, static_cast<size_t>(tok_end - p));
                }
                ++col;
                if (!tab) break;
                p = tab + 1;
            }
            gt_row_bytes_ = (static_cast<uint32_t>(sample_names_.size()) * 2U + 7U) / 8U;
            return true;
        }
        err = "Malformed VCF header: expected #CHROM header line before data";
        return false;
    }

    err = "Empty or truncated VCF file (no #CHROM header found)";
    return false;
}

static inline const char* find_tab(const char* p, const char* end) {
    const char* t = static_cast<const char*>(std::memchr(p, '\t', static_cast<size_t>(end - p)));
    return t ? t : end;
}

static inline uint32_t parse_u32_fast(const char* p, const char* end) {
    uint32_t v = 0;
    while (p < end && *p >= '0' && *p <= '9') {
        v = v * 10U + static_cast<uint32_t>(*p - '0');
        ++p;
    }
    return v;
}

static inline float parse_float_or_nan(const char* p, const char* end) {
    if (p >= end || (*p == '.' && (p + 1 == end || p[1] == ',' || p[1] == ';'))) {
        return std::numeric_limits<float>::quiet_NaN();
    }
    char buf[64];
    size_t n = std::min<size_t>(static_cast<size_t>(end - p), sizeof(buf) - 1);
    std::memcpy(buf, p, n);
    buf[n] = '\0';
    char* ep = nullptr;
    float v = std::strtof(buf, &ep);
    if (ep == buf) return std::numeric_limits<float>::quiet_NaN();
    return v;
}

static inline bool extract_info_af(const char* info, const char* info_end, float& out_af) {
    const char* p = info;
    while (p < info_end) {
        const char* semi = static_cast<const char*>(std::memchr(p, ';', static_cast<size_t>(info_end - p)));
        const char* field_end = semi ? semi : info_end;
        const size_t flen = static_cast<size_t>(field_end - p);
        if (flen > 3 && p[0] == 'A' && p[1] == 'F' && p[2] == '=') {
            const char* val = p + 3;
            const char* comma = static_cast<const char*>(std::memchr(val, ',', static_cast<size_t>(field_end - val)));
            const char* val_end = comma ? comma : field_end;
            out_af = parse_float_or_nan(val, val_end);
            return true;
        }
        if (!semi) break;
        p = semi + 1;
    }
    return false;
}

bool VcfReader::read_chunk(
        uint32_t max_variants,
        uint32_t bloom_shards,
        uint32_t bloom_blocks_per_shard,
        bool include_info,
        RawChunk& out_chunk,
        std::string& err) {
    out_chunk.num_variants = 0;
    out_chunk.start_pos = 0;
    out_chunk.end_pos = 0;
    for (size_t i = 0; i < kNumStreams; ++i) {
        out_chunk.streams[i].clear();
    }
    out_chunk.bloom = ShardedSplitBlockBloom(bloom_shards, bloom_blocks_per_shard);

    if (eof_) return false;

    std::vector<uint32_t> positions;
    std::vector<uint8_t> allele_counts;
    std::vector<uint8_t> allele_strings;
    std::vector<float> quals;
    std::vector<uint8_t> filter_ids;
    std::vector<float> afs;
    std::vector<uint8_t> ids;
    std::vector<uint8_t> infos;
    std::vector<uint8_t> gts;

    struct GtException {
        uint64_t cell;
        std::string raw_gt;
    };
    std::vector<GtException> gt_exceptions;

    // Extra FORMAT storage (only populated if any variant in chunk has FORMAT != "GT")
    bool chunk_has_extra_fmt = false;
    struct ExtraFmtRow {
        std::string fmt;
        std::string extra_tab_fields;
    };
    std::vector<ExtraFmtRow> extra_fmt_rows;

    // Auto-detect default phasing for chunk on first standard diploid biallelic GT
    bool phase_detected = false;
    bool default_unphased = false;
    char expected_sep = '|';

    positions.reserve(max_variants);
    allele_counts.reserve(max_variants);
    allele_strings.reserve(max_variants * 6);
    quals.reserve(max_variants);
    filter_ids.reserve(max_variants);
    afs.reserve(max_variants);
    ids.reserve(max_variants * 12);
    if (include_info) infos.reserve(max_variants * 64);
    gts.reserve(static_cast<size_t>(max_variants) * gt_row_bytes_);

    const uint32_t n_samples = num_samples();

    while (positions.size() < max_variants && read_line()) {
        if (line_len_ == 0 || line_buf_[0] == '#') continue;

        const char* p = line_buf_.data();
        const char* end = p + line_len_;

        // Col 0: CHROM
        const char* c0_end = find_tab(p, end);
        if (contig_.empty()) {
            contig_.assign(p, static_cast<size_t>(c0_end - p));
        }
        if (c0_end >= end) continue;
        p = c0_end + 1;

        // Col 1: POS
        const char* c1_end = find_tab(p, end);
        uint32_t pos = parse_u32_fast(p, c1_end);
        if (c1_end >= end) continue;
        p = c1_end + 1;

        // Col 2: ID
        const char* c2_end = find_tab(p, end);
        std::string_view id_sv(p, static_cast<size_t>(c2_end - p));
        if (c2_end >= end) continue;
        p = c2_end + 1;

        // Col 3: REF
        const char* c3_end = find_tab(p, end);
        std::string_view ref_sv(p, static_cast<size_t>(c3_end - p));
        if (c3_end >= end) continue;
        p = c3_end + 1;

        // Col 4: ALT
        const char* c4_end = find_tab(p, end);
        std::string_view alt_sv(p, static_cast<size_t>(c4_end - p));
        if (c4_end >= end) continue;
        p = c4_end + 1;

        // Col 5: QUAL
        const char* c5_end = find_tab(p, end);
        float qual = parse_float_or_nan(p, c5_end);
        if (c5_end >= end) continue;
        p = c5_end + 1;

        // Col 6: FILTER
        const char* c6_end = find_tab(p, end);
        std::string_view flt_sv(p, static_cast<size_t>(c6_end - p));
        uint32_t flt_idx = intern_filter(flt_sv);
        if (c6_end >= end) continue;
        p = c6_end + 1;

        // Col 7: INFO
        const char* c7_end = find_tab(p, end);
        std::string_view info_sv(p, static_cast<size_t>(c7_end - p));
        float af = std::numeric_limits<float>::quiet_NaN();
        bool has_af = extract_info_af(p, c7_end, af);
        if (c7_end >= end) continue;
        p = c7_end + 1;

        // Col 8: FORMAT
        const char* c8_end = find_tab(p, end);
        std::string_view fmt_sv(p, static_cast<size_t>(c8_end - p));
        bool row_has_extra_fmt = !(fmt_sv.size() == 2 && fmt_sv[0] == 'G' && fmt_sv[1] == 'T');
        p = (c8_end < end) ? (c8_end + 1) : end;

        const uint32_t v_idx = static_cast<uint32_t>(positions.size());
        if (v_idx == 0) out_chunk.start_pos = pos;
        out_chunk.end_pos = pos;
        positions.push_back(pos);

        // Stream 1: REF, ALT + allele_count
        uint8_t alt_count = 1;
        for (char ch : alt_sv) {
            if (ch == ',') {
                if (alt_count < 254) ++alt_count;
            }
        }
        uint8_t total_alleles = (alt_sv == ".") ? 1 : static_cast<uint8_t>(1 + alt_count);
        allele_counts.push_back(total_alleles);
        write_uleb128(allele_strings, ref_sv.size());
        allele_strings.insert(allele_strings.end(), ref_sv.begin(), ref_sv.end());
        write_uleb128(allele_strings, alt_sv.size());
        allele_strings.insert(allele_strings.end(), alt_sv.begin(), alt_sv.end());

        // Stream 2: QUAL + exact FILTER vocab index
        quals.push_back(qual);
        write_uleb128(filter_ids, flt_idx);

        // Stream 4: ID + Sharded Bloom insert
        if (id_sv.empty() || id_sv == ".") {
            ids.push_back(0);
        } else {
            write_uleb128(ids, id_sv.size());
            ids.insert(ids.end(), id_sv.begin(), id_sv.end());
            out_chunk.bloom.insert_vcf_id(id_sv);
        }

        // Stream 6: Verbatim INFO
        if (include_info) {
            if (info_sv.empty() || info_sv == ".") {
                infos.push_back(0);
            } else {
                write_uleb128(infos, info_sv.size());
                infos.insert(infos.end(), info_sv.begin(), info_sv.end());
            }
        }

        // Stream 5 + Stream 7: FORMAT/GT + exact exceptions + extra FORMAT subfields
        const size_t gt_base = gts.size();
        gts.resize(gt_base + gt_row_bytes_, 0);
        uint8_t* gt_row = gts.data() + gt_base;

        std::string extra_fields_joined;
        if (row_has_extra_fmt) {
            if (!chunk_has_extra_fmt) {
                chunk_has_extra_fmt = true;
                extra_fmt_rows.resize(v_idx);
            }
            extra_fields_joined.reserve(n_samples * 16);
        }

        uint32_t alt_alleles_seen = 0;
        uint32_t called_alleles = 0;
        const uint64_t row_cell_base = static_cast<uint64_t>(v_idx) * n_samples;

        for (uint32_t s = 0; s < n_samples && p < end; ++s) {
            const char* cell_end = find_tab(p, end);
            const char* colon = row_has_extra_fmt
                                    ? static_cast<const char*>(std::memchr(p, ':', static_cast<size_t>(cell_end - p)))
                                    : nullptr;
            const char* gt_end = colon ? colon : cell_end;
            const size_t gt_len = static_cast<size_t>(gt_end - p);

            if (row_has_extra_fmt) {
                if (s > 0) extra_fields_joined.push_back('\t');
                if (colon && colon + 1 < cell_end) {
                    extra_fields_joined.append(colon + 1, static_cast<size_t>(cell_end - (colon + 1)));
                }
            }

            // Detect chunk default phasing from first standard biallelic diploid call
            if (!phase_detected && gt_len == 3 &&
                (p[0] == '0' || p[0] == '1') &&
                (p[1] == '|' || p[1] == '/') &&
                (p[2] == '0' || p[2] == '1')) {
                phase_detected = true;
                default_unphased = (p[1] == '/');
                expected_sep = p[1];
            }

            // Exact fast-path: 3-char biallelic diploid matching chunk default separator
            if (gt_len == 3 &&
                (p[0] == '0' || p[0] == '1') &&
                p[1] == expected_sep &&
                (p[2] == '0' || p[2] == '1')) {
                const uint8_t a0 = static_cast<uint8_t>(p[0] - '0');
                const uint8_t a1 = static_cast<uint8_t>(p[2] - '0');
                const uint8_t code = static_cast<uint8_t>(a0 | (a1 << 1));
                gt_row[s >> 2] |= static_cast<uint8_t>(code << ((s & 3U) * 2U));
                if (!has_af) {
                    called_alleles += 2;
                    alt_alleles_seen += a0 + a1;
                }
            } else {
                // Record exact GT exception in Stream 7 (missing, multiallelic, haploid, triploid, or opposite phase)
                gt_exceptions.push_back({row_cell_base + s, std::string(p, gt_len)});
                if (!has_af) {
                    // Best-effort AF fallback for exception calls
                    const char* q = p;
                    while (q < gt_end) {
                        if (*q >= '0' && *q <= '9') {
                            uint32_t allele = 0;
                            while (q < gt_end && *q >= '0' && *q <= '9') {
                                allele = allele * 10 + static_cast<uint32_t>(*q - '0');
                                ++q;
                            }
                            ++called_alleles;
                            if (allele == 1) ++alt_alleles_seen;
                        } else {
                            ++q;
                        }
                    }
                }
            }

            p = (cell_end < end) ? (cell_end + 1) : end;
        }

        if (chunk_has_extra_fmt) {
            if (row_has_extra_fmt) {
                extra_fmt_rows.push_back({std::string(fmt_sv), std::move(extra_fields_joined)});
            } else {
                extra_fmt_rows.push_back({"", ""});
            }
        }

        if (!has_af && called_alleles > 0) {
            af = static_cast<float>(alt_alleles_seen) / static_cast<float>(called_alleles);
        }
        afs.push_back(af);
    }

    const uint32_t M = static_cast<uint32_t>(positions.size());
    out_chunk.num_variants = M;
    if (M == 0) {
        return false;
    }

    // Stream 0: POS (u32[M])
    out_chunk.streams[0].resize(static_cast<size_t>(M) * sizeof(uint32_t));
    std::memcpy(out_chunk.streams[0].data(), positions.data(), out_chunk.streams[0].size());

    // Stream 1: allele_count[M] + uleb128/ascii pairs
    out_chunk.streams[1].reserve(allele_counts.size() + allele_strings.size());
    out_chunk.streams[1].insert(out_chunk.streams[1].end(), allele_counts.begin(), allele_counts.end());
    out_chunk.streams[1].insert(out_chunk.streams[1].end(), allele_strings.begin(), allele_strings.end());

    // Stream 2: qual f32[M] + filter_vocab uleb128 indices
    out_chunk.streams[2].resize(static_cast<size_t>(M) * sizeof(float));
    std::memcpy(out_chunk.streams[2].data(), quals.data(), static_cast<size_t>(M) * sizeof(float));
    out_chunk.streams[2].insert(out_chunk.streams[2].end(), filter_ids.begin(), filter_ids.end());

    // Stream 3: af f32[M]
    out_chunk.streams[3].resize(static_cast<size_t>(M) * sizeof(float));
    std::memcpy(out_chunk.streams[3].data(), afs.data(), out_chunk.streams[3].size());

    // Stream 4: IDs
    out_chunk.streams[4] = std::move(ids);

    // Stream 5: 2-bit GT fast matrix
    out_chunk.streams[5] = std::move(gts);

    // Stream 6: Verbatim INFO
    out_chunk.streams[6] = std::move(infos);

    // Stream 7: GT exceptions + default_unphased + extra FORMAT
    std::vector<uint8_t>& s7 = out_chunk.streams[7];
    uint8_t s7_flags = 0;
    if (!gt_exceptions.empty()) s7_flags |= kS7FlagHasGtExceptions;
    if (chunk_has_extra_fmt) s7_flags |= kS7FlagHasExtraFormat;
    if (default_unphased) s7_flags |= kS7FlagDefaultUnphased;
    s7.push_back(s7_flags);

    if (!gt_exceptions.empty()) {
        write_uleb128(s7, gt_exceptions.size());
        uint64_t prev_cell = 0;
        for (const auto& ex : gt_exceptions) {
            write_uleb128(s7, ex.cell - prev_cell);
            prev_cell = ex.cell;
            write_uleb128(s7, ex.raw_gt.size());
            s7.insert(s7.end(), ex.raw_gt.begin(), ex.raw_gt.end());
        }
    }

    if (chunk_has_extra_fmt) {
        for (uint32_t v = 0; v < M; ++v) {
            const auto& row = extra_fmt_rows[v];
            write_uleb128(s7, row.fmt.size());
            s7.insert(s7.end(), row.fmt.begin(), row.fmt.end());
            write_uleb128(s7, row.extra_tab_fields.size());
            s7.insert(s7.end(), row.extra_tab_fields.begin(), row.extra_tab_fields.end());
        }
    }

    (void)err;
    return true;
}

} // namespace ozl_vcf
