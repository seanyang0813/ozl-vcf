import { useEffect, useMemo, useRef, useState } from 'react';
import { OzlVcfReader, type QueryTelemetry, type StreamName, type VariantColumnarBatch } from '@ozl/vcf';
import { getDemoOrigin } from '../lib/demoOrigin';
import {
  AlleleFrequencySpectrum,
  GeneExonTrack,
  VariantLollipopTrack,
  extractVisualVariants,
  filterVisualVariants,
  parseGff3GeneModels,
  type AfBucketId,
  type GeneModel,
  type ImpactCategory,
  type OzlFigureView,
  type OzlViewsConfig,
  type PaletteMode,
  type VisualVariant,
} from '@ozl/vcf-widgets';
import { ShareForPaperDrawer } from '../components/ShareForPaperDrawer';

interface OpenHashParams {
  url?: string;
  start?: number;
  end?: number;
  passOnly?: boolean;
  af?: AfBucketId;
  cat?: ImpactCategory | 'all';
  palette?: PaletteMode;
  title?: string;
  caption?: string;
  gff3?: string;
  views?: string;
  hfToken?: string;
}

function expandHfShorthand(hfRaw: string): string | undefined {
  const m = hfRaw.trim().match(/^([^/]+\/[^/@]+)(?:@([^/]+))?\/(.+)$/);
  if (!m) return undefined;
  return `https://huggingface.co/datasets/${m[1]}/resolve/${m[2] || 'main'}/${m[3]}`;
}

function parseOpenHashParams(): OpenHashParams {
  if (typeof window === 'undefined') return {};
  const hash = window.location.hash;
  const qIdx = hash.indexOf('?');
  if (qIdx === -1) return {};
  const sp = new URLSearchParams(hash.slice(qIdx + 1));
  const hfRaw = sp.get('hf')?.trim();
  const url = sp.get('url')?.trim() || (hfRaw ? expandHfShorthand(hfRaw) : undefined);

  let rawStart = sp.get('start');
  let rawEnd = sp.get('end');
  const locus = sp.get('locus')?.trim();
  if ((!rawStart || !rawEnd) && locus) {
    const lm = locus.match(/(?:[^:]+:)?([\d,]+)-([\d,]+)/);
    if (lm) {
      if (!rawStart) rawStart = lm[1].replace(/,/g, '');
      if (!rawEnd) rawEnd = lm[2].replace(/,/g, '');
    }
  }
  const start = rawStart ? parseInt(rawStart, 10) : undefined;
  const end = rawEnd ? parseInt(rawEnd, 10) : undefined;
  const paletteRaw = sp.get('palette');
  return {
    url,
    start: start && Number.isFinite(start) && start > 0 ? start : undefined,
    end: end && Number.isFinite(end) && end > 0 ? end : undefined,
    passOnly: sp.get('pass') === '1' || sp.get('pass') === 'true',
    af: (sp.get('af') as AfBucketId | null) || undefined,
    cat: (sp.get('cat') as ImpactCategory | 'all' | null) || undefined,
    palette: paletteRaw === 'okabe-ito' ? 'okabe-ito' : undefined,
    title: sp.get('title')?.trim() || undefined,
    caption: sp.get('caption')?.trim() || undefined,
    gff3: sp.get('gff3')?.trim() || undefined,
    views: sp.get('views')?.trim() || undefined,
    hfToken: sp.get('hfToken')?.trim() || sp.get('token')?.trim() || undefined,
  };
}

interface BuiltinPack {
  id: string;
  label: string;
  badge: string;
  description: string;
  url: string;
  defaultStart: number;
  defaultEnd: number;
  defaultHotCols?: string[];
}

function getDataBase(): string {
  return getDemoOrigin();
}

function fmtBytes(b: number): string {
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  return `${(b / (1024 * 1024)).toFixed(2)} MB`;
}

function fmtHotVal(val: number | string | undefined, type: string): string {
  if (val === undefined || val === null) return '—';
  if (typeof val === 'string') return val || '—';
  if (type === 'u32') return val === 0xffffffff ? '—' : val.toLocaleString();
  if (type === 'f32') {
    if (Number.isNaN(val)) return '—';
    if (val === 0) return '0';
    return val < 0.001 ? val.toExponential(2) : val.toFixed(4);
  }
  if (type === 'flag') return val ? 'YES' : '—';
  return String(val);
}

