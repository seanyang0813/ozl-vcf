# ozl-vcf v0.2 Reproducible Benchmark Report

Generated: `2026-12-24T04:13:50.781Z` | Format: **`OZLVCF02`** (section-major columnar OpenZL container, 16-shard Bloom, lossless VCF 4.3)

## 1. Claim & Executive Summary

> **Claim tested:** *`ozl-vcf` can serve a complete, standards-compliant genomic dataset through static object storage (HTTP Range + CORS, zero backend), with substantially lower bandwidth, interactive latency, and hosting cost than established `bgzip + tabix` infrastructure.*

- **5-Chromosome 1000G Phase 3 Corpus** (`chr17, chr19, chr20, chr21, chr22`, 2,504 samples, **8,183,720 variants**):
  - Total size: **367.67 MB** lossless `.vcf.ozl` (including verbatim `INFO`, exact GT exceptions, and 16-shard Bloom) vs **1496.21 MB** `.vcf.gz` (**4.07× smaller**).
  - Site/AF metadata (`Section A`) across all 8,183,720 variants is only **21.49 MB** (5.8% of file size), laid out contiguously so multi-megabase scans coalesce into **1 HTTP Range request**.
- **Independent 30× GRCh38 Cohort** (`nygc30x_chr22_3202s`, 3,202 samples, 1,066,557 variants): **94.15 MB** lossless `.vcf.ozl` vs **425.05 MB** `.vcf.gz` (**4.51× smaller**).
- **Slim Site+GT Profile** (`1kgp3_chr17 --no-info`): **80.92 MB** vs **414.49 MB** (**5.12× smaller**, well under the 90 MB v0.1 gate).
- **Exact VCF 4.3 Semantic Equivalence:** **PASS (100.00% exact, 0 mismatches)** across synthetic torture fixture + real 1000G Phase 3 + NYGC 30× GRCh38 (missing genotypes, mixed phasing `|`/`/`, multiallelic GTs, haploid/triploid calls, non-`PASS` filters, verbatim `INFO`, and extra `FORMAT` fields).

## 2. Multi-Chromosome & Multi-Dataset Compression

All files packed with `--chunk-size 3072 --bloom-bits 18 --bloom-shards 16`. Full lossless v0.2 stores verbatim `INFO` (Section C) and exact GT exceptions/extra `FORMAT` (Stream 7).

| Dataset | Contig | Samples | Variants | `.vcf.gz` | `.vcf.ozl` (v0.2) | Ratio | Sec A (Site/AF) | Sec C (INFO) | Sec D (GT+Exc) | Decode MB/s |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `1kgp3_chr17` | `17` | 2,504 | 2,329,288 | 414.49 MB | **102.65 MB** | **4.04×** | 6.08 MB | 21.72 MB | 60.29 MB | 2525 |
| `1kgp3_chr19` | `19` | 2,504 | 1,832,506 | 342.86 MB | **84.13 MB** | **4.08×** | 4.82 MB | 17.41 MB | 50.44 MB | 1919 |
| `1kgp3_chr20` | `20` | 2,504 | 1,812,841 | 325.85 MB | **78.65 MB** | **4.14×** | 4.74 MB | 16.81 MB | 45.77 MB | 1946 |
| `1kgp3_chr21` | `21` | 2,504 | 1,105,538 | 208.49 MB | **50.53 MB** | **4.13×** | 2.94 MB | 10.46 MB | 30.22 MB | 1977 |
| `1kgp3_chr22` | `22` | 2,504 | 1,103,547 | 204.52 MB | **51.71 MB** | **3.96×** | 2.91 MB | 10.56 MB | 31.34 MB | 2298 |
| `1kgp3_chr22_100s` | `22` | 100 | 1,103,547 | 32.60 MB | **21.46 MB** | **1.52×** | 2.91 MB | 10.40 MB | 1.28 MB | 1226 |
| `nygc30x_chr22_3202s` | `chr22` | 3,202 | 1,066,557 | 425.05 MB | **94.15 MB** | **4.51×** | 3.33 MB | 42.20 MB | 42.77 MB | 2318 |
| `1kgp3_chr17_slim` (`--no-info`) | `17` | 2,504 | 2,329,288 | 414.49 MB | **80.92 MB** | **5.12×** | 6.08 MB | 0.00 MB | 60.29 MB | 2250 |

