import {
  AF_BUCKETS,
  CATEGORY_META,
  type AfBucketId,
  type ImpactCategory,
  type VisualVariant,
} from './types.js';

const SVG_NS = 'http://www.w3.org/2000/svg';

function el<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs: Record<string, string | number> = {}
): SVGElementTagNameMap[K] {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    node.setAttribute(k, String(v));
  }
  return node;
}

function fmtAfShort(af: number): string {
  if (!Number.isFinite(af) || af === 0) return '0';
  return af < 0.001 ? af.toExponential(2) : af.toFixed(4);
}

function fmtBp(pos: number): string {
  if (pos >= 1e6) return `${(pos / 1e6).toFixed(2)} Mb`;
  if (pos >= 1e3) return `${(pos / 1e3).toFixed(1)} kb`;
  return String(pos);
}

// ============================================================================
// 1. VariantLollipopTrack — Coordinate scatter/lollipop with drag-to-zoom brush
// ============================================================================
export interface LollipopOptions {
  variants: VisualVariant[];
  regionStart: number;
  regionEnd: number;
  selectedPos?: number | null;
  height?: number;
  onSelectVariant?: (v: VisualVariant) => void;
  onBrushRange?: (start: number, end: number) => void;
}

export function renderVariantLollipop(container: HTMLElement, opts: LollipopOptions): void {
  const { variants, regionStart, regionEnd, selectedPos, height = 220, onSelectVariant, onBrushRange } = opts;
  container.innerHTML = '';
  container.style.position = 'relative';

  const width = Math.max(container.clientWidth || 760, 420);
  const padL = 52;
  const padR = 16;
  const padT = 18;
  const padB = 34;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;
  const span = Math.max(1, regionEnd - regionStart);

  const svg = el('svg', {
    viewBox: `0 0 ${width} ${height}`,
    width: '100%',
    height,
    style: 'display:block; user-select:none; cursor:crosshair; background:#ffffff;',
  });

  // Subtle horizontal gridlines for -log10(AF): 0 (AF=1), 2 (1%), 4 (0.01%), 6 (1e-6 / singleton)
  const yMax = 6;
  const yTicks = [
    { val: 0, label: '100%' },
    { val: 2, label: '1%' },
    { val: 4, label: '0.01%' },
    { val: 6, label: '≤1e-6' },
  ];
  for (const t of yTicks) {
    const y = padT + plotH - (t.val / yMax) * plotH;
    svg.appendChild(el('line', { x1: padL, x2: padL + plotW, y1: y, y2: y, stroke: '#f1f5f9', 'stroke-width': 1 }));
    const lbl = el('text', {
      x: padL - 6,
      y: y + 3.5,
      'text-anchor': 'end',
      fill: '#64748b',
      'font-size': 10,
      'font-family': 'ui-monospace, monospace',
    });
    lbl.textContent = t.label;
    svg.appendChild(lbl);
  }

  // Axis baseline
  svg.appendChild(
    el('line', { x1: padL, x2: padL + plotW, y1: padT + plotH, y2: padT + plotH, stroke: '#cbd5e1', 'stroke-width': 1 })
  );

  // X ticks (5 ticks)
  for (let i = 0; i <= 4; i++) {
    const pos = Math.round(regionStart + (span * i) / 4);
    const x = padL + (plotW * i) / 4;
    svg.appendChild(el('line', { x1: x, x2: x, y1: padT + plotH, y2: padT + plotH + 4, stroke: '#94a3b8' }));
    const lbl = el('text', {
      x,
      y: padT + plotH + 17,
      'text-anchor': i === 0 ? 'start' : i === 4 ? 'end' : 'middle',
      fill: '#475569',
      'font-size': 10,
      'font-family': 'ui-monospace, monospace',
    });
    lbl.textContent = pos.toLocaleString();
    svg.appendChild(lbl);
  }

  // Y-axis caption
  const yCap = el('text', {
    x: 12,
    y: padT + plotH / 2,
    transform: `rotate(-90 12 ${padT + plotH / 2})`,
    'text-anchor': 'middle',
    fill: '#64748b',
    'font-size': 10,
    'font-weight': 600,
  });
  yCap.textContent = 'Rarity (-log10 AF)';
  svg.appendChild(yCap);

  // Downsample gently if > 2,200 variants while ALWAYS preserving high-impact (plof/pathogenic/missense) & selected
  let plotted = variants;
  if (variants.length > 2200) {
    const priority: VisualVariant[] = [];
    const rest: VisualVariant[] = [];
    for (const v of variants) {
      if (v.category === 'pathogenic' || v.category === 'likely_pathogenic' || v.category === 'plof' || v.category === 'missense' || v.pos === selectedPos) {
        priority.push(v);
      } else {
        rest.push(v);
      }
    }
    const maxRest = Math.max(400, 2200 - priority.length);
    const step = Math.max(1, Math.ceil(rest.length / maxRest));
    plotted = [...priority];
    for (let i = 0; i < rest.length; i += step) plotted.push(rest[i]);
  }

  // Tooltip overlay
  const tooltip = document.createElement('div');
  tooltip.style.cssText =
    'position:absolute; pointer-events:none; display:none; z-index:20; background:#0f172a; color:#f8fafc; ' +
    'padding:6px 10px; border-radius:6px; font-size:11.5px; line-height:1.4; box-shadow:0 4px 12px rgba(0,0,0,0.2); max-width:290px;';
  container.appendChild(tooltip);

  // Brush overlay rect
  const brushRect = el('rect', {
    x: 0,
    y: padT,
    width: 0,
    height: plotH,
    fill: 'rgba(37, 99, 235, 0.14)',
    stroke: '#2563eb',
    'stroke-width': 1,
    visibility: 'hidden',
  });
  svg.appendChild(brushRect);

  // Draw stems + circles (background low-impact first, high-impact on top)
  const ordered = [...plotted].sort((a, b) => CATEGORY_META[b.category].order - CATEGORY_META[a.category].order);
  const gDots = el('g');

  for (const v of ordered) {
    const x = padL + ((v.pos - regionStart) / span) * plotW;
    if (x < padL - 2 || x > padL + plotW + 2) continue;
    const negLog = v.af > 0 ? Math.min(yMax, Math.max(0, -Math.log10(v.af))) : yMax;
    const y = padT + plotH - (negLog / yMax) * plotH;
    const isHigh = v.category === 'pathogenic' || v.category === 'likely_pathogenic' || v.category === 'plof';
    const isSel = selectedPos !== undefined && selectedPos !== null && v.pos === selectedPos;

    if (isHigh || isSel) {
      gDots.appendChild(
        el('line', {
          x1: x,
          x2: x,
          y1: padT + plotH,
          y2: y,
          stroke: isSel ? '#0f172a' : v.color,
          'stroke-opacity': isSel ? 0.9 : 0.35,
          'stroke-width': isSel ? 1.8 : 1,
        })
      );
    }

    const r = isSel ? 6 : isHigh ? 4.2 : v.category === 'missense' ? 3.2 : 2.3;
    const c = el('circle', {
      cx: x,
      cy: y,
      r,
      fill: v.color,
      'fill-opacity': isSel ? 1 : isHigh ? 0.92 : 0.65,
      stroke: isSel ? '#0f172a' : '#ffffff',
      'stroke-width': isSel ? 2 : 0.6,
      style: 'cursor:pointer;',
    });

    c.addEventListener('mouseenter', (ev) => {
      const rect = container.getBoundingClientRect();
      const mx = (ev as MouseEvent).clientX - rect.left;
      const my = (ev as MouseEvent).clientY - rect.top;
      const extra = v.clnsig
        ? `<br/><span style="color:#fca5a5">${v.clnsig}</span>${v.geneInfo ? ` · ${v.geneInfo}` : ''}`
        : v.vepSummary
        ? `<br/><span style="color:#fde68a">${v.vepSummary}</span>`
        : '';
      tooltip.innerHTML =
        `<strong>${v.contig}:${v.pos.toLocaleString()}</strong> ${v.ref}>${v.alt}<br/>` +
        `AF: <strong>${fmtAfShort(v.af)}</strong>${v.ac !== undefined ? ` · AC=${v.ac}` : ''}${v.nhomalt !== undefined ? ` · Hom=${v.nhomalt}` : ''}` +
        extra;
      tooltip.style.display = 'block';
      tooltip.style.left = `${Math.min(Math.max(8, mx + 12), rect.width - 280)}px`;
      tooltip.style.top = `${Math.max(4, my - 56)}px`;
    });
    c.addEventListener('mouseleave', () => {
      tooltip.style.display = 'none';
    });
    c.addEventListener('click', (ev) => {
      ev.stopPropagation();
      onSelectVariant?.(v);
    });
    gDots.appendChild(c);
  }
  svg.appendChild(gDots);

  // Drag-to-zoom brush interaction
  if (onBrushRange) {
    let dragging = false;
    let x0 = 0;
    const toLocalX = (clientX: number) => {
      const r = svg.getBoundingClientRect();
      const raw = ((clientX - r.left) / Math.max(1, r.width)) * width;
      return Math.min(padL + plotW, Math.max(padL, raw));
    };
    svg.addEventListener('mousedown', (ev) => {
      if ((ev.target as Element).tagName === 'circle') return;
      dragging = true;
      x0 = toLocalX(ev.clientX);
      brushRect.setAttribute('x', String(x0));
      brushRect.setAttribute('width', '0');
      brushRect.setAttribute('visibility', 'visible');
    });
    window.addEventListener(
      'mousemove',
      (ev) => {
        if (!dragging) return;
        const x1 = toLocalX(ev.clientX);
        brushRect.setAttribute('x', String(Math.min(x0, x1)));
        brushRect.setAttribute('width', String(Math.abs(x1 - x0)));
      },
      { passive: true }
    );
    window.addEventListener('mouseup', (ev) => {
      if (!dragging) return;
      dragging = false;
      const x1 = toLocalX(ev.clientX);
      brushRect.setAttribute('visibility', 'hidden');
      if (Math.abs(x1 - x0) >= 10) {
        const sPos = Math.round(regionStart + ((Math.min(x0, x1) - padL) / plotW) * span);
        const ePos = Math.round(regionStart + ((Math.max(x0, x1) - padL) / plotW) * span);
        if (ePos > sPos + 20) onBrushRange(sPos, ePos);
      }
    });
  }

  container.appendChild(svg);

  const hint = document.createElement('div');
  hint.style.cssText = 'font-size:11px; color:#64748b; display:flex; justify-content:space-between; margin-top:4px;';
  hint.innerHTML =
    `<span>Showing ${plotted.length.toLocaleString()} of ${variants.length.toLocaleString()} variants (${fmtBp(span)} window)</span>` +
    `<span>Drag horizontally to zoom · Click any dot to inspect</span>`;
  container.appendChild(hint);
}

