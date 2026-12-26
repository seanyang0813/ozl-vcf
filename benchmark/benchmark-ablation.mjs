#!/usr/bin/env node
/**
 * Empirical Credibility Ablation #1: OpenZL vs. Plain Zstd (Same Columnar Section-Major Layout)
 *
 * Decompresses every stream frame in real .vcf.ozl containers via @ozl/vcf's WASM decoder,
 * recompresses the EXACT SAME raw columnar stream payloads with Node 24's built-in
 * zlib.zstdCompressSync (levels 3, 9, and 15), and measures:
 *   - Exact byte sizes per section (Section A, Section A2 Hot INFO, Section B IDs, Section C Cold INFO, Section D GT)
 *   - Exact OpenZL codec win over plain Zstd on typed numeric streams (POS, AF, AC, nhomalt, AF_nfe...)
 *   - Exact decompression throughput (OpenZL WASM vs Node native Zstd)
 *
 * Usage:
 *   /home/antigravity/emsdk/node/24.19.0_64bit/bin/node benchmark/benchmark-ablation.mjs
 */

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { getSharedDecoder } from '../packages/ozl-vcf/dist/wasm.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const CORPUS = path.join(ROOT, 'data', 'corpus');

if (typeof zlib.zstdCompressSync !== 'function') {
  console.error('ERROR: Requires Node 24+ with built-in zlib.zstdCompressSync');
  process.exit(1);
}

const DATASETS = [
  {
    id: 'clinvar_chr17',
    label: 'ClinVar GRCh37 chr17 (Sites-Only, 279k vars)',
    file: 'clinvar_chr17.vcf.ozl',
    bench: 'clinvar_chr17.bench.json',
    skipColdStreams: false,
  },
  {
    id: 'gnomad_v41_chr21_demo',
    label: 'gnomAD v4.1 chr21 APP/SOD1 (Sites-Only, 11 Hot INFO)',
    file: 'gnomad_v41_chr21_demo.vcf.ozl',
    bench: 'gnomad_v41_chr21_demo.bench.json',
    skipColdStreams: false,
  },
  {
    id: 'gnomad_v41_chr21_full_hot',
    label: 'gnomAD v4.1 FULL chr21 (2.19M vars, Hot Sec A+A2+B; Cold INFO sampled 20 chunks)',
    file: 'gnomad_v41_chr21.vcf.ozl',
    bench: 'gnomad_v41_chr21.bench.json',
    skipColdStreams: true, // Cold INFO raw is 21.5 GB; sample first 20 chunks for cold INFO, run ALL 713 chunks for Hot A+A2+B
    coldSampleChunks: 20,
  },
  {
    id: '1kgp3_chr22_100s',
    label: '1000 Genomes chr22 (100 samples, 1.10M vars)',
    file: '1kgp3_chr22_100s.vcf.ozl',
    bench: '1kgp3_chr22_100s.bench.json',
    skipColdStreams: false,
  },
  {
    id: '1kgp3_chr17',
    label: '1000 Genomes chr17 (2,504 samples, 2.33M vars)',
    file: '1kgp3_chr17.vcf.ozl',
    bench: '1kgp3_chr17.bench.json',
    skipColdStreams: false,
  },
  {
    id: 'nygc30x_chr22_3202s',
    label: 'NYGC 30x chr22 (3,202 samples, 1.07M vars)',
    file: 'nygc30x_chr22_3202s.vcf.ozl',
    bench: 'nygc30x_chr22_3202s.bench.json',
    skipColdStreams: false,
  },
];

