#!/usr/bin/env python3
"""
Empirical Credibility Ablation #2: Sorted Zstd Parquet (pyarrow) vs. ozl-vcf v0.3 on Sites-Only VCFs

Builds real, lossless Sorted Zstd Parquet files (row_group_size=3072 matching ozl-vcf's chunk size,
AND row_group_size=16384 standard analytical default) from:
  1. data/corpus/clinvar_chr17.vcf.gz (279k clinical variants, 8 Hot INFO cols + lossless cold INFO)
  2. data/corpus/gnomad_v41_chr21_demo.vcf.gz (APP/SOD1 locus, 11 Hot INFO cols + lossless cold INFO)

Measures:
  - Total file size (BGZF vs Parquet-RG3072 vs Parquet-RG16384 vs ozl-vcf v0.3)
  - Parquet footer/metadata size vs ozl-vcf header+index size
  - Exact HTTP Range wire bytes to fetch a target locus with row-group min/max pruning AND column projection
    (reading only hot site + hot INFO columns, skipping id & cold info — identical to hyparquet / DuckDB-WASM)
  - Exact HTTP Range Request count (raw disjoint column chunks AND coalesced with 16 KB gap tolerance),
    demonstrating row-group-major interleaving vs section-major contiguity.
"""

import gzip
import json
import os
import struct
import time
import pyarrow as pa
import pyarrow.parquet as pq

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CORPUS = os.path.join(ROOT, "data", "corpus")
TMP_DIR = os.path.join(ROOT, "benchmark", "_tmp_parquet")
os.makedirs(TMP_DIR, exist_ok=True)


def parse_ozl_header_and_query(ozl_path, start_pos, end_pos, hot_stream_names):
    """Exact byte-level accounting of ozl-vcf v0.3 header/index and projected regional query."""
    file_size = os.path.getsize(ozl_path)
    with open(ozl_path, "rb") as f:
        fixed = f.read(16)
        version = struct.unpack_from("<H", fixed, 8)[0]
        header_len = struct.unpack_from("<I", fixed, 12)[0]
        header = json.loads(f.read(header_len).decode("utf-8"))
        f.seek(header["index_offset"])
        idx_buf = f.read(header["index_len"])

    num_streams = header.get("num_streams", 8)
    entry_bytes = 12 + num_streams * 12
    chunks = []
    for i in range(header["num_chunks"]):
        base = i * entry_bytes
        s_pos, e_pos, n_var = struct.unpack_from("<III", idx_buf, base)
        offs = list(struct.unpack_from(f"<{num_streams}Q", idx_buf, base + 12))
        lens = list(struct.unpack_from(f"<{num_streams}I", idx_buf, base + 12 + num_streams * 8))
        chunks.append((i, s_pos, e_pos, n_var, offs, lens))

    hot_map = {hf["name"]: hf["stream_index"] for hf in header.get("hot_info_fields", [])}
    stream_indices = [0, 1, 2, 3]  # pos, alleles, qual_filter, af
    for name in hot_stream_names:
        if name in hot_map:
            stream_indices.append(hot_map[name])

    overlapping = [ch for ch in chunks if ch[2] >= start_pos and ch[1] <= end_pos]
    spans = []
    for ch in overlapping:
        for s_idx in stream_indices:
            length = ch[5][s_idx]
            if length > 0:
                off = ch[4][s_idx]
                spans.append((off, off + length))

    raw_bytes = sum(e - s for s, e in spans)
    coalesced = coalesce_spans(spans, max_gap=16384)
    coalesced_bytes = sum(e - s for s, e in coalesced)
    return {
        "file_bytes": file_size,
        "header_plus_index_bytes": 16 + header_len + header["index_len"],
        "overlapping_chunks": len(overlapping),
        "raw_span_count": len(spans),
        "raw_wire_bytes": raw_bytes,
        "coalesced_requests_16k": len(coalesced),
        "coalesced_wire_bytes_16k": coalesced_bytes,
    }


def coalesce_spans(spans, max_gap=16384):
    if not spans:
        return []
    ordered = sorted(spans, key=lambda x: x[0])
    merged = [list(ordered[0])]
    for s, e in ordered[1:]:
        if s <= merged[-1][1] + max_gap:
            if e > merged[-1][1]:
                merged[-1][1] = e
        else:
            merged.append([s, e])
    return [(a, b) for a, b in merged]


