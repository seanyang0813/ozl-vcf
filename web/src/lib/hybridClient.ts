export interface ClinicalGene {
  symbol: string;
  chr: string;
  start: number;
  end: number;
  category: string;
  description: string;
}

export interface ClinicalPanel {
  id: string;
  name: string;
  description: string;
  genes: string[];
}

export interface IconicRsId {
  rsid: string;
  chr: string;
  pos: number;
  gene: string;
  label: string;
}

export interface HybridTelemetry {
  originBytes: number;
  originReqs: number;
  cacheHits?: number;
  uniqueChunks?: number;
  coalescedRequests?: number;
  fetchMs: number;
  decodeMs: number;
  totalMs: number;
  clientWireBytes: number;
}

export interface HybridVariantRow {
  contig: string;
  pos: number;
  id?: string;
  gene?: string | null;
  ref: string;
  alt: string;
  qual?: number;
  filter: string;
  af: number | null;
  info?: string;
}

export interface HybridRegionResponse {
  mode: string;
  substrate: string;
  contig: string;
  numSamples: number;
  gene: ClinicalGene | null;
  region: { start: number; end: number };
  afBelow: number | null;
  totalScanned: number;
  totalMatched: number;
  returnedCount: number;
  density: number[];
  variants: HybridVariantRow[];
  telemetry: HybridTelemetry & {
    queryPlan?: {
      mode: string;
      streamsFetched: string[];
      bypassCache: boolean;
      edgeCacheHit: boolean;
    };
  };
}

export interface HybridPanelResponse {
  mode: string;
  substrate: string;
  chromosomesTouched: number;
  regionsRequested: number;
  totalScanned: number;
  totalMatched: number;
  returnedCount: number;
  variants: HybridVariantRow[];
  perChrPlans: Array<{
    chr: string;
    regions: number;
    labels: string[];
    uniqueChunks: number;
    coalescedRequests: number;
    cacheHits: number;
    originBytes: number;
    originReqs: number;
    matchedVariants: number;
  }>;
  telemetry: HybridTelemetry;
}

export interface HybridRsIdResponse {
  mode: string;
  substrate: string;
  rsid: string;
  found: boolean;
  chromosomesSearched: number;
  gene: ClinicalGene | null;
  variant: (HybridVariantRow & { id: string; alleleCount?: number }) | null;
  telemetry: HybridTelemetry;
}

export interface HybridGenotypeResponse {
  mode: string;
  contig: string;
  pos: number;
  numSamples: number;
  format: string;
  info: string | null;
  summary: {
    homRef: number;
    het: number;
    homAlt: number;
    missing: number;
    multiallelic: number;
    unphased: number;
    gtAf: number;
  };
  carriers: Array<{ sample: string; gt: string }>;
  samplePreview: Array<{ sample: string; gt: string }>;
  telemetry: HybridTelemetry;
}

export function getHybridBaseUrl(): string {
  const params = new URLSearchParams(window.location.search);
  const override = params.get('hybridUrl');
  if (override) return override.replace(/\/$/, '');
  const envUrl = import.meta.env.VITE_HYBRID_URL as string | undefined;
  if (envUrl === 'same-origin') return '';
  if (envUrl) return envUrl.replace(/\/$/, '');
  const host = window.location.hostname;
  if (host !== 'localhost' && host !== '127.0.0.1') {
    return '';
  }
  return `${window.location.protocol}//${host}:8788`;
}

export function getCorpusBaseUrl(): string {
  const params = new URLSearchParams(window.location.search);
  const override = params.get('dataUrl');
  if (override) return `${override.replace(/\/$/, '')}/corpus`;
  return `${window.location.origin}/data/corpus`;
}

async function timedJson<T>(url: string, init?: RequestInit): Promise<{ data: T; wallMs: number; clientBytes: number }> {
  const t0 = performance.now();
  const res = await fetch(url, { cache: 'no-store', ...init });
  const text = await res.text();
  const wallMs = performance.now() - t0;
  if (!res.ok) {
    throw new Error(`Hybrid API HTTP ${res.status}: ${text}`);
  }
  const data = JSON.parse(text) as T;
  return { data, wallMs, clientBytes: new TextEncoder().encode(text).byteLength };
}

export class HybridApiClient {
  constructor(public readonly baseUrl = getHybridBaseUrl()) {}

  async getHealth() {
    return timedJson<Record<string, unknown>>(`${this.baseUrl}/api/health`);
  }

  async getGenes() {
    return timedJson<{
      chromosomes: string[];
      genes: ClinicalGene[];
      panels: ClinicalPanel[];
      rsids: IconicRsId[];
    }>(`${this.baseUrl}/api/genes`);
  }

  async queryGene(
    symbol: string,
    opts?: { afBelow?: number; includeInfo?: boolean; limit?: number; bypassCache?: boolean }
  ) {
    const q = new URLSearchParams();
    if (opts?.afBelow !== undefined) q.set('afBelow', String(opts.afBelow));
    if (opts?.includeInfo) q.set('includeInfo', '1');
    if (opts?.limit) q.set('limit', String(opts.limit));
    if (opts?.bypassCache) q.set('bypassCache', '1');
    return timedJson<HybridRegionResponse>(`${this.baseUrl}/api/gene/${encodeURIComponent(symbol)}?${q.toString()}`);
  }

  async queryRegion(
    chr: string,
    start: number,
    end: number,
    opts?: { afBelow?: number; includeInfo?: boolean; limit?: number; bypassCache?: boolean }
  ) {
    const q = new URLSearchParams({ chr, start: String(start), end: String(end) });
    if (opts?.afBelow !== undefined) q.set('afBelow', String(opts.afBelow));
    if (opts?.includeInfo) q.set('includeInfo', '1');
    if (opts?.limit) q.set('limit', String(opts.limit));
    if (opts?.bypassCache) q.set('bypassCache', '1');
    return timedJson<HybridRegionResponse>(`${this.baseUrl}/api/region?${q.toString()}`);
  }

  async queryPanel(body: {
    genes?: string[];
    regions?: Array<{ chr: string; start: number; end: number; label?: string }>;
    afBelow?: number;
    limitPerRegion?: number;
    bypassCache?: boolean;
  }) {
    return timedJson<HybridPanelResponse>(`${this.baseUrl}/api/panel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  async searchRsId(rsid: string, bypassCache = false) {
    const q = bypassCache ? '?bypassCache=1' : '';
    return timedJson<HybridRsIdResponse>(`${this.baseUrl}/api/rsid/${encodeURIComponent(rsid)}${q}`);
  }

  async getGenotypes(chr: string, pos: number, sampleLimit = 36, bypassCache = false) {
    const q = new URLSearchParams({ chr, pos: String(pos), sampleLimit: String(sampleLimit) });
    if (bypassCache) q.set('bypassCache', '1');
    return timedJson<HybridGenotypeResponse>(`${this.baseUrl}/api/genotypes?${q.toString()}`);
  }

  async clearCache() {
    return timedJson<{ status: string; readersReset: number }>(`${this.baseUrl}/api/cache/clear`, {
      method: 'POST',
    });
  }
}

export function estimateS3CostPer1k(bytes: number, reqs: number): number {
  const gbPer1k = (bytes * 1000) / (1024 * 1024 * 1024);
  return ((reqs * 1000) / 1_000_000) * 0.4 + gbPer1k * 0.085;
}

export function formatUsd(usd: number): string {
  if (usd < 0.0001) return `$${usd.toFixed(6)}`;
  if (usd < 0.01) return `$${usd.toFixed(5)}`;
  return `$${usd.toFixed(4)}`;
}
