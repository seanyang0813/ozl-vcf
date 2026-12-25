import { useEffect, useMemo, useState } from 'react';
import {
  HybridApiClient,
  type ClinicalGene,
  type HybridRegionResponse,
  type HybridVariantRow,
  type IconicRsId,
  type LollipopPoint,
  type VariantDetailResponse,
} from '../lib/hybridClient';
import { formatBytes, formatMs } from '../components/TelemetryBar';

export type ExplorerRoute =
  | { kind: 'home' }
  | { kind: 'gene'; symbol: string }
  | { kind: 'region'; chr: string; start: number; end: number }
  | { kind: 'variant'; variantId: string };

const POP_META: Array<{ key: 'AFR' | 'EUR' | 'AMR' | 'SAS' | 'EAS'; label: string }> = [
  { key: 'AFR', label: 'African / African American (AFR)' },
  { key: 'EUR', label: 'European (EUR)' },
  { key: 'AMR', label: 'Admixed American (AMR)' },
  { key: 'SAS', label: 'South Asian (SAS)' },
  { key: 'EAS', label: 'East Asian (EAS)' },
];

function fmtAf(af: number | null | undefined): string {
  if (af === null || af === undefined || Number.isNaN(af)) return '—';
  if (af === 0) return '0';
  if (af < 0.001) return af.toExponential(2);
  return af.toFixed(4);
}

interface Props {
  route: ExplorerRoute;
  genes: ClinicalGene[];
  rsids: IconicRsId[];
  onNavigate: (hash: string) => void;
  onSearchQuery: (q: string) => void;
  searchError: string | null;
}

