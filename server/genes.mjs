// Verified GRCh37 clinical genes, panels, and rsIDs across our 5 packed 1000G Phase 3 chromosomes
// (chr17, chr19, chr20, chr21, chr22 — 8,183,720 total variants, 2,504 samples).

export const MOUNTED_CHROMOSOMES = ['17', '19', '20', '21', '22'];

export const CLINICAL_GENES = [
  { symbol: 'BRCA1', chr: '17', start: 41196312, end: 41277500, category: 'Oncology', description: 'Hereditary breast & ovarian cancer tumor suppressor' },
  { symbol: 'TP53',  chr: '17', start: 7571720,  end: 7590868,  category: 'Oncology', description: 'Tumor suppressor p53 (Li-Fraumeni syndrome)' },
  { symbol: 'ERBB2', chr: '17', start: 37844167, end: 37886679, category: 'Oncology', description: 'HER2 receptor tyrosine kinase' },
  { symbol: 'NF1',   chr: '17', start: 29421945, end: 29704695, category: 'Neuro',    description: 'Neurofibromatosis type 1 (neurofibromin)' },
  { symbol: 'MAPT',  chr: '17', start: 43971748, end: 44105700, category: 'Neuro',    description: 'Microtubule-associated protein tau (FTD / Alzheimer)' },
  { symbol: 'APOE',  chr: '19', start: 45409011, end: 45412650, category: 'Neuro',    description: 'Apolipoprotein E (Alzheimer risk & lipid transport)' },
  { symbol: 'LDLR',  chr: '19', start: 11200038, end: 11244505, category: 'Cardio',   description: 'Low-density lipoprotein receptor (familial hypercholesterolemia)' },
  { symbol: 'STK11', chr: '19', start: 1205798,  end: 1228434,  category: 'Oncology', description: 'Serine/threonine kinase 11 (Peutz-Jeghers syndrome)' },
  { symbol: 'PRNP',  chr: '20', start: 4666797,  end: 4682234,  category: 'Neuro',    description: 'Prion protein (Creutzfeldt-Jakob disease)' },
  { symbol: 'JAG1',  chr: '20', start: 10618332, end: 10654694, category: 'Cardio',   description: 'Jagged-1 Notch ligand (Alagille syndrome)' },
  { symbol: 'APP',   chr: '21', start: 27252861, end: 27543446, category: 'Neuro',    description: 'Amyloid beta precursor protein (early-onset Alzheimer)' },
  { symbol: 'SOD1',  chr: '21', start: 33031935, end: 33041244, category: 'Neuro',    description: 'Superoxide dismutase 1 (familial ALS)' },
  { symbol: 'CHEK2', chr: '22', start: 29083731, end: 29137822, category: 'Oncology', description: 'Checkpoint kinase 2 (hereditary breast/colon cancer)' },
  { symbol: 'COMT',  chr: '22', start: 19929263, end: 19957498, category: 'Neuro',    description: 'Catechol-O-methyltransferase (dopamine metabolism, Val158Met)' },
  { symbol: 'SHANK3',chr: '22', start: 51113070, end: 51171640, category: 'Neuro',    description: 'Synaptic scaffold protein (Phelan-McDermid / autism spectrum)' },
];

export const GENE_BY_SYMBOL = new Map(
  CLINICAL_GENES.map((g) => [g.symbol.toUpperCase(), g])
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
  { rsid: 'rs1799950', chr: '17', pos: 41246481, gene: 'BRCA1', label: 'BRCA1 Q356R' },
  { rsid: 'rs1042522', chr: '17', pos: 7579472,  gene: 'TP53',  label: 'TP53 P72R' },
  { rsid: 'rs429358',  chr: '19', pos: 45411941, gene: 'APOE',  label: 'APOE ε4 (C112R)' },
  { rsid: 'rs7412',    chr: '19', pos: 45412079, gene: 'APOE',  label: 'APOE ε2 (R158C)' },
  { rsid: 'rs1799990', chr: '20', pos: 4680251,  gene: 'PRNP',  label: 'PRNP M129V' },
  { rsid: 'rs4680',    chr: '22', pos: 19951271, gene: 'COMT',  label: 'COMT Val158Met' },
  { rsid: 'rs17879961',chr: '22', pos: 29121087, gene: 'CHEK2', label: 'CHEK2 I157T' },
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
