import { useMemo, useState } from 'react';

interface CostProfile {
  id: string;
  label: string;
  subtitle: string;
  ozlKbPerQuery: number;
  ozlReqsPerQuery: number;
  bgzipKbPerQuery: number;
  bgzipReqsPerQuery: number;
  sizeRatioVsBgzip: number;
  defaultOzlGb: number;
}

const PROFILES: CostProfile[] = [
  {
    id: 'gnomad_v41',
    label: 'gnomAD v4.1 Sites-Only (1 Mb APP + VEP/Ancestry)',
    subtitle: 'Measured on full 2.1 GB chr21: 422.7 KB (2 reqs) vs 39.0 MB bgzip',
    ozlKbPerQuery: 422.7,
    ozlReqsPerQuery: 2,
    bgzipKbPerQuery: 39902.2,
    bgzipReqsPerQuery: 12,
    sizeRatioVsBgzip: 2.53,
    defaultOzlGb: 20,
  },
  {
    id: '1kgp3_2504',
    label: '1000 Genomes 2,504s Cohort (1 Mb BRCA1 Pan)',
    subtitle: 'Measured on chr17: 81.2 KB (1 req) vs 4.89 MB bgzip',
    ozlKbPerQuery: 81.2,
    ozlReqsPerQuery: 1,
    bgzipKbPerQuery: 5002.7,
    bgzipReqsPerQuery: 4,
    sizeRatioVsBgzip: 4.04,
    defaultOzlGb: 5,
  },
  {
    id: 'nygc_3202',
    label: 'NYGC 30× GRCh38 3,202s Cohort (1 Mb Pan)',
    subtitle: 'Measured on chr22: 122.9 KB (1 req) vs 16.16 MB bgzip',
    ozlKbPerQuery: 122.9,
    ozlReqsPerQuery: 1,
    bgzipKbPerQuery: 16547.8,
    bgzipReqsPerQuery: 5,
    sizeRatioVsBgzip: 4.51,
    defaultOzlGb: 15,
  },
  {
    id: 'clinvar',
    label: 'ClinVar Clinical Sites (1 Mb BRCA1 + 8 Hot INFO)',
    subtitle: 'Measured on chr17: 171.1 KB (2 reqs) vs 985.3 KB bgzip',
    ozlKbPerQuery: 171.1,
    ozlReqsPerQuery: 2,
    bgzipKbPerQuery: 985.3,
    bgzipReqsPerQuery: 3,
    sizeRatioVsBgzip: 1.28,
    defaultOzlGb: 1,
  },
];

function fmtUsd(v: number): string {
  if (v <= 0.005) return '$0.00';
  if (v < 1) return `$${v.toFixed(2)}`;
  if (v < 100) return `$${v.toFixed(2)}`;
  return `$${Math.round(v).toLocaleString()}`;
}

function fmtGb(gb: number): string {
  if (gb < 1) return `${(gb * 1024).toFixed(0)} MB`;
  if (gb >= 1000) return `${(gb / 1024).toFixed(2)} TB`;
  return `${gb.toFixed(1)} GB`;
}