## 3. Exact VCF 4.3 Semantic Equivalence Verification

| Suite | Variants Checked | GT Cells Verified | Exceptions (missing/multiallelic/unphased/ploidy) | Non-PASS Filters | Extra FORMAT Rows | Mismatches | Status |
|---|---:|---:|---:|---:|---:|---:|---|
| `semantic_torture (VCF 4.3 edge cases)` | 500 | 32,000 | 17,957 | 400 | 167 | **0** | **PASS** |
| `1kgp3_chr17 (2,504s, BRCA1 20kb)` | 469 | 1,174,376 | 8 | 0 | 0 | **0** | **PASS** |
| `1kgp3_chr22_100s (100s, 50kb)` | 1,636 | 163,600 | 85 | 0 | 0 | **0** | **PASS** |
| `nygc30x_chr22_3202s (3,202s GRCh38, 25kb)` | 654 | 2,094,108 | 0 | 654 | 0 | **0** | **PASS** |

## 4. Real Browser Interactive Latency (Chromium CDP Network Emulation)

Measured in headless Chromium (`google-chrome-stable`) with `Network.setCacheDisabled(true)` and CDP `Network.emulateNetworkConditions` across two realistic network profiles:
- **Fast Broadband:** 100 Mbps down / 20 Mbps up / **15 ms RTT**
- **High-Latency Mobile:** 10 Mbps down / 2 Mbps up / **120 ms RTT**

### 4.1 Cold Browser Session (Fresh Context: `open()` + First 1 Mb Pan)

| Dataset | Network | `@ozl/vcf` Open | `@ozl/vcf` Pan | **`@ozl/vcf` Total** | `bgzip+tabix` Open | `bgzip+tabix` Pan | **`bgzip+tabix` Total** | Speedup | Wire Bytes (`ozl` vs `tabix`) |
|---|---|---:|---:|---:|---:|---:|---:|---:|---|
| 1000G Phase 3 chr22 (100 samples) | Broadband 15ms | 175 ms | 65 ms | **240 ms** | 81 ms | 190 ms | 270 ms | **1.1×** | 66.7 KB vs 834.3 KB |
| 1000G Phase 3 chr22 (100 samples) | Mobile 120ms | 1.45 s | 218 ms | **1.67 s** | 456 ms | 881 ms | 1.34 s | **0.8×** | 66.7 KB vs 834.3 KB |
| 1000G Phase 3 chr17 (2,504 samples) | Broadband 15ms | 173 ms | 74 ms | **247 ms** | 85 ms | 1.25 s | 1.33 s | **5.4×** | 81.2 KB vs 5.11 MB |
| 1000G Phase 3 chr17 (2,504 samples) | Mobile 120ms | 1.50 s | 232 ms | **1.73 s** | 508 ms | 5.24 s | 5.75 s | **3.3×** | 81.2 KB vs 5.11 MB |
| 1000G 30x NYGC GRCh38 chr22 (3,202 samples) | Broadband 15ms | 174 ms | 92 ms | **265 ms** | 90 ms | 2.73 s | 2.82 s | **10.6×** | 106.6 KB vs 12.01 MB |
| 1000G 30x NYGC GRCh38 chr22 (3,202 samples) | Mobile 120ms | 1.46 s | 269 ms | **1.73 s** | 479 ms | 11.85 s | 12.33 s | **7.1×** | 106.6 KB vs 12.01 MB |

### 4.2 Warm Session Regional & Multi-Region Workloads

