# ozl-vcf (v0.2)

Zero-backend, seekable **OpenZL** VCF container (`.vcf.ozl`), **WASM + TypeScript** HTTP Range reader (`@ozl/vcf`), and **"VCF X-Ray"** split-screen browser demo comparing `bgzip+tabix` vs `@ozl/vcf` live over static HTTP Range + CORS object storage.

- **Full Reproducible Benchmark Report:** [benchmark/REPORT.md](./benchmark/REPORT.md) (raw data: [benchmark/results.json](./benchmark/results.json))

---

## v0.2 Highlights (Section-Major `OZLVCF02`, Lossless VCF 4.3, 16-Shard Bloom)

- **5-Chromosome 1000G Phase 3 Corpus** (`chr17, chr19, chr20, chr21, chr22`, 2,504 samples, **8,183,720 variants**): **367.67 MB** lossless `.vcf.ozl` (verbatim `INFO`, exact GT exceptions, 16-shard Bloom) vs **1,496.21 MB** `.vcf.gz` (**4.07× smaller**). All 8.18M variants' Site/AF metadata (`Section A`) is **21.49 MB** contiguous, so multi-megabase pans coalesce into **1 HTTP Range request**.
- **Independent 30× GRCh38 Cohort (`nygc30x_chr22_3202s`, 3,202 samples)**: **94.15 MB** lossless `.vcf.ozl` vs **425.05 MB** `.vcf.gz` (**4.51× smaller**). On **High-Latency Mobile (10 Mbps, 120 ms RTT)**:
  - **1 Mb Pan (site/AF)**: **254 ms** (1 req, 122.9 KB) vs **14.66 s** (5 req, 16.16 MB) — **57.8× faster, 134.6× fewer bytes**.
  - **5 Mb Rare Variant Triage (`AF < 0.001`)**: **538 ms** (1 req, 476.4 KB) vs **57.03 s** (13 req, 60.91 MB) — **106.1× faster, 130.9× fewer bytes**.
  - **100-Region Exon Batch (`queryRegions` Query Planner)**: **318 ms** (1 req, 225.6 KB) vs **23.97 s** (158 req, 35.49 MB) — **75.5× faster, 161.1× fewer bytes**.
- **100% Exact VCF 4.3 Semantic Equivalence**: **3,464,084 genotype cells verified, 0 mismatches** across a synthetic torture fixture (missing GTs `./.`, `.|.`, `0/.`, `.`, mixed phasing, multiallelic GTs, haploid/triploid, non-`PASS` filters, verbatim `INFO`, extra `FORMAT` fields) plus real 1000G Phase 3 (`100s` & `2,504s`) and NYGC 30× GRCh38 (`3,202s`).
- **Static Hosting Cost per 1,000 Queries (AWS S3 + CloudFront, 2,504–3,202 samples)**:
  - 1 Mb Pan: **\$0.007–\$0.010** vs **\$0.42–\$1.34** (**61×–130× cheaper**).
  - 5 Mb Rare Triage: **\$0.028–\$0.039** vs **\$1.83–\$5.06** (**66×–130× cheaper**).
  - 100-Region Exon Batch: **\$0.015–\$0.019** vs **\$1.39–\$2.92** (**91×–156× cheaper**).
  - On Cloudflare R2 (zero egress): **\$0.00036 / 1,000 queries** (1 Class B GET per query).

---

## Verified Pass/Fail Gates (`1000G Phase 3 chr17`, v0.2 `chr17.vcf.ozl`, Cache Disabled)

| Gate | Target | Node 24 (`verify-gates.mjs`, v0.2) | Status |
|---|---|---|---|
| **1. 1 Mb BRCA1 pan (site/AF)** `chr17:41,196,312–42,196,312` | `< 100 KB`, `< 100 ms` | **81.24 KB**, **1 HTTP req**, **38.2 ms** (**64.4× fewer bytes, 16.3× faster** vs bgzip 5.11 MB / 624.7 ms) | **PASS** |
| **2. 50 kb full-genotype fetch** `chr17:41,196,312–41,246,312` | `>= 5×` fewer bytes, 0 UI freeze | **58.16 KB**, **1 HTTP req**, **13.3 ms** vs **361.00 KB** (**6.21× fewer bytes**) | **PASS** |
| **3. `rs1799950` lookup** | `<= 2` HTTP Range reqs, `< 150 ms` | Cold: **2 reqs, 12.4 ms, 324.8 KB** (16-shard Bloom); Warm: **0 reqs, 1.3 ms** (LRU cache) | **PASS** |
| **4. Total `.vcf.ozl` size** | `< 90 MB` (`>= 5×` smaller) | **80.92 MB** (`--no-info`) / **102.65 MB** (full lossless `INFO`) vs **414.49 MB** `.vcf.gz` (**5.12× / 4.04× smaller**) | **PASS** |

