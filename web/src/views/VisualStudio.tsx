import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { OzlVcfReader, type QueryTelemetry, type StreamName } from '@ozl/vcf';
import {
  AlleleFrequencySpectrum,
  AncestryComparisonChart,
  CATEGORY_META,
  ConsequenceBreakdownBar,
  GenotypeHaplotypeStrip,
  VariantDensityBrush,
  VariantLollipopTrack,
  extractVisualVariants,
  filterVisualVariants,
  type AfBucketId,
  type ImpactCategory,
  type VisualVariant,
} from '@ozl/vcf-widgets';

interface StudioPreset {
  id: 'gnomad' | 'clinvar' | '1kgp3';
  label: string;
  subtitle: string;
  badge: string;
  url: string;
  defaultStart: number;
  defaultEnd: number;
  hotStreams: string[];
}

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

function fmtAf(af: number): string {
  if (!Number.isFinite(af) || af === 0) return '0';
  if (af < 1e-4) return af.toExponential(2);
  return `${(af * 100).toFixed(2)}%`;
}

function pickDefaultVariant(variants: VisualVariant[], presetId: string): VisualVariant | null {
  if (variants.length === 0) return null;
  if (presetId === 'gnomad') {
    // Prefer a missense/pLoF variant with multiple non-zero ancestries for a rich ancestry chart
    const enriched = variants.find((v) => {
      if (!v.ancestryAf) return false;
      const vals = Object.values(v.ancestryAf).filter((x): x is number => typeof x === 'number' && x > 0);
      return vals.length >= 3 && (v.category === 'missense' || v.category === 'plof');
    });
    if (enriched) return enriched;
    const anyMulti = variants.find((v) => {
      if (!v.ancestryAf) return false;
      const vals = Object.values(v.ancestryAf).filter((x): x is number => typeof x === 'number' && x > 0);
      return vals.length >= 2;
    });
    if (anyMulti) return anyMulti;
  }
  if (presetId === 'clinvar') {
    const path = variants.find((v) => v.category === 'pathogenic');
    if (path) return path;
    const lp = variants.find((v) => v.category === 'likely_pathogenic');
    if (lp) return lp;
  }
  if (presetId === '1kgp3') {
    // Pick a polymorphic variant (5%–45% AF) so 2,504-sample Canvas shows vivid 0|0, 0|1, 1|1 mix
    const poly = variants.find((v) => v.af >= 0.05 && v.af <= 0.45);
    if (poly) return poly;
  }
  return variants[0];
}

const EMBED_HTML_SNIPPET = `<!-- Zero-build static HTML using @ozl/vcf + @ozl/vcf-widgets Web Components -->
<ozl-lollipop id="lollipop"></ozl-lollipop>
<ozl-af-spectrum id="spectrum"></ozl-af-spectrum>
<ozl-ancestry-bars id="ancestry"></ozl-ancestry-bars>

<script type="module">
  import { OzlVcfReader } from '@ozl/vcf';
  import { extractVisualVariants, registerOzlWidgets } from '@ozl/vcf-widgets';
  registerOzlWidgets();

  const reader = await OzlVcfReader.open('https://huggingface.co/datasets/.../chr21.vcf.ozl');
  const { variants } = await reader.queryRegion(25880000, 26172000, [
    'pos', 'alleles', 'qual', 'af', 'info:vep_summary', 'info:AF_afr', 'info:AF_nfe', 'info:AF_eas'
  ]);
  const visual = extractVisualVariants(variants);

  const lol = document.getElementById('lollipop');
  lol.data = { variants: visual, regionStart: 25880000, regionEnd: 26172000 };
  lol.addEventListener('ozl-select-variant', (e) => {
    document.getElementById('ancestry').variant = e.detail;
  });
  document.getElementById('spectrum').data = { variants: visual, activeBucket: 'all' };
</script>`;

const EMBED_REACT_SNIPPET = `import { OzlVcfReader } from '@ozl/vcf';
import {
  VariantLollipopTrack,
  AlleleFrequencySpectrum,
  ConsequenceBreakdownBar,
  AncestryComparisonChart,
  GenotypeHaplotypeStrip,
  extractVisualVariants,
} from '@ozl/vcf-widgets/react';

// Inside your component after reader.queryRegion(...):
<VariantLollipopTrack
  variants={filteredVariants}
  regionStart={start}
  regionEnd={end}
  selectedPos={selected?.pos}
  onSelectVariant={setSelected}
  onBrushRange={(s, e) => requeryRegion(s, e)}
/>`;