| Dataset | Network | Workload | `@ozl/vcf` Time | `@ozl/vcf` Reqs | `@ozl/vcf` Bytes | `bgzip+tabix` Time | `bgzip+tabix` Reqs | `bgzip+tabix` Bytes | Latency Speedup | Byte Reduction |
|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|
| 100s (`1kgp3_chr22_100s`) | Broadband 15ms | 1 Mb Pan (site/AF) | **58 ms** | 1 | 102.3 KB | 269 ms | 1 | 1.23 MB | **4.7×** | **12.3×** |
| 100s (`1kgp3_chr22_100s`) | Broadband 15ms | 5 Mb Rare Triage (AF<0.001) | **83 ms** | 1 | 401.3 KB | 853 ms | 1 | 4.37 MB | **10.2×** | **11.2×** |
| 100s (`1kgp3_chr22_100s`) | Broadband 15ms | 50 kb Full Genotypes | **25 ms** | 2 | 21.1 KB | 30 ms | 1 | 58.9 KB | **1.2×** | **2.8×** |
| 100s (`1kgp3_chr22_100s`) | Broadband 15ms | 100-Region Exon Batch | **45 ms** | 1 | 167.3 KB | 605 ms | 97 | 9.95 MB | **13.5×** | **60.9×** |
| 100s (`1kgp3_chr22_100s`) | Mobile 120ms | 1 Mb Pan (site/AF) | **235 ms** | 1 | 102.3 KB | 1.28 s | 1 | 1.23 MB | **5.4×** | **12.3×** |
| 100s (`1kgp3_chr22_100s`) | Mobile 120ms | 5 Mb Rare Triage (AF<0.001) | **484 ms** | 1 | 401.3 KB | 4.30 s | 1 | 4.37 MB | **8.9×** | **11.2×** |
| 100s (`1kgp3_chr22_100s`) | Mobile 120ms | 50 kb Full Genotypes | **144 ms** | 2 | 21.1 KB | 181 ms | 1 | 58.9 KB | **1.3×** | **2.8×** |
| 100s (`1kgp3_chr22_100s`) | Mobile 120ms | 100-Region Exon Batch | **270 ms** | 1 | 167.3 KB | 3.83 s | 97 | 9.95 MB | **14.2×** | **60.9×** |
| 2504s (`1kgp3_chr17_2504s`) | Broadband 15ms | 1 Mb Pan (site/AF) | **47 ms** | 1 | 81.0 KB | 2.51 s | 2 | 5.08 MB | **53.3×** | **64.2×** |
| 2504s (`1kgp3_chr17_2504s`) | Broadband 15ms | 5 Mb Rare Triage (AF<0.001) | **71 ms** | 1 | 337.7 KB | 10.16 s | 5 | 22.08 MB | **142.9×** | **66.9×** |
| 2504s (`1kgp3_chr17_2504s`) | Broadband 15ms | 50 kb Full Genotypes | **31 ms** | 2 | 77.2 KB | 90 ms | 1 | 384.6 KB | **2.9×** | **5.0×** |
| 2504s (`1kgp3_chr17_2504s`) | Broadband 15ms | 100-Region Exon Batch | **48 ms** | 1 | 183.4 KB | 1.35 s | 115 | 16.13 MB | **27.9×** | **90.1×** |
| 2504s (`1kgp3_chr17_2504s`) | Mobile 120ms | 1 Mb Pan (site/AF) | **204 ms** | 1 | 81.0 KB | 5.22 s | 2 | 5.08 MB | **25.6×** | **64.2×** |
| 2504s (`1kgp3_chr17_2504s`) | Mobile 120ms | 5 Mb Rare Triage (AF<0.001) | **425 ms** | 1 | 337.7 KB | 21.93 s | 5 | 22.08 MB | **51.6×** | **66.9×** |
| 2504s (`1kgp3_chr17_2504s`) | Mobile 120ms | 50 kb Full Genotypes | **195 ms** | 2 | 77.2 KB | 566 ms | 1 | 384.6 KB | **2.9×** | **5.0×** |
| 2504s (`1kgp3_chr17_2504s`) | Mobile 120ms | 100-Region Exon Batch | **283 ms** | 1 | 183.4 KB | 11.82 s | 115 | 16.13 MB | **41.7×** | **90.1×** |
| 3202s (`nygc30x_chr22_3202s`) | Broadband 15ms | 1 Mb Pan (site/AF) | **55 ms** | 1 | 122.9 KB | 3.11 s | 5 | 16.16 MB | **56.4×** | **134.6×** |
| 3202s (`nygc30x_chr22_3202s`) | Broadband 15ms | 5 Mb Rare Triage (AF<0.001) | **115 ms** | 1 | 476.4 KB | 20.94 s | 13 | 60.91 MB | **182.3×** | **130.9×** |
| 3202s (`nygc30x_chr22_3202s`) | Broadband 15ms | 50 kb Full Genotypes | **41 ms** | 2 | 162.3 KB | 543 ms | 1 | 851.1 KB | **13.2×** | **5.2×** |
| 3202s (`nygc30x_chr22_3202s`) | Broadband 15ms | 100-Region Exon Batch | **53 ms** | 1 | 225.6 KB | 3.09 s | 156 | 34.37 MB | **58.6×** | **156.0×** |
| 3202s (`nygc30x_chr22_3202s`) | Mobile 120ms | 1 Mb Pan (site/AF) | **254 ms** | 1 | 122.9 KB | 14.66 s | 5 | 16.16 MB | **57.8×** | **134.6×** |
| 3202s (`nygc30x_chr22_3202s`) | Mobile 120ms | 5 Mb Rare Triage (AF<0.001) | **538 ms** | 1 | 476.4 KB | 57.03 s | 13 | 60.91 MB | **106.1×** | **130.9×** |
| 3202s (`nygc30x_chr22_3202s`) | Mobile 120ms | 50 kb Full Genotypes | **350 ms** | 2 | 162.3 KB | 877 ms | 1 | 851.1 KB | **2.5×** | **5.2×** |
| 3202s (`nygc30x_chr22_3202s`) | Mobile 120ms | 100-Region Exon Batch | **318 ms** | 1 | 225.6 KB | 23.97 s | 158 | 35.49 MB | **75.5×** | **161.1×** |

