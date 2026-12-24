import { useEffect, useMemo, useRef, useState } from 'react';
import { OzlVcfReader } from '@ozl/vcf';
import { TabixVcfClient } from '../lib/tabixClient';
import {
  HybridApiClient,
  type ClinicalGene,
  type HybridGenotypeResponse,
  type HybridVariantRow,
  type IconicRsId,
  getCorpusBaseUrl,
} from '../lib/hybridClient';
import { formatBytes, formatMs } from '../components/TelemetryBar';

type PortalMode = 'hybrid' | 'static';

const FALLBACK_GENES: ClinicalGene[] = [
  { symbol: 'BRCA1', chr: '17', start: 41196312, end: 41277500, category: 'Oncology', description: 'Hereditary breast & ovarian cancer tumor suppressor' },
  { symbol: 'TP53', chr: '17', start: 7571720, end: 7590868, category: 'Oncology', description: 'Tumor suppressor p53 (Li-Fraumeni syndrome)' },
  { symbol: 'ERBB2', chr: '17', start: 37844167, end: 37886679, category: 'Oncology', description: 'HER2 receptor tyrosine kinase' },
  { symbol: 'APOE', chr: '19', start: 45409011, end: 45412650, category: 'Neuro', description: 'Apolipoprotein E (Alzheimer risk & lipid transport)' },
  { symbol: 'LDLR', chr: '19', start: 11200038, end: 11244505, category: 'Cardio', description: 'Low-density lipoprotein receptor' },
  { symbol: 'PRNP', chr: '20', start: 4666797, end: 4682234, category: 'Neuro', description: 'Prion protein (CJD)' },
  { symbol: 'APP', chr: '21', start: 27252861, end: 27543446, category: 'Neuro', description: 'Amyloid beta precursor protein' },
  { symbol: 'SOD1', chr: '21', start: 33031935, end: 33041244, category: 'Neuro', description: 'Superoxide dismutase 1 (familial ALS)' },
  { symbol: 'CHEK2', chr: '22', start: 29083731, end: 29137822, category: 'Oncology', description: 'Checkpoint kinase 2' },
  { symbol: 'COMT', chr: '22', start: 19929263, end: 19957498, category: 'Neuro', description: 'Catechol-O-methyltransferase (Val158Met)' },
];

