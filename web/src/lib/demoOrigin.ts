export const PUBLIC_DEMO_ORIGIN = 'https://ozl-vcf-demo-1062625120557.us-west1.run.app';

/**
 * Resolves the origin hosting demo `.vcf.ozl` datasets and `/api/*` endpoints.
 * - Supports `?dataUrl=...` query override or `VITE_DATA_BASE_URL` env override.
 * - On local Vite dev/preview (`localhost:5173` or `:4173`), targets `:8788`.
 * - On static-only hosts without mounted demo data (`*.github.io`, `*.hf.space`, `*.pages.dev`),
 *   routes demo presets to the CORS-enabled Cloud Run demo origin.
 * - Elsewhere (Cloud Run, local `server.mjs` on any port), uses same-origin `''`.
 */
export function getDemoOrigin(): string {
  if (typeof window === 'undefined') return '';
  const params = new URLSearchParams(window.location.search);
  const override = params.get('dataUrl');
  if (override) return override.replace(/\/$/, '');
  const envUrl = import.meta.env.VITE_DATA_BASE_URL as string | undefined;
  if (envUrl) return envUrl.replace(/\/$/, '');

  const host = window.location.hostname;
  const port = window.location.port;
  if ((host === '127.0.0.1' || host === 'localhost') && (port === '5173' || port === '4173')) {
    return `${window.location.protocol}//${host}:8788`;
  }
  if (host.endsWith('.github.io') || host.endsWith('.hf.space') || host.endsWith('.pages.dev')) {
    return PUBLIC_DEMO_ORIGIN;
  }
  return '';
}
