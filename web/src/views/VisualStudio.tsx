import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { OzlVcfReader, type QueryTelemetry, type StreamName } from '@ozl/vcf';
import {
  AlleleFrequencySpectrum,
  AncestryComparisonChart,
  CANONICAL_GENES,
  CATEGORY_META,
  ClinvarOverlayTrack,
  ConsequenceBreakdownBar,
  GeneExonTrack,
  GenotypeHaplotypeStrip,
  ParsedInfoPanel,
  VariantDensityBrush,
  VariantLollipopTrack,
  exportGenotypeSvg,
  exportPublicationSvg,
  exportVariantsToCsv,
  exportVariantsToVcf,
  extractVisualVariants,
  fetchEnsemblGeneModel,
  filterVisualVariants,
  getCategoryColor,
  parseGff3GeneModels,
  parseLocalVcfFile,
  type AfBucketId,
  type GeneModel,
  type ImpactCategory,
  type JournalWidthPreset,
  type LocalVcfParseResult,
  type OzlFigureView,
  type PaletteMode,
  type VisualVariant,
} from '@ozl/vcf-widgets';
import { ShareForPaperDrawer } from '../components/ShareForPaperDrawer';

interface StudioPreset {
  id: 'gnomad' | 'clinvar' | '1kgp3';
  label: string;
  subtitle: string;
  badge: string;
  url: string;
  defaultStart: number;
  defaultEnd: number;
  hotStreams: string[];
  geneModel?: GeneModel;
  clinvarOverlayUrl?: string;
  figureViews?: OzlFigureView[];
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
    const poly = variants.find((v) => v.af >= 0.05 && v.af <= 0.45);
    if (poly) return poly;
  }
  return variants[0];
}

const EMBED_HTML_SNIPPET = `<!-- Zero-build static HTML using @ozl/vcf + @ozl/vcf-widgets Web Components -->
<ozl-exon-track id="exons"></ozl-exon-track>
<ozl-lollipop id="lollipop"></ozl-lollipop>
<ozl-af-spectrum id="spectrum"></ozl-af-spectrum>
<ozl-ancestry-bars id="ancestry"></ozl-ancestry-bars>

<script type="module">
  import { OzlVcfReader } from '@ozl/vcf';
  import { CANONICAL_GENES, extractVisualVariants, registerOzlWidgets } from '@ozl/vcf-widgets';
  registerOzlWidgets();

  const reader = await OzlVcfReader.open('https://huggingface.co/datasets/.../chr21.vcf.ozl');
  const { variants } = await reader.queryRegion(25880000, 26172000, [
    'pos', 'alleles', 'qual', 'af', 'info:vep_summary', 'info:AF_afr', 'info:AF_nfe', 'info:AF_eas'
  ]);
  const visual = extractVisualVariants(variants);

  document.getElementById('exons').data = { gene: CANONICAL_GENES.APP_GRCh38, regionStart: 25880000, regionEnd: 26172000 };
  const lol = document.getElementById('lollipop');
  lol.data = { variants: visual, regionStart: 25880000, regionEnd: 26172000 };
  lol.addEventListener('ozl-select-variant', (e) => {
    document.getElementById('ancestry').variant = e.detail;
  });
</script>`;

const EMBED_REACT_SNIPPET = `import {
  GeneExonTrack,
  VariantLollipopTrack,
  AlleleFrequencySpectrum,
  ConsequenceBreakdownBar,
  AncestryComparisonChart,
  GenotypeHaplotypeStrip,
  ParsedInfoPanel,
  exportVariantsToCsv,
} from '@ozl/vcf-widgets/react';

// Aligned exon track + lollipop + 1-click CSV export + IGV-sorted 2,504-sample Canvas:
<GeneExonTrack gene={geneModel} regionStart={start} regionEnd={end} onSelectExon={(s, e) => zoom(s, e)} />
<VariantLollipopTrack variants={filtered} regionStart={start} regionEnd={end} onSelectVariant={setSelected} onBrushRange={zoom} />`;

