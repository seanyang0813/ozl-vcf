import { getBloomShardIndex, probeAllChunkBlooms, probeBloomShard } from './bloom.js';
import {
  coalesceCrossChunkRanges,
  decodeHotInfoStream,
  decodeStream0Pos,
  decodeStream0PosDeltaVarint,
  decodeStream1Alleles,
  decodeStream2QualFilter,
  decodeStream3Af,
  decodeStream4Ids,
  decodeStream6Info,
  decodeStream7GtExceptionsAndFormat,
  matchRsIdInField,
  reconstructVariantGtStrings,
  StreamReadItem,
  unpackGenotypeRow,
} from './streams.js';
import {
  BaseStreamName,
  ChunkIndexEntry,
  GenomicRegion,
  HotInfoColumnData,
  HotInfoFieldSpec,
  OzlVcfHeader,
  OzlVcfOpenOptions,
  PlannerTelemetry,
  QueryTelemetry,
  STREAM_NAME_TO_INDEX,
  StreamName,
  VariantColumnarBatch,
  VariantRecord,
} from './types.js';
import { getSharedDecoder, OzlWasmDecoder } from './wasm.js';

const MAGIC_V1 = 'OZLVCF01';
const MAGIC_V2 = 'OZLVCF02';
const MAGIC_V3 = 'OZLVCF03';
const MAGIC_V4 = 'OZLVCF04';
const FLAG_BLOOM_COMPRESSED = 1 << 0;
const textDecoder = new TextDecoder('utf-8');