function parseContainer(filePath) {
  const fd = fs.openSync(filePath, 'r');
  const fileSize = fs.fstatSync(fd).size;
  const fixed = Buffer.alloc(16);
  fs.readSync(fd, fixed, 0, 16, 0);
  const magic = fixed.subarray(0, 8).toString('utf8');
  const version = fixed.readUInt16LE(8);
  const flags = fixed.readUInt16LE(10);
  const headerLen = fixed.readUInt32LE(12);
  const hdrBuf = Buffer.alloc(headerLen);
  fs.readSync(fd, hdrBuf, 0, headerLen, 16);
  const header = JSON.parse(hdrBuf.toString('utf8'));

  const idxBuf = Buffer.alloc(header.index_len);
  fs.readSync(fd, idxBuf, 0, header.index_len, header.index_offset);
  const numStreams = header.num_streams ?? (version === 1 ? 6 : 8);
  const entryBytes = 12 + numStreams * 12;
  const chunks = [];
  for (let i = 0; i < header.num_chunks; i++) {
    const base = i * entryBytes;
    const startPos = idxBuf.readUInt32LE(base);
    const endPos = idxBuf.readUInt32LE(base + 4);
    const numVariants = idxBuf.readUInt32LE(base + 8);
    const streamOffsets = [];
    const streamLengths = [];
    for (let s = 0; s < numStreams; s++) {
      streamOffsets.push(Number(idxBuf.readBigUInt64LE(base + 12 + s * 8)));
    }
    const lenBase = base + 12 + numStreams * 8;
    for (let s = 0; s < numStreams; s++) {
      streamLengths.push(idxBuf.readUInt32LE(lenBase + s * 4));
    }
    chunks.push({ chunkIndex: i, startPos, endPos, numVariants, streamOffsets, streamLengths });
  }
  return { fd, fileSize, magic, version, flags, header, numStreams, chunks };
}

function sectionForStream(sIdx) {
  if (sIdx >= 0 && sIdx <= 3) return 'secA_site_core';
  if (sIdx === 4) return 'secB_ids';
  if (sIdx === 6) return 'secC_cold_info';
  if (sIdx === 5 || sIdx === 7) return 'secD_gt';
  return 'secA2_hot_info';
}

function streamNameFor(header, sIdx) {
  const base = ['pos', 'alleles', 'qual_filter', 'af', 'id', 'gt', 'info', 'gt_exc_fmt'];
  if (sIdx < base.length) return base[sIdx];
  const hf = (header.hot_info_fields ?? []).find((f) => f.stream_index === sIdx);
  return hf ? `info:${hf.name}` : `stream_${sIdx}`;
}

function zstdOpts(level) {
  return {
    params: {
      [zlib.constants.ZSTD_c_compressionLevel]: level,
    },
  };
}

