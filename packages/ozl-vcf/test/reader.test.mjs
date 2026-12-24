import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { OzlVcfReader, createOzlVcfTrackAdapter } from '../dist/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..', '..');
const BASE_URL = process.env.DEMO_BASE_URL || 'http://localhost:8787/data';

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

async function run() {
  const reader = await OzlVcfReader.open(`${BASE_URL}/chr17.vcf.ozl`);
  assert.equal(reader.header.contig, '17');
  assert.equal(reader.header.num_samples, 2504);

  // 1. Compare 50 kb BRCA1 slice bit-for-bit against real chr17.vcf.gz via @gmod/tabix
  const tabix = new TabixIndexedFile({
    filehandle: new SimpleRangeFh(`${BASE_URL}/chr17.vcf.gz`),
    tbiFilehandle: new SimpleRangeFh(`${BASE_URL}/chr17.vcf.gz.tbi`),
    chunkCacheSize: 0,
  });

  const expected = [];
  await tabix.getLines('17', 41240000 - 1, 41250000, (line) => {
    if (!line || line.startsWith('#')) return;
    const cols = line.split('\t', 9);
    const pos = parseInt(cols[1], 10);
    if (pos < 41240000 || pos > 41250000) return;
    expected.push({ pos, id: cols[2], ref: cols[3], alt: cols[4], filterPass: cols[6] === 'PASS' });
  });

  const { variants, telemetry } = await reader.queryRegion(41240000, 41250000, [
    'pos',
    'alleles',
    'qual',
    'af',
    'id',
  ]);
  assert.equal(variants.count, expected.length, 'Variant count must match bgzip+tabix exactly');
  for (let i = 0; i < expected.length; i++) {
    assert.equal(variants.pos[i], expected[i].pos, `POS mismatch at index ${i}`);
    assert.equal(variants.ref[i], expected[i].ref, `REF mismatch at index ${i}`);
    assert.equal(variants.alt[i], expected[i].alt, `ALT mismatch at index ${i}`);
    assert.equal(variants.id[i], expected[i].id, `ID mismatch at index ${i}`);
    assert.equal(variants.filterPass[i] === 1, expected[i].filterPass, `FILTER mismatch at index ${i}`);
  }
  console.log(`PASS: ${expected.length} variants matched chr17.vcf.gz bit-for-bit (${telemetry.httpRequests} reqs, ${telemetry.bytesTransferred} B)`);

  // 2. Test Bloom rsID search for rs1799950 and miss
  const hit = await reader.searchRsId('rs1799950');
  assert.ok(hit.variant, 'rs1799950 must be found');
  assert.equal(hit.variant.pos, 41246481);
  assert.equal(hit.variant.ref, 'T');
  assert.equal(hit.variant.alt, 'C');
  console.log(`PASS: searchRsId('rs1799950') -> chr17:${hit.variant.pos} ${hit.variant.ref}>${hit.variant.alt} AF=${hit.variant.af.toFixed(5)}`);

  const miss = await reader.searchRsId('rs999999999999');
  assert.equal(miss.variant, null, 'Non-existent rsID must return null');
  console.log('PASS: searchRsId miss returns null');

  // 3. Test lazy genotype inspection & AF consistency
  const { gt } = await reader.getGenotypes(41246481);
  assert.equal(gt.length, 2504);
  let altAlleles = 0;
  for (let i = 0; i < gt.length; i++) {
    const code = gt[i];
    if (code === 1 || code === 2) altAlleles += 1;
    else if (code === 3) altAlleles += 2;
  }
  const gtAf = altAlleles / (2504 * 2);
  assert.ok(Math.abs(gtAf - hit.variant.af) < 0.001, `GT AF ${gtAf} should match INFO/AF ${hit.variant.af}`);
  console.log(`PASS: getGenotypes(41246481) -> 2,504 samples, AC=${altAlleles}, GT_AF=${gtAf.toFixed(5)} ≈ INFO/AF=${hit.variant.af.toFixed(5)}`);

  // 4. Test 36-line IGV.js / JBrowse 2 track adapter
  const adapter = createOzlVcfTrackAdapter(`${BASE_URL}/chr17.vcf.ozl`);
  const igvFeatures = await adapter.getFeatures({ chr: '17', start: 41246000, end: 41247000 });
  assert.ok(igvFeatures.length > 0, 'IGV adapter must return features');
  const jbFeatures = await adapter.getFeaturesAsArray({ refName: '17', start: 41245999, end: 41247000 });
  assert.equal(jbFeatures.length, igvFeatures.length);
  console.log(`PASS: IGV.js / JBrowse 2 adapter returned ${igvFeatures.length} features`);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
