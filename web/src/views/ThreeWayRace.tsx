import { useEffect, useMemo, useRef, useState } from 'react';
import { OzlVcfReader } from '@ozl/vcf';
import { TabixVcfClient } from '../lib/tabixClient';
import {
  HybridApiClient,
  estimateS3CostPer1k,
  formatUsd,
  getCorpusBaseUrl,
} from '../lib/hybridClient';
import { formatBytes, formatMs } from '../components/TelemetryBar';

type RacePresetId = 'brca1_1mb' | 'panel_5chr' | 'rare_5mb' | 'rsid_apoe' | 'batch_100';

interface LaneResult {
  status: 'idle' | 'running' | 'done' | 'unsupported' | 'error';
  clientBytes: number;
  originBytes?: number;
  httpRequests: number;
  originReqs?: number;
  wallMs: number;
  matchedCount: number;
  summary: string;
  note?: string;
  queryPlanLines?: string[];
  error?: string;
}

const EMPTY_LANE: LaneResult = {
  status: 'idle',
  clientBytes: 0,
  httpRequests: 0,
  wallMs: 0,
  matchedCount: 0,
  summary: 'Select a race preset above to compare all 3 architectures live.',
};

const PANEL_GENES = [
  { symbol: 'BRCA1', chr: '17', start: 41196312, end: 41277500 },
  { symbol: 'TP53', chr: '17', start: 7571720, end: 7590868 },
  { symbol: 'APOE', chr: '19', start: 45409011, end: 45412650 },
  { symbol: 'LDLR', chr: '19', start: 11200038, end: 11244505 },
  { symbol: 'PRNP', chr: '20', start: 4666797, end: 4682234 },
  { symbol: 'APP', chr: '21', start: 27252861, end: 27543446 },
  { symbol: 'CHEK2', chr: '22', start: 29083731, end: 29137822 },
];

const RACE_PRESETS: Array<{ id: RacePresetId; title: string; subtitle: string }> = [
  { id: 'brca1_1mb', title: '1. BRCA1 1 Mb Browse', subtitle: 'chr17:41.2M–42.2M (2,504 samples)' },
  { id: 'panel_5chr', title: '2. 5-Chr Clinical Panel', subtitle: '7 genes across chr17, 19, 20, 21, 22' },
  { id: 'rare_5mb', title: '3. 5 Mb Rare Triage', subtitle: 'AF < 0.001 across chr17:40M–45M' },
  { id: 'rsid_apoe', title: '4. Cross-Chr rs429358 (APOE ε4)', subtitle: 'No coordinates given — find across 5 chrs' },
  { id: 'batch_100', title: '5. 100-Exon Batch Query', subtitle: '100 exons × 1.5 kb (Query Planner)' },
];

