#!/usr/bin/env node
/**
 * ozl-vcf-publish — 1-Command Paper Publishing & Hugging Face Seeding CLI
 *
 * Packs a .vcf.gz into an OZLVCF03 .vcf.ozl container, computes SHA-256 provenance,
 * generates ozl-views.json + a Hugging Face Dataset Card README.md (with live "Explore
 * Interactive Figure" badge), optionally uploads to Hugging Face Datasets, pins the
 * exact 40-character commit SHA, and prints the ready-to-paste Data Availability
 * paragraph and <iframe> embed.
 *
 * Usage:
 *   node scripts/ozl-vcf-publish.mjs <input.vcf.gz> \
 *     --repo <hf-org/dataset-name> \
 *     --title "Fig. 2 — Rice Pan-Genome Locus" \
 *     [--out-dir ./publish-out] \
 *     [--hot-info "AF,AC,AN,CLNSIG,vep_summary"] \
 *     [--gff3 ./genes.gff3] \
 *     [--start 100000 --end 350000] \
 *     [--upload]
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const VIEWER_BASE = 'https://seanyang0813.github.io/ozl-vcf/';

function parseArgs(argv) {
  const args = { _: [], upload: false, chunkSize: 4096 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--upload') args.upload = true;
    else if (a === '--repo') args.repo = argv[++i];
    else if (a === '--title') args.title = argv[++i];
    else if (a === '--caption') args.caption = argv[++i];
    else if (a === '--out-dir') args.outDir = argv[++i];
    else if (a === '--hot-info') args.hotInfo = argv[++i];
    else if (a === '--gff3') args.gff3 = argv[++i];
    else if (a === '--start') args.start = parseInt(argv[++i], 10);
    else if (a === '--end') args.end = parseInt(argv[++i], 10);
    else if (a === '--assembly') args.assembly = argv[++i];
    else if (a === '--doi') args.doi = argv[++i];
    else if (a === '--chunk-size') args.chunkSize = parseInt(argv[++i], 10);
    else if (!a.startsWith('-')) args._.push(a);
  }
  return args;
}

function sha256File(filePath) {
  const h = crypto.createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  const buf = Buffer.allocUnsafe(1024 * 1024);
  try {
    let n;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      h.update(buf.subarray(0, n));
    }
  } finally {
    fs.closeSync(fd);
  }
  return h.digest('hex');
}

function findPackerBinary() {
  const localBuild = path.join(ROOT, 'packer', 'build', 'ozl-vcf');
  if (fs.existsSync(localBuild)) return localBuild;
  return 'ozl-vcf';
}

async function resolveHfSha(repo, token) {
  try {
    const headers = token ? { Authorization: `Bearer ${token}` } : {};
    const res = await fetch(`https://huggingface.co/api/datasets/${repo}/revision/main`, { headers });
    if (!res.ok) return null;
    const data = await res.json();
    return data.sha && /^[0-9a-f]{40}$/i.test(data.sha) ? data.sha : null;
  } catch {
    return null;
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const inputVcf = opts._[0];
  if (!inputVcf || !opts.repo) {
    console.error(
      'Usage: node scripts/ozl-vcf-publish.mjs <input.vcf.gz> --repo <org/dataset> [--title "..."] [--hot-info "..."] [--gff3 genes.gff3] [--start N --end M] [--upload]'
    );
    process.exit(1);
  }

  const outDir = path.resolve(opts.outDir || path.join(process.cwd(), 'ozl-publish-out'));
  fs.mkdirSync(outDir, { recursive: true });

  const baseName = path.basename(inputVcf).replace(/\.vcf\.gz$/i, '').replace(/\.vcf$/i, '');
  const ozlName = `${baseName}.vcf.ozl`;
  const ozlPath = path.join(outDir, ozlName);
  const benchPath = path.join(outDir, `${baseName}.bench.json`);

  console.log(`1. Packing ${inputVcf} -> ${ozlPath}...`);
  const packerBin = findPackerBinary();
  const packArgs = [
    'pack',
    inputVcf,
    '-o',
    ozlPath,
    '--chunk-size',
    String(opts.chunkSize),
    '--bloom-shards',
    '16',
    '--threads',
    '4',
    '--benchmark-json',
    benchPath,
  ];
  if (opts.hotInfo) {
    packArgs.push('--hot-info', opts.hotInfo);
  }
  execFileSync(packerBin, packArgs, { stdio: 'inherit' });

  const sourceSha256 = sha256File(inputVcf);
  const ozlSha256 = sha256File(ozlPath);
  const ozlBytes = fs.statSync(ozlPath).size;

  let gff3Name = null;
  if (opts.gff3) {
    gff3Name = path.basename(opts.gff3);
    fs.copyFileSync(opts.gff3, path.join(outDir, gff3Name));
  }

  const start = opts.start || 1;
  const end = opts.end || 250000;
  const title = opts.title || `Interactive Genomic Figure — ${baseName}`;
  const caption = opts.caption || `Zero-backend interactive variant explorer for ${baseName} (${(ozlBytes / (1024 * 1024)).toFixed(2)} MB .vcf.ozl).`;

  // Generate ozl-views.json
  const viewsObj = {
    schema: 'ozl-views-v1',
    title,
    assembly: opts.assembly || undefined,
    doi: opts.doi || undefined,
    sourceVcfSha256: sourceSha256,
    ozlSha256,
    views: [
      {
        id: 'fig-1a',
        label: 'Fig. 1A — Primary Locus (PASS)',
        caption,
        start,
        end,
        passOnly: true,
        palette: 'okabe-ito',
      },
      {
        id: 'fig-1b',
        label: 'Fig. 1B — All Calls (Unfiltered)',
        caption: 'All variant calls including non-PASS QC flags.',
        start,
        end,
        passOnly: false,
        palette: 'okabe-ito',
      },
    ],
  };
  fs.writeFileSync(path.join(outDir, 'ozl-views.json'), JSON.stringify(viewsObj, null, 2) + '\n');

  let commitSha = '<40-char-commit-sha>';
  if (opts.upload) {
    console.log(`2. Uploading ${outDir} to Hugging Face Dataset ${opts.repo}...`);
    const hfCmd = process.env.HF_CLI || 'hf';
    execFileSync(hfCmd, ['upload', opts.repo, outDir, '.', '--repo-type', 'dataset'], { stdio: 'inherit' });
    const resolved = await resolveHfSha(opts.repo, process.env.HF_TOKEN);
    if (resolved) commitSha = resolved;
  }

  const pinnedOzlUrl = `https://huggingface.co/datasets/${opts.repo}/resolve/${commitSha}/${ozlName}`;
  const pinnedViewsUrl = `https://huggingface.co/datasets/${opts.repo}/resolve/${commitSha}/ozl-views.json`;
  const pinnedGff3Url = gff3Name ? `https://huggingface.co/datasets/${opts.repo}/resolve/${commitSha}/${gff3Name}` : '';

  const sp = new URLSearchParams();
  sp.set('url', pinnedOzlUrl);
  sp.set('views', pinnedViewsUrl);
  if (pinnedGff3Url) sp.set('gff3', pinnedGff3Url);
  sp.set('start', String(start));
  sp.set('end', String(end));
  sp.set('palette', 'okabe-ito');
  sp.set('title', title);

  const interactiveUrl = `${VIEWER_BASE}#/open?${sp.toString()}`;

  // Generate HF Dataset Card README.md with live "Explore in Browser" badge
  const readme = `---
license: mit
tags:
  - genomics
  - bioinformatics
  - vcf
  - ozl-vcf
---

# ${title}

[![Explore Interactive Figure](https://img.shields.io/badge/Explore-Interactive%20Figure%20(ozl--vcf)-2563eb?style=for-the-badge)](${interactiveUrl})

${caption}

## Provenance
- **Container:** \`${ozlName}\` (\`${(ozlBytes / (1024 * 1024)).toFixed(2)} MB\`, SHA-256: \`${ozlSha256}\`)
- **Source VCF SHA-256:** \`${sourceSha256}\`
- **Pinned Commit SHA:** \`${commitSha}\`
- **DataCite DOI:** ${opts.doi || '_Mint a permanent DataCite DOI in Hugging Face Dataset Settings → DOI_'}

## Zero-Backend Browser Streaming
Explore directly in any browser without downloading the full dataset or running a server:
- **Interactive Figure URL:** ${interactiveUrl}
- **Direct \`.vcf.ozl\` URL:** ${pinnedOzlUrl}
`;
  fs.writeFileSync(path.join(outDir, 'README.md'), readme);

  if (opts.upload) {
    const hfCmd = process.env.HF_CLI || 'hf';
    execFileSync(hfCmd, ['upload', opts.repo, path.join(outDir, 'README.md'), 'README.md', '--repo-type', 'dataset'], {
      stdio: 'inherit',
    });
  }

  console.log('\n=== Ready-to-Paste Manuscript Data Availability Sentence ===');
  console.log(
    `Interactive variant data for ${title} are archived in the open seekable .vcf.ozl format on Hugging Face Datasets ` +
      `(commit ${commitSha}${opts.doi ? `, DataCite DOI: ${opts.doi}` : '; mint a DataCite DOI in Dataset Settings -> DOI'}) ` +
      `and can be explored directly in a browser without bulk download at: ${interactiveUrl}`
  );
  console.log('\n=== <iframe> Embed Snippet ===');
  console.log(
    `<iframe src="${interactiveUrl}" title="${title}" width="100%" height="760" style="border:1px solid #e2e8f0;border-radius:8px;" loading="lazy"></iframe>`
  );
  console.log(`\nArtifacts written to: ${outDir}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
