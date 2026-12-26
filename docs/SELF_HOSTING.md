# Publishing Interactive Paper Figures & Self-Hosting `vcfdrop` (`.zvcf` / `.vcf.ozl`)

A `.zvcf` (or backward-compatible `.vcf.ozl`) file is a **single static asset** (like a `.pmtiles` map). Publish non-human pan-genomes (plants, crops, pathogens, model organisms, ancient DNA) or human summary/method callsets directly from **Hugging Face Datasets (with a free DataCite DOI)** or **Cloudflare R2** — zero backend servers, zero database bills, zero vendor lock-in.

---

## 1-Command Paper Publish (Pack → Hugging Face → Pinned SHA + DataCite DOI)

```bash
# 1. Install prebuilt vcfdrop CLI (Linux x86_64 or macOS arm64; also installs ozl-vcf alias)
curl -fsSL https://raw.githubusercontent.com/seanyang0813/vcfdrop/main/scripts/install.sh | sh

# 2. Pack, compute SHA-256 provenance, generate ozl-views.json + HF Dataset Card, upload & pin commit SHA:
node scripts/vcfdrop-publish.mjs my_cohort.vcf.gz \
  --repo <your-org>/<your-dataset> \
  --title "Fig. 2 — Locus Variant Explorer" \
  --sites-only \
  --gff3 ./genes.gff3 \
  --start 100000 --end 350000 \
  --upload
```

### Important Manuscript Best Practices
1. **Always pin the exact 40-character Hugging Face commit SHA** (`/resolve/<commit_sha>/cohort.zvcf`, never `/resolve/main/`), so future repo edits can never silently mutate a published figure. Both `vcfdrop-publish.mjs` and the UI's **Share for Paper** button resolve `main` → `<commit_sha>` automatically.
2. **Mint a permanent DataCite DOI for free on Hugging Face:** In your Hugging Face Dataset repo, open **Settings → DOI** to mint a citable DataCite DOI per revision directly for your manuscript's *Data Availability* section.
3. **Archive a Transferable Static Viewer Right Next to Your Data:** Copy [`templates/hf-static-space/`](../templates/hf-static-space/) into a free **Hugging Face Static Space** inside your own lab's HF org so your paper has zero dependency on any external domain.
4. **Private Pre-Publication Peer Review:** Keep your HF Dataset private before acceptance and share a scoped read-only HF token in the URL hash fragment (`#...&hfToken=hf_...`) — hash fragments never hit server logs and let reviewers interact with embargoed figures safely.

> **Why we do NOT recommend Zenodo for direct browser streaming (yet):** As of 2026, Zenodo's `/records/.../files/...` endpoint supports `Range` without CORS headers, while `/api/records/.../files/.../content` sends CORS without `Range` (`zenodo/zenodo#2593`), blocking zero-backend browser streaming. Use **Hugging Face Datasets** (which supports single-range GET + CORS + free DataCite DOIs) or **Cloudflare R2** instead.

---

## Alternative Static Hosts

### Option A — Cloudflare R2 (`$0` Egress, ~`$0.015/GB/mo`, Best for High-Traffic Portals & Commercial Sites)
Cloudflare R2 includes 10 GB storage + 10M Class B Range reads/month free and `$0` egress.

1. Apply [deploy/r2-cors.json](../deploy/r2-cors.json) (`GET`/`HEAD`, `AllowedHeaders: ["Range"]`, `ExposeHeaders: ["Content-Range", "Content-Length", "Accept-Ranges"]`).
2. Upload:
   ```bash
   wrangler r2 object put my-genomics-bucket/cohort.zvcf --file cohort.zvcf --content-type application/octet-stream
   ```
3. Point the permanent GitHub Pages viewer (`https://seanyang0813.github.io/vcfdrop/#/open?url=...`) or `@ozl/vcf-widgets` directly at your R2 URL.

### Option B — Zero-Upload Local / Air-Gapped Clinical Inspection (`$0`, Zero PHI Leaves Laptop)
Individual-level human clinical VCFs under IRB/HIPAA/dbGaP controls must **never** go on public Hugging Face repos. Instead, open [Visual Studio](https://seanyang0813.github.io/vcfdrop/#/studio) (or host `web/dist/` offline on your hospital intranet) and drag-and-drop your local `.vcf.gz` (+ `.tbi` for 50 GB+ gene seeking) or `.zvcf` + `.gff3` — reads byte slices locally via `Blob.slice()` with zero upload.

---

## Automated Weekly Public Reference Builds ("Genomic Basemaps")
See [`.github/workflows/build-clinvar-basemap.yml`](../.github/workflows/build-clinvar-basemap.yml) for a turnkey GitHub Actions pipeline that automatically downloads NCBI's weekly ClinVar GRCh38 VCF and packs an `OZLVCF04` RFC 8878 Zstd reference file.