export function GnomadExplorer({ route, genes, rsids, onNavigate, onSearchQuery, searchError }: Props) {
  const client = useMemo(() => new HybridApiClient(), []);

  // Home search box
  const [homeQuery, setHomeQuery] = useState('');
  const [showSuggestions, setShowSuggestions] = useState(false);

  // Gene / Region state
  const [regionData, setRegionData] = useState<HybridRegionResponse | null>(null);
  const [regionWallMs, setRegionWallMs] = useState(0);
  const [regionWireBytes, setRegionWireBytes] = useState(0);
  const [regionLoading, setRegionLoading] = useState(false);
  const [regionError, setRegionError] = useState<string | null>(null);

  // Filters (single clean row)
  const [vtTab, setVtTab] = useState<'ALL' | 'SNP' | 'INDEL' | 'EXONIC'>('ALL');
  const [afPreset, setAfPreset] = useState<'all' | 'rare' | 'ultra' | 'singleton'>('all');
  const [sortBy, setSortBy] = useState<'pos' | 'af_desc' | 'ac_desc' | 'dp_desc'>('pos');
  const [tableSearch, setTableSearch] = useState('');
  const [hoveredLollipop, setHoveredLollipop] = useState<LollipopPoint | null>(null);

  // Variant Detail state
  const [variantData, setVariantData] = useState<VariantDetailResponse | null>(null);
  const [variantWallMs, setVariantWallMs] = useState(0);
  const [variantWireBytes, setVariantWireBytes] = useState(0);
  const [variantLoading, setVariantLoading] = useState(false);
  const [variantError, setVariantError] = useState<string | null>(null);
  const [carrierFilter, setCarrierFilter] = useState('');

  // Reset filters when changing gene/region target
  const routeKey =
    route.kind === 'gene'
      ? `gene:${route.symbol}`
      : route.kind === 'region'
      ? `region:${route.chr}:${route.start}:${route.end}`
      : route.kind === 'variant'
      ? `variant:${route.variantId}`
      : 'home';

  useEffect(() => {
    setVtTab('ALL');
    setAfPreset('all');
    setSortBy('pos');
    setTableSearch('');
    setHoveredLollipop(null);
    setCarrierFilter('');
  }, [routeKey]);

  // Fetch Gene or Region
  useEffect(() => {
    if (route.kind !== 'gene' && route.kind !== 'region') return;
    let cancelled = false;
    setRegionLoading(true);
    setRegionError(null);

    const opts = {
      rich: true,
      vt: vtTab === 'SNP' || vtTab === 'INDEL' ? vtTab : undefined,
      exonic: vtTab === 'EXONIC' ? true : undefined,
      afBelow: afPreset === 'rare' ? 0.01 : afPreset === 'ultra' ? 0.001 : undefined,
      singleton: afPreset === 'singleton' ? true : undefined,
      q: tableSearch.trim() || undefined,
      sort: sortBy,
      limit: 200,
    };

    const req =
      route.kind === 'gene'
        ? client.queryGene(route.symbol, opts)
        : client.queryRegion(route.chr, route.start, route.end, opts);

    req
      .then((res) => {
        if (cancelled) return;
        setRegionData(res.data);
        setRegionWallMs(res.wallMs);
        setRegionWireBytes(res.clientBytes);
      })
      .catch((err) => {
        if (!cancelled) setRegionError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setRegionLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [client, route, vtTab, afPreset, sortBy, tableSearch]);

  // Fetch Variant Detail
  useEffect(() => {
    if (route.kind !== 'variant') return;
    let cancelled = false;
    setVariantLoading(true);
    setVariantError(null);

    client
      .getVariant(route.variantId, 48)
      .then((res) => {
        if (cancelled) return;
        setVariantData(res.data);
        setVariantWallMs(res.wallMs);
        setVariantWireBytes(res.clientBytes);
      })
      .catch((err) => {
        if (!cancelled) setVariantError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setVariantLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [client, route]);

  const homeSuggestions = useMemo(() => {
    const q = homeQuery.trim().toLowerCase();
    if (!q) return [];
    const gHits = genes
      .filter((g) => g.symbol.toLowerCase().includes(q) || (g.ensemblId || '').toLowerCase().includes(q) || (g.fullName || '').toLowerCase().includes(q))
      .slice(0, 5)
      .map((g) => ({ label: g.symbol, sub: `${g.fullName || g.description} (chr${g.chr})`, value: g.symbol }));
    const rHits = rsids
      .filter((r) => r.rsid.toLowerCase().includes(q) || r.label.toLowerCase().includes(q))
      .slice(0, 4)
      .map((r) => ({ label: r.rsid, sub: `${r.label} (${r.variantId})`, value: r.variantId }));
    return [...gHits, ...rHits];
  }, [homeQuery, genes, rsids]);

  // =========================================================================
  // SCREEN A: CLEAN gnomAD-STYLE HOME SEARCH PAGE
  // =========================================================================
  if (route.kind === 'home') {
    return (
      <div className="gn-home">
        <div className="gn-home-inner">
          <div className="gn-home-title">ozl-vcf browser</div>
          <div className="gn-home-sub">
            1000 Genomes Phase 3 • GRCh37 • 2,504 Samples • 5 Chromosomes (8.18M Variants)
          </div>

          <form
            className="gn-home-search"
            onSubmit={(e) => {
              e.preventDefault();
              setShowSuggestions(false);
              onSearchQuery(homeQuery);
            }}
          >
            <div className="gn-search-box-wrap">
              <input
                type="text"
                className="gn-home-input"
                value={homeQuery}
                onChange={(e) => {
                  setHomeQuery(e.target.value);
                  setShowSuggestions(true);
                }}
                onFocus={() => setShowSuggestions(true)}
                onBlur={() => setTimeout(() => setShowSuggestions(false), 180)}
                placeholder="Search by gene, region, rsID, or variant (e.g. APOE, BRCA1, rs429358, 17:41196312-42196312)"
                aria-label="Search genome"
              />
              <button type="submit" className="gn-btn-primary">
                Search
              </button>
              {showSuggestions && homeSuggestions.length > 0 && (
                <div className="gn-autocomplete">
                  {homeSuggestions.map((s) => (
                    <button
                      key={s.label + s.value}
                      type="button"
                      className="gn-ac-item"
                      onMouseDown={() => {
                        setHomeQuery(s.value);
                        setShowSuggestions(false);
                        onSearchQuery(s.value);
                      }}
                    >
                      <span className="gn-ac-main">{s.label}</span>
                      <span className="gn-ac-sub">{s.sub}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          </form>

          {searchError && <div className="gn-inline-error">{searchError}</div>}

          <div className="gn-examples">
            <div className="gn-ex-row">
              <span className="gn-ex-label">Examples — Gene:</span>
              {['APOE', 'BRCA1', 'TP53', 'LDLR', 'APP', 'CHEK2', 'COMT'].map((sym) => (
                <a
                  key={sym}
                  href={`#/gene/${sym}`}
                  className="gn-link"
                  onClick={(e) => {
                    e.preventDefault();
                    onNavigate(`#/gene/${sym}`);
                  }}
                >
                  {sym}
                </a>
              ))}
            </div>
            <div className="gn-ex-row">
              <span className="gn-ex-label">Region:</span>
              <a
                href="#/region/17-41196312-42196312"
                className="gn-link"
                onClick={(e) => {
                  e.preventDefault();
                  onNavigate('#/region/17-41196312-42196312');
                }}
              >
                17:41196312-42196312 (1 Mb BRCA1)
              </a>
              <a
                href="#/region/17-40000000-45000000"
                className="gn-link"
                onClick={(e) => {
                  e.preventDefault();
                  onNavigate('#/region/17-40000000-45000000');
                }}
              >
                17:40000000-45000000 (5 Mb)
              </a>
            </div>
            <div className="gn-ex-row">
              <span className="gn-ex-label">Variant:</span>
              {[
                { id: '19-45411941-T-C', label: '19-45411941-T-C (APOE ε4 / rs429358)' },
                { id: '17-41246481-T-C', label: '17-41246481-T-C (BRCA1 / rs1799950)' },
                { id: '22-19951271-G-A', label: '22-19951271-G-A (COMT / rs4680)' },
              ].map((v) => (
                <a
                  key={v.id}
                  href={`#/variant/${v.id}`}
                  className="gn-link"
                  onClick={(e) => {
                    e.preventDefault();
                    onNavigate(`#/variant/${v.id}`);
                  }}
                >
                  {v.label}
                </a>
              ))}
            </div>
          </div>

          <div className="gn-home-foot">
            Powered directly by compressed <code>.vcf.ozl</code> files via HTTP Range — no Elasticsearch cluster, no database ETL, no regional query cap, instant CSV download, and on-demand 2,504-sample genotypes.{' '}
            <a
              href="#/benchmarks"
              className="gn-link"
              onClick={(e) => {
                e.preventDefault();
                onNavigate('#/benchmarks');
              }}
            >
              See live speed comparison &rarr;
            </a>
          </div>
        </div>
      </div>
    );
  }

  // =========================================================================
  // SCREEN B: CLEAN gnomAD-STYLE GENE / REGION PAGE
  // =========================================================================
  if (route.kind === 'gene' || route.kind === 'region') {
    const gene = regionData?.gene ?? null;
    const chr = regionData?.contig ?? (route.kind === 'region' ? route.chr : '');
    const start = regionData?.region.start ?? (route.kind === 'region' ? route.start : 0);
    const end = regionData?.region.end ?? (route.kind === 'region' ? route.end : 0);
    const summary = regionData?.summary;
    const lollipops = regionData?.lollipops ?? [];

    const csvUrl = client.getCsvExportUrl(
      gene ? { gene: gene.symbol } : { chr, start, end },
      {
        vt: vtTab === 'SNP' || vtTab === 'INDEL' ? vtTab : undefined,
        exonic: vtTab === 'EXONIC' ? true : undefined,
        afBelow: afPreset === 'rare' ? 0.01 : afPreset === 'ultra' ? 0.001 : undefined,
        singleton: afPreset === 'singleton' ? true : undefined,
        q: tableSearch.trim() || undefined,
        sort: sortBy,
      }
    );

    const gnomadGeneUrl = gene
      ? `https://gnomad.broadinstitute.org/gene/${gene.ensemblId}?dataset=gnomad_r2_1`
      : `https://gnomad.broadinstitute.org/region/${chr}-${start}-${end}?dataset=gnomad_r2_1`;
    const ensemblGeneUrl = gene
      ? `https://grch37.ensembl.org/Homo_sapiens/Gene/Summary?g=${gene.ensemblId}`
      : `https://grch37.ensembl.org/Homo_sapiens/Location/View?r=${chr}:${start}-${end}`;
    const ucscUrl = `https://genome.ucsc.edu/cgi-bin/hgTracks?db=hg19&position=chr${chr}:${start}-${end}`;

    return (
      <div className="gn-page">
        {/* Gene / Region Header */}
        <div className="gn-section-head">
          <div>
            <h1 className="gn-h1">
              {gene ? (
                <>
                  {gene.symbol} <span className="gn-h1-sub">{gene.fullName}</span>
                </>
              ) : (
                <>
                  Region chr{chr}:{start.toLocaleString()}–{end.toLocaleString()}
                </>
              )}
            </h1>
            <div className="gn-kv-line">
              <span><strong>Genome build:</strong> GRCh37 / hg19</span>
              {gene && <span><strong>Ensembl ID:</strong> <code>{gene.ensemblId}</code></span>}
              <span><strong>Region:</strong> <code>chr{chr}:{start.toLocaleString()}–{end.toLocaleString()}</code> ({((end - start + 1) / 1000).toFixed(1)} kb)</span>
              {gene && <span><strong>Strand:</strong> {gene.strand}</span>}
              <span><strong>Dataset:</strong> 1000G Phase 3 (2,504 samples)</span>
            </div>
          </div>

          <div className="gn-ext-links">
            <span className="gn-ext-label">Compare on official sites:</span>
            <a href={gnomadGeneUrl} target="_blank" rel="noreferrer" className="gn-ext-btn">
              gnomAD v2.1 ↗
            </a>
            <a href={ensemblGeneUrl} target="_blank" rel="noreferrer" className="gn-ext-btn">
              Ensembl ↗
            </a>
            <a href={ucscUrl} target="_blank" rel="noreferrer" className="gn-ext-btn">
              UCSC ↗
            </a>
          </div>
        </div>

        {regionError && <div className="gn-inline-error">{regionError}</div>}

        {/* Clean Summary Strip */}
        {summary && (
          <div className="gn-summary-strip">
            <div className="gn-stat">
              <span className="gn-stat-k">Total Variants</span>
              <span className="gn-stat-v">{summary.totalInRegion.toLocaleString()}</span>
            </div>
            <div className="gn-stat">
              <span className="gn-stat-k">SNVs</span>
              <span className="gn-stat-v">{summary.snpCount.toLocaleString()}</span>
            </div>
            <div className="gn-stat">
              <span className="gn-stat-k">Indels / SVs</span>
              <span className="gn-stat-v">{(summary.indelCount + summary.svCount).toLocaleString()}</span>
            </div>
            <div className="gn-stat">
              <span className="gn-stat-k">Exonic (EX_TARGET)</span>
              <span className="gn-stat-v">{summary.exonicCount.toLocaleString()}</span>
            </div>
            <div className="gn-stat">
              <span className="gn-stat-k">Rare (AF &lt; 1%)</span>
              <span className="gn-stat-v">{summary.rareCount.toLocaleString()}</span>
            </div>
            <div className="gn-stat">
              <span className="gn-stat-k">Singletons (AC = 1)</span>
              <span className="gn-stat-v">{summary.singletonCount.toLocaleString()}</span>
            </div>
          </div>
        )}

        {/* Interactive SVG Variant Lollipop Track */}
        <div className="gn-card">
          <div className="gn-track-head">
            <span className="gn-card-title">Variants across locus (log₁₀ AF — click any dot to inspect variant &amp; 2,504 genotypes)</span>
            <div className="gn-legend">
              <span><i className="gn-dot exonic" /> Exonic</span>
              <span><i className="gn-dot snp" /> SNV</span>
              <span><i className="gn-dot indel" /> Indel</span>
            </div>
          </div>

          <div className="gn-svg-wrap">
            <svg viewBox="0 0 1000 118" className="gn-svg" role="img" aria-label="Variant frequency track">
              {/* Baseline & Y-axis gridlines */}
              <line x1="48" y1="16" x2="988" y2="16" stroke="#eef1f5" strokeWidth="1" />
              <line x1="48" y1="54" x2="988" y2="54" stroke="#eef1f5" strokeWidth="1" />
              <line x1="48" y1="92" x2="988" y2="92" stroke="#cbd5e1" strokeWidth="1.5" />
              <text x="42" y="20" textAnchor="end" fontSize="10" fill="#64748b">50%</text>
              <text x="42" y="58" textAnchor="end" fontSize="10" fill="#64748b">1%</text>
              <text x="42" y="95" textAnchor="end" fontSize="10" fill="#64748b">0.02%</text>

              {/* Lollipops */}
              {lollipops.map((pt) => {
                const span = Math.max(1, end - start);
                const x = 48 + ((pt.pos - start) / span) * 940;
                const clampedAf = Math.max(0.0002, Math.min(0.5, pt.af || 0.0002));
                // Map log10(0.0002) = -3.70 to y=90, log10(0.5) = -0.30 to y=16
                const norm = (Math.log10(clampedAf) - Math.log10(0.0002)) / (Math.log10(0.5) - Math.log10(0.0002));
                const y = 90 - Math.max(0, Math.min(1, norm)) * 74;
                const color = pt.exonic ? '#d97706' : pt.vt === 'INDEL' ? '#7c3aed' : '#2563eb';
                return (
                  <g
                    key={pt.variantId}
                    style={{ cursor: 'pointer' }}
                    onMouseEnter={() => setHoveredLollipop(pt)}
                    onMouseLeave={() => setHoveredLollipop(null)}
                    onClick={() => onNavigate(`#/variant/${pt.variantId}`)}
                  >
                    <line x1={x} y1={92} x2={x} y2={y} stroke={color} strokeOpacity="0.35" strokeWidth="1" />
                    <circle cx={x} cy={y} r={pt.exonic ? 4 : 3} fill={color} fillOpacity="0.85" />
                  </g>
                );
              })}

              {/* X-axis coordinate labels */}
              <text x="48" y="110" fontSize="10" fill="#64748b">chr{chr}:{start.toLocaleString()}</text>
              <text x="988" y="110" textAnchor="end" fontSize="10" fill="#64748b">chr{chr}:{end.toLocaleString()}</text>
            </svg>

            {hoveredLollipop && (
              <div className="gn-tooltip">
                <strong>{hoveredLollipop.variantId}</strong>
                {hoveredLollipop.id ? ` (${hoveredLollipop.id})` : ''} • AF: {fmtAf(hoveredLollipop.af)}
                {hoveredLollipop.exonic ? ' • Exonic' : ''}
                {hoveredLollipop.popmax ? ` • PopMax ${hoveredLollipop.popmax.pop} ${(hoveredLollipop.popmax.af * 100).toFixed(2)}%` : ''}
              </div>
            )}
          </div>
        </div>

        {/* Single Clean Filter & Export Row */}
        <div className="gn-toolbar">
          <div className="gn-seg-group" role="group" aria-label="Variant class filter">
            {(
              [
                ['ALL', 'All'],
                ['SNP', 'SNV'],
                ['INDEL', 'Indel'],
                ['EXONIC', 'Exonic'],
              ] as const
            ).map(([k, label]) => (
              <button
                key={k}
                type="button"
                className={`gn-seg-btn ${vtTab === k ? 'active' : ''}`}
                onClick={() => setVtTab(k)}
              >
                {label}
              </button>
            ))}
          </div>

          <select
            className="gn-select"
            value={afPreset}
            onChange={(e) => setAfPreset(e.target.value as typeof afPreset)}
            aria-label="Allele frequency filter"
          >
            <option value="all">All Frequencies</option>
            <option value="rare">Rare (AF &lt; 1%)</option>
            <option value="ultra">Ultra-rare (AF &lt; 0.1%)</option>
            <option value="singleton">Singletons (AC = 1)</option>
          </select>

          <select
            className="gn-select"
            value={sortBy}
            onChange={(e) => setSortBy(e.target.value as typeof sortBy)}
            aria-label="Sort variants"
          >
            <option value="pos">Sort: Position</option>
            <option value="af_desc">Sort: Highest AF</option>
            <option value="ac_desc">Sort: Highest AC</option>
            <option value="dp_desc">Sort: Highest Depth</option>
          </select>

          <input
            type="text"
            className="gn-filter-input"
            value={tableSearch}
            onChange={(e) => setTableSearch(e.target.value)}
            placeholder="Filter table by rsID or position..."
          />

          <a href={csvUrl} download className="gn-btn-secondary">
            Export CSV
          </a>
        </div>

        {/* Clean Variant Table */}
        <div className="gn-card gn-table-card">
          <div className="gn-table-meta">
            <span>
              Showing <strong>{regionData?.returnedCount ?? 0}</strong> of{' '}
              <strong>{(regionData?.totalMatched ?? 0).toLocaleString()}</strong> matching variants
              {regionLoading ? ' (loading...)' : ''}
            </span>
          </div>
          <div className="gn-table-scroll">
            <table className="gn-table">
              <thead>
                <tr>
                  <th>Variant ID</th>
                  <th>Type</th>
                  <th>Filter</th>
                  <th className="num">Allele Count</th>
                  <th className="num">Allele Number</th>
                  <th className="num">Allele Frequency</th>
                  <th>PopMax</th>
                  <th className="num">Depth</th>
                </tr>
              </thead>
              <tbody>
                {(regionData?.variants ?? []).map((v: HybridVariantRow) => {
                  const vid = v.variantId || `${v.contig}-${v.pos}-${v.ref}-${v.alt}`;
                  return (
                    <tr key={vid} onClick={() => onNavigate(`#/variant/${vid}`)}>
                      <td>
                        <a
                          href={`#/variant/${vid}`}
                          className="gn-var-link"
                          onClick={(e) => {
                            e.preventDefault();
                            e.stopPropagation();
                            onNavigate(`#/variant/${vid}`);
                          }}
                        >
                          {vid.length > 26 ? `${vid.slice(0, 24)}…` : vid}
                        </a>
                        {v.id && <div className="gn-rsid-sub">{v.id}</div>}
                      </td>
                      <td>
                        <span className={`gn-badge ${v.vt === 'INDEL' ? 'indel' : 'snv'}`}>
                          {v.vt || 'SNV'}
                        </span>
                        {v.exonic && <span className="gn-badge exonic">Exonic</span>}
                      </td>
                      <td>
                        <span className={`gn-badge ${v.filter === 'PASS' ? 'pass' : 'warn'}`}>
                          {v.filter || 'PASS'}
                        </span>
                      </td>
                      <td className="num mono">{v.ac !== null && v.ac !== undefined ? v.ac.toLocaleString() : '—'}</td>
                      <td className="num mono">{v.an !== null && v.an !== undefined ? v.an.toLocaleString() : '5,008'}</td>
                      <td className="num mono">{fmtAf(v.af)}</td>
                      <td className="mono">
                        {v.popmax ? `${v.popmax.pop} ${(v.popmax.af * 100).toFixed(2)}%` : '—'}
                      </td>
                      <td className="num mono">{v.dp !== null && v.dp !== undefined ? v.dp.toLocaleString() : '—'}</td>
                    </tr>
                  );
                })}
                {!regionLoading && (regionData?.variants.length ?? 0) === 0 && (
                  <tr>
                    <td colSpan={8} className="gn-empty">
                      No variants match the current filters.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>

        {/* Subtle Single-Line Footer Telemetry */}
        {regionData && (
          <div className="gn-footer-tel">
            Loaded directly from <code>1kgp3_chr{chr}.vcf.ozl</code> (zero DB / zero Elasticsearch) in{' '}
            <strong>{formatMs(regionWallMs)}</strong> • <strong>{formatBytes(regionWireBytes)}</strong> transferred •{' '}
            {regionData.telemetry.originBytes === 0
              ? '0 B origin (warm LRU cache)'
              : `${formatBytes(regionData.telemetry.originBytes)} origin Range read`}
            {' • '}
            <a
              href="#/benchmarks"
              className="gn-link"
              onClick={(e) => {
                e.preventDefault();
                onNavigate('#/benchmarks');
              }}
            >
              Compare live speed vs bgzip+tabix &rarr;
            </a>
          </div>
        )}
      </div>
    );
  }

  // =========================================================================
  // SCREEN C: CLEAN gnomAD-STYLE VARIANT PAGE (+ 2,504-SAMPLE GENOTYPES)
  // =========================================================================
  const v = variantData?.variant;
  const gtSum = variantData?.summary;
  const gnomadVarUrl = v
    ? `https://gnomad.broadinstitute.org/variant/${v.variantId}?dataset=gnomad_r2_1`
    : 'https://gnomad.broadinstitute.org';
  const ensemblVarUrl = v?.id
    ? `https://grch37.ensembl.org/Homo_sapiens/Variation/Explore?v=${v.id}`
    : v
    ? `https://grch37.ensembl.org/Homo_sapiens/Location/View?r=${v.contig}:${v.pos - 50}-${v.pos + 50}`
    : 'https://grch37.ensembl.org';
  const dbsnpUrl = v?.id ? `https://www.ncbi.nlm.nih.gov/snp/${v.id}` : null;

  const filteredCarriers = (variantData?.carriers ?? []).filter((c) =>
    carrierFilter.trim() ? c.sample.toLowerCase().includes(carrierFilter.trim().toLowerCase()) : true
  );

  return (
    <div className="gn-page">
      <div className="gn-breadcrumb">
        {variantData?.gene ? (
          <a
            href={`#/gene/${variantData.gene.symbol}`}
            className="gn-link"
            onClick={(e) => {
              e.preventDefault();
              onNavigate(`#/gene/${variantData.gene!.symbol}`);
            }}
          >
            &larr; Back to {variantData.gene.symbol}
          </a>
        ) : (
          <a
            href="#/"
            className="gn-link"
            onClick={(e) => {
              e.preventDefault();
              onNavigate('#/');
            }}
          >
            &larr; Back to Search
          </a>
        )}
      </div>

      {variantLoading && <div className="gn-loading">Loading variant &amp; 2,504-sample genotypes from .vcf.ozl...</div>}
      {variantError && <div className="gn-inline-error">{variantError}</div>}

      {v && gtSum && (
        <>
          <div className="gn-section-head">
            <div>
              <h1 className="gn-h1">
                {v.variantId} {v.id && <span className="gn-h1-sub">{v.id}</span>}
              </h1>
              <div className="gn-kv-line">
                <span><strong>Position:</strong> chr{v.contig}:{v.pos.toLocaleString()}</span>
                <span><strong>Alleles:</strong> <code>{v.ref} &rarr; {v.alt}</code></span>
                {variantData.gene && (
                  <span>
                    <strong>Gene:</strong>{' '}
                    <a
                      href={`#/gene/${variantData.gene.symbol}`}
                      className="gn-link"
                      onClick={(e) => {
                        e.preventDefault();
                        onNavigate(`#/gene/${variantData.gene!.symbol}`);
                      }}
                    >
                      {variantData.gene.symbol}
                    </a>
                  </span>
                )}
                {v.exonic && <span className="gn-badge exonic">Exonic (EX_TARGET)</span>}
              </div>
            </div>

            <div className="gn-ext-links">
              <span className="gn-ext-label">Compare exact variant:</span>
              <a href={gnomadVarUrl} target="_blank" rel="noreferrer" className="gn-ext-btn">
                gnomAD v2.1 ↗
              </a>
              <a href={ensemblVarUrl} target="_blank" rel="noreferrer" className="gn-ext-btn">
                Ensembl ↗
              </a>
              {dbsnpUrl && (
                <a href={dbsnpUrl} target="_blank" rel="noreferrer" className="gn-ext-btn">
                  dbSNP ↗
                </a>
              )}
            </div>
          </div>

          {/* 2-Column Clean Summary: Variant Metrics | 2,504-Sample Genotypes */}
          <div className="gn-two-col">
            <div className="gn-card">
              <h2 className="gn-h2">Variant Summary</h2>
              <dl className="gn-dl">
                <div><dt>Filter</dt><dd><span className={`gn-badge ${v.filter === 'PASS' ? 'pass' : 'warn'}`}>{v.filter}</span></dd></div>
                <div><dt>Allele Count (AC)</dt><dd className="mono">{v.ac !== null && v.ac !== undefined ? v.ac.toLocaleString() : '—'}</dd></div>
                <div><dt>Allele Number (AN)</dt><dd className="mono">{v.an !== null && v.an !== undefined ? v.an.toLocaleString() : '5,008'}</dd></div>
                <div><dt>Allele Frequency (AF)</dt><dd className="mono"><strong>{fmtAf(v.af)}</strong></dd></div>
                <div><dt>Variant Class</dt><dd>{v.vt || 'SNP'}</dd></div>
                <div><dt>Total Read Depth (DP)</dt><dd className="mono">{v.dp !== null && v.dp !== undefined ? v.dp.toLocaleString() : '—'}</dd></div>
                <div><dt>Ancestral Allele</dt><dd className="mono">{v.aa || '—'}</dd></div>
              </dl>
            </div>

            <div className="gn-card">
              <div className="gn-card-row">
                <h2 className="gn-h2">2,504-Sample Genotypes</h2>
                <span className="gn-pill-note">Direct from .vcf.ozl Streams 5 &amp; 7</span>
              </div>
              <div className="gn-gt-grid">
                <div className="gn-gt-box">
                  <span className="gn-stat-k">0|0 Hom-Ref</span>
                  <span className="gn-stat-v">{gtSum.homRef.toLocaleString()}</span>
                </div>
                <div className="gn-gt-box">
                  <span className="gn-stat-k">0|1 / 1|0 Het</span>
                  <span className="gn-stat-v">{gtSum.het.toLocaleString()}</span>
                </div>
                <div className="gn-gt-box">
                  <span className="gn-stat-k">1|1 Hom-Alt</span>
                  <span className="gn-stat-v">{gtSum.homAlt.toLocaleString()}</span>
                </div>
                <div className="gn-gt-box">
                  <span className="gn-stat-k">Exact GT AF</span>
                  <span className="gn-stat-v">{fmtAf(gtSum.gtAf)}</span>
                </div>
              </div>

              {variantData.carriers.length > 0 && (
                <div className="gn-carriers">
                  <div className="gn-carrier-head">
                    <span>Phased Alt-Allele Carriers (showing {filteredCarriers.length})</span>
                    <input
                      type="text"
                      className="gn-mini-input"
                      value={carrierFilter}
                      onChange={(e) => setCarrierFilter(e.target.value)}
                      placeholder="Filter sample ID..."
                    />
                  </div>
                  <div className="gn-carrier-list">
                    {filteredCarriers.slice(0, 18).map((c) => (
                      <span key={c.sample} className="gn-carrier-tag">
                        {c.sample} <strong>{c.gt}</strong>
                      </span>
                    ))}
                  </div>
                </div>
              )}
            </div>
          </div>

          {/* 5-Ancestry Genetic Population Frequencies Table (gnomAD style) */}
          <div className="gn-card">
            <h2 className="gn-h2">Genetic Ancestry Group Frequencies (1000 Genomes Phase 3)</h2>
            <table className="gn-table">
              <thead>
                <tr>
                  <th>Genetic Ancestry Group</th>
                  <th className="num">Allele Frequency</th>
                  <th style={{ width: '42%' }}>Relative Frequency</th>
                </tr>
              </thead>
              <tbody>
                {POP_META.map((pm) => {
                  const pAf = v.pops ? v.pops[pm.key] : null;
                  const maxPop = Math.max(0.01, v.popmax?.af ?? 0.01, v.af ?? 0.01);
                  const pct = pAf !== null ? Math.min(100, (pAf / maxPop) * 100) : 0;
                  return (
                    <tr key={pm.key} style={{ cursor: 'default' }}>
                      <td>{pm.label}</td>
                      <td className="num mono">{pAf !== null ? `${fmtAf(pAf)} (${(pAf * 100).toFixed(2)}%)` : '—'}</td>
                      <td>
                        <div className="gn-pop-track">
                          <div className="gn-pop-fill" style={{ width: `${pct}%` }} />
                        </div>
                      </td>
                    </tr>
                  );
                })}
                <tr className="gn-total-row" style={{ cursor: 'default' }}>
                  <td><strong>Total (2,504 samples)</strong></td>
                  <td className="num mono"><strong>{v.af !== null ? `${fmtAf(v.af)} (${(v.af * 100).toFixed(2)}%)` : '—'}</strong></td>
                  <td />
                </tr>
              </tbody>
            </table>
          </div>

          {/* Collapsible Raw VCF INFO & Zero-DB Telemetry */}
          <details className="gn-details">
            <summary>Raw VCF INFO &amp; Zero-DB Query Telemetry ({formatMs(variantWallMs)} • {formatBytes(variantWireBytes)})</summary>
            <div className="gn-details-body">
              <div className="gn-kv-line" style={{ marginBottom: 8 }}>
                <span><strong>Substrate:</strong> {variantData.substrate}</span>
                <span><strong>Origin Read:</strong> {variantData.telemetry.originBytes === 0 ? '0 B (warm LRU cache)' : formatBytes(variantData.telemetry.originBytes)}</span>
                <span><strong>Decode:</strong> {formatMs(variantData.telemetry.decodeMs)}</span>
              </div>
              {v.info && <pre className="gn-info-pre">{v.info}</pre>}
            </div>
          </details>
        </>
      )}
    </div>
  );
}