export function CustomOzlViewer() {
  const dataBase = useMemo(() => getDataBase(), []);
  const builtins: BuiltinPack[] = useMemo(
    () => [
      {
        id: 'clinvar_chr17',
        label: 'ClinVar GRCh37 chr17',
        badge: 'OZLVCF04 · Zstd Hot INFO',
        description: '279k clinical variants · 8 Hot INFO streams (CLNSIG, CLNDN, GENEINFO, MC…)',
        url: `${dataBase}/data/corpus/clinvar_chr17.vcf.ozl`,
        defaultStart: 41196312,
        defaultEnd: 41277500,
        defaultHotCols: ['CLNSIG', 'GENEINFO', 'CLNDN', 'CLNREVSTAT'],
      },
      {
        id: 'gnomad_chr21',
        label: 'gnomAD v4.1 Exomes chr21',
        badge: 'OZLVCF04 · Zstd Hot INFO',
        description: 'APP / SOD1 clinical locus · 11 Hot INFO streams incl. VEP & ancestry AFs (skips 97% cold QC)',
        url: `${dataBase}/data/corpus/gnomad_v41_chr21_demo.vcf.ozl`,
        defaultStart: 25880000,
        defaultEnd: 26172000,
        defaultHotCols: ['vep_summary', 'AC', 'AN', 'nhomalt', 'grpmax', 'AF_nfe'],
      },
      {
        id: '1kgp3_chr17',
        label: '1000 Genomes chr17 (2,504s)',
        badge: 'OZLVCF04 · Multi-Sample GT Skip',
        description: '2.33M variants × 2,504 samples · skips 99% FORMAT/GT on pan, lazy-loads GT on click',
        url: `${dataBase}/data/corpus/1kgp3_chr17.vcf.ozl`,
        defaultStart: 41196312,
        defaultEnd: 41277500,
      },
    ],
    [dataBase]
  );

  const [urlInput, setUrlInput] = useState(builtins[0].url);
  const [activeLabel, setActiveLabel] = useState<string>('');
  const [reader, setReader] = useState<OzlVcfReader | null>(null);
  const [loadingOpen, setLoadingOpen] = useState(false);
  const [loadingQuery, setLoadingQuery] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [startPos, setStartPos] = useState<number>(41196312);
  const [endPos, setEndPos] = useState<number>(41277500);
  const [selectedHotCols, setSelectedHotCols] = useState<string[]>([]);
  const [batch, setBatch] = useState<VariantColumnarBatch | null>(null);
  const [telemetry, setTelemetry] = useState<QueryTelemetry | null>(null);

  const [rsidInput, setRsidInput] = useState('');
  const [rsidNote, setRsidNote] = useState<string | null>(null);

  const [selectedIdx, setSelectedIdx] = useState<number | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailData, setDetailData] = useState<{
    kind: 'info' | 'gt';
    pos: number;
    coldInfo?: string;
    gtSummary?: { homRef: number; het: number; homAlt: number; other: number; samplePreview: string[] };
    telemetry: QueryTelemetry;
  } | null>(null);

  const [copiedShare, setCopiedShare] = useState(false);
  const [showSharePaper, setShowSharePaper] = useState(false);
  const [showVisuals, setShowVisuals] = useState(true);
  const [afBucket, setAfBucket] = useState<AfBucketId>('all');
  const [category, setCategory] = useState<ImpactCategory | 'all'>('all');
  const [passOnly, setPassOnly] = useState(false);
  const [palette, setPalette] = useState<PaletteMode>('standard');
  const [figureTitle, setFigureTitle] = useState<string>('');
  const [figureCaption, setFigureCaption] = useState<string>('');
  const [viewsConfig, setViewsConfig] = useState<OzlViewsConfig | null>(null);
  const [customGene, setCustomGene] = useState<GeneModel | null>(null);
  const [hfToken, setHfToken] = useState<string | undefined>(undefined);

  const fileInputRef = useRef<HTMLInputElement | null>(null);

  async function runQuery(
    rdr: OzlVcfReader,
    s: number,
    e: number,
    hotCols: string[]
  ) {
    setLoadingQuery(true);
    setError(null);
    setSelectedIdx(null);
    setDetailData(null);
    try {
      const streams: StreamName[] = ['pos', 'alleles', 'qual', 'af'];
      for (const col of hotCols) {
        streams.push(`info:${col}`);
      }
      const res = await rdr.queryRegion(s, e, streams, { bypassCache: true });
      setBatch(res.variants);
      setTelemetry(res.telemetry);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingQuery(false);
    }
  }

  async function openUrl(
    url: string,
    label: string,
    defStart?: number,
    defEnd?: number,
    defHotCols?: string[],
    tokenOverride?: string
  ) {
    setLoadingOpen(true);
    setError(null);
    setRsidNote(null);
    try {
      const rdr = await OzlVcfReader.open(url, {
        bearerToken: tokenOverride ?? hfToken,
      });
      setReader(rdr);
      setActiveLabel(label);
      setUrlInput(url);

      const firstChunk = rdr.chunks[0];
      const s = defStart ?? (firstChunk ? firstChunk.startPos : 1);
      const e = defEnd ?? (firstChunk ? Math.min(firstChunk.startPos + 250000, firstChunk.endPos) : 250000);
      setStartPos(s);
      setEndPos(e);

      const availHot = (rdr.header.hot_info_fields ?? []).map((f) => f.name);
      const chosenHot = defHotCols
        ? defHotCols.filter((c) => availHot.includes(c))
        : availHot.slice(0, 5);
      setSelectedHotCols(chosenHot);

      await runQuery(rdr, s, e, chosenHot);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingOpen(false);
    }
  }

  async function openLocalFile(file: File) {
    setLoadingOpen(true);
    setError(null);
    setRsidNote(null);
    try {
      const rdr = await OzlVcfReader.openFile(file);
      setReader(rdr);
      setActiveLabel(`Local file: ${file.name}`);
      setUrlInput(`local://${file.name}`);

      const firstChunk = rdr.chunks[0];
      const s = firstChunk ? firstChunk.startPos : 1;
      const e = firstChunk ? Math.min(firstChunk.startPos + 500000, rdr.chunks[rdr.chunks.length - 1].endPos) : 500000;
      setStartPos(s);
      setEndPos(e);

      const availHot = (rdr.header.hot_info_fields ?? []).map((f) => f.name);
      const chosenHot = availHot.slice(0, 5);
      setSelectedHotCols(chosenHot);

      await runQuery(rdr, s, e, chosenHot);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingOpen(false);
    }
  }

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
        const preview = reader.header.sample_names.slice(0, 12).map((s, i) => `${s}: ${strs[i] ?? res.gt[i]}`);
        setDetailData({
          kind: 'gt',
          pos,
          gtSummary: { homRef, het, homAlt, other, samplePreview: preview },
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
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setDetailLoading(false);
    }
  }

  async function handleRsIdSearch() {
    if (!reader || !rsidInput.trim()) return;
    setLoadingQuery(true);
    setRsidNote(null);
    setError(null);
    try {
      const res = await reader.searchRsId(rsidInput.trim(), { bypassCache: true });
      if (res.variant) {
        const v = res.variant;
        setRsidNote(
          `Found ${v.id} at ${v.contig}:${v.pos.toLocaleString()} (${v.ref}>${v.alt}) in ${fmtBytes(
            res.telemetry.bytesTransferred
          )} (${res.telemetry.httpRequests} reqs, ${(res.telemetry.fetchMs + res.telemetry.decodeMs).toFixed(1)} ms)`
        );
        const s = Math.max(1, v.pos - 25000);
        const e = v.pos + 25000;
        setStartPos(s);
        setEndPos(e);
        await runQuery(reader, s, e, selectedHotCols);
      } else {
        setRsidNote(`'${rsidInput.trim()}' not found in ${activeLabel} (${fmtBytes(res.telemetry.bytesTransferred)} probed).`);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingQuery(false);
    }
  }

  function applyOzlView(fv: OzlFigureView) {
    setFigureTitle(fv.label);
    setFigureCaption(fv.caption ?? '');
    setPassOnly(Boolean(fv.passOnly));
    setAfBucket(fv.afBucket ?? 'all');
    setCategory(fv.category ?? 'all');
    if (fv.palette) setPalette(fv.palette);
    setStartPos(fv.start);
    setEndPos(fv.end);
    if (reader) void runQuery(reader, fv.start, fv.end, selectedHotCols);
  }

  useEffect(() => {
    const deep = parseOpenHashParams();
    let effectiveToken = deep.hfToken;
    if (effectiveToken && typeof window !== 'undefined') {
      try {
        window.sessionStorage.setItem('ozl_hf_token', effectiveToken);
      } catch {
        // ignore storage restrictions
      }
      // Immediately scrub embargoed reviewer tokens from the URL bar / browser history
      const hash = window.location.hash;
      const qIdx = hash.indexOf('?');
      if (qIdx !== -1) {
        const sp = new URLSearchParams(hash.slice(qIdx + 1));
        sp.delete('hfToken');
        sp.delete('token');
        const nextQuery = sp.toString();
        const nextHash = nextQuery ? `${hash.slice(0, qIdx)}?${nextQuery}` : hash.slice(0, qIdx);
        window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}${nextHash}`);
      }
    } else if (typeof window !== 'undefined') {
      try {
        effectiveToken = window.sessionStorage.getItem('ozl_hf_token') || undefined;
      } catch {
        // ignore
      }
    }
    if (effectiveToken) setHfToken(effectiveToken);
    if (deep.passOnly) setPassOnly(true);
    if (deep.af) setAfBucket(deep.af);
    if (deep.cat) setCategory(deep.cat);
    if (deep.palette) setPalette(deep.palette);
    if (deep.title) setFigureTitle(deep.title);
    if (deep.caption) setFigureCaption(deep.caption);

    const authHeaders: Record<string, string> = effectiveToken ? { Authorization: `Bearer ${effectiveToken}` } : {};

    if (deep.gff3) {
      fetch(deep.gff3, { headers: authHeaders })
        .then((r) => (r.ok ? r.text() : ''))
        .then((txt) => {
          if (!txt) return;
          const models = parseGff3GeneModels(txt);
          if (models.length > 0) setCustomGene(models[0]);
        })
        .catch(() => {});
    }

    if (deep.views) {
      fetch(deep.views, { headers: authHeaders })
        .then((r) => (r.ok ? r.json() : null))
        .then((cfg: OzlViewsConfig | null) => {
          if (!cfg || !Array.isArray(cfg.views) || cfg.views.length === 0) return;
          setViewsConfig(cfg);
          const v0 = cfg.views[0];
          if (cfg.gff3Url && !deep.gff3) {
            fetch(cfg.gff3Url, { headers: authHeaders })
              .then((r) => (r.ok ? r.text() : ''))
              .then((txt) => {
                const models = txt ? parseGff3GeneModels(txt) : [];
                if (models.length > 0) setCustomGene(models[0]);
              })
              .catch(() => {});
          }
          const targetUrl = deep.url ?? cfg.datasetUrl;
          if (targetUrl) {
            setFigureTitle(v0.label);
            setFigureCaption(v0.caption ?? '');
            setPassOnly(Boolean(v0.passOnly));
            setAfBucket(v0.afBucket ?? 'all');
            setCategory(v0.category ?? 'all');
            if (v0.palette) setPalette(v0.palette);
            void openUrl(targetUrl, cfg.title ?? targetUrl, v0.start, v0.end, undefined, effectiveToken);
          }
        })
        .catch(() => {});
      if (!deep.url) return;
    }

    if (deep.url) {
      const matched = builtins.find((b) => b.url === deep.url);
      void openUrl(
        deep.url,
        matched?.label ?? deep.url,
        deep.start ?? matched?.defaultStart,
        deep.end ?? matched?.defaultEnd,
        matched?.defaultHotCols,
        effectiveToken
      );
      return;
    }
    const first = builtins[0];
    void openUrl(first.url, first.label, first.defaultStart, first.defaultEnd, first.defaultHotCols);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const hotSpecs = reader?.header.hot_info_fields ?? [];
  const hotTypeMap = useMemo(() => {
    const m = new Map<string, string>();
    for (const f of hotSpecs) m.set(f.name, f.type);
    return m;
  }, [hotSpecs]);

  const visualVariants = useMemo<VisualVariant[]>(
    () => (batch ? extractVisualVariants(batch) : []),
    [batch]
  );
  const filteredVisual = useMemo(
    () => filterVisualVariants(visualVariants, { afBucket, category, passOnly }),
    [visualVariants, afBucket, category, passOnly]
  );

  function copyShareLink() {
    if (!urlInput || urlInput.startsWith('local://')) return;
    const base = `${window.location.origin}${window.location.pathname}`;
    const link = `${base}#/open?url=${encodeURIComponent(urlInput.trim())}&start=${startPos}&end=${endPos}`;
    void navigator.clipboard?.writeText(link);
    setCopiedShare(true);
    setTimeout(() => setCopiedShare(false), 2000);
  }

  const rowsShown = Math.min(batch?.count ?? 0, 200);

  return (
    <div style={{ maxWidth: 1200, margin: '0 auto', padding: '24px 20px 60px', color: '#0f172a' }}>
      <div style={{ marginBottom: 20 }}>
        <h1 style={{ fontSize: 22, fontWeight: 700, margin: '0 0 6px' }}>
          {figureTitle || (
            <>
              Open any <code style={{ fontFamily: 'monospace', fontSize: 20 }}>.vcf.ozl</code> Container
            </>
          )}
        </h1>
        <p style={{ margin: 0, color: '#475569', fontSize: 14 }}>
          {figureCaption || (
            <>
              Zero-backend browser reader powered by <code>@ozl/vcf</code> (WASM + single-range HTTP GET / local{' '}
              <code>Blob.slice()</code>). Works on multi-sample cohorts (skips <code>FORMAT/GT</code>), non-human pan-genomes,
              and sites-only VCFs like ClinVar &amp; gnomAD v4.1 (skips cold <code>INFO</code>).
            </>
          )}
        </p>
      </div>

      {/* Curated ozl-views.json Figure Tabs when loaded via ?views=... */}
      {viewsConfig && viewsConfig.views.length > 0 && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', marginBottom: 14 }}>
          <span style={{ fontSize: 12, fontWeight: 700, color: '#475569' }}>
            {viewsConfig.title ?? 'Paper Figure Views'}:
          </span>
          {viewsConfig.views.map((fv) => (
            <button
              key={fv.id}
              onClick={() => applyOzlView(fv)}
              style={{
                padding: '4px 10px',
                borderRadius: 99,
                border: figureTitle === fv.label ? '1.5px solid #2563eb' : '1px solid #cbd5e1',
                background: figureTitle === fv.label ? '#eff6ff' : '#ffffff',
                color: figureTitle === fv.label ? '#1d4ed8' : '#334155',
                fontSize: 12,
                fontWeight: 600,
                cursor: 'pointer',
              }}
            >
              {fv.label}
            </button>
          ))}
        </div>
      )}

      {/* 3 Built-in Dual-Dataset Packs */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(290px, 1fr))', gap: 12, marginBottom: 16 }}>
        {builtins.map((b) => {
          const isActive = activeLabel === b.label;
          return (
            <button
              key={b.id}
              onClick={() => void openUrl(b.url, b.label, b.defaultStart, b.defaultEnd, b.defaultHotCols)}
              style={{
                textAlign: 'left',
                padding: '12px 14px',
                borderRadius: 8,
                border: isActive ? '2px solid #2563eb' : '1px solid #cbd5e1',
                background: isActive ? '#eff6ff' : '#ffffff',
                cursor: 'pointer',
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, marginBottom: 4 }}>
                <span style={{ fontWeight: 600, fontSize: 14, color: '#0f172a' }}>{b.label}</span>
                <span
                  style={{
                    fontSize: 11,
                    fontWeight: 600,
                    padding: '2px 7px',
                    borderRadius: 99,
                    background: b.badge.includes('OZLVCF03') ? '#dcfce7' : '#e0e7ff',
                    color: b.badge.includes('OZLVCF03') ? '#166534' : '#3730a3',
                  }}
                >
                  {b.badge}
                </span>
              </div>
              <div style={{ fontSize: 12, color: '#475569', lineHeight: 1.4 }}>{b.description}</div>
            </button>
          );
        })}
      </div>

      {/* Custom URL + Local File Dropbar */}
      <div
        onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => {
          e.preventDefault();
          const f = e.dataTransfer.files?.[0];
          if (f) void openLocalFile(f);
        }}
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          gap: 10,
          alignItems: 'center',
          padding: 12,
          borderRadius: 8,
          border: '1px dashed #94a3b8',
          background: '#f8fafc',
          marginBottom: 18,
        }}
      >
        <input
          type="text"
          value={urlInput}
          onChange={(e) => setUrlInput(e.target.value)}
          placeholder="https://huggingface.co/datasets/<org>/<repo>/resolve/<commit_sha>/chr.vcf.ozl"
          style={{
            flex: '1 1 360px',
            padding: '8px 10px',
            borderRadius: 6,
            border: '1px solid #cbd5e1',
            fontSize: 13,
            fontFamily: 'monospace',
          }}
        />
        <button
          onClick={() => void openUrl(urlInput.trim(), urlInput.trim())}
          disabled={loadingOpen || !urlInput.trim()}
          style={{
            padding: '8px 14px',
            borderRadius: 6,
            border: 'none',
            background: '#2563eb',
            color: '#fff',
            fontWeight: 600,
            fontSize: 13,
            cursor: 'pointer',
          }}
        >
          {loadingOpen ? 'Opening…' : 'Open URL'}
        </button>
        <button
          onClick={copyShareLink}
          disabled={!urlInput.trim() || urlInput.startsWith('local://')}
          title="Copy shareable #/open?url=...&start=...&end=... link"
          style={{
            padding: '8px 12px',
            borderRadius: 6,
            border: '1px solid #2563eb',
            background: copiedShare ? '#16a34a' : '#eff6ff',
            color: copiedShare ? '#fff' : '#1d4ed8',
            fontWeight: 600,
            fontSize: 13,
            cursor: !urlInput.trim() || urlInput.startsWith('local://') ? 'not-allowed' : 'pointer',
            opacity: !urlInput.trim() || urlInput.startsWith('local://') ? 0.5 : 1,
          }}
        >
          {copiedShare ? 'Link Copied ✓' : 'Copy Share Link'}
        </button>
        <button
          onClick={() => setShowSharePaper((x) => !x)}
          disabled={!reader}
          style={{
            padding: '8px 12px',
            borderRadius: 6,
            border: '1px solid #7c3aed',
            background: showSharePaper ? '#6d28d9' : '#f5f3ff',
            color: showSharePaper ? '#fff' : '#6d28d9',
            fontWeight: 600,
            fontSize: 13,
            cursor: 'pointer',
          }}
        >
          Share for Paper
        </button>
        <input
          ref={fileInputRef}
          type="file"
          accept=".zvcf,.ozl,.vcf.ozl"
          style={{ display: 'none' }}
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) void openLocalFile(f);
          }}
        />
        <button
          onClick={() => fileInputRef.current?.click()}
          style={{
            padding: '8px 14px',
            borderRadius: 6,
            border: '1px solid #cbd5e1',
            background: '#fff',
            color: '#0f172a',
            fontWeight: 600,
            fontSize: 13,
            cursor: 'pointer',
          }}
        >
          Browse / Drop Local .zvcf / .vcf.ozl
        </button>
        <div style={{ flex: '1 0 100%', fontSize: 11.5, color: '#64748b' }}>
          Zero-backend paper sharing: host any <code>.zvcf</code> or <code>.vcf.ozl</code> on{' '}
          <strong>Hugging Face Datasets</strong> (mints a free <strong>DataCite DOI</strong> per revision; pin{' '}
          <code>/resolve/&lt;commit_sha&gt;/</code>) or <strong>Cloudflare R2</strong> (CORS + single-range GET). Supports{' '}
          <code>?gff3=</code>, <code>?views=</code>, and private reviewer tokens via <code>&amp;hfToken=</code>.
        </div>
      </div>

      {showSharePaper && reader && (
        <ShareForPaperDrawer
          sourceUrl={reader.url}
          contig={reader.header.contig}
          start={startPos}
          end={endPos}
          containerVersion={reader.version}
          numSamples={reader.header.num_samples}
          fileSizeBytes={reader.fileSize}
          passOnly={passOnly}
          afBucket={afBucket}
          category={category}
          palette={palette}
          figureTitle={figureTitle || activeLabel}
          figureCaption={figureCaption}
          onClose={() => setShowSharePaper(false)}
        />
      )}

      {hfToken && (
        <div
          style={{
            padding: '7px 12px',
            borderRadius: 6,
            background: '#ecfdf5',
            border: '1px solid #a7f3d0',
            color: '#065f46',
            fontSize: 12,
            marginBottom: 12,
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            gap: 10,
          }}
        >
          <span>
            Private reviewer token active (moved to <code>sessionStorage</code> &amp; scrubbed from URL bar).
          </span>
          <button
            onClick={() => {
              setHfToken(undefined);
              try {
                window.sessionStorage.removeItem('ozl_hf_token');
              } catch {
                // ignore
              }
            }}
            style={{
              padding: '2px 8px',
              borderRadius: 5,
              border: '1px solid #6ee7b7',
              background: '#ffffff',
              color: '#065f46',
              fontSize: 11.5,
              fontWeight: 600,
              cursor: 'pointer',
            }}
          >
            Clear Token
          </button>
        </div>
      )}

      {error && (
        <div
          role="alert"
          style={{
            padding: '10px 14px',
            borderRadius: 6,
            background: '#fef2f2',
            border: '1px solid #fecaca',
            color: '#991b1b',
            fontSize: 13,
            marginBottom: 16,
          }}
        >
          <div>{error}</div>
          {/failed to fetch|networkerror|typeerror|cors|load failed/i.test(error) && (
            <div style={{ marginTop: 10, padding: 10, borderRadius: 6, background: '#fff7ed', border: '1px solid #fed7aa', color: '#7c2d12', fontSize: 12 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
                <strong>Likely Bucket CORS Issue (S3 / R2 / GCS) — paste this 6-line CORS rule:</strong>
                <button
                  onClick={() => {
                    const corsJson = JSON.stringify(
                      [
                        {
                          AllowedOrigins: ['*'],
                          AllowedMethods: ['GET', 'HEAD'],
                          AllowedHeaders: ['Range'],
                          ExposeHeaders: ['Content-Range', 'Content-Length', 'Accept-Ranges'],
                        },
                      ],
                      null,
                      2
                    );
                    void navigator.clipboard?.writeText(corsJson);
                  }}
                  style={{
                    padding: '3px 8px',
                    borderRadius: 5,
                    border: '1px solid #fdba74',
                    background: '#ffffff',
                    color: '#9a3412',
                    fontSize: 11.5,
                    fontWeight: 600,
                    cursor: 'pointer',
                  }}
                >
                  Copy CORS JSON
                </button>
              </div>
              <pre
                style={{
                  margin: 0,
                  padding: 8,
                  borderRadius: 5,
                  background: '#0f172a',
                  color: '#e2e8f0',
                  fontSize: 11,
                  overflowX: 'auto',
                }}
              >{`[{
  "AllowedOrigins": ["*"],
  "AllowedMethods": ["GET", "HEAD"],
  "AllowedHeaders": ["Range"],
  "ExposeHeaders": ["Content-Range", "Content-Length", "Accept-Ranges"]
}]`}</pre>
            </div>
          )}
        </div>
      )}

      {/* Container Schema & Query Controls */}
      {reader && (
        <>
          <div
            style={{
              display: 'flex',
              flexWrap: 'wrap',
              gap: 16,
              padding: '12px 16px',
              borderRadius: 8,
              background: '#fff',
              border: '1px solid #e2e8f0',
              marginBottom: 14,
              fontSize: 13,
            }}
          >
            <div>
              <span style={{ color: '#64748b' }}>Format: </span>
              <strong>OZLVCF0{reader.version}</strong>
            </div>
            <div>
              <span style={{ color: '#64748b' }}>Contig: </span>
              <strong>{reader.header.contig}</strong>
            </div>
            <div>
              <span style={{ color: '#64748b' }}>Samples: </span>
              <strong>{reader.header.num_samples === 0 ? '0 (sites-only)' : reader.header.num_samples.toLocaleString()}</strong>
            </div>
            <div>
              <span style={{ color: '#64748b' }}>Chunks: </span>
              <strong>{reader.header.num_chunks}</strong>
            </div>
            <div>
              <span style={{ color: '#64748b' }}>Container Size: </span>
              <strong>{fmtBytes(reader.fileSize)}</strong>
            </div>
            <div>
              <span style={{ color: '#64748b' }}>Hot INFO Streams: </span>
              <strong>{hotSpecs.length}</strong>
            </div>
          </div>

          {/* Hot INFO Column Picker (OZLVCF03) */}
          {hotSpecs.length > 0 && (
            <div
              style={{
                padding: '10px 14px',
                borderRadius: 8,
                background: '#f8fafc',
                border: '1px solid #e2e8f0',
                marginBottom: 14,
              }}
            >
              <div style={{ fontSize: 12, fontWeight: 600, color: '#334155', marginBottom: 8 }}>
                Section A2 — Select Hot INFO Sub-Streams to Fetch (Cold INFO skipped until row click):
              </div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                {hotSpecs.map((f) => {
                  const checked = selectedHotCols.includes(f.name);
                  return (
                    <label
                      key={f.name}
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 5,
                        padding: '4px 9px',
                        borderRadius: 6,
                        border: checked ? '1px solid #2563eb' : '1px solid #cbd5e1',
                        background: checked ? '#eff6ff' : '#fff',
                        fontSize: 12,
                        cursor: 'pointer',
                      }}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => {
                          const next = checked
                            ? selectedHotCols.filter((c) => c !== f.name)
                            : [...selectedHotCols, f.name];
                          setSelectedHotCols(next);
                          void runQuery(reader, startPos, endPos, next);
                        }}
                      />
                      <span style={{ fontFamily: 'monospace', fontWeight: 600 }}>{f.name}</span>
                      <span style={{ color: '#64748b', fontSize: 11 }}>({f.type})</span>
                    </label>
                  );
                })}
              </div>
            </div>
          )}

          {/* Region + rsID Bar */}
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, alignItems: 'center', marginBottom: 14 }}>
            <label style={{ fontSize: 13, color: '#475569' }}>
              Start:{' '}
              <input
                type="number"
                value={startPos}
                onChange={(e) => setStartPos(parseInt(e.target.value, 10) || 1)}
                style={{ width: 120, padding: '6px 8px', borderRadius: 6, border: '1px solid #cbd5e1', fontFamily: 'monospace' }}
              />
            </label>
            <label style={{ fontSize: 13, color: '#475569' }}>
              End:{' '}
              <input
                type="number"
                value={endPos}
                onChange={(e) => setEndPos(parseInt(e.target.value, 10) || 1)}
                style={{ width: 120, padding: '6px 8px', borderRadius: 6, border: '1px solid #cbd5e1', fontFamily: 'monospace' }}
              />
            </label>
            <button
              onClick={() => void runQuery(reader, startPos, endPos, selectedHotCols)}
              disabled={loadingQuery}
              style={{
                padding: '6px 14px',
                borderRadius: 6,
                border: 'none',
                background: '#0f172a',
                color: '#fff',
                fontWeight: 600,
                fontSize: 13,
                cursor: 'pointer',
              }}
            >
              {loadingQuery ? 'Fetching…' : 'Query Region'}
            </button>
            <button
              onClick={() => {
                const span = Math.max(100000, endPos - startPos);
                const ns = startPos + span;
                const ne = endPos + span;
                setStartPos(ns);
                setEndPos(ne);
                void runQuery(reader, ns, ne, selectedHotCols);
              }}
              style={{
                padding: '6px 10px',
                borderRadius: 6,
                border: '1px solid #cbd5e1',
                background: '#fff',
                fontSize: 12,
                cursor: 'pointer',
              }}
            >
              Pan Right →
            </button>

            <div style={{ marginLeft: 'auto', display: 'flex', gap: 6, alignItems: 'center' }}>
              <input
                type="text"
                value={rsidInput}
                onChange={(e) => setRsidInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void handleRsIdSearch();
                }}
                placeholder="Bloom ID search (e.g. rs1799950)"
                style={{ width: 210, padding: '6px 8px', borderRadius: 6, border: '1px solid #cbd5e1', fontSize: 12 }}
              />
              <button
                onClick={() => void handleRsIdSearch()}
                disabled={loadingQuery || !rsidInput.trim()}
                style={{
                  padding: '6px 10px',
                  borderRadius: 6,
                  border: '1px solid #cbd5e1',
                  background: '#fff',
                  fontSize: 12,
                  fontWeight: 600,
                  cursor: 'pointer',
                }}
              >
                Search ID
              </button>
            </div>
          </div>

          {rsidNote && (
            <div style={{ padding: '8px 12px', borderRadius: 6, background: '#f0fdf4', border: '1px solid #bbf7d0', color: '#166534', fontSize: 13, marginBottom: 12 }}>
              {rsidNote}
            </div>
          )}

          {/* Live Telemetry Bar */}
          {telemetry && batch && (
            <div
              style={{
                display: 'flex',
                flexWrap: 'wrap',
                gap: 20,
                padding: '10px 16px',
                borderRadius: 8,
                background: '#0f172a',
                color: '#f8fafc',
                fontSize: 13,
                marginBottom: 14,
              }}
            >
              <div>
                <span style={{ color: '#94a3b8' }}>Wire Bytes: </span>
                <strong style={{ color: '#4ade80' }}>{fmtBytes(telemetry.bytesTransferred)}</strong>
              </div>
              <div>
                <span style={{ color: '#94a3b8' }}>Range Reqs: </span>
                <strong>{telemetry.httpRequests}</strong>
              </div>
              <div>
                <span style={{ color: '#94a3b8' }}>Fetch: </span>
                <strong>{telemetry.fetchMs.toFixed(1)} ms</strong>
              </div>
              <div>
                <span style={{ color: '#94a3b8' }}>WASM Decode: </span>
                <strong>{telemetry.decodeMs.toFixed(1)} ms</strong>
              </div>
              <div>
                <span style={{ color: '#94a3b8' }}>Variants: </span>
                <strong>{batch.count.toLocaleString()}</strong>
              </div>
              <div style={{ marginLeft: 'auto', color: '#93c5fd' }}>
                {reader.header.num_samples === 0
                  ? 'Skipped: Cold INFO QC histograms (Stream 6)'
                  : `Skipped: ${reader.header.num_samples.toLocaleString()}-sample FORMAT/GT (Streams 5 & 7)`}
              </div>
            </div>
          )}

          {/* Lazy Row Detail Drawer */}
          {(detailLoading || detailData) && (
            <div
              style={{
                padding: '12px 16px',
                borderRadius: 8,
                background: '#fffbeb',
                border: '1px solid #fde68a',
                marginBottom: 14,
                fontSize: 13,
              }}
            >
              {detailLoading ? (
                <span>Lazy-fetching Stream {reader.header.num_samples > 0 ? '5+7 (Genotypes)' : '6 (Cold INFO)'}…</span>
              ) : detailData?.kind === 'info' ? (
                <div>
                  <div style={{ fontWeight: 600, marginBottom: 6 }}>
                    Lazy Cold INFO at {reader.header.contig}:{detailData.pos.toLocaleString()} ·{' '}
                    <span style={{ color: '#0369a1' }}>
                      {fmtBytes(detailData.telemetry.bytesTransferred)} ({detailData.telemetry.httpRequests} Range req,{' '}
                      {(detailData.telemetry.fetchMs + detailData.telemetry.decodeMs).toFixed(1)} ms)
                    </span>
                  </div>
                  <div
                    style={{
                      maxHeight: 140,
                      overflow: 'auto',
                      fontFamily: 'monospace',
                      fontSize: 11,
                      background: '#fff',
                      padding: 8,
                      borderRadius: 6,
                      border: '1px solid #fcd34d',
                      wordBreak: 'break-all',
                    }}
                  >
                    {detailData.coldInfo}
                  </div>
                </div>
              ) : detailData?.gtSummary ? (
                <div>
                  <div style={{ fontWeight: 600, marginBottom: 6 }}>
                    Lazy Genotypes ({reader.header.num_samples.toLocaleString()} samples) at {reader.header.contig}:
                    {detailData.pos.toLocaleString()} ·{' '}
                    <span style={{ color: '#0369a1' }}>
                      {fmtBytes(detailData.telemetry.bytesTransferred)} ({detailData.telemetry.httpRequests} Range req,{' '}
                      {(detailData.telemetry.fetchMs + detailData.telemetry.decodeMs).toFixed(1)} ms)
                    </span>
                  </div>
                  <div style={{ display: 'flex', gap: 16, marginBottom: 6 }}>
                    <span>0/0: <strong>{detailData.gtSummary.homRef.toLocaleString()}</strong></span>
                    <span>0/1: <strong>{detailData.gtSummary.het.toLocaleString()}</strong></span>
                    <span>1/1: <strong>{detailData.gtSummary.homAlt.toLocaleString()}</strong></span>
                    {detailData.gtSummary.other > 0 && (
                      <span>Other/Missing: <strong>{detailData.gtSummary.other.toLocaleString()}</strong></span>
                    )}
                  </div>
                  <div style={{ fontFamily: 'monospace', fontSize: 11, color: '#475569' }}>
                    {detailData.gtSummary.samplePreview.join(' · ')}
                  </div>
                </div>
              ) : null}
            </div>
          )}

          {/* Visual Overview Strip (@ozl/vcf-widgets) */}
          {batch && visualVariants.length > 0 && (
            <div
              style={{
                border: '1px solid #e2e8f0',
                borderRadius: 8,
                background: '#ffffff',
                marginBottom: 14,
                overflow: 'hidden',
              }}
            >
              <div
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  padding: '8px 12px',
                  background: '#f8fafc',
                  borderBottom: showVisuals ? '1px solid #e2e8f0' : 'none',
                }}
              >
                <span style={{ fontSize: 12.5, fontWeight: 700, color: '#0f172a' }}>
                  Visual Overview (<code>@ozl/vcf-widgets</code>){' '}
                  {afBucket !== 'all' && (
                    <span style={{ fontWeight: 500, color: '#2563eb' }}>
                      · AF filter active ({filteredVisual.length.toLocaleString()} shown)
                    </span>
                  )}
                </span>
                <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                  {afBucket !== 'all' && (
                    <button
                      onClick={() => setAfBucket('all')}
                      style={{
                        padding: '2px 8px',
                        borderRadius: 5,
                        border: 'none',
                        background: '#dbeafe',
                        color: '#1d4ed8',
                        fontSize: 11.5,
                        fontWeight: 600,
                        cursor: 'pointer',
                      }}
                    >
                      Clear AF Filter
                    </button>
                  )}
                  <button
                    onClick={() => setShowVisuals((x) => !x)}
                    style={{
                      padding: '2px 8px',
                      borderRadius: 5,
                      border: '1px solid #cbd5e1',
                      background: '#ffffff',
                      color: '#334155',
                      fontSize: 11.5,
                      cursor: 'pointer',
                    }}
                  >
                    {showVisuals ? 'Hide Charts' : 'Show Charts'}
                  </button>
                </div>
              </div>
              {showVisuals && (
                <div style={{ padding: 12 }}>
                  {customGene && (
                    <div style={{ marginBottom: 8 }}>
                      <GeneExonTrack
                        gene={customGene}
                        regionStart={startPos}
                        regionEnd={endPos}
                        height={46}
                        onSelectExon={(es, ee) => {
                          const pad = Math.max(400, Math.round((ee - es) * 0.25));
                          const ns = Math.max(1, es - pad);
                          const ne = ee + pad;
                          setStartPos(ns);
                          setEndPos(ne);
                          void runQuery(reader, ns, ne, selectedHotCols);
                        }}
                      />
                    </div>
                  )}
                  <div
                    style={{
                      display: 'grid',
                      gridTemplateColumns: 'minmax(0, 2fr) minmax(260px, 1fr)',
                      gap: 12,
                      alignItems: 'start',
                    }}
                  >
                    <VariantLollipopTrack
                      variants={filteredVisual}
                      regionStart={startPos}
                      regionEnd={endPos}
                      selectedPos={selectedIdx !== null ? batch.pos[selectedIdx] : null}
                      height={155}
                      palette={palette}
                      onSelectVariant={(v) => void handleInspectRow(v.index)}
                      onBrushRange={(ns, ne) => {
                        setStartPos(ns);
                        setEndPos(ne);
                        void runQuery(reader, ns, ne, selectedHotCols);
                      }}
                    />
                    <AlleleFrequencySpectrum
                      variants={visualVariants}
                      activeBucket={afBucket}
                      onSelectBucket={setAfBucket}
                    />
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Variant Table */}
          {batch && (
            <div style={{ overflowX: 'auto', border: '1px solid #e2e8f0', borderRadius: 8, background: '#fff' }}>
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12.5 }}>
                <thead>
                  <tr style={{ background: '#f8fafc', borderBottom: '1px solid #e2e8f0', textAlign: 'left' }}>
                    <th style={{ padding: '8px 10px' }}>Position</th>
                    <th style={{ padding: '8px 10px' }}>Alleles</th>
                    <th style={{ padding: '8px 10px' }}>FILTER</th>
                    <th style={{ padding: '8px 10px' }}>AF</th>
                    {selectedHotCols.map((col) => (
                      <th key={col} style={{ padding: '8px 10px', fontFamily: 'monospace' }}>
                        {col}
                      </th>
                    ))}
                    <th style={{ padding: '8px 10px' }}>Inspect</th>
                  </tr>
                </thead>
                <tbody>
                  {rowsShown === 0 ? (
                    <tr>
                      <td colSpan={5 + selectedHotCols.length} style={{ padding: 24, textAlign: 'center', color: '#64748b' }}>
                        No variants in {reader.header.contig}:{startPos.toLocaleString()}-{endPos.toLocaleString()}.
                      </td>
                    </tr>
                  ) : (
                    Array.from({ length: rowsShown }, (_, i) => {
                      const isSel = selectedIdx === i;
                      const ref = batch.ref?.[i] ?? '';
                      const alt = batch.alt?.[i] ?? '';
                      const allelesStr =
                        ref.length + alt.length > 24 ? `${ref.slice(0, 10)}…>${alt.slice(0, 10)}…` : `${ref}>${alt}`;
                      const afVal = batch.af?.[i];
                      return (
                        <tr
                          key={`${batch.pos[i]}-${i}`}
                          onClick={() => void handleInspectRow(i)}
                          style={{
                            borderBottom: '1px solid #f1f5f9',
                            background: isSel ? '#fefce8' : i % 2 === 0 ? '#fff' : '#fafafa',
                            cursor: 'pointer',
                          }}
                        >
                          <td style={{ padding: '7px 10px', fontFamily: 'monospace', fontWeight: 600 }}>
                            {reader.header.contig}:{batch.pos[i].toLocaleString()}
                          </td>
                          <td style={{ padding: '7px 10px', fontFamily: 'monospace' }}>{allelesStr}</td>
                          <td style={{ padding: '7px 10px' }}>{batch.filter?.[i] ?? '.'}</td>
                          <td style={{ padding: '7px 10px', fontFamily: 'monospace' }}>
                            {afVal === undefined || Number.isNaN(afVal)
                              ? '—'
                              : afVal === 0
                              ? '0'
                              : afVal < 0.001
                              ? afVal.toExponential(2)
                              : afVal.toFixed(4)}
                          </td>
                          {selectedHotCols.map((col) => {
                            const colData = batch.hotInfo?.[col];
                            const rawVal = colData ? colData[i] : undefined;
                            const s = fmtHotVal(rawVal, hotTypeMap.get(col) ?? 'str');
                            return (
                              <td
                                key={col}
                                style={{
                                  padding: '7px 10px',
                                  maxWidth: 240,
                                  overflow: 'hidden',
                                  textOverflow: 'ellipsis',
                                  whiteSpace: 'nowrap',
                                }}
                                title={s}
                              >
                                {s}
                              </td>
                            );
                          })}
                          <td style={{ padding: '7px 10px', color: '#2563eb', fontWeight: 600 }}>
                            {reader.header.num_samples > 0 ? 'GT →' : 'Cold INFO →'}
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
              {batch.count > rowsShown && (
                <div style={{ padding: '8px 12px', fontSize: 12, color: '#64748b', background: '#f8fafc', borderTop: '1px solid #e2e8f0' }}>
                  Showing first {rowsShown.toLocaleString()} of {batch.count.toLocaleString()} variants in region.
                </div>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}
