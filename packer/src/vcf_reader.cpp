#include "vcf_reader.hpp"
#include "format.hpp"

#include <algorithm>
#include <cmath>
#include <cstdlib>
#include <cstring>
#include <limits>
#include <sstream>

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

void VcfReader::parse_info_header_line(std::string_view line) {
    // ##INFO=<ID=AC,Number=A,Type=Integer,Description="...">
    constexpr std::string_view prefix = "##INFO=<";
    if (line.size() <= prefix.size() || line.substr(0, prefix.size()) != prefix) return;

    auto find_attr = [&](std::string_view key) -> std::string_view {
        size_t pos = line.find(key);
        if (pos == std::string_view::npos) return {};
        pos += key.size();
        size_t end = line.find_first_of(",>", pos);
        if (end == std::string_view::npos) end = line.size();
        return line.substr(pos, end - pos);
    };

    std::string_view id = find_attr("ID=");
    std::string_view type = find_attr("Type=");
    if (id.empty()) return;

    std::string mapped = "str";
    if (type == "Integer") mapped = "u32";
    else if (type == "Float") mapped = "f32";
    else if (type == "Flag") mapped = "flag";
    else mapped = "str";
    info_type_map_[std::string(id)] = mapped;

    // Parse VEP/CSQ Format: Allele|Consequence|IMPACT|SYMBOL|...
    if (id == "vep" || id == "CSQ") {
        vep_info_key_ = std::string(id);
        size_t fmt_pos = line.find("Format: ");
        if (fmt_pos != std::string_view::npos) {
            fmt_pos += 8;
            size_t fmt_end = line.find('"', fmt_pos);
            if (fmt_end == std::string_view::npos) fmt_end = line.size();
            std::string_view fmt_sv = line.substr(fmt_pos, fmt_end - fmt_pos);
            int col = 0;
            size_t p = 0;
            while (p < fmt_sv.size()) {
                size_t bar = fmt_sv.find('|', p);
                if (bar == std::string_view::npos) bar = fmt_sv.size();
                std::string_view cname = fmt_sv.substr(p, bar - p);
                if (cname == "Consequence") vep_col_consequence_ = col;
                else if (cname == "IMPACT") vep_col_impact_ = col;
                else if (cname == "SYMBOL") vep_col_symbol_ = col;
                else if (cname == "HGVSp") vep_col_hgvsp_ = col;
                else if (cname == "CANONICAL") vep_col_canonical_ = col;
                ++col;
                if (bar >= fmt_sv.size()) break;
                p = bar + 1;
            }
        }
    }
}

const std::vector<HotInfoFieldSpec>& VcfReader::configure_hot_info(
        const std::vector<std::string>& requested_keys) {
    hot_info_fields_.clear();
    hot_info_lookup_.clear();
    vep_summary_hot_idx_ = -1;

    uint32_t next_idx = static_cast<uint32_t>(kBaseNumStreams);
    for (const std::string& key : requested_keys) {
        if (key.empty() || hot_info_lookup_.count(key)) continue;
        HotInfoFieldSpec spec;
        spec.name = key;
        spec.stream_index = next_idx++;
        if (key == "vep_summary") {
            spec.type = "str";
            spec.is_virtual = true;
            vep_summary_hot_idx_ = static_cast<int>(hot_info_fields_.size());
        } else {
            auto it = info_type_map_.find(key);
            if (it != info_type_map_.end()) {
                spec.type = it->second;
            } else if (key == "AC" || key == "AN" || key == "nhomalt") {
                spec.type = "u32";
            } else {
                spec.type = "str";
            }
            spec.is_virtual = false;
        }
        hot_info_lookup_[key] = hot_info_fields_.size();
        hot_info_fields_.push_back(std::move(spec));
    }
    return hot_info_fields_;
}

