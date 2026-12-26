import { useEffect, useMemo, useRef, useState } from 'react';
import { OzlVcfReader, type QueryTelemetry, type StreamName, type VariantColumnarBatch } from '@ozl/vcf';
import { TabixVcfClient } from '../lib/tabixClient';

type ScenarioId = 'cohort' | 'gnomad' | 'clinvar';

interface LaneState {
  status: 'idle' | 'running' | 'done' | 'error';
  bytes: number;
  reqs: number;
  wallMs: number;
  decodeMs?: number;
  variants: number;
  label: string;
  isBaseline?: boolean;
  error?: string;
}

interface Props {
  onNavigate: (hash: string) => void;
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

function fmtMs(ms: number): string {
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)} s`;
  return `${ms.toFixed(0)} ms`;
}

function fmtAf(val: number | undefined): string {
  if (val === undefined || Number.isNaN(val)) return '—';
  if (val === 0) return '0';
  return val < 0.001 ? val.toExponential(2) : val.toFixed(4);
}

const SCENARIOS: Array<{
  id: ScenarioId;
  badge: string;
  title: string;
  subtitle: string;
  whyText: string;
}> = [
  {
    id: 'cohort',
    badge: 'Live Race · Multi-Sample',
    title: '1. 1000 Genomes chr17 (2,504 samples)',
    subtitle: '1 Mb BRCA1 pan · live @ozl/vcf vs bgzip+tabix race',
    whyText: 'Skipped 2,504-sample FORMAT/GT columns on pan. Click any variant below to lazy-load all 2,504 genotypes.',
  },
  {
    id: 'gnomad',
    badge: 'Sites-Only · Hot INFO + VEP',
    title: '2. gnomAD v4.1 Exomes chr21 (APP)',
    subtitle: '14,172 variants · 11 Hot INFO + VEP · zero API rate limits',
    whyText: 'Skipped 97% cold QC histograms (Section C). Click any variant below to lazy-load full Cold INFO.',
  },
  {
    id: 'clinvar',
    badge: 'Clinical · Bloom rsID + Local Drop',
    title: '3. ClinVar GRCh37 chr17 (BRCA1)',
    subtitle: '15,383 clinical variants · CLNSIG + rsID Bloom + local file drop',
    whyText: 'Reads CLNSIG, GENEINFO, CLNDN, and CLNREVSTAT directly via HTTP Range — or drop your own local .vcf.ozl (zero upload).',
  },
];

const JS_SNIPPET = `import { OzlVcfReader } from '@ozl/vcf';

