#!/usr/bin/env node
/**
 * ozl-vcf Hybrid & Server Query Service (Zero ETL, Zero Database)
 *
 * Keeps `.vcf.ozl` (OZLVCF02) as the sole primary storage and query substrate:
 *   - MODE=hybrid (default): reads `.vcf.ozl` from static object storage (ORIGIN_URL)
 *     via HTTP Range requests + shared in-memory LRU chunk cache.
 *   - MODE=server: reads local `.vcf.ozl` files directly via fs.promises Range reads
 *     (zero HTTP hop, larger LRU cache) — still zero ETL, zero relational DB.
 *
 * Requires Node 24+ (for Wasm64 OpenZL decompressor):
 *   /home/antigravity/emsdk/node/24.19.0_64bit/bin/node server/hybrid-service.mjs
 */
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { OzlVcfReader } from '../packages/ozl-vcf/dist/index.js';
import {
  CLINICAL_GENES,
  CLINICAL_PANELS,
  GENE_BY_SYMBOL,
  ICONIC_RSIDS,
  MOUNTED_CHROMOSOMES,
  findOverlappingGene,
} from './genes.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const CORPUS_DIR = path.join(ROOT, 'data', 'corpus');

const MODE = (process.env.MODE || 'hybrid').toLowerCase() === 'server' ? 'server' : 'hybrid';
const PORT = parseInt(process.env.PORT || (MODE === 'server' ? '8789' : '8788'), 10);
const ORIGIN_URL = (process.env.ORIGIN_URL || 'http://localhost:8787/data/corpus').replace(/\/$/, '');
const MAX_CACHED_CHUNKS = MODE === 'server' ? 2048 : 512;

// Custom local-file fetch adapter for MODE=server (zero HTTP hop, direct pread Range I/O)
function createLocalFsFetch(baseDir) {
  const handles = new Map();
  async function getHandle(filePath) {
    let entry = handles.get(filePath);
    if (!entry) {
      const fh = await fs.open(filePath, 'r');
      const st = await fh.stat();
      entry = { fh, size: st.size };
      handles.set(filePath, entry);
    }
    return entry;
  }

  return async function localFetch(input, init = {}) {
    const urlStr = typeof input === 'string' ? input : input.toString();
    const fileName = path.basename(new URL(urlStr, 'http://local').pathname);
    const filePath = path.join(baseDir, fileName);
    const { fh, size } = await getHandle(filePath);

    const method = (init.method || 'GET').toUpperCase();
    const headersObj = init.headers || {};
    const rangeHeader =
      typeof headersObj.get === 'function'
        ? headersObj.get('range') || headersObj.get('Range')
        : headersObj.Range || headersObj.range;

    if (method === 'HEAD') {
      return new Response(null, {
        status: 200,
        headers: { 'content-length': String(size), 'accept-ranges': 'bytes' },
      });
    }

    if (rangeHeader && rangeHeader.startsWith('bytes=')) {
      const [sStr, eStr] = rangeHeader.slice(6).split('-');
      const start = sStr === '' ? 0 : parseInt(sStr, 10);
      const end = eStr === '' ? size - 1 : Math.min(size - 1, parseInt(eStr, 10));
      const len = Math.max(0, end - start + 1);
      const buf = Buffer.allocUnsafe(len);
      await fh.read(buf, 0, len, start);
      return new Response(buf, {
        status: 206,
        headers: {
          'content-length': String(len),
          'content-range': `bytes ${start}-${end}/${size}`,
        },
      });
    }

    const full = await fs.readFile(filePath);
    return new Response(full, {
      status: 200,
      headers: { 'content-length': String(full.byteLength) },
    });
  };
}

const activeFetch = MODE === 'server' ? createLocalFsFetch(CORPUS_DIR) : globalThis.fetch.bind(globalThis);

// Global service telemetry
const stats = {
  startedAt: new Date().toISOString(),
  totalQueries: 0,
  originBytesRead: 0,
  originRangeReqs: 0,
  cacheHits: 0,
  cacheMisses: 0,
};

// Reader registry keyed by dataset key: "17", "19", "20", "21", "22", "nygc22"
const readerCache = new Map();
const readerPending = new Map();

