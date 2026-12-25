// Verified GRCh37 clinical genes (with Ensembl IDs & strand), panels, rsIDs,
// and structured 1000 Genomes Phase 3 INFO parser.

export const MOUNTED_CHROMOSOMES = ['17', '19', '20', '21', '22'];

export const CLINICAL_GENES = [
  { symbol: 'BRCA1', ensemblId: 'ENSG00000012048', strand: '-', chr: '17', start: 41196312, end: 41277500, category: 'Oncology', fullName: 'BRCA1 DNA repair associated', description: 'Hereditary breast & ovarian cancer tumor suppressor' },
  { symbol: 'TP53',  ensemblId: 'ENSG00000141510', strand: '-', chr: '17', start: 7571720,  end: 7590868,  category: 'Oncology', fullName: 'Tumor protein p53', description: 'Tumor suppressor p53 (Li-Fraumeni syndrome)' },
  { symbol: 'ERBB2', ensemblId: 'ENSG00000141736', strand: '+', chr: '17', start: 37844167, end: 37886679, category: 'Oncology', fullName: 'Erb-b2 receptor tyrosine kinase 2', description: 'HER2 receptor tyrosine kinase' },
  { symbol: 'NF1',   ensemblId: 'ENSG00000196712', strand: '+', chr: '17', start: 29421945, end: 29704695, category: 'Neuro',    fullName: 'Neurofibromin 1', description: 'Neurofibromatosis type 1 (neurofibromin)' },
  { symbol: 'MAPT',  ensemblId: 'ENSG00000186868', strand: '+', chr: '17', start: 43971748, end: 44105700, category: 'Neuro',    fullName: 'Microtubule associated protein tau', description: 'Tau protein (FTD / Alzheimer)' },
  { symbol: 'APOE',  ensemblId: 'ENSG00000130203', strand: '+', chr: '19', start: 45409011, end: 45412650, category: 'Neuro',    fullName: 'Apolipoprotein E', description: 'Alzheimer risk & lipid transport' },
  { symbol: 'LDLR',  ensemblId: 'ENSG00000130164', strand: '+', chr: '19', start: 11200038, end: 11244505, category: 'Cardio',   fullName: 'Low density lipoprotein receptor', description: 'Familial hypercholesterolemia receptor' },
  { symbol: 'STK11', ensemblId: 'ENSG00000118046', strand: '+', chr: '19', start: 1205798,  end: 1228434,  category: 'Oncology', fullName: 'Serine/threonine kinase 11', description: 'Peutz-Jeghers tumor suppressor' },
  { symbol: 'PRNP',  ensemblId: 'ENSG00000171867', strand: '+', chr: '20', start: 4666797,  end: 4682234,  category: 'Neuro',    fullName: 'Prion protein', description: 'Prion protein (Creutzfeldt-Jakob disease)' },
  { symbol: 'JAG1',  ensemblId: 'ENSG00000101384', strand: '-', chr: '20', start: 10618332, end: 10654694, category: 'Cardio',   fullName: 'Jagged canonical Notch ligand 1', description: 'Alagille syndrome Notch ligand' },
  { symbol: 'APP',   ensemblId: 'ENSG00000142192', strand: '-', chr: '21', start: 27252861, end: 27543446, category: 'Neuro',    fullName: 'Amyloid beta precursor protein', description: 'Early-onset Alzheimer precursor protein' },
  { symbol: 'SOD1',  ensemblId: 'ENSG00000142168', strand: '+', chr: '21', start: 33031935, end: 33041244, category: 'Neuro',    fullName: 'Superoxide dismutase 1', description: 'Familial ALS superoxide dismutase' },
  { symbol: 'CHEK2', ensemblId: 'ENSG00000183765', strand: '-', chr: '22', start: 29083731, end: 29137822, category: 'Oncology', fullName: 'Checkpoint kinase 2', description: 'DNA damage checkpoint kinase' },
  { symbol: 'COMT',  ensemblId: 'ENSG00000093010', strand: '+', chr: '22', start: 19929263, end: 19957498, category: 'Neuro',    fullName: 'Catechol-O-methyltransferase', description: 'Dopamine metabolism (Val158Met)' },
  { symbol: 'SHANK3',ensemblId: 'ENSG00000251322', strand: '+', chr: '22', start: 51113070, end: 51171640, category: 'Neuro',    fullName: 'SH3 and multiple ankyrin repeat domains 3', description: 'Synaptic scaffold (Phelan-McDermid / autism)' },
];

export const GENE_BY_SYMBOL = new Map(
  CLINICAL_GENES.map((g) => [g.symbol.toUpperCase(), g])
);

export const GENE_BY_ENSEMBL = new Map(
  CLINICAL_GENES.map((g) => [g.ensemblId.toUpperCase(), g])
);

