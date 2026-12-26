import { CATEGORY_META, type AfBucketId, type GeneModel, type ImpactCategory, type VisualVariant } from './types.js';

export type PaletteMode = 'standard' | 'okabe-ito';

/**
 * Okabe-Ito colorblind-safe categorical palette (Nature Methods publication standard).
 */
export const OKABE_ITO_COLORS: Record<ImpactCategory, string> = {
  pathogenic: '#D55E00', // Vermilion
  likely_pathogenic: '#E69F00', // Orange
  plof: '#D55E00', // Vermilion
  missense: '#0072B2', // Blue
  vus: '#CC79A7', // Reddish Purple
  synonymous: '#009E73', // Bluish Green
  benign: '#009E73', // Bluish Green
  other: '#7F8C8D', // Neutral Gray
};

export function getCategoryColor(cat: ImpactCategory, palette: PaletteMode = 'standard'): string {
  return palette === 'okabe-ito' ? OKABE_ITO_COLORS[cat] : CATEGORY_META[cat].color;
}

export interface OzlFigureView {
  id: string;
  label: string;
  caption?: string;
  start: number;
  end: number;
  passOnly?: boolean;
  afBucket?: AfBucketId;
  category?: ImpactCategory | 'all';
  highlightPos?: number;
  palette?: PaletteMode;
}

export interface OzlViewsConfig {
  schema?: 'ozl-views-v1';
  title?: string;
  doi?: string;
  assembly?: string;
  datasetUrl?: string;
  gff3Url?: string;
  views: OzlFigureView[];
}

function escXml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function fmtAfPub(af: number): string {
  if (!Number.isFinite(af) || af === 0) return '0';
  return af < 0.001 ? af.toExponential(2) : af.toFixed(4);
}

export interface PublicationSvgOptions {
  title: string;
  subtitle?: string;
  contig: string;
  regionStart: number;
  regionEnd: number;
  variants: VisualVariant[];
  gene?: GeneModel;
  selectedVariant?: VisualVariant | null;
  palette?: PaletteMode;
  provenance?: string;
  width?: number;
}

/**
 * Exports a clean, Illustrator/Inkscape-editable publication-grade standalone SVG
 * with real sans-serif <text> nodes (never outlined paths), optional aligned exon track,
 * colorblind-safe Okabe-Ito palette support, legend, and provenance footer.
 */