// ============================================================================
// 2. VariantDensityBrush — 80-bin coordinate density bar track
// ============================================================================
export interface DensityOptions {
  variants: VisualVariant[];
  regionStart: number;
  regionEnd: number;
  height?: number;
  onBrushRange?: (start: number, end: number) => void;
}

export function renderDensityBrush(container: HTMLElement, opts: DensityOptions): void {
  const { variants, regionStart, regionEnd, height = 64, onBrushRange } = opts;
  container.innerHTML = '';
  const width = Math.max(container.clientWidth || 760, 360);
  const bins = 80;
  const counts = new Uint32Array(bins);
  const span = Math.max(1, regionEnd - regionStart);
  let maxC = 1;

  for (const v of variants) {
    const idx = Math.min(bins - 1, Math.max(0, Math.floor(((v.pos - regionStart) / span) * bins)));
    counts[idx]++;
    if (counts[idx] > maxC) maxC = counts[idx];
  }

  const svg = el('svg', {
    viewBox: `0 0 ${width} ${height}`,
    width: '100%',
    height,
    style: 'display:block; background:#f8fafc; border-radius:6px; cursor:pointer;',
  });
  const barW = width / bins;
  for (let i = 0; i < bins; i++) {
    const h = (counts[i] / maxC) * (height - 12);
    if (h <= 0) continue;
    const rect = el('rect', {
      x: i * barW + 0.5,
      y: height - h - 2,
      width: Math.max(1, barW - 1),
      height: h,
      fill: '#3b82f6',
      'fill-opacity': 0.72,
      rx: 1,
    });
    if (onBrushRange) {
      rect.addEventListener('click', () => {
        const bStart = Math.round(regionStart + (i / bins) * span);
        const bEnd = Math.round(regionStart + ((i + 1) / bins) * span);
        onBrushRange(bStart, Math.max(bStart + 500, bEnd));
      });
    }
    svg.appendChild(rect);
  }
  container.appendChild(svg);
}

