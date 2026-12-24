import { useState } from 'react';

interface DevDrawerProps {
  dataBaseUrl: string;
  onClose: () => void;
}

export function DevDrawer({ dataBaseUrl, onClose }: DevDrawerProps) {
  const [copied, setCopied] = useState<string | null>(null);

  const quickstartSnippet = `import { OzlVcfReader } from '@ozl/vcf';

const reader = await OzlVcfReader.open('${dataBaseUrl}/chr17.vcf.ozl');

// 1) Pan 1 Mb BRCA1 (coalesced 1 Range req for Streams 0..3, skips 2,504 GTs)
const { variants, telemetry } = await reader.queryRegion(41196312, 42196312);

// 2) Rare variant triage (fetch only POS + AF streams!)
const rare = await reader.queryRegion(40000000, 45000000, ['pos', 'af']);

// 3) Coordinate-free rsID lookup via lazy split-block Bloom filter
const hit = await reader.searchRsId('rs1799950');

// 4) Lazy genotype inspection on click (Stream 5 only)
const { gt } = await reader.getGenotypes(41246481);`;

  const adapterSnippet = `import { OzlVcfReader } from '@ozl/vcf';

// 36-line IGV.js & JBrowse 2 custom track adapter for .vcf.ozl on S3/R2
export function createOzlVcfTrackAdapter(url: string) {
  let readerPromise: Promise<OzlVcfReader> | null = null;
  const getReader = () => (readerPromise ??= OzlVcfReader.open(url));

  return {
    // IGV.js custom featureSource
    async getFeatures({ start, end }: { chr: string; start: number; end: number }) {
      const reader = await getReader();
      const { variants } = await reader.queryRegion(
        start, end, ['pos', 'alleles', 'qual', 'af']
      );
      return Array.from({ length: variants.count }, (_, i) => ({
        chr: variants.contig,
        start: variants.pos[i] - 1,
        end: variants.pos[i] - 1 + (variants.ref?.[i]?.length ?? 1),
        name: \`\${variants.ref?.[i]}>\${variants.alt?.[i]} (AF=\${variants.af?.[i]?.toFixed(4)})\`,
        ref: variants.ref?.[i],
        alt: variants.alt?.[i],
        af: variants.af?.[i],
        qual: variants.qual?.[i],
      }));
    },

    // JBrowse 2 BaseFeatureDataAdapter helper
    async getFeaturesAsArray(r: { refName: string; start: number; end: number }) {
      return this.getFeatures({ chr: r.refName, start: r.start + 1, end: r.end });
    },

    // Lazy Stream 5 fetch on variant click
    async getVariantGenotypes(pos: number) {
      return (await getReader()).getGenotypes(pos);
    },
  };
}`;

  const copy = async (id: string, text: string) => {
    await navigator.clipboard.writeText(text);
    setCopied(id);
    setTimeout(() => setCopied(null), 1500);
  };

  return (
    <div className="drawer-overlay" onClick={onClose}>
      <aside className="drawer" onClick={(e) => e.stopPropagation()}>
        <div className="drawer-header">
          <div>
            <div style={{ fontWeight: 700, fontSize: 15 }}>Developer Snippets</div>
            <div style={{ color: 'var(--muted)', fontSize: 12 }}>
              @ozl/vcf Client API + 36-line IGV.js / JBrowse 2 Custom Track Adapter
            </div>
          </div>
          <button className="btn" onClick={onClose}>
            Close
          </button>
        </div>

        <div className="drawer-body">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <strong>1. @ozl/vcf Quick Start</strong>
            <button className="btn" onClick={() => copy('qs', quickstartSnippet)}>
              {copied === 'qs' ? 'Copied!' : 'Copy'}
            </button>
          </div>
          <pre className="code-block">{quickstartSnippet}</pre>

          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <strong>2. IGV.js / JBrowse 2 Custom Track Adapter (36 lines)</strong>
            <button className="btn" onClick={() => copy('ad', adapterSnippet)}>
              {copied === 'ad' ? 'Copied!' : 'Copy'}
            </button>
          </div>
          <pre className="code-block">{adapterSnippet}</pre>
        </div>
      </aside>
    </div>
  );
}