export function exportPublicationSvg(opts: PublicationSvgOptions): string {
  const {
    title,
    subtitle,
    contig,
    regionStart,
    regionEnd,
    variants,
    gene,
    selectedVariant,
    palette = 'okabe-ito',
    provenance,
    width = 920,
  } = opts;

  const padL = 68;
  const padR = 24;
  const plotW = width - padL - padR;
  const span = Math.max(1, regionEnd - regionStart);

  const headerH = subtitle ? 56 : 40;
  const exonH = gene ? 54 : 0;
  const plotTop = headerH + exonH + 14;
  const plotH = 220;
  const legendTop = plotTop + plotH + 46;
  const footerTop = legendTop + 34;
  const totalH = footerTop + (provenance ? 24 : 10);

  const lines: string[] = [];
  lines.push(`<?xml version="1.0" encoding="UTF-8"?>`);
  lines.push(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${totalH}" viewBox="0 0 ${width} ${totalH}" font-family="Arial, Helvetica, 'Liberation Sans', sans-serif">`
  );
  lines.push(`  <rect x="0" y="0" width="${width}" height="${totalH}" fill="#FFFFFF"/>`);

  // Title & subtitle
  lines.push(
    `  <text x="${padL}" y="24" font-size="15" font-weight="700" fill="#0F172A">${escXml(title)}</text>`
  );
  if (subtitle) {
    lines.push(
      `  <text x="${padL}" y="42" font-size="11.5" fill="#475569">${escXml(subtitle)}</text>`
    );
  }

  // Optional aligned Gene Exon Track
  if (gene) {
    const exonY = headerH + 30;
    const allCoords = gene.exons.flat();
    const gMin = Math.min(...allCoords);
    const gMax = Math.max(...allCoords);
    const visStart = Math.max(regionStart, gMin);
    const visEnd = Math.min(regionEnd, gMax);

    lines.push(`  <g id="gene-exon-track">`);
    lines.push(
      `    <text x="${padL - 8}" y="${exonY + 4}" text-anchor="end" font-size="11" font-weight="700" fill="#1E293B">${escXml(gene.symbol)}</text>`
    );
    lines.push(
      `    <text x="${padL}" y="${headerH + 14}" font-size="10" fill="#475569">${escXml(
        `${gene.transcript} (${gene.assembly}, ${gene.exons.length} exons, ${gene.strand === -1 ? 'minus strand' : 'plus strand'})`
      )}</text>`
    );

    if (visEnd > visStart) {
      const x1 = padL + ((visStart - regionStart) / span) * plotW;
      const x2 = padL + ((visEnd - regionStart) / span) * plotW;
      lines.push(
        `    <line x1="${x1.toFixed(1)}" y1="${exonY}" x2="${x2.toFixed(1)}" y2="${exonY}" stroke="#64748B" stroke-width="1.4"/>`
      );
    }

    const totalExons = gene.exons.length;
    for (let i = 0; i < totalExons; i++) {
      const [es, ee] = gene.exons[i];
      if (ee < regionStart || es > regionEnd) continue;
      const isLast = i === totalExons - 1;
      const xs = padL + ((Math.max(regionStart, es) - regionStart) / span) * plotW;
      const xe = padL + ((Math.min(regionEnd, ee) - regionStart) / span) * plotW;
      const w = Math.max(3.5, xe - xs);
      const fill = isLast ? (palette === 'okabe-ito' ? '#E69F00' : '#D97706') : (palette === 'okabe-ito' ? '#0072B2' : '#2563EB');
      lines.push(
        `    <rect x="${xs.toFixed(1)}" y="${exonY - 6}" width="${w.toFixed(1)}" height="12" rx="1.5" fill="${fill}" stroke="#0F172A" stroke-width="0.4"/>`
      );
    }
    lines.push(`  </g>`);
  }

  // Lollipop plot axes & gridlines
  lines.push(`  <g id="lollipop-axes">`);
  const yMax = 6;
  const yTicks = [
    { val: 0, label: '100%' },
    { val: 2, label: '1%' },
    { val: 4, label: '0.01%' },
    { val: 6, label: '≤1e-6' },
  ];
  for (const t of yTicks) {
    const y = plotTop + plotH - (t.val / yMax) * plotH;
    lines.push(
      `    <line x1="${padL}" y1="${y.toFixed(1)}" x2="${padL + plotW}" y2="${y.toFixed(1)}" stroke="#E2E8F0" stroke-width="0.8"/>`
    );
    lines.push(
      `    <text x="${padL - 8}" y="${(y + 3.5).toFixed(1)}" text-anchor="end" font-size="10" fill="#475569">${escXml(t.label)}</text>`
    );
  }
  lines.push(
    `    <line x1="${padL}" y1="${plotTop}" x2="${padL}" y2="${plotTop + plotH}" stroke="#334155" stroke-width="1"/>`
  );
  lines.push(
    `    <line x1="${padL}" y1="${plotTop + plotH}" x2="${padL + plotW}" y2="${plotTop + plotH}" stroke="#334155" stroke-width="1"/>`
  );
  lines.push(
    `    <text x="16" y="${(plotTop + plotH / 2).toFixed(1)}" transform="rotate(-90 16 ${(plotTop + plotH / 2).toFixed(1)})" text-anchor="middle" font-size="11" font-weight="600" fill="#334155">Allele Frequency (-log10 AF)</text>`
  );

  for (let i = 0; i <= 4; i++) {
    const pos = Math.round(regionStart + (span * i) / 4);
    const x = padL + (plotW * i) / 4;
    const anchor = i === 0 ? 'start' : i === 4 ? 'end' : 'middle';
    lines.push(
      `    <line x1="${x.toFixed(1)}" y1="${plotTop + plotH}" x2="${x.toFixed(1)}" y2="${plotTop + plotH + 5}" stroke="#334155" stroke-width="1"/>`
    );
    lines.push(
      `    <text x="${x.toFixed(1)}" y="${plotTop + plotH + 18}" text-anchor="${anchor}" font-size="10" fill="#334155">${pos.toLocaleString()}</text>`
    );
  }
  lines.push(
    `    <text x="${(padL + plotW / 2).toFixed(1)}" y="${plotTop + plotH + 33}" text-anchor="middle" font-size="11" font-weight="600" fill="#334155">Genomic Position (${escXml(contig)})</text>`
  );
  lines.push(`  </g>`);

  // Variants layer (cap low-impact gently to keep Illustrator file crisp & fast)
  let plotted = variants;
  if (variants.length > 2000) {
    const hi: VisualVariant[] = [];
    const lo: VisualVariant[] = [];
    for (const v of variants) {
      if (v.category === 'pathogenic' || v.category === 'likely_pathogenic' || v.category === 'plof' || v.category === 'missense' || (selectedVariant && v.pos === selectedVariant.pos)) {
        hi.push(v);
      } else {
        lo.push(v);
      }
    }
    const step = Math.max(1, Math.ceil(lo.length / Math.max(400, 2000 - hi.length)));
    plotted = [...hi];
    for (let i = 0; i < lo.length; i += step) plotted.push(lo[i]);
  }
  const ordered = [...plotted].sort((a, b) => CATEGORY_META[b.category].order - CATEGORY_META[a.category].order);

  lines.push(`  <g id="variants">`);
  for (const v of ordered) {
    const x = padL + ((v.pos - regionStart) / span) * plotW;
    if (x < padL || x > padL + plotW) continue;
    const negLog = v.af > 0 ? Math.min(yMax, Math.max(0, -Math.log10(v.af))) : yMax;
    const y = plotTop + plotH - (negLog / yMax) * plotH;
    const col = getCategoryColor(v.category, palette);
    const isHigh = v.category === 'pathogenic' || v.category === 'likely_pathogenic' || v.category === 'plof';
    const isSel = selectedVariant && v.pos === selectedVariant.pos && v.ref === selectedVariant.ref && v.alt === selectedVariant.alt;

    if (isHigh || isSel) {
      lines.push(
        `    <line x1="${x.toFixed(1)}" y1="${plotTop + plotH}" x2="${x.toFixed(1)}" y2="${y.toFixed(1)}" stroke="${isSel ? '#0F172A' : col}" stroke-opacity="${isSel ? '0.9' : '0.4'}" stroke-width="${isSel ? '1.6' : '0.9'}"/>`
      );
    }
    const r = isSel ? 5.5 : isHigh ? 3.8 : v.category === 'missense' ? 3.0 : 2.1;
    lines.push(
      `    <circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="${r}" fill="${col}" fill-opacity="${isSel ? '1' : isHigh ? '0.92' : '0.72'}" stroke="${isSel ? '#0F172A' : '#FFFFFF'}" stroke-width="${isSel ? '1.6' : '0.5'}"/>`
    );
    if (isSel) {
      const labelTxt = `${v.contig}:${v.pos.toLocaleString()} ${v.ref}>${v.alt} (AF=${fmtAfPub(v.af)})`;
      const lx = Math.min(padL + plotW - 180, Math.max(padL + 6, x + 8));
      const ly = Math.max(plotTop + 14, y - 8);
      lines.push(
        `    <text x="${lx.toFixed(1)}" y="${ly.toFixed(1)}" font-size="10.5" font-weight="700" fill="#0F172A">${escXml(labelTxt)}</text>`
      );
    }
  }
  lines.push(`  </g>`);

  // Legend with counts
  const counts = new Map<ImpactCategory, number>();
  for (const v of variants) counts.set(v.category, (counts.get(v.category) ?? 0) + 1);
  const legItems = Array.from(counts.entries()).sort((a, b) => CATEGORY_META[a[0]].order - CATEGORY_META[b[0]].order);

  lines.push(`  <g id="legend">`);
  let curX = padL;
  for (const [cat, cnt] of legItems) {
    const col = getCategoryColor(cat, palette);
    const text = `${CATEGORY_META[cat].label} (n=${cnt.toLocaleString()})`;
    lines.push(`    <circle cx="${curX + 5}" cy="${legendTop}" r="4.5" fill="${col}"/>`);
    lines.push(
      `    <text x="${curX + 14}" y="${legendTop + 3.5}" font-size="10.5" fill="#1E293B">${escXml(text)}</text>`
    );
    curX += Math.max(118, text.length * 6.2 + 24);
    if (curX > width - 140) break;
  }
  lines.push(`  </g>`);

  // Provenance footer
  if (provenance) {
    lines.push(
      `  <text x="${padL}" y="${footerTop + 8}" font-size="9.5" fill="#64748B">${escXml(provenance)}</text>`
    );
  }

  lines.push(`</svg>`);
  return lines.join('\n');
}

