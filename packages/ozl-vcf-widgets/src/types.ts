import type { VariantColumnarBatch } from '@ozl/vcf';

export type ImpactCategory =
  | 'plof'
  | 'missense'
  | 'synonymous'
  | 'pathogenic'
  | 'likely_pathogenic'
  | 'vus'
  | 'benign'
  | 'other';

export interface VisualVariant {
  index: number;
  contig: string;
  pos: number;
  ref: string;
  alt: string;
  filter: string;
  af: number;
  ac?: number;
  an?: number;
  nhomalt?: number;
  grpmax?: string;
  vepSummary?: string;
  clnsig?: string;
  geneInfo?: string;
  clndn?: string;
  ancestryAf?: {
    AFR?: number;
    AMR?: number;
    EAS?: number;
    NFE?: number;
    SAS?: number;
  };
  category: ImpactCategory;
  color: string;
  label: string;
}

export type AfBucketId = 'all' | 'singleton' | 'ultra' | 'rare' | 'low' | 'common';

export const CATEGORY_META: Record<ImpactCategory, { label: string; color: string; order: number }> = {
  pathogenic: { label: 'Pathogenic', color: '#dc2626', order: 0 },
  likely_pathogenic: { label: 'Likely Pathogenic', color: '#ea580c', order: 1 },
  plof: { label: 'pLoF / High', color: '#dc2626', order: 2 },
  missense: { label: 'Missense / Mod', color: '#d97706', order: 3 },
  vus: { label: 'VUS / Conflicting', color: '#6366f1', order: 4 },
  synonymous: { label: 'Synonymous / Low', color: '#16a34a', order: 5 },
  benign: { label: 'Benign', color: '#16a34a', order: 6 },
  other: { label: 'Other / Non-coding', color: '#64748b', order: 7 },
};

export const AF_BUCKETS: Array<{ id: Exclude<AfBucketId, 'all'>; label: string; shortLabel: string; test: (v: VisualVariant) => boolean }> = [
  { id: 'singleton', label: 'AC=1 / AF=0', shortLabel: 'AC≤1', test: (v) => (v.ac !== undefined ? v.ac <= 1 : v.af === 0) },
  { id: 'ultra', label: '< 0.01% (<1e-4)', shortLabel: '<1e-4', test: (v) => v.af > 0 && v.af < 1e-4 && (v.ac === undefined || v.ac > 1) },
  { id: 'rare', label: '0.01%–0.1%', shortLabel: '1e-4–1e-3', test: (v) => v.af >= 1e-4 && v.af < 1e-3 },
  { id: 'low', label: '0.1%–1%', shortLabel: '1e-3–1%', test: (v) => v.af >= 1e-3 && v.af < 0.01 },
  { id: 'common', label: '≥ 1% (Common)', shortLabel: '≥1%', test: (v) => v.af >= 0.01 },
];

export function classifyVariant(clnsig?: string, vep?: string): ImpactCategory {
  if (clnsig) {
    const s = clnsig.toLowerCase();
    if (s.includes('likely_pathogenic')) return 'likely_pathogenic';
    if (s.includes('pathogenic') && !s.includes('conflicting')) return 'pathogenic';
    if (s.includes('benign') && !s.includes('conflicting')) return 'benign';
    if (s.includes('uncertain') || s.includes('conflicting')) return 'vus';
  }
  if (vep) {
    const s = vep.toLowerCase();
    if (
      s.includes('|high|') ||
      s.includes('stop_gained') ||
      s.includes('frameshift') ||
      s.includes('splice_acceptor') ||
      s.includes('splice_donor')
    ) {
      return 'plof';
    }
    if (s.includes('|moderate|') || s.includes('missense') || s.includes('inframe')) {
      return 'missense';
    }
    if (s.includes('|low|') || s.includes('synonymous')) {
      return 'synonymous';
    }
  }
  return 'other';
}

