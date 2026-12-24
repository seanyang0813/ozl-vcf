#!/usr/bin/env bash
set -euo pipefail

# Turnkey Cloudflare R2 + Cloudflare Pages deployment script for VCF X-Ray
# Prerequisites:
#   npm i -g wrangler && wrangler login
# Usage:
#   R2_BUCKET=ozl-vcf-demo R2_PUBLIC_URL=https://pub-xxxx.r2.dev ./deploy/deploy-cloudflare.sh

R2_BUCKET="${R2_BUCKET:?Set R2_BUCKET (e.g. ozl-vcf-demo)}"
R2_PUBLIC_URL="${R2_PUBLIC_URL:?Set R2_PUBLIC_URL (e.g. https://pub-xxxx.r2.dev)}"
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

echo "1) Creating/configuring R2 bucket CORS..."
wrangler r2 bucket create "${R2_BUCKET}" || true
wrangler r2 bucket cors set "${R2_BUCKET}" --file "${ROOT_DIR}/deploy/r2-cors.json"

echo "2) Uploading chr17.vcf.ozl, chr17.vcf.gz, and chr17.vcf.gz.tbi to R2..."
wrangler r2 object put "${R2_BUCKET}/chr17.vcf.ozl" --file "${ROOT_DIR}/data/chr17.vcf.ozl" --content-type "application/octet-stream"
wrangler r2 object put "${R2_BUCKET}/chr17.vcf.gz" --file "${ROOT_DIR}/data/chr17.vcf.gz" --content-type "application/octet-stream"
wrangler r2 object put "${R2_BUCKET}/chr17.vcf.gz.tbi" --file "${ROOT_DIR}/data/chr17.vcf.gz.tbi" --content-type "application/octet-stream"

echo "3) Building VCF X-Ray static frontend pointing at ${R2_PUBLIC_URL}..."
cd "${ROOT_DIR}/web"
VITE_DATA_BASE_URL="${R2_PUBLIC_URL}" npm run build

echo "4) Deploying to Cloudflare Pages..."
wrangler pages deploy "${ROOT_DIR}/web/dist" --project-name vcf-xray