// ============================================================================
// 3. AlleleFrequencySpectrum — Interactive clickable SFS histogram
// ============================================================================
export interface AfSpectrumOptions {
  variants: VisualVariant[];
  activeBucket: AfBucketId;
  onSelectBucket?: (bucket: AfBucketId) => void;
}

export function renderAfSpectrum(container: HTMLElement, opts: AfSpectrumOptions): void {
  const { variants, activeBucket, onSelectBucket } = opts;
  container.innerHTML = '';

  const counts = AF_BUCKETS.map((b) => ({
    ...b,
    count: variants.reduce((acc, v) => acc + (b.test(v) ? 1 : 0), 0),
  }));
  const maxC = Math.max(1, ...counts.map((c) => c.count));

  const wrap = document.createElement('div');
  wrap.style.cssText = 'display:grid; grid-template-columns:repeat(5, 1fr); gap:8px; align-items:end; height:128px; padding-top:8px;';

  for (const c of counts) {
    const isSel = activeBucket === c.id;
    const col = document.createElement('button');
    col.type = 'button';
    col.title = `${c.label}: ${c.count.toLocaleString()} variants (click to filter)`;
    col.style.cssText =
      'display:flex; flex-direction:column; align-items:center; justify-content:flex-end; height:100%; border:none; ' +
      `background:${isSel ? '#eff6ff' : 'transparent'}; border-radius:6px; padding:4px 2px; cursor:pointer; ` +
      `outline:${isSel ? '2px solid #2563eb' : 'none'};`;

    const num = document.createElement('div');
    num.style.cssText = 'font-size:11px; font-weight:700; font-family:ui-monospace, monospace; color:#0f172a; margin-bottom:4px;';
    num.textContent = c.count.toLocaleString();

    const barTrack = document.createElement('div');
    barTrack.style.cssText = 'width:100%; max-width:44px; height:72px; display:flex; align-items:flex-end;';
    const bar = document.createElement('div');
    const pct = Math.max(c.count > 0 ? 6 : 2, (c.count / maxC) * 100);
    bar.style.cssText =
      `width:100%; height:${pct}%; border-radius:4px 4px 0 0; ` +
      `background:${isSel ? '#2563eb' : '#60a5fa'}; transition:height 180ms ease;`;
    barTrack.appendChild(bar);

    const lbl = document.createElement('div');
    lbl.style.cssText = 'font-size:10.5px; color:#475569; margin-top:5px; font-weight:600; white-space:nowrap;';
    lbl.textContent = c.shortLabel;

    col.appendChild(num);
    col.appendChild(barTrack);
    col.appendChild(lbl);
    col.addEventListener('click', () => {
      onSelectBucket?.(isSel ? 'all' : c.id);
    });
    wrap.appendChild(col);
  }

  container.appendChild(wrap);
}