function datasetFileName(chrKey) {
  if (chrKey === 'nygc22' || chrKey === 'nygc30x') return 'nygc30x_chr22_3202s.vcf.ozl';
  const norm = String(chrKey).replace(/^chr/i, '');
  if (!MOUNTED_CHROMOSOMES.includes(norm)) {
    throw new Error(`Unsupported chromosome '${chrKey}'. Mounted: ${MOUNTED_CHROMOSOMES.join(', ')}`);
  }
  return `1kgp3_chr${norm}.vcf.ozl`;
}

async function getReader(chrKey) {
  const key = chrKey === 'nygc30x' || chrKey === 'nygc22' ? 'nygc22' : String(chrKey).replace(/^chr/i, '');
  if (readerCache.has(key)) return readerCache.get(key);
  if (readerPending.has(key)) return readerPending.get(key);

  const fileName = datasetFileName(key);
  const url = `${ORIGIN_URL}/${fileName}`;
  const p = OzlVcfReader.open(url, {
    fetch: activeFetch,
    cacheMode: 'no-store',
    maxCachedChunks: MAX_CACHED_CHUNKS,
  })
    .then((reader) => {
      readerCache.set(key, reader);
      readerPending.delete(key);
      return reader;
    })
    .catch((err) => {
      readerPending.delete(key);
      throw err;
    });

  readerPending.set(key, p);
  return p;
}

function recordTelemetry(t) {
  stats.totalQueries += 1;
  stats.originBytesRead += t.bytesTransferred || 0;
  stats.originRangeReqs += t.httpRequests || 0;
  if (typeof t.cacheHits === 'number') {
    stats.cacheHits += t.cacheHits;
  } else if ((t.httpRequests || 0) === 0) {
    stats.cacheHits += 1;
  }
  if ((t.httpRequests || 0) > 0) {
    stats.cacheMisses += 1;
  }
}

function buildDensityHistogram(positions, start, end, bins = 64) {
  const counts = new Array(bins).fill(0);
  const span = Math.max(1, end - start + 1);
  for (let i = 0; i < positions.length; i++) {
    const p = positions[i];
    if (p < start || p > end) continue;
    const b = Math.min(bins - 1, Math.floor(((p - start) / span) * bins));
    counts[b] += 1;
  }
  return counts;
}

function extractVariantsFromBatch(batch, { start, end, afBelow, limit = 250, includeInfo = false }) {
  const rows = [];
  const matchedPositions = [];
  let totalMatched = 0;
  const totalScanned = batch.count;

  for (let i = 0; i < batch.count; i++) {
    const pos = batch.pos[i];
    if (start !== undefined && pos < start) continue;
    if (end !== undefined && pos > end) continue;
    const af = batch.af ? batch.af[i] : NaN;
    if (afBelow !== undefined && !(af < afBelow)) continue;

    totalMatched += 1;
    matchedPositions.push(pos);

    if (rows.length < limit) {
      const row = {
        contig: batch.contig,
        pos,
        id: batch.id ? batch.id[i] : '',
        ref: batch.ref ? batch.ref[i] : '',
        alt: batch.alt ? batch.alt[i] : '',
        qual: batch.qual ? batch.qual[i] : NaN,
        filter: batch.filter ? batch.filter[i] : batch.filterPass?.[i] === 1 ? 'PASS' : '.',
        af: Number.isFinite(af) ? Number(af.toFixed(6)) : null,
      };
      if (includeInfo && batch.info) {
        row.info = batch.info[i];
      }
      rows.push(row);
    }
  }

  return { rows, totalMatched, totalScanned, matchedPositions };
}

function setCors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Accept');
  res.setHeader('Access-Control-Expose-Headers', 'Content-Length, X-Ozl-Mode, X-Ozl-Origin-Bytes, X-Ozl-Origin-Reqs');
  res.setHeader('Cache-Control', 'no-store');
}

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  // Stamp accurate clientWireBytes into telemetry if present
  let body = JSON.stringify(payload);
  if (payload && typeof payload === 'object' && payload.telemetry) {
    payload.telemetry.clientWireBytes = Buffer.byteLength(body, 'utf8');
    body = JSON.stringify(payload);
    // Second pass exact length
    payload.telemetry.clientWireBytes = Buffer.byteLength(body, 'utf8');
    body = JSON.stringify(payload);
  }
  const buf = Buffer.from(body, 'utf8');
  setCors(res);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': buf.byteLength,
    'X-Ozl-Mode': MODE,
    ...extraHeaders,
  });
  res.end(buf);
}

