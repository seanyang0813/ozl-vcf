#!/usr/bin/env node
/**
 * Verifies every endpoint of server/hybrid-service.mjs in BOTH:
 *   1) MODE=hybrid (HTTP Range over static object storage on port 8788)
 *   2) MODE=server (local NVMe pread Range on ephemeral port 8789)
 * Also measures real Hybrid Cold vs Hybrid Warm metrics + captures real gene/variant/genotype
 * snapshots from the 5-chromosome 1000G corpus into benchmark/hybrid_results.json.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';

const HYBRID_URL = 'http://localhost:8788';
const SERVER_URL = 'http://localhost:8789';
const NODE24 = '/home/antigravity/emsdk/node/24.19.0_64bit/bin/node';
const OUT_JSON = '/home/antigravity/ozl-vcf/benchmark/hybrid_results.json';

function assert(cond, msg) {
  if (!cond) throw new Error(`ASSERTION FAILED: ${msg}`);
}

async function fetchJson(url, init) {
  const t0 = performance.now();
  const res = await fetch(url, init);
  const text = await res.text();
  const wallMs = performance.now() - t0;
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} for ${url}: ${text}`);
  }
  return {
    data: JSON.parse(text),
    clientBytes: Buffer.byteLength(text, 'utf8'),
    wallMs: Number(wallMs.toFixed(2)),
  };
}

async function runSuite(baseUrl, label) {
  console.log(`\n=== Testing ${label} (${baseUrl}) ===`);

  const h = await fetchJson(`${baseUrl}/api/health`);
  assert(h.data.status === 'ok', 'health ok');
  console.log(`  [health] mode=${h.data.mode}, substrate=${h.data.substrate}`);

  const g = await fetchJson(`${baseUrl}/api/genes`);
  assert(g.data.genes.length === 15, '15 genes');
  assert(g.data.panels.length === 4, '4 panels');
  assert(g.data.rsids.length === 7, '7 iconic rsIDs');

  // Clear cache first to guarantee Cold measurement
  await fetchJson(`${baseUrl}/api/cache/clear`, { method: 'POST' });

  // 1. 1 Mb BRCA1 Browse (Cold vs Warm)
  const brca1Cold = await fetchJson(`${baseUrl}/api/region?chr=17&start=41196312&end=42196312&limit=100`);
  assert(brca1Cold.data.totalMatched > 25000, 'BRCA1 1Mb > 25k variants');
  const brca1Warm = await fetchJson(`${baseUrl}/api/region?chr=17&start=41196312&end=42196312&limit=100`);
  assert(brca1Warm.data.telemetry.originBytes === 0, 'Warm BRCA1 should read 0 origin bytes');
  console.log(
    `  [1 Mb BRCA1] Cold: ${brca1Cold.wallMs}ms (origin=${(brca1Cold.data.telemetry.originBytes / 1024).toFixed(1)}KB, client=${(brca1Cold.clientBytes / 1024).toFixed(1)}KB) | Warm: ${brca1Warm.wallMs}ms (origin=0B)`
  );

  // 2. 5-Chromosome Clinical Panel (7 genes across chr17, 19, 20, 21, 22)
  const panelBody = JSON.stringify({
    genes: ['BRCA1', 'TP53', 'APOE', 'LDLR', 'PRNP', 'APP', 'CHEK2'],
    limitPerRegion: 40,
  });
  const panelCold = await fetchJson(`${baseUrl}/api/panel`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: panelBody,
  });
  assert(panelCold.data.chromosomesTouched === 5, '5 chromosomes touched');
  assert(panelCold.data.totalMatched > 10000, '5-chr panel > 10k variants');
  const panelWarm = await fetchJson(`${baseUrl}/api/panel`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: panelBody,
  });
  assert(panelWarm.data.telemetry.originBytes === 0, 'Warm 5-chr panel should read 0 origin bytes');
  console.log(
    `  [5-Chr Panel] Cold: ${panelCold.wallMs}ms (5 chrs, ${panelCold.data.totalMatched} vars, origin=${(panelCold.data.telemetry.originBytes / 1024).toFixed(1)}KB, client=${(panelCold.clientBytes / 1024).toFixed(1)}KB) | Warm: ${panelWarm.wallMs}ms (origin=0B)`
  );

  // 3. 5 Mb Rare Variant Triage (AF < 0.001)
  const rareCold = await fetchJson(`${baseUrl}/api/region?chr=17&start=40000000&end=45000000&afBelow=0.001&limit=100`);
  assert(rareCold.data.totalMatched > 80000, '5Mb rare > 80k variants');
  const rareWarm = await fetchJson(`${baseUrl}/api/region?chr=17&start=40000000&end=45000000&afBelow=0.001&limit=100`);
  assert(rareWarm.data.telemetry.originBytes === 0, 'Warm 5Mb rare should read 0 origin bytes');
  console.log(
    `  [5 Mb Rare]   Cold: ${rareCold.wallMs}ms (${rareCold.data.totalMatched} rare, origin=${(rareCold.data.telemetry.originBytes / 1024).toFixed(1)}KB, client=${(rareCold.clientBytes / 1024).toFixed(1)}KB) | Warm: ${rareWarm.wallMs}ms (origin=0B)`
  );

  // 4. Cross-Chr Direct rsID Search (APOE e4 rs429358 on chr19 & BRCA1 rs1799950 on chr17)
  const rsidCold = await fetchJson(`${baseUrl}/api/rsid/rs429358`);
  assert(rsidCold.data.found && rsidCold.data.variant.contig === '19' && rsidCold.data.variant.pos === 45411941, 'rs429358 on chr19');
  const rsidWarm = await fetchJson(`${baseUrl}/api/rsid/rs429358`);
  assert(rsidWarm.data.telemetry.originBytes === 0, 'Warm rs429358 should read 0 origin bytes');
  const rsidBrca = await fetchJson(`${baseUrl}/api/rsid/rs1799950`);
  assert(rsidBrca.data.found && rsidBrca.data.variant.contig === '17' && rsidBrca.data.variant.pos === 41246481, 'rs1799950 on chr17');
  console.log(
    `  [rs429358]    Cold: ${rsidCold.wallMs}ms (chr19:45411941 APOE, origin=${(rsidCold.data.telemetry.originBytes / 1024).toFixed(1)}KB, client=${(rsidCold.clientBytes / 1024).toFixed(1)}KB) | Warm: ${rsidWarm.wallMs}ms (origin=0B)`
  );

  // 5. 100-Exon Batch Query (Query Planner)
  const exons = Array.from({ length: 100 }, (_, i) => ({
    chr: '17',
    start: 40000000 + i * 25000,
    end: 40000000 + i * 25000 + 1500,
    label: `Exon_${i + 1}`,
  }));
  await fetchJson(`${baseUrl}/api/cache/clear`, { method: 'POST' });
  const batchCold = await fetchJson(`${baseUrl}/api/panel`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ regions: exons, limitPerRegion: 3 }),
  });
  assert(batchCold.data.regionsRequested === 100, '100 regions');
  const batchWarm = await fetchJson(`${baseUrl}/api/panel`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ regions: exons, limitPerRegion: 3 }),
  });
  assert(batchWarm.data.telemetry.originBytes === 0, 'Warm 100-exon batch should read 0 origin bytes');
  console.log(
    `  [100-Exon]    Cold: ${batchCold.wallMs}ms (${batchCold.data.telemetry.uniqueChunks} chunks, ${batchCold.data.telemetry.coalescedRequests} req, origin=${(batchCold.data.telemetry.originBytes / 1024).toFixed(1)}KB, client=${(batchCold.clientBytes / 1024).toFixed(1)}KB) | Warm: ${batchWarm.wallMs}ms (origin=0B)`
  );

  // 6. Exact 2,504-sample Genotype Summary (APOE rs429358 & BRCA1 rs1799950)
  const gtApoe = await fetchJson(`${baseUrl}/api/genotypes?chr=19&pos=45411941&sampleLimit=12`);
  assert(gtApoe.data.numSamples === 2504, '2504 samples');
  assert(gtApoe.data.summary.homRef + gtApoe.data.summary.het + gtApoe.data.summary.homAlt + gtApoe.data.summary.missing === 2504, 'sum == 2504');
  console.log(
    `  [GT APOE ε4]  ${gtApoe.wallMs}ms (homRef=${gtApoe.data.summary.homRef}, het=${gtApoe.data.summary.het}, homAlt=${gtApoe.data.summary.homAlt}, gtAf=${gtApoe.data.summary.gtAf}, client=${(gtApoe.clientBytes / 1024).toFixed(1)}KB)`
  );

  return {
    mode: h.data.mode,
    workloads: {
      brca1_1mb: {
        cold: { wallMs: brca1Cold.wallMs, clientBytes: brca1Cold.clientBytes, ...brca1Cold.data.telemetry, totalMatched: brca1Cold.data.totalMatched },
        warm: { wallMs: brca1Warm.wallMs, clientBytes: brca1Warm.clientBytes, ...brca1Warm.data.telemetry, totalMatched: brca1Warm.data.totalMatched },
      },
      panel_5chr: {
        cold: { wallMs: panelCold.wallMs, clientBytes: panelCold.clientBytes, ...panelCold.data.telemetry, totalMatched: panelCold.data.totalMatched, chromosomesTouched: 5 },
        warm: { wallMs: panelWarm.wallMs, clientBytes: panelWarm.clientBytes, ...panelWarm.data.telemetry, totalMatched: panelWarm.data.totalMatched, chromosomesTouched: 5 },
      },
      rare_5mb: {
        cold: { wallMs: rareCold.wallMs, clientBytes: rareCold.clientBytes, ...rareCold.data.telemetry, totalMatched: rareCold.data.totalMatched },
        warm: { wallMs: rareWarm.wallMs, clientBytes: rareWarm.clientBytes, ...rareWarm.data.telemetry, totalMatched: rareWarm.data.totalMatched },
      },
      rsid_cross_chr: {
        rsid: 'rs429358',
        cold: { wallMs: rsidCold.wallMs, clientBytes: rsidCold.clientBytes, ...rsidCold.data.telemetry },
        warm: { wallMs: rsidWarm.wallMs, clientBytes: rsidWarm.clientBytes, ...rsidWarm.data.telemetry },
      },
      batch_100_exons: {
        cold: { wallMs: batchCold.wallMs, clientBytes: batchCold.clientBytes, ...batchCold.data.telemetry, totalMatched: batchCold.data.totalMatched },
        warm: { wallMs: batchWarm.wallMs, clientBytes: batchWarm.clientBytes, ...batchWarm.data.telemetry, totalMatched: batchWarm.data.totalMatched },
      },
    },
  };
}

async function captureClinicalSnapshots(baseUrl) {
  const genesToSnap = ['BRCA1', 'TP53', 'APOE', 'LDLR', 'APP', 'COMT', 'CHEK2'];
  const snapshots = {};
  for (const sym of genesToSnap) {
    const r = await fetchJson(`${baseUrl}/api/gene/${sym}?limit=12&includeInfo=1`);
    // Pick the highest-AF or iconic variant to fetch exact 2,504-sample genotypes
    const iconicPos = { BRCA1: 41246481, TP53: 7579472, APOE: 45411941, COMT: 19951271, CHEK2: 29121087 }[sym];
    const targetPos = iconicPos || (r.data.variants[0]?.pos ?? r.data.gene.start);
    const gt = await fetchJson(`${baseUrl}/api/genotypes?chr=${r.data.gene.chr}&pos=${targetPos}&sampleLimit=8`);
    snapshots[sym] = {
      gene: r.data.gene,
      totalMatched: r.data.totalMatched,
      density: r.data.density,
      variants: r.data.variants.slice(0, 10),
      featuredGenotype: {
        pos: targetPos,
        summary: gt.data.summary,
        carriers: gt.data.carriers.slice(0, 6),
        info: gt.data.info,
      },
    };
  }
  return snapshots;
}

async function main() {
  // 1. Test live Hybrid service on port 8788
  const hybridRes = await runSuite(HYBRID_URL, 'HYBRID MODE (HTTP Range -> Static Origin)');
  const snapshots = await captureClinicalSnapshots(HYBRID_URL);

  // 2. Spawn temporary Server mode (local NVMe pread) on port 8789 and test
  const srvProc = spawn(NODE24, ['/home/antigravity/ozl-vcf/server/hybrid-service.mjs'], {
    env: { ...process.env, MODE: 'server', PORT: '8789' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Server mode startup timeout')), 10000);
    srvProc.stdout.on('data', (d) => {
      if (d.toString().includes('listening')) {
        clearTimeout(timer);
        resolve();
      }
    });
    srvProc.stderr.on('data', (d) => console.error('[server stderr]', d.toString()));
  });

  let serverRes;
  try {
    serverRes = await runSuite(SERVER_URL, 'SERVER MODE (Local NVMe Direct Range)');
  } finally {
    srvProc.kill('SIGTERM');
  }

  const out = {
    generated_at: new Date().toISOString(),
    hybrid: hybridRes,
    server: serverRes,
    clinical_snapshots: snapshots,
  };
  fs.writeFileSync(OUT_JSON, JSON.stringify(out, null, 2));
  console.log(`\nPASS: Hybrid + Server verification complete. Saved ${OUT_JSON}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
