#!/usr/bin/env node
/**
 * Exact VCF 4.3 Semantic Equivalence Verifier:
 * Compares @ozl/vcf v0.2 output against bgzip+tabix ground truth across:
 *   POS, ID, REF, ALT, QUAL (float/NaN), FILTER (exact vocab), INFO (verbatim),
 *   FORMAT (exact), and EVERY sample's exact GT string (including ./., .|., 0/., .,
 *   haploid, triploid, multiallelic 0|2..0/6, mixed phasing | and /, and extra FORMAT subfields).
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { OzlVcfReader } from '../packages/ozl-vcf/dist/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const BASE_URL = process.env.DEMO_BASE_URL || 'http://localhost:8787/data/corpus';

const webRequire = createRequire(path.join(ROOT, 'web', 'package.json'));
const { TabixIndexedFile } = webRequire('@gmod/tabix');

class SimpleRangeFh {
  constructor(url) {
    this.url = url;
  }
  async stat() {
    const res = await fetch(this.url, { method: 'HEAD' });
    return { size: parseInt(res.headers.get('content-length') || '0', 10) };
  }
  async read(length, position = 0) {
    const res = await fetch(this.url, {
      headers: { Range: `bytes=${position}-${position + length - 1}` },
    });
    return new Uint8Array(await res.arrayBuffer());
  }
  async readFile() {
    const res = await fetch(this.url);
    return new Uint8Array(await res.arrayBuffer());
  }
}

async function verifyDatasetSlice({ name, vcfFile, ozlFile, contig, start, end, checkExtraFormat = true }) {
  const reader = await OzlVcfReader.open(`${BASE_URL}/${ozlFile}`);
  const tabix = new TabixIndexedFile({
    filehandle: new SimpleRangeFh(`${BASE_URL}/${vcfFile}`),
    tbiFilehandle: new SimpleRangeFh(`${BASE_URL}/${vcfFile}.tbi`),
    chunkCacheSize: 0,
  });

  const expected = [];
  await tabix.getLines(contig, Math.max(0, start - 1), end, (line) => {
    if (!line || line.startsWith('#')) return;
    const cols = line.split('\t');
    const pos = parseInt(cols[1], 10);
    if (pos < start || pos > end) return;
    const qual = cols[5] === '.' ? NaN : parseFloat(cols[5]);
    const fmt = cols[8];
    const samples = cols.slice(9);
    const gts = new Array(samples.length);
    const extras = new Array(samples.length);
    for (let s = 0; s < samples.length; s++) {
      const c = samples[s];
      const colon = c.indexOf(':');
      if (colon === -1) {
        gts[s] = c;
        extras[s] = '';
      } else {
        gts[s] = c.slice(0, colon);
        extras[s] = c.slice(colon + 1);
      }
    }
    expected.push({
      pos,
      id: cols[2],
      ref: cols[3],
      alt: cols[4],
      qual,
      filter: cols[6],
      info: cols[7],
      format: fmt,
      gts,
      extraJoined: fmt === 'GT' ? '' : extras.join('\t'),
    });
  });

  const { variants, telemetry } = await reader.queryRegion(
    start,
    end,
    ['pos', 'alleles', 'qual', 'af', 'id', 'info', 'gt'],
    { bypassCache: true, exactGtStrings: true }
  );

  assert.equal(variants.count, expected.length, `[${name}] variant count mismatch`);
  let totalGtCells = 0;
  let nonBiallelicOrMissing = 0;
  let nonPassFilters = 0;
  let extraFmtVariants = 0;

  for (let i = 0; i < expected.length; i++) {
    const e = expected[i];
    assert.equal(variants.pos[i], e.pos, `[${name}] POS mismatch at idx ${i}`);
    assert.equal(variants.id[i], e.id, `[${name}] ID mismatch at pos ${e.pos}`);
    assert.equal(variants.ref[i], e.ref, `[${name}] REF mismatch at pos ${e.pos}`);
    assert.equal(variants.alt[i], e.alt, `[${name}] ALT mismatch at pos ${e.pos}`);
    if (Number.isNaN(e.qual)) {
      assert.ok(Number.isNaN(variants.qual[i]), `[${name}] QUAL should be NaN at pos ${e.pos}`);
    } else {
      assert.ok(Math.abs(variants.qual[i] - e.qual) < 1e-2, `[${name}] QUAL mismatch at pos ${e.pos}: ${variants.qual[i]} vs ${e.qual}`);
    }
    assert.equal(variants.filter[i], e.filter, `[${name}] FILTER mismatch at pos ${e.pos}`);
    if (e.filter !== 'PASS') nonPassFilters++;
    assert.equal(variants.info[i], e.info, `[${name}] INFO mismatch at pos ${e.pos}`);
    assert.equal(variants.format[i], e.format, `[${name}] FORMAT mismatch at pos ${e.pos}`);
    if (checkExtraFormat && e.format !== 'GT') {
      extraFmtVariants++;
      assert.equal(variants.extraFormat[i], e.extraJoined, `[${name}] extra FORMAT mismatch at pos ${e.pos}`);
    }

    const gotGts = variants.gtStrings[i];
    assert.equal(gotGts.length, e.gts.length, `[${name}] sample count mismatch at pos ${e.pos}`);
    for (let s = 0; s < e.gts.length; s++) {
      totalGtCells++;
      if (gotGts[s] !== e.gts[s]) {
        throw new Error(`[${name}] GT mismatch at pos=${e.pos} sample=${s}: got "${gotGts[s]}" expected "${e.gts[s]}"`);
      }
      if (e.gts[s] !== '0|0' && e.gts[s] !== '0|1' && e.gts[s] !== '1|0' && e.gts[s] !== '1|1') {
        nonBiallelicOrMissing++;
      }
    }
  }

  console.log(
    `PASS [${name}]: ${expected.length} variants × ${reader.header.num_samples} samples = ${totalGtCells.toLocaleString()} GT cells 100.00% exact ` +
      `(exceptions/missing/multiallelic/unphased=${nonBiallelicOrMissing.toLocaleString()}, non-PASS filters=${nonPassFilters}, extra-FORMAT rows=${extraFmtVariants}, reqs=${telemetry.httpRequests})`
  );
  return {
    name,
    variants: expected.length,
    samples: reader.header.num_samples,
    gtCellsVerified: totalGtCells,
    nonBiallelicOrMissing,
    nonPassFilters,
    extraFmtVariants,
    mismatches: 0,
  };
}

async function main() {
  const mode = process.argv[2] || 'torture';
  const results = [];
  results.push(
    await verifyDatasetSlice({
      name: 'semantic_torture (VCF 4.3 edge cases)',
      vcfFile: 'semantic_torture.vcf.gz',
      ozlFile: 'semantic_torture.vcf.ozl',
      contig: 'chr22',
      start: 16000000,
      end: 16100000,
    })
  );

  // Also test sharded Bloom lookup on torture fixture
  const tr = await OzlVcfReader.open(`${BASE_URL}/semantic_torture.vcf.ozl`);
  const hit = await tr.searchRsId('rs1799950');
  assert.ok(hit.variant && hit.variant.id === 'rs1799950', 'Torture Bloom lookup failed');
  console.log(`PASS [semantic_torture Bloom]: rs1799950 -> pos=${hit.variant.pos}, filter=${hit.variant.filter}, reqs=${hit.telemetry.httpRequests}`);

  if (mode === 'all') {
    results.push(
      await verifyDatasetSlice({
        name: '1kgp3_chr17 (2,504s, BRCA1 20kb)',
        vcfFile: '1kgp3_chr17.vcf.gz',
        ozlFile: '1kgp3_chr17.vcf.ozl',
        contig: '17',
        start: 41230000,
        end: 41250000,
      })
    );
    results.push(
      await verifyDatasetSlice({
        name: '1kgp3_chr22_100s (100s, 50kb)',
        vcfFile: '1kgp3_chr22_100s.vcf.gz',
        ozlFile: '1kgp3_chr22_100s.vcf.ozl',
        contig: '22',
        start: 20000000,
        end: 20050000,
      })
    );
    results.push(
      await verifyDatasetSlice({
        name: 'nygc30x_chr22_3202s (3,202s GRCh38, 25kb)',
        vcfFile: 'nygc30x_chr22_3202s.vcf.gz',
        ozlFile: 'nygc30x_chr22_3202s.vcf.ozl',
        contig: 'chr22',
        start: 20000000,
        end: 20025000,
      })
    );
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
