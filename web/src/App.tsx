import { useEffect, useState } from 'react';
import { ThreeWayRace } from './views/ThreeWayRace';
import { PublicGenomeBrowser } from './views/PublicGenomeBrowser';
import { VcfXRayClassic } from './views/VcfXRayClassic';
import { DeployAndBenchmarks } from './views/DeployAndBenchmarks';

type TabId = 'race' | 'browser' | 'xray' | 'deploy';

function resolveInitialTab(): TabId {
  const params = new URLSearchParams(window.location.search);
  if (params.get('classic') === '1') return 'xray';
  const hash = window.location.hash.replace(/^#\/?/, '').toLowerCase();
  if (hash === 'race' || hash === 'browser' || hash === 'xray' || hash === 'deploy') {
    return hash;
  }
  return 'race';
}

const TABS: Array<{ id: TabId; label: string; tag: string }> = [
  { id: 'race', label: '1. 3-Way Live Race', tag: 'bgzip vs Static vs Hybrid' },
  { id: 'browser', label: '2. Public Genome Browser', tag: '5 Chrs • 8.18M Variants' },
  { id: 'xray', label: '3. VCF X-Ray Classic', tag: 'Split-Screen chr17' },
  { id: 'deploy', label: '4. Static / Hybrid / Server', tag: 'Architecture & Benchmarks' },
];

export function App() {
  const [tab, setTab] = useState<TabId>(() => resolveInitialTab());

  useEffect(() => {
    const onHashChange = () => setTab(resolveInitialTab());
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);

  function selectTab(next: TabId) {
    setTab(next);
    window.history.replaceState(null, '', `#/${next}`);
  }

  return (
    <div className="shell-root">
      <nav className="top-nav">
        <div className="nav-brand">
          <span className="brand-mark">ozl-vcf</span>
          <span className="brand-ver">v0.2</span>
          <span className="brand-sub">Compressed Substrate • Zero DB / Zero ETL</span>
        </div>
        <div className="nav-tabs" role="tablist">
          {TABS.map((t) => (
            <button
              key={t.id}
              role="tab"
              aria-selected={tab === t.id}
              className={`nav-tab ${tab === t.id ? 'active' : ''}`}
              onClick={() => selectTab(t.id)}
            >
              <span className="nt-label">{t.label}</span>
              <span className="nt-tag">{t.tag}</span>
            </button>
          ))}
        </div>
      </nav>

      <main className="shell-main">
        {tab === 'race' && <ThreeWayRace />}
        {tab === 'browser' && <PublicGenomeBrowser />}
        {tab === 'xray' && <VcfXRayClassic />}
        {tab === 'deploy' && <DeployAndBenchmarks />}
      </main>
    </div>
  );
}