def parse_info(info_str):
    out = {}
    if not info_str or info_str == ".":
        return out
    for tok in info_str.split(";"):
        eq = tok.find("=")
        if eq == -1:
            out[tok] = True
        else:
            out[tok[:eq]] = tok[eq + 1 :]
    return out


def first_float(val):
    if val is None or val is True:
        return None
    s = val.split(",", 1)[0]
    if s == "." or s == "":
        return None
    try:
        return float(s)
    except ValueError:
        return None


def first_int(val):
    if val is None or val is True:
        return None
    s = val.split(",", 1)[0]
    if s == "." or s == "":
        return None
    try:
        return int(s)
    except ValueError:
        return None


def extract_vep_summary(vep_str):
    if not vep_str or vep_str is True:
        return ""
    first = vep_str.split(",", 1)[0]
    parts = first.split("|")
    if len(parts) >= 4:
        return f"{parts[1]}|{parts[2]}|{parts[3]}"
    return first[:64]


def load_vcf_to_arrow(vcf_gz_path, hot_specs):
    """Parse VCF into lossless Arrow Table with typed hot columns + full info_cold string."""
    t0 = time.perf_counter()
    pos_col = []
    ref_col = []
    alt_col = []
    qual_col = []
    filter_col = []
    af_col = []
    id_col = []
    info_cold_col = []
    hot_cols = {name: [] for name, _ in hot_specs}

    with gzip.open(vcf_gz_path, "rt", encoding="utf-8", errors="replace") as f:
        for line in f:
            if not line or line[0] == "#":
                continue
            parts = line.rstrip("\n").split("\t")
            if len(parts) < 8:
                continue
            pos = int(parts[1])
            vid = parts[2]
            ref = parts[3]
            alt = parts[4]
            q_str = parts[5]
            qual = float(q_str) if q_str != "." else float("nan")
            flt = parts[6]
            info_str = parts[7]
            imap = parse_info(info_str)

            af = first_float(imap.get("AF"))
            if af is None:
                ac = first_int(imap.get("AC"))
                an = first_int(imap.get("AN"))
                if ac is not None and an and an > 0:
                    af = ac / an
                else:
                    af = float("nan")

            pos_col.append(pos)
            ref_col.append(ref)
            alt_col.append(alt)
            qual_col.append(qual)
            filter_col.append(flt)
            af_col.append(af)
            id_col.append(vid)
            info_cold_col.append(info_str)

            for name, typ in hot_specs:
                if name == "vep_summary":
                    hot_cols[name].append(extract_vep_summary(imap.get("vep")))
                elif typ == "u32":
                    hot_cols[name].append(first_int(imap.get(name)))
                elif typ == "f32":
                    hot_cols[name].append(first_float(imap.get(name)))
                else:
                    v = imap.get(name)
                    hot_cols[name].append("" if v is None or v is True else str(v))

    arrays = {
        "pos": pa.array(pos_col, type=pa.uint32()),
        "ref": pa.array(ref_col, type=pa.string()),
        "alt": pa.array(alt_col, type=pa.string()),
        "qual": pa.array(qual_col, type=pa.float32()),
        "filter": pa.array(filter_col, type=pa.string()),
        "af": pa.array(af_col, type=pa.float32()),
        "id": pa.array(id_col, type=pa.string()),
    }
    for name, typ in hot_specs:
        if typ == "u32":
            arrays[f"info_{name}"] = pa.array(hot_cols[name], type=pa.uint32())
        elif typ == "f32":
            arrays[f"info_{name}"] = pa.array(hot_cols[name], type=pa.float32())
        else:
            arrays[f"info_{name}"] = pa.array(hot_cols[name], type=pa.string())
    arrays["info_cold"] = pa.array(info_cold_col, type=pa.string())

    table = pa.table(arrays)
    parse_secs = time.perf_counter() - t0
    return table, parse_secs


