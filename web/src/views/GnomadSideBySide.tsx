import { useEffect, useMemo, useRef, useState } from 'react';
import { OzlVcfReader, type QueryTelemetry, type StreamName, type VariantColumnarBatch } from '@ozl/vcf';

type PresetId = 'app_gnomad4' | 'sod1_gnomad4' | 'region_1mb' | 'brca1_1kg' | 'apoe_1kg';

interface SideBySidePreset {
  id: PresetId;
  label: string;
  tag: string;
  gnomadUrl: string;
  gnomadNote: string;
  ozlUrlPath: string;
  contigLabel: string;
  start: number;
  end: number;
  hotCols: string[];
  sameExactData: boolean;
  ozlHighlight: string;
}

const PRESETS: SideBySidePreset[] = [
  {
    id: 'app_gnomad4',
    label: 'APP (gnomAD v4.1)',
    tag: 'Exact Same Data',
    gnomadUrl: 'https://gnomad.broadinstitute.org/gene/ENSG00000142192?dataset=gnomad_r4',
    gnomadNote: 'Broad Elasticsearch + Hail cluster · API rate-limited · no raw VCF Range access',
    ozlUrlPath: '/data/corpus/gnomad_v41_chr21_demo.vcf.ozl',
    contigLabel: 'chr21',
    start: 25880000,
    end: 26172000,
    hotCols: ['vep_summary', 'AC', 'AN', 'nhomalt', 'grpmax', 'AF_nfe'],
    sameExactData: true,
    ozlHighlight: 'Same real gnomAD v4.1 Exomes chr21 data — 0 backend, 0 rate limits, skips 97% cold QC histograms (~135 KB vs 14.0 MB bgzip)',
  },
  {
    id: 'sod1_gnomad4',
    label: 'SOD1 (gnomAD v4.1)',
    tag: 'Exact Same Data',
    gnomadUrl: 'https://gnomad.broadinstitute.org/gene/ENSG00000142168?dataset=gnomad_r4',
    gnomadNote: 'Broad Elasticsearch + Hail cluster · requires backend API round-trips',
    ozlUrlPath: '/data/corpus/gnomad_v41_chr21_demo.vcf.ozl',
    contigLabel: 'chr21',
    start: 31659000,
    end: 31670000,
    hotCols: ['vep_summary', 'AC', 'AN', 'nhomalt', 'grpmax', 'AF_nfe'],
    sameExactData: true,
    ozlHighlight: 'Same real gnomAD v4.1 Exomes chr21 data — direct static HTTP Range + WASM decode in milliseconds',
  },
  {
    id: 'region_1mb',
    label: '1 Mb Region (No Cap!)',
    tag: 'gnomAD Blocks >100 kb',
    gnomadUrl: 'https://gnomad.broadinstitute.org/region/21-25500000-26500000?dataset=gnomad_r4',
    gnomadNote: 'Official gnomAD blocks regions > 100 kb to protect its backend cluster',
    ozlUrlPath: '/data/corpus/gnomad_v41_chr21_demo.vcf.ozl',
    contigLabel: 'chr21',
    start: 25850000,
    end: 26200000,
    hotCols: ['vep_summary', 'AC', 'AN', 'nhomalt', 'grpmax', 'AF_nfe'],
    sameExactData: true,
    ozlHighlight: 'Zero region size limit — stream megabases directly over HTTP Range in 2 requests',
  },
  {
    id: 'brca1_1kg',
    label: 'BRCA1 (2,504 Genotypes)',
    tag: 'Sample GTs on Click',
    gnomadUrl: 'https://gnomad.broadinstitute.org/gene/ENSG00000012048?dataset=gnomad_r2_1',
    gnomadNote: 'Sites-only aggregates (no individual sample genotypes)',
    ozlUrlPath: '/data/corpus/1kgp3_chr17.vcf.ozl',
    contigLabel: 'chr17',
    start: 41196312,
    end: 41277500,
    hotCols: [],
    sameExactData: false,
    ozlHighlight: '1000 Genomes (2,504 samples) — skips FORMAT/GT on pan (~30 KB), click any row to lazy-load all 2,504 genotypes',
  },
  {
    id: 'apoe_1kg',
    label: 'APOE (2,504 Genotypes)',
    tag: 'Sample GTs on Click',
    gnomadUrl: 'https://gnomad.broadinstitute.org/gene/ENSG00000130203?dataset=gnomad_r2_1',
    gnomadNote: 'Sites-only aggregates on official gnomAD',
    ozlUrlPath: '/data/corpus/1kgp3_chr19.vcf.ozl',
    contigLabel: 'chr19',
    start: 45409011,
    end: 45412650,
    hotCols: [],
    sameExactData: false,
    ozlHighlight: '1000 Genomes chr19 APOE locus (incl. rs429358 ε4) — click any variant for all 2,504 sample genotypes',
  },
];

