---
name: vcf-fig
description: Generate Illustrator/Inkscape-clean publication SVGs from local VCF/VCF.gz+TBI files using the shared headless vcf-fig CLI, with closed-loop visual PNG verification and RenderReport feedback.
---

# `vcf-fig` — Closed-Loop Publication Genomics Figure Skill

Use this skill whenever asked to plot a gene or genomic locus from a `.vcf`, `.vcf.gz` (+ `.tbi`), or `.zvcf` file into a journal-ready, editable vector SVG (89 mm / 136 mm / 180 mm).

## Closed-Loop Workflow (Always Follow)

1. **Render SVG + PNG preview + JSON report:**
   ```bash
   node packages/vcf-fig/bin/vcf-fig.mjs render <input.vcf.gz> \
     --gene <SYMBOL> --assembly <GRCh38|GRCh37|mm39|custom> \
     --pass-only --af-max 0.005 \
     --width 89mm --mode lollipop --intron-scale linear \
     --out fig.svg --preview fig.png --report json
   ```
   *(For non-human species, pass `--assembly custom --gff3 genes.gff3 --region <contig:start-end>`.)*

2. **Check `RenderReport` JSON on stdout:**
   - `variantsInWindow === 0` → check `--assembly` (`GRCh38` vs `GRCh37`) or contig naming.
   - `variantsPlotted > 500` in `lollipop` mode → tighten `--af-max` (e.g. `0.001`), filter `--consequences pathogenic,plof,missense`, or switch to `--mode density`.
   - `labelsDropped > 0` → curate `--highlight <rsID1,rsID2,...>`, lower `--max-labels`, or widen to `--width 136mm` / `180mm`.
   - Wide intronic gaps hiding coding exons → pass `--intron-scale compressed`.

3. **Visually inspect `fig.png`:**
   - Open `fig.png` to verify legible 6–8pt Arial labels, clean exon/UTR/NMD track alignment, zero overlapping text, and balanced whitespace.
   - Iterate step 1 if cluttered or unbalanced.

4. **Deliver the final editable `fig.svg`:**
   - Confirm `fig.svg` contains 5 flat semantic layers (`layer-axes`, `layer-exons`, `layer-variants`, `layer-labels`, `layer-legend`), zero `<clipPath>` elements, and editable `<text>` nodes in `Arial, Helvetica, sans-serif` (Okabe-Ito colorblind-safe palette).
   - Output is **byte-identical** to the `vcfdrop` browser app's *Download Publication SVG* export for the same `FigureSpec`.