def measure_parquet_query(pq_path, start_pos, end_pos, projected_cols):
    """Exact byte-level Parquet HTTP Range accounting with row-group stats pruning + column projection."""
    file_size = os.path.getsize(pq_path)
    with open(pq_path, "rb") as f:
        f.seek(file_size - 8)
        footer_len = struct.unpack("<I", f.read(4))[0]

    pf = pq.ParquetFile(pq_path)
    meta = pf.metadata
    schema_names = [meta.schema.column(i).name for i in range(meta.num_columns)]
    pos_col_idx = schema_names.index("pos")
    proj_indices = [schema_names.index(c) for c in projected_cols if c in schema_names]

    overlapping_rgs = []
    spans = []
    for rg_idx in range(meta.num_row_groups):
        rg = meta.row_group(rg_idx)
        pos_stats = rg.column(pos_col_idx).statistics
        rg_min = pos_stats.min
        rg_max = pos_stats.max
        if rg_max < start_pos or rg_min > end_pos:
            continue
        overlapping_rgs.append(rg_idx)
        for c_idx in proj_indices:
            col = rg.column(c_idx)
            # Determine exact start offset (dictionary page offset if present, else data page offset)
            off = col.dictionary_page_offset if col.has_dictionary_page and col.dictionary_page_offset is not None else col.data_page_offset
            length = col.total_compressed_size
            spans.append((off, off + length))

    raw_bytes = sum(e - s for s, e in spans)
    coalesced = coalesce_spans(spans, max_gap=16384)
    coalesced_bytes = sum(e - s for s, e in coalesced)
    return {
        "file_bytes": file_size,
        "footer_bytes": footer_len + 8,
        "num_row_groups": meta.num_row_groups,
        "overlapping_row_groups": len(overlapping_rgs),
        "raw_col_chunks": len(spans),
        "raw_wire_bytes": raw_bytes,
        "coalesced_requests_16k": len(coalesced),
        "coalesced_wire_bytes_16k": coalesced_bytes,
    }


CASES = [
    {
        "id": "clinvar_chr17",
        "label": "ClinVar GRCh37 chr17 (279,327 variants, 8 Hot INFO)",
        "vcf_gz": "clinvar_chr17.vcf.gz",
        "ozl": "clinvar_chr17.vcf.ozl",
        "hot_specs": [
            ("CLNSIG", "str"),
            ("CLNREVSTAT", "str"),
            ("CLNDN", "str"),
            ("GENEINFO", "str"),
            ("CLNVC", "str"),
            ("MC", "str"),
            ("AF_ESP", "f32"),
            ("AF_EXAC", "f32"),
        ],
        "queries": [
            {"name": "BRCA1 (81 kb)", "start": 41196312, "end": 41277500, "hot": ["CLNSIG", "GENEINFO", "CLNDN", "CLNREVSTAT"]},
            {"name": "chr17 1 Mb pan (41M-42M)", "start": 41000000, "end": 42000000, "hot": ["CLNSIG", "GENEINFO", "CLNDN", "CLNREVSTAT"]},
            {"name": "chr17 10 Mb wide pan (35M-45M)", "start": 35000000, "end": 45000000, "hot": ["CLNSIG", "GENEINFO", "CLNDN", "CLNREVSTAT"]},
        ],
    },
    {
        "id": "gnomad_v41_chr21_demo",
        "label": "gnomAD v4.1 Exomes chr21 APP/SOD1 (11 Hot INFO)",
        "vcf_gz": "gnomad_v41_chr21_demo.vcf.gz",
        "ozl": "gnomad_v41_chr21_demo.vcf.ozl",
        "hot_specs": [
            ("AC", "u32"),
            ("AN", "u32"),
            ("nhomalt", "u32"),
            ("grpmax", "str"),
            ("fafmax_faf95_max", "f32"),
            ("AF_afr", "f32"),
            ("AF_amr", "f32"),
            ("AF_eas", "f32"),
            ("AF_nfe", "f32"),
            ("AF_sas", "f32"),
            ("vep_summary", "str"),
        ],
        "queries": [
            {"name": "APP gene (292 kb)", "start": 25880000, "end": 26172000, "hot": ["vep_summary", "AC", "AN", "nhomalt", "grpmax", "AF_afr", "AF_amr", "AF_eas", "AF_nfe", "AF_sas"]},
            {"name": "APP+SOD1 5 Mb pan (25M-30M)", "start": 25000000, "end": 30000000, "hot": ["vep_summary", "AC", "AN", "nhomalt", "grpmax", "AF_afr", "AF_amr", "AF_eas", "AF_nfe", "AF_sas"]},
        ],
    },
]