async function readJsonBody(req) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  return raw ? JSON.parse(raw) : {};
}

async function handleRegionQuery({ chrKey, start, end, afBelow, includeInfo, limit, bypassCache, gene }) {
  const t0 = performance.now();
  const reader = await getReader(chrKey);
  const streams = includeInfo
    ? ['pos', 'alleles', 'qual', 'af', 'id', 'info']
    : ['pos', 'alleles', 'qual', 'af'];

  const { variants, telemetry } = await reader.queryRegion(start, end, streams, { bypassCache });
  const extracted = extractVariantsFromBatch(variants, {
    start,
    end,
    afBelow,
    limit,
    includeInfo,
  });
  const density = buildDensityHistogram(extracted.matchedPositions, start, end, 64);
  const totalMs = performance.now() - t0;

  recordTelemetry(telemetry);

  return {
    mode: MODE,
    substrate: 'OZLVCF02 direct Range (zero DB/ETL)',
    contig: reader.header.contig,
    numSamples: reader.header.num_samples,
    gene: gene || null,
    region: { start, end },
    afBelow: afBelow ?? null,
    totalScanned: extracted.totalScanned,
    totalMatched: extracted.totalMatched,
    returnedCount: extracted.rows.length,
    density,
    variants: extracted.rows,
    telemetry: {
      originBytes: telemetry.bytesTransferred,
      originReqs: telemetry.httpRequests,
      cacheHits: telemetry.httpRequests === 0 ? 1 : 0,
      fetchMs: Number(telemetry.fetchMs.toFixed(2)),
      decodeMs: Number(telemetry.decodeMs.toFixed(2)),
      totalMs: Number(totalMs.toFixed(2)),
      clientWireBytes: 0,
      queryPlan: {
        mode: MODE,
        streamsFetched: streams,
        bypassCache: Boolean(bypassCache),
        edgeCacheHit: telemetry.httpRequests === 0,
      },
    },
  };
}

