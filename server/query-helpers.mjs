// Shared gnomAD-grade query helpers for both server/hybrid-service.mjs and cloudrun-deploy/server.mjs.
import { parseVcfInfo } from './genes.mjs';

export function buildDensityHistogram(positions, start, end, bins = 64) {
  const counts = new Array(bins).fill(0);
  const span = Math.max(1, end - start + 1);
  for (let i = 0; i < positions.length; i++) {
    const p = positions[i];
    if (p < start || p > end) continue;
    const b = Math.min(bins - 1, Math.floor(((p - start) / span) * bins));
    counts[b] += 1;
  }
  return counts;
}

export function extractRichVariants(
  batch,
  {
    start,
    end,
    rich = false,
    includeInfo = false,
    vtFilter = '',
    exonicOnly = false,
    passOnly = false,
    singletonOnly = false,
    afBelow,
    afAbove,
    q = '',
    sort = 'pos',
    limit = 200,
  }
) {
  const qLower = q ? q.trim().toLowerCase() : '';
  const vtUpper = vtFilter ? vtFilter.trim().toUpperCase() : '';
  const parseRich = rich || includeInfo || Boolean(vtUpper) || exonicOnly || singletonOnly || Boolean(qLower) || sort === 'ac_desc' || sort === 'dp_desc';

  const summary = {
    totalInRegion: 0,
    matchedCount: 0,
    snpCount: 0,
    indelCount: 0,
    svCount: 0,
    exonicCount: 0,
    rareCount: 0,
    singletonCount: 0,
  };

  const matchedPositions = [];
  const allMatched = [];

  for (let i = 0; i < batch.count; i++) {
    const pos = batch.pos[i];
    if (start !== undefined && pos < start) continue;
    if (end !== undefined && pos > end) continue;

    const af = batch.af ? batch.af[i] : NaN;
    const ref = batch.ref ? batch.ref[i] : '';
    const alt = batch.alt ? batch.alt[i] : '';
    const filter = batch.filter ? batch.filter[i] : batch.filterPass?.[i] === 1 ? 'PASS' : '.';
    const id = batch.id ? batch.id[i] : '';
    const rawInfo = batch.info ? batch.info[i] : '';

    summary.totalInRegion += 1;

    const parsed = parseRich ? parseVcfInfo(rawInfo, ref, alt) : null;
    const vt = parsed ? parsed.vt : (ref.length === 1 && alt.split(',')[0].length === 1 ? 'SNP' : 'INDEL');
    const exonic = parsed ? parsed.exonic : false;
    const ac = parsed ? parsed.ac : null;

    if (vt === 'SNP') summary.snpCount += 1;
    else if (vt === 'SV') summary.svCount += 1;
    else summary.indelCount += 1;
    if (exonic) summary.exonicCount += 1;
    if (Number.isFinite(af) && af < 0.01) summary.rareCount += 1;
    if (ac === 1) summary.singletonCount += 1;

    // Apply filters
    if (passOnly && filter !== 'PASS') continue;
    if (exonicOnly && !exonic) continue;
    if (vtUpper && vt !== vtUpper) continue;
    if (singletonOnly && ac !== 1) continue;
    if (afBelow !== undefined && !(af < afBelow)) continue;
    if (afAbove !== undefined && !(af >= afAbove)) continue;

    const variantId = `${batch.contig}-${pos}-${ref}-${alt}`;
    if (qLower) {
      const hay = `${variantId} ${id} ${pos}`.toLowerCase();
      if (!hay.includes(qLower)) continue;
    }

    summary.matchedCount += 1;
    matchedPositions.push(pos);

    const row = {
      variantId,
      contig: batch.contig,
      pos,
      id: id && id !== '.' ? id : '',
      ref,
      alt,
      qual: batch.qual && Number.isFinite(batch.qual[i]) ? batch.qual[i] : null,
      filter,
      af: Number.isFinite(af) ? Number(af.toFixed(6)) : null,
    };

    if (parsed) {
      row.ac = parsed.ac;
      row.an = parsed.an;
      row.dp = parsed.dp;
      row.vt = parsed.vt;
      row.exonic = parsed.exonic;
      row.multiallelic = parsed.multiallelic;
      row.aa = parsed.aa;
      row.pops = parsed.pops;
      row.popmax = parsed.popmax;
    }
    if (includeInfo && rawInfo) {
      row.info = rawInfo;
    }
    allMatched.push(row);
  }

  // Build up to 300 representative lollipops (prioritize exonic + highest AF, plus even spread)
  let lollipops = [];
  if (rich && allMatched.length > 0) {
    let picked = allMatched;
    if (allMatched.length > 300) {
      const priority = allMatched
        .filter((r) => r.exonic || (r.af !== null && r.af >= 0.01))
        .sort((a, b) => (b.af ?? 0) - (a.af ?? 0))
        .slice(0, 180);
      const seen = new Set(priority.map((r) => r.variantId));
      const step = Math.max(1, Math.floor(allMatched.length / 120));
      const sampled = [];
      for (let i = 0; i < allMatched.length && sampled.length < 120; i += step) {
        if (!seen.has(allMatched[i].variantId)) sampled.push(allMatched[i]);
      }
      picked = [...priority, ...sampled].sort((a, b) => a.pos - b.pos);
    }
    lollipops = picked.map((r) => ({
      pos: r.pos,
      af: r.af ?? 0.0002,
      vt: r.vt || 'SNP',
      exonic: Boolean(r.exonic),
      id: r.id,
      variantId: r.variantId,
      ref: r.ref,
      alt: r.alt,
      popmax: r.popmax || null,
    }));
  }

  // Sort before slicing to limit
  if (sort === 'af_desc') {
    allMatched.sort((a, b) => (b.af ?? -1) - (a.af ?? -1));
  } else if (sort === 'af_asc') {
    allMatched.sort((a, b) => (a.af ?? 2) - (b.af ?? 2));
  } else if (sort === 'ac_desc') {
    allMatched.sort((a, b) => (b.ac ?? -1) - (a.ac ?? -1));
  } else if (sort === 'dp_desc') {
    allMatched.sort((a, b) => (b.dp ?? -1) - (a.dp ?? -1));
  }

  return {
    rows: allMatched.slice(0, limit),
    allRowsForCsv: allMatched,
    summary,
    totalMatched: summary.matchedCount,
    totalScanned: batch.count,
    matchedPositions,
    lollipops,
  };
}