export function CostCalculator() {
  const [profileId, setProfileId] = useState<string>(PROFILES[0].id);
  const [ozlStorageGb, setOzlStorageGb] = useState<number>(PROFILES[0].defaultOzlGb);
  // Log10 slider: 4 = 10,000 queries/mo, 6.7 = 5,000,000 queries/mo
  const [logQueries, setLogQueries] = useState<number>(5.0); // 100,000 queries/mo default

  const profile = useMemo(
    () => PROFILES.find((p) => p.id === profileId) ?? PROFILES[0],
    [profileId]
  );

  const monthlyQueries = Math.round(Math.pow(10, logQueries));

  const calc = useMemo(() => {
    const bgzipStorageGb = ozlStorageGb * profile.sizeRatioVsBgzip;
    const ozlEgressGb = (monthlyQueries * profile.ozlKbPerQuery) / (1024 * 1024);
    const bgzipEgressGb = (monthlyQueries * profile.bgzipKbPerQuery) / (1024 * 1024);

    // Cloudflare R2: $0.015/GB-mo (10 GB free), $0.36/M Class B reads (10M free), $0 egress
    const r2StorageCost = Math.max(0, ozlStorageGb - 10) * 0.015;
    const r2Ops = monthlyQueries * profile.ozlReqsPerQuery;
    const r2OpsCost = (Math.max(0, r2Ops - 10_000_000) / 1_000_000) * 0.36;
    const r2Total = r2StorageCost + r2OpsCost;

    // AWS S3 + CloudFront (ozl-vcf): $0.023/GB storage, $0.085/GB CF egress, $0.0004/1k S3 GETs
    const awsOzlStorage = ozlStorageGb * 0.023;
    const awsOzlEgress = ozlEgressGb * 0.085;
    const awsOzlReqs = (r2Ops / 1000) * 0.0004;
    const awsOzlTotal = awsOzlStorage + awsOzlEgress + awsOzlReqs;

    // AWS S3 + CloudFront (bgzip+tabix): same unit prices on measured bgzip transfer
    const awsBgzipStorage = bgzipStorageGb * 0.023;
    const awsBgzipEgress = bgzipEgressGb * 0.085;
    const awsBgzipReqs = ((monthlyQueries * profile.bgzipReqsPerQuery) / 1000) * 0.0004;
    const awsBgzipTotal = awsBgzipStorage + awsBgzipEgress + awsBgzipReqs;

    const savingsRatio = awsOzlTotal > 0 ? awsBgzipTotal / awsOzlTotal : 1;

    return {
      bgzipStorageGb,
      ozlEgressGb,
      bgzipEgressGb,
      r2Total,
      r2StorageCost,
      r2OpsCost,
      awsOzlTotal,
      awsBgzipTotal,
      savingsRatio,
    };
  }, [ozlStorageGb, monthlyQueries, profile]);

  return (
    <section
      style={{
        background: '#0f172a',
        border: '1px solid #1e293b',
        borderRadius: 12,
        padding: 20,
        marginTop: 20,
        marginBottom: 20,
        color: '#f8fafc',
      }}
    >
      <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'baseline', gap: 10, marginBottom: 14 }}>
        <div>
          <div style={{ fontSize: 11, fontWeight: 700, letterSpacing: '0.06em', color: '#38bdf8', textTransform: 'uppercase' }}>
            Self-Hosting Cost Calculator (Measured Wire Bytes)
          </div>
          <h3 style={{ margin: '4px 0 0', fontSize: 18, fontWeight: 700 }}>
            Estimate Monthly Static Hosting Cost vs bgzip+tabix &amp; Traditional Genomics DBs
          </h3>
        </div>
        <span style={{ fontSize: 12, color: '#94a3b8' }}>
          Zero lock-in · works on Cloudflare R2, S3, GCS, or Hugging Face Datasets (with DataCite DOI)
        </span>
      </div>

      {/* Dataset Profile Selector */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 8, marginBottom: 16 }}>
        {PROFILES.map((p) => {
          const active = p.id === profile.id;
          return (
            <button
              key={p.id}
              onClick={() => {
                setProfileId(p.id);
                setOzlStorageGb(p.defaultOzlGb);
              }}
              style={{
                textAlign: 'left',
                padding: '9px 11px',
                borderRadius: 8,
                border: active ? '1.5px solid #38bdf8' : '1px solid #334155',
                background: active ? '#1e293b' : '#0b1220',
                color: '#f8fafc',
                cursor: 'pointer',
              }}
            >
              <div style={{ fontSize: 12.5, fontWeight: 700, marginBottom: 2 }}>{p.label}</div>
              <div style={{ fontSize: 11, color: '#94a3b8' }}>{p.subtitle}</div>
            </button>
          );
        })}
      </div>

      {/* Sliders */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: 18, marginBottom: 18 }}>
        <label style={{ display: 'block' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12.5, marginBottom: 6 }}>
            <span style={{ color: '#cbd5e1' }}>Monthly Regional Queries</span>
            <strong style={{ color: '#38bdf8', fontFamily: 'monospace' }}>
              {monthlyQueries.toLocaleString()} / mo
            </strong>
          </div>
          <input
            type="range"
            min={4}
            max={6.7}
            step={0.05}
            value={logQueries}
            onChange={(e) => setLogQueries(parseFloat(e.target.value))}
            aria-label="Monthly Regional Queries"
            style={{ width: '100%' }}
          />
          <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11, color: '#64748b' }}>
            <span>10k</span>
            <span>100k</span>
            <span>1M</span>
            <span>5M</span>
          </div>
        </label>

        <label style={{ display: 'block' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12.5, marginBottom: 6 }}>
            <span style={{ color: '#cbd5e1' }}>Dataset Size (`.vcf.ozl` on disk)</span>
            <strong style={{ color: '#38bdf8', fontFamily: 'monospace' }}>
              {ozlStorageGb} GB (vs ~{Math.round(calc.bgzipStorageGb)} GB `.vcf.gz`)
            </strong>
          </div>
          <input
            type="range"
            min={1}
            max={500}
            step={1}
            value={ozlStorageGb}
            onChange={(e) => setOzlStorageGb(parseInt(e.target.value, 10))}
            aria-label="Dataset Storage Size GB"
            style={{ width: '100%' }}
          />
          <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11, color: '#64748b' }}>
            <span>1 GB</span>
            <span>50 GB</span>
            <span>250 GB</span>
            <span>500 GB</span>
          </div>
        </label>
      </div>

      {/* Cost Comparison Cards */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(195px, 1fr))', gap: 10 }}>
        <div style={{ padding: 12, borderRadius: 8, background: '#052e16', border: '1px solid #16a34a' }}>
          <div style={{ fontSize: 11, fontWeight: 700, color: '#86efac', textTransform: 'uppercase' }}>
            Cloudflare R2 (`ozl-vcf`)
          </div>
          <div style={{ fontSize: 24, fontWeight: 800, color: '#4ade80', margin: '4px 0' }}>
            {fmtUsd(calc.r2Total)}<span style={{ fontSize: 12, fontWeight: 500 }}>/mo</span>
          </div>
          <div style={{ fontSize: 11.5, color: '#bbf7d0' }}>
            $0 egress · {fmtGb(calc.ozlEgressGb)} transferred · incl. 10 GB + 10M free tier
          </div>
        </div>

        <div style={{ padding: 12, borderRadius: 8, background: '#0c1f3a', border: '1px solid #2563eb' }}>
          <div style={{ fontSize: 11, fontWeight: 700, color: '#93c5fd', textTransform: 'uppercase' }}>
            AWS S3 + CloudFront (`ozl-vcf`)
          </div>
          <div style={{ fontSize: 24, fontWeight: 800, color: '#60a5fa', margin: '4px 0' }}>
            {fmtUsd(calc.awsOzlTotal)}<span style={{ fontSize: 12, fontWeight: 500 }}>/mo</span>
          </div>
          <div style={{ fontSize: 11.5, color: '#bfdbfe' }}>
            {fmtGb(calc.ozlEgressGb)} egress · <strong>{calc.savingsRatio.toFixed(1)}× cheaper</strong> than bgzip
          </div>
        </div>

        <div style={{ padding: 12, borderRadius: 8, background: '#1e1b2e', border: '1px solid #475569' }}>
          <div style={{ fontSize: 11, fontWeight: 700, color: '#fca5a5', textTransform: 'uppercase' }}>
            AWS S3 + CF (`bgzip+tabix`)
          </div>
          <div style={{ fontSize: 24, fontWeight: 800, color: '#f87171', margin: '4px 0' }}>
            {fmtUsd(calc.awsBgzipTotal)}<span style={{ fontSize: 12, fontWeight: 500 }}>/mo</span>
          </div>
          <div style={{ fontSize: 11.5, color: '#cbd5e1' }}>
            {fmtGb(calc.bgzipEgressGb)} egress ({Math.round(profile.bgzipKbPerQuery / profile.ozlKbPerQuery)}× more wire bytes)
          </div>
        </div>

        <div style={{ padding: 12, borderRadius: 8, background: '#1c1917', border: '1px solid #57534e' }}>
          <div style={{ fontSize: 11, fontWeight: 700, color: '#fdba74', textTransform: 'uppercase' }}>
            Elasticsearch + Hail Portal
          </div>
          <div style={{ fontSize: 24, fontWeight: 800, color: '#fb923c', margin: '4px 0' }}>
            $1,000–$5,000+<span style={{ fontSize: 12, fontWeight: 500 }}>/mo</span>
          </div>
          <div style={{ fontSize: 11.5, color: '#d6d3d1' }}>
            Always-on cluster + ETL pipeline · Public HF Datasets (with DataCite DOI) = <strong>$0/mo</strong>
          </div>
        </div>
      </div>
    </section>
  );
}
