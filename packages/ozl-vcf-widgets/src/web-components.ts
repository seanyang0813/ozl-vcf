import { OzlVcfReader, type StreamName } from '@ozl/vcf';
import {
  renderAfSpectrum,
  renderAncestryComparison,
  renderConsequenceBar,
  renderExonTrack,
  renderGenotypeCanvas,
  renderVariantLollipop,
} from './svg-renderers.js';
import {
  extractVisualVariants,
  type AfBucketId,
  type GeneModel,
  type ImpactCategory,
  type VisualVariant,
} from './types.js';

const BaseHTMLElement: typeof HTMLElement =
  typeof HTMLElement !== 'undefined' ? HTMLElement : (class {} as unknown as typeof HTMLElement);

/**
 * Zero-dependency Web Component:
 *   <ozl-lollipop src="https://.../clinvar_chr17.vcf.ozl" start="41196312" end="41277500" wasm-url="/ozl_dec.wasm"></ozl-lollipop>
 */
export class OzlLollipopElement extends BaseHTMLElement {
  static observedAttributes = ['src', 'start', 'end', 'wasm-url'];
  private variants: VisualVariant[] = [];

  set data(opts: {
    variants: VisualVariant[];
    regionStart: number;
    regionEnd: number;
    selectedPos?: number | null;
    height?: number;
  }) {
    this.variants = opts.variants;
    renderVariantLollipop(this, {
      ...opts,
      onSelectVariant: (v) => {
        this.dispatchEvent(new CustomEvent('ozl-select-variant', { detail: v, bubbles: true }));
        this.dispatchEvent(new CustomEvent('variant-select', { detail: v, bubbles: true }));
      },
      onBrushRange: (start, end) => {
        this.dispatchEvent(new CustomEvent('ozl-brush-range', { detail: { start, end }, bubbles: true }));
      },
    });
  }

  connectedCallback(): void {
    if (this.getAttribute('src')) void this.load();
  }

  attributeChangedCallback(): void {
    if (this.isConnected && this.getAttribute('src')) void this.load();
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
          this.dispatchEvent(new CustomEvent('ozl-select-variant', { detail: v, bubbles: true }));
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

export class OzlExonTrackElement extends BaseHTMLElement {
  set data(opts: { gene: GeneModel; regionStart: number; regionEnd: number; height?: number }) {
    renderExonTrack(this, {
      ...opts,
      onSelectExon: (start, end, exonNumber) => {
        this.dispatchEvent(new CustomEvent('ozl-select-exon', { detail: { start, end, exonNumber }, bubbles: true }));
      },
    });
  }
}

export class OzlAfSpectrumElement extends BaseHTMLElement {
  private active: AfBucketId = 'all';
  set data(opts: { variants: VisualVariant[]; activeBucket: AfBucketId }) {
    this.active = opts.activeBucket;
    renderAfSpectrum(this, {
      variants: opts.variants,
      activeBucket: this.active,
      onSelectBucket: (b) => {
        this.active = b;
        this.dispatchEvent(new CustomEvent('ozl-select-bucket', { detail: b, bubbles: true }));
        this.dispatchEvent(new CustomEvent('af-filter', { detail: b, bubbles: true }));
      },
    });
  }
  setVariants(variants: VisualVariant[]): void {
    this.data = { variants, activeBucket: this.active };
  }
}

export class OzlConsequenceBarElement extends BaseHTMLElement {
  private active: ImpactCategory | 'all' = 'all';
  set data(opts: { variants: VisualVariant[]; activeCategory: ImpactCategory | 'all' }) {
    this.active = opts.activeCategory;
    renderConsequenceBar(this, {
      variants: opts.variants,
      activeCategory: this.active,
      onSelectCategory: (c) => {
        this.active = c;
        this.dispatchEvent(new CustomEvent('ozl-select-category', { detail: c, bubbles: true }));
        this.dispatchEvent(new CustomEvent('category-filter', { detail: c, bubbles: true }));
      },
    });
  }
  setVariants(variants: VisualVariant[]): void {
    this.data = { variants, activeCategory: this.active };
  }
}

export class OzlAncestryBarsElement extends BaseHTMLElement {
  set variant(v: VisualVariant) {
    renderAncestryComparison(this, v);
  }
  setVariant(v: VisualVariant): void {
    renderAncestryComparison(this, v);
  }
}

export class OzlGenotypeStripElement extends BaseHTMLElement {
  setGenotypes(contig: string, pos: number, gtStrings: string[], sampleNames: string[]): void {
    renderGenotypeCanvas(this, { contig, pos, gtStrings, sampleNames });
  }
}

export function registerOzlWidgets(): void {
  if (typeof customElements === 'undefined') return;
  if (!customElements.get('ozl-lollipop')) customElements.define('ozl-lollipop', OzlLollipopElement);
  if (!customElements.get('ozl-exon-track')) customElements.define('ozl-exon-track', OzlExonTrackElement);
  if (!customElements.get('ozl-af-spectrum')) customElements.define('ozl-af-spectrum', OzlAfSpectrumElement);
  if (!customElements.get('ozl-consequence-bar')) customElements.define('ozl-consequence-bar', OzlConsequenceBarElement);
  if (!customElements.get('ozl-ancestry-bars')) customElements.define('ozl-ancestry-bars', OzlAncestryBarsElement);
  if (!customElements.get('ozl-genotype-strip')) customElements.define('ozl-genotype-strip', OzlGenotypeStripElement);
}
