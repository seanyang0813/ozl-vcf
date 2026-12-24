import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { Buffer } from 'buffer';
import { App } from './App';
import { installBenchBridge } from './benchBridge';
import './styles.css';

// Polyfill Buffer for @gmod/tabix in browser
if (typeof (globalThis as Record<string, unknown>).Buffer === 'undefined') {
  (globalThis as Record<string, unknown>).Buffer = Buffer;
}

installBenchBridge();

const isBenchMode = new URLSearchParams(window.location.search).get('bench') === '1';
if (isBenchMode) {
  document.getElementById('root')!.innerHTML = '<div style="padding:20px;font-family:monospace;color:#22d3ee">ozl-vcf v0.2 Benchmark Harness Ready</div>';
} else {
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <App />
    </StrictMode>
  );
}