### 4.3 Fair rsID Lookup (`@ozl/vcf` 16-Shard Bloom vs `bgzip+tabix` + 16-Shard Static rsID Sidecar)

Instead of comparing against `bgzip+tabix` "Unsupported", we equipped `bgzip+tabix` with an equivalent static 16-shard sorted binary rsID sidecar (`*.rsid.bin` + `*.rsid.idx.json`) queried via HTTP Range.

| Dataset | Network | Mode | `@ozl/vcf` Time | `@ozl/vcf` Reqs | `@ozl/vcf` Bytes | `tabix+sidecar` Time | `tabix+sidecar` Reqs | `tabix+sidecar` Bytes | Speedup | Byte Reduction |
|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|
| `1kgp3_chr22_100s` (`rs5746647`) | Broadband 15ms | Cold shard | **81 ms** | 4 | 182.1 KB | 126 ms | 2 | 625.1 KB | **1.6×** | **3.4×** |
| `1kgp3_chr22_100s` (`rs200965182`) | Broadband 15ms | Warm shard | **44 ms** | 2 | 21.2 KB | 23 ms | 1 | 33.8 KB | **0.5×** | **1.6×** |
| `1kgp3_chr22_100s` (`rs5746647`) | Mobile 120ms | Cold shard | **532 ms** | 4 | 182.1 KB | 786 ms | 2 | 625.1 KB | **1.5×** | **3.4×** |
| `1kgp3_chr22_100s` (`rs200965182`) | Mobile 120ms | Warm shard | **270 ms** | 2 | 21.2 KB | 152 ms | 1 | 33.8 KB | **0.6×** | **1.6×** |
| `1kgp3_chr17_2504s` (`rs1799950`) | Broadband 15ms | Cold shard | **96 ms** | 3 | 332.7 KB | 290 ms | 2 | 1.33 MB | **3.0×** | **4.1×** |
| `1kgp3_chr17_2504s` (`rs531230798`) | Broadband 15ms | Warm shard | **47 ms** | 3 | 34.0 KB | 50 ms | 1 | 180.2 KB | **1.1×** | **5.3×** |
| `1kgp3_chr17_2504s` (`rs1799950`) | Mobile 120ms | Cold shard | **644 ms** | 3 | 332.7 KB | 1.45 s | 2 | 1.33 MB | **2.3×** | **4.1×** |
| `1kgp3_chr17_2504s` (`rs531230798`) | Mobile 120ms | Warm shard | **279 ms** | 3 | 34.0 KB | 289 ms | 1 | 180.2 KB | **1.0×** | **5.3×** |