// ============================================================================
// 4. ConsequenceBreakdownBar — Interactive stacked proportion bar + pills
// ============================================================================
export interface ConsequenceBarOptions {
  variants: VisualVariant[];
  activeCategory: ImpactCategory | 'all';
  onSelectCategory?: (cat: ImpactCategory | 'all') => void;
}

export function renderConsequenceBar(container: HTMLElement, opts: ConsequenceBarOptions): void {
  const { variants, activeCategory, onSelectCategory } = opts;
  container.innerHTML = '';

  const counts = new Map<ImpactCategory, number>();
  for (const v of variants) {
    counts.set(v.category, (counts.get(v.category) ?? 0) + 1);
  }
  const items = Array.from(counts.entries())
    .sort((a, b) => CATEGORY_META[a[0]].order - CATEGORY_META[b[0]].order)
    .map(([cat, count]) => ({ cat, count, ...CATEGORY_META[cat] }));
  const total = Math.max(1, variants.length);

  // Stacked horizontal bar
  const bar = document.createElement('div');
  bar.style.cssText =
    'display:flex; height:18px; width:100%; border-radius:99px; overflow:hidden; background:#f1f5f9; margin-bottom:12px;';
  for (const it of items) {
    const seg = document.createElement('div');
    const pct = (it.count / total) * 100;
    seg.title = `${it.label}: ${it.count.toLocaleString()} (${pct.toFixed(1)}%)`;
    seg.style.cssText =
      `width:${Math.max(1.2, pct)}%; background:${it.color}; cursor:pointer; ` +
      `opacity:${activeCategory === 'all' || activeCategory === it.cat ? 1 : 0.25};`;
    seg.addEventListener('click', () => onSelectCategory?.(activeCategory === it.cat ? 'all' : it.cat));
    bar.appendChild(seg);
  }
  container.appendChild(bar);

  // Clickable pills
  const pills = document.createElement('div');
  pills.style.cssText = 'display:flex; flex-wrap:wrap; gap:6px;';
  for (const it of items) {
    const isSel = activeCategory === it.cat;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.style.cssText =
      'display:inline-flex; align-items:center; gap:6px; padding:4px 9px; border-radius:99px; font-size:11.5px; font-weight:600; cursor:pointer; ' +
      `border:${isSel ? `2px solid ${it.color}` : '1px solid #cbd5e1'}; background:${isSel ? '#f8fafc' : '#ffffff'}; color:#0f172a;`;
    btn.innerHTML =
      `<span style="width:8px; height:8px; border-radius:50%; background:${it.color}; display:inline-block;"></span>` +
      `<span>${it.label}</span>` +
      `<span style="font-family:ui-monospace, monospace; color:#475569">${it.count.toLocaleString()}</span>`;
    btn.addEventListener('click', () => onSelectCategory?.(isSel ? 'all' : it.cat));
    pills.appendChild(btn);
  }
  container.appendChild(pills);
}