export function PublicGenomeBrowser() {
  const corpusBase = useMemo(() => getCorpusBaseUrl(), []);
  const hybridClient = useMemo(() => new HybridApiClient(), []);
  const ozlReadersRef = useRef<Map<string, OzlVcfReader>>(new Map());
  const tabixClientsRef = useRef<Map<string, TabixVcfClient>>(new Map());

  const [genes, setGenes] = useState<ClinicalGene[]>(FALLBACK_GENES);
  const [rsids, setRsids] = useState<IconicRsId[]>([]);
  const [mode, setMode] = useState<PortalMode>('hybrid');
  const [searchText, setSearchText] = useState('APOE');
  const [afFilter, setAfFilter] = useState<number | undefined>(undefined);

  const [activeGene, setActiveGene] = useState<ClinicalGene | null>(null);
  const [activeRegion, setActiveRegion] = useState<{ chr: string; start: number; end: number }>({
    chr: '19',
    start: 45409011,
    end: 45412650,
  });
  const [variants, setVariants] = useState<HybridVariantRow[]>([]);
  const [totalMatched, setTotalMatched] = useState(0);
  const [density, setDensity] = useState<number[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Live side-by-side Reality Check metrics for the current locus
  const [portalMetrics, setPortalMetrics] = useState<{
    wallMs: number;
    clientBytes: number;
    originBytes: number;
    reqs: number;
    label: string;
  } | null>(null);
  const [tabixMetrics, setTabixMetrics] = useState<{
    wallMs: number;
    bytes: number;
    reqs: number;
    loading: boolean;
  }>({ wallMs: 0, bytes: 0, reqs: 0, loading: false });

  // Selected variant genotype detail drawer
  const [selectedVariant, setSelectedVariant] = useState<HybridVariantRow | null>(null);
  const [gtLoading, setGtLoading] = useState(false);
  const [gtDetail, setGtDetail] = useState<HybridGenotypeResponse | null>(null);

  useEffect(() => {
    hybridClient
      .getGenes()
      .then((res) => {
        setGenes(res.data.genes);
        setRsids(res.data.rsids);
      })
      .catch(() => {
        // fallback genes already populated
      });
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

  async function runBaselineTabix(chr: string, start: number, end: number, afBelow?: number) {
    setTabixMetrics({ wallMs: 0, bytes: 0, reqs: 0, loading: true });
    try {
      const t0 = performance.now();
      const tab = await getTabix(chr);
      const res = await tab.queryRegion(chr, start, end, { afBelow });
      setTabixMetrics({
        wallMs: performance.now() - t0,
        bytes: res.telemetry.bytesTransferred,
        reqs: res.telemetry.httpRequests,
        loading: false,
      });
    } catch {
      setTabixMetrics({ wallMs: 0, bytes: 0, reqs: 0, loading: false });
    }
  }

  async function loadLocus(
    target: { chr: string; start: number; end: number; gene?: ClinicalGene | null },
    activeMode: PortalMode,
    afBelow?: number
  ) {
    setLoading(true);
    setError(null);
    setActiveGene(target.gene ?? null);
    setActiveRegion({ chr: target.chr, start: target.start, end: target.end });
    setSelectedVariant(null);
    setGtDetail(null);

    // Kick off live bgzip+tabix reality check in parallel
    void runBaselineTabix(target.chr, target.start, target.end, afBelow);

    try {
      if (activeMode === 'hybrid') {
        const res = target.gene
          ? await hybridClient.queryGene(target.gene.symbol, { afBelow, limit: 200 })
          : await hybridClient.queryRegion(target.chr, target.start, target.end, { afBelow, limit: 200 });
        setVariants(res.data.variants);
        setTotalMatched(res.data.totalMatched);
        setDensity(res.data.density);
        setPortalMetrics({
          wallMs: res.wallMs,
          clientBytes: res.clientBytes,
          originBytes: res.data.telemetry.originBytes,
          reqs: 1,
          label:
            res.data.telemetry.originBytes === 0
              ? 'Hybrid Edge (Warm LRU: 0 B origin)'
              : `Hybrid Edge (${formatBytes(res.data.telemetry.originBytes)} origin Range)`,
        });
      } else {
        const t0 = performance.now();
        const reader = await getStaticOzl(target.chr);
        const { variants: batch, telemetry } = await reader.queryRegion(
          target.start,
          target.end,
          ['pos', 'alleles', 'qual', 'af', 'id'],
          { bypassCache: true }
        );
        const rows: HybridVariantRow[] = [];
        const bins = new Array(64).fill(0);
        const span = Math.max(1, target.end - target.start + 1);
        let matched = 0;
        for (let i = 0; i < batch.count; i++) {
          const af = batch.af ? batch.af[i] : NaN;
          if (afBelow !== undefined && !(af < afBelow)) continue;
          matched++;
          const pos = batch.pos[i];
          const b = Math.min(63, Math.floor(((pos - target.start) / span) * 64));
          bins[b]++;
          if (rows.length < 200) {
            rows.push({
              contig: batch.contig,
              pos,
              id: batch.id ? batch.id[i] : '',
              ref: batch.ref ? batch.ref[i] : '',
              alt: batch.alt ? batch.alt[i] : '',
              filter: batch.filter ? batch.filter[i] : 'PASS',
              af: Number.isFinite(af) ? Number(af.toFixed(6)) : null,
            });
          }
        }
        setVariants(rows);
        setTotalMatched(matched);
        setDensity(bins);
        setPortalMetrics({
          wallMs: performance.now() - t0,
          clientBytes: telemetry.bytesTransferred,
          originBytes: telemetry.bytesTransferred,
          reqs: telemetry.httpRequests,
          label: 'Static Zero-Backend (Browser WASM -> .vcf.ozl)',
        });
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }

  async function handleSearch(queryStr: string, overrideMode?: PortalMode, overrideAf?: number | null) {
    const q = queryStr.trim();
    if (!q) return;
    const useMode = overrideMode ?? mode;
    const useAf = overrideAf === null ? undefined : overrideAf ?? afFilter;

    // 1. Gene symbol?
    const geneHit = genes.find((g) => g.symbol.toUpperCase() === q.toUpperCase());
    if (geneHit) {
      await loadLocus({ chr: geneHit.chr, start: geneHit.start, end: geneHit.end, gene: geneHit }, useMode, useAf);
      return;
    }

    // 2. rsID?
    if (/^rs\d+$/i.test(q)) {
      setLoading(true);
      setError(null);
      try {
        const res = await hybridClient.searchRsId(q.toLowerCase());
        if (!res.data.found || !res.data.variant) {
          setError(`rsID '${q}' not found in the 5 mounted chromosomes (chr17, 19, 20, 21, 22).`);
          setLoading(false);
          return;
        }
        const v = res.data.variant;
        const winStart = Math.max(1, v.pos - 5000);
        const winEnd = v.pos + 5000;
        await loadLocus(
          { chr: v.contig, start: winStart, end: winEnd, gene: res.data.gene },
          useMode,
          useAf
        );
        // Automatically open genotype drawer for the searched rsID!
        void inspectVariant({
          contig: v.contig,
          pos: v.pos,
          id: v.id,
          ref: v.ref,
          alt: v.alt,
          filter: v.filter,
          af: v.af,
          info: v.info,
        });
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
        setLoading(false);
      }
      return;
    }

    // 3. Coordinate chr:start-end?
    const coordMatch = q.match(/^(?:chr)?(\d+):([\d,]+)-([\d,]+)$/i);
    if (coordMatch) {
      const chr = coordMatch[1];
      const start = parseInt(coordMatch[2].replace(/,/g, ''), 10);
      const end = parseInt(coordMatch[3].replace(/,/g, ''), 10);
      await loadLocus({ chr, start, end, gene: null }, useMode, useAf);
      return;
    }

    setError(`Enter a gene (e.g. APOE, BRCA1, TP53), rsID (e.g. rs429358), or region (e.g. 17:41196312-41277500).`);
  }

  async function inspectVariant(row: HybridVariantRow) {
    setSelectedVariant(row);
    setGtLoading(true);
    setGtDetail(null);
    try {
      const res = await hybridClient.getGenotypes(row.contig, row.pos, 32);
      setGtDetail(res.data);
    } catch {
      setGtDetail(null);
    } finally {
      setGtLoading(false);
    }
  }

  // Load APOE on mount
  useEffect(() => {
    const apoe = FALLBACK_GENES.find((g) => g.symbol === 'APOE')!;
    void loadLocus({ chr: apoe.chr, start: apoe.start, end: apoe.end, gene: apoe }, 'hybrid', undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const maxBin = Math.max(1, ...density);

  return (
    <div className="showcase-page">
      {/* Portal Header */}
      <div className="portal-header">
        <div>
          <div className="eyebrow">PUBLIC VARIANT PORTAL DEMO • 1000 GENOMES PHASE 3 (5 CHROMOSOMES • 8,183,720 VARIANTS • 2,504 SAMPLES)</div>
          <h2>gnomAD / Ensembl-Style Browser — Powered Directly by `.vcf.ozl` Files</h2>
        </div>
        <div className="mode-switch">
          <button
            className={`ms-btn ${mode === 'hybrid' ? 'active' : ''}`}
            onClick={() => {
              setMode('hybrid');
              void loadLocus({ ...activeRegion, gene: activeGene }, 'hybrid', afFilter);
            }}
          >
            Hybrid Edge Mode
          </button>
          <button
            className={`ms-btn ${mode === 'static' ? 'active' : ''}`}
            onClick={() => {
              setMode('static');
              void loadLocus({ ...activeRegion, gene: activeGene }, 'static', afFilter);
            }}
          >
            Static Zero-Backend
          </button>
        </div>
      </div>

      {/* Side-by-Side Reality Check Banner: This Portal vs Conventional Public Site */}
      <div className="reality-grid">
        <div className="reality-card conventional">
          <div className="rc-tag">CONVENTIONAL PUBLIC PORTAL (gnomAD / Ensembl Style)</div>
          <div className="rc-metric">$1,000–$5,000+/mo</div>
          <div className="rc-desc">
            Requires Postgres / Elasticsearch / Hail cluster + multi-hour ETL ingestion pipeline to unpack VCFs into secondary tables. Updating a VCF means re-running ETL.
          </div>
        </div>
        <div className="reality-card tabix">
          <div className="rc-tag">PUBLIC ARCHIVE (`bgzip + tabix`) ON THIS LOCUS</div>
          <div className="rc-metric">
            {tabixMetrics.loading
              ? 'Streaming...'
              : `${formatBytes(tabixMetrics.bytes)} • ${formatMs(tabixMetrics.wallMs)}`}
          </div>
          <div className="rc-desc">
            Live measurement on <code>chr{activeRegion.chr}:{activeRegion.start.toLocaleString()}–{activeRegion.end.toLocaleString()}</code> ({tabixMetrics.reqs} reqs). No gene search, no cross-chr rsID search, downloads all 2,504 genotypes just to list sites.
          </div>
        </div>
        <div className="reality-card ozl">
          <div className="rc-tag">THIS `ozl-vcf` PORTAL ({mode === 'hybrid' ? 'HYBRID EDGE' : 'STATIC ZERO-BACKEND'})</div>
          <div className="rc-metric">
            {portalMetrics
              ? `${formatBytes(portalMetrics.clientBytes)} • ${formatMs(portalMetrics.wallMs)}`
              : 'Loading...'}
          </div>
          <div className="rc-desc">
            {mode === 'hybrid'
              ? `$5/mo stateless Worker + $0.005/mo R2 storage. Zero database, zero ETL — reads .vcf.ozl directly (${portalMetrics?.label || ''}).`
              : `$0.005/mo static R2 bucket only. Zero servers, zero database — browser WASM reads Section A directly.`}
          </div>
        </div>
      </div>

      {/* Universal Search & Clinical Gene Chips */}
      <div className="portal-search-bar">
        <form
          className="search-form"
          onSubmit={(e) => {
            e.preventDefault();
            void handleSearch(searchText);
          }}
        >
          <input
            type="text"
            value={searchText}
            onChange={(e) => setSearchText(e.target.value)}
            placeholder="Search gene (APOE, BRCA1, TP53), rsID (rs429358, rs1799950), or chr:start-end..."
          />
          <button type="submit" className="btn btn-primary">
            Search Genome
          </button>
        </form>

        <div className="af-pills">
          <span className="pill-label">AF Filter:</span>
          {[
            { label: 'All Variants', val: undefined },
            { label: 'AF < 5%', val: 0.05 },
            { label: 'AF < 1%', val: 0.01 },
            { label: 'Rare < 0.1%', val: 0.001 },
          ].map((f) => (
            <button
              key={f.label}
              className={`pill-btn ${afFilter === f.val ? 'active' : ''}`}
              onClick={() => {
                setAfFilter(f.val);
                void loadLocus({ ...activeRegion, gene: activeGene }, mode, f.val);
              }}
            >
              {f.label}
            </button>
          ))}
        </div>
      </div>

      <div className="gene-chip-strip">
        <span className="chip-group-label">Jump to Gene:</span>
        {genes.slice(0, 12).map((g) => (
          <button
            key={g.symbol}
            className={`gene-chip ${activeGene?.symbol === g.symbol ? 'active' : ''}`}
            onClick={() => {
              setSearchText(g.symbol);
              void loadLocus({ chr: g.chr, start: g.start, end: g.end, gene: g }, mode, afFilter);
            }}
          >
            <strong>{g.symbol}</strong> <span className="gc-chr">chr{g.chr}</span>
          </button>
        ))}
        {rsids.slice(0, 4).map((r) => (
          <button
            key={r.rsid}
            className="gene-chip rsid-chip"
            onClick={() => {
              setSearchText(r.rsid);
              void handleSearch(r.rsid);
            }}
          >
            <strong>{r.rsid}</strong> <span className="gc-chr">{r.gene}</span>
          </button>
        ))}
      </div>

      {error && <div className="error-banner">{error}</div>}

      {/* Locus Summary + Density Histogram */}
      <div className="locus-card">
        <div className="locus-top">
          <div>
            <h3>
              {activeGene ? `${activeGene.symbol} — ${activeGene.description}` : `Region chr${activeRegion.chr}:${activeRegion.start.toLocaleString()}–${activeRegion.end.toLocaleString()}`}
            </h3>
            <div className="locus-meta">
              <code>
                chr{activeRegion.chr}:{activeRegion.start.toLocaleString()}–{activeRegion.end.toLocaleString()}
              </code>{' '}
              • <strong>{totalMatched.toLocaleString()}</strong> matching variants (showing top {variants.length}) • Click any variant to inspect exact 2,504-sample genotypes &amp; verbatim INFO
            </div>
          </div>
          {loading && <span className="loading-badge">Querying .vcf.ozl...</span>}
        </div>

        <div className="density-bars" aria-label="Variant density histogram">
          {density.map((cnt, i) => (
            <div
              key={i}
              className="d-bar"
              style={{ height: `${Math.max(4, (cnt / maxBin) * 100)}%` }}
              title={`Bin ${i + 1}: ${cnt} variants`}
            />
          ))}
        </div>
      </div>

      {/* Main Split: Variant Table + Instant Genotype & INFO Inspector */}
      <div className="portal-main-split">
        <div className="portal-table-wrap">
          <table className="variant-table">
            <thead>
              <tr>
                <th>Position</th>
                <th>Alleles</th>
                <th>Filter</th>
                <th>AF</th>
                <th>Action</th>
              </tr>
            </thead>
            <tbody>
              {variants.map((v, idx) => (
                <tr
                  key={`${v.contig}-${v.pos}-${idx}`}
                  className={selectedVariant?.pos === v.pos ? 'selected-row' : ''}
                  onClick={() => void inspectVariant(v)}
                >
                  <td className="mono">
                    chr{v.contig}:{v.pos.toLocaleString()}
                  </td>
                  <td className="mono">
                    {v.ref} &rarr; {v.alt}
                  </td>
                  <td>
                    <span className={`filter-tag ${v.filter === 'PASS' ? 'pass' : 'other'}`}>
                      {v.filter || 'PASS'}
                    </span>
                  </td>
                  <td className="mono">{v.af !== null ? v.af.toFixed(5) : '—'}</td>
                  <td>
                    <button
                      className="btn-tiny"
                      onClick={(e) => {
                        e.stopPropagation();
                        void inspectVariant(v);
                      }}
                    >
                      2,504 GTs
                    </button>
                  </td>
                </tr>
              ))}
              {!loading && variants.length === 0 && (
                <tr>
                  <td colSpan={5} style={{ textAlign: 'center', padding: 24, color: 'var(--muted)' }}>
                    No variants matched the current filter.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>

        {/* Right Side Panel: Exact 2,504-sample Genotype & Verbatim INFO Inspector */}
        <div className="inspector-card">
          <h4>Variant Genotype &amp; Verbatim INFO Inspector</h4>
          {!selectedVariant ? (
            <p className="inspector-placeholder">
              Click any variant row on the left (or click <code>rs429358</code> / <code>rs1799950</code> above) to lazily fetch Stream 5 (2-bit haplotypes) + Stream 7 (exact exceptions) + Stream 6 (verbatim INFO) for all 2,504 samples.
            </p>
          ) : gtLoading ? (
            <p className="inspector-placeholder">Fetching Stream 5 + 6 + 7 for chr{selectedVariant.contig}:{selectedVariant.pos.toLocaleString()}...</p>
          ) : gtDetail ? (
            <div className="inspector-body">
              <div className="ins-head">
                <code>
                  chr{selectedVariant.contig}:{selectedVariant.pos.toLocaleString()} ({selectedVariant.ref}&gt;{selectedVariant.alt})
                </code>
                <span className="ins-tel">
                  {formatMs(gtDetail.telemetry.totalMs)} • {formatBytes(gtDetail.telemetry.clientWireBytes)} wire •{' '}
                  {gtDetail.telemetry.originBytes === 0
                    ? '0 B origin (cached)'
                    : `${formatBytes(gtDetail.telemetry.originBytes)} origin Range`}
                </span>
              </div>

              <div className="gt-stat-grid">
                <div className="gt-stat">
                  <span className="gs-k">0|0 Hom-Ref</span>
                  <span className="gs-v">{gtDetail.summary.homRef.toLocaleString()}</span>
                </div>
                <div className="gt-stat">
                  <span className="gs-k">0|1 / 1|0 Het</span>
                  <span className="gs-v cyan">{gtDetail.summary.het.toLocaleString()}</span>
                </div>
                <div className="gt-stat">
                  <span className="gs-k">1|1 Hom-Alt</span>
                  <span className="gs-v amber">{gtDetail.summary.homAlt.toLocaleString()}</span>
                </div>
                <div className="gt-stat">
                  <span className="gs-k">Exact GT AF</span>
                  <span className="gs-v green">{gtDetail.summary.gtAf.toFixed(5)}</span>
                </div>
              </div>

              {gtDetail.carriers.length > 0 && (
                <div className="carrier-section">
                  <div className="ins-sub">Alt-Allele Carriers (sample preview)</div>
                  <div className="carrier-chips">
                    {gtDetail.carriers.slice(0, 12).map((c) => (
                      <span key={c.sample} className="carrier-chip">
                        {c.sample} <strong>{c.gt}</strong>
                      </span>
                    ))}
                  </div>
                </div>
              )}

              {gtDetail.info && (
                <div className="info-section">
                  <div className="ins-sub">Verbatim VCF INFO (Stream 6, 100% lossless)</div>
                  <pre className="info-pre">{gtDetail.info}</pre>
                </div>
              )}
            </div>
          ) : (
            <p className="inspector-placeholder">Could not load genotype details (check Hybrid Edge :8788).</p>
          )}
        </div>
      </div>
    </div>
  );
}