const reader = await OzlVcfReader.open('https://your-bucket.r2.dev/chr21.vcf.ozl');
const { variants, telemetry } = await reader.queryRegion(25880000, 26172000, [
  'pos', 'alleles', 'qual', 'af', 'info:vep_summary', 'info:AC', 'info:AF_nfe'
]);`;

const CLI_SNIPPET = `ozl-vcf pack gnomad.exomes.v4.1.sites.chr21.vcf.bgz -o gnomad_chr21.vcf.ozl \\
  --chunk-size 3072 --bloom-shards 16 --threads 4 \\
  --hot-info AC,AN,nhomalt,grpmax,fafmax_faf95_max,AF_afr,AF_amr,AF_eas,AF_nfe,AF_sas,vep_summary`;

export function LiveDemoHome({ onNavigate }: Props) {
  const dataBase = useMemo(() => getDataBase(), []);
  const wasmUrl = `${import.meta.env.BASE_URL}ozl_dec.wasm`;

  const readersRef = useRef<Map<string, OzlVcfReader>>(new Map());
  const tabixRef = useRef<TabixVcfClient | null>(null);
  const runIdRef = useRef(0);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [scenario, setScenario] = useState<ScenarioId>('cohort');
  const [localLabel, setLocalLabel] = useState<string | null>(null);
  const [activeReader, setActiveReader] = useState<OzlVcfReader | null>(null);

  const [ozlLane, setOzlLane] = useState<LaneState>({
    status: 'idle',
    bytes: 0,
    reqs: 0,
    wallMs: 0,
    variants: 0,
    label: '@ozl/vcf (WASM + HTTP Range)',
  });
  const [bgzipLane, setBgzipLane] = useState<LaneState>({
    status: 'idle',
    bytes: 0,
    reqs: 0,
    wallMs: 0,
    variants: 0,
    label: 'bgzip + tabix (Standard VCF)',
  });

  const [batch, setBatch] = useState<VariantColumnarBatch | null>(null);
  const [hotCols, setHotCols] = useState<string[]>([]);
  const [filterText, setFilterText] = useState('');

  const [selectedIdx, setSelectedIdx] = useState<number | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailData, setDetailData] = useState<{
    kind: 'gt' | 'info';
    pos: number;
    coldInfo?: string;
    gtSummary?: { homRef: number; het: number; homAlt: number; other: number; preview: string[] };
    telemetry: QueryTelemetry;
  } | null>(null);

  const [rsidRunning, setRsidRunning] = useState(false);
  const [rsidResult, setRsidResult] = useState<string | null>(null);

  const [snippetTab, setSnippetTab] = useState<'js' | 'cli'>('js');
  const [copied, setCopied] = useState(false);

  async function getReader(url: string): Promise<OzlVcfReader> {
    const cached = readersRef.current.get(url);
    if (cached) return cached;
    const r = await OzlVcfReader.open(url, { wasmUrl, cacheMode: 'no-store' });
    readersRef.current.set(url, r);
    return r;
  }

  async function runScenario(id: ScenarioId) {
    const myRun = ++runIdRef.current;
    setScenario(id);
    setLocalLabel(null);
    setBatch(null);
    setSelectedIdx(null);
    setDetailData(null);
    setFilterText('');
    setRsidResult(null);

    const tStart = performance.now();
    let ozlDone = false;
    let bgzipDone = id !== 'cohort';

    setOzlLane({
      status: 'running',
      bytes: 0,
      reqs: 0,
      wallMs: 0,
      variants: 0,
      label: '@ozl/vcf (WASM + HTTP Range)',
    });

    if (id === 'cohort') {
      setBgzipLane({
        status: 'running',
        bytes: 0,
        reqs: 0,
        wallMs: 0,
        variants: 0,
        label: 'bgzip + tabix (Live Stream)',
      });
    } else if (id === 'gnomad') {
      setBgzipLane({
        status: 'done',
        bytes: 14680400,
        reqs: 3,
        wallMs: 2800,
        variants: 14172,
        label: 'bgzip + tabix (Measured Baseline)',
        isBaseline: true,
      });
    } else {
      setBgzipLane({
        status: 'done',
        bytes: 901317,
        reqs: 2,
        wallMs: 420,
        variants: 15383,
        label: 'bgzip + tabix (Measured Baseline)',
        isBaseline: true,
      });
    }

    // Live stopwatch tick so visitor literally watches ozl-vcf finish while bgzip is still downloading
    const timer = window.setInterval(() => {
      if (runIdRef.current !== myRun) {
        window.clearInterval(timer);
        return;
      }
      const elapsed = performance.now() - tStart;
      if (!ozlDone) {
        setOzlLane((prev) => (prev.status === 'running' ? { ...prev, wallMs: elapsed } : prev));
      }
      if (!bgzipDone) {
        setBgzipLane((prev) => (prev.status === 'running' ? { ...prev, wallMs: elapsed } : prev));
      }
      if (ozlDone && bgzipDone) {
        window.clearInterval(timer);
      }
    }, 50);

    // Run @ozl/vcf lane
    const runOzl = async () => {
      try {
        const t0 = performance.now();
        let url = '';
        let start = 0;
        let end = 0;
        let streams: StreamName[] = ['pos', 'alleles', 'qual', 'af'];
        let cols: string[] = [];

        if (id === 'cohort') {
          url = `${dataBase}/data/corpus/1kgp3_chr17.vcf.ozl`;
          start = 41196312;
          end = 42196312;
        } else if (id === 'gnomad') {
          url = `${dataBase}/data/corpus/gnomad_v41_chr21_demo.vcf.ozl`;
          start = 25880000;
          end = 26172000;
          cols = ['vep_summary', 'AC', 'AN', 'nhomalt', 'grpmax', 'AF_nfe'];
          streams = ['pos', 'alleles', 'qual', 'af', ...cols.map((c) => `info:${c}` as StreamName)];
        } else {
          url = `${dataBase}/data/corpus/clinvar_chr17.vcf.ozl`;
          start = 41196312;
          end = 41277500;
          cols = ['CLNSIG', 'GENEINFO', 'CLNDN', 'CLNREVSTAT'];
          streams = ['pos', 'alleles', 'qual', 'af', ...cols.map((c) => `info:${c}` as StreamName)];
        }

        const rdr = await getReader(url);
        const tQuery = performance.now();
        const res = await rdr.queryRegion(start, end, streams, { bypassCache: true });
        const wallMs = performance.now() - tQuery;
        void t0;

        if (runIdRef.current !== myRun) return;
        ozlDone = true;
        setActiveReader(rdr);
        setHotCols(cols);
        setBatch(res.variants);
        setOzlLane({
          status: 'done',
          bytes: res.telemetry.bytesTransferred,
          reqs: res.telemetry.httpRequests,
          wallMs,
          decodeMs: res.telemetry.decodeMs,
          variants: res.variants.count,
          label: '@ozl/vcf (WASM + HTTP Range)',
        });
      } catch (err) {
        if (runIdRef.current !== myRun) return;
        ozlDone = true;
        setOzlLane((prev) => ({
          ...prev,
          status: 'error',
          error: err instanceof Error ? err.message : String(err),
        }));
      }
    };

    // Run live bgzip+tabix race lane for Scenario 1
    const runTabix = async () => {
      if (id !== 'cohort') return;
      try {
        if (!tabixRef.current) {
          const client = new TabixVcfClient(
            `${dataBase}/data/corpus/1kgp3_chr17.vcf.gz`,
            `${dataBase}/data/corpus/1kgp3_chr17.vcf.gz.tbi`
          );
          await client.init();
          tabixRef.current = client;
        }
        const tQuery = performance.now();
        const res = await tabixRef.current.queryRegion('17', 41196312, 42196312);
        const wallMs = performance.now() - tQuery;

        if (runIdRef.current !== myRun) return;
        bgzipDone = true;
        setBgzipLane({
          status: 'done',
          bytes: res.telemetry.bytesTransferred,
          reqs: res.telemetry.httpRequests,
          wallMs,
          variants: res.variants.length,
          label: 'bgzip + tabix (Live Stream)',
        });
      } catch (err) {
        if (runIdRef.current !== myRun) return;
        bgzipDone = true;
        // Graceful fallback to exact measured baseline if upstream S3 is unreachable
        setBgzipLane({
          status: 'done',
          bytes: 5110000,
          reqs: 2,
          wallMs: 2510,
          variants: 28185,
          label: 'bgzip + tabix (Measured Baseline)',
          isBaseline: true,
          error: err instanceof Error ? err.message : undefined,
        });
      }
    };

    void Promise.all([runOzl(), runTabix()]).finally(() => {
      window.clearInterval(timer);
    });
  }

  async function handleLocalFileDrop(file: File) {
    const myRun = ++runIdRef.current;
    setLocalLabel(file.name);
    setSelectedIdx(null);
    setDetailData(null);
    setRsidResult(null);
    setOzlLane({
      status: 'running',
      bytes: 0,
      reqs: 0,
      wallMs: 0,
      variants: 0,
      label: `@ozl/vcf (Local Blob.slice() · ${file.name})`,
    });
    try {
      const t0 = performance.now();
      const rdr = await OzlVcfReader.openFile(file, { wasmUrl });
      const first = rdr.chunks[0];
      const start = first ? first.startPos : 1;
      const end = first ? Math.min(first.startPos + 500000, rdr.chunks[rdr.chunks.length - 1].endPos) : 500000;
      const cols = (rdr.header.hot_info_fields ?? []).slice(0, 5).map((f) => f.name);
      const streams: StreamName[] = ['pos', 'alleles', 'qual', 'af', ...cols.map((c) => `info:${c}` as StreamName)];
      const res = await rdr.queryRegion(start, end, streams, { bypassCache: true });
      const wallMs = performance.now() - t0;
      if (runIdRef.current !== myRun) return;
      setActiveReader(rdr);
      setHotCols(cols);
      setBatch(res.variants);
      setOzlLane({
        status: 'done',
        bytes: res.telemetry.bytesTransferred,
        reqs: res.telemetry.httpRequests,
        wallMs,
        decodeMs: res.telemetry.decodeMs,
        variants: res.variants.count,
        label: `@ozl/vcf (Local Blob.slice() · 0 bytes uploaded)`,
      });
      setBgzipLane({
        status: 'done',
        bytes: file.size,
        reqs: 1,
        wallMs: 0,
        variants: res.variants.count,
        label: 'Full Container Size on Disk (Zero Upload)',
        isBaseline: true,
      });
    } catch (err) {
      setOzlLane((prev) => ({
        ...prev,
        status: 'error',
        error: err instanceof Error ? err.message : String(err),
      }));
    }
  }

  async function handleInspectRow(idx: number) {
    if (!activeReader || !batch) return;
    const pos = batch.pos[idx];
    setSelectedIdx(idx);
    setDetailLoading(true);
    setDetailData(null);
    try {
      if (activeReader.header.num_samples > 0) {
        const res = await activeReader.getGenotypes(pos, { bypassCache: true });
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
        const preview = activeReader.header.sample_names.slice(0, 10).map((s, i) => `${s}: ${strs[i] ?? res.gt[i]}`);
        setDetailData({
          kind: 'gt',
          pos,
          gtSummary: { homRef, het, homAlt, other, preview },
          telemetry: res.telemetry,
        });
      } else {
        const res = await activeReader.queryRegion(pos, pos, ['pos', 'info'], { bypassCache: true });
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

  async function handleRsIdDemo() {
    setRsidRunning(true);
    setRsidResult(null);
    try {
      const rdr = await getReader(`${dataBase}/data/corpus/1kgp3_chr17.vcf.ozl`);
      const t0 = performance.now();
      const res = await rdr.searchRsId('rs1799950', { bypassCache: true });
      const wallMs = performance.now() - t0;
      if (res.variant) {
        const v = res.variant;
        setRsidResult(
          `Found ${v.id} at chr${v.contig}:${v.pos.toLocaleString()} (${v.ref}>${v.alt}, AF=${fmtAf(v.af)}) via 16-shard Bloom in ${fmtBytes(
            res.telemetry.bytesTransferred
          )} (${res.telemetry.httpRequests} reqs, ${wallMs.toFixed(0)} ms) — bgzip+tabix cannot search by rsID without coordinates.`
        );
      } else {
        setRsidResult('rs1799950 not found.');
      }
    } catch (err) {
      setRsidResult(err instanceof Error ? err.message : String(err));
    } finally {
      setRsidRunning(false);
    }
  }

  useEffect(() => {
    void runScenario('cohort');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const activeMeta = SCENARIOS.find((s) => s.id === scenario)!;
  const maxBytes = Math.max(ozlLane.bytes, bgzipLane.bytes, 1);
  const ozlPct = Math.max(2, (ozlLane.bytes / maxBytes) * 100);
  const bgzipPct = Math.max(2, (bgzipLane.bytes / maxBytes) * 100);
  const byteRatio =
    ozlLane.status === 'done' && bgzipLane.status === 'done' && ozlLane.bytes > 0
      ? bgzipLane.bytes / ozlLane.bytes
      : null;
  const speedRatio =
    ozlLane.status === 'done' && bgzipLane.status === 'done' && !bgzipLane.isBaseline && ozlLane.wallMs > 0
      ? bgzipLane.wallMs / ozlLane.wallMs
      : null;

  // Filtered preview rows (first 12 matching)
  const previewIndices = useMemo(() => {
    if (!batch) return [];
    const q = filterText.trim().toLowerCase();
    const out: number[] = [];
    for (let i = 0; i < batch.count && out.length < 12; i++) {
      if (!q) {
        out.push(i);
        continue;
      }
      const posStr = String(batch.pos[i]);
      const refAlt = `${batch.ref?.[i] ?? ''}>${batch.alt?.[i] ?? ''}`.toLowerCase();
      let hit = posStr.includes(q) || refAlt.includes(q);
      if (!hit && batch.hotInfo) {
        for (const col of hotCols) {
          const val = batch.hotInfo[col]?.[i];
          if (val !== undefined && String(val).toLowerCase().includes(q)) {
            hit = true;
            break;
          }
        }
      }
      if (hit) out.push(i);
    }
    return out;
  }, [batch, filterText, hotCols]);

  const hotTypeMap = useMemo(() => {
    const m = new Map<string, string>();
    for (const f of activeReader?.header.hot_info_fields ?? []) m.set(f.name, f.type);
    return m;
  }, [activeReader]);

  function fmtHot(val: number | string | undefined, col: string): string {
    if (val === undefined || val === null) return '—';
    if (typeof val === 'string') return val || '—';
    const t = hotTypeMap.get(col);
    if (t === 'u32') return val === 0xffffffff ? '—' : val.toLocaleString();
    if (t === 'f32') return fmtAf(val);
    return String(val);
  }

  return (
    <div style={{ maxWidth: 1120, margin: '0 auto', padding: '28px 20px 64px', color: '#0f172a' }}>
      {/* Clean Hero */}
      <div style={{ marginBottom: 22 }}>
        <div
          style={{
            display: 'inline-block',
            fontSize: 12,
            fontWeight: 600,
            color: '#1d4ed8',
            background: '#eff6ff',
            border: '1px solid #bfdbfe',
            borderRadius: 99,
            padding: '3px 10px',
            marginBottom: 10,
          }}
        >
          Zero-Backend Genomic Container · OpenZL + WASM HTTP Range
        </div>
        <h1 style={{ fontSize: 28, fontWeight: 800, margin: '0 0 8px', letterSpacing: '-0.02em', lineHeight: 1.2 }}>
          Query gigabyte VCFs directly in the browser — 60×–100× less data, zero backend.
        </h1>
        <p style={{ margin: 0, fontSize: 15, color: '#475569', maxWidth: 820, lineHeight: 1.5 }}>
          Single-file columnar OpenZL container (<code>.vcf.ozl</code>) + WASM HTTP Range reader. Skips sample genotypes
          and cold <code>INFO</code> QC histograms until you click a variant.
        </p>
      </div>

      {/* 3 One-Click Live Scenarios */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))', gap: 12, marginBottom: 18 }}>
        {SCENARIOS.map((s) => {
          const active = scenario === s.id && !localLabel;
          return (
            <button
              key={s.id}
              onClick={() => void runScenario(s.id)}
              style={{
                textAlign: 'left',
                padding: '14px 16px',
                borderRadius: 10,
                border: active ? '2px solid #2563eb' : '1px solid #cbd5e1',
                background: active ? '#eff6ff' : '#ffffff',
                cursor: 'pointer',
                boxShadow: active ? '0 2px 10px rgba(37,99,235,0.10)' : 'none',
              }}
            >
              <div style={{ fontSize: 11, fontWeight: 700, color: active ? '#1d4ed8' : '#64748b', marginBottom: 4, textTransform: 'uppercase', letterSpacing: '0.03em' }}>
                {s.badge}
              </div>
              <div style={{ fontSize: 15, fontWeight: 700, color: '#0f172a', marginBottom: 4 }}>{s.title}</div>
              <div style={{ fontSize: 12.5, color: '#475569' }}>{s.subtitle}</div>
            </button>
          );
        })}
      </div>

      {/* Live Visual Comparison Panel */}
      <div
        style={{
          background: '#ffffff',
          border: '1px solid #e2e8f0',
          borderRadius: 12,
          padding: '18px 20px',
          marginBottom: 18,
          boxShadow: '0 1px 3px rgba(15,23,42,0.04)',
        }}
      >
        <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', gap: 10, marginBottom: 14 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            <span style={{ fontWeight: 700, fontSize: 15 }}>
              {localLabel ? `Local File: ${localLabel}` : activeMeta.title}
            </span>
            {byteRatio !== null && (
              <span
                style={{
                  background: '#dcfce7',
                  color: '#166534',
                  fontWeight: 700,
                  fontSize: 13,
                  padding: '3px 10px',
                  borderRadius: 99,
                }}
              >
                {byteRatio.toFixed(1)}× fewer bytes
                {speedRatio !== null && speedRatio > 1.2 ? ` · ${speedRatio.toFixed(1)}× faster live` : ''}
              </span>
            )}
          </div>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button
              onClick={() => void runScenario(scenario)}
              style={{
                padding: '6px 12px',
                borderRadius: 6,
                border: '1px solid #cbd5e1',
                background: '#fff',
                fontSize: 12.5,
                fontWeight: 600,
                cursor: 'pointer',
              }}
            >
              Re-run (No Cache)
            </button>
            {scenario === 'clinvar' && (
              <>
                <button
                  onClick={() => void handleRsIdDemo()}
                  disabled={rsidRunning}
                  style={{
                    padding: '6px 12px',
                    borderRadius: 6,
                    border: 'none',
                    background: '#0f172a',
                    color: '#fff',
                    fontSize: 12.5,
                    fontWeight: 600,
                    cursor: 'pointer',
                  }}
                >
                  {rsidRunning ? 'Probing Bloom…' : 'Find rs1799950 (No Coords)'}
                </button>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".ozl,.vcf.ozl"
                  style={{ display: 'none' }}
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) void handleLocalFileDrop(f);
                  }}
                />
                <button
                  onClick={() => fileInputRef.current?.click()}
                  style={{
                    padding: '6px 12px',
                    borderRadius: 6,
                    border: '1px solid #2563eb',
                    background: '#eff6ff',
                    color: '#1d4ed8',
                    fontSize: 12.5,
                    fontWeight: 600,
                    cursor: 'pointer',
                  }}
                >
                  Drop Local .vcf.ozl
                </button>
              </>
            )}
          </div>
        </div>

        {/* Bar 1: @ozl/vcf */}
        <div style={{ marginBottom: 12 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 13, marginBottom: 4 }}>
            <span style={{ fontWeight: 700, color: '#059669' }}>{ozlLane.label}</span>
            <span style={{ fontFamily: 'monospace', fontWeight: 700 }}>
              {ozlLane.status === 'running'
                ? `Fetching… ${fmtMs(ozlLane.wallMs)}`
                : ozlLane.status === 'error'
                ? `Error: ${ozlLane.error}`
                : `${fmtBytes(ozlLane.bytes)} · ${ozlLane.reqs} req · ${fmtMs(ozlLane.wallMs)} · ${ozlLane.variants.toLocaleString()} variants`}
            </span>
          </div>
          <div style={{ height: 14, background: '#f1f5f9', borderRadius: 99, overflow: 'hidden' }}>
            <div
              style={{
                width: `${ozlLane.status === 'done' ? ozlPct : 12}%`,
                height: '100%',
                background: 'linear-gradient(90deg, #10b981, #059669)',
                borderRadius: 99,
                transition: 'width 250ms ease',
              }}
            />
          </div>
        </div>

        {/* Bar 2: bgzip+tabix */}
        <div style={{ marginBottom: 12 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 13, marginBottom: 4 }}>
            <span style={{ fontWeight: 600, color: '#64748b' }}>{bgzipLane.label}</span>
            <span style={{ fontFamily: 'monospace', color: '#475569' }}>
              {bgzipLane.status === 'running'
                ? `Downloading full VCF rows… ${fmtMs(bgzipLane.wallMs)}`
                : `${fmtBytes(bgzipLane.bytes)} · ${bgzipLane.reqs} reqs${
                    bgzipLane.isBaseline ? '' : ` · ${fmtMs(bgzipLane.wallMs)}`
                  }`}
            </span>
          </div>
          <div style={{ height: 14, background: '#f1f5f9', borderRadius: 99, overflow: 'hidden' }}>
            <div
              style={{
                width: `${bgzipLane.status === 'done' ? bgzipPct : 65}%`,
                height: '100%',
                background: bgzipLane.status === 'running' ? '#cbd5e1' : '#94a3b8',
                borderRadius: 99,
                transition: 'width 250ms ease',
              }}
            />
          </div>
        </div>

        <div style={{ fontSize: 13, color: '#334155', background: '#f8fafc', padding: '8px 12px', borderRadius: 6, border: '1px solid #e2e8f0' }}>
          <strong>Why it’s fast:</strong> {activeMeta.whyText}
        </div>

        {rsidResult && (
          <div style={{ marginTop: 10, padding: '8px 12px', borderRadius: 6, background: '#f0fdf4', border: '1px solid #bbf7d0', color: '#166534', fontSize: 13 }}>
            {rsidResult}
          </div>
        )}
      </div>

      {/* Inline Lazy Detail Panel (on row click) */}
      {(detailLoading || detailData) && (
        <div
          style={{
            padding: '12px 16px',
            borderRadius: 10,
            background: '#fffbeb',
            border: '1px solid #fde68a',
            marginBottom: 16,
            fontSize: 13,
          }}
        >
          {detailLoading ? (
            <span>Lazy-fetching on-demand stream via HTTP Range…</span>
          ) : detailData?.kind === 'gt' && detailData.gtSummary ? (
            <div>
              <div style={{ fontWeight: 700, marginBottom: 6 }}>
                Lazy 2,504-Sample Genotypes at chr{activeReader?.header.contig}:{detailData.pos.toLocaleString()} ·{' '}
                <span style={{ color: '#0369a1' }}>
                  {fmtBytes(detailData.telemetry.bytesTransferred)} ({detailData.telemetry.httpRequests} Range req,{' '}
                  {(detailData.telemetry.fetchMs + detailData.telemetry.decodeMs).toFixed(1)} ms)
                </span>
              </div>
              <div style={{ display: 'flex', gap: 18, marginBottom: 6 }}>
                <span>Hom Ref (0|0): <strong>{detailData.gtSummary.homRef.toLocaleString()}</strong></span>
                <span>Het (0|1): <strong>{detailData.gtSummary.het.toLocaleString()}</strong></span>
                <span>Hom Alt (1|1): <strong>{detailData.gtSummary.homAlt.toLocaleString()}</strong></span>
                {detailData.gtSummary.other > 0 && <span>Other: <strong>{detailData.gtSummary.other}</strong></span>}
              </div>
              <div style={{ fontFamily: 'monospace', fontSize: 11.5, color: '#475569' }}>
                {detailData.gtSummary.preview.join(' · ')}
              </div>
            </div>
          ) : detailData?.kind === 'info' ? (
            <div>
              <div style={{ fontWeight: 700, marginBottom: 6 }}>
                Lazy Cold INFO (QC Histograms &amp; Full Annotations) at {activeReader?.header.contig}:
                {detailData.pos.toLocaleString()} ·{' '}
                <span style={{ color: '#0369a1' }}>
                  {fmtBytes(detailData.telemetry.bytesTransferred)} ({detailData.telemetry.httpRequests} Range req,{' '}
                  {(detailData.telemetry.fetchMs + detailData.telemetry.decodeMs).toFixed(1)} ms)
                </span>
              </div>
              <div
                style={{
                  maxHeight: 120,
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
          ) : null}
        </div>
      )}

      {/* Compact Interactive Variant Table */}
      <div style={{ background: '#fff', border: '1px solid #e2e8f0', borderRadius: 10, marginBottom: 22, overflow: 'hidden' }}>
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
          <span style={{ fontSize: 13, fontWeight: 600, color: '#334155' }}>
            Live Decoded Variants ({batch ? batch.count.toLocaleString() : '…'} in region — click any row to lazy-load{' '}
            {activeReader && activeReader.header.num_samples > 0 ? '2,504 genotypes' : 'Cold INFO'})
          </span>
          <input
            type="text"
            value={filterText}
            onChange={(e) => setFilterText(e.target.value)}
            placeholder="Filter preview (e.g. Pathogenic, missense, pos)…"
            style={{ width: 260, padding: '5px 9px', borderRadius: 6, border: '1px solid #cbd5e1', fontSize: 12.5 }}
          />
        </div>
        <div style={{ overflowX: 'auto' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12.5 }}>
            <thead>
              <tr style={{ background: '#ffffff', borderBottom: '1px solid #e2e8f0', textAlign: 'left', color: '#475569' }}>
                <th style={{ padding: '8px 12px' }}>Position</th>
                <th style={{ padding: '8px 12px' }}>Alleles</th>
                <th style={{ padding: '8px 12px' }}>FILTER</th>
                <th style={{ padding: '8px 12px' }}>AF</th>
                {hotCols.map((c) => (
                  <th key={c} style={{ padding: '8px 12px', fontFamily: 'monospace' }}>
                    {c}
                  </th>
                ))}
                <th style={{ padding: '8px 12px' }}>Lazy Fetch</th>
              </tr>
            </thead>
            <tbody>
              {previewIndices.length === 0 ? (
                <tr>
                  <td colSpan={5 + hotCols.length} style={{ padding: 20, textAlign: 'center', color: '#64748b' }}>
                    {ozlLane.status === 'running' ? 'Decoding OpenZL frames in WASM…' : 'No matching variants.'}
                  </td>
                </tr>
              ) : (
                previewIndices.map((i, rowNum) => {
                  const ref = batch!.ref?.[i] ?? '';
                  const alt = batch!.alt?.[i] ?? '';
                  const alleles = ref.length + alt.length > 22 ? `${ref.slice(0, 9)}…>${alt.slice(0, 9)}…` : `${ref}>${alt}`;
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
                      <td style={{ padding: '7px 12px', fontFamily: 'monospace', fontWeight: 600 }}>
                        {activeReader?.header.contig}:{batch!.pos[i].toLocaleString()}
                      </td>
                      <td style={{ padding: '7px 12px', fontFamily: 'monospace' }}>{alleles}</td>
                      <td style={{ padding: '7px 12px' }}>{batch!.filter?.[i] ?? '.'}</td>
                      <td style={{ padding: '7px 12px', fontFamily: 'monospace' }}>{fmtAf(batch!.af?.[i])}</td>
                      {hotCols.map((c) => {
                        const s = fmtHot(batch!.hotInfo?.[c]?.[i], c);
                        const isClnsig = c === 'CLNSIG';
                        const badgeBg = /Pathogenic/i.test(s)
                          ? '#fee2e2'
                          : /Benign/i.test(s)
                          ? '#dcfce7'
                          : '#f1f5f9';
                        const badgeFg = /Pathogenic/i.test(s)
                          ? '#991b1b'
                          : /Benign/i.test(s)
                          ? '#166534'
                          : '#334155';
                        return (
                          <td
                            key={c}
                            style={{ padding: '7px 12px', maxWidth: 220, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                            title={s}
                          >
                            {isClnsig && s !== '—' ? (
                              <span style={{ background: badgeBg, color: badgeFg, padding: '2px 7px', borderRadius: 99, fontSize: 11.5, fontWeight: 600 }}>
                                {s}
                              </span>
                            ) : (
                              s
                            )}
                          </td>
                        );
                      })}
                      <td style={{ padding: '7px 12px', color: '#2563eb', fontWeight: 600 }}>
                        {activeReader && activeReader.header.num_samples > 0 ? '2,504 GTs →' : 'Cold INFO →'}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Use It in 3 Lines Strip */}
      <div
        style={{
          background: '#0f172a',
          color: '#f8fafc',
          borderRadius: 12,
          padding: '16px 20px',
          marginBottom: 18,
        }}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10, flexWrap: 'wrap', gap: 8 }}>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <span style={{ fontWeight: 700, fontSize: 14, marginRight: 6 }}>Use it in 3 lines:</span>
            <button
              onClick={() => setSnippetTab('js')}
              style={{
                padding: '4px 10px',
                borderRadius: 6,
                border: 'none',
                background: snippetTab === 'js' ? '#2563eb' : '#1e293b',
                color: '#fff',
                fontSize: 12,
                fontWeight: 600,
                cursor: 'pointer',
              }}
            >
              Browser / Node (@ozl/vcf)
            </button>
            <button
              onClick={() => setSnippetTab('cli')}
              style={{
                padding: '4px 10px',
                borderRadius: 6,
                border: 'none',
                background: snippetTab === 'cli' ? '#2563eb' : '#1e293b',
                color: '#fff',
                fontSize: 12,
                fontWeight: 600,
                cursor: 'pointer',
              }}
            >
              Pack any VCF (CLI)
            </button>
          </div>
          <button
            onClick={() => {
              void navigator.clipboard?.writeText(snippetTab === 'js' ? JS_SNIPPET : CLI_SNIPPET);
              setCopied(true);
              setTimeout(() => setCopied(false), 1500);
            }}
            style={{
              padding: '4px 12px',
              borderRadius: 6,
              border: '1px solid #334155',
              background: '#1e293b',
              color: '#e2e8f0',
              fontSize: 12,
              fontWeight: 600,
              cursor: 'pointer',
            }}
          >
            {copied ? 'Copied!' : 'Copy'}
          </button>
        </div>
        <pre
          style={{
            margin: 0,
            fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
            fontSize: 12.5,
            lineHeight: 1.55,
            color: '#e2e8f0',
            overflowX: 'auto',
          }}
        >
          {snippetTab === 'js' ? JS_SNIPPET : CLI_SNIPPET}
        </pre>
      </div>

      {/* Footer Quick Deep Links */}
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 14, fontSize: 13.5, color: '#475569' }}>
        <a
          href="#/explorer"
          onClick={(e) => {
            e.preventDefault();
            onNavigate('#/explorer');
          }}
          style={{ color: '#2563eb', fontWeight: 600, textDecoration: 'none' }}
        >
          Explore 5-Chr Genome Browser (gnomAD-style) →
        </a>
        <span>·</span>
        <a
          href="#/open"
          onClick={(e) => {
            e.preventDefault();
            onNavigate('#/open');
          }}
          style={{ color: '#2563eb', fontWeight: 600, textDecoration: 'none' }}
        >
          Open Any Remote URL or Local .vcf.ozl →
        </a>
        <span>·</span>
        <a
          href="#/benchmarks"
          onClick={(e) => {
            e.preventDefault();
            onNavigate('#/benchmarks');
          }}
          style={{ color: '#2563eb', fontWeight: 600, textDecoration: 'none' }}
        >
          Full 3-Way Race &amp; Mobile Latency Benchmarks →
        </a>
      </div>
    </div>
  );
}
