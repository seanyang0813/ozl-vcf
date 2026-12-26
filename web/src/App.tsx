import { useEffect, useMemo, useState } from 'react';
import {
  HybridApiClient,
  type ClinicalGene,
  type IconicRsId,
} from './lib/hybridClient';
import { GnomadExplorer, type ExplorerRoute } from './views/GnomadExplorer';
import { GnomadSideBySide } from './views/GnomadSideBySide';
import { LiveDemoHome } from './views/LiveDemoHome';
import { CustomOzlViewer } from './views/CustomOzlViewer';
import { VisualStudio } from './views/VisualStudio';
import { ThreeWayRace } from './views/ThreeWayRace';
import { VcfXRayClassic } from './views/VcfXRayClassic';
import { DeployAndBenchmarks } from './views/DeployAndBenchmarks';

type AppView =
  | { section: 'sidebyside' }
  | { section: 'studio' }
  | { section: 'demo' }
  | { section: 'explorer'; route: ExplorerRoute }
  | { section: 'open' }
  | { section: 'benchmarks'; sub: 'race' | 'xray' | 'deploy' };

function parseHash(): AppView {
  const params = new URLSearchParams(window.location.search);
  if (params.get('classic') === '1') {
    return { section: 'benchmarks', sub: 'xray' };
  }
  const raw = window.location.hash.replace(/^#\/?/, '').trim();
  if (!raw) return { section: 'studio' };

  const lower = raw.toLowerCase();
  if (lower === 'compare') return { section: 'sidebyside' };
  if (lower === 'studio' || lower.startsWith('studio?')) return { section: 'studio' };
  if (lower === 'demo') return { section: 'demo' };
  if (lower === 'explorer') return { section: 'explorer', route: { kind: 'home' } };
  if (lower === 'open' || lower.startsWith('open?')) return { section: 'open' };
  if (lower === 'benchmarks' || lower === 'race') return { section: 'benchmarks', sub: 'race' };
  if (lower === 'xray') return { section: 'benchmarks', sub: 'xray' };
  if (lower === 'deploy' || lower === 'cost') return { section: 'benchmarks', sub: 'deploy' };

  if (lower.startsWith('gene/')) {
    const sym = decodeURIComponent(raw.slice(5)).trim();
    if (sym) return { section: 'explorer', route: { kind: 'gene', symbol: sym } };
  }
  if (lower.startsWith('region/')) {
    const part = decodeURIComponent(raw.slice(7)).trim();
    const m = part.match(/^(?:chr)?(\d+)[-:]([\d,]+)-([\d,]+)$/i);
    if (m) {
      return {
        section: 'explorer',
        route: {
          kind: 'region',
          chr: m[1],
          start: parseInt(m[2].replace(/,/g, ''), 10),
          end: parseInt(m[3].replace(/,/g, ''), 10),
        },
      };
    }
  }
  if (lower.startsWith('variant/')) {
    const vid = decodeURIComponent(raw.slice(8)).trim();
    if (vid) return { section: 'explorer', route: { kind: 'variant', variantId: vid } };
  }
  return { section: 'studio' };
}

export function App() {
  const client = useMemo(() => new HybridApiClient(), []);
  const [view, setView] = useState<AppView>(() => parseHash());
  const [genes, setGenes] = useState<ClinicalGene[]>([]);
  const [rsids, setRsids] = useState<IconicRsId[]>([]);
  const [navQuery, setNavQuery] = useState('');
  const [searchError, setSearchError] = useState<string | null>(null);

  useEffect(() => {
    const onHash = () => setView(parseHash());
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  useEffect(() => {
    client
      .getGenes()
      .then((res) => {
        setGenes(res.data.genes);
        setRsids(res.data.rsids);
      })
      .catch(() => {
        // fallback if offline
      });
  }, [client]);

  function navigate(hash: string) {
    setSearchError(null);
    window.history.pushState(null, '', hash);
    setView(parseHash());
    window.scrollTo({ top: 0 });
  }

  async function handleGlobalSearch(rawInput: string) {
    const q = rawInput.trim();
    if (!q) return;
    setSearchError(null);

    // 1. Canonical variant ID (e.g. 19-45411941-T-C)
    if (/^(?:chr)?\d+-\d+-[ACGTN*<>]+-[ACGTN*<>,]+$/i.test(q)) {
      const clean = q.replace(/^chr/i, '').toUpperCase();
      navigate(`#/variant/${clean}`);
      return;
    }

    // 2. Coordinate region (e.g. 17:41196312-42196312 or chr17:41,196,312-42,196,312)
    const coord = q.match(/^(?:chr)?(\d+):([\d,]+)-([\d,]+)$/i);
    if (coord) {
      const s = coord[2].replace(/,/g, '');
      const e = coord[3].replace(/,/g, '');
      navigate(`#/region/${coord[1]}-${s}-${e}`);
      return;
    }

    // 3. Gene symbol or Ensembl ID
    const gHit = genes.find(
      (g) =>
        g.symbol.toUpperCase() === q.toUpperCase() ||
        (g.ensemblId || '').toUpperCase() === q.toUpperCase()
    );
    if (gHit) {
      navigate(`#/gene/${gHit.symbol}`);
      return;
    }

    // 4. rsID lookup (check iconic cache first, then live cross-chr Bloom API)
    if (/^rs\d+$/i.test(q)) {
      const iconic = rsids.find((r) => r.rsid.toLowerCase() === q.toLowerCase());
      if (iconic) {
        navigate(`#/variant/${iconic.variantId}`);
        return;
      }
      try {
        const res = await client.searchRsId(q.toLowerCase());
        if (res.data.found && res.data.variant) {
          const v = res.data.variant;
          const vid = v.variantId || `${v.contig}-${v.pos}-${v.ref}-${v.alt}`;
          navigate(`#/variant/${vid}`);
          return;
        }
        setSearchError(`rsID '${q}' was not found in the 5 mounted chromosomes (chr17, 19, 20, 21, 22).`);
        return;
      } catch (err) {
        setSearchError(err instanceof Error ? err.message : String(err));
        return;
      }
    }

    setSearchError(
      `No match for '${q}'. Try a gene (APOE, BRCA1, TP53), rsID (rs429358), variant (19-45411941-T-C), or region (17:41196312-42196312).`
    );
  }

  const isSideBySide = view.section === 'sidebyside';
  const isStudio = view.section === 'studio';
  const isDemo = view.section === 'demo';
  const isExplorer = view.section === 'explorer';
  const isOpen = view.section === 'open';
  const showNavSearch = isExplorer && view.route.kind !== 'home';

  return (
    <div className={isSideBySide || isStudio || isDemo || isExplorer || isOpen ? 'gn-shell' : 'shell-root'}>
      {/* Slim top header */}
      <header className="gn-navbar">
        <a
          href="#/"
          className="gn-brand"
          onClick={(e) => {
            e.preventDefault();
            navigate('#/');
          }}
        >
          <span className="gn-brand-name">vcfdrop</span>
          <span className="gn-brand-tag">v0.4</span>
        </a>

        {showNavSearch && (
          <form
            className="gn-nav-search"
            onSubmit={(e) => {
              e.preventDefault();
              void handleGlobalSearch(navQuery);
            }}
          >
            <input
              type="text"
              value={navQuery}
              onChange={(e) => setNavQuery(e.target.value)}
              placeholder="Search gene, region, rsID, or variant..."
              aria-label="Global genome search"
            />
          </form>
        )}

        <nav className="gn-nav-links">
          <a
            href="#/"
            className={`gn-nav-link ${isStudio ? 'active' : ''}`}
            onClick={(e) => {
              e.preventDefault();
              navigate('#/');
            }}
          >
            Visual Studio
          </a>
          <a
            href="#/open"
            className={`gn-nav-link ${isOpen ? 'active' : ''}`}
            onClick={(e) => {
              e.preventDefault();
              navigate('#/open');
            }}
          >
            Open URL / File
          </a>
          <a
            href="#/compare"
            className={`gn-nav-link ${isSideBySide ? 'active' : ''}`}
            onClick={(e) => {
              e.preventDefault();
              navigate('#/compare');
            }}
          >
            vs gnomAD Live
          </a>
          <a
            href="#/demo"
            className={`gn-nav-link ${isDemo ? 'active' : ''}`}
            onClick={(e) => {
              e.preventDefault();
              navigate('#/demo');
            }}
          >
            vs bgzip Race
          </a>
          <a
            href="#/explorer"
            className={`gn-nav-link ${isExplorer ? 'active' : ''}`}
            onClick={(e) => {
              e.preventDefault();
              navigate('#/explorer');
            }}
          >
            Explorer
          </a>
          <a
            href="#/benchmarks"
            className={`gn-nav-link ${view.section === 'benchmarks' ? 'active' : ''}`}
            onClick={(e) => {
              e.preventDefault();
              navigate('#/benchmarks');
            }}
          >
            Benchmarks
          </a>
        </nav>
      </header>

      {isSideBySide ? (
        <main className="gn-main">
          <GnomadSideBySide onNavigate={navigate} />
        </main>
      ) : isStudio ? (
        <main className="gn-main">
          <VisualStudio />
        </main>
      ) : isDemo ? (
        <main className="gn-main">
          <LiveDemoHome onNavigate={navigate} />
        </main>
      ) : isExplorer ? (
        <main className="gn-main">
          <GnomadExplorer
            route={view.route}
            genes={genes}
            rsids={rsids}
            onNavigate={navigate}
            onSearchQuery={(q) => void handleGlobalSearch(q)}
            searchError={searchError}
          />
        </main>
      ) : isOpen ? (
        <main className="gn-main">
          <CustomOzlViewer />
        </main>
      ) : (
        <main className="shell-main">
          <div className="bench-subnav">
            <button
              className={`bsn-btn ${view.sub === 'race' ? 'active' : ''}`}
              onClick={() => navigate('#/race')}
            >
              1. 3-Way Live Race (bgzip vs Static vs Hybrid)
            </button>
            <button
              className={`bsn-btn ${view.sub === 'xray' ? 'active' : ''}`}
              onClick={() => navigate('#/xray')}
            >
              2. VCF X-Ray Classic (Split-Screen chr17)
            </button>
            <button
              className={`bsn-btn ${view.sub === 'deploy' ? 'active' : ''}`}
              onClick={() => navigate('#/deploy')}
            >
              3. Static / Hybrid / Server &amp; CDP Charts
            </button>
          </div>
          {view.sub === 'race' && <ThreeWayRace />}
          {view.sub === 'xray' && <VcfXRayClassic />}
          {view.sub === 'deploy' && <DeployAndBenchmarks />}
        </main>
      )}
    </div>
  );
}