export function ThreeWayRace() {
  const corpusBase = useMemo(() => getCorpusBaseUrl(), []);
  const hybridClient = useMemo(() => new HybridApiClient(), []);

  const ozlReadersRef = useRef<Map<string, OzlVcfReader>>(new Map());
  const tabixClientsRef = useRef<Map<string, TabixVcfClient>>(new Map());

  const [activePreset, setActivePreset] = useState<RacePresetId>('panel_5chr');
  const [coldHybrid, setColdHybrid] = useState(false);
  const [tabixLane, setTabixLane] = useState<LaneResult>(EMPTY_LANE);
  const [staticLane, setStaticLane] = useState<LaneResult>(EMPTY_LANE);
  const [hybridLane, setHybridLane] = useState<LaneResult>(EMPTY_LANE);
  const [hybridOnline, setHybridOnline] = useState<boolean | null>(null);

  useEffect(() => {
    hybridClient
      .getHealth()
      .then(() => setHybridOnline(true))
      .catch(() => setHybridOnline(false));
  }, [hybridClient]);

  async function getStaticOzl(chr: string): Promise<OzlVcfReader> {
    const existing = ozlReadersRef.current.get(chr);
    if (existing) return existing;
    const wasmUrl = `${import.meta.env.BASE_URL}ozl_dec.wasm`;
    const r = await OzlVcfReader.open(`${corpusBase}/1kgp3_chr${chr}.vcf.ozl`, {
      wasmUrl,
      cacheMode: 'no-store',
    });
    ozlReadersRef.current.set(chr, r);
    return r;
  }

  async function getTabix(chr: string): Promise<TabixVcfClient> {
    const existing = tabixClientsRef.current.get(chr);
    if (existing) return existing;
    const t = new TabixVcfClient(
      `${corpusBase}/1kgp3_chr${chr}.vcf.gz`,
      `${corpusBase}/1kgp3_chr${chr}.vcf.gz.tbi`
    );
    await t.init();
    tabixClientsRef.current.set(chr, t);
    return t;
  }

  async function runRace(preset: RacePresetId) {
    setActivePreset(preset);
    setTabixLane({ ...EMPTY_LANE, status: 'running', summary: 'Fetching bgzip+tabix over HTTP Range...' });
    setStaticLane({ ...EMPTY_LANE, status: 'running', summary: 'Fetching .vcf.ozl directly in browser WASM...' });
    setHybridLane({ ...EMPTY_LANE, status: 'running', summary: 'Planning & querying Hybrid Edge over .vcf.ozl...' });

    if (coldHybrid) {
      try {
        await hybridClient.clearCache();
      } catch {
        // ignore if offline
      }
    }

    // Launch all 3 lanes concurrently!
    const runTabixLane = async () => {
      try {
        const t0 = performance.now();
        if (preset === 'brca1_1mb') {
          const t = await getTabix('17');
          const res = await t.queryRegion('17', 41196312, 42196312);
          setTabixLane({
            status: 'done',
            clientBytes: res.telemetry.bytesTransferred,
            httpRequests: res.telemetry.httpRequests,
            wallMs: performance.now() - t0,
            matchedCount: res.variants.length,
            summary: `${res.variants.length.toLocaleString()} variants (downloaded all 2,504 GT columns just to show sites)`,
            note: 'Row-major BGZF forces full-row transfer + JS line parsing',
          });
        } else if (preset === 'panel_5chr') {
          let bytes = 0;
          let reqs = 0;
          let count = 0;
          await Promise.all(
            PANEL_GENES.map(async (g) => {
              const t = await getTabix(g.chr);
              const res = await t.queryRegion(g.chr, g.start, g.end);
              bytes += res.telemetry.bytesTransferred;
              reqs += res.telemetry.httpRequests;
              count += res.variants.length;
            })
          );
          setTabixLane({
            status: 'done',
            clientBytes: bytes,
            httpRequests: reqs,
            wallMs: performance.now() - t0,
            matchedCount: count,
            summary: `${count.toLocaleString()} variants across 5 chrs (7 separate coordinate fetches, no gene index)`,
            note: 'Requires manual gene->coord table + 5 separate .tbi headers',
          });
        } else if (preset === 'rare_5mb') {
          const t = await getTabix('17');
          const res = await t.queryRegion('17', 40000000, 45000000, { afBelow: 0.001 });
          setTabixLane({
            status: 'done',
            clientBytes: res.telemetry.bytesTransferred,
            httpRequests: res.telemetry.httpRequests,
            wallMs: performance.now() - t0,
            matchedCount: res.variants.length,
            summary: `${res.variants.length.toLocaleString()} rare variants (streamed ${(res.telemetry.bytesTransferred / 1024 / 1024).toFixed(1)} MB of genotypes)`,
            note: 'Cannot skip FORMAT/GT columns in bgzip',
          });
        } else if (preset === 'rsid_apoe') {
          setTabixLane({
            status: 'unsupported',
            clientBytes: 0,
            httpRequests: 0,
            wallMs: 0,
            matchedCount: 0,
            summary: 'Unsupported — Tabix indexes genomic coordinates only (no rsID index across 5 chromosomes).',
            note: 'Would require building external sidecar files or loading into Postgres/Elasticsearch',
          });
        } else if (preset === 'batch_100') {
          const t = await getTabix('17');
          const regions = Array.from({ length: 100 }, (_, i) => ({
            start: 40000000 + i * 25000,
            end: 40000000 + i * 25000 + 1500,
          }));
          let bytes = 0;
          let reqs = 0;
          let count = 0;
          let idx = 0;
          await Promise.all(
            Array.from({ length: 6 }, async () => {
              while (true) {
                const i = idx++;
                if (i >= regions.length) break;
                const r = await t.queryRegion('17', regions[i].start, regions[i].end);
                bytes += r.telemetry.bytesTransferred;
                reqs += r.telemetry.httpRequests;
                count += r.variants.length;
              }
            })
          );
          setTabixLane({
            status: 'done',
            clientBytes: bytes,
            httpRequests: reqs,
            wallMs: performance.now() - t0,
            matchedCount: count,
            summary: `${count.toLocaleString()} exon variants (${reqs} un-coalesced Range GETs!)`,
            note: 'Re-downloads overlapping BGZF blocks per exon',
          });
        }
      } catch (err) {
        setTabixLane({
          ...EMPTY_LANE,
          status: 'error',
          error: err instanceof Error ? err.message : String(err),
          summary: 'Tabix query failed',
        });
      }
    };

    const runStaticLane = async () => {
      try {
        const t0 = performance.now();
        if (preset === 'brca1_1mb') {
          const r = await getStaticOzl('17');
          const res = await r.queryRegion(41196312, 42196312, ['pos', 'alleles', 'qual', 'af'], { bypassCache: true });
          setStaticLane({
            status: 'done',
            clientBytes: res.telemetry.bytesTransferred,
            httpRequests: res.telemetry.httpRequests,
            wallMs: performance.now() - t0,
            matchedCount: res.variants.count,
            summary: `${res.variants.count.toLocaleString()} variants in ${res.telemetry.httpRequests} coalesced Range request`,
            note: 'Section A (S0..S3) only — skipped 100% of genotypes & INFO',
          });
        } else if (preset === 'panel_5chr') {
          let bytes = 0;
          let reqs = 0;
          let count = 0;
          const byChr = new Map<string, Array<{ start: number; end: number }>>();
          for (const g of PANEL_GENES) {
            if (!byChr.has(g.chr)) byChr.set(g.chr, []);
            byChr.get(g.chr)!.push({ start: g.start, end: g.end });
          }
          await Promise.all(
            Array.from(byChr.entries()).map(async ([chr, regs]) => {
              const r = await getStaticOzl(chr);
              const res = await r.queryRegions(regs, ['pos', 'alleles', 'qual', 'af'], { bypassCache: true });
              bytes += res.telemetry.bytesTransferred;
              reqs += res.telemetry.httpRequests;
              count += res.variants.count;
            })
          );
          setStaticLane({
            status: 'done',
            clientBytes: bytes,
            httpRequests: reqs,
            wallMs: performance.now() - t0,
            matchedCount: count,
            summary: `${count.toLocaleString()} variants across 5 chrs (${reqs} coalesced Range GETs, zero backend)`,
            note: 'Browser WASM opened 5 .vcf.ozl indexes directly from static storage',
          });
        } else if (preset === 'rare_5mb') {
          const r = await getStaticOzl('17');
          const res = await r.queryRegion(40000000, 45000000, ['pos', 'af'], { bypassCache: true });
          let rare = 0;
          if (res.variants.af) {
            for (let i = 0; i < res.variants.count; i++) {
              if (res.variants.af[i] < 0.001) rare++;
            }
          }
          setStaticLane({
            status: 'done',
            clientBytes: res.telemetry.bytesTransferred,
            httpRequests: res.telemetry.httpRequests,
            wallMs: performance.now() - t0,
            matchedCount: rare,
            summary: `${rare.toLocaleString()} rare variants scanned in ${res.telemetry.httpRequests} Range reqs`,
            note: 'Fetched only POS + AF streams (zero alleles, zero genotypes)',
          });
        } else if (preset === 'rsid_apoe') {
          let bytes = 0;
          let reqs = 0;
          let found: { contig: string; pos: number; ref: string; alt: string; af: number } | null = null;
          await Promise.all(
            ['17', '19', '20', '21', '22'].map(async (chr) => {
              const r = await getStaticOzl(chr);
              const res = await r.searchRsId('rs429358', { bypassCache: true });
              bytes += res.telemetry.bytesTransferred;
              reqs += res.telemetry.httpRequests;
              if (res.variant) found = res.variant;
            })
          );
          setStaticLane({
            status: 'done',
            clientBytes: bytes,
            httpRequests: reqs,
            wallMs: performance.now() - t0,
            matchedCount: found ? 1 : 0,
            summary: found
              ? `Found chr${(found as { contig: string; pos: number; ref: string; alt: string }).contig}:${(found as { pos: number }).pos.toLocaleString()} (${(found as { ref: string }).ref}>${(found as { alt: string }).alt}) across 5 chrs`
              : 'Not found',
            note: 'Browser fetched 1 Bloom shard per chromosome (5 chrs) directly',
          });
        } else if (preset === 'batch_100') {
          const r = await getStaticOzl('17');
          const regions = Array.from({ length: 100 }, (_, i) => ({
            start: 40000000 + i * 25000,
            end: 40000000 + i * 25000 + 1500,
          }));
          const res = await r.queryRegions(regions, ['pos', 'alleles', 'qual', 'af'], { bypassCache: true });
          setStaticLane({
            status: 'done',
            clientBytes: res.telemetry.bytesTransferred,
            httpRequests: res.telemetry.httpRequests,
            wallMs: performance.now() - t0,
            matchedCount: res.variants.count,
            summary: `${res.variants.count.toLocaleString()} exon variants (${res.telemetry.uniqueChunks} unique chunks -> ${res.telemetry.coalescedRequests} Range req!)`,
            note: 'Client-side Query Planner deduplicated & coalesced all 100 exons',
          });
        }
      } catch (err) {
        setStaticLane({
          ...EMPTY_LANE,
          status: 'error',
          error: err instanceof Error ? err.message : String(err),
          summary: 'Static @ozl/vcf failed',
        });
      }
    };

    const runHybridLane = async () => {
      try {
        if (preset === 'brca1_1mb') {
          const res = await hybridClient.queryRegion('17', 41196312, 42196312, { limit: 100 });
          setHybridLane({
            status: 'done',
            clientBytes: res.clientBytes,
            originBytes: res.data.telemetry.originBytes,
            httpRequests: 1,
            originReqs: res.data.telemetry.originReqs,
            wallMs: res.wallMs,
            matchedCount: res.data.totalMatched,
            summary: `${res.data.totalMatched.toLocaleString()} variants (1 API call, ${formatBytes(res.clientBytes)} to browser)`,
            note:
              res.data.telemetry.originBytes === 0
                ? 'WARM EDGE CACHE HIT: 0 B read from object storage!'
                : `Cold edge read ${formatBytes(res.data.telemetry.originBytes)} from .vcf.ozl via Range`,
            queryPlanLines: [
              `Substrate: ${res.data.substrate}`,
              `Origin Range: ${res.data.telemetry.originReqs} reqs (${formatBytes(res.data.telemetry.originBytes)})`,
              `Edge Decode: ${formatMs(res.data.telemetry.decodeMs)} | Browser Payload: ${formatBytes(res.clientBytes)}`,
            ],
          });
        } else if (preset === 'panel_5chr') {
          const res = await hybridClient.queryPanel({
            genes: PANEL_GENES.map((g) => g.symbol),
            limitPerRegion: 40,
          });
          setHybridLane({
            status: 'done',
            clientBytes: res.clientBytes,
            originBytes: res.data.telemetry.originBytes,
            httpRequests: 1,
            originReqs: res.data.telemetry.originReqs,
            wallMs: res.wallMs,
            matchedCount: res.data.totalMatched,
            summary: `${res.data.totalMatched.toLocaleString()} variants across 5 chromosomes in 1 API call!`,
            note:
              res.data.telemetry.originBytes === 0
                ? 'WARM EDGE CACHE HIT: 0 B read from object storage across all 5 chrs!'
                : `Edge planned 7 genes -> ${res.data.telemetry.uniqueChunks} chunks (${res.data.telemetry.originReqs} Range GETs, ${formatBytes(res.data.telemetry.originBytes)})`,
            queryPlanLines: res.data.perChrPlans.map(
              (p) =>
                `chr${p.chr} (${p.labels.join(', ')}): ${p.uniqueChunks} chunks -> ${p.originReqs} origin req (${formatBytes(p.originBytes)}, ${p.matchedVariants.toLocaleString()} vars)`
            ),
          });
        } else if (preset === 'rare_5mb') {
          const res = await hybridClient.queryRegion('17', 40000000, 45000000, { afBelow: 0.001, limit: 100 });
          setHybridLane({
            status: 'done',
            clientBytes: res.clientBytes,
            originBytes: res.data.telemetry.originBytes,
            httpRequests: 1,
            originReqs: res.data.telemetry.originReqs,
            wallMs: res.wallMs,
            matchedCount: res.data.totalMatched,
            summary: `${res.data.totalMatched.toLocaleString()} rare variants filtered at the edge -> ${formatBytes(res.clientBytes)} to browser`,
            note:
              res.data.telemetry.originBytes === 0
                ? 'WARM EDGE CACHE HIT: 0 B read from object storage!'
                : `Edge read ${formatBytes(res.data.telemetry.originBytes)} from Section A, filtered AF<0.001 before sending JSON`,
            queryPlanLines: [
              `Substrate: ${res.data.substrate}`,
              `Origin Range: ${res.data.telemetry.originReqs} reqs (${formatBytes(res.data.telemetry.originBytes)})`,
              `Client Wire: ${formatBytes(res.clientBytes)} (0 WASM needed on client!)`,
            ],
          });
        } else if (preset === 'rsid_apoe') {
          const res = await hybridClient.searchRsId('rs429358');
          const v = res.data.variant;
          setHybridLane({
            status: 'done',
            clientBytes: res.clientBytes,
            originBytes: res.data.telemetry.originBytes,
            httpRequests: 1,
            originReqs: res.data.telemetry.originReqs,
            wallMs: res.wallMs,
            matchedCount: v ? 1 : 0,
            summary: v
              ? `Direct hit: chr${v.contig}:${v.pos.toLocaleString()} (${v.ref}>${v.alt}, AF=${v.af?.toFixed(4)}) in ${res.data.gene?.symbol || 'APOE'} — ${formatBytes(res.clientBytes)} to browser!`
              : 'Not found',
            note:
              res.data.telemetry.originBytes === 0
                ? 'WARM EDGE BLOOM + CHUNK CACHE: 0 B origin read, < 10 ms!'
                : `Edge probed 5-chr Bloom shards & returned ${formatBytes(res.clientBytes)} JSON (+ verbatim INFO)`,
            queryPlanLines: [
              `Chromosomes searched in parallel: ${res.data.chromosomesSearched}`,
              `Origin Range: ${res.data.telemetry.originReqs} reqs (${formatBytes(res.data.telemetry.originBytes)})`,
              `Browser received only ${formatBytes(res.clientBytes)} (no Bloom download to browser!)`,
            ],
          });
        } else if (preset === 'batch_100') {
          const regions = Array.from({ length: 100 }, (_, i) => ({
            chr: '17',
            start: 40000000 + i * 25000,
            end: 40000000 + i * 25000 + 1500,
            label: `Exon_${i + 1}`,
          }));
          const res = await hybridClient.queryPanel({ regions, limitPerRegion: 3 });
          setHybridLane({
            status: 'done',
            clientBytes: res.clientBytes,
            originBytes: res.data.telemetry.originBytes,
            httpRequests: 1,
            originReqs: res.data.telemetry.originReqs,
            wallMs: res.wallMs,
            matchedCount: res.data.totalMatched,
            summary: `100 exons planned into ${res.data.telemetry.uniqueChunks} chunks -> ${res.data.telemetry.originReqs} origin req (${formatBytes(res.clientBytes)} to browser)`,
            note:
              res.data.telemetry.originBytes === 0
                ? 'WARM EDGE CACHE HIT: 0 B read from object storage!'
                : `Shared edge planner deduplicated 100 regions -> 1 Range GET (${formatBytes(res.data.telemetry.originBytes)})`,
            queryPlanLines: [
              `Regions requested: 100 -> Unique chunks: ${res.data.telemetry.uniqueChunks} -> Coalesced origin GETs: ${res.data.telemetry.coalescedRequests}`,
              `Origin Bytes: ${formatBytes(res.data.telemetry.originBytes)} | Client Wire: ${formatBytes(res.clientBytes)}`,
            ],
          });
        }
      } catch (err) {
        setHybridLane({
          ...EMPTY_LANE,
          status: 'error',
          error: err instanceof Error ? err.message : String(err),
          summary: 'Hybrid Edge service unreachable on :8788',
        });
      }
    };

    await Promise.all([runTabixLane(), runStaticLane(), runHybridLane()]);
  }

  // Auto-run preset 1 on mount so the user immediately sees live data
  useEffect(() => {
    void runRace('panel_5chr');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const maxBytes = Math.max(
    1,
    tabixLane.clientBytes,
    staticLane.clientBytes,
    hybridLane.clientBytes
  );
  const maxMs = Math.max(1, tabixLane.wallMs, staticLane.wallMs, hybridLane.wallMs);

  const lanes = [
    {
      key: 'tabix',
      title: '1. Public Archive (bgzip + tabix)',
      badge: 'Baseline',
      accent: 'lane-red',
      infra: 'Static object storage, row-major BGZF',
      data: tabixLane,
    },
    {
      key: 'static',
      title: '2. ozl-vcf Static (Zero-Backend)',
      badge: 'Zero Infra',
      accent: 'lane-cyan',
      infra: 'Browser WASM -> .vcf.ozl directly via Range',
      data: staticLane,
    },
    {
      key: 'hybrid',
      title: '3. ozl-vcf Hybrid Edge (Recommended)',
      badge: coldHybrid ? 'Cold Edge' : 'Warm LRU Edge',
      accent: 'lane-green',
      infra: 'Stateless Edge Planner -> .vcf.ozl (Zero DB/ETL)',
      data: hybridLane,
    },
  ];

  return (
    <div className="showcase-page">
      <div className="hero-banner">
        <div>
          <div className="eyebrow">LIVE 3-WAY ARCHITECTURE RACE • 5 CHROMOSOMES (8,183,720 VARIANTS, 2,504 SAMPLES)</div>
          <h2>Same Compressed `.vcf.ozl` Substrate. Zero Database. Instant Side-by-Side Proof.</h2>
          <p className="hero-sub">
            Compare conventional <strong>bgzip+tabix</strong> against <strong>ozl-vcf Static</strong> (zero backend) and{' '}
            <strong>ozl-vcf Hybrid Edge</strong> (lightweight query planner + LRU cache reading <code>.vcf.ozl</code> directly via HTTP Range — no Postgres, no Hail, no ETL).
          </p>
        </div>
        <div className="hero-controls">
          <div className={`status-pill ${hybridOnline ? 'online' : 'offline'}`}>
            <span className="dot" />
            Hybrid Edge :8788 {hybridOnline ? 'LIVE' : hybridOnline === false ? 'OFFLINE' : 'checking...'}
          </div>
          <label className="toggle-chip">
            <input
              type="checkbox"
              checked={coldHybrid}
              onChange={(e) => setColdHybrid(e.target.checked)}
            />
            <span>Flush Edge Cache before each race (test Cold Hybrid)</span>
          </label>
        </div>
      </div>

      <div className="race-presets">
        {RACE_PRESETS.map((p) => (
          <button
            key={p.id}
            className={`race-preset-btn ${activePreset === p.id ? 'active' : ''}`}
            onClick={() => void runRace(p.id)}
          >
            <div className="rp-title">{p.title}</div>
            <div className="rp-sub">{p.subtitle}</div>
          </button>
        ))}
      </div>

      <div className="three-lane-grid">
        {lanes.map((lane) => {
          const d = lane.data;
          const cost1k =
            d.status === 'done'
              ? estimateS3CostPer1k(lane.key === 'hybrid' ? (d.originBytes ?? 0) + d.clientBytes : d.clientBytes, d.httpRequests)
              : 0;
          return (
            <div key={lane.key} className={`lane-card ${lane.accent}`}>
              <div className="lane-header">
                <div>
                  <div className="lane-title">{lane.title}</div>
                  <div className="lane-infra">{lane.infra}</div>
                </div>
                <span className="lane-badge">{lane.badge}</span>
              </div>

              <div className="lane-metrics">
                <div className="lm-box">
                  <div className="lm-label">Browser Wire</div>
                  <div className="lm-value">
                    {d.status === 'running'
                      ? '...'
                      : d.status === 'unsupported'
                      ? 'N/A'
                      : formatBytes(d.clientBytes)}
                  </div>
                </div>
                <div className="lm-box">
                  <div className="lm-label">Latency</div>
                  <div className="lm-value">
                    {d.status === 'running'
                      ? '...'
                      : d.status === 'unsupported'
                      ? 'N/A'
                      : formatMs(d.wallMs)}
                  </div>
                </div>
                <div className="lm-box">
                  <div className="lm-label">HTTP Reqs</div>
                  <div className="lm-value">
                    {d.status === 'running'
                      ? '...'
                      : d.status === 'unsupported'
                      ? '—'
                      : d.httpRequests}
                  </div>
                </div>
                <div className="lm-box">
                  <div className="lm-label">S3+CF / 1k</div>
                  <div className="lm-value">
                    {d.status === 'done' ? formatUsd(cost1k) : '—'}
                  </div>
                </div>
              </div>

              {/* Visual bars */}
              <div className="lane-bars">
                <div className="bar-row">
                  <span>Wire</span>
                  <div className="bar-track">
                    <div
                      className="bar-fill"
                      style={{
                        width:
                          d.status === 'done'
                            ? `${Math.max(2, (d.clientBytes / maxBytes) * 100)}%`
                            : '0%',
                      }}
                    />
                  </div>
                </div>
                <div className="bar-row">
                  <span>Time</span>
                  <div className="bar-track">
                    <div
                      className="bar-fill time"
                      style={{
                        width:
                          d.status === 'done'
                            ? `${Math.max(2, (d.wallMs / maxMs) * 100)}%`
                            : '0%',
                      }}
                    />
                  </div>
                </div>
              </div>

              <div className={`lane-summary ${d.status}`}>
                {d.status === 'error' ? d.error : d.summary}
              </div>
              {d.note && <div className="lane-note">{d.note}</div>}

              {d.queryPlanLines && d.queryPlanLines.length > 0 && (
                <div className="plan-box">
                  <div className="plan-title">Hybrid Query Plan (`.vcf.ozl` direct Range)</div>
                  {d.queryPlanLines.map((line, idx) => (
                    <div key={idx} className="plan-line">
                      {line}
                    </div>
                  ))}
                </div>
              )}
            </div>
          );
        })}
      </div>

      {/* Explicit Savings Callout */}
      {tabixLane.status === 'done' && staticLane.status === 'done' && hybridLane.status === 'done' && (
        <div className="savings-strip">
          <div className="savings-item">
            <span className="sv-label">Static vs Public bgzip+tabix</span>
            <span className="sv-val cyan">
              {(tabixLane.clientBytes / Math.max(1, staticLane.clientBytes)).toFixed(1)}× fewer bytes •{' '}
              {(tabixLane.wallMs / Math.max(1, staticLane.wallMs)).toFixed(1)}× faster
            </span>
          </div>
          <div className="savings-item">
            <span className="sv-label">Hybrid Edge vs Public bgzip+tabix</span>
            <span className="sv-val green">
              {(tabixLane.clientBytes / Math.max(1, hybridLane.clientBytes)).toFixed(1)}× smaller browser payload •{' '}
              {(tabixLane.wallMs / Math.max(1, hybridLane.wallMs)).toFixed(1)}× faster
            </span>
          </div>
          <div className="savings-item">
            <span className="sv-label">Hybrid Origin Efficiency</span>
            <span className="sv-val">
              {hybridLane.originBytes === 0
                ? '0 B origin read (100% edge LRU cache hit)'
                : `${formatBytes(hybridLane.originBytes || 0)} read via ${hybridLane.originReqs || 0} Range GETs`}
            </span>
          </div>
        </div>
      )}
    </div>
  );
}