## 5. Static Hosting Cost per 1,000 Queries & Monthly Storage

Calculated from measured wire bytes and HTTP GET counts using published list pricing:
- **Cloudflare R2:** $0.015/GB-mo storage, $0.36/1M Class B GETs, $0.00/GB egress
- **AWS S3 + CloudFront:** $0.023/GB-mo storage, $0.4/1M GETs, $0.085/GB egress

| Dataset | Workload | Wire Bytes (`ozl` vs `tabix`) | R2 / 1k Queries (`ozl` vs `tabix`) | S3+CF / 1k Queries (`ozl` vs `tabix`) | S3+CF Savings |
|---|---|---|---|---|---:|
| `1kgp3_chr22_100s` | 1 Mb Pan (site/AF) | 102.3 KB vs 1.23 MB | $0.00036 vs $0.00036 | **$0.00869** vs $0.1022 | **11.8×** |
| `1kgp3_chr22_100s` | 5 Mb Rare Triage | 401.3 KB vs 4.37 MB | $0.00036 vs $0.00036 | **$0.0329** vs $0.3631 | **11.0×** |
| `1kgp3_chr22_100s` | 50 kb Full Genotypes | 21.1 KB vs 58.9 KB | $0.00072 vs $0.00036 | **$0.00251** vs $0.00518 | **2.1×** |
| `1kgp3_chr22_100s` | 100-Region Exon Batch | 167.3 KB vs 9.95 MB | $0.00036 vs $0.0349 | **$0.0140** vs $0.8645 | **61.9×** |
| `1kgp3_chr22_100s` | rsID Lookup (rs5746647, warm) | 21.2 KB vs 33.8 KB | $0.00072 vs $0.00036 | **$0.00252** vs $0.00314 | **1.2×** |
| `1kgp3_chr17_2504s` | 1 Mb Pan (site/AF) | 81.0 KB vs 5.08 MB | $0.00036 vs $0.00072 | **$0.00697** vs $0.4222 | **60.6×** |
| `1kgp3_chr17_2504s` | 5 Mb Rare Triage | 337.7 KB vs 22.08 MB | $0.00036 vs $0.00180 | **$0.0278** vs $1.8345 | **66.1×** |
| `1kgp3_chr17_2504s` | 50 kb Full Genotypes | 77.2 KB vs 384.6 KB | $0.00072 vs $0.00036 | **$0.00706** vs $0.0316 | **4.5×** |
| `1kgp3_chr17_2504s` | 100-Region Exon Batch | 183.4 KB vs 16.13 MB | $0.00036 vs $0.0414 | **$0.0153** vs $1.3851 | **90.7×** |
| `1kgp3_chr17_2504s` | rsID Lookup (rs1799950, warm) | 34.0 KB vs 180.2 KB | $0.00108 vs $0.00036 | **$0.00395** vs $0.0150 | **3.8×** |
| `nygc30x_chr22_3202s` | 1 Mb Pan (site/AF) | 122.9 KB vs 16.16 MB | $0.00036 vs $0.00180 | **$0.0104** vs $1.3432 | **129.6×** |
| `nygc30x_chr22_3202s` | 5 Mb Rare Triage | 476.4 KB vs 60.91 MB | $0.00036 vs $0.00468 | **$0.0390** vs $5.0613 | **129.7×** |
| `nygc30x_chr22_3202s` | 50 kb Full Genotypes | 162.3 KB vs 851.1 KB | $0.00072 vs $0.00036 | **$0.0140** vs $0.0694 | **5.0×** |
| `nygc30x_chr22_3202s` | 100-Region Exon Batch | 225.6 KB vs 34.37 MB | $0.00036 vs $0.0562 | **$0.0187** vs $2.9152 | **156.0×** |