export const CLINICAL_PANELS = [
  {
    id: 'full_5chr_panel',
    name: '5-Chromosome Clinical Panel (7 Genes)',
    description: 'Spans chr17, chr19, chr20, chr21, chr22 in one planned query',
    genes: ['BRCA1', 'TP53', 'APOE', 'LDLR', 'PRNP', 'APP', 'CHEK2'],
  },
  {
    id: 'hereditary_cancer',
    name: 'Hereditary Cancer Panel',
    description: 'BRCA1, TP53, ERBB2, STK11, CHEK2 across chr17, chr19, chr22',
    genes: ['BRCA1', 'TP53', 'ERBB2', 'STK11', 'CHEK2'],
  },
  {
    id: 'neuro_alzheimer',
    name: 'Neurodegeneration & Alzheimer Panel',
    description: 'APOE, APP, MAPT, PRNP, SOD1, COMT across 5 chromosomes',
    genes: ['APOE', 'APP', 'MAPT', 'PRNP', 'SOD1', 'COMT'],
  },
  {
    id: 'cardio_metabolic',
    name: 'Cardio-Metabolic Panel',
    description: 'LDLR, APOE, JAG1 across chr19 and chr20',
    genes: ['LDLR', 'APOE', 'JAG1'],
  },
];

export const ICONIC_RSIDS = [
  { rsid: 'rs1799950', variantId: '17-41246481-T-C', chr: '17', pos: 41246481, gene: 'BRCA1', label: 'BRCA1 Q356R' },
  { rsid: 'rs1042522', variantId: '17-7579472-G-C',  chr: '17', pos: 7579472,  gene: 'TP53',  label: 'TP53 P72R' },
  { rsid: 'rs429358',  variantId: '19-45411941-T-C', chr: '19', pos: 45411941, gene: 'APOE',  label: 'APOE ε4 (C112R)' },
  { rsid: 'rs7412',    variantId: '19-45412079-C-T', chr: '19', pos: 45412079, gene: 'APOE',  label: 'APOE ε2 (R158C)' },
  { rsid: 'rs1799990', variantId: '20-4680251-A-G',  chr: '20', pos: 4680251,  gene: 'PRNP',  label: 'PRNP M129V' },
  { rsid: 'rs4680',    variantId: '22-19951271-G-A', chr: '22', pos: 19951271, gene: 'COMT',  label: 'COMT Val158Met' },
  { rsid: 'rs17879961',variantId: '22-29121087-A-G', chr: '22', pos: 29121087, gene: 'CHEK2', label: 'CHEK2 I157T' },
];

export function findOverlappingGene(chr, pos) {
  const normChr = String(chr).replace(/^chr/i, '');
  for (const g of CLINICAL_GENES) {
    if (g.chr === normChr && pos >= g.start && pos <= g.end) {
      return g;
    }
  }
  return null;
}

function parseFirstNum(val, isFloat = false) {
  if (!val) return null;
  const comma = val.indexOf(',');
  const first = comma === -1 ? val : val.slice(0, comma);
  const n = isFloat ? parseFloat(first) : parseInt(first, 10);
  return Number.isFinite(n) ? n : null;
}

/**
 * Parses 1000 Genomes Phase 3 INFO string into structured gnomAD-grade annotations:
 *   ac, an, dp, vt, exonic (EX_TARGET), multiallelic, aa, pops {AFR,AMR,EAS,EUR,SAS}, popmax
 */
export function parseVcfInfo(infoStr, ref = '', alt = '') {
  let ac = null;
  let an = null;
  let dp = null;
  let vt = null;
  let exonic = false;
  let multiallelic = false;
  let aa = null;
  const pops = { AFR: null, AMR: null, EAS: null, EUR: null, SAS: null };

  if (infoStr && infoStr !== '.') {
    const parts = infoStr.split(';');
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      if (!part) continue;
      if (part === 'EX_TARGET') {
        exonic = true;
        continue;
      }
      if (part === 'MULTI_ALLELIC') {
        multiallelic = true;
        continue;
      }
      const eq = part.indexOf('=');
      if (eq === -1) continue;
      const k = part.slice(0, eq);
      const v = part.slice(eq + 1);
      switch (k) {
        case 'AC': ac = parseFirstNum(v, false); break;
        case 'AN': an = parseFirstNum(v, false); break;
        case 'DP': dp = parseFirstNum(v, false); break;
        case 'VT': vt = v.split(',')[0]; break;
        case 'AA': {
          const bar = v.indexOf('|');
          const base = (bar === -1 ? v : v.slice(0, bar)).trim();
          if (base && base !== '.' && base !== '-') aa = base.toUpperCase();
          break;
        }
        case 'AFR_AF': pops.AFR = parseFirstNum(v, true); break;
        case 'AMR_AF': pops.AMR = parseFirstNum(v, true); break;
        case 'EAS_AF': pops.EAS = parseFirstNum(v, true); break;
        case 'EUR_AF': pops.EUR = parseFirstNum(v, true); break;
        case 'SAS_AF': pops.SAS = parseFirstNum(v, true); break;
        default: break;
      }
    }
  }

  if (!vt) {
    const alt0 = (alt || '').split(',')[0];
    if (alt0.startsWith('<')) vt = 'SV';
    else if (ref.length === 1 && alt0.length === 1) vt = 'SNP';
    else vt = 'INDEL';
  }

  let popmax = null;
  for (const [pop, val] of Object.entries(pops)) {
    if (val !== null && (popmax === null || val > popmax.af)) {
      popmax = { pop, af: val };
    }
  }

  return { ac, an, dp, vt, exonic, multiallelic, aa, pops, popmax };
}