// ============================================================================
// 5. AncestryComparisonChart — gnomAD AFR/AMR/EAS/NFE/SAS horizontal bars
// ============================================================================
const ANCESTRY_POPS: Array<{ key: 'AFR' | 'AMR' | 'EAS' | 'NFE' | 'SAS'; name: string; color: string }> = [
  { key: 'AFR', name: 'African / African American (AFR)', color: '#7c3aed' },
  { key: 'AMR', name: 'Admixed American (AMR)', color: '#ea580c' },
  { key: 'EAS', name: 'East Asian (EAS)', color: '#059669' },
  { key: 'NFE', name: 'Non-Finnish European (NFE)', color: '#2563eb' },
  { key: 'SAS', name: 'South Asian (SAS)', color: '#db2777' },
];

export function renderAncestryComparison(container: HTMLElement, variant: VisualVariant): void {
  container.innerHTML = '';
  const anc = variant.ancestryAf;
  if (!anc) {
    container.innerHTML = '<div style="font-size:12px; color:#64748b;">No ancestry AF columns in this dataset.</div>';
    return;
  }
  const vals = ANCESTRY_POPS.map((p) => ({ ...p, val: anc[p.key] ?? 0 }));
  const maxVal = Math.max(1e-6, ...vals.map((v) => v.val));

  // Highlight if non-NFE ancestry is >= 5x higher than NFE (classic European-blind clinical insight!)
  const nfe = anc.NFE ?? 0;
  const maxPop = vals.reduce((a, b) => (b.val > a.val ? b : a), vals[0]);
  const isEnriched = maxPop.key !== 'NFE' && maxPop.val > 0 && (nfe === 0 || maxPop.val / nfe >= 5);

  if (isEnriched) {
    const callout = document.createElement('div');
    callout.style.cssText =
      'margin-bottom:8px; padding:5px 9px; border-radius:6px; background:#f5f3ff; border:1px solid #ddd6fe; color:#5b21b6; font-size:11.5px; font-weight:600;';
    callout.textContent = `Ancestry-enriched in ${maxPop.key} (${fmtAfShort(maxPop.val)} vs NFE ${fmtAfShort(nfe)})`;
    container.appendChild(callout);
  }

  for (const row of vals) {
    const r = document.createElement('div');
    r.style.cssText = 'margin-bottom:6px;';
    const pct = row.val > 0 ? Math.max(3, (row.val / maxVal) * 100) : 0;
    r.innerHTML =
      `<div style="display:flex; justify-content:space-between; font-size:11.5px; margin-bottom:2px;">` +
      `<span style="color:#334155; font-weight:500;">${row.name}</span>` +
      `<span style="font-family:ui-monospace, monospace; font-weight:700; color:#0f172a;">${fmtAfShort(row.val)}</span>` +
      `</div>` +
      `<div style="height:8px; background:#f1f5f9; border-radius:99px; overflow:hidden;">` +
      `<div style="width:${pct}%; height:100%; background:${row.color}; border-radius:99px;"></div>` +
      `</div>`;
    container.appendChild(r);
  }
}

