# `.vcf.ozl` Open Binary Container Specification (`OZLVCF01`–`OZLVCF03`)

**Status:** Open Specification (MIT / Royalty-Free)  
**Byte Order:** Little-Endian (`LE`) throughout  
**Compression Framing:** Independent [OpenZL](https://github.com/facebook/openzl) frames per stream per chunk  
**Transport:** Static HTTP `Range` (`206 Partial Content`) or local `Blob.slice()` / `pread()`

---

## 1. Design Goals
A `.vcf.ozl` file packs an entire chromosome VCF (multi-sample cohort **or** sites-only reference such as ClinVar/gnomAD) into a **single immutable file** optimized for zero-backend browser & CLI access:

1. **Column Skipping:** Panning a genomic region fetches only **Section A** (`POS`, `REF/ALT`, `QUAL/FILTER`, `AF`) and optionally selected **Section A2** Hot `INFO` columns — completely skipping `FORMAT/GT` (99% of multi-sample VCFs) and Cold `INFO` QC histograms (97% of gnomAD VCFs).
2. **Section-Major Coalescing (`OZLVCF02` / `OZLVCF03`):** Streams of the same access tier across consecutive chunks are laid out contiguously on disk, so multi-megabase scans coalesce into **1–2 HTTP Range requests**.
3. **Zero-Backend `rsID` Search:** Sharded split-block Bloom filters at EOF let clients locate an `rsID` with **2–3 HTTP Range requests** and zero server/database.
4. **Lossless VCF 4.3 Semantics:** Exact preservation of `POS`, `ID`, `REF`, `ALT`, `QUAL`, `FILTER`, verbatim `INFO`, `FORMAT`, phasing (`|` vs `/`), missing genotypes (`./.`, `.|.`, `.`), multiallelics, and variable ploidy.

---

## 2. File Layout

```text
Offset                      Content
───────────────────────────────────────────────────────────────────────────────
[ 0 .. 15 ]                 16-byte Fixed Prefix:
                              0..7   Magic ASCII: "OZLVCF01" | "OZLVCF02" | "OZLVCF03"
                              8..9   Version (u16 LE): 1, 2, or 3
                             10..11  Flags (u16 LE): bit 0 = Bloom blocks OpenZL-compressed
                             12..15  HeaderLen (u32 LE)

[ 16 .. 16 + HeaderLen )    UTF-8 JSON Header (see Section 3)

[ Section A ]               Chunks 0..N-1: Base Site Streams 0, 1, 2, 3 (contiguous per chunk)
[ Section A2 ] (v3 only)    Chunks 0..N-1: Named Hot INFO Streams 8..8+K-1 (contiguous per chunk)
[ Section B ]               Chunks 0..N-1: Stream 4 (ID / rsID)
[ Section C ]               Chunks 0..N-1: Stream 6 (Cold / Verbatim INFO, optional)
[ Section D ]               Chunks 0..N-1: Streams 5 (2-bit GT) & 7 (GT exceptions + extra FORMAT)

[ index_offset .. +len )    Chunk Index Table (N fixed-size entries, see Section 4)
[ bloom_offset .. EOF ]     Sharded Split-Block Bloom Filters (v2/v3: S shards, default S=16)
```

> **Note:** In legacy `OZLVCF01` (`layout: "chunk-major"`), Streams `0..5` are interleaved per chunk. `OZLVCF02` and `OZLVCF03` use `"section-major"` layout so `Section A` across adjacent chunks is contiguous on disk.

---

## 3. JSON Header Schema

Required and optional fields in the UTF-8 JSON object at `[16 .. 16 + HeaderLen)`:

| Field | Type | Description |
| :--- | :--- | :--- |
| `version` | `number` | `1`, `2`, or `3` |
| `layout` | `string` | `"section-major"` (v2/v3) or `"chunk-major"` (v1) |
| `num_streams` | `number` | Total streams per chunk: `6` (v1), `8` (v2), or `8 + hot_info_fields.length` (v3) |
| `contig` | `string` | Chromosome / contig name (e.g. `"chr21"`, `"17"`) |
| `num_samples` | `number` | Sample count (`0` for sites-only VCFs such as ClinVar/gnomAD) |
| `sample_names` | `string[]` | Sample IDs in VCF column order |
| `filter_vocab` | `string[]` | Dictionary of unique `FILTER` strings (index `0` = `"PASS"`) |
| `hot_info_fields` | `HotInfoFieldSpec[]` | (v3) Named Hot `INFO` columns: `{ name, type, stream_index }` where `type` ∈ `"u32" \| "f32" \| "flag" \| "str"` |
| `chunk_variants` | `number` | Target variants per chunk (default `3072` or `8192`) |
| `num_chunks` | `number` | Total number of chunks `N` |
| `has_info` | `boolean` | `true` if Stream 6 (Cold / Verbatim `INFO`) is populated |
| `index_offset`, `index_len` | `number` | Byte offset and byte length of the Chunk Index Table |
| `bloom_shards` | `number` | Number of Bloom shards `S` (v2/v3 default `16`) |
| `bloom_blocks_per_chunk_per_shard` | `number` | 32-byte AVX/SIMD split-blocks per chunk per shard |
| `bloom_shard_offsets`, `bloom_shard_lengths` | `number[]` | Byte offsets and lengths of each Bloom shard at EOF |
| `gt_row_bytes` | `number` | `ceil(num_samples * 2 / 8)` bytes per variant in Stream 5 |

---

## 4. Chunk Index Table

Located at `[index_offset .. index_offset + index_len)`. Contains `num_chunks` packed little-endian entries. Each entry is `12 + 12 * num_streams` bytes:

```c
struct ChunkIndexEntry {
    uint32_t start_pos;                  // 1-based inclusive first variant POS
    uint32_t end_pos;                    // 1-based inclusive last variant POS
    uint32_t num_variants;               // Variant count M in this chunk
    uint64_t stream_offsets[num_streams];// Absolute byte offset of each OpenZL frame
    uint32_t stream_lengths[num_streams];// Compressed byte length (0 if empty/absent)
};
```

- `v1` (`num_streams = 6`): **84 bytes/entry**
- `v2` (`num_streams = 8`): **108 bytes/entry**
- `v3` (`num_streams = 8 + K`): **`12 + 12 * (8 + K)` bytes/entry**

---

## 5. Per-Stream Uncompressed Binary Payloads

Each non-empty stream frame decompresses via OpenZL (`ZL_decompress` / `ozl_decompress_frame`) to the following raw binary representation for a chunk of `M` variants:

| Stream | Name | Uncompressed Payload |
| :---: | :--- | :--- |
| **0** | `pos` | `u32[M]` sorted 1-based genomic positions |
| **1** | `alleles` | `M` records of `[allele_count: u8][ref_len: u16][ref UTF-8][alt_len: u16][alt UTF-8]` |
| **2** | `qual` | `f32[M]` (`NaN` = missing `.`) followed by `u16[M]` `filter_vocab` indices (v2/v3) or `ceil(M/8)` bitpacked `PASS` flags (v1) |
| **3** | `af` | `f32[M]` primary allele frequency (`NaN` if absent) |
| **4** | `id` | `M` length-prefixed UTF-8 strings `[len: u16][bytes]` |
| **5** | `gt` | `M × gt_row_bytes` variant-major 2-bit codes (`0=0\|0`, `1=0\|1`, `2=1\|0`, `3=1\|1`; exceptional cells overridden by Stream 7) |
| **6** | `info` | `M` length-prefixed UTF-8 verbatim `INFO` strings `[len: u32][bytes]` |
| **7** | `gt_exc` | Exact VCF 4.3 `FORMAT` vocabulary, per-variant format index, sparse GT exception entries `(variant_idx, sample_idx, exact_gt_str)` for missing/unphased/multiallelic/non-diploid genotypes, and extra `FORMAT` subfield strings |
| **8..8+K-1** | `info:<KEY>` (v3) | Typed Hot `INFO` columnar array: `u32[M]` (`0xFFFFFFFF` = missing), `f32[M]` (`NaN` = missing), `u8[M]` (`0/1` flag), or `M` `[len: u16][UTF-8]` strings |

---

## 6. Sharded Split-Block Bloom Filters (`rsID` Search)

- Each non-`.` `rsID` token (split on `;`) is hashed with 64-bit SplitMix/Murmur finalizer `h`.
- **Shard selection:** `shard = (h >>> 32) % bloom_shards` (default `16`).
- **Block selection:** Each chunk owns `B = bloom_blocks_per_chunk_per_shard` 256-bit (32-byte) blocks (`8 × u32` lanes) inside its shard; `block = (h & 0xFFFFFFFF) % B`, setting 8 deterministic bit positions (one per `u32` lane).
- **Static Query Flow:**
  1. Lazy-fetch **only 1 shard** (`bloom_shard_offsets[shard]`, typically ~100–250 KB) and cache in memory.
  2. Probe all `N` chunks in JS/WASM (`< 1 ms`) → `1–4` candidate chunks.
  3. Parallel Range GET of Stream 4 (`id`) for candidates only → exact match → Range GET of Section A (`0..3`) for the matching chunk.

---

## 7. HTTP Transport & CORS Contract

Any static file server or object store (Cloudflare R2, AWS S3, GCS, Hugging Face Datasets, Zenodo, Nginx) can serve `.vcf.ozl` with zero backend code if it supports:

1. `Accept-Ranges: bytes` and `206 Partial Content` responses with `Content-Range: bytes <start>-<end>/<total>`.
2. Browser CORS headers:
   ```http
   Access-Control-Allow-Origin: *
   Access-Control-Allow-Methods: GET, HEAD, OPTIONS
   Access-Control-Allow-Headers: Range
   Access-Control-Expose-Headers: Content-Range, Content-Length, Accept-Ranges
   ```
3. **Reader Bootstrap (`open(url)`):** Issues a single initial `Range: bytes=0-65535` request to parse the prefix + JSON header, followed by 1 Range request for `[index_offset .. index_offset + index_len)` (or 0 extra requests if the entire file fits in 64 KB).
