---
title: Interactive Genomic Figure (vcfdrop)
emoji: 🧬
colorFrom: blue
colorTo: indigo
sdk: static
pinned: false
license: mit
---

# Interactive Supplementary Figure Viewer (`vcfdrop`)

This static Hugging Face Space archives a permanent, zero-backend interactive viewer right alongside your `.zvcf` (or `.vcf.ozl`) dataset—removing any external domain as a single point of failure for peer-reviewed manuscripts.

## How to Configure for Your Paper (2 Steps)
1. Upload your `.zvcf` file (and optional `ozl-views.json` + `.gff3` gene track) to your Hugging Face Dataset repo and **pin the exact 40-character commit SHA** (and mint a free **DataCite DOI** in your Dataset's *Settings → DOI*).
2. Edit `datasetUrl`, `viewsUrl`, and `gff3Url` at the top of `index.html` in this Space (or point it at `./ozl-views.json` if archived inside the Space).