Additional v0.2 `chr17` highlights:
- **Preset 2 (5 Mb Rare Variant Triage `AF < 0.001`)**: **256.44 KB**, **2 HTTP reqs** (down from 42 in v0.1), **21.7 ms** (86,705 rare variants).
- **VCF X-Ray Chromium UI**: Verified all presets + lazy Genotype Drawer with `0` console errors.

---

## 3-Configuration Deployment Strategy (Zero DB / Zero ETL)

`.vcf.ozl` (`OZLVCF02`) remains the **sole primary storage and query substrate** across all three tiers — never decompressed into Postgres, Elasticsearch, or Hail:

| Configuration | Target | Substrate & Compute | Measured Performance | Monthly Base Cost |
|---|---|---|---|---|
| **1. Static** | Public datasets, IGV/JBrowse tracks | `.vcf.ozl` on R2/S3 + Browser WASM (`@ozl/vcf`) | 1 Mb pan: **47 ms** (1 req, 81 KB); 5 Mb rare: **71 ms** | **\$0.005/mo** (5 chrs R2) |
| **2. Hybrid (Recommended)** | Public variant portals, clinical panels, multi-chr search | Same `.vcf.ozl` on R2/S3 + stateless Edge Query Service (`server/hybrid-service.mjs` / `deploy/hybrid-worker.ts`) | 5-chr 7-gene panel: **49 ms cold / 13 ms warm (0 B origin)**, 27 KB JSON; cross-chr `rs429358`: **9 ms warm**, 0.7 KB JSON | **~\$5/mo** (vs \$1,000–\$5,000+/mo DB) |
| **3. Server** | High-throughput biobanks, batch pipelines, VPCs | Local NVMe `.vcf.ozl` via direct `pread()` Range I/O (`MODE=server`) + 2,048-chunk LRU | 100-exon batch: **17 ms cold / 9 ms warm**; 2,504-sample GT: **15 ms** (0 HTTP hops) | Dedicated node only (zero ETL) |

### Hybrid & Server Query Service Endpoints (`server/hybrid-service.mjs`)
- `GET /api/health` — Mode (`hybrid` or `server`), mounted chromosomes, live cache & origin Range stats.
- `GET /api/genes` — 15 clinical genes, 4 multi-chromosome panels, and 7 iconic rsIDs across `chr17, chr19, chr20, chr21, chr22`.
- `GET /api/gene/:symbol` & `GET /api/region?chr=...&start=...&end=...&afBelow=...` — Edge-filtered variants + 64-bin density histogram.
- `POST /api/panel` — Multi-chromosome / multi-region **Query Planner** (chunk deduplication, Range coalescing, shared LRU cache).
- `GET /api/rsid/:rsid` — Parallel cross-chromosome direct rsID lookup via 16-shard Bloom + Stream 4 + verbatim `INFO`.
- `GET /api/genotypes?chr=...&pos=...` — Exact 2,504 / 3,202-sample genotype distribution + carrier preview + verbatim `INFO`.

---

## Deliverables & Repository Layout

