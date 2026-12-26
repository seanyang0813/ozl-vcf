# Self-Hosting `.vcf.ozl` & Public Genomic "Basemaps"

A `.vcf.ozl` file is a **single static asset** (just like a `.pmtiles` map or `.mp4` video). You never need Postgres, Elasticsearch, Hail, or a custom backend server to publish an interactive genome browser.

---

## Step 1: Install `ozl-vcf` & Pack Your VCF

```bash
# 1-command install (Linux x86_64 or macOS arm64 prebuilt binary)
curl -fsSL https://raw.githubusercontent.com/seanyang0813/ozl-vcf/main/scripts/install.sh | sh

# Pack a multi-sample cohort (skips 99% FORMAT/GT on pan)
ozl-vcf pack cohort_chr17.vcf.gz -o cohort_chr17.vcf.ozl --chunk-size 3072 --bloom-shards 16 --threads 4

# OR pack a sites-only reference VCF like ClinVar or gnomAD (skips 97% cold INFO QC histograms)
ozl-vcf pack clinvar_chr17.vcf.gz -o clinvar_chr17.vcf.ozl \
  --chunk-size 4096 --bloom-shards 16 --threads 4 \
  --hot-info "CLNSIG,CLNREVSTAT,CLNDN,GENEINFO,MC,CLNVC,RS"
```

---

## Step 2: Choose Your \$0–\$2/mo Static Host

### Option A — Hugging Face Datasets (`$0/mo`, Best for Public Academic Papers & Open Cohorts)
Hugging Face Datasets natively serves `206 Partial Content` HTTP Range reads with `Access-Control-Allow-Origin: *` out of the box—zero CORS setup required.

```bash
# Upload your public .vcf.ozl to a Hugging Face Dataset repo
pip install -U huggingface_hub
hf upload <your-org>/<your-dataset> cohort_chr17.vcf.ozl cohort_chr17.vcf.ozl --repo-type dataset
```

Then share a direct zero-backend browser link:
```text
https://ozl-vcf-demo-1062625120557.us-west1.run.app/#/open?url=https://huggingface.co/datasets/<your-org>/<your-dataset>/resolve/main/cohort_chr17.vcf.ozl&start=41196312&end=41277500
```

> **Note:** Only upload **public, de-identified / summary** research datasets to Hugging Face. Never upload private patient/HIPAA data to public repos, and use Cloudflare R2 / S3 for commercial high-QPS apps.

---

### Option B — Cloudflare R2 (`$0` Egress, ~`$0.015/GB/mo`, Best for High-Traffic Portals & Commercial Sites)
Cloudflare R2 has **zero bandwidth egress fees** plus a generous free tier (10 GB storage + 10M Class B Range reads/month free).

1. Create a public R2 bucket (or custom domain) and apply [deploy/r2-cors.json](../deploy/r2-cors.json):
   ```json
   [
     {
       "AllowedOrigins": ["*"],
       "AllowedMethods": ["GET", "HEAD"],
       "AllowedHeaders": ["Range"],
       "ExposeHeaders": ["Content-Range", "Content-Length", "Accept-Ranges"],
       "MaxAgeSeconds": 86400
     }
   ]
   ```
2. Upload via `wrangler` or `rclone`:
   ```bash
   wrangler r2 object put my-genomics-bucket/cohort_chr17.vcf.ozl --file cohort_chr17.vcf.ozl --content-type application/octet-stream
   ```
3. Point `@ozl/vcf`, `@ozl/vcf-widgets`, or `#/open?url=https://<your-r2-domain>/cohort_chr17.vcf.ozl` directly at the file.

---

### Option C — AWS S3 + CloudFront or Google Cloud Storage
Any S3/GCS bucket works identically as long as CORS allows `GET`/`HEAD`, permits the `Range` request header, and exposes `Content-Range` and `Content-Length`. Because `.vcf.ozl` cuts wire bytes by **6×–94×** vs `bgzip+tabix`, even billed CloudFront egress drops from ~\$0.42–\$3.30 per 1,000 queries to **\$0.007–\$0.036 per 1,000 queries**.

---

### Option D — Zero-Upload Local / Air-Gapped Clinical Inspection (`$0`, Zero PHI Leaves Laptop)
For private hospital/clinical cohorts that cannot touch any cloud bucket:
1. Open [Visual Studio](https://ozl-vcf-demo-1062625120557.us-west1.run.app/#/studio) or [Open .vcf.ozl](https://ozl-vcf-demo-1062625120557.us-west1.run.app/#/open) (or run the static `web/dist/` bundle completely offline).
2. Drag and drop your local `.vcf.ozl` file — `OzlVcfReader.openFile(file)` reads byte ranges directly from local disk via `Blob.slice()`. **Zero bytes are uploaded.**

---

## Automated Public "Genomic Basemaps"
Like Protomaps' daily OpenStreetMap `.pmtiles` builds, [`.github/workflows/build-clinvar-basemap.yml`](../.github/workflows/build-clinvar-basemap.yml) demonstrates how to automatically pull NCBI's weekly ClinVar GRCh38 VCF, pack it into `OZLVCF03` with clinical Hot `INFO` sub-streams, and publish a ready-to-stream `.vcf.ozl` artifact with zero manual work.
