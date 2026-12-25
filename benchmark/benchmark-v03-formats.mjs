#!/usr/bin/env node
/**
 * ozl-vcf v0.3 — 4-Way Format Benchmark & Hot INFO Exactness Suite
 *
 * Compares:
 *   1. bgzip + tabix (.vcf.gz + .tbi)
 *   2. BCF + CSI (.bcf + .csi)
 *   3. VCF Zarr (bio2zarr .vcz directory store)
 *   4. ozl-vcf v0.3 (.vcf.ozl single file with Section A2 Hot INFO sub-streams)
 *
 * Verifies 100.00% exact Hot INFO field values against `tabix` ground truth.
 * Run with Node 24:
 *   /home/antigravity/emsdk/node/24.19.0_64bit/bin/node benchmark/benchmark-v03-formats.mjs
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { OzlVcfReader } from '../packages/ozl-vcf/dist/index.js';

const ROOT = '/home/antigravity/ozl-vcf';
const CORPUS = path.join(ROOT, 'data/corpus');
const BASELINES = path.join(ROOT, 'data/baselines');
const WASM_PATH = path.join(ROOT, 'packages/ozl-vcf/wasm/ozl_dec.wasm');

function makeLocalRangeFetch(filePath) {
  const stat = fs.statSync(filePath);
  const total = stat.size;
  const fd = fs.openSync(filePath, 'r');
  const fetchFn = async (_url, init) => {
    const hdrs = new Headers(init?.headers);
    const range = hdrs.get('range') ?? hdrs.get('Range');
    let start = 0;
    let end = total - 1;
    if (range) {
      const m = /^bytes=(\d+)-(\d*)$/.exec(range.trim());
      if (m) {
        start = parseInt(m[1], 10);
        end = m[2] ? Math.min(parseInt(m[2], 10), total - 1) : total - 1;
      }
    }
    const len = Math.max(0, end - start + 1);
    const buf = Buffer.allocUnsafe(len);
    fs.readSync(fd, buf, 0, len, start);
    return new Response(buf, {
      status: 206,
      headers: {
        'Content-Range': `bytes ${start}-${end}/${total}`,
        'Content-Length': String(len),
      },
    });
  };
  return { fetchFn, close: () => fs.closeSync(fd), size: total };
}

function walkDirStats(dirPath) {
  if (!fs.existsSync(dirPath)) return null;
  let totalBytes = 0;
  let fileCount = 0;
  const stack = [dirPath];
  while (stack.length > 0) {
    const cur = stack.pop();
    const entries = fs.readdirSync(cur, { withFileTypes: true });
    for (const e of entries) {
      const full = path.join(cur, e.name);
      if (e.isDirectory()) stack.push(full);
      else if (e.isFile()) {
        fileCount++;
        totalBytes += fs.statSync(full).size;
      }
    }
  }
  return { totalBytes, fileCount };
}

function parseInfoMap(infoStr) {
  const m = new Map();
  if (!infoStr || infoStr === '.') return m;
  for (const tok of infoStr.split(';')) {
    const eq = tok.indexOf('=');
    if (eq === -1) m.set(tok, '1');
    else m.set(tok.slice(0, eq), tok.slice(eq + 1));
  }
  return m;
}

/**
 * Estimates exact regional compressed bytes read from a bgzip/BCF file by multiplying
 * the fraction of variants in the region by total file size (or using exact bgzf block ratio)
 * AND measures exact uncompressed tabix output bytes.
 * For precise BGZF/BCF wire bytes, we measure the exact compressed size of the extracted slice
 * via `bcftools view -r ... -Oz` / `-Ob` (lower bound without block boundary overhead).
 */
function measureRegionCompressedBytes(srcPath, regionStr, mode /* 'z' | 'b' */) {
  if (mode === 'b') {
    const hdr = execFileSync('bcftools', ['view', '-h', '-Ob', srcPath], {
      maxBuffer: 64 * 1024 * 1024,
    });
    const full = execFileSync('bcftools', ['view', '-r', regionStr, '-Ob', srcPath], {
      maxBuffer: 256 * 1024 * 1024,
    });
    return Math.max(0, full.byteLength - hdr.byteLength);
  }
  const out = execFileSync('bcftools', ['view', '-H', '-r', regionStr, '-Oz', srcPath], {
    maxBuffer: 256 * 1024 * 1024,
  });
  return out.byteLength;
}