std::string VcfReader::extract_vep_summary(std::string_view vep_val) const {
    if (vep_val.empty()) return {};
    // Pick canonical transcript if present, otherwise first transcript
    std::string best_first;
    size_t t_start = 0;
    while (t_start < vep_val.size()) {
        size_t comma = vep_val.find(',', t_start);
        if (comma == std::string_view::npos) comma = vep_val.size();
        std::string_view tr = vep_val.substr(t_start, comma - t_start);

        std::string_view csq, impact, sym, hgvsp, canon;
        int col = 0;
        size_t p = 0;
        while (p <= tr.size()) {
            size_t bar = tr.find('|', p);
            if (bar == std::string_view::npos) bar = tr.size();
            std::string_view tok = tr.substr(p, bar - p);
            if (col == vep_col_consequence_) csq = tok;
            else if (col == vep_col_impact_) impact = tok;
            else if (col == vep_col_symbol_) sym = tok;
            else if (col == vep_col_hgvsp_) hgvsp = tok;
            else if (col == vep_col_canonical_) canon = tok;
            ++col;
            if (bar >= tr.size()) break;
            p = bar + 1;
        }

        std::string summary;
        summary.reserve(csq.size() + impact.size() + sym.size() + hgvsp.size() + 4);
        summary.append(csq);
        summary.push_back('|');
        summary.append(impact);
        summary.push_back('|');
        summary.append(sym);
        if (!hgvsp.empty()) {
            summary.push_back('|');
            summary.append(hgvsp);
        }

        if (canon == "YES") {
            return summary;
        }
        if (best_first.empty()) {
            best_first = std::move(summary);
        }
        if (comma >= vep_val.size()) break;
        t_start = comma + 1;
    }
    return best_first;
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
    info_type_map_.clear();
    hot_info_fields_.clear();
    hot_info_lookup_.clear();
    vep_summary_hot_idx_ = -1;
    contig_.clear();
    meta_lines_count_ = 0;
    eof_ = false;

    while (read_line()) {
        if (line_len_ >= 2 && line_buf_[0] == '#' && line_buf_[1] == '#') {
            ++meta_lines_count_;
            parse_info_header_line(std::string_view(line_buf_.data(), line_len_));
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
            input_num_samples_ = static_cast<uint32_t>(sample_names_.size());
            gt_row_bytes_ = (input_num_samples_ * 2U + 7U) / 8U;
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

static inline uint32_t parse_u32_or_missing(const char* p, const char* end) {
    if (p >= end || *p == '.') return 0xFFFFFFFFU;
    const char* comma = static_cast<const char*>(std::memchr(p, ',', static_cast<size_t>(end - p)));
    const char* stop = comma ? comma : end;
    if (stop <= p || *p < '0' || *p > '9') return 0xFFFFFFFFU;
    return parse_u32_fast(p, stop);
}

static inline float parse_float_or_nan(const char* p, const char* end) {
    if (p >= end || (*p == '.' && (p + 1 == end || p[1] == ',' || p[1] == ';'))) {
        return std::numeric_limits<float>::quiet_NaN();
    }
    const char* comma = static_cast<const char*>(std::memchr(p, ',', static_cast<size_t>(end - p)));
    const char* stop = comma ? comma : end;
    char buf[64];
    size_t n = std::min<size_t>(static_cast<size_t>(stop - p), sizeof(buf) - 1);
    std::memcpy(buf, p, n);
    buf[n] = '\0';
    char* ep = nullptr;
    float v = std::strtof(buf, &ep);
    if (ep == buf) return std::numeric_limits<float>::quiet_NaN();
    return v;
}

bool VcfReader::read_chunk(
        uint32_t max_variants,
        uint32_t bloom_shards,
        uint32_t bloom_blocks_per_shard,
        bool include_info,
        RawChunk& out_chunk,
        std::string& err) {
    const size_t n_hot = hot_info_fields_.size();
    const size_t total_streams = kBaseNumStreams + n_hot;

    out_chunk.num_variants = 0;
    out_chunk.start_pos = 0;
    out_chunk.end_pos = 0;
    out_chunk.streams.assign(total_streams, {});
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

    // Hot INFO typed buffers
    std::vector<std::vector<uint32_t>> hot_u32(n_hot);
    std::vector<std::vector<float>> hot_f32(n_hot);
    std::vector<std::vector<uint8_t>> hot_flag(n_hot);
    std::vector<std::vector<uint8_t>> hot_str(n_hot);
    for (size_t k = 0; k < n_hot; ++k) {
        const std::string& t = hot_info_fields_[k].type;
        if (t == "u32") hot_u32[k].reserve(max_variants);
        else if (t == "f32") hot_f32[k].reserve(max_variants);
        else if (t == "flag") hot_flag[k].assign((max_variants + 7) / 8, 0);
        else hot_str[k].reserve(max_variants * 12);
    }

    struct GtException {
        uint64_t cell;
        std::string raw_gt;
    };
    std::vector<GtException> gt_exceptions;

    bool chunk_has_extra_fmt = false;
    struct ExtraFmtRow {
        std::string fmt;
        std::string extra_tab_fields;
    };
    std::vector<ExtraFmtRow> extra_fmt_rows;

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

    const uint32_t n_samples = num_samples();
    if (n_samples > 0) {
        gts.reserve(static_cast<size_t>(max_variants) * gt_row_bytes_);
    }

    // Reusable per-variant scratch for hot INFO extraction
    std::vector<uint32_t> row_u32(n_hot);
    std::vector<float> row_f32(n_hot);
    std::vector<uint8_t> row_flag(n_hot);
    std::vector<std::string_view> row_sv(n_hot);
    std::string row_vep_summary;
    std::string cold_info_buf;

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

        // Col 7: INFO (note: on sites-only 8-column VCFs, c7_end == end!)
        const char* c7_end = find_tab(p, end);
        std::string_view info_sv(p, static_cast<size_t>(c7_end - p));
        p = (c7_end < end) ? (c7_end + 1) : end;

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

        // Single pass over INFO: extract primary AF, Hot INFO sub-streams, and remaining Cold INFO
        float af = std::numeric_limits<float>::quiet_NaN();
        bool has_af = false;
        float fallback_af = std::numeric_limits<float>::quiet_NaN();
        bool has_fallback_af = false;

        if (n_hot > 0) {
            std::fill(row_u32.begin(), row_u32.end(), 0xFFFFFFFFU);
            std::fill(row_f32.begin(), row_f32.end(), std::numeric_limits<float>::quiet_NaN());
            std::fill(row_flag.begin(), row_flag.end(), 0);
            std::fill(row_sv.begin(), row_sv.end(), std::string_view{});
            row_vep_summary.clear();
        }
        cold_info_buf.clear();

        if (!info_sv.empty() && info_sv != ".") {
            const char* ip = info_sv.data();
            const char* iend = ip + info_sv.size();
            while (ip < iend) {
                const char* semi = static_cast<const char*>(std::memchr(ip, ';', static_cast<size_t>(iend - ip)));
                const char* fend = semi ? semi : iend;
                std::string_view tok(ip, static_cast<size_t>(fend - ip));
                if (!tok.empty()) {
                    const char* eq = static_cast<const char*>(std::memchr(tok.data(), '=', tok.size()));
                    std::string_view k_sv = eq ? std::string_view(tok.data(), static_cast<size_t>(eq - tok.data())) : tok;
                    std::string_view v_sv = eq ? std::string_view(eq + 1, static_cast<size_t>(fend - (eq + 1))) : std::string_view{};

                    // Primary AF
                    if (eq && k_sv == "AF") {
                        af = parse_float_or_nan(v_sv.data(), v_sv.data() + v_sv.size());
                        has_af = true;
                    } else if (eq && !has_af && !has_fallback_af &&
                               (k_sv == "AF_EXAC" || k_sv == "AF_TGP" || k_sv == "AF_ESP")) {
                        fallback_af = parse_float_or_nan(v_sv.data(), v_sv.data() + v_sv.size());
                        has_fallback_af = true;
                    }

                    bool promoted_non_virtual = false;
                    if (n_hot > 0) {
                        auto hit = hot_info_lookup_.find(std::string(k_sv));
                        if (hit != hot_info_lookup_.end()) {
                            size_t k_idx = hit->second;
                            const auto& spec = hot_info_fields_[k_idx];
                            if (spec.type == "u32") {
                                row_u32[k_idx] = eq ? parse_u32_or_missing(v_sv.data(), v_sv.data() + v_sv.size()) : 0xFFFFFFFFU;
                            } else if (spec.type == "f32") {
                                row_f32[k_idx] = eq ? parse_float_or_nan(v_sv.data(), v_sv.data() + v_sv.size()) : std::numeric_limits<float>::quiet_NaN();
                            } else if (spec.type == "flag") {
                                row_flag[k_idx] = 1;
                            } else {
                                row_sv[k_idx] = v_sv;
                            }
                            if (!spec.is_virtual) promoted_non_virtual = true;
                        }
                        if (vep_summary_hot_idx_ >= 0 && eq && k_sv == vep_info_key_) {
                            row_vep_summary = extract_vep_summary(v_sv);
                            row_sv[static_cast<size_t>(vep_summary_hot_idx_)] = row_vep_summary;
                        }
                    }

                    if (include_info && n_hot > 0 && !promoted_non_virtual) {
                        if (!cold_info_buf.empty()) cold_info_buf.push_back(';');
                        cold_info_buf.append(tok.data(), tok.size());
                    }
                }
                if (!semi) break;
                ip = semi + 1;
            }
        }

        if (!has_af && has_fallback_af) {
            af = fallback_af;
            has_af = true;
        }

        // Privacy-safe --sites-only mode: tally AC/AN/AF/nhomalt from sample genotypes without storing ANY sample/GT bytes!
        if (sites_only_ && input_num_samples_ > 0 && p < end) {
            const char* c8_end = find_tab(p, end);
            p = (c8_end < end) ? (c8_end + 1) : end;
            uint32_t alt_alleles_seen = 0;
            uint32_t called_alleles = 0;
            uint32_t hom_alt_seen = 0;
            for (uint32_t s = 0; s < input_num_samples_ && p <= end; ++s) {
                const char* s_end = find_tab(p, end);
                const char* gt_end = static_cast<const char*>(
                        std::memchr(p, ':', static_cast<size_t>(s_end - p)));
                const char* gt_stop = gt_end ? gt_end : s_end;
                const size_t gt_len = static_cast<size_t>(gt_stop - p);
                if (gt_len == 3 && (p[0] == '0' || p[0] == '1') && (p[1] == '|' || p[1] == '/') && (p[2] == '0' || p[2] == '1')) {
                    uint32_t a = static_cast<uint32_t>(p[0] - '0');
                    uint32_t b = static_cast<uint32_t>(p[2] - '0');
                    alt_alleles_seen += a + b;
                    called_alleles += 2;
                    if (a == 1 && b == 1) ++hom_alt_seen;
                } else {
                    const char* q = p;
                    uint32_t sample_alt = 0;
                    uint32_t sample_called = 0;
                    while (q < gt_stop) {
                        if (*q == '|' || *q == '/') { ++q; continue; }
                        if (*q == '.') { ++q; continue; }
                        uint32_t al = 0;
                        while (q < gt_stop && *q >= '0' && *q <= '9') {
                            al = al * 10U + static_cast<uint32_t>(*q - '0');
                            ++q;
                        }
                        ++sample_called;
                        if (al > 0) ++sample_alt;
                    }
                    alt_alleles_seen += sample_alt;
                    called_alleles += sample_called;
                    if (sample_called >= 2 && sample_alt == sample_called) ++hom_alt_seen;
                }
                if (s_end >= end) break;
                p = s_end + 1;
            }
            if (!has_af) {
                af = (called_alleles > 0)
                         ? static_cast<float>(static_cast<double>(alt_alleles_seen) / called_alleles)
                         : 0.0f;
                has_af = true;
            }
            for (size_t k = 0; k < n_hot; ++k) {
                if (hot_info_fields_[k].type == "u32" && row_u32[k] == 0xFFFFFFFFU) {
                    if (hot_info_fields_[k].name == "AC") row_u32[k] = alt_alleles_seen;
                    else if (hot_info_fields_[k].name == "AN") row_u32[k] = called_alleles;
                    else if (hot_info_fields_[k].name == "nhomalt") row_u32[k] = hom_alt_seen;
                }
            }
        }

        // Flush Hot INFO row values
        for (size_t k = 0; k < n_hot; ++k) {
            const std::string& t = hot_info_fields_[k].type;
            if (t == "u32") {
                hot_u32[k].push_back(row_u32[k]);
            } else if (t == "f32") {
                hot_f32[k].push_back(row_f32[k]);
            } else if (t == "flag") {
                if (row_flag[k]) {
                    hot_flag[k][v_idx >> 3] |= static_cast<uint8_t>(1U << (v_idx & 7U));
                }
            } else {
                std::string_view sv = row_sv[k];
                if (sv.empty() || sv == ".") {
                    hot_str[k].push_back(0);
                } else {
                    write_uleb128(hot_str[k], sv.size());
                    hot_str[k].insert(hot_str[k].end(), sv.begin(), sv.end());
                }
            }
        }

        // Stream 6: Cold/Overflow INFO (or full verbatim INFO when n_hot == 0)
        if (include_info) {
            std::string_view to_store = (n_hot > 0) ? std::string_view(cold_info_buf) : info_sv;
            if (to_store.empty() || to_store == ".") {
                infos.push_back(0);
            } else {
                write_uleb128(infos, to_store.size());
                infos.insert(infos.end(), to_store.begin(), to_store.end());
            }
        }

        // Stream 5 + Stream 7: FORMAT/GT (only when n_samples > 0 and not sites_only_)
        if (!sites_only_ && n_samples > 0 && p < end) {
            const char* c8_end = find_tab(p, end);
            std::string_view fmt_sv(p, static_cast<size_t>(c8_end - p));
            bool row_has_extra_fmt = !(fmt_sv.size() == 2 && fmt_sv[0] == 'G' && fmt_sv[1] == 'T');
            p = (c8_end < end) ? (c8_end + 1) : end;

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

            for (uint32_t s = 0; s < n_samples && p <= end; ++s) {
                const char* s_end = find_tab(p, end);
                const char* gt_end = static_cast<const char*>(
                        std::memchr(p, ':', static_cast<size_t>(s_end - p)));
                const char* gt_stop = gt_end ? gt_end : s_end;
                const size_t gt_len = static_cast<size_t>(gt_stop - p);

                if (row_has_extra_fmt) {
                    if (s > 0) extra_fields_joined.push_back('\t');
                    if (gt_end && gt_end + 1 < s_end) {
                        extra_fields_joined.append(gt_end + 1, static_cast<size_t>(s_end - (gt_end + 1)));
                    }
                }

                bool is_fast_biallelic = false;
                if (gt_len == 3 &&
                    (p[0] == '0' || p[0] == '1') &&
                    (p[1] == '|' || p[1] == '/') &&
                    (p[2] == '0' || p[2] == '1')) {
                    if (!phase_detected) {
                        phase_detected = true;
                        default_unphased = (p[1] == '/');
                        expected_sep = default_unphased ? '/' : '|';
                    }
                    if (p[1] == expected_sep) {
                        is_fast_biallelic = true;
                        uint8_t a = static_cast<uint8_t>(p[0] - '0');
                        uint8_t b = static_cast<uint8_t>(p[2] - '0');
                        uint8_t code = static_cast<uint8_t>((a << 1) | b);
                        gt_row[s >> 2] |= static_cast<uint8_t>(code << ((s & 3U) * 2U));
                        alt_alleles_seen += a + b;
                        called_alleles += 2;
                    }
                }

                if (!is_fast_biallelic) {
                    std::string raw_gt(p, gt_len);
                    gt_exceptions.push_back(GtException{row_cell_base + s, raw_gt});
                    const char* q = p;
                    uint8_t a_val = 0, b_val = 0;
                    int idx_al = 0;
                    while (q < gt_stop) {
                        if (*q == '|' || *q == '/') {
                            ++q;
                            continue;
                        }
                        if (*q == '.') {
                            ++idx_al;
                            ++q;
                            continue;
                        }
                        uint32_t al = 0;
                        while (q < gt_stop && *q >= '0' && *q <= '9') {
                            al = al * 10U + static_cast<uint32_t>(*q - '0');
                            ++q;
                        }
                        ++called_alleles;
                        if (al > 0) ++alt_alleles_seen;
                        if (idx_al == 0) a_val = (al > 0) ? 1 : 0;
                        else if (idx_al == 1) b_val = (al > 0) ? 1 : 0;
                        ++idx_al;
                    }
                    uint8_t code = static_cast<uint8_t>((a_val << 1) | b_val);
                    gt_row[s >> 2] |= static_cast<uint8_t>(code << ((s & 3U) * 2U));
                }

                if (s_end >= end) break;
                p = s_end + 1;
            }

            if (chunk_has_extra_fmt) {
                if (row_has_extra_fmt) {
                    extra_fmt_rows.push_back(ExtraFmtRow{std::string(fmt_sv), std::move(extra_fields_joined)});
                } else {
                    extra_fmt_rows.push_back(ExtraFmtRow{"GT", ""});
                }
            }

            if (!has_af) {
                af = (called_alleles > 0)
                         ? static_cast<float>(static_cast<double>(alt_alleles_seen) / called_alleles)
                         : 0.0f;
            }
        }

        afs.push_back(af);
    }

    const uint32_t M = static_cast<uint32_t>(positions.size());
    out_chunk.num_variants = M;
    if (M == 0) {
        return false;
    }

    // Stream 0: POS (OZLVCF04 ZigZag delta-varint ULEB128 for compact sorted coordinate coding)
    out_chunk.streams[0].reserve(static_cast<size_t>(M) * 2 + 8);
    int64_t prev_pos = 0;
    for (uint32_t i = 0; i < M; ++i) {
        const int64_t cur = static_cast<int64_t>(positions[i]);
        write_zigzag_varint(out_chunk.streams[0], cur - prev_pos);
        prev_pos = cur;
    }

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

    // Stream 5: 2-bit GT fast matrix (empty when n_samples == 0)
    out_chunk.streams[5] = std::move(gts);

    // Stream 6: Cold / Verbatim INFO
    out_chunk.streams[6] = std::move(infos);

    // Stream 7: GT exceptions + extra FORMAT (empty when n_samples == 0!)
    if (n_samples > 0) {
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
    }

    // Streams 8..8+K-1: Named Hot INFO sub-streams
    for (size_t k = 0; k < n_hot; ++k) {
        std::vector<uint8_t>& dst = out_chunk.streams[kBaseNumStreams + k];
        const std::string& t = hot_info_fields_[k].type;
        if (t == "u32") {
            dst.resize(static_cast<size_t>(M) * sizeof(uint32_t));
            std::memcpy(dst.data(), hot_u32[k].data(), dst.size());
        } else if (t == "f32") {
            dst.resize(static_cast<size_t>(M) * sizeof(float));
            std::memcpy(dst.data(), hot_f32[k].data(), dst.size());
        } else if (t == "flag") {
            dst.assign(hot_flag[k].begin(), hot_flag[k].begin() + ((M + 7) / 8));
        } else {
            dst = std::move(hot_str[k]);
        }
    }

    (void)err;
    return true;
}

} // namespace ozl_vcf
