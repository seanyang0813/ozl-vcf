/**
 * Cloudflare Worker — ozl-vcf Hybrid Query Service Reference Adapter
 *
 * Mounts directly on a Cloudflare R2 bucket holding static `.vcf.ozl` (OZLVCF02) files.
 * Keeps `.vcf.ozl` as the sole primary storage and query substrate:
 *   - ZERO relational database (no Postgres, ClickHouse, Hail, or Elasticsearch)
 *   - ZERO ETL or VCF decompression pipeline
 *   - Reads only the exact Section A / B / C / D byte ranges via R2 Range Get
 *   - Caches hot decoded chunks in isolate memory across requests
 *
 * Deploy:
 *   wrangler deploy deploy/hybrid-worker.ts
 */
import { OzlVcfReader } from '@ozl/vcf';
import { CLINICAL_GENES, GENE_BY_SYMBOL, MOUNTED_CHROMOSOMES } from '../server/genes.mjs';

export interface Env {
  VCF_BUCKET: R2Bucket;
  WASM_URL?: string;
}

const readers = new Map<string, OzlVcfReader>();

/** Adapts R2Bucket.get(key, { range }) to standard Fetch API for OzlVcfReader */
function createR2Fetch(bucket: R2Bucket): typeof fetch {
  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input.toString();
    const key = new URL(url, 'https://r2.internal').pathname.replace(/^\/+/, '');
    const method = (init?.method || 'GET').toUpperCase();

    if (method === 'HEAD') {
      const head = await bucket.head(key);
      if (!head) return new Response('Not found', { status: 404 });
      return new Response(null, {
        status: 200,
        headers: { 'content-length': String(head.size), 'accept-ranges': 'bytes' },
      });
    }

    const rangeHeader = new Headers(init?.headers).get('range');
    if (rangeHeader?.startsWith('bytes=')) {
      const [sStr, eStr] = rangeHeader.slice(6).split('-');
      const offset = parseInt(sStr, 10);
      const end = parseInt(eStr, 10);
      const length = end - offset + 1;
      const obj = await bucket.get(key, { range: { offset, length } });
      if (!obj) return new Response('Not found', { status: 404 });
      return new Response(obj.body, {
        status: 206,
        headers: {
          'content-length': String(length),
          'content-range': `bytes ${offset}-${end}/${obj.size}`,
        },
      });
    }

    const obj = await bucket.get(key);
    if (!obj) return new Response('Not found', { status: 404 });
    return new Response(obj.body, { status: 200, headers: { 'content-length': String(obj.size) } });
  };
}

async function getReader(env: Env, chr: string): Promise<OzlVcfReader> {
  const norm = chr.replace(/^chr/i, '');
  let reader = readers.get(norm);
  if (!reader) {
    reader = await OzlVcfReader.open(`https://r2.internal/1kgp3_chr${norm}.vcf.ozl`, {
      fetch: createR2Fetch(env.VCF_BUCKET),
      wasmUrl: env.WASM_URL,
      maxCachedChunks: 64,
    });
    readers.set(norm, reader);
  }
  return reader;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const cors = {
      'Access-Control-Allow-Origin': '*',
      'Content-Type': 'application/json; charset=utf-8',
    };

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: cors });
    }

    if (url.pathname.startsWith('/api/gene/')) {
      const sym = url.pathname.slice('/api/gene/'.length).toUpperCase();
      const gene = GENE_BY_SYMBOL.get(sym);
      if (!gene) {
        return new Response(JSON.stringify({ error: `Unknown gene ${sym}` }), { status: 404, headers: cors });
      }
      const reader = await getReader(env, gene.chr);
      const { variants, telemetry } = await reader.queryRegion(gene.start, gene.end, [
        'pos', 'alleles', 'qual', 'af',
      ]);
      return new Response(JSON.stringify({ gene, count: variants.count, telemetry }), { headers: cors });
    }

    if (url.pathname.startsWith('/api/rsid/')) {
      const rsid = url.pathname.slice('/api/rsid/'.length);
      const hits = await Promise.all(
        MOUNTED_CHROMOSOMES.map(async (chr) => (await getReader(env, chr)).searchRsId(rsid))
      );
      const match = hits.find((h) => h.variant !== null) ?? null;
      return new Response(JSON.stringify({ rsid, found: match !== null, variant: match?.variant ?? null }), {
        headers: cors,
      });
    }

    return new Response(
      JSON.stringify({ service: 'ozl-vcf-hybrid-worker', genes: CLINICAL_GENES.length, chromosomes: MOUNTED_CHROMOSOMES }),
      { headers: cors }
    );
  },
};