function readNum(arr: unknown, i: number): number | undefined {
  if (!arr || typeof arr !== 'object') return undefined;
  const v = (arr as ArrayLike<number>)[i];
  if (typeof v !== 'number' || Number.isNaN(v) || v === 0xffffffff) return undefined;
  return v;
}

function readStr(arr: unknown, i: number): string | undefined {
  if (!Array.isArray(arr)) return undefined;
  const v = arr[i];
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

/**
 * Converts a columnar VariantColumnarBatch from @ozl/vcf into typed VisualVariant records
 * ready for all @ozl/vcf-widgets visualizers.
 */
export function extractVisualVariants(
  batch: VariantColumnarBatch,
  maxItems = 50000
): VisualVariant[] {
  const n = Math.min(batch.count, maxItems);
  const out = new Array<VisualVariant>(n);
  const hot = batch.hotInfo;

  const acCol = hot?.AC;
  const anCol = hot?.AN;
  const homCol = hot?.nhomalt;
  const grpCol = hot?.grpmax;
  const vepCol = hot?.vep_summary;
  const clnCol = hot?.CLNSIG;
  const geneCol = hot?.GENEINFO;
  const dnCol = hot?.CLNDN;
  const afAfr = hot?.AF_afr;
  const afAmr = hot?.AF_amr;
  const afEas = hot?.AF_eas;
  const afNfe = hot?.AF_nfe;
  const afSas = hot?.AF_sas;
  const hasAnc = Boolean(afAfr || afAmr || afEas || afNfe || afSas);

  for (let i = 0; i < n; i++) {
    const pos = batch.pos[i];
    const ref = batch.ref?.[i] ?? '';
    const alt = batch.alt?.[i] ?? '';
    const filter = batch.filter?.[i] ?? '.';
    const rawAf = batch.af?.[i];
    const af = rawAf !== undefined && !Number.isNaN(rawAf) ? rawAf : 0;

    const clnsig = readStr(clnCol, i);
    const vepSummary = readStr(vepCol, i);
    const category = classifyVariant(clnsig, vepSummary);
    const meta = CATEGORY_META[category];

    const v: VisualVariant = {
      index: i,
      contig: batch.contig,
      pos,
      ref,
      alt,
      filter,
      af,
      ac: readNum(acCol, i),
      an: readNum(anCol, i),
      nhomalt: readNum(homCol, i),
      grpmax: readStr(grpCol, i),
      vepSummary,
      clnsig,
      geneInfo: readStr(geneCol, i),
      clndn: readStr(dnCol, i),
      category,
      color: meta.color,
      label: `${batch.contig}:${pos.toLocaleString()} ${ref}>${alt}`,
    };

    if (hasAnc) {
      v.ancestryAf = {
        AFR: readNum(afAfr, i),
        AMR: readNum(afAmr, i),
        EAS: readNum(afEas, i),
        NFE: readNum(afNfe, i),
        SAS: readNum(afSas, i),
      };
    }

    out[i] = v;
  }

  return out;
}

export function filterVisualVariants(
  variants: VisualVariant[],
  opts: { afBucket?: AfBucketId; category?: ImpactCategory | 'all'; query?: string }
): VisualVariant[] {
  const { afBucket = 'all', category = 'all', query = '' } = opts;
  const bucketDef = afBucket !== 'all' ? AF_BUCKETS.find((b) => b.id === afBucket) : undefined;
  const q = query.trim().toLowerCase();

  if (!bucketDef && category === 'all' && !q) return variants;

  const out: VisualVariant[] = [];
  for (let i = 0; i < variants.length; i++) {
    const v = variants[i];
    if (category !== 'all' && v.category !== category) continue;
    if (bucketDef && !bucketDef.test(v)) continue;
    if (q) {
      const hay = `${v.pos} ${v.ref}>${v.alt} ${v.vepSummary ?? ''} ${v.clnsig ?? ''} ${v.geneInfo ?? ''} ${v.clndn ?? ''}`.toLowerCase();
      if (!hay.includes(q)) continue;
    }
    out.push(v);
  }
  return out;
}