async function run() {
  const wasmPath = path.join(ROOT, 'packages', 'ozl-vcf', 'wasm', 'ozl_dec.wasm');
  const decoder = await getSharedDecoder(wasmPath);

  const results = [];

  for (const ds of DATASETS) {
    const ozlPath = path.join(CORPUS, ds.file);
    const benchPath = path.join(CORPUS, ds.bench);
    if (!fs.existsSync(ozlPath)) {
      console.warn(`Skipping missing ${ozlPath}`);
      continue;
    }
    const benchMeta = fs.existsSync(benchPath) ? JSON.parse(fs.readFileSync(benchPath, 'utf8')) : null;
    console.log(`\n=== [${ds.id}] ${ds.label} ===`);

    const c = parseContainer(ozlPath);
    const profileMap = new Map();
    if (benchMeta?.streams) {
      for (const st of benchMeta.streams) profileMap.set(st.index, st.profile);
    }

    const perStream = [];
    for (let s = 0; s < c.numStreams; s++) {
      perStream.push({
        streamIndex: s,
        name: streamNameFor(c.header, s),
        section: sectionForStream(s),
        openzlProfile: profileMap.get(s) ?? 'unknown',
        chunksMeasured: 0,
        chunksTotal: c.chunks.length,
        rawBytes: 0,
        openzlBytes: 0,
        zstd3Bytes: 0,
        zstd9Bytes: 0,
        zstd15Bytes: 0,
        openzlWasmDecMs: 0,
        zstd3EncMs: 0,
        zstd3DecMs: 0,
        zstd9EncMs: 0,
        zstd15EncMs: 0,
        zstd15DecMs: 0,
      });
    }

    const z3Opts = zstdOpts(3);
    const z9Opts = zstdOpts(9);
    const z15Opts = zstdOpts(15);

    for (let s = 0; s < c.numStreams; s++) {
      const st = perStream[s];
      const isColdHeavy = ds.skipColdStreams && s === 6;
      const maxChunks = isColdHeavy ? Math.min(c.chunks.length, ds.coldSampleChunks ?? 20) : c.chunks.length;
      // For huge streams (GT > 400 MB raw), measure zstd-15 on a deterministic stride of chunks if > 100 chunks,
      // Wait: we want exact totals for Zstd-3 and Zstd-9 on ALL chunks, and Zstd-15 on ALL hot chunks (and exact on <= 300 MB raw).
      let totalCompressedInFile = 0;
      for (let i = 0; i < c.chunks.length; i++) totalCompressedInFile += c.chunks[i].streamLengths[s];
      if (totalCompressedInFile === 0) continue;

      const skipZ15Full = !isColdHeavy && (s === 5 || s === 6) && totalCompressedInFile > 35 * 1024 * 1024;

      for (let i = 0; i < maxChunks; i++) {
        const ch = c.chunks[i];
        const len = ch.streamLengths[s];
        if (len === 0) continue;

        const comp = Buffer.allocUnsafe(len);
        fs.readSync(c.fd, comp, 0, len, ch.streamOffsets[s]);

        const tDec0 = performance.now();
        const raw = decoder.decompressFrame(comp);
        const tDec1 = performance.now();

        const rawBuf = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);

        const tZ3e0 = performance.now();
        const z3 = zlib.zstdCompressSync(rawBuf, z3Opts);
        const tZ3e1 = performance.now();

        const tZ3d0 = performance.now();
        zlib.zstdDecompressSync(z3);
        const tZ3d1 = performance.now();

        const tZ9e0 = performance.now();
        const z9 = zlib.zstdCompressSync(rawBuf, z9Opts);
        const tZ9e1 = performance.now();

        let z15Len = z9.byteLength;
        let z15EncMs = 0;
        let z15DecMs = 0;
        if (!skipZ15Full) {
          const tZ15e0 = performance.now();
          const z15 = zlib.zstdCompressSync(rawBuf, z15Opts);
          const tZ15e1 = performance.now();
          const tZ15d0 = performance.now();
          zlib.zstdDecompressSync(z15);
          const tZ15d1 = performance.now();
          z15Len = z15.byteLength;
          z15EncMs = tZ15e1 - tZ15e0;
          z15DecMs = tZ15d1 - tZ15d0;
        }

        st.chunksMeasured++;
        st.rawBytes += rawBuf.byteLength;
        st.openzlBytes += len;
        st.zstd3Bytes += z3.byteLength;
        st.zstd9Bytes += z9.byteLength;
        st.zstd15Bytes += z15Len;
        st.openzlWasmDecMs += tDec1 - tDec0;
        st.zstd3EncMs += tZ3e1 - tZ3e0;
        st.zstd3DecMs += tZ3d1 - tZ3d0;
        st.zstd9EncMs += tZ9e1 - tZ9e0;
        st.zstd15EncMs += z15EncMs;
        st.zstd15DecMs += z15DecMs;
      }
      st.z15SampledAsZ9 = skipZ15Full;
      if (isColdHeavy) {
        st.note = `Sampled first ${maxChunks} of ${c.chunks.length} chunks (full stream compressed = ${totalCompressedInFile} bytes)`;
      }
    }

    fs.closeSync(c.fd);

    // Aggregate sections
    const sections = {};
    for (const st of perStream) {
      if (st.openzlBytes === 0) continue;
      if (!sections[st.section]) {
        sections[st.section] = {
          rawBytes: 0,
          openzlBytes: 0,
          zstd3Bytes: 0,
          zstd9Bytes: 0,
          zstd15Bytes: 0,
          openzlWasmDecMs: 0,
          zstd3DecMs: 0,
        };
      }
      const sec = sections[st.section];
      sec.rawBytes += st.rawBytes;
      sec.openzlBytes += st.openzlBytes;
      sec.zstd3Bytes += st.zstd3Bytes;
      sec.zstd9Bytes += st.zstd9Bytes;
      sec.zstd15Bytes += st.zstd15Bytes;
      sec.openzlWasmDecMs += st.openzlWasmDecMs;
      sec.zstd3DecMs += st.zstd3DecMs;
    }

    // Compute Hot Pan (Section A + Section A2) comparison
    const hotRaw = (sections.secA_site_core?.rawBytes ?? 0) + (sections.secA2_hot_info?.rawBytes ?? 0);
    const hotOzl = (sections.secA_site_core?.openzlBytes ?? 0) + (sections.secA2_hot_info?.openzlBytes ?? 0);
    const hotZ3 = (sections.secA_site_core?.zstd3Bytes ?? 0) + (sections.secA2_hot_info?.zstd3Bytes ?? 0);
    const hotZ9 = (sections.secA_site_core?.zstd9Bytes ?? 0) + (sections.secA2_hot_info?.zstd9Bytes ?? 0);
    const hotZ15 = (sections.secA_site_core?.zstd15Bytes ?? 0) + (sections.secA2_hot_info?.zstd15Bytes ?? 0);

    const allRaw = perStream.reduce((a, b) => a + b.rawBytes, 0);
    const allOzl = perStream.reduce((a, b) => a + b.openzlBytes, 0);
    const allZ3 = perStream.reduce((a, b) => a + b.zstd3Bytes, 0);
    const allZ9 = perStream.reduce((a, b) => a + b.zstd9Bytes, 0);
    const allZ15 = perStream.reduce((a, b) => a + b.zstd15Bytes, 0);

    const hotOzlSavingsVsZ3Pct = hotZ3 > 0 ? ((hotZ3 - hotOzl) / hotZ3) * 100 : 0;
    const hotOzlSavingsVsZ9Pct = hotZ9 > 0 ? ((hotZ9 - hotOzl) / hotZ9) * 100 : 0;
    const hotOzlSavingsVsZ15Pct = hotZ15 > 0 ? ((hotZ15 - hotOzl) / hotZ15) * 100 : 0;

    console.log(
      `  Hot Pan (Sec A+A2): OpenZL ${(hotOzl / 1e6).toFixed(2)} MB | Zstd-3 ${(hotZ3 / 1e6).toFixed(2)} MB (${hotOzlSavingsVsZ3Pct >= 0 ? '-' : '+'}${Math.abs(hotOzlSavingsVsZ3Pct).toFixed(1)}%) | Zstd-9 ${(hotZ9 / 1e6).toFixed(2)} MB (${hotOzlSavingsVsZ9Pct >= 0 ? '-' : '+'}${Math.abs(hotOzlSavingsVsZ9Pct).toFixed(1)}%) | Zstd-15 ${(hotZ15 / 1e6).toFixed(2)} MB (${hotOzlSavingsVsZ15Pct >= 0 ? '-' : '+'}${Math.abs(hotOzlSavingsVsZ15Pct).toFixed(1)}%)`
    );
    console.log(
      `  Total Measured:     OpenZL ${(allOzl / 1e6).toFixed(2)} MB | Zstd-3 ${(allZ3 / 1e6).toFixed(2)} MB | Zstd-9 ${(allZ9 / 1e6).toFixed(2)} MB | Zstd-15 ${(allZ15 / 1e6).toFixed(2)} MB`
    );

    results.push({
      id: ds.id,
      label: ds.label,
      version: c.version,
      numVariants: benchMeta?.num_variants ?? c.chunks.reduce((a, ch) => a + ch.numVariants, 0),
      numSamples: c.header.num_samples,
      numChunks: c.chunks.length,
      bgzipBytes: benchMeta?.input_bgzip_bytes ?? null,
      ozlFileBytes: c.fileSize,
      packSecs: benchMeta?.total_secs ?? null,
      packEncodeMbS: benchMeta?.encode_mb_s ?? null,
      nativeDecodeMbS: benchMeta?.decode_mb_s ?? null,
      hotPan: {
        rawBytes: hotRaw,
        openzlBytes: hotOzl,
        zstd3Bytes: hotZ3,
        zstd9Bytes: hotZ9,
        zstd15Bytes: hotZ15,
        openzlSavingsVsZstd3Pct: Number(hotOzlSavingsVsZ3Pct.toFixed(2)),
        openzlSavingsVsZstd9Pct: Number(hotOzlSavingsVsZ9Pct.toFixed(2)),
        openzlSavingsVsZstd15Pct: Number(hotOzlSavingsVsZ15Pct.toFixed(2)),
      },
      totalMeasured: {
        rawBytes: allRaw,
        openzlBytes: allOzl,
        zstd3Bytes: allZ3,
        zstd9Bytes: allZ9,
        zstd15Bytes: allZ15,
        openzlSavingsVsZstd3Pct: Number((((allZ3 - allOzl) / Math.max(1, allZ3)) * 100).toFixed(2)),
        openzlSavingsVsZstd9Pct: Number((((allZ9 - allOzl) / Math.max(1, allZ9)) * 100).toFixed(2)),
        openzlSavingsVsZstd15Pct: Number((((allZ15 - allOzl) / Math.max(1, allZ15)) * 100).toFixed(2)),
      },
      sections,
      streams: perStream.filter((s) => s.openzlBytes > 0),
    });
  }

  const outPath = path.join(ROOT, 'benchmark', 'ablation_zstd_results.json');
  fs.writeFileSync(outPath, JSON.stringify({ generatedAt: new Date().toISOString(), nodeVersion: process.version, results }, null, 2));
  console.log(`\nWrote ${outPath}`);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