function nowMs(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

function buildRangeHeaders(rangeValue: string, bearerToken?: string): Record<string, string> {
  // Always keep public requests strictly to a single CORS-safelisted Range GET header
  // (never HEAD, never multi-range, no Cache-Control/Pragma) for Hugging Face Xet & Safari compatibility.
  if (bearerToken) {
    return { Range: rangeValue, Authorization: `Bearer ${bearerToken}` };
  }
  return { Range: rangeValue };
}

/**
 * Resolves a mutable Hugging Face dataset URL (/resolve/main/...) to an immutable
 * 40-character commit SHA URL (/resolve/<sha>/...) for permanent peer-reviewed paper links.
 */
export async function resolveHuggingFaceCommitUrl(
  url: string,
  bearerToken?: string
): Promise<{ pinnedUrl: string; commitSha?: string; datasetRepo?: string; alreadyPinned: boolean }> {
  const m = /^https:\/\/huggingface\.co\/datasets\/([^/]+\/[^/]+)\/resolve\/([^/]+)\/(.+)$/.exec(url.trim());
  if (!m) return { pinnedUrl: url, alreadyPinned: false };
  const [, repo, rev, filePath] = m;
  if (/^[0-9a-f]{40}$/i.test(rev)) {
    return { pinnedUrl: url, commitSha: rev, datasetRepo: repo, alreadyPinned: true };
  }
  try {
    const headers: Record<string, string> = {};
    if (bearerToken) headers.Authorization = `Bearer ${bearerToken}`;
    const res = await fetch(`https://huggingface.co/api/datasets/${repo}/revision/${encodeURIComponent(rev)}`, { headers });
    if (!res.ok) return { pinnedUrl: url, datasetRepo: repo, alreadyPinned: false };
    const data = (await res.json()) as { sha?: string };
    if (data.sha && /^[0-9a-f]{40}$/i.test(data.sha)) {
      return {
        pinnedUrl: `https://huggingface.co/datasets/${repo}/resolve/${data.sha}/${filePath}`,
        commitSha: data.sha,
        datasetRepo: repo,
        alreadyPinned: false,
      };
    }
  } catch {
    // fallback to original URL if offline or blocked
  }
  return { pinnedUrl: url, datasetRepo: repo, alreadyPinned: false };
}

export class OzlVcfReader {
  readonly url: string;
  readonly version: 1 | 2 | 3 | 4;
  readonly header: OzlVcfHeader;
  readonly flags: number;
  readonly chunks: ChunkIndexEntry[];
  readonly fileSize: number;

  private readonly fetchFn: typeof globalThis.fetch;
  private readonly cacheMode: RequestCache;
  private readonly bearerToken?: string;
  private readonly decoder: OzlWasmDecoder;
  private readonly maxCachedFrames: number;
  private bloomRawV1: Uint8Array | null = null;
  private bloomShardCache = new Map<number, Uint8Array>();
  // LRU cache of decompressed stream frames keyed by `${chunkIndex}:${streamIndex}`
  private frameCache = new Map<string, Uint8Array>();

  private constructor(
    url: string,
    version: 1 | 2 | 3 | 4,
    header: OzlVcfHeader,
    flags: number,
    chunks: ChunkIndexEntry[],
    fileSize: number,
    fetchFn: typeof globalThis.fetch,
    cacheMode: RequestCache,
    decoder: OzlWasmDecoder,
    maxCachedFrames: number,
    bearerToken?: string
  ) {
    this.url = url;
    this.version = version;
    this.header = header;
    this.flags = flags;
    this.chunks = chunks;
    this.fileSize = fileSize;
    this.fetchFn = fetchFn;
    this.cacheMode = cacheMode;
    this.decoder = decoder;
    this.maxCachedFrames = maxCachedFrames;
    this.bearerToken = bearerToken;
  }

  /**
   * Opens a local .vcf.ozl File or Blob in the browser using Blob.slice() with zero upload.
   */
  static async openFile(
    file: Blob,
    options: OzlVcfOpenOptions = {}
  ): Promise<OzlVcfReader> {
    const total = file.size;
    const blobFetch: typeof globalThis.fetch = async (_input, init) => {
      const headers = new Headers(init?.headers);
      const rangeHdr = headers.get('range') ?? headers.get('Range');
      let start = 0;
      let end = total - 1;
      if (rangeHdr) {
        const m = /^bytes=(\d+)-(\d*)$/.exec(rangeHdr.trim());
        if (m) {
          start = parseInt(m[1], 10);
          end = m[2] ? Math.min(parseInt(m[2], 10), total - 1) : total - 1;
        }
      }
      const slice = file.slice(start, end + 1);
      const buf = await slice.arrayBuffer();
      return new Response(buf, {
        status: 206,
        headers: {
          'Content-Range': `bytes ${start}-${end}/${total}`,
          'Content-Length': String(buf.byteLength),
        },
      });
    };
    const fileName = 'name' in file && typeof (file as File).name === 'string'
      ? (file as File).name
      : 'local.vcf.ozl';
    return OzlVcfReader.open(`local://${fileName}`, { ...options, fetch: blobFetch });
  }

  static async open(
    url: string,
    options: OzlVcfOpenOptions = {}
  ): Promise<OzlVcfReader> {
    const fetchFn = options.fetch ?? globalThis.fetch.bind(globalThis);
    // Default to 'default' (not 'no-store') so public single-Range GETs never emit
    // non-safelisted Cache-Control/Pragma headers that break Hugging Face Xet CORS bridges.
    const cacheMode: RequestCache = options.cacheMode ?? 'default';
    const bearerToken = options.bearerToken?.trim() || undefined;
    const decoderPromise = getSharedDecoder(options.wasmUrl);

    const initRes = await fetchFn(url, {
      headers: buildRangeHeaders('bytes=0-65535', bearerToken),
      cache: cacheMode,
    });
    if (!initRes.ok && initRes.status !== 206) {
      throw new Error(`HTTP ${initRes.status} opening ${url}`);
    }
    let fileSize = 0;
    const contentRange = initRes.headers.get('content-range');
    if (contentRange) {
      const slash = contentRange.lastIndexOf('/');
      if (slash !== -1) {
        fileSize = parseInt(contentRange.slice(slash + 1), 10) || 0;
      }
    }
    const initBuf = new Uint8Array(await initRes.arrayBuffer());
    if (fileSize === 0) fileSize = initBuf.byteLength;

    if (initBuf.byteLength < 16) {
      throw new Error('File too small to be a valid .vcf.ozl container');
    }
    const magic = textDecoder.decode(initBuf.subarray(0, 8));
    if (magic !== MAGIC_V1 && magic !== MAGIC_V2 && magic !== MAGIC_V3 && magic !== MAGIC_V4) {
      throw new Error(`Invalid .vcf.ozl magic: "${magic}"`);
    }
    const dv = new DataView(initBuf.buffer, initBuf.byteOffset, 16);
    const version = dv.getUint16(8, true);
    if (version !== 1 && version !== 2 && version !== 3 && version !== 4) {
      throw new Error(`Unsupported .vcf.ozl version: ${version}`);
    }
    const flags = dv.getUint16(10, true);
    const headerLen = dv.getUint32(12, true);

    let headerBytes: Uint8Array;
    if (16 + headerLen <= initBuf.byteLength) {
      headerBytes = initBuf.subarray(16, 16 + headerLen);
    } else {
      const hdrRes = await fetchFn(url, {
        headers: buildRangeHeaders(`bytes=16-${16 + headerLen - 1}`, bearerToken),
        cache: cacheMode,
      });
      if (!hdrRes.ok && hdrRes.status !== 206) {
        throw new Error(`HTTP ${hdrRes.status} reading header of ${url}`);
      }
      headerBytes = new Uint8Array(await hdrRes.arrayBuffer());
    }

    const header = JSON.parse(textDecoder.decode(headerBytes)) as OzlVcfHeader;

    const idxStart = header.index_offset;
    const idxEnd = idxStart + header.index_len - 1;
    const idxRes = await fetchFn(url, {
      headers: buildRangeHeaders(`bytes=${idxStart}-${idxEnd}`, bearerToken),
      cache: cacheMode,
    });
    if (!idxRes.ok && idxRes.status !== 206) {
      throw new Error(`HTTP ${idxRes.status} reading chunk index of ${url}`);
    }
    const idxBuf = new Uint8Array(await idxRes.arrayBuffer());
    const idxView = new DataView(idxBuf.buffer, idxBuf.byteOffset, idxBuf.byteLength);

    const numStreams = header.num_streams ?? (version === 1 ? 6 : 8);
    const entryBytes = 12 + numStreams * 12;
    const chunks: ChunkIndexEntry[] = new Array(header.num_chunks);

    for (let i = 0; i < header.num_chunks; i++) {
      const base = i * entryBytes;
      const startPos = idxView.getUint32(base, true);
      const endPos = idxView.getUint32(base + 4, true);
      const numVariants = idxView.getUint32(base + 8, true);
      const streamOffsets = new Array<number>(numStreams);
      const streamLengths = new Array<number>(numStreams);
      for (let s = 0; s < numStreams; s++) {
        streamOffsets[s] = Number(idxView.getBigUint64(base + 12 + s * 8, true));
      }
      const lenBase = base + 12 + numStreams * 8;
      for (let s = 0; s < numStreams; s++) {
        streamLengths[s] = idxView.getUint32(lenBase + s * 4, true);
      }
      chunks[i] = {
        chunkIndex: i,
        startPos,
        endPos,
        numVariants,
        streamOffsets,
        streamLengths,
      };
    }

    const decoder = await decoderPromise;
    return new OzlVcfReader(
      url,
      version as 1 | 2 | 3 | 4,
      header,
      flags,
      chunks,
      fileSize,
      fetchFn,
      cacheMode,
      decoder,
      options.maxCachedChunks ?? 256,
      bearerToken
    );
  }

  private decodePos(frame: Uint8Array, numVariants: number): Uint32Array {
    if (this.version >= 4 || this.header.pos_encoding === 'zigzag_delta_varint') {
      return decodeStream0PosDeltaVarint(frame, numVariants);
    }
    return decodeStream0Pos(frame, numVariants);
  }

  clearCache(): void {
    this.frameCache.clear();
  }

  private cacheGet(chunkIndex: number, streamIndex: number): Uint8Array | undefined {
    const key = `${chunkIndex}:${streamIndex}`;
    const val = this.frameCache.get(key);
    if (val !== undefined) {
      this.frameCache.delete(key);
      this.frameCache.set(key, val);
    }
    return val;
  }

  private cacheSet(chunkIndex: number, streamIndex: number, val: Uint8Array): void {
    if (this.maxCachedFrames <= 0) return;
    const key = `${chunkIndex}:${streamIndex}`;
    if (this.frameCache.has(key)) this.frameCache.delete(key);
    this.frameCache.set(key, val);
    while (this.frameCache.size > this.maxCachedFrames) {
      const oldest = this.frameCache.keys().next().value;
      if (oldest !== undefined) this.frameCache.delete(oldest);
      else break;
    }
  }

  private async fetchRange(
    start: number,
    endExclusive: number,
    telemetry: QueryTelemetry
  ): Promise<Uint8Array> {
    // Safari + Hugging Face Xet CDN edges can return 403 on an exact full-file
    // Range: bytes=0-(fileSize-1) request. Split into two sub-ranges if that occurs.
    if (this.fileSize > 2 && start === 0 && endExclusive >= this.fileSize) {
      const mid = Math.floor(endExclusive / 2);
      const [a, b] = await Promise.all([
        this.fetchRange(0, mid, telemetry),
        this.fetchRange(mid, endExclusive, telemetry),
      ]);
      const combined = new Uint8Array(a.byteLength + b.byteLength);
      combined.set(a, 0);
      combined.set(b, a.byteLength);
      return combined;
    }

    const t0 = nowMs();
    // Always fetch this.url verbatim so S3/GCS/R2 presigned query parameters
    // (X-Amz-Signature, X-Goog-Signature, etc.) remain untouched.
    const res = await this.fetchFn(this.url, {
      headers: buildRangeHeaders(`bytes=${start}-${endExclusive - 1}`, this.bearerToken),
      cache: this.cacheMode,
    });
    if (!res.ok && res.status !== 206) {
      throw new Error(`HTTP ${res.status} fetching range ${start}-${endExclusive - 1}`);
    }
    let buf = new Uint8Array(await res.arrayBuffer());
    const expectedLen = endExclusive - start;
    if (res.status === 200 && buf.byteLength > expectedLen && start + expectedLen <= buf.byteLength) {
      buf = buf.subarray(start, endExclusive);
    }
    telemetry.fetchMs += nowMs() - t0;
    telemetry.httpRequests += 1;
    telemetry.bytesTransferred += buf.byteLength;
    return buf;
  }

  /**
   * Core Query Planner primitive:
   * Deduplicates (chunk, stream) reads, checks LRU cache, coalesces adjacent/near-adjacent
   * spans ACROSS CHUNKS (1 Range request for multi-Mb scans in v0.2 section-major layout!),
   * fetches with bounded concurrency (6), and decompresses frames in WASM.
   */
  private async fetchStreamsPlanned(
    chunkIndices: number[],
    streamIndices: number[],
    telemetry: QueryTelemetry,
    options?: { bypassCache?: boolean; maxGapBytes?: number }
  ): Promise<{
    frames: Map<string, Uint8Array>;
    cacheHits: number;
    coalescedRequests: number;
  }> {
    const bypass = options?.bypassCache ?? false;
    const maxGapBytes = options?.maxGapBytes ?? 16384;
    const frames = new Map<string, Uint8Array>();
    const missing: StreamReadItem[] = [];
    let cacheHits = 0;

    const uniqueChunks = Array.from(new Set(chunkIndices)).sort((a, b) => a - b);
    const uniqueStreams = Array.from(new Set(streamIndices)).sort((a, b) => a - b);

    for (const cIdx of uniqueChunks) {
      const chunk = this.chunks[cIdx];
      for (const sIdx of uniqueStreams) {
        if (sIdx >= chunk.streamLengths.length) continue;
        const len = chunk.streamLengths[sIdx];
        const key = `${cIdx}:${sIdx}`;
        if (len === 0) {
          frames.set(key, new Uint8Array(0));
          continue;
        }
        if (!bypass) {
          const cached = this.cacheGet(cIdx, sIdx);
          if (cached !== undefined) {
            frames.set(key, cached);
            cacheHits++;
            continue;
          }
        }
        missing.push({
          chunkIndex: cIdx,
          streamIndex: sIdx,
          offset: chunk.streamOffsets[sIdx],
          length: len,
        });
      }
    }

    if (missing.length === 0) {
      return { frames, cacheHits, coalescedRequests: 0 };
    }

    const coalesced = coalesceCrossChunkRanges(missing, maxGapBytes);
    const tFetchWall0 = nowMs();
    const buffers = new Array<Uint8Array>(coalesced.length);
    let nextIdx = 0;
    const concurrency = Math.min(6, coalesced.length);
    await Promise.all(
      Array.from({ length: concurrency }, async () => {
        while (true) {
          const idx = nextIdx++;
          if (idx >= coalesced.length) break;
          const r = coalesced[idx];
          const localTel: QueryTelemetry = {
            bytesTransferred: 0,
            httpRequests: 0,
            fetchMs: 0,
            decodeMs: 0,
          };
          buffers[idx] = await this.fetchRange(r.start, r.end, localTel);
          telemetry.bytesTransferred += localTel.bytesTransferred;
          telemetry.httpRequests += localTel.httpRequests;
        }
      })
    );
    telemetry.fetchMs += nowMs() - tFetchWall0;

    const tDec0 = nowMs();
    for (let i = 0; i < coalesced.length; i++) {
      const range = coalesced[i];
      const buf = buffers[i];
      for (const item of range.items) {
        const relOff = item.offset - range.start;
        const dec = this.decoder.decompressFrame(
          buf.subarray(relOff, relOff + item.length)
        );
        const key = `${item.chunkIndex}:${item.streamIndex}`;
        frames.set(key, dec);
        if (!bypass) {
          this.cacheSet(item.chunkIndex, item.streamIndex, dec);
        }
      }
    }
    telemetry.decodeMs += nowMs() - tDec0;

    return { frames, cacheHits, coalescedRequests: coalesced.length };
  }

  private findOverlappingChunks(start: number, end: number): ChunkIndexEntry[] {
    const n = this.chunks.length;
    if (n === 0 || end < start) return [];

    let lo = 0;
    let hi = n;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.chunks[mid].endPos < start) lo = mid + 1;
      else hi = mid;
    }

    const result: ChunkIndexEntry[] = [];
    for (let i = lo; i < n; i++) {
      if (this.chunks[i].startPos > end) break;
      result.push(this.chunks[i]);
    }
    return result;
  }

  async queryRegion(
    start: number,
    end: number,
    streams: StreamName[] = ['pos', 'alleles', 'qual', 'af'],
    options?: { bypassCache?: boolean; exactGtStrings?: boolean }
  ): Promise<{ variants: VariantColumnarBatch; telemetry: QueryTelemetry }> {
    const { variants, telemetry } = await this.queryRegions(
      [{ start, end }],
      streams,
      options
    );
    return { variants, telemetry };
  }

  /**
   * Multi-Region Query Planner:
   * Accepts N genomic regions (e.g. 100 exons/genes), deduplicates overlapping chunks,
   * coalesces adjacent byte spans across chunks, reuses cached frames, and returns
   * sorted variants matching any region.
   */
  async queryRegions(
    regions: GenomicRegion[],
    streams: StreamName[] = ['pos', 'alleles', 'qual', 'af'],
    options?: { bypassCache?: boolean; exactGtStrings?: boolean }
  ): Promise<{ variants: VariantColumnarBatch; telemetry: PlannerTelemetry }> {
    const telemetry: PlannerTelemetry = {
      bytesTransferred: 0,
      httpRequests: 0,
      fetchMs: 0,
      decodeMs: 0,
      regionsRequested: regions.length,
      uniqueChunks: 0,
      coalescedRequests: 0,
      cacheHits: 0,
    };

    if (regions.length === 0) {
      return {
        variants: { contig: this.header.contig, count: 0, pos: new Uint32Array(0) },
        telemetry,
      };
    }

    // Merge overlapping/adjacent query intervals so each variant is emitted once in order
    const sortedRegions = regions
      .filter((r) => r.end >= r.start)
      .sort((a, b) => a.start - b.start);
    const mergedRegions: GenomicRegion[] = [];
    for (const r of sortedRegions) {
      const prev = mergedRegions[mergedRegions.length - 1];
      if (prev && r.start <= prev.end + 1) {
        if (r.end > prev.end) prev.end = r.end;
      } else {
        mergedRegions.push({ start: r.start, end: r.end });
      }
    }

    // Map each overlapping chunk to the list of sub-regions that touch it
    const chunkToRegions = new Map<number, GenomicRegion[]>();
    for (const reg of mergedRegions) {
      const overlapping = this.findOverlappingChunks(reg.start, reg.end);
      for (const ch of overlapping) {
        let list = chunkToRegions.get(ch.chunkIndex);
        if (!list) {
          list = [];
          chunkToRegions.set(ch.chunkIndex, list);
        }
        list.push(reg);
      }
    }

    const uniqueChunkIndices = Array.from(chunkToRegions.keys()).sort((a, b) => a - b);
    telemetry.uniqueChunks = uniqueChunkIndices.length;

    if (uniqueChunkIndices.length === 0) {
      return {
        variants: { contig: this.header.contig, count: 0, pos: new Uint32Array(0) },
        telemetry,
      };
    }

    const reqSet = new Set<StreamName>(streams);
    reqSet.add('pos');
    const wantGt = reqSet.has('gt') && this.header.num_samples > 0;
    const wantExactGt = wantGt && (options?.exactGtStrings ?? false) && this.version >= 2;
    if (wantExactGt) {
      reqSet.add('gt_exc');
    }

    const availableHotFields = this.header.hot_info_fields ?? [];
    const requestedHotFields: HotInfoFieldSpec[] = [];
    const seenHotIdx = new Set<number>();
    const streamIndicesSet = new Set<number>();
    const maxBaseStreams = this.version >= 2 ? 8 : 6;

    for (const s of reqSet) {
      if (s === 'hot_info') {
        for (const f of availableHotFields) {
          if (!seenHotIdx.has(f.stream_index)) {
            seenHotIdx.add(f.stream_index);
            requestedHotFields.push(f);
            streamIndicesSet.add(f.stream_index);
          }
        }
      } else if (s.startsWith('info:')) {
        const key = s.slice(5);
        const f = availableHotFields.find((hf) => hf.name === key);
        if (f && !seenHotIdx.has(f.stream_index)) {
          seenHotIdx.add(f.stream_index);
          requestedHotFields.push(f);
          streamIndicesSet.add(f.stream_index);
        }
      } else {
        const idx = STREAM_NAME_TO_INDEX[s as BaseStreamName];
        if (idx !== undefined && idx < maxBaseStreams) {
          if ((idx === 5 || idx === 7) && this.header.num_samples === 0) continue;
          streamIndicesSet.add(idx);
        }
      }
    }
    const streamIndices = Array.from(streamIndicesSet).sort((a, b) => a - b);

    const planned = await this.fetchStreamsPlanned(uniqueChunkIndices, streamIndices, telemetry, {
      bypassCache: options?.bypassCache,
      maxGapBytes: 16384,
    });
    telemetry.cacheHits = planned.cacheHits;
    telemetry.coalescedRequests = planned.coalescedRequests;

    const tDec0 = nowMs();
    const posOut: number[] = [];
    const refOut: string[] = [];
    const altOut: string[] = [];
    const acOut: number[] = [];
    const qualOut: number[] = [];
    const filterPassOut: number[] = [];
    const filterOut: string[] = [];
    const afOut: number[] = [];
    const idOut: string[] = [];
    const infoOut: string[] = [];
    const gtPackedSlices: Uint8Array[] = [];
    const gtStringsOut: string[][] = [];
    const formatOut: string[] = [];
    const extraFormatOut: string[] = [];

    const hotNumOut = new Map<string, number[]>();
    const hotStrOut = new Map<string, string[]>();
    for (const f of requestedHotFields) {
      if (f.type === 'str') hotStrOut.set(f.name, []);
      else hotNumOut.set(f.name, []);
    }

    const wantAlleles = reqSet.has('alleles');
    const wantQual = reqSet.has('qual');
    const wantAf = reqSet.has('af');
    const wantId = reqSet.has('id');
    const wantInfo = reqSet.has('info') && this.version >= 2;
    const gtRowBytes = this.header.gt_row_bytes;

    for (const cIdx of uniqueChunkIndices) {
      const chunk = this.chunks[cIdx];
      const positions = this.decodePos(planned.frames.get(`${cIdx}:0`)!, chunk.numVariants);
      const regs = chunkToRegions.get(cIdx)!;

      // Collect matching variant index spans within this chunk
      const spans: Array<[number, number]> = [];
      for (const reg of regs) {
        let lo = 0;
        let hi = chunk.numVariants;
        while (lo < hi) {
          const mid = (lo + hi) >>> 1;
          if (positions[mid] < reg.start) lo = mid + 1;
          else hi = mid;
        }
        let hiIdx = lo;
        hi = chunk.numVariants;
        while (hiIdx < hi) {
          const mid = (hiIdx + hi) >>> 1;
          if (positions[mid] <= reg.end) hiIdx = mid + 1;
          else hi = mid;
        }
        if (hiIdx > lo) spans.push([lo, hiIdx]);
      }
      if (spans.length === 0) continue;

      const alleles = wantAlleles
        ? decodeStream1Alleles(planned.frames.get(`${cIdx}:1`)!, chunk.numVariants)
        : null;
      const qf = wantQual
        ? decodeStream2QualFilter(
            planned.frames.get(`${cIdx}:2`)!,
            chunk.numVariants,
            this.header.filter_vocab
          )
        : null;
      const afs = wantAf
        ? decodeStream3Af(planned.frames.get(`${cIdx}:3`)!, chunk.numVariants)
        : null;
      const ids = wantId
        ? decodeStream4Ids(planned.frames.get(`${cIdx}:4`)!, chunk.numVariants)
        : null;
      const infos = wantInfo
        ? decodeStream6Info(planned.frames.get(`${cIdx}:6`)!, chunk.numVariants)
        : null;
      const gtPacked = wantGt ? planned.frames.get(`${cIdx}:5`)! : null;
      const s7 = wantExactGt
        ? decodeStream7GtExceptionsAndFormat(
            planned.frames.get(`${cIdx}:7`) ?? new Uint8Array(0),
            chunk.numVariants,
            this.header.num_samples
          )
        : null;

      const decodedHot = requestedHotFields.map((f) => ({
        spec: f,
        data: decodeHotInfoStream(
          planned.frames.get(`${cIdx}:${f.stream_index}`) ?? new Uint8Array(0),
          chunk.numVariants,
          f.type
        ),
      }));

      for (const [lo, hi] of spans) {
        for (let i = lo; i < hi; i++) {
          posOut.push(positions[i]);
          if (alleles) {
            refOut.push(alleles.ref[i]);
            altOut.push(alleles.alt[i]);
            acOut.push(alleles.alleleCount[i]);
          }
          if (qf) {
            qualOut.push(qf.qual[i]);
            filterPassOut.push(qf.filterPass[i]);
            filterOut.push(qf.filter[i]);
          }
          if (afs) afOut.push(afs[i]);
          if (ids) idOut.push(ids[i]);
          if (infos) infoOut.push(infos[i]);
          for (let h = 0; h < decodedHot.length; h++) {
            const { spec, data } = decodedHot[h];
            if (spec.type === 'str') {
              hotStrOut.get(spec.name)!.push((data as string[])[i]);
            } else {
              hotNumOut.get(spec.name)!.push((data as Uint32Array | Float32Array | Uint8Array)[i]);
            }
          }
          if (wantExactGt && gtPacked && s7) {
            const row = gtPacked.subarray(i * gtRowBytes, (i + 1) * gtRowBytes);
            gtStringsOut.push(
              reconstructVariantGtStrings(
                row,
                this.header.num_samples,
                s7.defaultUnphased,
                s7.exceptionsByVariant.get(i)
              )
            );
            formatOut.push(s7.format ? s7.format[i] : 'GT');
            extraFormatOut.push(s7.extraFormat ? s7.extraFormat[i] : '');
          }
        }
        if (gtPacked) {
          gtPackedSlices.push(gtPacked.subarray(lo * gtRowBytes, hi * gtRowBytes));
        }
      }
    }

    const totalCount = posOut.length;
    const batch: VariantColumnarBatch = {
      contig: this.header.contig,
      count: totalCount,
      pos: Uint32Array.from(posOut),
    };
    if (wantAlleles) {
      batch.ref = refOut;
      batch.alt = altOut;
      batch.alleleCount = Uint8Array.from(acOut);
    }
    if (wantQual) {
      batch.qual = Float32Array.from(qualOut);
      batch.filterPass = Uint8Array.from(filterPassOut);
      batch.filter = filterOut;
    }
    if (wantAf) batch.af = Float32Array.from(afOut);
    if (wantId) batch.id = idOut;
    if (wantInfo) batch.info = infoOut;
    if (requestedHotFields.length > 0) {
      const hotInfo: Record<string, HotInfoColumnData> = {};
      for (const f of requestedHotFields) {
        if (f.type === 'str') {
          hotInfo[f.name] = hotStrOut.get(f.name)!;
        } else if (f.type === 'u32') {
          hotInfo[f.name] = Uint32Array.from(hotNumOut.get(f.name)!);
        } else if (f.type === 'f32') {
          hotInfo[f.name] = Float32Array.from(hotNumOut.get(f.name)!);
        } else {
          hotInfo[f.name] = Uint8Array.from(hotNumOut.get(f.name)!);
        }
      }
      batch.hotInfo = hotInfo;
    }
    if (wantGt) {
      const totalBytes = totalCount * gtRowBytes;
      const gtPacked = new Uint8Array(totalBytes);
      let off = 0;
      for (const sl of gtPackedSlices) {
        gtPacked.set(sl, off);
        off += sl.length;
      }
      batch.gtPacked = gtPacked;
    }
    if (wantExactGt) {
      batch.gtStrings = gtStringsOut;
      batch.format = formatOut;
      batch.extraFormat = extraFormatOut;
    }

    telemetry.decodeMs += nowMs() - tDec0;
    return { variants: batch, telemetry };
  }

  private async probeCandidates(
    rsid: string,
    telemetry: QueryTelemetry
  ): Promise<number[]> {
    if (this.version >= 2 && this.header.bloom_shards && this.header.bloom_shard_offsets) {
      const shardIdx = getBloomShardIndex(rsid, this.header.bloom_shards);
      let shardRaw = this.bloomShardCache.get(shardIdx);
      if (!shardRaw) {
        const off = this.header.bloom_shard_offsets[shardIdx];
        const len = this.header.bloom_shard_lengths![shardIdx];
        const comp = await this.fetchRange(off, off + len, telemetry);
        const t0 = nowMs();
        shardRaw =
          (this.flags & FLAG_BLOOM_COMPRESSED) !== 0
            ? this.decoder.decompressFrame(comp)
            : comp;
        telemetry.decodeMs += nowMs() - t0;
        this.bloomShardCache.set(shardIdx, shardRaw);
      }
      const tProbe0 = nowMs();
      const cands = probeBloomShard(
        shardRaw,
        this.header.num_chunks,
        this.header.bloom_shards,
        this.header.bloom_blocks_per_chunk_per_shard ?? 1,
        rsid
      );
      telemetry.decodeMs += nowMs() - tProbe0;
      return cands;
    }

    // v0.1 fallback
    if (!this.bloomRawV1) {
      const off = this.header.bloom_offset ?? 0;
      const len = this.header.bloom_len ?? 0;
      const rawOrComp = await this.fetchRange(off, off + len, telemetry);
      const t0 = nowMs();
      this.bloomRawV1 =
        (this.flags & FLAG_BLOOM_COMPRESSED) !== 0
          ? this.decoder.decompressFrame(rawOrComp)
          : rawOrComp;
      telemetry.decodeMs += nowMs() - t0;
    }
    const tProbe0 = nowMs();
    const cands = probeAllChunkBlooms(
      this.bloomRawV1,
      this.header.num_chunks,
      this.header.bloom_blocks_per_chunk ?? 1,
      rsid
    );
    telemetry.decodeMs += nowMs() - tProbe0;
    return cands;
  }

  async searchRsId(
    rsid: string,
    options?: { bypassCache?: boolean }
  ): Promise<{ variant: VariantRecord | null; telemetry: QueryTelemetry }> {
    const telemetry: QueryTelemetry = {
      bytesTransferred: 0,
      httpRequests: 0,
      fetchMs: 0,
      decodeMs: 0,
    };

    const candidates = await this.probeCandidates(rsid, telemetry);
    if (candidates.length === 0) {
      return { variant: null, telemetry };
    }

    // Fetch Stream 4 (ID) for candidate chunks (coalesced if adjacent)
    const idPlanned = await this.fetchStreamsPlanned(candidates, [4], telemetry, {
      bypassCache: options?.bypassCache,
      maxGapBytes: 0,
    });

    let matchedChunk: ChunkIndexEntry | null = null;
    let matchedIdx = -1;
    let matchedIdStr = '';

    const tScan0 = nowMs();
    for (const cIdx of candidates) {
      const chunk = this.chunks[cIdx];
      const ids = decodeStream4Ids(idPlanned.frames.get(`${cIdx}:4`)!, chunk.numVariants);
      for (let i = 0; i < ids.length; i++) {
        if (matchRsIdInField(ids[i], rsid)) {
          matchedChunk = chunk;
          matchedIdx = i;
          matchedIdStr = ids[i];
          break;
        }
      }
      if (matchedChunk) break;
    }
    telemetry.decodeMs += nowMs() - tScan0;

    if (!matchedChunk || matchedIdx === -1) {
      return { variant: null, telemetry };
    }

    // Fetch Section A (Streams 0..3) in 1 coalesced Range request for the matched chunk
    const sitePlanned = await this.fetchStreamsPlanned([matchedChunk.chunkIndex], [0, 1, 2, 3], telemetry, {
      bypassCache: options?.bypassCache,
      maxGapBytes: 16384,
    });

    const tParse0 = nowMs();
    const cIdx = matchedChunk.chunkIndex;
    const posArr = this.decodePos(sitePlanned.frames.get(`${cIdx}:0`)!, matchedChunk.numVariants);
    const alleles = decodeStream1Alleles(sitePlanned.frames.get(`${cIdx}:1`)!, matchedChunk.numVariants);
    const qf = decodeStream2QualFilter(
      sitePlanned.frames.get(`${cIdx}:2`)!,
      matchedChunk.numVariants,
      this.header.filter_vocab
    );
    const afArr = decodeStream3Af(sitePlanned.frames.get(`${cIdx}:3`)!, matchedChunk.numVariants);
    telemetry.decodeMs += nowMs() - tParse0;

    return {
      variant: {
        contig: this.header.contig,
        pos: posArr[matchedIdx],
        id: matchedIdStr,
        ref: alleles.ref[matchedIdx],
        alt: alleles.alt[matchedIdx],
        alleleCount: alleles.alleleCount[matchedIdx],
        qual: qf.qual[matchedIdx],
        filterPass: qf.filterPass[matchedIdx] === 1,
        filter: qf.filter[matchedIdx],
        af: afArr[matchedIdx],
      },
      telemetry,
    };
  }

  async getGenotypes(
    pos: number,
    options?: { bypassCache?: boolean }
  ): Promise<{
    gt: Uint8Array;
    gtStrings?: string[];
    format?: string;
    extraFormat?: string;
    telemetry: QueryTelemetry;
  }> {
    const telemetry: QueryTelemetry = {
      bytesTransferred: 0,
      httpRequests: 0,
      fetchMs: 0,
      decodeMs: 0,
    };

    if (this.header.num_samples === 0) {
      return { gt: new Uint8Array(0), telemetry };
    }

    const overlapping = this.findOverlappingChunks(pos, pos);
    if (overlapping.length === 0) {
      return { gt: new Uint8Array(0), telemetry };
    }

    const gtRowBytes = this.header.gt_row_bytes;
    const streamsToFetch = this.version >= 2 ? [0, 5, 7] : [0, 5];

    for (const chunk of overlapping) {
      const planned = await this.fetchStreamsPlanned([chunk.chunkIndex], streamsToFetch, telemetry, {
        bypassCache: options?.bypassCache,
        maxGapBytes: 16384,
      });

      const t0 = nowMs();
      const positions = this.decodePos(planned.frames.get(`${chunk.chunkIndex}:0`)!, chunk.numVariants);
      let lo = 0;
      let hi = chunk.numVariants - 1;
      let found = -1;
      while (lo <= hi) {
        const mid = (lo + hi) >>> 1;
        if (positions[mid] === pos) {
          found = mid;
          break;
        } else if (positions[mid] < pos) {
          lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      }

      if (found !== -1) {
        const gtPacked = planned.frames.get(`${chunk.chunkIndex}:5`)!;
        const row = gtPacked.subarray(found * gtRowBytes, (found + 1) * gtRowBytes);
        const unpacked = unpackGenotypeRow(row, this.header.num_samples);
        let gtStrings: string[] | undefined;
        let format: string | undefined;
        let extraFormat: string | undefined;

        if (this.version >= 2) {
          const s7Raw = planned.frames.get(`${chunk.chunkIndex}:7`) ?? new Uint8Array(0);
          const s7 = decodeStream7GtExceptionsAndFormat(s7Raw, chunk.numVariants, this.header.num_samples);
          gtStrings = reconstructVariantGtStrings(
            row,
            this.header.num_samples,
            s7.defaultUnphased,
            s7.exceptionsByVariant.get(found)
          );
          format = s7.format ? s7.format[found] : 'GT';
          extraFormat = s7.extraFormat ? s7.extraFormat[found] : '';
        }

        telemetry.decodeMs += nowMs() - t0;
        return { gt: unpacked, gtStrings, format, extraFormat, telemetry };
      }
      telemetry.decodeMs += nowMs() - t0;
    }

    return { gt: new Uint8Array(0), telemetry };
  }
}