export function VisualStudio() {
  const dataBase = useMemo(() => getDataBase(), []);
  const presets: StudioPreset[] = useMemo(
    () => [
      {
        id: 'gnomad',
        label: 'gnomAD v4.1 Exomes · APP',
        subtitle: 'chr21 · Ancestry AF bars + VEP severity lollipop',
        badge: 'OZLVCF03 · Sites-Only',
        url: `${dataBase}/data/corpus/gnomad_v41_chr21_demo.vcf.ozl`,
        defaultStart: 25880000,
        defaultEnd: 26172000,
        hotStreams: ['vep_summary', 'AC', 'AN', 'nhomalt', 'grpmax', 'AF_afr', 'AF_amr', 'AF_eas', 'AF_nfe', 'AF_sas'],
      },
      {
        id: 'clinvar',
        label: 'ClinVar GRCh37 · BRCA1',
        subtitle: 'chr17 · Pathogenic / VUS / Benign triage',
        badge: 'OZLVCF03 · Clinical',
        url: `${dataBase}/data/corpus/clinvar_chr17.vcf.ozl`,
        defaultStart: 41196312,
        defaultEnd: 41277500,
        hotStreams: ['CLNSIG', 'GENEINFO', 'CLNDN', 'CLNREVSTAT'],
      },
      {
        id: '1kgp3',
        label: '1000 Genomes · BRCA1 (2,504s)',
        subtitle: 'chr17 · Lazy Canvas 2,504-sample haplotype grid',
        badge: 'OZLVCF02 · Multi-Sample',
        url: `${dataBase}/data/corpus/1kgp3_chr17.vcf.ozl`,
        defaultStart: 41196312,
        defaultEnd: 41277500,
        hotStreams: [],
      },
    ],
    [dataBase]
  );

  const [activeId, setActiveId] = useState<string>('gnomad');
  const [activeTitle, setActiveTitle] = useState<string>(presets[0].label);
  const [reader, setReader] = useState<OzlVcfReader | null>(null);
  const [activeHotStreams, setActiveHotStreams] = useState<string[]>(presets[0].hotStreams);
  const [defaultSpan, setDefaultSpan] = useState<{ start: number; end: number }>({
    start: presets[0].defaultStart,
    end: presets[0].defaultEnd,
  });
  const [region, setRegion] = useState<{ start: number; end: number }>({
    start: presets[0].defaultStart,
    end: presets[0].defaultEnd,
  });

  const [allVariants, setAllVariants] = useState<VisualVariant[]>([]);
  const [telemetry, setTelemetry] = useState<QueryTelemetry | null>(null);
  const [loading, setLoading] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);

  const [afBucket, setAfBucket] = useState<AfBucketId>('all');
  const [category, setCategory] = useState<ImpactCategory | 'all'>('all');
  const [textFilter, setTextFilter] = useState<string>('');
  const [selected, setSelected] = useState<VisualVariant | null>(null);

  // Lazy detail state (genotypes for multi-sample, or cold INFO for sites-only)
  const [detailLoading, setDetailLoading] = useState<boolean>(false);
  const [gtDetail, setGtDetail] = useState<{
    pos: number;
    gtStrings: string[];
    sampleNames: string[];
    telemetry: QueryTelemetry;
  } | null>(null);
  const [coldInfoDetail, setColdInfoDetail] = useState<{
    pos: number;
    info: string;
    telemetry: QueryTelemetry;
  } | null>(null);

  const [showEmbed, setShowEmbed] = useState<boolean>(false);
  const [embedTab, setEmbedTab] = useState<'html' | 'react'>('html');
  const [copiedEmbed, setCopiedEmbed] = useState<boolean>(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const reqSeqRef = useRef<number>(0);

  const loadGenotypesFor = useCallback(async (rdr: OzlVcfReader, v: VisualVariant) => {
    if (rdr.header.num_samples === 0) return;
    setDetailLoading(true);
    try {
      const res = await rdr.getGenotypes(v.pos, { bypassCache: false });
      setGtDetail({
        pos: v.pos,
        gtStrings: res.gtStrings ?? Array.from(res.gt, (x) => String(x)),
        sampleNames: rdr.header.sample_names,
        telemetry: res.telemetry,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setDetailLoading(false);
    }
  }, []);

  const loadColdInfoFor = useCallback(async (rdr: OzlVcfReader, v: VisualVariant) => {
    setDetailLoading(true);
    try {
      const res = await rdr.queryRegion(v.pos, v.pos, ['pos', 'info'], { bypassCache: true });
      setColdInfoDetail({
        pos: v.pos,
        info: res.variants.info?.[0] ?? '.',
        telemetry: res.telemetry,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setDetailLoading(false);
    }
  }, []);

  const runRegionQuery = useCallback(
    async (rdr: OzlVcfReader, start: number, end: number, hotNames: string[], presetId: string) => {
      const seq = ++reqSeqRef.current;
      setLoading(true);
      setError(null);
      setColdInfoDetail(null);
      setGtDetail(null);
      try {
        const streams: StreamName[] = ['pos', 'alleles', 'qual', 'af'];
        for (const h of hotNames) streams.push(`info:${h}`);
        const res = await rdr.queryRegion(start, end, streams, { bypassCache: true });
        if (seq !== reqSeqRef.current) return;

        const visual = extractVisualVariants(res.variants);
        setAllVariants(visual);
        setTelemetry(res.telemetry);
        setRegion({ start, end });

        const def = pickDefaultVariant(visual, presetId);
        setSelected(def);
        if (def && rdr.header.num_samples > 0) {
          void loadGenotypesFor(rdr, def);
        }
      } catch (err) {
        if (seq === reqSeqRef.current) {
          setError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (seq === reqSeqRef.current) {
          setLoading(false);
        }
      }
    },
    [loadGenotypesFor]
  );

  const openPreset = useCallback(
    async (preset: StudioPreset) => {
      setActiveId(preset.id);
      setActiveTitle(preset.label);
      setAfBucket('all');
      setCategory('all');
      setTextFilter('');
      setLoading(true);
      setError(null);
      try {
        const rdr = await OzlVcfReader.open(preset.url, {
          wasmUrl: `${import.meta.env.BASE_URL}ozl_dec.wasm`,
        });
        const availHot = new Set((rdr.header.hot_info_fields ?? []).map((f) => f.name));
        const usableHot = preset.hotStreams.filter((h) => availHot.has(h));
        setReader(rdr);
        setActiveHotStreams(usableHot);
        setDefaultSpan({ start: preset.defaultStart, end: preset.defaultEnd });
        await runRegionQuery(rdr, preset.defaultStart, preset.defaultEnd, usableHot, preset.id);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
        setLoading(false);
      }
    },
    [runRegionQuery]
  );

  const openLocalFile = useCallback(
    async (file: File) => {
      setActiveId('local');
      setActiveTitle(`Local: ${file.name}`);
      setAfBucket('all');
      setCategory('all');
      setTextFilter('');
      setLoading(true);
      setError(null);
      try {
        const rdr = await OzlVcfReader.openFile(file, {
          wasmUrl: `${import.meta.env.BASE_URL}ozl_dec.wasm`,
        });
        const first = rdr.chunks[0];
        const last = rdr.chunks[rdr.chunks.length - 1];
        const s = first ? first.startPos : 1;
        const e = first ? Math.min(first.startPos + 250000, last?.endPos ?? first.endPos) : 250000;
        const hot = (rdr.header.hot_info_fields ?? []).slice(0, 10).map((f) => f.name);
        setReader(rdr);
        setActiveHotStreams(hot);
        setDefaultSpan({ start: s, end: e });
        await runRegionQuery(rdr, s, e, hot, 'local');
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
        setLoading(false);
      }
    },
    [runRegionQuery]
  );

  useEffect(() => {
    void openPreset(presets[0]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const filteredVariants = useMemo(
    () =>
      filterVisualVariants(allVariants, {
        afBucket,
        category,
        query: textFilter,
      }),
    [allVariants, afBucket, category, textFilter]
  );

  const handleBrushRange = useCallback(
    (s: number, e: number) => {
      if (!reader) return;
      void runRegionQuery(reader, s, e, activeHotStreams, activeId);
    },
    [reader, activeHotStreams, activeId, runRegionQuery]
  );

  const handleSelectVariant = useCallback(
    (v: VisualVariant) => {
      setSelected(v);
      setColdInfoDetail(null);
      if (reader && reader.header.num_samples > 0) {
        void loadGenotypesFor(reader, v);
      } else {
        setGtDetail(null);
      }
    },
    [reader, loadGenotypesFor]
  );

  const isZoomed = region.start !== defaultSpan.start || region.end !== defaultSpan.end;
  const hasFilters = afBucket !== 'all' || category !== 'all' || textFilter.trim().length > 0;
  const rowsShown = Math.min(filteredVariants.length, 120);

  return (
    <div style={{ maxWidth: 1240, margin: '0 auto', padding: '22px 20px 64px', color: '#0f172a' }}>
      {/* Header */}
      <div
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          justifyContent: 'space-between',
          alignItems: 'flex-end',
          gap: 12,
          marginBottom: 16,
        }}
      >
        <div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4 }}>
            <h1 style={{ fontSize: 22, fontWeight: 700, margin: 0 }}>Visual Studio</h1>
            <span
              style={{
                fontSize: 11,
                fontWeight: 700,
                padding: '2px 8px',
                borderRadius: 99,
                background: '#dbeafe',
                color: '#1d4ed8',
                fontFamily: 'monospace',
              }}
            >
              @ozl/vcf-widgets
            </span>
          </div>
          <p style={{ margin: 0, color: '#475569', fontSize: 13.5 }}>
            Interactive SVG &amp; Canvas widgets streaming directly from static <code>.vcf.ozl</code> HTTP Range reads.
            Drag on the lollipop track to zoom, click bars to cross-filter, and inspect ancestry or 2,504-sample haplotypes.
          </p>
        </div>

        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          <input
            ref={fileInputRef}
            type="file"
            accept=".ozl,.vcf.ozl"
            style={{ display: 'none' }}
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) void openLocalFile(f);
            }}
          />
          <button
            onClick={() => fileInputRef.current?.click()}
            style={{
              padding: '7px 12px',
              borderRadius: 7,
              border: '1px solid #cbd5e1',
              background: '#ffffff',
              color: '#0f172a',
              fontSize: 12.5,
              fontWeight: 600,
              cursor: 'pointer',
            }}
          >
            Drop / Open Local .vcf.ozl
          </button>
          <button
            onClick={() => setShowEmbed((x) => !x)}
            style={{
              padding: '7px 12px',
              borderRadius: 7,
              border: '1px solid #2563eb',
              background: showEmbed ? '#2563eb' : '#eff6ff',
              color: showEmbed ? '#ffffff' : '#1d4ed8',
              fontSize: 12.5,
              fontWeight: 600,
              cursor: 'pointer',
            }}
          >
            {showEmbed ? 'Hide Embed Code' : '</> Embed Widgets'}
          </button>
        </div>
      </div>

      {/* Dataset Preset Tabs */}
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))',
          gap: 10,
          marginBottom: 14,
        }}
      >
        {presets.map((p) => {
          const isActive = activeId === p.id;
          return (
            <button
              key={p.id}
              onClick={() => void openPreset(p)}
              style={{
                textAlign: 'left',
                padding: '10px 13px',
                borderRadius: 8,
                border: isActive ? '2px solid #2563eb' : '1px solid #cbd5e1',
                background: isActive ? '#eff6ff' : '#ffffff',
                cursor: 'pointer',
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6, marginBottom: 3 }}>
                <span style={{ fontWeight: 700, fontSize: 13.5, color: '#0f172a' }}>{p.label}</span>
                <span
                  style={{
                    fontSize: 10.5,
                    fontWeight: 600,
                    padding: '2px 7px',
                    borderRadius: 99,
                    background: p.badge.includes('OZLVCF03') ? '#dcfce7' : '#e0e7ff',
                    color: p.badge.includes('OZLVCF03') ? '#166534' : '#3730a3',
                    whiteSpace: 'nowrap',
                  }}
                >
                  {p.badge}
                </span>
              </div>
              <div style={{ fontSize: 12, color: '#475569' }}>{p.subtitle}</div>
            </button>
          );
        })}
      </div>

      {/* Collapsible Embed Snippet Card */}
      {showEmbed && (
        <div
          style={{
            marginBottom: 14,
            padding: 14,
            borderRadius: 8,
            background: '#0f172a',
            color: '#e2e8f0',
            border: '1px solid #334155',
          }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
            <div style={{ display: 'flex', gap: 8 }}>
              <button
                onClick={() => setEmbedTab('html')}
                style={{
                  padding: '4px 10px',
                  borderRadius: 6,
                  border: 'none',
                  background: embedTab === 'html' ? '#2563eb' : '#1e293b',
                  color: '#fff',
                  fontSize: 12,
                  fontWeight: 600,
                  cursor: 'pointer',
                }}
              >
                HTML Web Components (Zero-Build)
              </button>
              <button
                onClick={() => setEmbedTab('react')}
                style={{
                  padding: '4px 10px',
                  borderRadius: 6,
                  border: 'none',
                  background: embedTab === 'react' ? '#2563eb' : '#1e293b',
                  color: '#fff',
                  fontSize: 12,
                  fontWeight: 600,
                  cursor: 'pointer',
                }}
              >
                React Wrappers (@ozl/vcf-widgets/react)
              </button>
            </div>
            <button
              onClick={() => {
                const txt = embedTab === 'html' ? EMBED_HTML_SNIPPET : EMBED_REACT_SNIPPET;
                void navigator.clipboard?.writeText(txt);
                setCopiedEmbed(true);
                setTimeout(() => setCopiedEmbed(false), 1800);
              }}
              style={{
                padding: '4px 10px',
                borderRadius: 6,
                border: '1px solid #475569',
                background: '#1e293b',
                color: '#f8fafc',
                fontSize: 12,
                cursor: 'pointer',
              }}
            >
              {copiedEmbed ? 'Copied ✓' : 'Copy Snippet'}
            </button>
          </div>
          <pre
            style={{
              margin: 0,
              overflowX: 'auto',
              fontSize: 11.5,
              lineHeight: 1.5,
              fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
              color: '#cbd5e1',
            }}
          >
            {embedTab === 'html' ? EMBED_HTML_SNIPPET : EMBED_REACT_SNIPPET}
          </pre>
        </div>
      )}

      {error && (
        <div
          role="alert"
          style={{
            padding: '10px 14px',
            borderRadius: 8,
            background: '#fef2f2',
            border: '1px solid #fecaca',
            color: '#991b1b',
            fontSize: 13,
            marginBottom: 14,
          }}
        >
          {error}
        </div>
      )}

      {/* Telemetry & Active Filter Ribbon */}
      <div
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          gap: 16,
          alignItems: 'center',
          padding: '9px 14px',
          borderRadius: 8,
          background: '#0f172a',
          color: '#f8fafc',
          fontSize: 12.5,
          marginBottom: 14,
        }}
      >
        <div>
          <span style={{ color: '#94a3b8' }}>Region: </span>
          <strong style={{ fontFamily: 'monospace' }}>
            {reader ? `${reader.header.contig}:${region.start.toLocaleString()}-${region.end.toLocaleString()}` : '…'}
          </strong>
        </div>
        {telemetry && (
          <>
            <div>
              <span style={{ color: '#94a3b8' }}>Wire: </span>
              <strong style={{ color: '#4ade80' }}>{fmtBytes(telemetry.bytesTransferred)}</strong>
            </div>
            <div>
              <span style={{ color: '#94a3b8' }}>Reqs: </span>
              <strong>{telemetry.httpRequests}</strong>
            </div>
            <div>
              <span style={{ color: '#94a3b8' }}>Fetch+WASM: </span>
              <strong>{(telemetry.fetchMs + telemetry.decodeMs).toFixed(1)} ms</strong>
            </div>
          </>
        )}
        <div>
          <span style={{ color: '#94a3b8' }}>Showing: </span>
          <strong>
            {filteredVariants.length.toLocaleString()} / {allVariants.length.toLocaleString()}
          </strong>
        </div>

        <div style={{ marginLeft: 'auto', display: 'flex', gap: 8, alignItems: 'center' }}>
          {loading && <span style={{ color: '#93c5fd', fontWeight: 600 }}>Streaming Range…</span>}
          {isZoomed && reader && (
            <button
              onClick={() => void runRegionQuery(reader, defaultSpan.start, defaultSpan.end, activeHotStreams, activeId)}
              style={{
                padding: '3px 9px',
                borderRadius: 6,
                border: '1px solid #475569',
                background: '#1e293b',
                color: '#f8fafc',
                fontSize: 11.5,
                cursor: 'pointer',
              }}
            >
              Reset Zoom
            </button>
          )}
          {hasFilters && (
            <button
              onClick={() => {
                setAfBucket('all');
                setCategory('all');
                setTextFilter('');
              }}
              style={{
                padding: '3px 9px',
                borderRadius: 6,
                border: 'none',
                background: '#2563eb',
                color: '#ffffff',
                fontSize: 11.5,
                fontWeight: 600,
                cursor: 'pointer',
              }}
            >
              Clear Filters
            </button>
          )}
        </div>
      </div>

      {/* Hero Card: Lollipop Coordinate Track + Density Brush */}
      <div
        style={{
          padding: 14,
          borderRadius: 10,
          background: '#ffffff',
          border: '1px solid #e2e8f0',
          marginBottom: 14,
        }}
      >
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            marginBottom: 8,
            fontSize: 12.5,
          }}
        >
          <span style={{ fontWeight: 700, color: '#0f172a' }}>
            {activeTitle} · Variant Lollipop Track{' '}
            <span style={{ fontWeight: 400, color: '#64748b' }}>
              (Y = −log₁₀(AF), drag to zoom via HTTP Range, click dot to inspect)
            </span>
          </span>
        </div>

        <VariantLollipopTrack
          variants={filteredVariants}
          regionStart={region.start}
          regionEnd={region.end}
          selectedPos={selected?.pos ?? null}
          height={210}
          onSelectVariant={handleSelectVariant}
          onBrushRange={handleBrushRange}
        />

        <div style={{ marginTop: 8 }}>
          <VariantDensityBrush
            variants={allVariants}
            regionStart={region.start}
            regionEnd={region.end}
            height={52}
            onBrushRange={handleBrushRange}
          />
        </div>
      </div>

      {/* 2-Column Interactive Cross-Filter Row */}
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(340px, 1fr))',
          gap: 14,
          marginBottom: 14,
        }}
      >
        <div style={{ padding: 14, borderRadius: 10, background: '#ffffff', border: '1px solid #e2e8f0' }}>
          <AlleleFrequencySpectrum
            variants={category === 'all' ? allVariants : allVariants.filter((v) => v.category === category)}
            activeBucket={afBucket}
            onSelectBucket={setAfBucket}
          />
        </div>
        <div style={{ padding: 14, borderRadius: 10, background: '#ffffff', border: '1px solid #e2e8f0' }}>
          <ConsequenceBreakdownBar
            variants={afBucket === 'all' ? allVariants : filterVisualVariants(allVariants, { afBucket })}
            activeCategory={category}
            onSelectCategory={setCategory}
          />
        </div>
      </div>

      {/* Selected Variant Visual Inspector */}
      {selected && reader && (
        <div
          style={{
            padding: 16,
            borderRadius: 10,
            background: '#ffffff',
            border: '1px solid #cbd5e1',
            marginBottom: 14,
          }}
        >
          <div
            style={{
              display: 'flex',
              flexWrap: 'wrap',
              justifyContent: 'space-between',
              alignItems: 'center',
              gap: 10,
              paddingBottom: 10,
              marginBottom: 12,
              borderBottom: '1px solid #f1f5f9',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
              <span style={{ fontFamily: 'monospace', fontWeight: 700, fontSize: 15 }}>
                {selected.contig}:{selected.pos.toLocaleString()} {selected.ref}&gt;{selected.alt}
              </span>
              <span
                style={{
                  fontSize: 11,
                  fontWeight: 700,
                  padding: '2px 8px',
                  borderRadius: 99,
                  background: `${selected.color}18`,
                  color: selected.color,
                  border: `1px solid ${selected.color}55`,
                }}
              >
                {CATEGORY_META[selected.category].label}
              </span>
              <span style={{ fontSize: 12.5, color: '#475569' }}>
                AF: <strong>{fmtAf(selected.af)}</strong>
                {selected.ac !== undefined && selected.an !== undefined && (
                  <> ({selected.ac.toLocaleString()} / {selected.an.toLocaleString()})</>
                )}
                {selected.nhomalt !== undefined && <> · HomAlt: <strong>{selected.nhomalt.toLocaleString()}</strong></>}
                {' · '}FILTER: <strong>{selected.filter}</strong>
              </span>
            </div>

            {reader.header.num_samples === 0 && (
              <button
                onClick={() => void loadColdInfoFor(reader, selected)}
                disabled={detailLoading}
                style={{
                  padding: '5px 11px',
                  borderRadius: 6,
                  border: '1px solid #cbd5e1',
                  background: '#f8fafc',
                  color: '#0f172a',
                  fontSize: 12,
                  fontWeight: 600,
                  cursor: 'pointer',
                }}
              >
                {detailLoading ? 'Fetching Stream 6…' : 'Lazy-Load Cold INFO (Stream 6)'}
              </button>
            )}
          </div>

          {/* Annotation chips */}
          {(selected.vepSummary || selected.clnsig || selected.clndn || selected.geneInfo) && (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12, fontSize: 12.5, color: '#334155', marginBottom: 12 }}>
              {selected.vepSummary && (
                <div>
                  <span style={{ color: '#64748b' }}>VEP: </span>
                  <code style={{ fontSize: 12 }}>{selected.vepSummary}</code>
                </div>
              )}
              {selected.clnsig && (
                <div>
                  <span style={{ color: '#64748b' }}>CLNSIG: </span>
                  <strong>{selected.clnsig}</strong>
                </div>
              )}
              {selected.geneInfo && (
                <div>
                  <span style={{ color: '#64748b' }}>GENEINFO: </span>
                  <strong>{selected.geneInfo}</strong>
                </div>
              )}
              {selected.clndn && (
                <div>
                  <span style={{ color: '#64748b' }}>Condition: </span>
                  <span>{selected.clndn}</span>
                </div>
              )}
            </div>
          )}

          {/* Ancestry Comparison Chart (gnomAD) */}
          {selected.ancestryAf && <AncestryComparisonChart variant={selected} />}

          {/* Lazy 2,504-Sample Canvas Haplotype Strip (1000 Genomes) */}
          {reader.header.num_samples > 0 && (
            <div>
              {detailLoading && !gtDetail ? (
                <div style={{ fontSize: 12.5, color: '#475569' }}>
                  Lazy-fetching Stream 5+7 ({reader.header.num_samples.toLocaleString()} sample genotypes)…
                </div>
              ) : gtDetail && gtDetail.pos === selected.pos ? (
                <>
                  <div style={{ fontSize: 11.5, color: '#0369a1', marginBottom: 6 }}>
                    Lazy Stream 5+7 fetch: <strong>{fmtBytes(gtDetail.telemetry.bytesTransferred)}</strong> (
                    {gtDetail.telemetry.httpRequests} req, {(gtDetail.telemetry.fetchMs + gtDetail.telemetry.decodeMs).toFixed(1)} ms)
                  </div>
                  <GenotypeHaplotypeStrip
                    contig={selected.contig}
                    pos={selected.pos}
                    gtStrings={gtDetail.gtStrings}
                    sampleNames={gtDetail.sampleNames}
                  />
                </>
              ) : null}
            </div>
          )}

          {/* Cold INFO drawer (sites-only) */}
          {coldInfoDetail && coldInfoDetail.pos === selected.pos && (
            <div style={{ marginTop: 12 }}>
              <div style={{ fontSize: 11.5, color: '#0369a1', marginBottom: 4 }}>
                Lazy Stream 6 (Cold INFO): <strong>{fmtBytes(coldInfoDetail.telemetry.bytesTransferred)}</strong> (
                {coldInfoDetail.telemetry.httpRequests} req, {(coldInfoDetail.telemetry.fetchMs + coldInfoDetail.telemetry.decodeMs).toFixed(1)} ms)
              </div>
              <div
                style={{
                  maxHeight: 120,
                  overflow: 'auto',
                  padding: 8,
                  borderRadius: 6,
                  background: '#f8fafc',
                  border: '1px solid #e2e8f0',
                  fontFamily: 'monospace',
                  fontSize: 11,
                  wordBreak: 'break-all',
                }}
              >
                {coldInfoDetail.info}
              </div>
            </div>
          )}
        </div>
      )}

      {/* Filtered Variant Table */}
      <div style={{ border: '1px solid #e2e8f0', borderRadius: 10, background: '#ffffff', overflow: 'hidden' }}>
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            gap: 10,
            padding: '10px 14px',
            background: '#f8fafc',
            borderBottom: '1px solid #e2e8f0',
          }}
        >
          <span style={{ fontSize: 13, fontWeight: 700, color: '#0f172a' }}>
            Filtered Variants ({filteredVariants.length.toLocaleString()})
          </span>
          <input
            type="text"
            value={textFilter}
            onChange={(e) => setTextFilter(e.target.value)}
            placeholder="Filter by pos, allele, VEP, CLNSIG, gene…"
            style={{
              width: 260,
              padding: '5px 9px',
              borderRadius: 6,
              border: '1px solid #cbd5e1',
              fontSize: 12,
            }}
          />
        </div>
        <div style={{ overflowX: 'auto', maxHeight: 360 }}>
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12.5 }}>
            <thead>
              <tr style={{ background: '#f8fafc', borderBottom: '1px solid #e2e8f0', textAlign: 'left', position: 'sticky', top: 0 }}>
                <th style={{ padding: '7px 10px' }}>Position</th>
                <th style={{ padding: '7px 10px' }}>Alleles</th>
                <th style={{ padding: '7px 10px' }}>Category</th>
                <th style={{ padding: '7px 10px' }}>AF</th>
                <th style={{ padding: '7px 10px' }}>Annotation</th>
              </tr>
            </thead>
            <tbody>
              {rowsShown === 0 ? (
                <tr>
                  <td colSpan={5} style={{ padding: 20, textAlign: 'center', color: '#64748b' }}>
                    No variants match the current cross-filters.
                  </td>
                </tr>
              ) : (
                filteredVariants.slice(0, rowsShown).map((v) => {
                  const isSel = selected?.pos === v.pos && selected?.ref === v.ref && selected?.alt === v.alt;
                  const annot = v.vepSummary ?? v.clnsig ?? v.clndn ?? v.filter;
                  const alleles = v.ref.length + v.alt.length > 22 ? `${v.ref.slice(0, 9)}…>${v.alt.slice(0, 9)}…` : `${v.ref}>${v.alt}`;
                  return (
                    <tr
                      key={`${v.pos}-${v.index}`}
                      onClick={() => handleSelectVariant(v)}
                      style={{
                        borderBottom: '1px solid #f1f5f9',
                        background: isSel ? '#eff6ff' : '#ffffff',
                        cursor: 'pointer',
                      }}
                    >
                      <td style={{ padding: '6px 10px', fontFamily: 'monospace', fontWeight: 600 }}>
                        {v.contig}:{v.pos.toLocaleString()}
                      </td>
                      <td style={{ padding: '6px 10px', fontFamily: 'monospace' }}>{alleles}</td>
                      <td style={{ padding: '6px 10px' }}>
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                          <span
                            style={{
                              width: 8,
                              height: 8,
                              borderRadius: '50%',
                              background: v.color,
                              display: 'inline-block',
                            }}
                          />
                          {CATEGORY_META[v.category].label}
                        </span>
                      </td>
                      <td style={{ padding: '6px 10px', fontFamily: 'monospace' }}>{fmtAf(v.af)}</td>
                      <td
                        style={{
                          padding: '6px 10px',
                          maxWidth: 360,
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                          color: '#475569',
                        }}
                        title={annot}
                      >
                        {annot}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
        {filteredVariants.length > rowsShown && (
          <div style={{ padding: '7px 12px', fontSize: 11.5, color: '#64748b', background: '#f8fafc', borderTop: '1px solid #e2e8f0' }}>
            Showing first {rowsShown} of {filteredVariants.length.toLocaleString()} matching variants (all {filteredVariants.length.toLocaleString()} are rendered in the widgets above).
          </div>
        )}
      </div>
    </div>
  );
}