def main():
    out = {"generatedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "pyarrowVersion": pa.__version__, "cases": []}

    for case in CASES:
        vcf_path = os.path.join(CORPUS, case["vcf_gz"])
        ozl_path = os.path.join(CORPUS, case["ozl"])
        bgzip_bytes = os.path.getsize(vcf_path)
        print(f"\n=== [{case['id']}] {case['label']} ===")
        table, parse_secs = load_vcf_to_arrow(vcf_path, case["hot_specs"])
        print(f"  Parsed {table.num_rows:,} variants in {parse_secs:.2f}s")

        case_res = {
            "id": case["id"],
            "label": case["label"],
            "numVariants": table.num_rows,
            "bgzipBytes": bgzip_bytes,
            "ozlBytes": os.path.getsize(ozl_path),
            "parquetConfigs": {},
            "queries": [],
        }

        pq_paths = {}
        for rg_size in (3072, 16384):
            pq_path = os.path.join(TMP_DIR, f"{case['id']}_rg{rg_size}_zstd3.parquet")
            t0 = time.perf_counter()
            pq.write_table(
                table,
                pq_path,
                compression="zstd",
                compression_level=3,
                row_group_size=rg_size,
                use_dictionary=True,
                write_statistics=True,
            )
            write_secs = time.perf_counter() - t0
            pq_size = os.path.getsize(pq_path)
            pq_paths[rg_size] = pq_path
            case_res["parquetConfigs"][f"zstd3_rg{rg_size}"] = {
                "fileBytes": pq_size,
                "writeSecs": round(write_secs, 3),
                "ratioVsBgzip": round(bgzip_bytes / pq_size, 2),
            }
            print(f"  Parquet (Zstd-3, RG={rg_size}): {pq_size/1e6:.2f} MB (write {write_secs:.2f}s) vs ozl-vcf {case_res['ozlBytes']/1e6:.2f} MB vs bgzip {bgzip_bytes/1e6:.2f} MB")

        for q in case["queries"]:
            proj = ["pos", "ref", "alt", "qual", "filter", "af"] + [f"info_{h}" for h in q["hot"]]
            ozl_q = parse_ozl_header_and_query(ozl_path, q["start"], q["end"], q["hot"])
            pq_3072_q = measure_parquet_query(pq_paths[3072], q["start"], q["end"], proj)
            pq_16384_q = measure_parquet_query(pq_paths[16384], q["start"], q["end"], proj)
            print(f"  Query '{q['name']}':")
            print(f"    ozl-vcf v0.3:        wire={ozl_q['coalesced_wire_bytes_16k']/1024:.1f} KB, reqs={ozl_q['coalesced_requests_16k']} (raw {ozl_q['raw_wire_bytes']/1024:.1f} KB, {ozl_q['overlapping_chunks']} chunks)")
            print(f"    Parquet (RG=3072):   wire={pq_3072_q['coalesced_wire_bytes_16k']/1024:.1f} KB, reqs={pq_3072_q['coalesced_requests_16k']} (raw {pq_3072_q['raw_wire_bytes']/1024:.1f} KB, {pq_3072_q['overlapping_row_groups']} RGs)")
            print(f"    Parquet (RG=16384):  wire={pq_16384_q['coalesced_wire_bytes_16k']/1024:.1f} KB, reqs={pq_16384_q['coalesced_requests_16k']} (raw {pq_16384_q['raw_wire_bytes']/1024:.1f} KB, {pq_16384_q['overlapping_row_groups']} RGs)")
            case_res["queries"].append({
                "name": q["name"],
                "start": q["start"],
                "end": q["end"],
                "ozlVcf": ozl_q,
                "parquetRg3072": pq_3072_q,
                "parquetRg16384": pq_16384_q,
            })

        out["cases"].append(case_res)

    out_path = os.path.join(ROOT, "benchmark", "ablation_parquet_results.json")
    with open(out_path, "w") as f:
        json.dump(out, f, indent=2)
    print(f"\nWrote {out_path}")


if __name__ == "__main__":
    main()