/**
 * Parses a standard GFF3 text into GeneModel[] (works for any species: human, rice, mouse, yeast, pathogens).
 * Groups exon (or CDS fallback) features by Parent transcript ID and orders exons 5' -> 3' by strand.
 */
export function parseGff3GeneModels(
  gff3Text: string,
  options?: { contig?: string; assembly?: 'GRCh37' | 'GRCh38' }
): GeneModel[] {
  const normContig = (c: string) => c.replace(/^chr/i, '').toLowerCase();
  const targetContig = options?.contig ? normContig(options.contig) : null;

  const geneNames = new Map<string, string>(); // geneId -> symbol
  const txToGene = new Map<string, string>(); // txId -> geneId
  const txMeta = new Map<string, { contig: string; strand: 1 | -1; name?: string }>();
  const txExons = new Map<string, Array<[number, number]>>();
  const txCds = new Map<string, Array<[number, number]>>();

  const parseAttrs = (attrCol: string): Record<string, string> => {
    const out: Record<string, string> = {};
    for (const part of attrCol.split(';')) {
      const eq = part.indexOf('=');
      if (eq === -1) continue;
      const k = part.slice(0, eq).trim();
      const v = decodeURIComponent(part.slice(eq + 1).trim());
      out[k] = v;
    }
    return out;
  };

  for (const rawLine of gff3Text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const cols = line.split('\t');
    if (cols.length < 9) continue;
    const [seqid, , feature, startStr, endStr, , strandStr, , attrsStr] = cols;
    if (targetContig && normContig(seqid) !== targetContig) continue;
    const start = parseInt(startStr, 10);
    const end = parseInt(endStr, 10);
    if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
    const strand: 1 | -1 = strandStr === '-' ? -1 : 1;
    const attrs = parseAttrs(attrsStr);

    if (feature === 'gene') {
      const id = attrs.ID ?? attrs.gene_id;
      const name = attrs.Name ?? attrs.gene_name ?? attrs.Symbol ?? id;
      if (id && name) geneNames.set(id, name);
    } else if (feature === 'mRNA' || feature === 'transcript') {
      const id = attrs.ID ?? attrs.transcript_id;
      if (id) {
        if (attrs.Parent) txToGene.set(id, attrs.Parent.split(',')[0]);
        txMeta.set(id, { contig: seqid, strand, name: attrs.Name ?? attrs.gene_name });
      }
    } else if (feature === 'exon' || feature === 'CDS') {
      const parents = (attrs.Parent ?? attrs.transcript_id ?? attrs.ID ?? 'transcript').split(',');
      for (const p of parents) {
        const pid = p.trim();
        if (!pid) continue;
        if (!txMeta.has(pid)) txMeta.set(pid, { contig: seqid, strand, name: attrs.Name ?? attrs.gene_name });
        const bucket = feature === 'exon' ? txExons : txCds;
        const arr = bucket.get(pid) ?? [];
        arr.push([Math.min(start, end), Math.max(start, end)]);
        bucket.set(pid, arr);
      }
    }
  }

  const models: GeneModel[] = [];
  for (const [txId, meta] of txMeta.entries()) {
    const rawExons = txExons.get(txId) ?? txCds.get(txId);
    if (!rawExons || rawExons.length === 0) continue;
    // Order 5' -> 3' along the transcript (so the final item is always the terminal exon)
    const sorted = [...rawExons].sort((a, b) => (meta.strand === 1 ? a[0] - b[0] : b[0] - a[0]));
    const parentGeneId = txToGene.get(txId);
    const symbol = (parentGeneId ? geneNames.get(parentGeneId) : undefined) ?? meta.name ?? txId;
    models.push({
      symbol,
      transcript: txId,
      assembly: options?.assembly ?? 'GRCh38',
      contig: meta.contig,
      strand: meta.strand,
      exons: sorted,
    });
  }

  // Sort by exon count descending so the richest canonical transcript comes first
  models.sort((a, b) => b.exons.length - a.exons.length);
  return models;
}