```text
ozl-vcf/
├── packer/                  # Deliverable 1: C++17 CLI `ozl-vcf` (OpenZL + zlib, OZLVCF02)
├── wasm/                    # OpenZL decompressor-only Emscripten build (-O3 -msimd128, no pthreads)
├── packages/ozl-vcf/        # Deliverable 2: `@ozl/vcf` TS/WASM Range client + Query Planner + IGV/JBrowse adapter
├── server/                  # Hybrid & Server Query Service (`hybrid-service.mjs`, `genes.mjs`, `test-hybrid.mjs`)
├── web/                     # 4-Tab Showcase: 3-Way Race, Public Genome Browser, VCF X-Ray Classic, Deploy & Benchmarks
├── benchmark/               # Reproducible v0.2 suite: REPORT.md, browser-latency.py, verify-semantics.mjs, cost-model.mjs
├── scripts/
│   ├── serve-demo.mjs       # Local HTTP Range (206) + CORS mirror of Cloudflare R2/Pages
│   └── verify-gates.mjs     # Automated Pass/Fail Gate verifier (@ozl/vcf vs @gmod/tabix)
├── deploy/                  # Cloudflare R2 CORS, Wrangler config, `hybrid-worker.ts`, turnkey deploy script
└── data/                    # chr17.vcf.gz, .tbi, chr17.vcf.ozl, corpus/ (5 chrs + 100s + NYGC 3,202s)
```

---

## Container Format (`.vcf.ozl` v0.2 `OZLVCF02`, Section-Major, Little-Endian)

```text
[ 0 .. 15 ]              Magic ("OZLVCF02") | Version (u16=2) | Flags (u16) | HeaderLen (u32)
[ 16 .. 16+HeaderLen )   UTF-8 JSON Header (contig, num_samples, sample_names[], filter_vocab[],
                         chunk_variants, num_chunks, index_offset/len, bloom_shards=16,
                         bloom_shard_offsets[16], bloom_shard_lengths[16], has_info)
[ Section A ]            Chunks 0..N-1 Streams 0..3 (POS, REF/ALT, QUAL/FILTER, AF) — 1 Range req/scan
[ Section B ]            Chunks 0..N-1 Stream 4 (ID / rsID) — search only
[ Section C ]            Chunks 0..N-1 Stream 6 (verbatim INFO) — optional, fetched on demand
[ Section D ]            Chunks 0..N-1 Streams 5 & 7 (2-bit GT + exact GT exceptions & extra FORMAT)
[ index_offset .. ]      Chunk Index Table (N × 108-byte packed little-endian structs)
[ bloom_offset .. EOF ]  16-Shard Split-Block Bloom Filters (lazy-fetched per shard on rsID search)
```

---

## Build, Run & Reproduce Benchmarks

### 1. Pack a `.vcf.gz` file (v0.2 lossless or `--no-info` slim)
```bash
./packer/build/ozl-vcf pack data/corpus/1kgp3_chr17.vcf.gz -o data/corpus/1kgp3_chr17.vcf.ozl \
  --chunk-size 3072 --bloom-bits 18 --bloom-shards 16 --threads 4 \
  --benchmark-json data/corpus/1kgp3_chr17.bench.json
```

### 2. Rebuild OpenZL WASM Decompressor (Emscripten, `-O3 -msimd128`, no pthreads)
```bash
./wasm/build.sh
# Emits packages/ozl-vcf/wasm/ozl_dec.js and packages/ozl-vcf/wasm/ozl_dec.wasm
```

### 3. Build `@ozl/vcf` and `VCF X-Ray` Web Demo
```bash
(cd packages/ozl-vcf && npm install && npm run build)
(cd web && npm install && npm run build)
```

### 4. Serve Locally, Verify Gates, Semantics & CDP Latency Benchmarks
```bash
node scripts/serve-demo.mjs
# Open http://localhost:8787 in Chrome 133+

# Pass/Fail Gates + Exact VCF 4.3 Semantic Equivalence (requires Node 24+ for Wasm64):
node scripts/verify-gates.mjs
node benchmark/verify-semantics.mjs all

# Chromium CDP network-emulated browser benchmarks + report generation:
python3 benchmark/browser-latency.py
node benchmark/generate-report.mjs
```

---

## Deploy to Cloudflare R2 + Cloudflare Pages

```bash
R2_BUCKET=ozl-vcf-demo \
R2_PUBLIC_URL=https://pub-xxxx.r2.dev \
./deploy/deploy-cloudflare.sh
```

The script applies `deploy/r2-cors.json` (`Access-Control-Allow-Origin: *`, `Expose-Headers: Content-Range, Content-Length`), uploads `chr17.vcf.ozl`, `chr17.vcf.gz`, and `chr17.vcf.gz.tbi`, builds `web/dist/` pointing at `R2_PUBLIC_URL`, and deploys to Cloudflare Pages via `wrangler`. You can also override the data bucket at runtime with `?dataUrl=https://pub-xxxx.r2.dev`.
