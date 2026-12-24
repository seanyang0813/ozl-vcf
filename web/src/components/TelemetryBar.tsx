import type { QueryTelemetry } from '@ozl/vcf';

export function formatBytes(b: number | null): string {
  if (b === null) return '—';
  if (b >= 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(2)} MB`;
  if (b >= 1024) return `${(b / 1024).toFixed(1)} KB`;
  return `${b} B`;
}

export function formatMs(ms: number | null): string {
  if (ms === null) return '—';
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)} s`;
  return `${ms.toFixed(1)} ms`;
}

interface TelemetryBarProps {
  bgzipTelemetry: QueryTelemetry | null;
  ozlTelemetry: QueryTelemetry | null;
  bgzipUnsupported?: boolean;
  bgzipFileSize: number;
  ozlFileSize: number;
}

export function TelemetryBar({
  bgzipTelemetry,
  ozlTelemetry,
  bgzipUnsupported,
  bgzipFileSize,
  ozlFileSize,
}: TelemetryBarProps) {
  const bgzipBytes = bgzipUnsupported ? null : (bgzipTelemetry?.bytesTransferred ?? null);
  const ozlBytes = ozlTelemetry?.bytesTransferred ?? null;
  const byteRatio =
    bgzipBytes !== null && ozlBytes !== null && ozlBytes > 0
      ? bgzipBytes / ozlBytes
      : null;

  const bgzipReqs = bgzipUnsupported ? null : (bgzipTelemetry?.httpRequests ?? null);
  const ozlReqs = ozlTelemetry?.httpRequests ?? null;

  const bgzipTotalMs = bgzipUnsupported
    ? null
    : bgzipTelemetry
      ? bgzipTelemetry.fetchMs + bgzipTelemetry.decodeMs
      : null;
  const ozlTotalMs = ozlTelemetry
    ? ozlTelemetry.fetchMs + ozlTelemetry.decodeMs
    : null;
  const speedRatio =
    bgzipTotalMs !== null && ozlTotalMs !== null && ozlTotalMs > 0
      ? bgzipTotalMs / ozlTotalMs
      : null;

  const fileRatio =
    bgzipFileSize > 0 && ozlFileSize > 0 ? bgzipFileSize / ozlFileSize : null;

  return (
    <section className="telemetry-bar" aria-label="Live Performance Telemetry">
      <div className="metric-card">
        <div className="metric-title">
          <span>Bytes Over Wire</span>
          {byteRatio !== null && byteRatio >= 1.1 && (
            <span className="delta-pill">{byteRatio.toFixed(1)}× fewer</span>
          )}
          {bgzipUnsupported && <span className="delta-pill">Bloom index</span>}
        </div>
        <div className="metric-pair">
          <div className="metric-side">
            <span className="metric-side-label">bgzip+tabix</span>
            <span className="metric-val bgzip">
              {bgzipUnsupported ? 'Unsupported' : formatBytes(bgzipBytes)}
            </span>
          </div>
          <div className="metric-side" style={{ textAlign: 'right' }}>
            <span className="metric-side-label">@ozl/vcf</span>
            <span className="metric-val ozl">{formatBytes(ozlBytes)}</span>
          </div>
        </div>
      </div>

      <div className="metric-card">
        <div className="metric-title">
          <span>HTTP Range Requests</span>
          {ozlReqs !== null && <span className="delta-pill">Coalesced</span>}
        </div>
        <div className="metric-pair">
          <div className="metric-side">
            <span className="metric-side-label">bgzip+tabix</span>
            <span className="metric-val bgzip">
              {bgzipUnsupported ? 'N/A' : (bgzipReqs ?? '—')}
            </span>
          </div>
          <div className="metric-side" style={{ textAlign: 'right' }}>
            <span className="metric-side-label">@ozl/vcf</span>
            <span className="metric-val ozl">{ozlReqs ?? '—'}</span>
          </div>
        </div>
      </div>

      <div className="metric-card">
        <div className="metric-title">
          <span>Fetch + Decode Time</span>
          {speedRatio !== null && speedRatio >= 1.1 && (
            <span className="delta-pill">{speedRatio.toFixed(1)}× faster</span>
          )}
        </div>
        <div className="metric-pair">
          <div className="metric-side">
            <span className="metric-side-label">bgzip+tabix</span>
            <span className="metric-val bgzip">
              {bgzipUnsupported ? 'Unsupported' : formatMs(bgzipTotalMs)}
            </span>
          </div>
          <div className="metric-side" style={{ textAlign: 'right' }}>
            <span className="metric-side-label">@ozl/vcf</span>
            <span className="metric-val ozl">{formatMs(ozlTotalMs)}</span>
          </div>
        </div>
      </div>

      <div className="metric-card">
        <div className="metric-title">
          <span>File Size (chr17)</span>
          {fileRatio !== null && (
            <span className="delta-pill">{fileRatio.toFixed(2)}× smaller</span>
          )}
        </div>
        <div className="metric-pair">
          <div className="metric-side">
            <span className="metric-side-label">.vcf.gz</span>
            <span className="metric-val bgzip">{formatBytes(bgzipFileSize)}</span>
          </div>
          <div className="metric-side" style={{ textAlign: 'right' }}>
            <span className="metric-side-label">.vcf.ozl</span>
            <span className="metric-val ozl">{formatBytes(ozlFileSize)}</span>
          </div>
        </div>
      </div>
    </section>
  );
}