export function rowsToCsv(rows) {
  const header = 'Variant ID,rsID,Chrom,Pos,Ref,Alt,Type,Exonic,Filter,AC,AN,AF,AFR_AF,AMR_AF,EAS_AF,EUR_AF,SAS_AF,DP';
  const lines = [header];
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const p = r.pops || {};
    lines.push(
      [
        r.variantId,
        r.id || '.',
        r.contig,
        r.pos,
        r.ref,
        r.alt,
        r.vt || 'SNP',
        r.exonic ? 'true' : 'false',
        r.filter || 'PASS',
        r.ac ?? '',
        r.an ?? '',
        r.af ?? '',
        p.AFR ?? '',
        p.AMR ?? '',
        p.EAS ?? '',
        p.EUR ?? '',
        p.SAS ?? '',
        r.dp ?? '',
      ].join(',')
    );
  }
  return lines.join('\n') + '\n';
}

export function summarizeGenotypes(gtRes, numSamples, sampleNames, sampleLimit = 48) {
  const gtStrings = gtRes.gtStrings;
  let homRef = 0, het = 0, homAlt = 0, missing = 0, multiallelic = 0, unphased = 0, altAlleles = 0, calledAlleles = 0;
  const carriers = [];
  const samplePreview = [];

  for (let s = 0; s < numSamples; s++) {
    const gStr = gtStrings ? gtStrings[s] : ['0|0', '0|1', '1|0', '1|1'][gtRes.gt[s]] || '0|0';
    if (s < sampleLimit) samplePreview.push({ sample: sampleNames[s] || `S${s}`, gt: gStr });
    if (gStr.includes('/')) unphased += 1;
    if (gStr.includes('.')) {
      missing += 1;
      continue;
    }
    const parts = gStr.split(/[|/]/);
    let aCount = 0;
    let hasMulti = false;
    for (const p of parts) {
      const val = parseInt(p, 10);
      if (!Number.isNaN(val)) {
        calledAlleles += 1;
        if (val > 0) {
          altAlleles += 1;
          aCount += 1;
        }
        if (val > 1) hasMulti = true;
      }
    }
    if (hasMulti) multiallelic += 1;
    if (aCount === 0) homRef += 1;
    else if (aCount === parts.length) {
      homAlt += 1;
      if (carriers.length < 32) carriers.push({ sample: sampleNames[s], gt: gStr });
    } else {
      het += 1;
      if (carriers.length < 32) carriers.push({ sample: sampleNames[s], gt: gStr });
    }
  }

  return {
    summary: {
      homRef,
      het,
      homAlt,
      missing,
      multiallelic,
      unphased,
      gtAf: calledAlleles > 0 ? Number((altAlleles / calledAlleles).toFixed(6)) : 0,
    },
    carriers,
    samplePreview,
  };
}
