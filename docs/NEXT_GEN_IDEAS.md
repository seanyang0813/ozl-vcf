# Next-Generation Roadmap & Optimization Ideas (`ozl-vcf` v0.4+)

This document captures the highest-leverage format, compression, visualization, and ecosystem upgrades beyond `OZLVCF03` + `@ozl/vcf-widgets`.

---

## 1. Multi-Contig Single-File Archive (`OZLVCF04`)
- **Problem**: Whole-genome cohorts currently produce 24 separate `.vcf.ozl` files (`chr1`–`chr22`, `chrX`, `chrY`). Static clients searching an rsID or gene without knowing the chromosome must probe multiple files (or rely on a Hybrid worker).
- **Design**:
  - Add a compact **Contig Directory + Gene Interval Index** at EOF (`contig_name -> { chunk_start, chunk_end, bloom_offset, bloom_len }`).
  - Include a single top-level **2-level rsID Bloom / Xor8 filter** (or fused ribbon filter, ~9 bits/key) mapping `rsID -> contig_idx`, reducing whole-genome static rsID search to **≤ 3 HTTP Range requests** with zero backend.
- **Impact**: Lets a researcher upload **one** whole-genome `.vcf.ozl` file to Hugging Face Datasets or Zenodo and share a complete interactive browser URL (`#/open?url=...`).

---

## 2. OpenZL PBWT / 2D Bit-Plane Genotype Graph (Stream 5)
- **Problem**: In `OZLVCF02`/`03`, multi-sample `FORMAT/GT` (Stream 5) is packed variant-major as 2-bit haplotype values, which compresses well via OpenZL's trained entropy/delta graph, but does not yet exploit **Linkage Disequilibrium (LD)** across neighboring variants.
- **Design**:
  - Inside each 8,192-variant chunk, apply a lightweight **Positional Burrows-Wheeler Transform (PBWT)** prefix permutation (matching the core insight of `BGT` / `XSI` / `Savvy`) before feeding the resulting run-rich bitplanes into OpenZL's custom graph (`bitSplit` + `RLE` + `FSE`).
  - Because PBWT is chunk-local (8,192 variants), random-access chunk seeking remains 100% preserved and WASM decoding stays single-pass `O(variants × samples)`.
- **Expected Gain**: **2×–4× smaller** multi-sample genotype streams on biobank-scale cohorts (10k–500k samples) while keeping the exact same `ozl_decompress_frame` WASM boundary.

---

## 3. Upstream OpenZL Wasm32 Decompressor Target
- **Current Finding**: Upstream OpenZL's `CMakeLists.txt` currently forces `-sMEMORY64=1` under Emscripten. Our `-O3` Wasm64 build is `298 KB` gzipped and runs natively in modern Chrome/Firefox/Node 24, but Wasm64 has narrower support on older mobile Safari versions.
- **Design**:
  - Contribute a minimal upstream patch to OpenZL adding an `-DZL_WASM32=ON` CMake flag (gating 64-bit pointer assumptions in `common_bitSplit_kernel.c` and arena sizing for decompressor-only builds).
  - Strip unused compressor-only codecs/tables from the decoder binary to target **< 150 KB gzipped Wasm32** with universal iOS Safari + desktop browser support.

---

## 4. 3D Protein Structure Overlay Widget (`@ozl/vcf-widgets` + Mol*)
- **Why**: Clinicians triaging missense variants in genes like `BRCA1`, `TP53`, or `APP` immediately ask *"Where does this amino acid change sit in 3D space—active site, binding pocket, or surface loop?"*
- **Design**:
  - Add an optional `<ozl-protein-3d>` widget in `@ozl/vcf-widgets` that listens to `ozl-select-variant`, maps the VEP `HGVSp` residue coordinate to AlphaFold DB / PDBe static `.cif` files (also fetched directly over HTTPS, zero backend), and highlights the selected residue + neighboring pathogenic variants in 3D using Mol*.
- **Impact**: Turns any static `.vcf.ozl` into an interactive clinical variant-to-structure workbench for `$0/month`.

---

## 5. Ecosystem Distribution & Zero-Friction Publishing
- **Python CLI & Notebook Widget (`pip install ozl-vcf`)**:
  - Publish prebuilt manylinux/macOS wheels wrapping the C++17 packer + Python reader (`ozl_vcf.pack("cohort.vcf.gz", "cohort.vcf.ozl")`), plus a Jupyter/Marimo widget rendering `@ozl/vcf-widgets` directly inside notebooks.
- **JBrowse 2 Plugin Store & IGV.js Integration**:
  - Package [packages/ozl-vcf/src/igv-jbrowse-adapter.ts](../packages/ozl-vcf/src/igv-jbrowse-adapter.ts) as a first-class JBrowse 2 plugin (`jbrowse-plugin-ozl-vcf`) so labs can point existing multi-track browsers (FASTA + GFF3 + BAM + BigWig + `.vcf.ozl`) at static R2/HF URLs.
- **Hugging Face Dataset Card "Open in Visual Studio" Badge**:
  - Provide a 1-line Markdown badge template linking `https://.../open?url=https://huggingface.co/datasets/<org>/<repo>/resolve/main/<file>.vcf.ozl` so bioRxiv papers and cohort releases get interactive browsers out of the box.

---

## 6. Adjacent Domains Using the Exact Same Architecture
The core pattern—**typed columnar streams compressed by OpenZL + fixed chunk index + lazy EOF Bloom filters + WASM HTTP Range client + embeddable Web Components**—transfers cleanly to two high-value adjacent domains:

| Container | Domain | What Gets Skipped on Pan/Overview | Zero-Backend Unlock |
| :--- | :--- | :--- | :--- |
| **`ozl-h5ad`** | Single-cell & spatial transcriptomics (`.h5ad` / AnnData) | Sparse gene expression matrix (`X`, 95%+ of bytes) while browsing UMAP/spatial coordinates & cell metadata; lazy-fetch 1 gene column on click | Instant browser exploration of 1M-cell atlases hosted statically on Hugging Face / S3 (replacing stateful CellxGene servers) |
| **`ozl-eval`** | LLM / RL agent evaluation trajectories & tool-call logs | Verbose raw prompts, chain-of-thought traces, and DOM/tool payloads while filtering pass/fail, latency, cost, and error tags; lazy-load full trace on click | Static, shareable evaluation dashboards (`#/open?url=...`) for open benchmarks and RL runs without running a dedicated LangSmith/Postgres backend |