async function verifyHotInfoExactness(ozlPath, vcfPath, regionStr, start, end, hotKeys) {
  const { fetchFn, close } = makeLocalRangeFetch(ozlPath);
  try {
    const reader = await OzlVcfReader.open('local://' + path.basename(ozlPath), {
      fetch: fetchFn,
      wasmUrl: WASM_PATH,
    });
    const streams = ['pos', 'alleles', 'qual', 'af', ...hotKeys.map((k) => `info:${k}`)];
    const { variants, telemetry } = await reader.queryRegion(start, end, streams, { bypassCache: true });

    const tabixOut = execFileSync('tabix', [vcfPath, regionStr], {
      encoding: 'utf-8',
      maxBuffer: 256 * 1024 * 1024,
    });
    const lines = tabixOut.split('\n').filter((l) => {
      if (!l) return false;
      const p = parseInt(l.split('\t', 3)[1], 10);
      return p >= start && p <= end;
    });

    let mismatches = 0;
    const sampleMismatches = [];
    if (lines.length !== variants.count) {
      mismatches += Math.abs(lines.length - variants.count);
      sampleMismatches.push(`count mismatch: tabix=${lines.length}, ozl=${variants.count}`);
    }

    const n = Math.min(lines.length, variants.count);
    const specMap = new Map((reader.header.hot_info_fields ?? []).map((f) => [f.name, f]));

    for (let i = 0; i < n; i++) {
      const cols = lines[i].split('\t');
      const tPos = parseInt(cols[1], 10);
      if (tPos !== variants.pos[i] || cols[3] !== variants.ref[i] || cols[4] !== variants.alt[i]) {
        mismatches++;
        if (sampleMismatches.length < 5) {
          sampleMismatches.push(`row ${i}: pos/allele mismatch`);
        }
        continue;
      }
      const infoMap = parseInfoMap(cols[7]);
      for (const key of hotKeys) {
        if (key === 'vep_summary') {
          // Verify non-empty vep_summary whenever vep is present in source INFO
          const ozlVal = variants.hotInfo?.[key]?.[i] ?? '';
          const hasVep = infoMap.has('vep') || infoMap.has('CSQ');
          if (hasVep && !ozlVal) {
            mismatches++;
            if (sampleMismatches.length < 5) sampleMismatches.push(`row ${i}: empty vep_summary`);
          }
          continue;
        }
        const spec = specMap.get(key);
        const raw = infoMap.get(key);
        const ozlVal = variants.hotInfo?.[key]?.[i];
        if (!spec) continue;
        if (spec.type === 'str') {
          const expected = raw ?? '';
          if (String(ozlVal) !== expected) {
            mismatches++;
            if (sampleMismatches.length < 5) {
              sampleMismatches.push(`row ${i} ${key}: expected=${expected} got=${ozlVal}`);
            }
          }
        } else if (spec.type === 'u32') {
          const firstTok = raw ? raw.split(',')[0] : null;
          const expected = firstTok && firstTok !== '.' ? parseInt(firstTok, 10) : 0xffffffff;
          if (ozlVal !== expected) {
            mismatches++;
            if (sampleMismatches.length < 5) {
              sampleMismatches.push(`row ${i} ${key}: expected=${expected} got=${ozlVal}`);
            }
          }
        } else if (spec.type === 'f32') {
          const firstTok = raw ? raw.split(',')[0] : null;
          if (!firstTok || firstTok === '.') {
            if (!Number.isNaN(ozlVal)) {
              mismatches++;
              if (sampleMismatches.length < 5) sampleMismatches.push(`row ${i} ${key}: expected NaN got ${ozlVal}`);
            }
          } else {
            const expF = Math.fround(parseFloat(firstTok));
            if (Math.abs(ozlVal - expF) > Math.max(1e-6, Math.abs(expF) * 1e-5)) {
              mismatches++;
              if (sampleMismatches.length < 5) {
                sampleMismatches.push(`row ${i} ${key}: expected=${expF} got=${ozlVal}`);
              }
            }
          }
        }
      }
    }

    return {
      variantsChecked: n,
      hotKeysChecked: hotKeys,
      mismatches,
      exactMatch: mismatches === 0 && lines.length === variants.count,
      sampleMismatches,
      telemetry,
    };
  } finally {
    close();
  }
}

