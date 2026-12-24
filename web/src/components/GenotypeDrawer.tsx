import { useEffect, useMemo, useRef, useState } from 'react';
import type { QueryTelemetry } from '@ozl/vcf';
import { formatBytes, formatMs } from './TelemetryBar';

export interface SelectedVariantInfo {
  contig: string;
  pos: number;
  id?: string;
  ref?: string;
  alt?: string;
  af?: number;
  qual?: number;
}

interface GenotypeDrawerProps {
  variant: SelectedVariantInfo;
  sampleNames: string[];
  gt: Uint8Array | null;
  telemetry: QueryTelemetry | null;
  loading: boolean;
  onClose: () => void;
}

const GT_LABELS = ['0|0', '1|0', '0|1', '1|1'];
const GT_COLORS = ['#1e293b', '#38bdf8', '#22d3ee', '#f43f5e'];

export function GenotypeDrawer({
  variant,
  sampleNames,
  gt,
  telemetry,
  loading,
  onClose,
}: GenotypeDrawerProps) {
  const [filterText, setFilterText] = useState('');
  const [onlyAlt, setOnlyAlt] = useState(true);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  const summary = useMemo(() => {
    const counts = [0, 0, 0, 0];
    if (gt) {
      for (let i = 0; i < gt.length; i++) {
        counts[gt[i] & 3]++;
      }
    }
    const altAlleles = counts[1] + counts[2] + counts[3] * 2;
    const totalAlleles = (gt?.length ?? 0) * 2;
    return {
      counts,
      altAlleles,
      computedAf: totalAlleles > 0 ? altAlleles / totalAlleles : 0,
    };
  }, [gt]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !gt || gt.length === 0) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const w = canvas.width;
    const h = canvas.height;
    ctx.fillStyle = '#0b0f17';
    ctx.fillRect(0, 0, w, h);

    const step = w / gt.length;
    for (let i = 0; i < gt.length; i++) {
      const code = gt[i] & 3;
      if (code === 0) continue;
      ctx.fillStyle = GT_COLORS[code];
      ctx.fillRect(i * step, 0, Math.max(1.5, step), h);
    }
  }, [gt]);

  const rows = useMemo(() => {
    if (!gt) return [];
    const q = filterText.trim().toUpperCase();
    const out: Array<{ idx: number; sample: string; code: number }> = [];
    for (let i = 0; i < gt.length; i++) {
      const code = gt[i] & 3;
      if (onlyAlt && code === 0) continue;
      const sample = sampleNames[i] ?? `SAMPLE_${i}`;
      if (q && !sample.toUpperCase().includes(q)) continue;
      out.push({ idx: i, sample, code });
      if (out.length >= 250) break;
    }
    return out;
  }, [gt, sampleNames, filterText, onlyAlt]);

  return (
    <div className="drawer-overlay" onClick={onClose}>
      <aside className="drawer" onClick={(e) => e.stopPropagation()}>
        <div className="drawer-header">
          <div>
            <div style={{ fontWeight: 700, fontSize: 15, fontFamily: 'var(--mono)' }}>
              chr{variant.contig}:{variant.pos.toLocaleString()}{' '}
              {variant.ref && variant.alt ? `${variant.ref}>${variant.alt}` : ''}
            </div>
            <div style={{ color: 'var(--muted)', fontSize: 12 }}>
              Stream 5 Lazy Genotype Inspection ({sampleNames.length.toLocaleString()} samples)
            </div>
          </div>
          <button className="btn" onClick={onClose}>
            Close
          </button>
        </div>

        <div className="drawer-body">
          {loading ? (
            <div className="empty-state">Fetching Stream 5 (FORMAT/GT) via HTTP Range…</div>
          ) : (
            <>
              {telemetry && (
                <div
                  style={{
                    marginBottom: 12,
                    padding: '8px 12px',
                    borderRadius: 8,
                    background: 'var(--accent-ozl-bg)',
                    border: '1px solid rgba(34, 211, 238, 0.35)',
                    fontFamily: 'var(--mono)',
                    fontSize: 12,
                  }}
                >
                  Stream 5 fetch: <strong>{formatBytes(telemetry.bytesTransferred)}</strong> ·{' '}
                  {telemetry.httpRequests} HTTP req · fetch {formatMs(telemetry.fetchMs)} · WASM decode{' '}
                  {formatMs(telemetry.decodeMs)}
                </div>
              )}

              <div className="gt-summary">
                <div className="gt-stat">
                  <div className="k">0|0 (HomRef)</div>
                  <div className="v">{summary.counts[0].toLocaleString()}</div>
                </div>
                <div className="gt-stat">
                  <div className="k">1|0 + 0|1 (Het)</div>
                  <div className="v" style={{ color: 'var(--accent-ozl)' }}>
                    {(summary.counts[1] + summary.counts[2]).toLocaleString()}
                  </div>
                </div>
                <div className="gt-stat">
                  <div className="k">1|1 (HomAlt)</div>
                  <div className="v" style={{ color: '#f43f5e' }}>
                    {summary.counts[3].toLocaleString()}
                  </div>
                </div>
                <div className="gt-stat">
                  <div className="k">GT AF (AC={summary.altAlleles})</div>
                  <div className="v" style={{ color: 'var(--green)' }}>
                    {summary.computedAf.toFixed(5)}
                  </div>
                </div>
              </div>

              <div style={{ fontSize: 11, color: 'var(--muted)', marginBottom: 4 }}>
                2,504-sample haplotype barcode (cyan = het, rose = hom-alt)
              </div>
              <canvas ref={canvasRef} width={600} height={34} className="barcode-canvas" />

              <div style={{ display: 'flex', gap: 8, marginBottom: 10, alignItems: 'center' }}>
                <input
                  className="input"
                  placeholder="Filter sample (e.g. HG00096)..."
                  value={filterText}
                  onChange={(e) => setFilterText(e.target.value)}
                />
                <label style={{ display: 'flex', alignItems: 'center', gap: 5, fontSize: 12 }}>
                  <input
                    type="checkbox"
                    checked={onlyAlt}
                    onChange={(e) => setOnlyAlt(e.target.checked)}
                  />
                  Carriers only (non-0|0)
                </label>
              </div>

              <table>
                <thead>
                  <tr>
                    <th>#</th>
                    <th>Sample ID</th>
                    <th>Phased GT</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((r) => (
                    <tr key={r.idx}>
                      <td>{r.idx + 1}</td>
                      <td>{r.sample}</td>
                      <td style={{ color: r.code === 3 ? '#f43f5e' : r.code > 0 ? 'var(--accent-ozl)' : 'var(--muted)' }}>
                        {GT_LABELS[r.code]}
                      </td>
                    </tr>
                  ))}
                  {rows.length === 0 && (
                    <tr>
                      <td colSpan={3} style={{ textAlign: 'center', color: 'var(--muted)', padding: 16 }}>
                        No matching samples
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </>
          )}
        </div>
      </aside>
    </div>
  );
}