// ============================================================================
// 6. GenotypeHaplotypeStrip — High-density Canvas barcode of all 2,504 samples
// ============================================================================
export interface GenotypeCanvasOptions {
  gtStrings: string[];
  sampleNames: string[];
  pos: number;
  contig: string;
}

export function renderGenotypeCanvas(container: HTMLElement, opts: GenotypeCanvasOptions): void {
  const { gtStrings, sampleNames, pos, contig } = opts;
  container.innerHTML = '';

  let homRef = 0;
  let het = 0;
  let homAlt = 0;
  let other = 0;
  for (const g of gtStrings) {
    if (g === '0|0' || g === '0/0') homRef++;
    else if (g === '0|1' || g === '1|0' || g === '0/1' || g === '1/0') het++;
    else if (g === '1|1' || g === '1/1') homAlt++;
    else other++;
  }

  const hdr = document.createElement('div');
  hdr.style.cssText = 'display:flex; flex-wrap:wrap; gap:14px; font-size:12px; margin-bottom:8px; align-items:center;';
  hdr.innerHTML =
    `<strong>${contig}:${pos.toLocaleString()} (${gtStrings.length.toLocaleString()} samples)</strong>` +
    `<span><span style="display:inline-block;width:9px;height:9px;background:#e2e8f0;border:1px solid #cbd5e1;margin-right:4px;"></span>0|0: <strong>${homRef.toLocaleString()}</strong></span>` +
    `<span><span style="display:inline-block;width:9px;height:9px;background:#2563eb;margin-right:4px;"></span>0|1 / 1|0: <strong>${het.toLocaleString()}</strong></span>` +
    `<span><span style="display:inline-block;width:9px;height:9px;background:#dc2626;margin-right:4px;"></span>1|1: <strong>${homAlt.toLocaleString()}</strong></span>` +
    (other > 0 ? `<span>Other: <strong>${other}</strong></span>` : '');
  container.appendChild(hdr);

  // 2D grid canvas (e.g. 100 columns x 26 rows for 2,504 samples)
  const cols = 100;
  const rows = Math.max(1, Math.ceil(gtStrings.length / cols));
  const cellW = 7;
  const cellH = 6;
  const canvas = document.createElement('canvas');
  canvas.width = cols * cellW;
  canvas.height = rows * cellH;
  canvas.style.cssText = 'width:100%; max-width:720px; height:auto; display:block; border:1px solid #cbd5e1; border-radius:6px; cursor:crosshair;';

  const ctx = canvas.getContext('2d');
  if (ctx) {
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    for (let i = 0; i < gtStrings.length; i++) {
      const g = gtStrings[i];
      const r = Math.floor(i / cols);
      const c = i % cols;
      if (g === '0|0' || g === '0/0') ctx.fillStyle = '#e2e8f0';
      else if (g === '0|1' || g === '0/1') ctx.fillStyle = '#2563eb';
      else if (g === '1|0' || g === '1/0') ctx.fillStyle = '#0891b2';
      else if (g === '1|1' || g === '1/1') ctx.fillStyle = '#dc2626';
      else ctx.fillStyle = '#a855f7';
      ctx.fillRect(c * cellW + 0.5, r * cellH + 0.5, cellW - 1, cellH - 1);
    }
  }

  const hoverLine = document.createElement('div');
  hoverLine.style.cssText = 'font-size:11.5px; font-family:ui-monospace, monospace; color:#475569; margin-top:6px; min-height:16px;';
  hoverLine.textContent = 'Hover any cell in the 2,504-sample haplotype grid to inspect sample ID & genotype';

  canvas.addEventListener('mousemove', (ev) => {
    const rect = canvas.getBoundingClientRect();
    const cx = Math.floor((((ev.clientX - rect.left) / Math.max(1, rect.width)) * canvas.width) / cellW);
    const cy = Math.floor((((ev.clientY - rect.top) / Math.max(1, rect.height)) * canvas.height) / cellH);
    const idx = cy * cols + cx;
    if (idx >= 0 && idx < gtStrings.length) {
      hoverLine.textContent = `Sample #${idx + 1}: ${sampleNames[idx] ?? `S${idx}`}  →  GT = ${gtStrings[idx]}`;
    }
  });

  container.appendChild(canvas);
  container.appendChild(hoverLine);
}