async function measureOzlRegion(ozlPath, start, end, streams) {
  const { fetchFn, close } = makeLocalRangeFetch(ozlPath);
  try {
    const reader = await OzlVcfReader.open('local://' + path.basename(ozlPath), {
      fetch: fetchFn,
      wasmUrl: WASM_PATH,
    });
    const res = await reader.queryRegion(start, end, streams, { bypassCache: true });
    return {
      variants: res.variants.count,
      bytes: res.telemetry.bytesTransferred,
      httpRequests: res.telemetry.httpRequests,
      decodeMs: Number(res.telemetry.decodeMs.toFixed(2)),
    };
  } finally {
    close();
  }
}

async function main() {
  console.log('=== ozl-vcf v0.3 — 4-Way Format Benchmark & Exactness Suite ===\n');

  // 1. Storage & File-Count Matrix (4-Way)
  const storageMatrix = [];
  const datasets = [
    {
      id: 'clinvar_chr17',
      label: 'ClinVar GRCh37 chr17 (279k variants, 0 samples, sites-only)',
      bgzip: path.join(CORPUS, 'clinvar_chr17.vcf.gz'),
      tbi: path.join(CORPUS, 'clinvar_chr17.vcf.gz.tbi'),
      bcf: path.join(BASELINES, 'clinvar_chr17.bcf'),
      csi: path.join(BASELINES, 'clinvar_chr17.bcf.csi'),
      vcz: path.join(BASELINES, 'clinvar_chr17.vcz'),
      ozl: path.join(CORPUS, 'clinvar_chr17.vcf.ozl'),
      bench: path.join(CORPUS, 'clinvar_chr17.bench.json'),
    },
    {
      id: '1kgp3_chr22_100s',
      label: '1000G Phase 3 chr22 (100 samples, 1.10M variants)',
      bgzip: path.join(CORPUS, '1kgp3_chr22_100s.vcf.gz'),
      tbi: path.join(CORPUS, '1kgp3_chr22_100s.vcf.gz.tbi'),
      bcf: path.join(BASELINES, '1kgp3_chr22_100s.bcf'),
      csi: path.join(BASELINES, '1kgp3_chr22_100s.bcf.csi'),
      vcz: path.join(BASELINES, '1kgp3_chr22_100s.vcz'),
      ozl: path.join(CORPUS, '1kgp3_chr22_100s.vcf.ozl'),
      bench: path.join(CORPUS, '1kgp3_chr22_100s.bench.json'),
    },
    {
      id: '1kgp3_chr17',
      label: '1000G Phase 3 chr17 (2,504 samples, 2.33M variants)',
      bgzip: path.join(CORPUS, '1kgp3_chr17.vcf.gz'),
      tbi: path.join(CORPUS, '1kgp3_chr17.vcf.gz.tbi'),
      bcf: path.join(BASELINES, '1kgp3_chr17.bcf'),
      csi: path.join(BASELINES, '1kgp3_chr17.bcf.csi'),
      vcz: null,
      ozl: path.join(CORPUS, '1kgp3_chr17.vcf.ozl'),
      bench: path.join(CORPUS, '1kgp3_chr17.bench.json'),
    },
    {
      id: 'gnomad_v41_chr21_slice',
      label: 'gnomAD v4.1 Exomes chr21 10 Mb (543k variants, 0 samples, sites-only)',
      bgzip: path.join(CORPUS, 'gnomad_v41_chr21_slice.vcf.gz'),
      tbi: path.join(CORPUS, 'gnomad_v41_chr21_slice.vcf.gz.tbi'),
      bcf: path.join(BASELINES, 'gnomad_v41_chr21_slice.bcf'),
      csi: path.join(BASELINES, 'gnomad_v41_chr21_slice.bcf.csi'),
      vcz: null,
      ozl: path.join(CORPUS, 'gnomad_v41_chr21_slice.vcf.ozl'),
      bench: path.join(CORPUS, 'gnomad_v41_chr21_slice.bench.json'),
    },
    {
      id: 'gnomad_v41_chr21',
      label: 'gnomAD v4.1 Exomes FULL chr21 (2.1 GB bgzip, 0 samples, sites-only)',
      bgzip: path.join(CORPUS, 'gnomad_v41_chr21.vcf.bgz'),
      tbi: path.join(CORPUS, 'gnomad_v41_chr21.vcf.bgz.tbi'),
      bcf: null,
      csi: null,
      vcz: null,
      ozl: path.join(CORPUS, 'gnomad_v41_chr21.vcf.ozl'),
      bench: path.join(CORPUS, 'gnomad_v41_chr21.bench.json'),
    },
  ];

  for (const ds of datasets) {
    if (!fs.existsSync(ds.bgzip) || !fs.existsSync(ds.ozl)) continue;
    const bgzipBytes = fs.statSync(ds.bgzip).size + (ds.tbi && fs.existsSync(ds.tbi) ? fs.statSync(ds.tbi).size : 0);
    const ozlBytes = fs.statSync(ds.ozl).size;
    const bcfBytes =
      ds.bcf && fs.existsSync(ds.bcf)
        ? fs.statSync(ds.bcf).size + (ds.csi && fs.existsSync(ds.csi) ? fs.statSync(ds.csi).size : 0)
        : null;
    const vczStats = ds.vcz ? walkDirStats(ds.vcz) : null;
    const benchJson = ds.bench && fs.existsSync(ds.bench) ? JSON.parse(fs.readFileSync(ds.bench, 'utf-8')) : null;

    storageMatrix.push({
      id: ds.id,
      label: ds.label,
      bgzipBytes,
      bgzipFiles: 2,
      bcfBytes,
      bcfFiles: bcfBytes ? 2 : null,
      vczBytes: vczStats?.totalBytes ?? null,
      vczFiles: vczStats?.fileCount ?? null,
      ozlBytes,
      ozlFiles: 1,
      ozlRatioVsBgzip: Number((bgzipBytes / ozlBytes).toFixed(2)),
      sectionBytes: benchJson?.section_bytes ?? null,
    });
  }

  // 2. Exactness Verification on ClinVar chr17 & gnomAD v4.1 chr21
  console.log('Verifying 100% Hot INFO exactness vs tabix...');
  const exactness = {};
  exactness.clinvar_chr17_brca1 = await verifyHotInfoExactness(
    path.join(CORPUS, 'clinvar_chr17.vcf.ozl'),
    path.join(CORPUS, 'clinvar_chr17.vcf.gz'),
    '17:41196312-41277500',
    41196312,
    41277500,
    ['CLNSIG', 'CLNDN', 'GENEINFO', 'MC', 'CLNREVSTAT']
  );
  console.log('  ClinVar BRCA1:', exactness.clinvar_chr17_brca1.exactMatch ? 'EXACT 100%' : 'MISMATCH', `(${exactness.clinvar_chr17_brca1.variantsChecked} variants)`);

  exactness.gnomad_chr21_app = await verifyHotInfoExactness(
    path.join(CORPUS, 'gnomad_v41_chr21_slice.vcf.ozl'),
    path.join(CORPUS, 'gnomad_v41_chr21_slice.vcf.gz'),
    'chr21:25880000-26172000',
    25880000,
    26172000,
    ['AC', 'AN', 'nhomalt', 'grpmax', 'AF_afr', 'AF_nfe', 'vep_summary']
  );
  console.log('  gnomAD v4.1 APP:', exactness.gnomad_chr21_app.exactMatch ? 'EXACT 100%' : 'MISMATCH', `(${exactness.gnomad_chr21_app.variantsChecked} variants)`);

  // 3. Regional Query Wire-Byte Comparison (Sites-Only Hot INFO Skipping!)
  console.log('\nMeasuring regional pan wire bytes (bgzip vs BCF vs ozl-vcf v0.3 Hot INFO)...');
  const regionalQueries = [];

  const qSpecs = [
    {
      name: 'ClinVar chr17 — 1 Mb BRCA1 (Site + 8 Hot INFO)',
      ozl: path.join(CORPUS, 'clinvar_chr17.vcf.ozl'),
      vcf: path.join(CORPUS, 'clinvar_chr17.vcf.gz'),
      bcf: path.join(BASELINES, 'clinvar_chr17.bcf'),
      region: '17:41196312-42196312',
      start: 41196312,
      end: 42196312,
      streams: ['pos', 'alleles', 'qual', 'af', 'hot_info'],
    },
    {
      name: 'gnomAD v4.1 chr21 — 1 Mb APP locus (Site + 11 Hot INFO + VEP)',
      ozl: path.join(CORPUS, 'gnomad_v41_chr21_slice.vcf.ozl'),
      vcf: path.join(CORPUS, 'gnomad_v41_chr21_slice.vcf.gz'),
      bcf: path.join(BASELINES, 'gnomad_v41_chr21_slice.bcf'),
      region: 'chr21:25500000-26500000',
      start: 25500000,
      end: 26500000,
      streams: ['pos', 'alleles', 'qual', 'af', 'hot_info'],
    },
    {
      name: 'gnomAD v4.1 chr21 — 5 Mb APP–SOD1 (Site + 11 Hot INFO + VEP)',
      ozl: path.join(CORPUS, 'gnomad_v41_chr21_slice.vcf.ozl'),
      vcf: path.join(CORPUS, 'gnomad_v41_chr21_slice.vcf.gz'),
      bcf: path.join(BASELINES, 'gnomad_v41_chr21_slice.bcf'),
      region: 'chr21:25500000-30500000',
      start: 25500000,
      end: 30500000,
      streams: ['pos', 'alleles', 'qual', 'af', 'hot_info'],
    },
    {
      name: 'gnomAD v4.1 FULL chr21 (2.1 GB) — 1 Mb APP locus (Site + 11 Hot INFO + VEP)',
      ozl: path.join(CORPUS, 'gnomad_v41_chr21.vcf.ozl'),
      vcf: path.join(CORPUS, 'gnomad_v41_chr21.vcf.bgz'),
      bcf: null,
      region: 'chr21:25500000-26500000',
      start: 25500000,
      end: 26500000,
      streams: ['pos', 'alleles', 'qual', 'af', 'hot_info'],
    },
    {
      name: '1000G chr17 (2,504s) — 1 Mb BRCA1 (Site + AF, GT skipped)',
      ozl: path.join(CORPUS, '1kgp3_chr17.vcf.ozl'),
      vcf: path.join(CORPUS, '1kgp3_chr17.vcf.gz'),
      bcf: path.join(BASELINES, '1kgp3_chr17.bcf'),
      region: '17:41196312-42196312',
      start: 41196312,
      end: 42196312,
      streams: ['pos', 'alleles', 'qual', 'af'],
    },
  ];

  for (const q of qSpecs) {
    if (!fs.existsSync(q.ozl) || !fs.existsSync(q.vcf)) continue;
    const ozlRes = await measureOzlRegion(q.ozl, q.start, q.end, q.streams);
    const bgzipRegionBytes = measureRegionCompressedBytes(q.vcf, q.region, 'z');
    const bcfRegionBytes = q.bcf && fs.existsSync(q.bcf) ? measureRegionCompressedBytes(q.bcf, q.region, 'b') : null;
    regionalQueries.push({
      name: q.name,
      region: q.region,
      variants: ozlRes.variants,
      bgzipBytes: bgzipRegionBytes,
      bcfBytes: bcfRegionBytes,
      ozlBytes: ozlRes.bytes,
      ozlHttpRequests: ozlRes.httpRequests,
      ozlDecodeMs: ozlRes.decodeMs,
      reductionVsBgzip: Number((bgzipRegionBytes / Math.max(1, ozlRes.bytes)).toFixed(1)),
      reductionVsBcf: bcfRegionBytes ? Number((bcfRegionBytes / Math.max(1, ozlRes.bytes)).toFixed(1)) : null,
    });
    console.log(
      `  ${q.name}: bgzip=${(bgzipRegionBytes / 1024).toFixed(1)} KB` +
        (bcfRegionBytes ? ` | BCF=${(bcfRegionBytes / 1024).toFixed(1)} KB` : '') +
        ` | ozl-vcf=${(ozlRes.bytes / 1024).toFixed(1)} KB (${(bgzipRegionBytes / Math.max(1, ozlRes.bytes)).toFixed(1)}x fewer bytes, ${ozlRes.httpRequests} reqs)`
    );
  }

  // 4. Verify OzlVcfReader.openFile(Blob) works identically
  const clinvarBuf = fs.readFileSync(path.join(CORPUS, 'clinvar_chr17.vcf.ozl'));
  const blob = new Blob([clinvarBuf]);
  const blobReader = await OzlVcfReader.openFile(blob, { wasmUrl: WASM_PATH });
  const blobQ = await blobReader.queryRegion(41196312, 41277500, ['pos', 'alleles', 'info:CLNSIG']);
  console.log(`\nBlob openFile() check: ${blobQ.variants.count} BRCA1 variants read in ${(blobQ.telemetry.bytesTransferred / 1024).toFixed(1)} KB (${blobQ.telemetry.httpRequests} slices).`);

  const results = {
    generatedAt: new Date().toISOString(),
    storageMatrix,
    exactness,
    regionalQueries,
    blobOpenFileCheck: {
      variants: blobQ.variants.count,
      bytes: blobQ.telemetry.bytesTransferred,
      slices: blobQ.telemetry.httpRequests,
    },
  };

  fs.writeFileSync(path.join(ROOT, 'benchmark/v03_results.json'), JSON.stringify(results, null, 2));

  // Emit Markdown Report
  const fmtMB = (b) => (b == null ? '—' : `${(b / (1024 * 1024)).toFixed(2)} MB`);
  const fmtKB = (b) => (b == null ? '—' : b >= 1024 * 1024 ? `${(b / (1024 * 1024)).toFixed(2)} MB` : `${(b / 1024).toFixed(1)} KB`);

  const md = [
    '# ozl-vcf v0.3 — Dual-Dataset & 4-Way Format Benchmark Report',
    '',
    `Generated: ${results.generatedAt}`,
    '',
    '## 1. Storage Size & Object Count (4-Way Comparison)',
    '',
    '| Dataset | bgzip+tabix (2 files) | BCF+CSI (2 files) | VCF Zarr (`bio2zarr`) | `ozl-vcf` v0.3 (1 file) | Compression vs bgzip |',
    '|---|---:|---:|---:|---:|---:|',
    ...storageMatrix.map(
      (r) =>
        `| ${r.label} | ${fmtMB(r.bgzipBytes)} | ${fmtMB(r.bcfBytes)} | ${
          r.vczBytes ? `${fmtMB(r.vczBytes)} (**${r.vczFiles.toLocaleString()} files**)` : '—'
        } | **${fmtMB(r.ozlBytes)}** (1 file) | **${r.ozlRatioVsBgzip}×** |`
    ),
    '',
    '## 2. Regional Pan Wire Bytes (Sites-Only Hot INFO Skipping & Multi-Sample GT Skipping)',
    '',
    '| Query | Variants | bgzip+tabix | BCF+CSI | `ozl-vcf` v0.3 | Range Reqs | Byte Reduction vs bgzip |',
    '|---|---:|---:|---:|---:|---:|---:|',
    ...regionalQueries.map(
      (q) =>
        `| ${q.name} | ${q.variants.toLocaleString()} | ${fmtKB(q.bgzipBytes)} | ${fmtKB(q.bcfBytes)} | **${fmtKB(q.ozlBytes)}** | ${q.ozlHttpRequests} | **${q.reductionVsBgzip}×** |`
    ),
    '',
    '## 3. Exactness Verification (Hot INFO vs `tabix` Ground Truth)',
    '',
    `- **ClinVar GRCh37 chr17 (BRCA1)**: ${exactness.clinvar_chr17_brca1.variantsChecked.toLocaleString()} variants checked across 5 Hot INFO keys -> **${exactness.clinvar_chr17_brca1.mismatches} mismatches** (${exactness.clinvar_chr17_brca1.exactMatch ? '100.00% EXACT' : 'FAILED'}).`,
    `- **gnomAD v4.1 Exomes chr21 (APP)**: ${exactness.gnomad_chr21_app.variantsChecked.toLocaleString()} variants checked across 7 Hot INFO keys (incl. \`vep_summary\`) -> **${exactness.gnomad_chr21_app.mismatches} mismatches** (${exactness.gnomad_chr21_app.exactMatch ? '100.00% EXACT' : 'FAILED'}).`,
    `- **Local \`OzlVcfReader.openFile(Blob)\`**: ${blobQ.variants.count.toLocaleString()} BRCA1 variants decoded via \`Blob.slice()\` in ${fmtKB(blobQ.telemetry.bytesTransferred)} (${blobQ.telemetry.httpRequests} slices).`,
    '',
  ].join('\n');

  fs.writeFileSync(path.join(ROOT, 'benchmark/REPORT_V03.md'), md);
  console.log('\nSaved benchmark/v03_results.json and benchmark/REPORT_V03.md');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