const server = http.createServer(async (req, res) => {
  setCors(res);
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  try {
    const urlObj = new URL(req.url || '/', `http://localhost:${PORT}`);
    const pathname = decodeURIComponent(urlObj.pathname);
    const sp = urlObj.searchParams;

    // 1. Health & live metrics
    if (req.method === 'GET' && pathname === '/api/health') {
      const mounted = [];
      for (const c of MOUNTED_CHROMOSOMES) {
        const r = readerCache.get(c);
        mounted.push({
          chr: c,
          file: `1kgp3_chr${c}.vcf.ozl`,
          opened: Boolean(r),
          numSamples: r ? r.header.num_samples : 2504,
          numChunks: r ? r.header.num_chunks : null,
          fileSize: r ? r.fileSize : null,
        });
      }
      sendJson(res, 200, {
        status: 'ok',
        mode: MODE,
        substrate: 'OZLVCF02 direct Range (zero DB/ETL)',
        originUrl: MODE === 'hybrid' ? ORIGIN_URL : `local://${CORPUS_DIR}`,
        maxCachedChunksPerChr: MAX_CACHED_CHUNKS,
        totalCorpusVariants: 8183720,
        nygc30xVariants: 1066557,
        mountedChromosomes: mounted,
        stats,
      });
      return;
    }

    // 2. Genes, Panels & Iconic rsIDs
    if (req.method === 'GET' && pathname === '/api/genes') {
      sendJson(res, 200, {
        chromosomes: MOUNTED_CHROMOSOMES,
        genes: CLINICAL_GENES,
        panels: CLINICAL_PANELS,
        rsids: ICONIC_RSIDS,
      });
      return;
    }

    // 3. Gene lookup
    if (req.method === 'GET' && pathname.startsWith('/api/gene/')) {
      const symbol = pathname.slice('/api/gene/'.length).trim().toUpperCase();
      const gene = GENE_BY_SYMBOL.get(symbol);
      if (!gene) {
        sendJson(res, 404, {
          error: `Unknown gene '${symbol}'. Available: ${CLINICAL_GENES.map((g) => g.symbol).join(', ')}`,
        });
        return;
      }
      const afBelow = sp.has('afBelow') && sp.get('afBelow') !== '' ? parseFloat(sp.get('afBelow')) : undefined;
      const includeInfo = sp.get('includeInfo') === '1' || sp.get('includeInfo') === 'true';
      const limit = Math.min(2000, Math.max(1, parseInt(sp.get('limit') || '250', 10)));
      const bypassCache = sp.get('bypassCache') === '1' || sp.get('bypassCache') === 'true';

      const result = await handleRegionQuery({
        chrKey: gene.chr,
        start: gene.start,
        end: gene.end,
        afBelow,
        includeInfo,
        limit,
        bypassCache,
        gene,
      });
      sendJson(res, 200, result, {
        'X-Ozl-Origin-Bytes': String(result.telemetry.originBytes),
        'X-Ozl-Origin-Reqs': String(result.telemetry.originReqs),
      });
      return;
    }

    // 4. Region lookup
    if (req.method === 'GET' && pathname === '/api/region') {
      const dataset = sp.get('dataset') || '';
      const chr = sp.get('chr') || '17';
      const chrKey = dataset === 'nygc30x' ? 'nygc22' : chr;
      const start = parseInt(sp.get('start') || '0', 10);
      const end = parseInt(sp.get('end') || '0', 10);
      if (!start || !end || end < start) {
        sendJson(res, 400, { error: 'Valid start and end coordinates required' });
        return;
      }
      const afBelow = sp.has('afBelow') && sp.get('afBelow') !== '' ? parseFloat(sp.get('afBelow')) : undefined;
      const includeInfo = sp.get('includeInfo') === '1' || sp.get('includeInfo') === 'true';
      const limit = Math.min(2000, Math.max(1, parseInt(sp.get('limit') || '250', 10)));
      const bypassCache = sp.get('bypassCache') === '1' || sp.get('bypassCache') === 'true';

      const result = await handleRegionQuery({
        chrKey,
        start,
        end,
        afBelow,
        includeInfo,
        limit,
        bypassCache,
      });
      sendJson(res, 200, result, {
        'X-Ozl-Origin-Bytes': String(result.telemetry.originBytes),
        'X-Ozl-Origin-Reqs': String(result.telemetry.originReqs),
      });
      return;
    }

    // 5. Multi-Chromosome / Multi-Region Query Planner
    if (req.method === 'POST' && pathname === '/api/panel') {
      const t0 = performance.now();
      const body = await readJsonBody(req);
      const bypassCache = Boolean(body.bypassCache);
      const afBelow = typeof body.afBelow === 'number' ? body.afBelow : undefined;
      const limitPerRegion = Math.min(500, Math.max(1, Number(body.limitPerRegion) || 60));
      const streams = body.includeInfo ? ['pos', 'alleles', 'qual', 'af', 'info'] : ['pos', 'alleles', 'qual', 'af'];

      const byChr = new Map();
      const addTarget = (chr, start, end, label) => {
        const key = String(chr).replace(/^chr/i, '');
        if (!byChr.has(key)) byChr.set(key, []);
        byChr.get(key).push({ start, end, label });
      };

      if (Array.isArray(body.genes)) {
        for (const sym of body.genes) {
          const g = GENE_BY_SYMBOL.get(String(sym).toUpperCase());
          if (g) addTarget(g.chr, g.start, g.end, g.symbol);
        }
      }
      if (Array.isArray(body.regions)) {
        for (const r of body.regions) {
          addTarget(r.chr || '17', Number(r.start), Number(r.end), r.label || `${r.chr || '17'}:${r.start}-${r.end}`);
        }
      }

      if (byChr.size === 0) {
        sendJson(res, 400, { error: 'Provide genes[] or regions[]' });
        return;
      }

      const perChrPlans = [];
      const mergedVariants = [];
      let totalOriginBytes = 0;
      let totalOriginReqs = 0;
      let totalUniqueChunks = 0;
      let totalCoalescedReqs = 0;
      let totalCacheHits = 0;
      let totalDecodeMs = 0;
      let totalFetchMs = 0;
      let totalMatched = 0;
      let totalScanned = 0;
      let totalRegionsRequested = 0;

      await Promise.all(
        Array.from(byChr.entries()).map(async ([chrKey, targets]) => {
          const reader = await getReader(chrKey);
          const { variants, telemetry } = await reader.queryRegions(
            targets.map((t) => ({ start: t.start, end: t.end })),
            streams,
            { bypassCache }
          );

          recordTelemetry(telemetry);
          totalOriginBytes += telemetry.bytesTransferred;
          totalOriginReqs += telemetry.httpRequests;
          totalUniqueChunks += telemetry.uniqueChunks;
          totalCoalescedReqs += telemetry.coalescedRequests;
          totalCacheHits += telemetry.cacheHits;
          totalDecodeMs += telemetry.decodeMs;
          totalFetchMs += telemetry.fetchMs;
          totalRegionsRequested += targets.length;
          totalScanned += variants.count;

          let chrMatched = 0;
          const chrRows = [];
          const maxChrRows = Math.min(250, limitPerRegion * targets.length);
          for (let i = 0; i < variants.count; i++) {
            const af = variants.af ? variants.af[i] : NaN;
            if (afBelow !== undefined && !(af < afBelow)) continue;
            chrMatched += 1;
            if (chrRows.length < maxChrRows) {
              const pos = variants.pos[i];
              const g = findOverlappingGene(chrKey, pos);
              chrRows.push({
                contig: variants.contig,
                pos,
                gene: g ? g.symbol : null,
                ref: variants.ref ? variants.ref[i] : '',
                alt: variants.alt ? variants.alt[i] : '',
                filter: variants.filter ? variants.filter[i] : 'PASS',
                af: Number.isFinite(af) ? Number(af.toFixed(6)) : null,
              });
            }
          }
          totalMatched += chrMatched;
          mergedVariants.push(...chrRows);

          perChrPlans.push({
            chr: chrKey,
            regions: targets.length,
            labels: targets.map((t) => t.label),
            uniqueChunks: telemetry.uniqueChunks,
            coalescedRequests: telemetry.coalescedRequests,
            cacheHits: telemetry.cacheHits,
            originBytes: telemetry.bytesTransferred,
            originReqs: telemetry.httpRequests,
            matchedVariants: chrMatched,
          });
        })
      );

      perChrPlans.sort((a, b) => Number(a.chr) - Number(b.chr));
      mergedVariants.sort((a, b) => Number(a.contig) - Number(b.contig) || a.pos - b.pos);

      const totalMs = performance.now() - t0;
      sendJson(
        res,
        200,
        {
          mode: MODE,
          substrate: 'OZLVCF02 direct Range (zero DB/ETL)',
          chromosomesTouched: perChrPlans.length,
          regionsRequested: totalRegionsRequested,
          totalScanned,
          totalMatched,
          returnedCount: Math.min(mergedVariants.length, 300),
          variants: mergedVariants.slice(0, 300),
          perChrPlans,
          telemetry: {
            originBytes: totalOriginBytes,
            originReqs: totalOriginReqs,
            uniqueChunks: totalUniqueChunks,
            coalescedRequests: totalCoalescedReqs,
            cacheHits: totalCacheHits,
            fetchMs: Number(totalFetchMs.toFixed(2)),
            decodeMs: Number(totalDecodeMs.toFixed(2)),
            totalMs: Number(totalMs.toFixed(2)),
            clientWireBytes: 0,
          },
        },
        {
          'X-Ozl-Origin-Bytes': String(totalOriginBytes),
          'X-Ozl-Origin-Reqs': String(totalOriginReqs),
        }
      );
      return;
    }

    // 6. Cross-Chromosome Direct rsID Lookup (parallel across all 5 chromosomes)
    if (req.method === 'GET' && pathname.startsWith('/api/rsid/')) {
      const t0 = performance.now();
      const rsid = pathname.slice('/api/rsid/'.length).trim();
      const bypassCache = sp.get('bypassCache') === '1' || sp.get('bypassCache') === 'true';

      let totalOriginBytes = 0;
      let totalOriginReqs = 0;
      let totalFetchMs = 0;
      let totalDecodeMs = 0;
      let foundVariant = null;
      let foundChr = null;

      await Promise.all(
        MOUNTED_CHROMOSOMES.map(async (chr) => {
          const reader = await getReader(chr);
          const resSearch = await reader.searchRsId(rsid, { bypassCache });
          recordTelemetry(resSearch.telemetry);
          totalOriginBytes += resSearch.telemetry.bytesTransferred;
          totalOriginReqs += resSearch.telemetry.httpRequests;
          totalFetchMs += resSearch.telemetry.fetchMs;
          totalDecodeMs += resSearch.telemetry.decodeMs;
          if (resSearch.variant && !foundVariant) {
            foundVariant = resSearch.variant;
            foundChr = chr;
          }
        })
      );

      let gene = null;
      let info = null;
      if (foundVariant && foundChr) {
        gene = findOverlappingGene(foundChr, foundVariant.pos);
        // Fetch verbatim INFO for this exact variant if available
        const reader = await getReader(foundChr);
        if (reader.header.has_info) {
          const infoRes = await reader.queryRegion(foundVariant.pos, foundVariant.pos, ['pos', 'info'], {
            bypassCache,
          });
          totalOriginBytes += infoRes.telemetry.bytesTransferred;
          totalOriginReqs += infoRes.telemetry.httpRequests;
          if (infoRes.variants.info && infoRes.variants.info.length > 0) {
            info = infoRes.variants.info[0];
          }
        }
      }

      const totalMs = performance.now() - t0;
      sendJson(
        res,
        200,
        {
          mode: MODE,
          substrate: 'OZLVCF02 direct Range (16-shard Bloom across 5 chrs)',
          rsid,
          found: foundVariant !== null,
          chromosomesSearched: MOUNTED_CHROMOSOMES.length,
          gene,
          variant: foundVariant ? { ...foundVariant, info } : null,
          telemetry: {
            originBytes: totalOriginBytes,
            originReqs: totalOriginReqs,
            cacheHits: totalOriginReqs === 0 ? MOUNTED_CHROMOSOMES.length : 0,
            fetchMs: Number(totalFetchMs.toFixed(2)),
            decodeMs: Number(totalDecodeMs.toFixed(2)),
            totalMs: Number(totalMs.toFixed(2)),
            clientWireBytes: 0,
          },
        },
        {
          'X-Ozl-Origin-Bytes': String(totalOriginBytes),
          'X-Ozl-Origin-Reqs': String(totalOriginReqs),
        }
      );
      return;
    }

    // 7. Exact 2,504 / 3,202-Sample Genotype Inspection (Stream 5 + Stream 7 + Stream 6 INFO)
    if (req.method === 'GET' && pathname === '/api/genotypes') {
      const t0 = performance.now();
      const dataset = sp.get('dataset') || '';
      const chr = sp.get('chr') || '17';
      const chrKey = dataset === 'nygc30x' ? 'nygc22' : chr;
      const pos = parseInt(sp.get('pos') || '0', 10);
      const sampleLimit = Math.min(256, Math.max(0, parseInt(sp.get('sampleLimit') || '48', 10)));
      const bypassCache = sp.get('bypassCache') === '1' || sp.get('bypassCache') === 'true';

      if (!pos) {
        sendJson(res, 400, { error: 'pos query parameter required' });
        return;
      }

      const reader = await getReader(chrKey);
      const gtRes = await reader.getGenotypes(pos, { bypassCache });
      recordTelemetry(gtRes.telemetry);

      let originBytes = gtRes.telemetry.bytesTransferred;
      let originReqs = gtRes.telemetry.httpRequests;
      let fetchMs = gtRes.telemetry.fetchMs;
      let decodeMs = gtRes.telemetry.decodeMs;

      // Also fetch verbatim INFO for this exact position
      let info = null;
      if (reader.header.has_info) {
        const infoRes = await reader.queryRegion(pos, pos, ['pos', 'info'], { bypassCache });
        originBytes += infoRes.telemetry.bytesTransferred;
        originReqs += infoRes.telemetry.httpRequests;
        fetchMs += infoRes.telemetry.fetchMs;
        decodeMs += infoRes.telemetry.decodeMs;
        if (infoRes.variants.info && infoRes.variants.info.length > 0) {
          info = infoRes.variants.info[0];
        }
      }

      const numSamples = reader.header.num_samples;
      const sampleNames = reader.header.sample_names;
      const gtStrings = gtRes.gtStrings;

      let homRef = 0;
      let het = 0;
      let homAlt = 0;
      let missing = 0;
      let multiallelic = 0;
      let unphased = 0;
      let altAlleles = 0;
      let calledAlleles = 0;
      const carriers = [];
      const samplePreview = [];

      for (let s = 0; s < numSamples; s++) {
        const gStr = gtStrings ? gtStrings[s] : ['0|0', '0|1', '1|0', '1|1'][gtRes.gt[s]] || '0|0';
        if (s < sampleLimit) {
          samplePreview.push({ sample: sampleNames[s] || `S${s}`, gt: gStr });
        }
        if (gStr.includes('/')) unphased += 1;
        if (gStr.includes('.')) {
          missing += 1;
          continue;
        }
        const parts = gStr.split(/[|/]/);
        let aCount = 0;
        let hasMulti = false;
        for (const p of parts) {
          const val = parseInt(p, 10);
          if (!Number.isNaN(val)) {
            calledAlleles += 1;
            if (val > 0) {
              altAlleles += 1;
              aCount += 1;
            }
            if (val > 1) hasMulti = true;
          }
        }
        if (hasMulti) multiallelic += 1;
        if (aCount === 0) {
          homRef += 1;
        } else if (aCount === parts.length) {
          homAlt += 1;
          if (carriers.length < 24) carriers.push({ sample: sampleNames[s], gt: gStr });
        } else {
          het += 1;
          if (carriers.length < 24) carriers.push({ sample: sampleNames[s], gt: gStr });
        }
      }

      const gtAf = calledAlleles > 0 ? Number((altAlleles / calledAlleles).toFixed(6)) : 0;
      const totalMs = performance.now() - t0;

      sendJson(
        res,
        200,
        {
          mode: MODE,
          contig: reader.header.contig,
          pos,
          numSamples,
          format: gtRes.format || 'GT',
          info,
          summary: {
            homRef,
            het,
            homAlt,
            missing,
            multiallelic,
            unphased,
            gtAf,
          },
          carriers,
          samplePreview,
          telemetry: {
            originBytes,
            originReqs,
            cacheHits: originReqs === 0 ? 1 : 0,
            fetchMs: Number(fetchMs.toFixed(2)),
            decodeMs: Number(decodeMs.toFixed(2)),
            totalMs: Number(totalMs.toFixed(2)),
            clientWireBytes: 0,
          },
        },
        {
          'X-Ozl-Origin-Bytes': String(originBytes),
          'X-Ozl-Origin-Reqs': String(originReqs),
        }
      );
      return;
    }

    // 8. Flush Edge Cache (so UI can toggle Cold Hybrid vs Warm Hybrid cleanly)
    if (req.method === 'POST' && pathname === '/api/cache/clear') {
      const cleared = readerCache.size;
      for (const r of readerCache.values()) {
        r.clearCache();
      }
      // Drop open readers too so bloom shards start cold on next rsID lookup
      readerCache.clear();
      sendJson(res, 200, {
        status: 'cleared',
        readersReset: cleared,
        mode: MODE,
      });
      return;
    }

    sendJson(res, 404, { error: `Unknown endpoint: ${req.method} ${pathname}` });
  } catch (err) {
    console.error('[hybrid-service] error:', err);
    sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`ozl-vcf ${MODE.toUpperCase()} query service listening on http://localhost:${PORT}`);
  console.log(`  Substrate: OZLVCF02 direct Range (zero DB / zero ETL)`);
  console.log(`  Origin:    ${MODE === 'hybrid' ? ORIGIN_URL : `local://${CORPUS_DIR}`}`);
  console.log(`  LRU Cache: ${MAX_CACHED_CHUNKS} chunks/chromosome`);
});
