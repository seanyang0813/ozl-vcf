# ozl-vcf v0.3 — Dual-Dataset & 4-Way Format Benchmark Report

Generated: 2026-12-26T02:57:45.843Z

## 1. Storage Size & Object Count (4-Way Comparison)

| Dataset | bgzip+tabix (2 files) | BCF+CSI (2 files) | VCF Zarr (`bio2zarr`) | `ozl-vcf` v0.3 (1 file) | Compression vs bgzip |
|---|---:|---:|---:|---:|---:|
| ClinVar GRCh37 chr17 (279k variants, 0 samples, sites-only) | 12.04 MB | 13.59 MB | 9.84 MB (**12,710 files**) | **9.39 MB** (1 file) | **1.28×** |
| 1000G Phase 3 chr22 (100 samples, 1.10M variants) | 32.62 MB | 32.11 MB | 31.18 MB (**38,304 files**) | **21.46 MB** (1 file) | **1.52×** |
| 1000G Phase 3 chr17 (2,504 samples, 2.33M variants) | 414.56 MB | 347.45 MB | — | **102.65 MB** (1 file) | **4.04×** |
| gnomAD v4.1 Exomes chr21 10 Mb (543k variants, 0 samples, sites-only) | 466.01 MB | 357.50 MB | — | **211.68 MB** (1 file) | **2.2×** |
| gnomAD v4.1 Exomes FULL chr21 (2.1 GB bgzip, 0 samples, sites-only) | 2146.09 MB | — | — | **847.12 MB** (1 file) | **2.53×** |

## 2. Regional Pan Wire Bytes (Sites-Only Hot INFO Skipping & Multi-Sample GT Skipping)

| Query | Variants | bgzip+tabix | BCF+CSI | `ozl-vcf` v0.3 | Range Reqs | Byte Reduction vs bgzip |
|---|---:|---:|---:|---:|---:|---:|
| ClinVar chr17 — 1 Mb BRCA1 (Site + 8 Hot INFO) | 18,161 | 985.3 KB | 1.08 MB | **171.1 KB** | 2 | **5.8×** |
| gnomAD v4.1 chr21 — 1 Mb APP locus (Site + 11 Hot INFO + VEP) | 46,363 | 38.97 MB | 29.78 MB | **442.3 KB** | 2 | **90.2×** |
| gnomAD v4.1 chr21 — 5 Mb APP–SOD1 (Site + 11 Hot INFO + VEP) | 180,975 | 144.45 MB | 109.31 MB | **1.63 MB** | 2 | **88.9×** |
| gnomAD v4.1 FULL chr21 (2.1 GB) — 1 Mb APP locus (Site + 11 Hot INFO + VEP) | 46,363 | 38.97 MB | — | **422.7 KB** | 2 | **94.4×** |
| 1000G chr17 (2,504s) — 1 Mb BRCA1 (Site + AF, GT skipped) | 28,185 | 4.89 MB | 4.11 MB | **81.2 KB** | 1 | **61.6×** |

## 3. Exactness Verification (Hot INFO vs `tabix` Ground Truth)

- **ClinVar GRCh37 chr17 (BRCA1)**: 15,383 variants checked across 5 Hot INFO keys -> **0 mismatches** (100.00% EXACT).
- **gnomAD v4.1 Exomes chr21 (APP)**: 14,172 variants checked across 7 Hot INFO keys (incl. `vep_summary`) -> **0 mismatches** (100.00% EXACT).
- **Local `OzlVcfReader.openFile(Blob)`**: 15,383 BRCA1 variants decoded via `Blob.slice()` in 136.5 KB (2 slices).
