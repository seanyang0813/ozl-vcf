import { OzlVcfReader, type GenomicRegion, type StreamName } from '@ozl/vcf';
import { TabixVcfClient } from './lib/tabixClient';

interface SidecarMeta {
  contig: string;
  num_shards: number;
  offsets: number[];
  lengths: number[];
}

function fnv1a32(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
}

async function gunzipBytes(comp: Uint8Array): Promise<string> {
  const ds = new DecompressionStream('gzip');
  const writer = ds.writable.getWriter();
  const ab = new ArrayBuffer(comp.byteLength);
  new Uint8Array(ab).set(comp);
  void writer.write(ab);
  void writer.close();
  const out = await new Response(ds.readable).arrayBuffer();
  return new TextDecoder('utf-8').decode(out);
}

export function installBenchBridge(): void {
  let ozlReader: OzlVcfReader | null = null;
  let tabixClient: TabixVcfClient | null = null;
  let sidecarMeta: SidecarMeta | null = null;
  let sidecarBinUrl = '';
  const sidecarShardCache = new Map<number, Record<string, number>>();

  const api = {
    async openOzl(url: string) {
      const wasmUrl = `${import.meta.env.BASE_URL}ozl_dec.wasm`;
      let openBytes = 0;
      let openReqs = 0;
      const origFetch = window.fetch.bind(window);
      const meteredFetch: typeof fetch = async (input, init) => {
        const res = await origFetch(input, init);
        const cl = parseInt(res.headers.get('content-length') || '0', 10);
        openBytes += cl;
        openReqs += 1;
        return res;
      };
      const t0 = performance.now();
      ozlReader = await OzlVcfReader.open(url, {
        wasmUrl,
        cacheMode: 'no-store',
        fetch: meteredFetch,
      });
      const openMs = performance.now() - t0;
      // Switch reader to normal fetch after open by reopening? No, meteredFetch only increments local vars!
      return {
        openMs,
        openBytes,
        openReqs,
        fileSize: ozlReader.fileSize,
        numChunks: ozlReader.header.num_chunks,
        numSamples: ozlReader.header.num_samples,
        contig: ozlReader.header.contig,
        version: ozlReader.version,
      };
    },

    clearOzlCache() {
      ozlReader?.clearCache();
    },

    async runOzlRegion(
      start: number,
      end: number,
      streams: StreamName[],
      afBelow?: number,
      bypassCache = true
    ) {
      if (!ozlReader) throw new Error('OzlVcfReader not opened');
      const t0 = performance.now();
      const { variants, telemetry } = await ozlReader.queryRegion(start, end, streams, {
        bypassCache,
      });
      let matchCount = variants.count;
      if (afBelow !== undefined && variants.af) {
        let c = 0;
        for (let i = 0; i < variants.count; i++) {
          if (variants.af[i] < afBelow) c++;
        }
        matchCount = c;
      }
      const wallMs = performance.now() - t0;
      return {
        count: matchCount,
        scanned: variants.count,
        ...telemetry,
        wallMs,
      };
    },

    async runOzlMultiRegion(
      regions: GenomicRegion[],
      streams: StreamName[],
      bypassCache = true
    ) {
      if (!ozlReader) throw new Error('OzlVcfReader not opened');
      const t0 = performance.now();
      const { variants, telemetry } = await ozlReader.queryRegions(regions, streams, {
        bypassCache,
      });
      const wallMs = performance.now() - t0;
      return {
        count: variants.count,
        ...telemetry,
        wallMs,
      };
    },

    async runOzlRsId(rsid: string, bypassCache = true) {
      if (!ozlReader) throw new Error('OzlVcfReader not opened');
      const t0 = performance.now();
      const { variant, telemetry } = await ozlReader.searchRsId(rsid, { bypassCache });
      const wallMs = performance.now() - t0;
      return {
        found: variant !== null,
        pos: variant?.pos ?? null,
        ...telemetry,
        wallMs,
      };
    },

    async openTabix(vcfUrl: string, tbiUrl: string, rsidPrefix?: string) {
      const t0 = performance.now();
      tabixClient = new TabixVcfClient(vcfUrl, tbiUrl);
      const fileSize = await tabixClient.init();
      const openMs = performance.now() - t0;
      sidecarMeta = null;
      sidecarShardCache.clear();
      if (rsidPrefix) {
        const res = await fetch(`${rsidPrefix}.rsid.idx.json`, { cache: 'no-store' });
        if (res.ok) {
          sidecarMeta = (await res.json()) as SidecarMeta;
          sidecarBinUrl = `${rsidPrefix}.rsid.bin`;
        }
      }
      return { openMs, fileSize, hasSidecar: sidecarMeta !== null };
    },

    async runTabixRegion(contig: string, start: number, end: number, afBelow?: number) {
      if (!tabixClient) throw new Error('TabixVcfClient not opened');
      const t0 = performance.now();
      const res = await tabixClient.queryRegion(contig, start, end, { afBelow });
      const wallMs = performance.now() - t0;
      return {
        count: res.variants.length,
        scanned: res.totalScanned,
        ...res.telemetry,
        wallMs,
      };
    },

    async runTabixMultiRegion(contig: string, regions: GenomicRegion[]) {
      if (!tabixClient) throw new Error('TabixVcfClient not opened');
      const t0 = performance.now();
      let count = 0;
      let bytesTransferred = 0;
      let httpRequests = 0;
      let fetchMs = 0;
      let decodeMs = 0;
      // Execute with concurrency 6 (same browser connection budget as @ozl/vcf)
      let idx = 0;
      await Promise.all(
        Array.from({ length: Math.min(6, regions.length) }, async () => {
          while (true) {
            const i = idx++;
            if (i >= regions.length) break;
            const r = regions[i];
            const res = await tabixClient!.queryRegion(contig, r.start, r.end);
            count += res.variants.length;
            bytesTransferred += res.telemetry.bytesTransferred;
            httpRequests += res.telemetry.httpRequests;
            fetchMs += res.telemetry.fetchMs;
            decodeMs += res.telemetry.decodeMs;
          }
        })
      );
      const wallMs = performance.now() - t0;
      return { count, bytesTransferred, httpRequests, fetchMs, decodeMs, wallMs };
    },

    async runTabixRsIdSidecar(rsid: string, bypassShardCache = false) {
      if (!tabixClient || !sidecarMeta) {
        throw new Error('Tabix or rsID sidecar not initialized');
      }
      const t0 = performance.now();
      let bytesTransferred = 0;
      let httpRequests = 0;
      let fetchMs = 0;
      let decodeMs = 0;

      const shardIdx = fnv1a32(rsid) % sidecarMeta.num_shards;
      let bucket = bypassShardCache ? undefined : sidecarShardCache.get(shardIdx);
      if (!bucket) {
        const off = sidecarMeta.offsets[shardIdx];
        const len = sidecarMeta.lengths[shardIdx];
        const tf0 = performance.now();
        const res = await fetch(sidecarBinUrl, {
          headers: { Range: `bytes=${off}-${off + len - 1}` },
          cache: 'no-store',
        });
        const comp = new Uint8Array(await res.arrayBuffer());
        fetchMs += performance.now() - tf0;
        httpRequests += 1;
        bytesTransferred += comp.byteLength;

        const td0 = performance.now();
        const jsonStr = await gunzipBytes(comp);
        bucket = JSON.parse(jsonStr) as Record<string, number>;
        decodeMs += performance.now() - td0;
        sidecarShardCache.set(shardIdx, bucket);
      }

      const pos = bucket[rsid];
      if (pos === undefined) {
        return {
          found: false,
          pos: null,
          bytesTransferred,
          httpRequests,
          fetchMs,
          decodeMs,
          wallMs: performance.now() - t0,
        };
      }

      const tabRes = await tabixClient.queryRegion(sidecarMeta.contig, pos, pos);
      bytesTransferred += tabRes.telemetry.bytesTransferred;
      httpRequests += tabRes.telemetry.httpRequests;
      fetchMs += tabRes.telemetry.fetchMs;
      decodeMs += tabRes.telemetry.decodeMs;

      return {
        found: tabRes.variants.length > 0,
        pos,
        bytesTransferred,
        httpRequests,
        fetchMs,
        decodeMs,
        wallMs: performance.now() - t0,
      };
    },
  };

  (window as unknown as Record<string, unknown>).__vcfBench = api;
}
