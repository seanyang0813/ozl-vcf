#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { OzlVcfReader } from '../packages/ozl-vcf/dist/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const BASE_URL = process.env.DEMO_BASE_URL || 'http://localhost:8787/data';

// Load @gmod/tabix installed in web/node_modules
const webRequire = createRequire(path.join(ROOT, 'web', 'package.json'));
const { TabixIndexedFile } = webRequire('@gmod/tabix');

function fmtBytes(b) {
  if (b >= 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(2)} MB`;
  if (b >= 1024) return `${(b / 1024).toFixed(2)} KB`;
  return `${b} B`;
}

class MeteredRangeFilehandle {
  constructor(url) {
    this.url = url;
    this.cachedSize = null;
    this.bytesTransferred = 0;
    this.httpRequests = 0;
    this.fetchMs = 0;
  }
  reset() {
    this.bytesTransferred = 0;
    this.httpRequests = 0;
    this.fetchMs = 0;
  }
  async stat() {
    if (this.cachedSize !== null) return { size: this.cachedSize };
    const res = await fetch(this.url, { method: 'HEAD' });
    this.cachedSize = parseInt(res.headers.get('content-length') || '0', 10);
    return { size: this.cachedSize };
  }
  async read(length, position = 0) {
    if (length <= 0) return new Uint8Array(0);
    const t0 = performance.now();
    const res = await fetch(this.url, {
      headers: { Range: `bytes=${position}-${position + length - 1}` },
    });
    const ab = await res.arrayBuffer();
    this.fetchMs += performance.now() - t0;
    this.httpRequests += 1;
    this.bytesTransferred += ab.byteLength;
    return new Uint8Array(ab);
  }
  async readFile() {
    const t0 = performance.now();
    const res = await fetch(this.url);
    const ab = await res.arrayBuffer();
    this.fetchMs += performance.now() - t0;
    this.httpRequests += 1;
    this.bytesTransferred += ab.byteLength;
    return new Uint8Array(ab);
  }
}

async function queryTabix(tabix, vcfFh, tbiFh, start, end) {
  vcfFh.reset();
  tbiFh.reset();
  let count = 0;
  const t0 = performance.now();
  await tabix.getLines('17', Math.max(0, start - 1), end, (line) => {
    if (line && line.charCodeAt(0) !== 35) count++;
  });
  const totalMs = performance.now() - t0;
  return {
    count,
    bytesTransferred: vcfFh.bytesTransferred + tbiFh.bytesTransferred,
    httpRequests: vcfFh.httpRequests + tbiFh.httpRequests,
    totalMs,
  };
}

async function main() {
  const gzStat = fs.statSync(path.join(ROOT, 'data', 'chr17.vcf.gz'));
  const ozlStat = fs.statSync(path.join(ROOT, 'data', 'chr17.vcf.ozl'));

  console.log('=== ozl-vcf Pass/Fail Gate Verification (Live HTTP Range) ===');
  console.log(`Server: ${BASE_URL}`);

  const vcfFh = new MeteredRangeFilehandle(`${BASE_URL}/chr17.vcf.gz`);
  const tbiFh = new MeteredRangeFilehandle(`${BASE_URL}/chr17.vcf.gz.tbi`);
  const tabix = new TabixIndexedFile({
    filehandle: vcfFh,
    tbiFilehandle: tbiFh,
    chunkCacheSize: 0,
  });
  await tabix.getHeader();

  const reader = await OzlVcfReader.open(`${BASE_URL}/chr17.vcf.ozl`);
  console.log(
    `Opened chr17.vcf.ozl: contig=${reader.header.contig}, samples=${reader.header.num_samples}, chunks=${reader.header.num_chunks}, chunk_variants=${reader.header.chunk_variants}`
  );

  // Gate 4: Total .vcf.ozl file size < 90 MB (>= 5x smaller than .vcf.gz)
  const sizeRatio = gzStat.size / ozlStat.size;
  const gate4Pass = ozlStat.size < 90 * 1024 * 1024 && sizeRatio >= 5.0;
  console.log(
    `\n[Gate 4] File size: ${fmtBytes(ozlStat.size)} vs bgzip ${fmtBytes(gzStat.size)} (${sizeRatio.toFixed(2)}x smaller) -> ${gate4Pass ? 'PASS' : 'FAIL'}`
  );

  // Gate 1: 1 Mb BRCA1 pan (site/AF): chr17:41,196,312-42,196,312
  const bg1 = await queryTabix(tabix, vcfFh, tbiFh, 41196312, 42196312);
  const t1 = performance.now();
  const g1 = await reader.queryRegion(41196312, 42196312, ['pos', 'alleles', 'qual', 'af']);
  const g1TotalMs = performance.now() - t1;
  const gate1Pass = g1.telemetry.bytesTransferred < 100 * 1024 && g1TotalMs < 100;
  console.log(
    `\n[Gate 1] 1 Mb BRCA1 pan (site/AF):` +
      `\n  @ozl/vcf:    ${g1.variants.count} variants, ${fmtBytes(g1.telemetry.bytesTransferred)}, ${g1.telemetry.httpRequests} reqs, fetch=${g1.telemetry.fetchMs.toFixed(1)}ms decode=${g1.telemetry.decodeMs.toFixed(1)}ms total=${g1TotalMs.toFixed(1)}ms` +
      `\n  bgzip+tabix: ${bg1.count} variants, ${fmtBytes(bg1.bytesTransferred)}, ${bg1.httpRequests} reqs, total=${bg1.totalMs.toFixed(1)}ms` +
      `\n  Reduction:   ${(bg1.bytesTransferred / Math.max(1, g1.telemetry.bytesTransferred)).toFixed(1)}x fewer bytes, ${(bg1.totalMs / Math.max(0.1, g1TotalMs)).toFixed(1)}x faster -> ${gate1Pass ? 'PASS' : 'FAIL'}`
  );

  // Gate 2: 50 kb full-genotype fetch: >= 5x fewer bytes than bgzip
  const bg2 = await queryTabix(tabix, vcfFh, tbiFh, 41196312, 41246312);
  const t2 = performance.now();
  const g2 = await reader.queryRegion(41196312, 41246312, ['pos', 'alleles', 'qual', 'af', 'gt']);
  const g2TotalMs = performance.now() - t2;
  const g2Ratio = bg2.bytesTransferred / Math.max(1, g2.telemetry.bytesTransferred);
  const gate2Pass = g2Ratio >= 5.0;
  console.log(
    `\n[Gate 2] 50 kb full-genotype fetch (41,196,312-41,246,312):` +
      `\n  @ozl/vcf:    ${g2.variants.count} variants, ${fmtBytes(g2.telemetry.bytesTransferred)}, ${g2.telemetry.httpRequests} reqs, total=${g2TotalMs.toFixed(1)}ms` +
      `\n  bgzip+tabix: ${bg2.count} variants, ${fmtBytes(bg2.bytesTransferred)}, ${bg2.httpRequests} reqs, total=${bg2.totalMs.toFixed(1)}ms` +
      `\n  Reduction:   ${g2Ratio.toFixed(2)}x fewer bytes -> ${gate2Pass ? 'PASS' : 'FAIL'}`
  );

  // Gate 3: rs1799950 lookup (cold + warm): warm <= 2 HTTP Range requests, < 150 ms
  const g3Cold = await reader.searchRsId('rs1799950');
  const t3Warm = performance.now();
  const g3Warm = await reader.searchRsId('rs1799950');
  const g3WarmMs = performance.now() - t3Warm;
  const gate3Pass =
    g3Warm.variant !== null &&
    g3Warm.variant.pos === 41246481 &&
    g3Warm.telemetry.httpRequests <= 2 &&
    g3WarmMs < 150;
  console.log(
    `\n[Gate 3] rs1799950 lookup:` +
      `\n  Cold: ${fmtBytes(g3Cold.telemetry.bytesTransferred)}, ${g3Cold.telemetry.httpRequests} reqs, ${(g3Cold.telemetry.fetchMs + g3Cold.telemetry.decodeMs).toFixed(1)}ms` +
      `\n  Warm: pos=${g3Warm.variant?.pos} (${g3Warm.variant?.ref}>${g3Warm.variant?.alt}, AF=${g3Warm.variant?.af?.toFixed(5)}), ${fmtBytes(g3Warm.telemetry.bytesTransferred)}, ${g3Warm.telemetry.httpRequests} reqs, total=${g3WarmMs.toFixed(1)}ms -> ${gate3Pass ? 'PASS' : 'FAIL'}`
  );

  // Bonus Preset 2: Rare Variant Triage AF < 0.001 across 5 Mb
  const tRare = performance.now();
  const rare = await reader.queryRegion(40000000, 45000000, ['pos', 'af']);
  let rareCount = 0;
  for (let i = 0; i < rare.variants.count; i++) {
    if (rare.variants.af[i] < 0.001) rareCount++;
  }
  const rareMs = performance.now() - tRare;
  console.log(
    `\n[Preset 2] 5 Mb Rare Variant Triage (pos+af only): ${rareCount} / ${rare.variants.count} variants with AF < 0.001, ${fmtBytes(rare.telemetry.bytesTransferred)}, ${rare.telemetry.httpRequests} reqs, ${rareMs.toFixed(1)}ms`
  );

  const summary = {
    chunk_variants: reader.header.chunk_variants,
    gate1: { pass: gate1Pass, ozl_bytes: g1.telemetry.bytesTransferred, ozl_ms: g1TotalMs, bgzip_bytes: bg1.bytesTransferred, bgzip_ms: bg1.totalMs, ozl_reqs: g1.telemetry.httpRequests },
    gate2: { pass: gate2Pass, ozl_bytes: g2.telemetry.bytesTransferred, ozl_ms: g2TotalMs, bgzip_bytes: bg2.bytesTransferred, bgzip_ms: bg2.totalMs, ratio: g2Ratio },
    gate3: { pass: gate3Pass, warm_reqs: g3Warm.telemetry.httpRequests, warm_ms: g3WarmMs, warm_bytes: g3Warm.telemetry.bytesTransferred, cold_bytes: g3Cold.telemetry.bytesTransferred, pos: g3Warm.variant?.pos },
    gate4: { pass: gate4Pass, ozl_bytes: ozlStat.size, bgzip_bytes: gzStat.size, ratio: sizeRatio },
  };
  fs.writeFileSync(path.join(ROOT, 'data', 'gates_report.json'), JSON.stringify(summary, null, 2));

  if (!gate1Pass || !gate2Pass || !gate3Pass || !gate4Pass) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