export function VisualStudio() {
  const dataBase = useMemo(() => getDataBase(), []);
  const presets: StudioPreset[] = useMemo(
    () => [
      {
        id: 'gnomad',
        label: 'gnomAD v4.1 Exomes · APP',
        subtitle: 'chr21 · 18-exon track + Ancestry AF bars + VEP severity',
        badge: 'OZLVCF03 · Sites-Only',
        url: `${dataBase}/data/corpus/gnomad_v41_chr21_demo.vcf.ozl`,
        defaultStart: 25880000,
        defaultEnd: 26172000,
        hotStreams: ['vep_summary', 'AC', 'AN', 'nhomalt', 'grpmax', 'AF_afr', 'AF_amr', 'AF_eas', 'AF_nfe', 'AF_sas'],
        geneModel: CANONICAL_GENES.APP_GRCh38,
        figureViews: [
          {
            id: 'app-full',
            label: 'Fig. 1A — APP Full Locus (PASS)',
            caption: 'gnomAD v4.1 exomes across all 18 canonical APP exons (ENST00000346798, GRCh38, PASS only).',
            start: 25880000,
            end: 26172000,
            passOnly: true,
            category: 'all',
            afBucket: 'all',
          },
          {
            id: 'app-plof',
            label: 'Fig. 1B — pLoF & Missense Only',
            caption: 'Filtered to PASS Missense variants across APP exons for rapid clinical/method triage.',
            start: 25880000,
            end: 26172000,
            passOnly: true,
            category: 'missense',
            afBucket: 'all',
          },
          {
            id: 'app-last-exon',
            label: 'Fig. 1C — Exon 18 (Last Exon / NMD)',
            caption: 'Zoomed to terminal Exon 18 (25,880,550–25,881,771) where truncating calls may escape NMD.',
            start: 25879500,
            end: 25883000,
            passOnly: true,
            category: 'all',
            afBucket: 'all',
          },
        ],
      },
      {
        id: 'clinvar',
        label: 'ClinVar GRCh37 · BRCA1',
        subtitle: 'chr17 · 23-exon track + Pathogenic / VUS / Benign triage',
        badge: 'OZLVCF03 · Clinical',
        url: `${dataBase}/data/corpus/clinvar_chr17.vcf.ozl`,
        defaultStart: 41196312,
        defaultEnd: 41277500,
        hotStreams: ['CLNSIG', 'GENEINFO', 'CLNDN', 'CLNREVSTAT'],
        geneModel: CANONICAL_GENES.BRCA1_GRCh37,
        figureViews: [
          {
            id: 'brca1-full',
            label: 'Fig. 2A — BRCA1 Full Locus',
            caption: 'ClinVar GRCh37 clinical variants across all 23 canonical BRCA1 exons (ENST00000357654).',
            start: 41196312,
            end: 41277500,
            category: 'all',
          },
          {
            id: 'brca1-exon11',
            label: 'Fig. 2B — Exon 11 Pathogenic Cluster',
            caption: 'ClinVar Pathogenic variants concentrated in giant BRCA1 Exon 11 (41,243,452–41,246,877).',
            start: 41242500,
            end: 41247800,
            category: 'pathogenic',
          },
        ],
      },
      {
        id: '1kgp3',
        label: '1000 Genomes · BRCA1 (2,504s)',
        subtitle: 'chr17 · ClinVar overlay + IGV-sorted 2,504-sample Canvas',
        badge: 'OZLVCF02 · Multi-Sample',
        url: `${dataBase}/data/corpus/1kgp3_chr17.vcf.ozl`,
        defaultStart: 41196312,
        defaultEnd: 41277500,
        hotStreams: [],
        geneModel: CANONICAL_GENES.BRCA1_GRCh37,
        clinvarOverlayUrl: `${dataBase}/data/corpus/clinvar_chr17.vcf.ozl`,
        figureViews: [
          {
            id: '1kg-brca1-full',
            label: 'Fig. 3A — 2,504s + ClinVar Overlay',
            caption: '1000 Genomes Phase 3 chr17 BRCA1 genotypes aligned beneath 4,133 ClinVar Pathogenic hits.',
            start: 41196312,
            end: 41277500,
          },
          {
            id: '1kg-brca1-exon11',
            label: 'Fig. 3B — Exon 11 Zoom',
            caption: 'Exon 11 zoom comparing population allele frequencies against clinical pathogenicity.',
            start: 41242500,
            end: 41247800,
          },
        ],
      },
    ],
    [dataBase]
  );

  const [activeId, setActiveId] = useState<string>('gnomad');
  const [activeTitle, setActiveTitle] = useState<string>(presets[0].label);
  const [activeGene, setActiveGene] = useState<GeneModel | undefined>(presets[0].geneModel);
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

  // Filters & paper-viewer state
  const [afBucket, setAfBucket] = useState<AfBucketId>('all');
  const [category, setCategory] = useState<ImpactCategory | 'all'>('all');
  const [passOnly, setPassOnly] = useState<boolean>(false);
  const [palette, setPalette] = useState<PaletteMode>('standard');
  const [textFilter, setTextFilter] = useState<string>('');
  const [selected, setSelected] = useState<VisualVariant | null>(null);
  const [activeFigureId, setActiveFigureId] = useState<string | null>(null);
  const [activeCaption, setActiveCaption] = useState<string>('');
  const [gff3Notice, setGff3Notice] = useState<string | null>(null);
  const [journalWidth, setJournalWidth] = useState<JournalWidthPreset>('180mm');
  const [localVcf, setLocalVcf] = useState<LocalVcfParseResult | null>(null);
  const [dragOver, setDragOver] = useState<boolean>(false);

  // Live Ensembl REST gene track lookup
  const [ensemblSymbol, setEnsemblSymbol] = useState<string>('');
  const [ensemblAssembly, setEnsemblAssembly] = useState<'GRCh38' | 'GRCh37' | 'mm39'>('GRCh38');
  const [ensemblLoading, setEnsemblLoading] = useState<boolean>(false);

  // Optional dual-track ClinVar overlay (for 1000G BRCA1 or local chr17 VCFs)
  const [overlayEnabled, setOverlayEnabled] = useState<boolean>(false);
  const [overlayVariants, setOverlayVariants] = useState<VisualVariant[]>([]);
  const [overlayTelemetry, setOverlayTelemetry] = useState<QueryTelemetry | null>(null);
  const [overlaySelected, setOverlaySelected] = useState<VisualVariant | null>(null);
  const clinvarReaderRef = useRef<OzlVcfReader | null>(null);

  // Lazy detail state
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
  const [showSharePaper, setShowSharePaper] = useState<boolean>(false);
  const [embedTab, setEmbedTab] = useState<'html' | 'react'>('html');
  const [copiedEmbed, setCopiedEmbed] = useState<boolean>(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const gff3InputRef = useRef<HTMLInputElement | null>(null);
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

  const loadClinvarOverlay = useCallback(async (url: string, start: number, end: number) => {
    try {
      let cReader = clinvarReaderRef.current;
      if (!cReader || cReader.url !== url) {
        cReader = await OzlVcfReader.open(url, { wasmUrl: `${import.meta.env.BASE_URL}ozl_dec.wasm` });
        clinvarReaderRef.current = cReader;
      }
      const res = await cReader.queryRegion(start, end, ['pos', 'alleles', 'qual', 'af', 'info:CLNSIG', 'info:CLNDN', 'info:GENEINFO']);
      setOverlayVariants(extractVisualVariants(res.variants));
      setOverlayTelemetry(res.telemetry);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  const runRegionQuery = useCallback(
    async (rdr: OzlVcfReader, start: number, end: number, hotNames: string[], presetId: string, overlayUrl?: string) => {
      const seq = ++reqSeqRef.current;
      setLoading(true);
      setError(null);
      setColdInfoDetail(null);
      setGtDetail(null);
      setOverlaySelected(null);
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
        if (overlayUrl) {
          void loadClinvarOverlay(overlayUrl, start, end);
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
    [loadGenotypesFor, loadClinvarOverlay]
  );

  const openPreset = useCallback(
    async (preset: StudioPreset) => {
      setActiveId(preset.id);
      setActiveTitle(preset.label);
      setActiveGene(preset.geneModel);
      setLocalVcf(null);
      setAfBucket('all');
      setCategory('all');
      setPassOnly(false);
      setTextFilter('');
      setOverlayEnabled(Boolean(preset.clinvarOverlayUrl));
      setOverlayVariants([]);
      setOverlayTelemetry(null);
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
        await runRegionQuery(
          rdr,
          preset.defaultStart,
          preset.defaultEnd,
          usableHot,
          preset.id,
          preset.clinvarOverlayUrl
        );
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
      setActiveGene(undefined);
      setAfBucket('all');
      setCategory('all');
      setPassOnly(false);
      setTextFilter('');
      setOverlayEnabled(false);
      setOverlayVariants([]);
      setOverlayTelemetry(null);
      setColdInfoDetail(null);
      setGtDetail(null);
      setLoading(true);
      setError(null);
      const lower = file.name.toLowerCase();
      try {
        if (lower.endsWith('.ozl')) {
          setLocalVcf(null);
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
        } else {
          // Zero-CLI in-browser .vcf / .vcf.gz parser (DecompressionStream, zero upload)
          const t0 = performance.now();
          const parsed = await parseLocalVcfFile(file, { maxVariants: 80000 });
          const parseMs = performance.now() - t0;
          setReader(null);
          setLocalVcf(parsed);
          setActiveHotStreams([]);
          const s = parsed.minPos;
          const e = Math.max(parsed.minPos + 1000, parsed.maxPos);
          setDefaultSpan({ start: s, end: e });
          setRegion({ start: s, end: e });
          setAllVariants(parsed.variants);
          setTelemetry({
            bytesTransferred: parsed.fileSizeBytes,
            httpRequests: 0,
            fetchMs: 0,
            decodeMs: parseMs,
          });
          // Auto-attach canonical gene model if local VCF overlaps APP or BRCA1
          const normC = parsed.contig.replace(/^chr/i, '');
          if (normC === '17' && s <= 41277500 && e >= 41196312) {
            setActiveGene(CANONICAL_GENES.BRCA1_GRCh37);
          } else if (normC === '21' && s <= 26172000 && e >= 25880000) {
            setActiveGene(CANONICAL_GENES.APP_GRCh38);
          }
          const def = pickDefaultVariant(parsed.variants, 'local');
          setSelected(def);
          if (def && parsed.sampleNames.length > 0 && parsed.genotypesByIndex) {
            const gts = parsed.genotypesByIndex.get(def.index);
            if (gts) {
              setGtDetail({
                pos: def.pos,
                gtStrings: gts,
                sampleNames: parsed.sampleNames,
                telemetry: { bytesTransferred: 0, httpRequests: 0, fetchMs: 0, decodeMs: 0 },
              });
            }
          }
          setLoading(false);
        }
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

  const currentPreset = useMemo(() => presets.find((p) => p.id === activeId), [presets, activeId]);
  const activeContig = reader?.header.contig ?? localVcf?.contig ?? 'chr1';
  const activeSampleCount = reader ? reader.header.num_samples : (localVcf?.sampleNames.length ?? 0);
  const localClinvarOverlayUrl = useMemo(() => {
    if (!localVcf) return undefined;
    const norm = localVcf.contig.replace(/^chr/i, '');
    return norm === '17' ? `${dataBase}/data/corpus/clinvar_chr17.vcf.ozl` : undefined;
  }, [localVcf, dataBase]);
  const effectiveClinvarOverlayUrl = currentPreset?.clinvarOverlayUrl ?? localClinvarOverlayUrl;

  const filteredVariants = useMemo(
    () =>
      filterVisualVariants(allVariants, {
        afBucket,
        category,
        passOnly,
        query: textFilter,
      }),
    [allVariants, afBucket, category, passOnly, textFilter]
  );

  const handleBrushRange = useCallback(
    (s: number, e: number) => {
      if (reader) {
        void runRegionQuery(
          reader,
          s,
          e,
          activeHotStreams,
          activeId,
          overlayEnabled ? effectiveClinvarOverlayUrl : undefined
        );
      } else if (localVcf) {
        const sliced = localVcf.variants.filter((v) => v.pos >= s && v.pos <= e);
        setAllVariants(sliced);
        setRegion({ start: s, end: e });
        if (overlayEnabled && effectiveClinvarOverlayUrl) {
          void loadClinvarOverlay(effectiveClinvarOverlayUrl, s, e);
        }
      }
    },
    [reader, localVcf, activeHotStreams, activeId, overlayEnabled, effectiveClinvarOverlayUrl, runRegionQuery, loadClinvarOverlay]
  );

  const handleSelectExon = useCallback(
    (es: number, ee: number) => {
      const pad = Math.max(400, Math.round((ee - es) * 0.25));
      handleBrushRange(Math.max(1, es - pad), ee + pad);
    },
    [handleBrushRange]
  );

  const handleSelectVariant = useCallback(
    (v: VisualVariant) => {
      setSelected(v);
      setOverlaySelected(null);
      setColdInfoDetail(null);
      if (reader && reader.header.num_samples > 0) {
        void loadGenotypesFor(reader, v);
      } else if (localVcf && localVcf.sampleNames.length > 0 && localVcf.genotypesByIndex) {
        const gts = localVcf.genotypesByIndex.get(v.index);
        if (gts) {
          setGtDetail({
            pos: v.pos,
            gtStrings: gts,
            sampleNames: localVcf.sampleNames,
            telemetry: { bytesTransferred: 0, httpRequests: 0, fetchMs: 0, decodeMs: 0 },
          });
        } else {
          setGtDetail(null);
        }
      } else {
        setGtDetail(null);
      }
    },
    [reader, localVcf, loadGenotypesFor]
  );

  function triggerDownload(content: string, mime: string, filename: string) {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
  }

  function handleExportCsv() {
    if (filteredVariants.length === 0) return;
    triggerDownload(
      exportVariantsToCsv(filteredVariants),
      'text/csv;charset=utf-8;',
      `ozl-vcf_${activeId}_${region.start}-${region.end}_${filteredVariants.length}vars.csv`
    );
  }

  function handleExportVcf() {
    if (filteredVariants.length === 0) return;
    triggerDownload(
      exportVariantsToVcf(filteredVariants, {
        sourceUrl: reader?.url ?? (localVcf ? `local://${localVcf.fileName}` : undefined),
        assembly: activeGene?.assembly ?? (localVcf && localVcf.assembly !== 'unknown' ? localVcf.assembly : undefined),
        contig: activeContig,
      }),
      'text/plain;charset=utf-8;',
      `ozl-vcf_${activeId}_${region.start}-${region.end}_${filteredVariants.length}vars.vcf`
    );
  }

  function handleExportSvg() {
    if ((!reader && !localVcf) || filteredVariants.length === 0) return;
    const svgText = exportPublicationSvg({
      title: activeTitle,
      subtitle:
        activeCaption ||
        `${activeContig}:${region.start.toLocaleString()}–${region.end.toLocaleString()} · ${filteredVariants.length.toLocaleString()} variants${
          passOnly ? ' (PASS only)' : ''
        }`,
      contig: activeContig,
      regionStart: region.start,
      regionEnd: region.end,
      variants: filteredVariants,
      gene: activeGene,
      selectedVariant: selected,
      palette,
      journalWidth,
      provenance: reader
        ? `Generated by ozl-vcf (OZLVCF0${reader.version}) · Width: ${journalWidth} · Palette: ${palette} · Editable vector SVG`
        : `Generated by ozl-vcf (Local ${localVcf?.fileName}, ${localVcf?.assembly}) · Width: ${journalWidth} · Palette: ${palette}`,
    });
    triggerDownload(
      svgText,
      'image/svg+xml;charset=utf-8;',
      `ozl-vcf_figure_${activeId}_${journalWidth}_${region.start}-${region.end}.svg`
    );
  }

  function handleExportHaplotypeSvg() {
    if (!selected || !gtDetail) return;
    const svgText = exportGenotypeSvg({
      contig: selected.contig,
      pos: selected.pos,
      gtStrings: gtDetail.gtStrings,
      sortByGenotype: true,
      palette,
    });
    triggerDownload(
      svgText,
      'image/svg+xml;charset=utf-8;',
      `ozl-vcf_haplotypes_${selected.contig}_${selected.pos}_${gtDetail.gtStrings.length}s.svg`
    );
  }

  async function handleLookupEnsemblGene() {
    const sym = ensemblSymbol.trim();
    if (!sym) return;
    setEnsemblLoading(true);
    setError(null);
    try {
      const model = await fetchEnsemblGeneModel(sym, ensemblAssembly);
      setActiveGene(model);
      setGff3Notice(
        `Loaded ${model.symbol} (${model.transcript}, ${model.assembly}, ${model.exons.length} exons${
          model.cdsStart !== undefined ? ', CDS+UTR + 55 bp NMD zone' : ''
        }) live from Ensembl REST`
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setEnsemblLoading(false);
    }
  }

  async function handleLoadGff3File(file: File) {
    try {
      const txt = await file.text();
      const models = parseGff3GeneModels(txt, { contig: activeContig });
      if (models.length === 0) {
        const allModels = parseGff3GeneModels(txt);
        if (allModels.length > 0) {
          setActiveGene(allModels[0]);
          setGff3Notice(`Loaded ${allModels[0].symbol} (${allModels[0].exons.length} exons) from ${file.name}`);
          return;
        }
        setError(`No exon/CDS features found in ${file.name}.`);
        return;
      }
      setActiveGene(models[0]);
      setGff3Notice(`Loaded ${models[0].symbol} (${models[0].exons.length} exons) from ${file.name}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  function applyFigureView(fv: OzlFigureView) {
    setActiveFigureId(fv.id);
    setActiveCaption(fv.caption ?? '');
    setPassOnly(Boolean(fv.passOnly));
    setAfBucket(fv.afBucket ?? 'all');
    setCategory(fv.category ?? 'all');
    if (fv.palette) setPalette(fv.palette);
    if ((reader || localVcf) && (fv.start !== region.start || fv.end !== region.end)) {
      handleBrushRange(fv.start, fv.end);
    }
  }

  const isZoomed = region.start !== defaultSpan.start || region.end !== defaultSpan.end;
  const hasFilters = afBucket !== 'all' || category !== 'all' || passOnly || textFilter.trim().length > 0;
  const rowsShown = Math.min(filteredVariants.length, 120);

  return (
    <div
      onDragOver={(e) => {
        e.preventDefault();
        setDragOver(true);
      }}
      onDragLeave={() => setDragOver(false)}
      onDrop={(e) => {
        e.preventDefault();
        setDragOver(false);
        const f = e.dataTransfer.files?.[0];
        if (f) {
          if (/\.(gff|gff3|gtf)$/i.test(f.name)) void handleLoadGff3File(f);
          else void openLocalFile(f);
        }
      }}
      style={{
        maxWidth: 1240,
        margin: '0 auto',
        padding: '22px 20px 64px',
        color: '#0f172a',
        outline: dragOver ? '2px dashed #2563eb' : 'none',
        outlineOffset: -6,
        borderRadius: 12,
      }}
    >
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
            Zero-backend interactive figures for papers &amp; cohorts. Drop any local <code>.vcf</code>, <code>.vcf.gz</code>, or{' '}
            <code>.vcf.ozl</code> (zero upload, no CLI needed), export journal-width Illustrator SVGs &amp; filtered <code>.vcf</code>/CSV,
            load any Ensembl or <code>.gff3</code> gene track, and pin permanent Hugging Face links.
          </p>
        </div>

        <div style={{ display: 'flex', gap: 7, alignItems: 'center', flexWrap: 'wrap' }}>
          <input
            ref={fileInputRef}
            type="file"
            accept=".ozl,.vcf.ozl,.vcf,.vcf.gz,.gz"
            style={{ display: 'none' }}
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) void openLocalFile(f);
            }}
          />
          <input
            ref={gff3InputRef}
            type="file"
            accept=".gff,.gff3,.gtf"
            style={{ display: 'none' }}
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) void handleLoadGff3File(f);
            }}
          />
          <button
            onClick={() => fileInputRef.current?.click()}
            title="Zero-upload local viewer: supports raw .vcf, .vcf.gz (via browser DecompressionStream), and .vcf.ozl"
            style={{
              padding: '6px 10px',
              borderRadius: 7,
              border: '1px solid #cbd5e1',
              background: '#ffffff',
              color: '#0f172a',
              fontSize: 12,
              fontWeight: 600,
              cursor: 'pointer',
            }}
          >
            Open .vcf / .vcf.gz / .ozl
          </button>
          <button
            onClick={() => gff3InputRef.current?.click()}
            title="Load any species' GFF3 gene track (human, rice, mouse, yeast, pathogen)"
            style={{
              padding: '6px 10px',
              borderRadius: 7,
              border: '1px solid #cbd5e1',
              background: '#ffffff',
              color: '#0f172a',
              fontSize: 12,
              fontWeight: 600,
              cursor: 'pointer',
            }}
          >
            Load .gff3 Track
          </button>
          <select
            aria-label="Journal SVG Width Preset"
            value={journalWidth}
            onChange={(e) => setJournalWidth(e.target.value as JournalWidthPreset)}
            title="Physical journal figure width for Illustrator/Inkscape SVG export"
            style={{
              padding: '5px 7px',
              borderRadius: 7,
              border: '1px solid #c4b5fd',
              background: '#faf5ff',
              color: '#5b21b6',
              fontSize: 11.5,
              fontWeight: 600,
              cursor: 'pointer',
            }}
          >
            <option value="89mm">89 mm (1-col)</option>
            <option value="136mm">136 mm (1.5-col)</option>
            <option value="180mm">180 mm (2-col)</option>
            <option value="screen">Screen (960px)</option>
          </select>
          <button
            onClick={handleExportSvg}
            disabled={filteredVariants.length === 0}
            title="Download Illustrator/Inkscape-editable vector SVG (physical mm width, semantic layers, zero rgba, 1D label de-collision)"
            style={{
              padding: '6px 10px',
              borderRadius: 7,
              border: '1px solid #7c3aed',
              background: '#f5f3ff',
              color: '#6d28d9',
              fontSize: 12,
              fontWeight: 700,
              cursor: filteredVariants.length === 0 ? 'not-allowed' : 'pointer',
            }}
          >
            Download Publication SVG
          </button>
          <button
            onClick={handleExportCsv}
            disabled={filteredVariants.length === 0}
            style={{
              padding: '6px 10px',
              borderRadius: 7,
              border: '1px solid #16a34a',
              background: '#f0fdf4',
              color: '#15803d',
              fontSize: 12,
              fontWeight: 600,
              cursor: filteredVariants.length === 0 ? 'not-allowed' : 'pointer',
            }}
          >
            CSV ({filteredVariants.length.toLocaleString()})
          </button>
          <button
            onClick={handleExportVcf}
            disabled={filteredVariants.length === 0}
            title="Download valid filtered VCF 4.3 slice for bcftools / VEP"
            style={{
              padding: '6px 10px',
              borderRadius: 7,
              border: '1px solid #0284c7',
              background: '#f0f9ff',
              color: '#0369a1',
              fontSize: 12,
              fontWeight: 600,
              cursor: filteredVariants.length === 0 ? 'not-allowed' : 'pointer',
            }}
          >
            Export .vcf
          </button>
          <button
            onClick={() => setShowSharePaper((x) => !x)}
            style={{
              padding: '6px 11px',
              borderRadius: 7,
              border: 'none',
              background: showSharePaper ? '#1e40af' : '#2563eb',
              color: '#ffffff',
              fontSize: 12,
              fontWeight: 700,
              cursor: 'pointer',
            }}
          >
            Share for Paper
          </button>
          <button
            onClick={() => setShowEmbed((x) => !x)}
            style={{
              padding: '6px 10px',
              borderRadius: 7,
              border: '1px solid #cbd5e1',
              background: showEmbed ? '#0f172a' : '#f8fafc',
              color: showEmbed ? '#ffffff' : '#334155',
              fontSize: 12,
              fontWeight: 600,
              cursor: 'pointer',
            }}
          >
            {'</>'} Embed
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

      {showSharePaper && reader && (
        <ShareForPaperDrawer
          sourceUrl={reader.url}
          contig={reader.header.contig}
          start={region.start}
          end={region.end}
          containerVersion={reader.version}
          numSamples={reader.header.num_samples}
          fileSizeBytes={reader.fileSize}
          passOnly={passOnly}
          afBucket={afBucket}
          category={category}
          palette={palette}
          figureTitle={activeTitle}
          figureCaption={activeCaption}
          highlightPos={selected?.pos}
          onClose={() => setShowSharePaper(false)}
        />
      )}

      {gff3Notice && (
        <div
          style={{
            padding: '7px 12px',
            borderRadius: 7,
            background: '#eff6ff',
            border: '1px solid #bfdbfe',
            color: '#1e40af',
            fontSize: 12.5,
            marginBottom: 12,
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
          }}
        >
          <span>{gff3Notice}</span>
          <button
            onClick={() => setGff3Notice(null)}
            style={{ border: 'none', background: 'transparent', color: '#1e40af', cursor: 'pointer', fontWeight: 700 }}
          >
            ✕
          </button>
        </div>
      )}

      {/* Curated Interactive Figure Presets (ozl-views.json style) */}
      {currentPreset?.figureViews && currentPreset.figureViews.length > 0 && (
        <div
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            alignItems: 'center',
            gap: 8,
            marginBottom: 12,
          }}
        >
          <span style={{ fontSize: 12, fontWeight: 700, color: '#475569' }}>Interactive Figure Views:</span>
          {currentPreset.figureViews.map((fv) => {
            const active = activeFigureId === fv.id;
            return (
              <button
                key={fv.id}
                onClick={() => applyFigureView(fv)}
                style={{
                  padding: '4px 10px',
                  borderRadius: 99,
                  border: active ? '1.5px solid #2563eb' : '1px solid #cbd5e1',
                  background: active ? '#eff6ff' : '#ffffff',
                  color: active ? '#1d4ed8' : '#334155',
                  fontSize: 12,
                  fontWeight: 600,
                  cursor: 'pointer',
                }}
              >
                {fv.label}
              </button>
            );
          })}
          {activeCaption && (
            <span style={{ fontSize: 12, color: '#475569', flex: '1 0 100%', marginTop: 2 }}>
              {activeCaption}
            </span>
          )}
        </div>
      )}

      {/* Zero-CLI Local .vcf / .vcf.gz Summary + Build Mismatch & Indel Warnings */}
      {localVcf && (
        <div
          style={{
            padding: '10px 14px',
            borderRadius: 8,
            background: '#f8fafc',
            border: '1px solid #cbd5e1',
            fontSize: 12.5,
            marginBottom: 12,
            display: 'flex',
            flexDirection: 'column',
            gap: 6,
          }}
        >
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, alignItems: 'center' }}>
            <span
              style={{
                padding: '2px 8px',
                borderRadius: 99,
                background: '#dcfce7',
                color: '#166534',
                fontWeight: 700,
                fontSize: 11,
              }}
            >
              Zero-Upload Local VCF
            </span>
            <span>
              <strong>{localVcf.fileName}</strong> ({fmtBytes(localVcf.fileSizeBytes)}) · Contig:{' '}
              <code>{localVcf.contig}</code> · Detected Build:{' '}
              <strong style={{ color: localVcf.assembly === 'unknown' ? '#b45309' : '#1d4ed8' }}>
                {localVcf.assembly}
              </strong>{' '}
              <span style={{ color: '#64748b' }}>({localVcf.assemblyReason})</span>
            </span>
            {localVcf.sampleNames.length > 0 && (
              <span style={{ color: '#0369a1', fontWeight: 600 }}>
                {localVcf.sampleNames.length.toLocaleString()} samples parsed locally
              </span>
            )}
            {localVcf.truncated && (
              <span style={{ color: '#b45309', fontWeight: 600 }}>
                (Showing first {localVcf.totalVariantsParsed.toLocaleString()} rows — pack to .vcf.ozl for full multi-million-variant streaming)
              </span>
            )}
          </div>
          {overlayEnabled && localVcf.assembly === 'GRCh38' && (
            <div
              role="alert"
              style={{
                padding: '6px 10px',
                borderRadius: 6,
                background: '#fef3c7',
                border: '1px solid #f59e0b',
                color: '#92400e',
                fontSize: 12,
              }}
            >
              <strong>Genome-Build Mismatch Warning:</strong> Your local VCF was detected as <strong>GRCh38</strong>, while
              the built-in ClinVar chr17 overlay is <strong>GRCh37</strong>. Coordinates will not align without liftover!
            </div>
          )}
          {localVcf.indelCount > 0 && (
            <div style={{ fontSize: 11.5, color: '#475569' }}>
              <strong>Indel Normalization Tip:</strong> Contains {localVcf.indelCount.toLocaleString()} indels
              {localVcf.multiallelicCount > 0 ? ` and ${localVcf.multiallelicCount.toLocaleString()} multiallelic sites` : ''}.
              Before comparing coordinates against ClinVar/gnomAD, left-align &amp; split with{' '}
              <code>bcftools norm -m-any -f ref.fa</code>.
            </div>
          )}
        </div>
      )}

      {/* Telemetry & Active Filter Ribbon */}
      <div
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          gap: 14,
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
            {reader || localVcf ? `${activeContig}:${region.start.toLocaleString()}-${region.end.toLocaleString()}` : '…'}
          </strong>
        </div>
        {telemetry && (
          <>
            <div>
              <span style={{ color: '#94a3b8' }}>{localVcf ? 'Local File: ' : 'Wire: '}</span>
              <strong style={{ color: '#4ade80' }}>{fmtBytes(telemetry.bytesTransferred)}</strong>
            </div>
            <div>
              <span style={{ color: '#94a3b8' }}>Reqs: </span>
              <strong>{telemetry.httpRequests}</strong>
            </div>
            <div>
              <span style={{ color: '#94a3b8' }}>{localVcf ? 'Local Parse: ' : 'Fetch+WASM: '}</span>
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

        <div style={{ marginLeft: 'auto', display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          <label
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 5,
              padding: '2px 8px',
              borderRadius: 6,
              background: passOnly ? '#166534' : '#1e293b',
              border: passOnly ? '1px solid #4ade80' : '1px solid #475569',
              fontSize: 11.5,
              fontWeight: 600,
              cursor: 'pointer',
            }}
          >
            <input
              type="checkbox"
              checked={passOnly}
              onChange={(e) => setPassOnly(e.target.checked)}
              style={{ margin: 0 }}
            />
            PASS only
          </label>

          <label
            title="Switch to colorblind-safe Okabe-Ito publication palette"
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 5,
              padding: '2px 8px',
              borderRadius: 6,
              background: palette === 'okabe-ito' ? '#5b21b6' : '#1e293b',
              border: palette === 'okabe-ito' ? '1px solid #c4b5fd' : '1px solid #475569',
              fontSize: 11.5,
              fontWeight: 600,
              cursor: 'pointer',
            }}
          >
            <input
              type="checkbox"
              checked={palette === 'okabe-ito'}
              onChange={(e) => setPalette(e.target.checked ? 'okabe-ito' : 'standard')}
              style={{ margin: 0 }}
            />
            Okabe-Ito
          </label>

          {effectiveClinvarOverlayUrl && (
            <label
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 5,
                padding: '2px 8px',
                borderRadius: 6,
                background: overlayEnabled ? '#7f1d1d' : '#1e293b',
                border: overlayEnabled ? '1px solid #f87171' : '1px solid #475569',
                fontSize: 11.5,
                fontWeight: 600,
                cursor: 'pointer',
              }}
            >
              <input
                type="checkbox"
                checked={overlayEnabled}
                onChange={(e) => {
                  const next = e.target.checked;
                  setOverlayEnabled(next);
                  if (next && effectiveClinvarOverlayUrl && overlayVariants.length === 0) {
                    void loadClinvarOverlay(effectiveClinvarOverlayUrl, region.start, region.end);
                  }
                }}
                style={{ margin: 0 }}
              />
              ClinVar Overlay
            </label>
          )}

          {loading && <span style={{ color: '#93c5fd', fontWeight: 600 }}>Streaming Range…</span>}
          {isZoomed && (reader || localVcf) && (
            <button
              onClick={() => {
                setActiveFigureId(null);
                setActiveCaption('');
                handleBrushRange(defaultSpan.start, defaultSpan.end);
              }}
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
                setPassOnly(false);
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

      {/* Hero Card: Aligned Exon Track + Optional ClinVar Overlay + Lollipop Track + Density Brush */}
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
            flexWrap: 'wrap',
            justifyContent: 'space-between',
            alignItems: 'center',
            gap: 8,
            marginBottom: 8,
            fontSize: 12.5,
          }}
        >
          <span style={{ fontWeight: 700, color: '#0f172a' }}>
            {activeTitle} · Variant Lollipop Track{' '}
            <span style={{ fontWeight: 400, color: '#64748b' }}>
              (Y = −log₁₀(AF), click an exon or drag to zoom)
            </span>
          </span>

          {/* Live Ensembl REST Gene Track Lookup (any human gene on GRCh38/GRCh37) */}
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void handleLookupEnsemblGene();
            }}
            style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}
          >
            <input
              type="text"
              value={ensemblSymbol}
              onChange={(e) => setEnsemblSymbol(e.target.value)}
              placeholder="Ensembl gene (e.g. TP53, APOE)"
              aria-label="Ensembl gene symbol"
              style={{
                width: 170,
                padding: '3px 7px',
                borderRadius: 6,
                border: '1px solid #cbd5e1',
                fontSize: 11.5,
              }}
            />
            <select
              aria-label="Ensembl assembly"
              value={ensemblAssembly}
              onChange={(e) => setEnsemblAssembly(e.target.value as 'GRCh38' | 'GRCh37' | 'mm39')}
              style={{
                padding: '3px 5px',
                borderRadius: 6,
                border: '1px solid #cbd5e1',
                background: '#f8fafc',
                fontSize: 11,
              }}
            >
              <option value="GRCh38">GRCh38</option>
              <option value="GRCh37">GRCh37</option>
              <option value="mm39">mm39 (Mouse)</option>
            </select>
            <button
              type="submit"
              disabled={ensemblLoading || !ensemblSymbol.trim()}
              style={{
                padding: '3px 8px',
                borderRadius: 6,
                border: '1px solid #2563eb',
                background: '#eff6ff',
                color: '#1d4ed8',
                fontSize: 11.5,
                fontWeight: 600,
                cursor: ensemblLoading || !ensemblSymbol.trim() ? 'not-allowed' : 'pointer',
              }}
            >
              {ensemblLoading ? 'Loading…' : 'Load Gene'}
            </button>
          </form>
        </div>

        {/* Aligned Canonical Exon/Intron Structure Track */}
        {activeGene && (
          <div style={{ marginBottom: 6 }}>
            <GeneExonTrack
              gene={activeGene}
              regionStart={region.start}
              regionEnd={region.end}
              height={46}
              onSelectExon={handleSelectExon}
            />
          </div>
        )}

        {/* Optional Dual-Track ClinVar Pathogenic Overlay (2nd static .vcf.ozl!) */}
        {overlayEnabled && overlayVariants.length > 0 && (
          <div style={{ marginBottom: 6 }}>
            <ClinvarOverlayTrack
              variants={overlayVariants}
              regionStart={region.start}
              regionEnd={region.end}
              onSelectVariant={(v) => setOverlaySelected(v)}
            />
            {overlayTelemetry && (
              <div style={{ fontSize: 10.5, color: '#991b1b', textAlign: 'right', marginTop: 2 }}>
                2nd static .vcf.ozl overlay: {fmtBytes(overlayTelemetry.bytesTransferred)} ({overlayTelemetry.httpRequests} reqs)
              </div>
            )}
          </div>
        )}

        {overlaySelected && (
          <div
            style={{
              marginBottom: 8,
              padding: '7px 10px',
              borderRadius: 6,
              background: '#fef2f2',
              border: '1px solid #fca5a5',
              fontSize: 12,
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              gap: 10,
            }}
          >
            <span>
              <strong>ClinVar Hit:</strong>{' '}
              <code>
                {overlaySelected.contig}:{overlaySelected.pos.toLocaleString()} {overlaySelected.ref}&gt;{overlaySelected.alt}
              </code>{' '}
              · <strong style={{ color: '#b91c1c' }}>{overlaySelected.clnsig}</strong>
              {overlaySelected.clndn ? ` · ${overlaySelected.clndn}` : ''}
            </span>
            <button
              onClick={() => setOverlaySelected(null)}
              style={{ border: 'none', background: 'transparent', color: '#991b1b', cursor: 'pointer', fontWeight: 700 }}
            >
              ✕
            </button>
          </div>
        )}

        <VariantLollipopTrack
          variants={filteredVariants}
          regionStart={region.start}
          regionEnd={region.end}
          selectedPos={selected?.pos ?? null}
          height={205}
          palette={palette}
          onSelectVariant={handleSelectVariant}
          onBrushRange={handleBrushRange}
        />

        <div style={{ marginTop: 8 }}>
          <VariantDensityBrush
            variants={allVariants}
            regionStart={region.start}
            regionEnd={region.end}
            height={50}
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
            variants={filterVisualVariants(allVariants, { category, passOnly })}
            activeBucket={afBucket}
            onSelectBucket={setAfBucket}
          />
        </div>
        <div style={{ padding: 14, borderRadius: 10, background: '#ffffff', border: '1px solid #e2e8f0' }}>
          <ConsequenceBreakdownBar
            variants={filterVisualVariants(allVariants, { afBucket, passOnly })}
            activeCategory={category}
            palette={palette}
            onSelectCategory={setCategory}
          />
        </div>
      </div>

      {/* Selected Variant Visual Inspector */}
      {selected && (reader || localVcf) && (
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
                {' · '}FILTER:{' '}
                <strong style={{ color: selected.filter === 'PASS' || selected.filter === '.' ? '#15803d' : '#b45309' }}>
                  {selected.filter}
                </strong>
              </span>
            </div>

            {reader && reader.header.num_samples === 0 && (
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
                {detailLoading ? 'Fetching Stream 6…' : 'Lazy-Load Parsed Cold INFO (Stream 6)'}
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

          {/* Lazy / Local Multi-Sample Canvas Haplotype Strip with IGV-style Genotype Sorting + Vector RLE SVG Export */}
          {activeSampleCount > 0 && (
            <div>
              {detailLoading && !gtDetail ? (
                <div style={{ fontSize: 12.5, color: '#475569' }}>
                  Lazy-fetching Stream 5+7 ({activeSampleCount.toLocaleString()} sample genotypes)…
                </div>
              ) : gtDetail && gtDetail.pos === selected.pos ? (
                <>
                  <div
                    style={{
                      display: 'flex',
                      flexWrap: 'wrap',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      gap: 8,
                      marginBottom: 6,
                    }}
                  >
                    <div style={{ fontSize: 11.5, color: '#0369a1' }}>
                      {reader ? (
                        <>
                          Lazy Stream 5+7 fetch: <strong>{fmtBytes(gtDetail.telemetry.bytesTransferred)}</strong> (
                          {gtDetail.telemetry.httpRequests} req, {(gtDetail.telemetry.fetchMs + gtDetail.telemetry.decodeMs).toFixed(1)} ms)
                        </>
                      ) : (
                        <>Local VCF genotypes ({gtDetail.gtStrings.length.toLocaleString()} samples, zero upload)</>
                      )}
                    </div>
                    <button
                      onClick={handleExportHaplotypeSvg}
                      title="Export Illustrator-editable vector RLE SVG of this sample haplotype grid"
                      style={{
                        padding: '3px 9px',
                        borderRadius: 6,
                        border: '1px solid #7c3aed',
                        background: '#f5f3ff',
                        color: '#6d28d9',
                        fontSize: 11.5,
                        fontWeight: 600,
                        cursor: 'pointer',
                      }}
                    >
                      Export Haplotype SVG
                    </button>
                  </div>
                  <GenotypeHaplotypeStrip
                    contig={selected.contig}
                    pos={selected.pos}
                    gtStrings={gtDetail.gtStrings}
                    sampleNames={gtDetail.sampleNames}
                    sortByGenotype={true}
                  />
                </>
              ) : null}
            </div>
          )}

          {/* Parsed Cold INFO Panel (Clinical / Predictions / QC + Raw Toggle) */}
          {coldInfoDetail && coldInfoDetail.pos === selected.pos && (
            <div style={{ marginTop: 12, paddingTop: 10, borderTop: '1px solid #f1f5f9' }}>
              <div style={{ fontSize: 11.5, color: '#0369a1', marginBottom: 8 }}>
                Lazy Stream 6 (Cold INFO): <strong>{fmtBytes(coldInfoDetail.telemetry.bytesTransferred)}</strong> (
                {coldInfoDetail.telemetry.httpRequests} req, {(coldInfoDetail.telemetry.fetchMs + coldInfoDetail.telemetry.decodeMs).toFixed(1)} ms)
              </div>
              <ParsedInfoPanel rawInfo={coldInfoDetail.info} />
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
            flexWrap: 'wrap',
          }}
        >
          <span style={{ fontSize: 13, fontWeight: 700, color: '#0f172a' }}>
            Filtered Variants ({filteredVariants.length.toLocaleString()})
          </span>
          <input
            type="text"
            value={textFilter}
            onChange={(e) => setTextFilter(e.target.value)}
            placeholder="Filter by pos, allele, HGVS (p./c.), VEP, CLNSIG, gene…"
            style={{
              width: 300,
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
                <th style={{ padding: '7px 10px' }}>FILTER</th>
                <th style={{ padding: '7px 10px' }}>Category</th>
                <th style={{ padding: '7px 10px' }}>AF</th>
                <th style={{ padding: '7px 10px' }}>Annotation</th>
              </tr>
            </thead>
            <tbody>
              {rowsShown === 0 ? (
                <tr>
                  <td colSpan={6} style={{ padding: 20, textAlign: 'center', color: '#64748b' }}>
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
                      <td style={{ padding: '6px 10px', fontSize: 11.5, color: v.filter === 'PASS' || v.filter === '.' ? '#15803d' : '#b45309' }}>
                        {v.filter}
                      </td>
                      <td style={{ padding: '6px 10px' }}>
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                          <span
                            style={{
                              width: 8,
                              height: 8,
                              borderRadius: '50%',
                              background: getCategoryColor(v.category, palette),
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
                          maxWidth: 340,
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
            Showing first {rowsShown} of {filteredVariants.length.toLocaleString()} matching variants (all {filteredVariants.length.toLocaleString()} are rendered in the widgets above and included in Export CSV).
          </div>
        )}
      </div>
    </div>
  );
}
