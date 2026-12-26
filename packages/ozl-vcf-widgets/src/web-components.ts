import { OzlVcfReader, type StreamName } from '@ozl/vcf';
import {
  renderAfSpectrum,
  renderAncestryComparison,
  renderConsequenceBar,
  renderGenotypeCanvas,
  renderVariantLollipop,
} from './svg-renderers.js';
import { extractVisualVariants, type AfBucketId, type ImpactCategory, type VisualVariant } from './types.js';

/**
 * Zero-dependency Web Component:
 *   <ozl-lollipop src="https://.../clinvar_chr17.vcf.ozl" start="41196312" end="41277500" wasm-url="/ozl_dec.wasm"></ozl-lollipop>
 */
export class OzlLollipopElement extends HTMLElement {
  static observedAttributes = ['src', 'start', 'end', 'wasm-url'];
  private variants: VisualVariant[] = [];

  connectedCallback(): void {
    void this.load();
  }

  attributeChangedCallback(): void {
    if (this.isConnected) void this.load();
  }

  async load(): Promise<void> {
    const src = this.getAttribute('src');
    if (!src) return;
    const wasmUrl = this.getAttribute('wasm-url') ?? undefined;
    const startAttr = Number(this.getAttribute('start') || '0');
    const endAttr = Number(this.getAttribute('end') || '0');

    this.innerHTML = '<div style="padding:12px;font-size:12px;color:#64748b;">Streaming .vcf.ozl over HTTP Range…</div>';
    try {
      const reader = await OzlVcfReader.open(src, { wasmUrl });
      const s = startAttr || reader.chunks[0]?.startPos || 1;
      const e = endAttr || Math.min(s + 250000, reader.chunks[reader.chunks.length - 1]?.endPos || s + 250000);
      const streams: StreamName[] = ['pos', 'alleles', 'qual', 'af'];
      if (reader.header.hot_info_fields?.length) streams.push('hot_info');
      const { variants } = await reader.queryRegion(s, e, streams);
      this.variants = extractVisualVariants(variants);

      renderVariantLollipop(this, {
        variants: this.variants,
        regionStart: s,
        regionEnd: e,
        onSelectVariant: (v) => {
          this.dispatchEvent(new CustomEvent('variant-select', { detail: v, bubbles: true }));
        },
        onBrushRange: (ns, ne) => {
          this.setAttribute('start', String(ns));
          this.setAttribute('end', String(ne));
        },
      });
    } catch (err) {
      this.innerHTML = `<div style="color:#991b1b;font-size:12px;">ozl-lollipop error: ${err instanceof Error ? err.message : String(err)}</div>`;
    }
  }
}

export class OzlAfSpectrumElement extends HTMLElement {
  private active: AfBucketId = 'all';
  setVariants(variants: VisualVariant[]): void {
    renderAfSpectrum(this, {
      variants,
      activeBucket: this.active,
      onSelectBucket: (b) => {
        this.active = b;
        this.setVariants(variants);
        this.dispatchEvent(new CustomEvent('af-filter', { detail: b, bubbles: true }));
      },
    });
  }
}

export class OzlConsequenceBarElement extends HTMLElement {
  private active: ImpactCategory | 'all' = 'all';
  setVariants(variants: VisualVariant[]): void {
    renderConsequenceBar(this, {
      variants,
      activeCategory: this.active,
      onSelectCategory: (c) => {
        this.active = c;
        this.setVariants(variants);
        this.dispatchEvent(new CustomEvent('category-filter', { detail: c, bubbles: true }));
      },
    });
  }
}

export class OzlAncestryBarsElement extends HTMLElement {
  setVariant(v: VisualVariant): void {
    renderAncestryComparison(this, v);
  }
}

export class OzlGenotypeStripElement extends HTMLElement {
  setGenotypes(contig: string, pos: number, gtStrings: string[], sampleNames: string[]): void {
    renderGenotypeCanvas(this, { contig, pos, gtStrings, sampleNames });
  }
}

export function registerOzlWidgets(): void {
  if (typeof customElements === 'undefined') return;
  if (!customElements.get('ozl-lollipop')) customElements.define('ozl-lollipop', OzlLollipopElement);
  if (!customElements.get('ozl-af-spectrum')) customElements.define('ozl-af-spectrum', OzlAfSpectrumElement);
  if (!customElements.get('ozl-consequence-bar')) customElements.define('ozl-consequence-bar', OzlConsequenceBarElement);
  if (!customElements.get('ozl-ancestry-bars')) customElements.define('ozl-ancestry-bars', OzlAncestryBarsElement);
  if (!customElements.get('ozl-genotype-strip')) customElements.define('ozl-genotype-strip', OzlGenotypeStripElement);
}