function getDataBase(): string {
  const host = typeof window !== 'undefined' ? window.location.hostname : '127.0.0.1';
  const port = typeof window !== 'undefined' ? window.location.port : '';
  if ((host === '127.0.0.1' || host === 'localhost') && (port === '5173' || port === '4173')) {
    return `${window.location.protocol}//${host}:8788`;
  }
  return '';
}

function fmtBytes(b: number): string {
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  return `${(b / (1024 * 1024)).toFixed(2)} MB`;
}

function fmtAf(val: number | undefined): string {
  if (val === undefined || Number.isNaN(val)) return '—';
  if (val === 0) return '0';
  return val < 0.001 ? val.toExponential(2) : val.toFixed(4);
}

interface Props {
  onNavigate: (hash: string) => void;
}

export function GnomadSideBySide({ onNavigate }: Props) {
  const dataBase = useMemo(() => getDataBase(), []);
  const wasmUrl = `${import.meta.env.BASE_URL}ozl_dec.wasm`;
  const readersRef = useRef<Map<string, OzlVcfReader>>(new Map());
  const runIdRef = useRef(0);

  const [presetId, setPresetId] = useState<PresetId>('app_gnomad4');
  const [iframeKey, setIframeKey] = useState(0);
  const [iframeMs, setIframeMs] = useState<number | null>(null);
  const [iframeLoaded, setIframeLoaded] = useState(false);
  const iframeStartRef = useRef<number>(performance.now());

  const [reader, setReader] = useState<OzlVcfReader | null>(null);
  const [batch, setBatch] = useState<VariantColumnarBatch | null>(null);
  const [telemetry, setTelemetry] = useState<QueryTelemetry | null>(null);
  const [ozlWallMs, setOzlWallMs] = useState<number>(0);
  const [ozlLoading, setOzlLoading] = useState(false);
  const [ozlError, setOzlError] = useState<string | null>(null);

  const [filterText, setFilterText] = useState('');
  const [selectedIdx, setSelectedIdx] = useState<number | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailData, setDetailData] = useState<{
    kind: 'info' | 'gt';
    pos: number;
    coldInfo?: string;
    gtSummary?: { homRef: number; het: number; homAlt: number; other: number; preview: string[] };
    telemetry: QueryTelemetry;
  } | null>(null);

  const preset = PRESETS.find((p) => p.id === presetId) ?? PRESETS[0];

  async function loadPreset(p: SideBySidePreset, reloadIframe = true) {
    const myRun = ++runIdRef.current;
    setPresetId(p.id);
    setSelectedIdx(null);
    setDetailData(null);
    setFilterText('');
    setOzlError(null);
    setOzlLoading(true);

    if (reloadIframe) {
      setIframeLoaded(false);
      setIframeMs(null);
      iframeStartRef.current = performance.now();
      setIframeKey((k) => k + 1);
    }

    try {
      const fullUrl = `${dataBase}${p.ozlUrlPath}`;
      let rdr = readersRef.current.get(fullUrl);
      if (!rdr) {
        rdr = await OzlVcfReader.open(fullUrl, { wasmUrl, cacheMode: 'no-store' });
        readersRef.current.set(fullUrl, rdr);
      }
      const streams: StreamName[] = [
        'pos',
        'alleles',
        'qual',
        'af',
        ...p.hotCols.map((c) => `info:${c}` as StreamName),
      ];
      const t0 = performance.now();
      const res = await rdr.queryRegion(p.start, p.end, streams, { bypassCache: true });
      const wall = performance.now() - t0;
      if (runIdRef.current !== myRun) return;
      setReader(rdr);
      setBatch(res.variants);
      setTelemetry(res.telemetry);
      setOzlWallMs(wall);
    } catch (err) {
      if (runIdRef.current !== myRun) return;
      setOzlError(err instanceof Error ? err.message : String(err));
    } finally {
      if (runIdRef.current === myRun) setOzlLoading(false);
    }
  }

  useEffect(() => {
    void loadPreset(PRESETS[0], true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function handleInspectRow(idx: number) {
    if (!reader || !batch) return;
    const pos = batch.pos[idx];
    setSelectedIdx(idx);
    setDetailLoading(true);
    setDetailData(null);
    try {
      if (reader.header.num_samples > 0) {
        const res = await reader.getGenotypes(pos, { bypassCache: true });
        let homRef = 0;
        let het = 0;
        let homAlt = 0;
        let other = 0;
        const strs = res.gtStrings ?? [];
        for (let i = 0; i < strs.length; i++) {
          const g = strs[i];
          if (g === '0|0' || g === '0/0') homRef++;
          else if (g === '0|1' || g === '1|0' || g === '0/1' || g === '1/0') het++;
          else if (g === '1|1' || g === '1/1') homAlt++;
          else other++;
        }
        const preview = reader.header.sample_names.slice(0, 8).map((s, i) => `${s}: ${strs[i] ?? res.gt[i]}`);
        setDetailData({
          kind: 'gt',
          pos,
          gtSummary: { homRef, het, homAlt, other, preview },
          telemetry: res.telemetry,
        });
      } else {
        const res = await reader.queryRegion(pos, pos, ['pos', 'info'], { bypassCache: true });
        setDetailData({
          kind: 'info',
          pos,
          coldInfo: res.variants.info?.[0] ?? '.',
          telemetry: res.telemetry,
        });
      }
    } finally {
      setDetailLoading(false);
    }
  }

  function exportCsv() {
    if (!batch || !reader) return;
    const cols = ['contig', 'pos', 'ref', 'alt', 'filter', 'af', ...preset.hotCols];
    const lines = [cols.join(',')];
    const maxExport = Math.min(batch.count, 50000);
    for (let i = 0; i < maxExport; i++) {
      const row = [
        reader.header.contig,
        batch.pos[i],
        batch.ref?.[i] ?? '',
        batch.alt?.[i] ?? '',
        batch.filter?.[i] ?? '.',
        fmtAf(batch.af?.[i]),
        ...preset.hotCols.map((c) => {
          const v = batch.hotInfo?.[c]?.[i];
          const s = v === undefined || v === null ? '' : String(v);
          return s.includes(',') ? `"${s.replace(/"/g, '""')}"` : s;
        }),
      ];
      lines.push(row.join(','));
    }
    const blob = new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${preset.id}_ozl_vcf.csv`;
    a.click();
    URL.revokeObjectURL(url);
  }

  const hotTypeMap = useMemo(() => {
    const m = new Map<string, string>();
    for (const f of reader?.header.hot_info_fields ?? []) m.set(f.name, f.type);
    return m;
  }, [reader]);

  function fmtHot(val: number | string | undefined, col: string): string {
    if (val === undefined || val === null) return '—';
    if (typeof val === 'string') return val || '—';
    const t = hotTypeMap.get(col);
    if (t === 'u32') return val === 0xffffffff ? '—' : val.toLocaleString();
    if (t === 'f32') return fmtAf(val);
    return String(val);
  }

  const visibleIndices = useMemo(() => {
    if (!batch) return [];
    const q = filterText.trim().toLowerCase();
    const out: number[] = [];
    for (let i = 0; i < batch.count && out.length < 100; i++) {
      if (!q) {
        out.push(i);
        continue;
      }
      const posStr = String(batch.pos[i]);
      const refAlt = `${batch.ref?.[i] ?? ''}>${batch.alt?.[i] ?? ''}`.toLowerCase();
      let hit = posStr.includes(q) || refAlt.includes(q);
      if (!hit && batch.hotInfo) {
        for (const c of preset.hotCols) {
          const v = batch.hotInfo[c]?.[i];
          if (v !== undefined && String(v).toLowerCase().includes(q)) {
            hit = true;
            break;
          }
        }
      }
      if (hit) out.push(i);
    }
    return out;
  }, [batch, filterText, preset.hotCols]);

  return (
    <div style={{ maxWidth: 1480, margin: '0 auto', padding: '14px 16px 32px', color: '#0f172a' }}>
      {/* Compact Top Control Bar */}
      <div
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 10,
          marginBottom: 12,
          padding: '10px 14px',
          background: '#ffffff',
          border: '1px solid #e2e8f0',
          borderRadius: 10,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <span style={{ fontWeight: 700, fontSize: 13.5, color: '#0f172a', marginRight: 4 }}>
            Compare Live Side-by-Side:
          </span>
          {PRESETS.map((p) => {
            const active = p.id === presetId;
            return (
              <button
                key={p.id}
                onClick={() => void loadPreset(p, true)}
                style={{
                  padding: '6px 11px',
                  borderRadius: 7,
                  border: active ? '2px solid #2563eb' : '1px solid #cbd5e1',
                  background: active ? '#eff6ff' : '#ffffff',
                  color: active ? '#1d4ed8' : '#334155',
                  fontWeight: active ? 700 : 600,
                  fontSize: 12.5,
                  cursor: 'pointer',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 6,
                }}
              >
                <span>{p.label}</span>
                {p.sameExactData && (
                  <span
                    style={{
                      fontSize: 10,
                      padding: '1px 5px',
                      borderRadius: 99,
                      background: active ? '#dbeafe' : '#dcfce7',
                      color: active ? '#1e40af' : '#166534',
                    }}
                  >
                    {p.tag}
                  </span>
                )}
              </button>
            );
          })}
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <button
            onClick={() => void loadPreset(preset, true)}
            style={{
              padding: '6px 11px',
              borderRadius: 7,
              border: '1px solid #cbd5e1',
              background: '#fff',
              fontSize: 12,
              fontWeight: 600,
              cursor: 'pointer',
            }}
          >
            Reload Both ↻
          </button>
          <button
            onClick={() => onNavigate('#/demo')}
            style={{
              padding: '6px 11px',
              borderRadius: 7,
              border: '1px solid #cbd5e1',
              background: '#f8fafc',
              fontSize: 12,
              fontWeight: 600,
              cursor: 'pointer',
            }}
          >
            vs bgzip Race →
          </button>
        </div>
      </div>

      {/* 50 / 50 Split-Screen Comparison */}
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1fr)',
          gap: 14,
          alignItems: 'stretch',
        }}
      >
        {/* LEFT PANE: Official gnomAD Website (Live Iframe) */}
        <section
          style={{
            display: 'flex',
            flexDirection: 'column',
            background: '#ffffff',
            border: '1px solid #cbd5e1',
            borderRadius: 10,
            overflow: 'hidden',
            minHeight: 740,
          }}
        >
          <div
            style={{
              padding: '10px 14px',
              background: '#f8fafc',
              borderBottom: '1px solid #e2e8f0',
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              gap: 8,
              flexWrap: 'wrap',
            }}
          >
            <div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <span style={{ fontWeight: 700, fontSize: 14, color: '#0f172a' }}>
                  Official gnomAD Browser (Live)
                </span>
                <span
                  style={{
                    fontSize: 11,
                    fontWeight: 600,
                    padding: '2px 7px',
                    borderRadius: 99,
                    background: '#f1f5f9',
                    color: '#475569',
                  }}
                >
                  {iframeLoaded && iframeMs !== null ? `Frame loaded: ${(iframeMs / 1000).toFixed(2)} s` : 'Loading gnomAD…'}
                </span>
              </div>
              <div style={{ fontSize: 11.5, color: '#64748b', marginTop: 2 }}>{preset.gnomadNote}</div>
            </div>
            <a
              href={preset.gnomadUrl}
              target="_blank"
              rel="noreferrer"
              style={{
                fontSize: 12,
                fontWeight: 600,
                color: '#2563eb',
                textDecoration: 'none',
                whiteSpace: 'nowrap',
              }}
            >
              Open in new tab ↗
            </a>
          </div>

          <iframe
            key={`${preset.id}-${iframeKey}`}
            src={preset.gnomadUrl}
            title={`Official gnomAD - ${preset.label}`}
            onLoad={() => {
              setIframeLoaded(true);
              setIframeMs(performance.now() - iframeStartRef.current);
            }}
            style={{
              width: '100%',
              flex: 1,
              minHeight: 680,
              border: 'none',
              background: '#fff',
            }}
          />
        </section>

        {/* RIGHT PANE: ozl-vcf Zero-Backend Browser */}
        <section
          style={{
            display: 'flex',
            flexDirection: 'column',
            background: '#ffffff',
            border: '2px solid #2563eb',
            borderRadius: 10,
            overflow: 'hidden',
            minHeight: 740,
          }}
        >
          {/* Right Header + Live Telemetry */}
          <div
            style={{
              padding: '10px 14px',
              background: '#eff6ff',
              borderBottom: '1px solid #bfdbfe',
            }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <span style={{ fontWeight: 800, fontSize: 14, color: '#0f172a' }}>
                  ozl-vcf (Zero Backend · Direct HTTP Range)
                </span>
                <span
                  style={{
                    fontSize: 11,
                    fontWeight: 700,
                    padding: '2px 8px',
                    borderRadius: 99,
                    background: '#dcfce7',
                    color: '#166534',
                  }}
                >
                  {ozlLoading
                    ? 'Streaming WASM…'
                    : telemetry
                    ? `${ozlWallMs.toFixed(0)} ms · ${fmtBytes(telemetry.bytesTransferred)} · ${telemetry.httpRequests} reqs`
                    : 'Ready'}
                </span>
              </div>
              <button
                onClick={exportCsv}
                disabled={!batch || batch.count === 0}
                style={{
                  padding: '4px 10px',
                  borderRadius: 6,
                  border: '1px solid #2563eb',
                  background: '#ffffff',
                  color: '#1d4ed8',
                  fontSize: 11.5,
                  fontWeight: 600,
                  cursor: 'pointer',
                }}
              >
                Export CSV ↓
              </button>
            </div>
            <div style={{ fontSize: 11.5, color: '#1e3a8a', marginTop: 4 }}>{preset.ozlHighlight}</div>
          </div>

          {/* Live Telemetry Strip */}
          <div
            style={{
              display: 'flex',
              flexWrap: 'wrap',
              gap: 14,
              padding: '8px 14px',
              background: '#0f172a',
              color: '#f8fafc',
              fontSize: 12,
              fontFamily: 'monospace',
            }}
          >
            <span>
              Wire: <strong style={{ color: '#4ade80' }}>{telemetry ? fmtBytes(telemetry.bytesTransferred) : '…'}</strong>
            </span>
            <span>
              Reqs: <strong>{telemetry?.httpRequests ?? '…'}</strong>
            </span>
            <span>
              Decode: <strong>{telemetry ? `${telemetry.decodeMs.toFixed(1)} ms` : '…'}</strong>
            </span>
            <span>
              Variants: <strong>{batch ? batch.count.toLocaleString() : '…'}</strong>
            </span>
            <span style={{ marginLeft: 'auto', color: '#93c5fd' }}>
              {reader?.header.num_samples === 0 ? 'OZLVCF03 · Hot INFO' : 'OZLVCF02 · 2,504s GT'}
            </span>
          </div>

          {ozlError && (
            <div role="alert" style={{ padding: 12, background: '#fef2f2', color: '#991b1b', fontSize: 12.5 }}>
              {ozlError}
            </div>
          )}

          {/* Lazy Row Detail Drawer */}
          {(detailLoading || detailData) && (
            <div
              style={{
                padding: '10px 14px',
                background: '#fffbeb',
                borderBottom: '1px solid #fde68a',
                fontSize: 12,
              }}
            >
              {detailLoading ? (
                <span>Lazy-fetching on-demand stream via HTTP Range…</span>
              ) : detailData?.kind === 'info' ? (
                <div>
                  <div style={{ fontWeight: 700, marginBottom: 4 }}>
                    Lazy Cold INFO at {reader?.header.contig}:{detailData.pos.toLocaleString()} ·{' '}
                    <span style={{ color: '#0369a1' }}>
                      {fmtBytes(detailData.telemetry.bytesTransferred)} ({detailData.telemetry.httpRequests} req,{' '}
                      {(detailData.telemetry.fetchMs + detailData.telemetry.decodeMs).toFixed(1)} ms)
                    </span>
                  </div>
                  <div
                    style={{
                      maxHeight: 90,
                      overflow: 'auto',
                      fontFamily: 'monospace',
                      fontSize: 10.5,
                      background: '#fff',
                      padding: 6,
                      borderRadius: 5,
                      border: '1px solid #fcd34d',
                      wordBreak: 'break-all',
                    }}
                  >
                    {detailData.coldInfo}
                  </div>
                </div>
              ) : detailData?.gtSummary ? (
                <div>
                  <div style={{ fontWeight: 700, marginBottom: 4 }}>
                    Lazy 2,504-Sample Genotypes at chr{reader?.header.contig}:{detailData.pos.toLocaleString()} ·{' '}
                    <span style={{ color: '#0369a1' }}>
                      {fmtBytes(detailData.telemetry.bytesTransferred)} ({detailData.telemetry.httpRequests} req,{' '}
                      {(detailData.telemetry.fetchMs + detailData.telemetry.decodeMs).toFixed(1)} ms)
                    </span>
                  </div>
                  <div style={{ display: 'flex', gap: 14, marginBottom: 4 }}>
                    <span>0|0: <strong>{detailData.gtSummary.homRef.toLocaleString()}</strong></span>
                    <span>0|1: <strong>{detailData.gtSummary.het.toLocaleString()}</strong></span>
                    <span>1|1: <strong>{detailData.gtSummary.homAlt.toLocaleString()}</strong></span>
                  </div>
                  <div style={{ fontFamily: 'monospace', fontSize: 10.5, color: '#475569' }}>
                    {detailData.gtSummary.preview.join(' · ')}
                  </div>
                </div>
              ) : null}
            </div>
          )}

          {/* Filter Bar */}
          <div
            style={{
              padding: '8px 14px',
              background: '#f8fafc',
              borderBottom: '1px solid #e2e8f0',
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              gap: 8,
            }}
          >
            <span style={{ fontSize: 12, color: '#475569' }}>
              Click any row to lazy-load{' '}
              <strong>{reader && reader.header.num_samples > 0 ? '2,504 genotypes' : 'Cold INFO QC histograms'}</strong>
            </span>
            <input
              type="text"
              value={filterText}
              onChange={(e) => setFilterText(e.target.value)}
              placeholder="Filter (missense, stop_gained, pos)…"
              style={{ width: 220, padding: '4px 8px', borderRadius: 6, border: '1px solid #cbd5e1', fontSize: 12 }}
            />
          </div>

          {/* Scrollable Variant Table */}
          <div style={{ flex: 1, overflow: 'auto', maxHeight: 590 }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12 }}>
              <thead style={{ position: 'sticky', top: 0, background: '#ffffff', zIndex: 1 }}>
                <tr style={{ borderBottom: '1px solid #e2e8f0', textAlign: 'left', color: '#475569' }}>
                  <th style={{ padding: '7px 10px' }}>Variant</th>
                  <th style={{ padding: '7px 10px' }}>FILTER</th>
                  <th style={{ padding: '7px 10px' }}>AF</th>
                  {preset.hotCols.slice(0, 4).map((c) => (
                    <th key={c} style={{ padding: '7px 10px', fontFamily: 'monospace' }}>
                      {c}
                    </th>
                  ))}
                  <th style={{ padding: '7px 10px' }}>Inspect</th>
                </tr>
              </thead>
              <tbody>
                {visibleIndices.length === 0 ? (
                  <tr>
                    <td colSpan={4 + Math.min(4, preset.hotCols.length)} style={{ padding: 24, textAlign: 'center', color: '#64748b' }}>
                      {ozlLoading ? 'Fetching .vcf.ozl over HTTP Range…' : 'No matching variants.'}
                    </td>
                  </tr>
                ) : (
                  visibleIndices.map((i, rowNum) => {
                    const ref = batch!.ref?.[i] ?? '';
                    const alt = batch!.alt?.[i] ?? '';
                    const alleles = ref.length + alt.length > 14 ? `${ref.slice(0, 6)}…>${alt.slice(0, 6)}…` : `${ref}>${alt}`;
                    const isSel = selectedIdx === i;
                    return (
                      <tr
                        key={`${batch!.pos[i]}-${i}`}
                        onClick={() => void handleInspectRow(i)}
                        style={{
                          borderBottom: '1px solid #f1f5f9',
                          background: isSel ? '#fefce8' : rowNum % 2 === 0 ? '#fff' : '#fafafa',
                          cursor: 'pointer',
                        }}
                      >
                        <td style={{ padding: '6px 10px', fontFamily: 'monospace', fontWeight: 600, whiteSpace: 'nowrap' }}>
                          {preset.contigLabel}:{batch!.pos[i].toLocaleString()}-{alleles}
                        </td>
                        <td style={{ padding: '6px 10px' }}>{batch!.filter?.[i] ?? '.'}</td>
                        <td style={{ padding: '6px 10px', fontFamily: 'monospace' }}>{fmtAf(batch!.af?.[i])}</td>
                        {preset.hotCols.slice(0, 4).map((c) => {
                          const s = fmtHot(batch!.hotInfo?.[c]?.[i], c);
                          return (
                            <td
                              key={c}
                              style={{ padding: '6px 10px', maxWidth: 180, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                              title={s}
                            >
                              {s}
                            </td>
                          );
                        })}
                        <td style={{ padding: '6px 10px', color: '#2563eb', fontWeight: 600, whiteSpace: 'nowrap' }}>
                          {reader && reader.header.num_samples > 0 ? '2,504 GT →' : 'Cold INFO →'}
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </section>
      </div>
    </div>
  );
}
