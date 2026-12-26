import { OzlVcfReader } from './reader.js';
import type { OzlVcfOpenOptions, StreamName } from './types.js';

/**
 * Drop-in IGV.js & JBrowse 2 custom track adapter for .vcf.ozl (OZLVCF02 / OZLVCF03).
 * Streams only Section A (+ optional Section A2 Hot INFO) on pan; lazy-loads GT or Cold INFO on click.
 */
export function createOzlVcfTrackAdapter(
  url: string,
  options?: OzlVcfOpenOptions & { includeHotInfo?: boolean }
) {
  let readerPromise: Promise<OzlVcfReader> | null = null;
  const getReader = () => (readerPromise ??= OzlVcfReader.open(url, options));

  return {
    // IGV.js custom featureSource interface
    async getFeatures({ chr, start, end }: { chr: string; start: number; end: number }) {
      const reader = await getReader();
      const cleanReq = chr.replace(/^chr/i, '');
      const cleanContig = reader.header.contig.replace(/^chr/i, '');
      if (cleanReq !== cleanContig) return [];

      const streams: StreamName[] = ['pos', 'alleles', 'qual', 'af'];
      if ((options?.includeHotInfo ?? true) && reader.header.hot_info_fields?.length) {
        streams.push('hot_info');
      }

      const { variants } = await reader.queryRegion(start, end, streams);
      const clnsig = variants.hotInfo?.CLNSIG as string[] | undefined;
      const vep = variants.hotInfo?.vep_summary as string[] | undefined;

      return Array.from({ length: variants.count }, (_, i) => {
        const sig = clnsig?.[i] ?? '';
        const vepStr = vep?.[i] ?? '';
        const color =
          /Pathogenic/i.test(sig) || /\|HIGH\|/i.test(vepStr)
            ? '#dc2626'
            : /\|MODERATE\|/i.test(vepStr)
            ? '#d97706'
            : /Benign/i.test(sig) || /\|LOW\|/i.test(vepStr)
            ? '#16a34a'
            : '#2563eb';
        return {
          chr: variants.contig,
          start: variants.pos[i] - 1,
          end: variants.pos[i] - 1 + (variants.ref?.[i]?.length ?? 1),
          name: `${variants.ref?.[i]}>${variants.alt?.[i]}${sig ? ` · ${sig}` : vepStr ? ` · ${vepStr}` : ` (AF=${variants.af?.[i]?.toFixed(4)})`}`,
          ref: variants.ref?.[i],
          alt: variants.alt?.[i],
          af: variants.af?.[i],
          qual: variants.qual?.[i],
          color,
        };
      });
    },

    // JBrowse 2 BaseFeatureDataAdapter compatible helper
    async getFeaturesAsArray(region: { refName: string; start: number; end: number }) {
      return this.getFeatures({ chr: region.refName, start: region.start + 1, end: region.end });
    },

    // Lazy genotype inspection on variant click (Streams 5 & 7)
    async getVariantGenotypes(pos: number) {
      const reader = await getReader();
      return reader.getGenotypes(pos);
    },
  };
}
