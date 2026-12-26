export type BaseStreamName = 'pos' | 'alleles' | 'qual' | 'af' | 'id' | 'gt' | 'info' | 'gt_exc';
export type StreamName = BaseStreamName | 'hot_info' | `info:${string}`;

export type HotInfoFieldType = 'u32' | 'f32' | 'flag' | 'str';

export interface HotInfoFieldSpec {
  name: string;
  type: HotInfoFieldType;
  stream_index: number;
}

export const STREAM_NAME_TO_INDEX: Record<BaseStreamName, number> = {
  pos: 0,
  alleles: 1,
  qual: 2,
  af: 3,
  id: 4,
  gt: 5,
  info: 6,
  gt_exc: 7,
};

export interface OzlVcfHeader {
  version?: number;
  layout?: 'chunk-major' | 'section-major';
  codec?: 'zstd' | 'openzl';
  pos_encoding?: 'u32' | 'zigzag_delta_varint';
  num_streams?: number;
  contig: string;
  num_samples: number;
  sample_names: string[];
  filter_vocab?: string[];
  hot_info_fields?: HotInfoFieldSpec[];
  chunk_variants: number;
  num_chunks: number;
  has_info?: boolean;
  index_offset: number;
  index_len: number;
  // v0.1 single Bloom block
  bloom_offset?: number;
  bloom_len?: number;
  bloom_blocks_per_chunk?: number;
  // v0.2/v0.3 sharded Bloom blocks
  bloom_shards?: number;
  bloom_blocks_per_chunk_per_shard?: number;
  bloom_shard_offsets?: number[];
  bloom_shard_lengths?: number[];
  gt_row_bytes: number;
  vcf_meta_lines_count?: number;
}

export interface ChunkIndexEntry {
  chunkIndex: number;
  startPos: number;
  endPos: number;
  numVariants: number;
  streamOffsets: number[];
  streamLengths: number[];
}

export interface QueryTelemetry {
  bytesTransferred: number;
  httpRequests: number;
  fetchMs: number;
  decodeMs: number;
}

export interface PlannerTelemetry extends QueryTelemetry {
  regionsRequested: number;
  uniqueChunks: number;
  coalescedRequests: number;
  cacheHits: number;
}

export type HotInfoColumnData = Uint32Array | Float32Array | Uint8Array | string[];

export interface VariantColumnarBatch {
  contig: string;
  count: number;
  pos: Uint32Array;
  ref?: string[];
  alt?: string[];
  alleleCount?: Uint8Array;
  qual?: Float32Array;
  filterPass?: Uint8Array;
  filter?: string[];
  af?: Float32Array;
  id?: string[];
  info?: string[];
  /** Named Hot INFO typed columnar arrays (OZLVCF03 Section A2) */
  hotInfo?: Record<string, HotInfoColumnData>;
  /** Packed 2-bit genotype bytes (count * gt_row_bytes) when 'gt' requested */
  gtPacked?: Uint8Array;
  /** Exact reconstructed VCF GT strings per variant [variantIdx][sampleIdx] when exact GT decoded */
  gtStrings?: string[][];
  /** Exact FORMAT string per variant (e.g. "GT" or "GT:AD:DP:GQ:PL") */
  format?: string[];
  /** Per-variant tab-joined extra FORMAT sample subfields when FORMAT != "GT" */
  extraFormat?: string[];
}

export interface VariantRecord {
  contig: string;
  pos: number;
  id: string;
  ref: string;
  alt: string;
  alleleCount: number;
  qual: number;
  filterPass: boolean;
  filter: string;
  af: number;
  info?: string;
}

export interface GenomicRegion {
  start: number;
  end: number;
}

export interface OzlVcfOpenOptions {
  fetch?: typeof globalThis.fetch;
  wasmUrl?: string;
  cacheMode?: RequestCache;
  maxCachedChunks?: number;
  /** Optional scoped read-only Bearer token (e.g. private Hugging Face reviewer link via #hfToken=...). */
  bearerToken?: string;
}
