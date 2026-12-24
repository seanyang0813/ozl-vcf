import { useEffect, useMemo, useRef, useState } from 'react';
import { OzlVcfReader } from '@ozl/vcf';
import type { QueryTelemetry, VariantColumnarBatch, VariantRecord } from '@ozl/vcf';
import { TabixVcfClient, type TabixVariantRow } from '../lib/tabixClient';
import { TelemetryBar, formatBytes, formatMs } from '../components/TelemetryBar';
import { DensityCanvas } from '../components/DensityCanvas';
import { GenotypeDrawer, type SelectedVariantInfo } from '../components/GenotypeDrawer';
import { DevDrawer } from '../components/DevDrawer';

type PresetId = 'brca1' | 'rare5mb' | 'rs1799950' | 'gt50kb';

function getDataBaseUrl(): string {
  const params = new URLSearchParams(window.location.search);
  const override = params.get('dataUrl');
  if (override) return override.replace(/\/$/, '');
  const envUrl = import.meta.env.VITE_DATA_BASE_URL as string | undefined;
  if (envUrl) return envUrl.replace(/\/$/, '');
  return `${window.location.origin}/data`;
}

const MAX_RENDER_ROWS = 200;

export function VcfXRayClassic() {
  const dataBaseUrl = useMemo(() => getDataBaseUrl(), []);
  const ozlReaderRef = useRef<OzlVcfReader | null>(null);
  const tabixClientRef = useRef<TabixVcfClient | null>(null);

  const [ready, setReady] = useState(false);
  const [initError, setInitError] = useState<string | null>(null);
  const [bgzipFileSize, setBgzipFileSize] = useState(0);
  const [ozlFileSize, setOzlFileSize] = useState(0);
  const [sampleNames, setSampleNames] = useState<string[]>([]);

  const [activePreset, setActivePreset] = useState<PresetId | null>(null);
  const [rsidInput, setRsidInput] = useState('rs1799950');
  const [regionBounds, setRegionBounds] = useState<{ start: number; end: number }>({
    start: 41196312,
    end: 42196312,
  });

  // Left pane (bgzip + tabix)
  const [bgzipLoading, setBgzipLoading] = useState(false);
  const [bgzipUnsupported, setBgzipUnsupported] = useState(false);
  const [bgzipRows, setBgzipRows] = useState<TabixVariantRow[]>([]);
  const [bgzipTotalScanned, setBgzipTotalScanned] = useState(0);
  const [bgzipTelemetry, setBgzipTelemetry] = useState<QueryTelemetry | null>(null);
  const [bgzipError, setBgzipError] = useState<string | null>(null);

  // Right pane (@ozl/vcf)
  const [ozlLoading, setOzlLoading] = useState(false);
  const [ozlBatch, setOzlBatch] = useState<VariantColumnarBatch | null>(null);
  const [ozlFilteredIndices, setOzlFilteredIndices] = useState<number[] | null>(null);
  const [ozlSearchHit, setOzlSearchHit] = useState<VariantRecord | null>(null);
  const [ozlSearchDone, setOzlSearchDone] = useState(false);
  const [ozlTelemetry, setOzlTelemetry] = useState<QueryTelemetry | null>(null);
  const [ozlError, setOzlError] = useState<string | null>(null);
  const [ozlStreamsLabel, setOzlStreamsLabel] = useState('Streams 0..3');

  // Genotype drawer
  const [selectedVariant, setSelectedVariant] = useState<SelectedVariantInfo | null>(null);
  const [gtLoading, setGtLoading] = useState(false);
  const [gtData, setGtData] = useState<Uint8Array | null>(null);
  const [gtTelemetry, setGtTelemetry] = useState<QueryTelemetry | null>(null);

  // Dev drawer
  const [showDevDrawer, setShowDevDrawer] = useState(false);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const wasmUrl = `${import.meta.env.BASE_URL}ozl_dec.wasm`;
        const tabix = new TabixVcfClient(
          `${dataBaseUrl}/chr17.vcf.gz`,
          `${dataBaseUrl}/chr17.vcf.gz.tbi`
        );
        const [ozlReader, gzSize] = await Promise.all([
          OzlVcfReader.open(`${dataBaseUrl}/chr17.vcf.ozl`, { wasmUrl, cacheMode: 'no-store' }),
          tabix.init(),
        ]);
        if (cancelled) return;
        ozlReaderRef.current = ozlReader;
        tabixClientRef.current = tabix;
        setOzlFileSize(ozlReader.fileSize);
        setBgzipFileSize(gzSize);
        setSampleNames(ozlReader.header.sample_names);
        setReady(true);
      } catch (err) {
        if (!cancelled) {
          setInitError(err instanceof Error ? err.message : String(err));
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [dataBaseUrl]);

  const runRegionPreset = async (
    preset: PresetId,
    start: number,
    end: number,
    options: {
      streams: Array<'pos' | 'alleles' | 'qual' | 'af' | 'id' | 'gt'>;
      streamsLabel: string;
      afBelow?: number;
    }
  ) => {
    const ozl = ozlReaderRef.current;
    const tabix = tabixClientRef.current;
    if (!ozl || !tabix) return;

    setActivePreset(preset);
    setRegionBounds({ start, end });
    setBgzipUnsupported(false);
    setOzlSearchHit(null);
    setOzlSearchDone(false);
    setOzlStreamsLabel(options.streamsLabel);
    setBgzipError(null);
    setOzlError(null);
    setBgzipLoading(true);
    setOzlLoading(true);

    // Run both in parallel so the user sees @ozl/vcf finish almost instantaneously while bgzip streams!
    const ozlPromise = (async () => {
      try {
        const res = await ozl.queryRegion(start, end, options.streams);
        let filtered: number[] | null = null;
        if (options.afBelow !== undefined && res.variants.af) {
          const idxs: number[] = [];
          const afArr = res.variants.af;
          for (let i = 0; i < res.variants.count; i++) {
            if (afArr[i] < options.afBelow) idxs.push(i);
          }
          filtered = idxs;
        }
        setOzlBatch(res.variants);
        setOzlFilteredIndices(filtered);
        setOzlTelemetry(res.telemetry);
      } catch (err) {
        setOzlError(err instanceof Error ? err.message : String(err));
      } finally {
        setOzlLoading(false);
      }
    })();

    const bgzipPromise = (async () => {
      try {
        const res = await tabix.queryRegion('17', start, end, {
          afBelow: options.afBelow,
        });
        setBgzipRows(res.variants);
        setBgzipTotalScanned(res.totalScanned);
        setBgzipTelemetry(res.telemetry);
      } catch (err) {
        setBgzipError(err instanceof Error ? err.message : String(err));
      } finally {
        setBgzipLoading(false);
      }
    })();

    await Promise.all([ozlPromise, bgzipPromise]);
  };

  const runRsIdSearch = async (queryId: string) => {
    const ozl = ozlReaderRef.current;
    if (!ozl) return;
    const trimmed = queryId.trim();
    if (!trimmed) return;

    setActivePreset('rs1799950');
    setBgzipUnsupported(true);
    setBgzipLoading(false);
    setBgzipRows([]);
    setBgzipTelemetry(null);
    setBgzipError(null);

    setOzlLoading(true);
    setOzlError(null);
    setOzlBatch(null);
    setOzlFilteredIndices(null);
    setOzlStreamsLabel('Bloom + Stream 4 + Streams 0..3');

    try {
      const res = await ozl.searchRsId(trimmed);
      setOzlSearchHit(res.variant);
      setOzlSearchDone(true);
      setOzlTelemetry(res.telemetry);
    } catch (err) {
      setOzlError(err instanceof Error ? err.message : String(err));
    } finally {
      setOzlLoading(false);
    }
  };

  const inspectGenotypes = async (info: SelectedVariantInfo) => {
    const ozl = ozlReaderRef.current;
    if (!ozl) return;
    setSelectedVariant(info);
    setGtLoading(true);
    setGtData(null);
    setGtTelemetry(null);
    try {
      const res = await ozl.getGenotypes(info.pos);
      setGtData(res.gt);
      setGtTelemetry(res.telemetry);
    } catch (err) {
      console.error('getGenotypes failed:', err);
    } finally {
      setGtLoading(false);
    }
  };

  // Auto-run Preset 1 (BRCA1 1 Mb) once initialized
  useEffect(() => {
    if (ready && activePreset === null) {
      void runRegionPreset('brca1', 41196312, 42196312, {
        streams: ['pos', 'alleles', 'qual', 'af'],
        streamsLabel: 'Streams 0..3 (coalesced)',
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready]);

  const ozlDisplayIndices = useMemo(() => {
    if (!ozlBatch) return [];
    if (ozlFilteredIndices) return ozlFilteredIndices.slice(0, MAX_RENDER_ROWS);
    const n = Math.min(ozlBatch.count, MAX_RENDER_ROWS);
    const arr = new Array<number>(n);
    for (let i = 0; i < n; i++) arr[i] = i;
    return arr;
  }, [ozlBatch, ozlFilteredIndices]);

  const ozlPositionsForDensity = useMemo(() => {
    if (!ozlBatch) return [] as number[];
    if (!ozlFilteredIndices) return ozlBatch.pos;
    const arr = new Uint32Array(ozlFilteredIndices.length);
    for (let i = 0; i < ozlFilteredIndices.length; i++) {
      arr[i] = ozlBatch.pos[ozlFilteredIndices[i]];
    }
    return arr;
  }, [ozlBatch, ozlFilteredIndices]);

  const bgzipPositionsForDensity = useMemo(
    () => bgzipRows.map((r) => r.pos),
    [bgzipRows]
  );

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand">
          <span className="brand-badge">OZL-VCF</span>
          <div>
            <h1>VCF X-Ray</h1>
            <div className="brand-sub">
              1000 Genomes Phase 3 chr17 · 2,504 samples · 2.33M variants · Zero-backend HTTP Range
            </div>
          </div>
        </div>
        <div className="topbar-actions">
          <button className="btn btn-primary" onClick={() => setShowDevDrawer(true)}>
            {'</>'} Dev Drawer &amp; IGV/JBrowse Adapter
          </button>
        </div>
      </header>

      <div className="controls-bar">
        <div className="presets">
          <span className="preset-label">Presets</span>
          <button
            className={`btn ${activePreset === 'brca1' ? 'btn-active' : ''}`}
            disabled={!ready}
            onClick={() =>
              runRegionPreset('brca1', 41196312, 42196312, {
                streams: ['pos', 'alleles', 'qual', 'af'],
                streamsLabel: 'Streams 0..3 (coalesced)',
              })
            }
          >
            1. Pan BRCA1 (1 Mb, site/AF)
          </button>
          <button
            className={`btn ${activePreset === 'rare5mb' ? 'btn-active' : ''}`}
            disabled={!ready}
            onClick={() =>
              runRegionPreset('rare5mb', 40000000, 45000000, {
                streams: ['pos', 'af'],
                streamsLabel: 'Streams 0 + 3 (pos+af only)',
                afBelow: 0.001,
              })
            }
          >
            2. Rare Variant Triage (AF &lt; 0.001, 5 Mb)
          </button>
          <button
            className={`btn ${activePreset === 'rs1799950' ? 'btn-active' : ''}`}
            disabled={!ready}
            onClick={() => {
              setRsidInput('rs1799950');
              void runRsIdSearch('rs1799950');
            }}
          >
            3. Search rs1799950 (no coords)
          </button>
          <button
            className={`btn ${activePreset === 'gt50kb' ? 'btn-active' : ''}`}
            disabled={!ready}
            onClick={() =>
              runRegionPreset('gt50kb', 41196312, 41246312, {
                streams: ['pos', 'alleles', 'qual', 'af', 'gt'],
                streamsLabel: 'Streams 0..3 + 5 (Full GT)',
              })
            }
          >
            4. BRCA1 50 kb Full Genotypes
          </button>
        </div>

        <form
          className="search-form"
          onSubmit={(e) => {
            e.preventDefault();
            void runRsIdSearch(rsidInput);
          }}
        >
          <input
            className="input"
            value={rsidInput}
            onChange={(e) => setRsidInput(e.target.value)}
            placeholder="rsID (e.g. rs1799950)"
            aria-label="Search by rsID"
          />
          <button className="btn btn-primary" type="submit" disabled={!ready}>
            Bloom Search
          </button>
        </form>
      </div>

      {initError && (
        <div className="unsupported-box" role="alert">
          <h3>Initialization Error</h3>
          <p>{initError}</p>
        </div>
      )}

      <TelemetryBar
        bgzipTelemetry={bgzipTelemetry}
        ozlTelemetry={ozlTelemetry}
        bgzipUnsupported={bgzipUnsupported}
        bgzipFileSize={bgzipFileSize}
        ozlFileSize={ozlFileSize}
      />

      <main className="split-grid">
        {/* LEFT PANE: bgzip + tabix */}
        <section className="pane" aria-label="bgzip + tabix pane">
          <div className="pane-header">
            <div className="pane-title">
              <span className="dot dot-bgzip" />
              bgzip + tabix (@gmod/tabix)
            </div>
            <div className="pane-meta">
              {bgzipLoading
                ? 'Streaming BGZF blocks…'
                : bgzipUnsupported
                  ? 'Coordinate-only index'
                  : bgzipTelemetry
                    ? `${formatBytes(bgzipTelemetry.bytesTransferred)} · ${formatMs(
                        bgzipTelemetry.fetchMs + bgzipTelemetry.decodeMs
                      )}`
                    : 'Ready'}
            </div>
          </div>

          {bgzipUnsupported ? (
            <div className="unsupported-box">
              <h3>Unsupported in bgzip + tabix</h3>
              <p>
                Tabix (<code>.tbi</code>) indexes genomic coordinates only (<code>CHROM:POS</code>).
                Searching for <code>{rsidInput}</code> without coordinates requires downloading and
                inflating the entire <strong>{formatBytes(bgzipFileSize)}</strong> file (24 GB
                uncompressed).
              </p>
            </div>
          ) : bgzipError ? (
            <div className="unsupported-box" role="alert">
              <h3>Tabix Error</h3>
              <p>{bgzipError}</p>
            </div>
          ) : (
            <>
              <DensityCanvas
                positions={bgzipPositionsForDensity}
                start={regionBounds.start}
                end={regionBounds.end}
                color="#f59e0b"
              />
              <div className="table-wrap">
                {bgzipLoading ? (
                  <div className="empty-state">
                    Inflating multi-sample BGZF blocks (includes all 2,504 genotypes per line)…
                  </div>
                ) : (
                  <table>
                    <thead>
                      <tr>
                        <th>POS</th>
                        <th>ID</th>
                        <th>REF&gt;ALT</th>
                        <th>AF</th>
                        <th>FILTER</th>
                      </tr>
                    </thead>
                    <tbody>
                      {bgzipRows.slice(0, MAX_RENDER_ROWS).map((row) => (
                        <tr key={`${row.pos}-${row.ref}-${row.alt}`}>
                          <td>{row.pos.toLocaleString()}</td>
                          <td>{row.id}</td>
                          <td>
                            {row.ref}&gt;{row.alt}
                          </td>
                          <td>
                            {Number.isNaN(row.af) ? '.' : row.af.toFixed(5)}
                            {row.af < 0.001 && <span className="badge-rare">RARE</span>}
                          </td>
                          <td>
                            <span className="badge-pass">{row.filterPass ? 'PASS' : 'FAIL'}</span>
                          </td>
                        </tr>
                      ))}
                      {bgzipRows.length === 0 && (
                        <tr>
                          <td colSpan={5} className="empty-state">
                            No variants loaded
                          </td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                )}
              </div>
              {bgzipRows.length > MAX_RENDER_ROWS && (
                <div className="pane-header" style={{ borderTop: '1px solid var(--border)', borderBottom: 0 }}>
                  <span className="pane-meta">
                    Showing first {MAX_RENDER_ROWS} of {bgzipRows.length.toLocaleString()} matches
                    (scanned {bgzipTotalScanned.toLocaleString()} VCF lines)
                  </span>
                </div>
              )}
            </>
          )}
        </section>

        {/* RIGHT PANE: @ozl/vcf */}
        <section className="pane" aria-label="@ozl/vcf pane">
          <div className="pane-header">
            <div className="pane-title">
              <span className="dot dot-ozl" />
              @ozl/vcf (OpenZL WASM)
            </div>
            <div className="pane-meta">
              {ozlLoading
                ? 'Fetching coalesced Range…'
                : ozlTelemetry
                  ? `${ozlStreamsLabel} · ${formatBytes(ozlTelemetry.bytesTransferred)} · ${formatMs(
                      ozlTelemetry.fetchMs + ozlTelemetry.decodeMs
                    )}`
                  : 'Ready'}
            </div>
          </div>

          {ozlError ? (
            <div className="unsupported-box" role="alert">
              <h3>@ozl/vcf Error</h3>
              <p>{ozlError}</p>
            </div>
          ) : ozlSearchDone ? (
            <div style={{ padding: 20 }}>
              {ozlSearchHit ? (
                <div
                  style={{
                    background: 'var(--bg)',
                    border: '1px solid rgba(34, 211, 238, 0.45)',
                    borderRadius: 10,
                    padding: 18,
                  }}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <div>
                      <div style={{ color: 'var(--accent-ozl)', fontWeight: 700, fontSize: 16, fontFamily: 'var(--mono)' }}>
                        {ozlSearchHit.id}
                      </div>
                      <div style={{ color: 'var(--muted)', fontSize: 12, marginTop: 2 }}>
                        Found via Split-Block Bloom Filter + Stream 4 Range Fetch
                      </div>
                    </div>
                    <button
                      className="btn btn-primary"
                      onClick={() =>
                        inspectGenotypes({
                          contig: ozlSearchHit.contig,
                          pos: ozlSearchHit.pos,
                          id: ozlSearchHit.id,
                          ref: ozlSearchHit.ref,
                          alt: ozlSearchHit.alt,
                          af: ozlSearchHit.af,
                          qual: ozlSearchHit.qual,
                        })
                      }
                    >
                      Inspect 2,504 Genotypes (Stream 5)
                    </button>
                  </div>
                  <table style={{ marginTop: 14 }}>
                    <tbody>
                      <tr>
                        <td style={{ color: 'var(--muted)' }}>Genomic Position</td>
                        <td>
                          <strong>
                            chr{ozlSearchHit.contig}:{ozlSearchHit.pos.toLocaleString()}
                          </strong>
                        </td>
                      </tr>
                      <tr>
                        <td style={{ color: 'var(--muted)' }}>Alleles (REF &gt; ALT)</td>
                        <td>
                          {ozlSearchHit.ref} &gt; {ozlSearchHit.alt} ({ozlSearchHit.alleleCount} alleles)
                        </td>
                      </tr>
                      <tr>
                        <td style={{ color: 'var(--muted)' }}>Allele Frequency (INFO/AF)</td>
                        <td>{ozlSearchHit.af.toFixed(6)}</td>
                      </tr>
                      <tr>
                        <td style={{ color: 'var(--muted)' }}>QUAL / FILTER</td>
                        <td>
                          {Number.isNaN(ozlSearchHit.qual) ? '.' : ozlSearchHit.qual} /{' '}
                          <span className="badge-pass">{ozlSearchHit.filterPass ? 'PASS' : 'FAIL'}</span>
                        </td>
                      </tr>
                    </tbody>
                  </table>
                </div>
              ) : (
                <div className="empty-state">
                  No variant found matching <code>{rsidInput}</code> on chr17.
                </div>
              )}
            </div>
          ) : (
            <>
              <DensityCanvas
                positions={ozlPositionsForDensity}
                start={regionBounds.start}
                end={regionBounds.end}
                color="#22d3ee"
              />
              <div className="table-wrap">
                {ozlLoading ? (
                  <div className="empty-state">Decoding OpenZL frames in WASM…</div>
                ) : (
                  <table>
                    <thead>
                      <tr>
                        <th>POS</th>
                        <th>REF&gt;ALT</th>
                        <th>AF</th>
                        <th>FILTER</th>
                        <th>GENOTYPES</th>
                      </tr>
                    </thead>
                    <tbody>
                      {ozlBatch &&
                        ozlDisplayIndices.map((idx) => {
                          const pos = ozlBatch.pos[idx];
                          const ref = ozlBatch.ref?.[idx];
                          const alt = ozlBatch.alt?.[idx];
                          const af = ozlBatch.af?.[idx];
                          const pass = ozlBatch.filterPass ? ozlBatch.filterPass[idx] === 1 : true;
                          return (
                            <tr
                              key={`${pos}-${idx}`}
                              className={`clickable ${selectedVariant?.pos === pos ? 'selected' : ''}`}
                              onClick={() =>
                                inspectGenotypes({
                                  contig: ozlBatch.contig,
                                  pos,
                                  ref,
                                  alt,
                                  af,
                                  qual: ozlBatch.qual?.[idx],
                                })
                              }
                            >
                              <td>{pos.toLocaleString()}</td>
                              <td>{ref && alt ? `${ref}>${alt}` : '(skipped)'}</td>
                              <td>
                                {af === undefined || Number.isNaN(af) ? '.' : af.toFixed(5)}
                                {af !== undefined && af < 0.001 && (
                                  <span className="badge-rare">RARE</span>
                                )}
                              </td>
                              <td>
                                <span className="badge-pass">{pass ? 'PASS' : 'FAIL'}</span>
                              </td>
                              <td style={{ color: 'var(--accent-ozl)' }}>Inspect 2,504 →</td>
                            </tr>
                          );
                        })}
                      {(!ozlBatch || ozlDisplayIndices.length === 0) && (
                        <tr>
                          <td colSpan={5} className="empty-state">
                            No variants loaded
                          </td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                )}
              </div>
              {ozlBatch && (
                <div className="pane-header" style={{ borderTop: '1px solid var(--border)', borderBottom: 0 }}>
                  <span className="pane-meta">
                    Click any row to lazily fetch Stream 5 (2,504 genotypes) ·{' '}
                    {(ozlFilteredIndices ? ozlFilteredIndices.length : ozlBatch.count).toLocaleString()} matching
                    variants
                  </span>
                </div>
              )}
            </>
          )}
        </section>
      </main>

      {selectedVariant && (
        <GenotypeDrawer
          variant={selectedVariant}
          sampleNames={sampleNames}
          gt={gtData}
          telemetry={gtTelemetry}
          loading={gtLoading}
          onClose={() => setSelectedVariant(null)}
        />
      )}

      {showDevDrawer && (
        <DevDrawer dataBaseUrl={dataBaseUrl} onClose={() => setShowDevDrawer(false)} />
      )}
    </div>
  );
}
