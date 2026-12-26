import { useEffect, useState } from 'react';
import { formatMs } from '../components/TelemetryBar';
import { CostCalculator } from '../components/CostCalculator';

interface BenchResults {
  corpus: Array<{
    name: string;
    contig: string;
    num_samples: number;
    num_variants: number;
    input_bgzip_bytes: number;
    output_ozl_bytes: number;
    ratio_vs_bgzip: number;
    has_info: boolean;
  }>;
  browser_latency?: {
    runs: Array<{
      dataset: string;
      label: string;
      samples: number;
      network: string;
      workloads: {
        pan_1mb?: { ozl: { wallMs: number; bytesTransferred: number }; tabix: { wallMs: number; bytesTransferred: number } };
        rare_triage_5mb?: { ozl: { wallMs: number; bytesTransferred: number }; tabix: { wallMs: number; bytesTransferred: number } };
        batch_100_regions?: { ozl: { wallMs: number; bytesTransferred: number }; tabix: { wallMs: number; bytesTransferred: number } };
      };
    }>;
  };
}

type CodeTab = 'static' | 'hybrid' | 'server';

const CODE_SNIPPETS: Record<CodeTab, { title: string; code: string }> = {
  static: {
    title: '1. Static Mode — Zero Infrastructure (Cloudflare R2 + Browser WASM)',
    code: `import { OzlVcfReader } from '@ozl/vcf';

// Zero backend: browser fetches only Section A (POS, REF/ALT, QUAL, AF) via 1 HTTP Range GET
const reader = await OzlVcfReader.open('https://pub-xxx.r2.dev/1kgp3_chr17.vcf.ozl');
const { variants, telemetry } = await reader.queryRegion(41196312, 42196312, ['pos', 'alleles', 'qual', 'af']);
console.log(variants.count, telemetry.bytesTransferred, telemetry.httpRequests); // 28,185 vars, 81 KB, 1 req`,
  },
  hybrid: {
    title: '2. Hybrid Mode — Static R2 + Stateless Edge Query Service (Zero DB/ETL)',
    code: `// deploy/hybrid-worker.ts (Cloudflare Worker reading R2 directly via Range)
// Or run locally: node server/hybrid-service.mjs (MODE=hybrid, ORIGIN_URL=https://pub-xxx.r2.dev)
const res = await fetch('https://api.example.com/api/panel', {
  method: 'POST',
  body: JSON.stringify({ genes: ['BRCA1', 'TP53', 'APOE', 'LDLR', 'APP', 'CHEK2'] }),
});
// Edge deduplicates chunks, coalesces Range GETs, caches hot blocks -> 1 API call, ~27 KB JSON`,
  },
  server: {
    title: '3. Server Mode — High-Throughput Local NVMe Direct Range (Zero DB/ETL)',
    code: `# Mount local NVMe .vcf.ozl directory directly with pread() Range I/O + 2,048-chunk LRU cache
MODE=server PORT=8789 node server/hybrid-service.mjs

# Same .vcf.ozl primary substrate — no Postgres/Hail/Elasticsearch ETL required:
curl "http://localhost:8789/api/rsid/rs429358"      # 8 ms warm, 0.7 KB JSON
curl "http://localhost:8789/api/genotypes?chr=19&pos=45411941"  # 15 ms, exact 2,504-sample summary`,
  },
};