/**
 * Exports filtered VisualVariant records to a valid VCF 4.3 file ready for bcftools / VEP / SnpEff.
 */
export function exportVariantsToVcf(
  variants: VisualVariant[],
  meta: { sourceUrl?: string; assembly?: string; contig?: string } = {}
): string {
  const lines: string[] = [
    '##fileformat=VCFv4.3',
    `##source=ozl-vcf${meta.sourceUrl ? ` (${meta.sourceUrl})` : ''}`,
    ...(meta.assembly ? [`##reference=${meta.assembly}`] : []),
    '##INFO=<ID=AF,Number=A,Type=Float,Description="Allele frequency">',
    '##INFO=<ID=AC,Number=A,Type=Integer,Description="Allele count">',
    '##INFO=<ID=AN,Number=1,Type=Integer,Description="Total allele number">',
    '##INFO=<ID=nhomalt,Number=A,Type=Integer,Description="Count of homozygous alternate individuals">',
    '##INFO=<ID=OZL_CAT,Number=1,Type=String,Description="Impact category classified by @ozl/vcf-widgets">',
    '##INFO=<ID=VEP_SUMMARY,Number=1,Type=String,Description="Primary VEP consequence summary">',
    '##INFO=<ID=CLNSIG,Number=1,Type=String,Description="ClinVar clinical significance">',
    '##INFO=<ID=GENEINFO,Number=1,Type=String,Description="Gene symbol and ID">',
    '#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO',
  ];

  const cleanInfoVal = (s: string) => s.replace(/[\s;=]/g, '_');

  for (const v of variants) {
    const infoParts: string[] = [];
    if (Number.isFinite(v.af)) infoParts.push(`AF=${v.af}`);
    if (v.ac !== undefined) infoParts.push(`AC=${v.ac}`);
    if (v.an !== undefined) infoParts.push(`AN=${v.an}`);
    if (v.nhomalt !== undefined) infoParts.push(`nhomalt=${v.nhomalt}`);
    infoParts.push(`OZL_CAT=${v.category}`);
    if (v.vepSummary) infoParts.push(`VEP_SUMMARY=${cleanInfoVal(v.vepSummary)}`);
    if (v.clnsig) infoParts.push(`CLNSIG=${cleanInfoVal(v.clnsig)}`);
    if (v.geneInfo) infoParts.push(`GENEINFO=${cleanInfoVal(v.geneInfo)}`);
    const infoStr = infoParts.length > 0 ? infoParts.join(';') : '.';
    lines.push(`${v.contig}\t${v.pos}\t.\t${v.ref || 'N'}\t${v.alt || '.'}\t.\t${v.filter || '.'}\t${infoStr}`);
  }

  return lines.join('\n') + '\n';
}