### Monthly Storage Cost (5-Chromosome 1000G Phase 3 Corpus)

| Provider | `.vcf.gz` Storage/mo | `.vcf.ozl` Storage/mo | Savings |
|---|---:|---:|---:|
| Cloudflare R2 | $0.0219 | **$0.00539** | **4.1×** |
| AWS S3 + CloudFront | $0.0336 | **$0.00826** | **4.1×** |

## 6. Architectural Takeaways & Where a Thin Backend Still Helps

1. **Section-major layout solves the v0.1 request-amplification flaw:** In v0.1, a 5 Mb rare-variant triage required 42 separate HTTP Range requests because each chunk stored `GT` inline between `Site/AF` blocks. In v0.2 (`OZLVCF02`), `Section A (S0..S3)` is contiguous across all chunks, collapsing 1 Mb pans, 5 Mb rare triages, and 100-region exon batch queries into **1–2 coalesced HTTP Range requests** — making interactive latency viable even on 120 ms RTT mobile links.
2. **Cold-start WASM payload on 10 Mbps mobile:** Cold `open()` + 1 Mb pan took ~1.67–1.75 s on 10 Mbps / 120 ms RTT because the local benchmark server (`serve-demo.mjs`) serves `ozl_dec.wasm` uncompressed (1.56 MB). Enabling standard CDN Brotli/gzip compression (298 KB gzipped, verified by Vite build) removes ~1.0 s from first-load cold start.
3. **100-sample cohort trade-off:** At 100 samples, `INFO` dominates file size (1.5× compression vs 4.0–4.5× at 2,504–3,202 samples), and a dedicated warm rsID sidecar is slightly faster on single-variant point lookup (152 ms vs 270 ms on mobile) because 1 BGZF block is only 34 KB. Regional scans (1 Mb pan, 5 Mb rare triage, 100-region exon batch) still strongly favor `@ozl/vcf` (**5×–14× faster**, **11×–60× fewer bytes**). At 2,504–3,202 samples, `GT` dominates and `@ozl/vcf` wins across the board (**4.0–4.5×** lossless size reduction, **50–158×** fewer bytes, **25–106×** faster on mobile regional scans).
4. **Zero-backend vs thin query-planning edge service:** Static object storage already covers single-chromosome browsing, regional triage, 100-exon batch queries (via `@ozl/vcf`'s client-side Query Planner), and sharded rsID search. A thin stateless edge service (reading the same `.vcf.ozl` files via Range, never decompressing into a relational DB) is only needed for **genome-wide** rsID/gene-name routing across 24 chromosomes, cross-user hot-block caching, or authenticated cohort access control.

## 7. Reproducibility

```bash
# 1. Pack corpus (v0.2 lossless)
./packer/build/ozl-vcf pack data/corpus/1kgp3_chr17.vcf.gz -o data/corpus/1kgp3_chr17.vcf.ozl --chunk-size 3072 --bloom-bits 18 --bloom-shards 16 --threads 4 --benchmark-json data/corpus/1kgp3_chr17.bench.json
# 2. Build fair bgzip+tabix 16-shard rsID sidecar
python3 benchmark/build-rsid-sidecar.py data/corpus/1kgp3_chr17.vcf.gz data/corpus/1kgp3_chr17
# 3. Verify 100% exact VCF 4.3 semantic equivalence
/home/antigravity/emsdk/node/24.19.0_64bit/bin/node benchmark/verify-semantics.mjs all
# 4. Run Chromium CDP network-emulated browser benchmarks
python3 benchmark/browser-latency.py
# 5. Generate this report
node benchmark/generate-report.mjs
```