export function DeployAndBenchmarks() {
  const [bench, setBench] = useState<BenchResults | null>(null);
  const [codeTab, setCodeTab] = useState<CodeTab>('static');

  useEffect(() => {
    fetch(`${import.meta.env.BASE_URL}bench/results.json`)
      .then((r) => r.json())
      .then((d) => setBench(d as BenchResults))
      .catch(() => setBench(null));
  }, []);

  const mobileRuns = bench?.browser_latency?.runs.filter((r) => r.network === 'mobile_120ms') ?? [];

  return (
    <div className="showcase-page">
      <div className="hero-banner">
        <div>
          <div className="eyebrow">OPEN MIT FORMAT • ZERO-BACKEND STATIC FIRST • OPTIONAL HYBRID / SERVER</div>
          <h2>Self-Host Like PMTiles — Keep `.vcf.ozl` as Your Single Static Asset</h2>
          <p className="hero-sub">
            Start with <strong>Static or Local mode</strong> (Hugging Face, Zenodo, Cloudflare R2, or offline drag-and-drop). Only add the optional stateless Hybrid worker later if you need private auth, REST APIs, or shared edge caching.
          </p>
        </div>
      </div>

      {/* Interactive Monthly Hosting Cost Calculator */}
      <CostCalculator />

      {/* 3-Config Architecture Matrix */}
      <div className="deploy-matrix">
        <div className="dm-card">
          <div className="dm-head">
            <h3>1. Static</h3>
            <span className="dm-tag cyan">Zero Infrastructure</span>
          </div>
          <div className="dm-target">Public datasets, portals, IGV/JBrowse tracks</div>
          <ul>
            <li><strong>Storage:</strong> Cloudflare R2 / AWS S3 (<code>.vcf.ozl</code>)</li>
            <li><strong>Compute:</strong> Browser WASM (<code>@ozl/vcf</code>)</li>
            <li><strong>Monthly Base Cost:</strong> <strong>$0.005/mo</strong> (5 chrs on R2)</li>
            <li><strong>Cost / 1k Regional Queries:</strong> <strong>$0.00036</strong> (R2) / <strong>$0.007</strong> (S3+CF)</li>
            <li><strong>Best for:</strong> Zero-ops public hosting, offline/air-gapped cohorts</li>
          </ul>
        </div>

        <div className="dm-card featured">
          <div className="dm-head">
            <h3>2. Hybrid (Recommended)</h3>
            <span className="dm-tag green">Best Overall</span>
          </div>
          <div className="dm-target">Interactive public portals, clinical panels, multi-chr search</div>
          <ul>
            <li><strong>Storage:</strong> Static R2 / S3 (<code>.vcf.ozl</code> sole substrate)</li>
            <li><strong>Compute:</strong> Stateless Edge Worker / Node (Query Planner + LRU)</li>
            <li><strong>Monthly Base Cost:</strong> <strong>~$5/mo</strong> (vs $1,000–$5,000+/mo DB)</li>
            <li><strong>Warm Repeat Queries:</strong> <strong>0 B origin read</strong>, <strong>9–20 ms</strong>, <strong>1–27 KB</strong> to browser</li>
            <li><strong>Unlocks:</strong> Gene-to-region, 24-chr rsID, 100-exon planner, zero client WASM</li>
          </ul>
        </div>

        <div className="dm-card">
          <div className="dm-head">
            <h3>3. Server</h3>
            <span className="dm-tag amber">High Throughput</span>
          </div>
          <div className="dm-target">Biobank research platforms, batch pipelines, strict VPCs</div>
          <ul>
            <li><strong>Storage:</strong> Local NVMe / shared POSIX (<code>.vcf.ozl</code> direct <code>pread</code>)</li>
            <li><strong>Compute:</strong> Dedicated multi-core Node/C++ pool + large LRU</li>
            <li><strong>Origin HTTP Hops:</strong> <strong>0</strong> (direct local Range reads)</li>
            <li><strong>Measured Latency:</strong> <strong>8–26 ms</strong> across 5 chromosomes &amp; 100-exon batches</li>
            <li><strong>Still Zero ETL:</strong> Drop in a new <code>.vcf.ozl</code>, query immediately</li>
          </ul>
        </div>
      </div>

      {/* Real Measured Chromium CDP Latency Chart (High-Latency Mobile 120ms RTT) */}
      <div className="bench-panel">
        <h3>Measured Chromium Browser Latency — High-Latency Mobile (10 Mbps, 120 ms RTT)</h3>
        <p className="bench-sub">
          From <code>benchmark/results.json</code> across 3 real sample counts (100, 2,504, and 3,202 samples). Lower is better.
        </p>
        <div className="bench-bars-grid">
          {mobileRuns.map((run) => {
            const w = run.workloads.rare_triage_5mb;
            const p = run.workloads.pan_1mb;
            const b = run.workloads.batch_100_regions;
            if (!w || !p || !b) return null;
            return (
              <div key={run.dataset} className="bench-ds-card">
                <div className="bds-title">{run.label}</div>
                {[
                  { name: '1 Mb Pan (site/AF)', ozl: p.ozl.wallMs, tabix: p.tabix.wallMs },
                  { name: '5 Mb Rare Triage', ozl: w.ozl.wallMs, tabix: w.tabix.wallMs },
                  { name: '100-Exon Batch', ozl: b.ozl.wallMs, tabix: b.tabix.wallMs },
                ].map((item) => {
                  const mx = Math.max(item.ozl, item.tabix, 1);
                  return (
                    <div key={item.name} className="bds-row">
                      <div className="bds-row-head">
                        <span>{item.name}</span>
                        <strong className="green">{(item.tabix / Math.max(1, item.ozl)).toFixed(1)}× faster</strong>
                      </div>
                      <div className="mini-bar-pair">
                        <div className="mb-line">
                          <span className="mb-lbl">ozl-vcf</span>
                          <div className="mb-track">
                            <div className="mb-fill ozl" style={{ width: `${Math.max(2, (item.ozl / mx) * 100)}%` }} />
                          </div>
                          <span className="mb-val">{formatMs(item.ozl)}</span>
                        </div>
                        <div className="mb-line">
                          <span className="mb-lbl">tabix</span>
                          <div className="mb-track">
                            <div className="mb-fill tabix" style={{ width: `${Math.max(2, (item.tabix / mx) * 100)}%` }} />
                          </div>
                          <span className="mb-val">{formatMs(item.tabix)}</span>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            );
          })}
        </div>
      </div>

      {/* Copy-Paste Setup Snippets */}
      <div className="code-panel">
        <div className="code-tabs">
          {(['static', 'hybrid', 'server'] as CodeTab[]).map((t) => (
            <button
              key={t}
              className={`ct-btn ${codeTab === t ? 'active' : ''}`}
              onClick={() => setCodeTab(t)}
            >
              {t === 'static' ? 'Static (Zero-Backend)' : t === 'hybrid' ? 'Hybrid (Edge + R2)' : 'Server (Local NVMe)'}
            </button>
          ))}
        </div>
        <div className="code-title">{CODE_SNIPPETS[codeTab].title}</div>
        <pre className="code-pre">{CODE_SNIPPETS[codeTab].code}</pre>
      </div>
    </div>
  );
}
