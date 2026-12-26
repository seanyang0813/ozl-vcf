import { useEffect, useMemo, useState } from 'react';
import { resolveHuggingFaceCommitUrl } from '@ozl/vcf';
import type { AfBucketId, ImpactCategory, PaletteMode } from '@ozl/vcf-widgets';

export const PERMANENT_VIEWER_BASE = 'https://seanyang0813.github.io/vcfdrop/';

export interface ShareForPaperProps {
  sourceUrl: string;
  contig: string;
  start: number;
  end: number;
  containerVersion?: number;
  numSamples?: number;
  fileSizeBytes?: number;
  passOnly?: boolean;
  afBucket?: AfBucketId;
  category?: ImpactCategory | 'all';
  palette?: PaletteMode;
  figureTitle?: string;
  figureCaption?: string;
  highlightPos?: number | null;
  onClose: () => void;
}

function fmtSize(b?: number): string {
  if (!b) return '—';
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  return `${(b / (1024 * 1024)).toFixed(2)} MB`;
}

export function ShareForPaperDrawer(props: ShareForPaperProps) {
  const {
    sourceUrl,
    contig,
    start,
    end,
    containerVersion,
    numSamples,
    fileSizeBytes,
    passOnly,
    afBucket,
    category,
    palette = 'okabe-ito',
    figureTitle = 'Interactive Genomic Figure',
    figureCaption = '',
    highlightPos,
    onClose,
  } = props;

  const [pinnedUrl, setPinnedUrl] = useState<string>(sourceUrl);
  const [commitSha, setCommitSha] = useState<string | undefined>(undefined);
  const [datasetRepo, setDatasetRepo] = useState<string | undefined>(undefined);
  const [resolving, setResolving] = useState<boolean>(false);
  const [doi, setDoi] = useState<string>('');
  const [titleInput, setTitleInput] = useState<string>(figureTitle);
  const [captionInput, setCaptionInput] = useState<string>(figureCaption);
  const [includeMetaInUrl, setIncludeMetaInUrl] = useState<boolean>(false);
  const [tab, setTab] = useState<'link' | 'manuscript' | 'embed' | 'views'>('link');
  const [copied, setCopied] = useState<boolean>(false);

  useEffect(() => {
    let alive = true;
    setPinnedUrl(sourceUrl);
    setCommitSha(undefined);
    setDatasetRepo(undefined);
    if (sourceUrl.startsWith('https://huggingface.co/datasets/')) {
      setResolving(true);
      void resolveHuggingFaceCommitUrl(sourceUrl)
        .then((res) => {
          if (!alive) return;
          setPinnedUrl(res.pinnedUrl);
          setCommitSha(res.commitSha);
          setDatasetRepo(res.datasetRepo);
        })
        .finally(() => {
          if (alive) setResolving(false);
        });
    }
    return () => {
      alive = false;
    };
  }, [sourceUrl]);

  const isLocal =
    sourceUrl.startsWith('local://') ||
    !sourceUrl.startsWith('http') ||
    sourceUrl.includes('.run.app/data/');

  const permanentLink = useMemo(() => {
    const parts: string[] = [];
    if (isLocal) {
      parts.push('hf=org/dataset@COMMIT_SHA/cohort.zvcf');
    } else {
      const hfMatch = pinnedUrl.match(/^https:\/\/huggingface\.co\/datasets\/([^/]+\/[^/]+)\/resolve\/([^/]+)\/(.+)$/);
      if (hfMatch) {
        parts.push(`hf=${hfMatch[1]}@${hfMatch[2]}/${hfMatch[3]}`);
      } else {
        parts.push(`url=${pinnedUrl.replace(/ /g, '%20')}`);
      }
    }
    parts.push(`locus=${contig}:${start}-${end}`);
    if (passOnly) parts.push('pass=1');
    if (afBucket && afBucket !== 'all') parts.push(`af=${encodeURIComponent(afBucket)}`);
    if (category && category !== 'all') parts.push(`cat=${encodeURIComponent(category)}`);
    if (palette === 'okabe-ito') parts.push('palette=okabe-ito');
    if (includeMetaInUrl) {
      if (highlightPos) parts.push(`pos=${highlightPos}`);
      if (titleInput.trim()) parts.push(`title=${encodeURIComponent(titleInput.trim())}`);
      if (captionInput.trim()) parts.push(`caption=${encodeURIComponent(captionInput.trim())}`);
    }
    return `${PERMANENT_VIEWER_BASE}#/open?${parts.join('&')}`;
  }, [
    isLocal,
    pinnedUrl,
    contig,
    start,
    end,
    passOnly,
    afBucket,
    category,
    palette,
    includeMetaInUrl,
    highlightPos,
    titleInput,
    captionInput,
  ]);

  const manuscriptText = useMemo(() => {
    const doiPart = doi.trim()
      ? ` (DataCite DOI: ${doi.trim()})`
      : datasetRepo
      ? ` (mint a permanent DataCite DOI in your Hugging Face dataset Settings -> DOI)`
      : '';
    const shaPart = commitSha ? ` pinned to immutable commit ${commitSha.slice(0, 12)}` : '';
    return (
      `Interactive variant data for ${contig}:${start.toLocaleString()}-${end.toLocaleString()} are archived in the open, ` +
      `seekable vcfdrop Zstd container format (.zvcf / .vcf.ozl, OZLVCF0${containerVersion ?? 4})${shaPart}${doiPart} and can be explored ` +
      `directly in any modern web browser without backend servers or bulk downloads at: ${permanentLink} ` +
      `(or self-hosted as a static Hugging Face Space alongside the dataset).`
    );
  }, [contig, start, end, containerVersion, commitSha, doi, datasetRepo, permanentLink]);

  const iframeSnippet = useMemo(
    () =>
      `<iframe\n  src="${permanentLink}"\n  title="${titleInput.replace(/"/g, '&quot;')}"\n  width="100%"\n  height="760"\n  style="border:1px solid #e2e8f0; border-radius:8px;"\n  loading="lazy"\n></iframe>`,
    [permanentLink, titleInput]
  );

  const viewsJsonSnippet = useMemo(
    () =>
      JSON.stringify(
        {
          schema: 'ozl-views-v1',
          title: titleInput.trim() || 'Interactive Paper Figures',
          doi: doi.trim() || undefined,
          datasetUrl: isLocal ? './cohort.vcf.ozl' : pinnedUrl,
          views: [
            {
              id: 'fig-1a',
              label: titleInput.trim() || `${contig}:${start.toLocaleString()}-${end.toLocaleString()}`,
              caption: captionInput.trim() || 'Primary interactive figure view.',
              start,
              end,
              passOnly: Boolean(passOnly),
              afBucket: afBucket ?? 'all',
              category: category ?? 'all',
              highlightPos: highlightPos ?? undefined,
              palette,
            },
          ],
        },
        null,
        2
      ),
    [titleInput, doi, isLocal, pinnedUrl, contig, start, end, captionInput, passOnly, afBucket, category, highlightPos, palette]
  );

  const activeText =
    tab === 'link'
      ? permanentLink
      : tab === 'manuscript'
      ? manuscriptText
      : tab === 'embed'
      ? iframeSnippet
      : viewsJsonSnippet;

  function copyActive() {
    void navigator.clipboard?.writeText(activeText);
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  }

  return (
    <div
      style={{
        marginBottom: 14,
        padding: 16,
        borderRadius: 10,
        background: '#ffffff',
        border: '2px solid #2563eb',
        boxShadow: '0 8px 24px rgba(15, 23, 42, 0.08)',
      }}
    >
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10, gap: 10 }}>
        <div>
          <h3 style={{ margin: 0, fontSize: 15.5, fontWeight: 700, color: '#0f172a' }}>
            Share for Peer-Reviewed Paper &amp; Provenance
          </h3>
          <div style={{ fontSize: 12, color: '#475569', marginTop: 2 }}>
            Generates permanent GitHub Pages links (zero <code>.run.app</code> URLs), resolves Hugging Face{' '}
            <code>/resolve/main/</code> → immutable 40-char commit SHA, and works with private reviewer tokens (
            <code>#...&amp;hfToken=hf_...</code>).
          </div>
        </div>
        <button
          onClick={onClose}
          style={{
            padding: '4px 9px',
            borderRadius: 6,
            border: '1px solid #cbd5e1',
            background: '#f8fafc',
            cursor: 'pointer',
            fontWeight: 700,
          }}
        >
          ✕
        </button>
      </div>

      {/* Provenance Strip */}
      <div
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          gap: 14,
          padding: '8px 12px',
          borderRadius: 7,
          background: '#f8fafc',
          border: '1px solid #e2e8f0',
          fontSize: 12,
          marginBottom: 12,
        }}
      >
        <span>
          Format: <strong>OZLVCF0{containerVersion ?? 4}</strong>
        </span>
        <span>
          Locus: <code>{contig}:{start.toLocaleString()}-{end.toLocaleString()}</code>
        </span>
        <span>
          Samples: <strong>{numSamples === 0 ? '0 (sites-only)' : numSamples?.toLocaleString() ?? '—'}</strong>
        </span>
        <span>
          Size: <strong>{fmtSize(fileSizeBytes)}</strong>
        </span>
        <span>
          Commit Pin:{' '}
          {resolving ? (
            <strong>Resolving HF SHA…</strong>
          ) : commitSha ? (
            <strong style={{ color: '#15803d', fontFamily: 'monospace' }}>{commitSha.slice(0, 12)} ✓</strong>
          ) : (
            <span style={{ color: '#64748b' }}>
              {isLocal ? 'Upload to Hugging Face Datasets for immutable SHA + DataCite DOI' : 'Non-HF URL (ensure immutable path)'}
            </span>
          )}
        </span>
      </div>

      {/* Editable Figure Title / Caption / DOI */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 10, marginBottom: 10 }}>
        <label style={{ fontSize: 12, color: '#334155' }}>
          Figure Title
          <input
            type="text"
            value={titleInput}
            onChange={(e) => setTitleInput(e.target.value)}
            placeholder="e.g. Fig. 2B — APP coding exons"
            style={{ display: 'block', width: '100%', marginTop: 3, padding: '6px 8px', borderRadius: 6, border: '1px solid #cbd5e1', fontSize: 12.5, boxSizing: 'border-box' }}
          />
        </label>
        <label style={{ fontSize: 12, color: '#334155' }}>
          Figure Caption
          <input
            type="text"
            value={captionInput}
            onChange={(e) => setCaptionInput(e.target.value)}
            placeholder="Optional short caption shown above figure"
            style={{ display: 'block', width: '100%', marginTop: 3, padding: '6px 8px', borderRadius: 6, border: '1px solid #cbd5e1', fontSize: 12.5, boxSizing: 'border-box' }}
          />
        </label>
        <label style={{ fontSize: 12, color: '#334155' }}>
          DataCite DOI (Optional — mint free in HF Dataset Settings)
          <input
            type="text"
            value={doi}
            onChange={(e) => setDoi(e.target.value)}
            placeholder="10.57967/hf/..."
            style={{ display: 'block', width: '100%', marginTop: 3, padding: '6px 8px', borderRadius: 6, border: '1px solid #cbd5e1', fontSize: 12.5, fontFamily: 'monospace', boxSizing: 'border-box' }}
          />
        </label>
      </div>

      <div style={{ marginBottom: 10 }}>
        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, color: '#475569', cursor: 'pointer' }}>
          <input
            type="checkbox"
            checked={includeMetaInUrl}
            onChange={(e) => setIncludeMetaInUrl(e.target.checked)}
          />
          <span>Include title, caption &amp; highlighted position in URL (unchecked keeps manuscript link short)</span>
        </label>
      </div>

      {/* Output Tabs */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8, flexWrap: 'wrap', gap: 8 }}>
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
          {(
            [
              ['link', 'Permanent Figure URL'],
              ['manuscript', 'Data Availability Text'],
              ['embed', '<iframe> Embed'],
              ['views', 'ozl-views.json'],
            ] as const
          ).map(([k, lbl]) => (
            <button
              key={k}
              onClick={() => {
                setTab(k);
                setCopied(false);
              }}
              style={{
                padding: '5px 10px',
                borderRadius: 6,
                border: tab === k ? '1px solid #2563eb' : '1px solid #cbd5e1',
                background: tab === k ? '#eff6ff' : '#ffffff',
                color: tab === k ? '#1d4ed8' : '#334155',
                fontSize: 12,
                fontWeight: 600,
                cursor: 'pointer',
              }}
            >
              {lbl}
            </button>
          ))}
        </div>
        <button
          onClick={copyActive}
          style={{
            padding: '5px 12px',
            borderRadius: 6,
            border: 'none',
            background: copied ? '#16a34a' : '#2563eb',
            color: '#ffffff',
            fontSize: 12,
            fontWeight: 600,
            cursor: 'pointer',
          }}
        >
          {copied ? 'Copied ✓' : 'Copy'}
        </button>
      </div>

      <pre
        style={{
          margin: 0,
          padding: 10,
          borderRadius: 6,
          background: '#0f172a',
          color: '#e2e8f0',
          fontSize: 11.5,
          lineHeight: 1.5,
          whiteSpace: 'pre-wrap',
          wordBreak: 'break-all',
          fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
        }}
      >
        {activeText}
      </pre>
    </div>
  );
}
