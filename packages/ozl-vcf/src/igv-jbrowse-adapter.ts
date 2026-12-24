import { OzlVcfReader } from './reader.js';

/**
 * 36-line IGV.js & JBrowse 2 custom track adapter for .vcf.ozl files on S3/R2.
 * Fetches only Streams 0..3 while panning; lazily fetches Stream 5 on click.
 */
export function createOzlVcfTrackAdapter(url: string) {
  let readerPromise: Promise<OzlVcfReader> | null = null;
  const getReader = () => (readerPromise ??= OzlVcfReader.open(url));

  return {
    // IGV.js custom featureSource interface
    async getFeatures({ start, end }: { chr: string; start: number; end: number }) {
      const reader = await getReader();
      const { variants } = await reader.queryRegion(start, end, ['pos', 'alleles', 'qual', 'af']);
      return Array.from({ length: variants.count }, (_, i) => ({
        chr: variants.contig,
        start: variants.pos[i] - 1,
        end: variants.pos[i] - 1 + (variants.ref?.[i]?.length ?? 1),
        name: `${variants.ref?.[i]}>${variants.alt?.[i]} (AF=${variants.af?.[i]?.toFixed(4)})`,
        ref: variants.ref?.[i],
        alt: variants.alt?.[i],
        af: variants.af?.[i],
        qual: variants.qual?.[i],
      }));
    },

    // JBrowse 2 BaseFeatureDataAdapter compatible helper
    async getFeaturesAsArray(region: { refName: string; start: number; end: number }) {
      return this.getFeatures({ chr: region.refName, start: region.start + 1, end: region.end });
    },

    // Lazy genotype inspection on variant click (Stream 5 only)
    async getVariantGenotypes(pos: number) {
      const reader = await getReader();
      return reader.getGenotypes(pos);
    },
  };
}
