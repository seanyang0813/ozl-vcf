#!/usr/bin/env node
/**
 * Computes static hosting cost per 1,000 queries and monthly storage cost
 * for Cloudflare R2 and AWS S3 Standard + CloudFront using measured wire bytes & GET counts.
 */

// Published 2025/2026 list pricing (USD)
export const PRICING = {
  cloudflare_r2: {
    name: 'Cloudflare R2',
    storagePerGbMonth: 0.015,
    getPerMillion: 0.36, // Class B operations
    egressPerGb: 0.0,    // Zero egress
  },
  aws_s3_cloudfront: {
    name: 'AWS S3 + CloudFront',
    storagePerGbMonth: 0.023,
    getPerMillion: 0.40, // S3 Standard GET
    egressPerGb: 0.085,  // CloudFront US/EU first 10 TB
  },
};

export function costPer1kQueries(bytesPerQuery, reqsPerQuery, provider) {
  const gbPer1k = (bytesPerQuery * 1000) / (1024 * 1024 * 1024);
  const reqCost = ((reqsPerQuery * 1000) / 1_000_000) * provider.getPerMillion;
  const egressCost = gbPer1k * provider.egressPerGb;
  return {
    totalUsd: reqCost + egressCost,
    reqCostUsd: reqCost,
    egressCostUsd: egressCost,
    gbPer1k,
  };
}

export function monthlyStorageCost(bytes, provider) {
  return (bytes / (1024 * 1024 * 1024)) * provider.storagePerGbMonth;
}
