#!/usr/bin/env node
/**
 * vcf-fig — Headless Publication SVG & PNG Preview CLI powered by @vcfdrop/svg-core.
 *
 * Produces byte-identical Illustrator/Inkscape-clean SVG output to the vcfdrop browser app,
 * rasterizes optional PNG previews via @resvg/resvg-js for multimodal agent verification,
 * and outputs structured RenderReport JSON to stdout with `--report json`.
 *
 * Usage:
 *   vcf-fig render <input.vcf.gz|input.vcf|input.zvcf> \
 *     (--gene BRCA1 | --region 17:41196312-41277500) \
 *     --assembly GRCh38|GRCh37|mm39|custom \
 *     [--pass-only] [--af-max 0.005] [--consequences pathogenic,plof,missense] \
 *     [--highlight rs80357906,41245466] [--width 89mm|136mm|180mm] \
 *     [--mode lollipop|density] [--intron-scale linear|compressed] [--max-labels 8] \
 *     [--gff3 genes.gff3] [--title "..."] --out fig.svg [--preview fig.png] [--report json]
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { TabixIndexedFile } from '@gmod/tabix';
import { Resvg } from '@resvg/resvg-js';
import { OzlVcfReader, openVcfByteStream } from '@ozl/vcf';
import {
  contigsMatch,
  parseGff3Genes,
  renderFigureSvg,
  resolveSpecRegionAndGene,
  validateFigureSpec,
} from '@vcfdrop/svg-core';

class NodeRandomAccessFilehandle {
  constructor(filePath) {
    this.filePath = filePath;
    this._fh = null;
  }

  async _open() {
    if (!this._fh) {
      this._fh = await fsp.open(this.filePath, 'r');
    }
    return this._fh;
  }

  async stat() {
    const st = await fsp.stat(this.filePath);
    return { size: st.size };
  }

  async read(buf, offset, length, position) {
    // Support both (length, position) and (buffer, offset, length, position) calling conventions
    const fh = await this._open();
    if (typeof buf === 'number') {
      const len = buf;
      const pos = offset ?? 0;
      const out = Buffer.allocUnsafe(len);
      const { bytesRead } = await fh.read(out, 0, len, pos);
      return out.subarray(0, bytesRead);
    }
    const { bytesRead } = await fh.read(buf, offset, length, position);
    return { bytesRead, buffer: buf };
  }

  async readFile() {
    return fsp.readFile(this.filePath);
  }

  async close() {
    if (this._fh) {
      await this._fh.close();
      this._fh = null;
    }
  }
}

function printUsage() {
  console.error(`Usage:
  vcf-fig render <input.vcf.gz|input.vcf|input.zvcf> [options]

Required:
  --gene <SYMBOL> | --region <chr:start-end>   Target gene or genomic window
  --out <fig.svg>                              Output Illustrator-clean SVG path

Options:
  --assembly <GRCh38|GRCh37|mm39|custom>       Genome assembly (default: GRCh38)
  --tbi <file.tbi>                             Explicit .tbi path (auto-detected if <input>.tbi exists)
  --gff3 <genes.gff3>                          Optional GFF3 gene annotation for custom/non-human species
  --pass-only                                  Keep only FILTER=PASS (or .) variants
  --af-max <float>                             Maximum allele frequency (e.g. 0.005)
  --consequences <csv>                         Filter consequences/categories (e.g. pathogenic,plof,missense)
  --highlight <csv>                            Comma-separated rsIDs or positions to highlight & label
  --width <89mm|136mm|180mm>                   Journal column width preset (default: 89mm)
  --mode <lollipop|density>                    Plot mode (default: lollipop)
  --intron-scale <linear|compressed>           Intron scaling (default: linear)
  --max-labels <int>                           Maximum de-collided callout labels
  --title <string>                             Custom figure title
  --subtitle <string>                          Custom figure subtitle
  --provenance <string>                        Custom provenance footer
  --preview <fig.png>                          Rasterize crisp PNG preview via @resvg/resvg-js
  --report <json>                              Print structured RenderReport JSON to stdout`);
}

function parseArgs(argv) {
  if (argv.length === 0 || argv[0] === '--help' || argv[0] === '-h') {
    printUsage();
    process.exit(0);
  }
  const cmd = argv[0];
  if (cmd !== 'render') {
    console.error(`Unknown subcommand "${cmd}". Expected "render".`);
    printUsage();
    process.exit(1);
  }

  const opts = {
    input: '',
    assembly: 'GRCh38',
    widthMm: 89,
    mode: 'lollipop',
    intronScale: 'linear',
    passOnly: false,
    reportFormat: null,
  };

  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--gene') opts.gene = argv[++i];
    else if (a === '--region') opts.region = argv[++i];
    else if (a === '--assembly') opts.assembly = argv[++i];
    else if (a === '--tbi') opts.tbi = argv[++i];
    else if (a === '--gff3') opts.gff3 = argv[++i];
    else if (a === '--pass-only') opts.passOnly = true;
    else if (a === '--af-max') opts.afMax = Number.parseFloat(argv[++i]);
    else if (a === '--consequences') opts.consequences = argv[++i].split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--highlight') opts.highlightIds = argv[++i].split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--width') {
      const w = parseInt(String(argv[++i]).replace(/mm$/i, ''), 10);
      opts.widthMm = w;
    } else if (a === '--mode') opts.mode = argv[++i];
    else if (a === '--intron-scale') opts.intronScale = argv[++i];
    else if (a === '--max-labels') opts.maxLabels = parseInt(argv[++i], 10);
    else if (a === '--title') opts.title = argv[++i];
    else if (a === '--subtitle') opts.subtitle = argv[++i];
    else if (a === '--provenance') opts.provenance = argv[++i];
    else if (a === '--out' || a === '-o') opts.out = argv[++i];
    else if (a === '--preview') opts.preview = argv[++i];
    else if (a === '--report') opts.reportFormat = argv[++i];
    else if (!a.startsWith('-') && !opts.input) opts.input = a;
    else {
      console.error(`Unknown argument: ${a}`);
      process.exit(1);
    }
  }
  return opts;
}

function parseInfoMap(infoStr) {
  const map = {};
  if (!infoStr || infoStr === '.') return map;
  for (const token of infoStr.split(';')) {
    if (!token) continue;
    const eq = token.indexOf('=');
    if (eq === -1) map[token] = '1';
    else map[token.slice(0, eq)] = token.slice(eq + 1);
  }
  return map;
}

function parseFirstNum(raw) {
  if (!raw || raw === '.') return undefined;
  const n = Number(raw.split(',')[0]);
  return Number.isFinite(n) ? n : undefined;
}

function extractVepSummary(raw) {
  if (!raw) return undefined;
  const first = raw.split(',')[0];
  const parts = first.split('|');
  if (parts.length >= 4) {
    return `${parts[1] || ''}|${parts[2] || ''}|${parts[3] || ''}${parts[10] ? `|${parts[10]}` : ''}`;
  }
  return first.slice(0, 80);
}

function parseVcfLineToCoreVariant(line) {
  const cols = line.split('\t');
  if (cols.length < 8) return null;
  const pos = parseInt(cols[1], 10);
  if (!Number.isFinite(pos)) return null;
  const info = parseInfoMap(cols[7]);
  let af = parseFirstNum(info.AF) ?? parseFirstNum(info.AF_grpmax) ?? parseFirstNum(info.AF_TGP) ?? parseFirstNum(info.AF_EXAC);
  const ac = parseFirstNum(info.AC);
  const an = parseFirstNum(info.AN);
  if (af === undefined && ac !== undefined && an !== undefined && an > 0) {
    af = ac / an;
  }
  const vepSummary = extractVepSummary(info.vep ?? info.CSQ ?? info.ANN);
  return {
    contig: cols[0],
    pos,
    id: cols[2] && cols[2] !== '.' ? cols[2] : undefined,
    ref: cols[3],
    alt: cols[4],
    filter: cols[6] || '.',
    af: af ?? 0,
    ac,
    an,
    clnsig: info.CLNSIG,
    vepSummary,
    consequence: info.MC,
  };
}

async function loadVariantsForRegion(inputPath, region, explicitTbi) {
  const lower = inputPath.toLowerCase();

  // 1. Seekable .zvcf / .vcf.ozl
  if (lower.endsWith('.zvcf') || lower.endsWith('.ozl')) {
    const buf = await fsp.readFile(inputPath);
    const reader = await OzlVcfReader.openFile(new Blob([buf]));
    const availHot = new Set((reader.header.hot_info_fields ?? []).map((f) => f.name));
    const wantHot = ['CLNSIG', 'vep_summary', 'AC', 'AN', 'MC'].filter((k) => availHot.has(k));
    const streams = ['pos', 'alleles', 'qual', 'af', 'id', ...wantHot.map((h) => `info:${h}`)];
    const { variants } = await reader.queryRegion(region.start, region.end, streams);
    const out = [];
    for (let i = 0; i < variants.count; i++) {
      out.push({
        contig: variants.contig,
        pos: variants.pos[i],
        id: variants.id?.[i] && variants.id[i] !== '.' ? variants.id[i] : undefined,
        ref: variants.ref?.[i] ?? '',
        alt: variants.alt?.[i] ?? '',
        filter: variants.filter?.[i] ?? '.',
        af: variants.af?.[i] !== undefined && !Number.isNaN(variants.af[i]) ? variants.af[i] : 0,
        ac: variants.hotInfo?.AC?.[i],
        an: variants.hotInfo?.AN?.[i],
        clnsig: variants.hotInfo?.CLNSIG?.[i],
        vepSummary: variants.hotInfo?.vep_summary?.[i],
        consequence: variants.hotInfo?.MC?.[i],
      });
    }
    return out;
  }

  // 2. Indexed .vcf.gz + .tbi (fast random-access seek on multi-GB files)
  const tbiPath = explicitTbi || `${inputPath}.tbi`;
  if ((lower.endsWith('.gz') || lower.endsWith('.bgz')) && fs.existsSync(tbiPath)) {
    const vcfFh = new NodeRandomAccessFilehandle(inputPath);
    const tbiFh = new NodeRandomAccessFilehandle(tbiPath);
    try {
      const tabix = new TabixIndexedFile({ filehandle: vcfFh, tbiFilehandle: tbiFh });
      const refNames = await tabix.getReferenceSequenceNames();
      const matchedContig = refNames.find((r) => contigsMatch(r, region.contig)) ?? region.contig;
      const out = [];
      await tabix.getLines(matchedContig, Math.max(0, region.start - 1), region.end, (line) => {
        if (!line || line.charCodeAt(0) === 35) return;
        const v = parseVcfLineToCoreVariant(line);
        if (v && v.pos >= region.start && v.pos <= region.end) {
          out.push(v);
        }
      });
      return out;
    } finally {
      await vcfFh.close();
      await tbiFh.close();
    }
  }

  // 3. Unindexed .vcf or .vcf.gz (BGZF-aware streaming decompression)
  const rawBuf = await fsp.readFile(inputPath);
  const stream = await openVcfByteStream(new Blob([rawBuf]));
  const reader = stream.getReader();
  const dec = new TextDecoder('utf-8');
  let leftover = '';
  const out = [];

  const handleLine = (ln) => {
    if (!ln || ln.charCodeAt(0) === 35) return;
    const tab1 = ln.indexOf('\t');
    if (tab1 === -1) return;
    const ctg = ln.slice(0, tab1);
    if (!contigsMatch(ctg, region.contig)) return;
    const tab2 = ln.indexOf('\t', tab1 + 1);
    if (tab2 === -1) return;
    const pos = parseInt(ln.slice(tab1 + 1, tab2), 10);
    if (pos < region.start || pos > region.end) return;
    const v = parseVcfLineToCoreVariant(ln);
    if (v) out.push(v);
  };

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    const text = leftover + dec.decode(value, { stream: true });
    const lines = text.split(/\r?\n/);
    leftover = lines.pop() ?? '';
    for (const ln of lines) handleLine(ln);
  }
  if (leftover) handleLine(leftover);
  return out;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.input || !opts.out) {
    console.error('Error: <input.vcf.gz> and --out <fig.svg> are required.');
    printUsage();
    process.exit(1);
  }
  if (!fs.existsSync(opts.input)) {
    console.error(`Error: input file not found: ${opts.input}`);
    process.exit(1);
  }

  let customGenes;
  if (opts.gff3) {
    const gffText = await fsp.readFile(opts.gff3, 'utf8');
    customGenes = parseGff3Genes(gffText, { assembly: opts.assembly });
  }

  const rawSpec = {
    ...(opts.region ? { region: opts.region } : {}),
    ...(opts.gene ? { gene: opts.gene } : {}),
    assembly: opts.assembly,
    filters: {
      passOnly: opts.passOnly,
      ...(opts.afMax !== undefined && Number.isFinite(opts.afMax) ? { afMax: opts.afMax } : {}),
      ...(opts.consequences ? { consequences: opts.consequences } : {}),
      ...(opts.highlightIds ? { highlightIds: opts.highlightIds } : {}),
    },
    layout: {
      widthMm: opts.widthMm,
      mode: opts.mode,
      intronScale: opts.intronScale,
      ...(opts.maxLabels !== undefined && Number.isFinite(opts.maxLabels) ? { maxLabels: opts.maxLabels } : {}),
    },
    ...(opts.title ? { title: opts.title } : {}),
    ...(opts.subtitle ? { subtitle: opts.subtitle } : {}),
    provenance:
      opts.provenance ??
      `vcfdrop svg-core · ${opts.widthMm}mm · ${opts.mode} · ${opts.intronScale} introns · Okabe-Ito · editable Arial text`,
  };

  const validation = validateFigureSpec(rawSpec);
  if (!validation.ok || !validation.spec) {
    console.error(`Invalid FigureSpec:\n  - ${validation.errors.join('\n  - ')}`);
    process.exit(1);
  }

  const { region, gene } = resolveSpecRegionAndGene(validation.spec, { customGenes });
  const variants = await loadVariantsForRegion(opts.input, region, opts.tbi);
  const { svg, report } = renderFigureSvg(validation.spec, variants, { gene, customGenes });

  await fsp.mkdir(path.dirname(path.resolve(opts.out)), { recursive: true });
  await fsp.writeFile(opts.out, svg, 'utf8');

  if (opts.preview) {
    await fsp.mkdir(path.dirname(path.resolve(opts.preview)), { recursive: true });
    // Rasterize at crisp 300-DPI-equivalent width (~1200px for 89mm, ~1800px for 136mm, ~2400px for 180mm)
    const targetPx = Math.round((opts.widthMm / 25.4) * 300);
    const resvg = new Resvg(svg, {
      fitTo: { mode: 'width', value: targetPx },
      font: { loadSystemFonts: true },
    });
    const pngData = resvg.render();
    await fsp.writeFile(opts.preview, pngData.asPng());
  }

  if (opts.reportFormat === 'json') {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.error(
      `Wrote ${opts.out}${opts.preview ? ` + ${opts.preview}` : ''} (${report.variantsPlotted}/${report.variantsInWindow} variants, ${report.labelsPlaced}/${report.labelsRequested} labels)`
    );
    for (const w of report.warnings) {
      console.error(`WARNING: ${w}`);
    }
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
