import { murmur3_32 } from './bloom.js';
import { openVcfByteStream } from './bgzf.js';
import { HotInfoFieldSpec, HotInfoFieldType } from './types.js';

const textEncoder = new TextEncoder();

const BLOOM_SALT = new Uint32Array([
  0x47b6137b, 0x44974d91, 0x8824ad5b, 0xa2b7289d,
  0x705495c7, 0x2df1424b, 0x9efc4947, 0x5c6bfb31,
]);

const KNOWN_HOT_INFO_TYPES: Record<string, HotInfoFieldType> = {
  AC: 'u32',
  AN: 'u32',
  nhomalt: 'u32',
  CLNSIG: 'str',
  CLNREVSTAT: 'str',
  CLNDN: 'str',
  GENEINFO: 'str',
  CLNVC: 'str',
  MC: 'str',
  vep_summary: 'str',
  grpmax: 'str',
  fafmax_faf95_max: 'f32',
  AF_afr: 'f32',
  AF_amr: 'f32',
  AF_eas: 'f32',
  AF_nfe: 'f32',
  AF_sas: 'f32',
  AF_ESP: 'f32',
  AF_EXAC: 'f32',
  AF_TGP: 'f32',
  AM: 'f32',
  AMC: 'str',
  PROTVAR: 'str',
};

class ByteWriter {
  private buf: Uint8Array;
  private len = 0;

  constructor(initialCap = 4096) {
    this.buf = new Uint8Array(initialCap);
  }

  private ensure(extra: number): void {
    if (this.len + extra <= this.buf.length) return;
    let next = this.buf.length * 2;
    while (next < this.len + extra) next *= 2;
    const nbuf = new Uint8Array(next);
    nbuf.set(this.buf.subarray(0, this.len), 0);
    this.buf = nbuf;
  }

  pushByte(b: number): void {
    this.ensure(1);
    this.buf[this.len++] = b & 0xff;
  }

  pushBytes(src: Uint8Array): void {
    if (src.byteLength === 0) return;
    this.ensure(src.byteLength);
    this.buf.set(src, this.len);
    this.len += src.byteLength;
  }

  pushU16(v: number): void {
    this.ensure(2);
    this.buf[this.len++] = v & 0xff;
    this.buf[this.len++] = (v >>> 8) & 0xff;
  }

  pushU32(v: number): void {
    this.ensure(4);
    this.buf[this.len++] = v & 0xff;
    this.buf[this.len++] = (v >>> 8) & 0xff;
    this.buf[this.len++] = (v >>> 16) & 0xff;
    this.buf[this.len++] = (v >>> 24) & 0xff;
  }

  pushU64(v: number): void {
    const lo = v >>> 0;
    const hi = Math.floor(v / 4294967296) >>> 0;
    this.pushU32(lo);
    this.pushU32(hi);
  }

  pushUleb128(val: number): void {
    let v = val;
    while (v >= 0x80) {
      this.pushByte((v & 0x7f) | 0x80);
      v = Math.floor(v / 128);
    }
    this.pushByte(v);
  }

  pushZigZagVarint(delta: number): void {
    const zz = delta >= 0 ? delta * 2 : -delta * 2 - 1;
    this.pushUleb128(zz);
  }

  toUint8Array(): Uint8Array {
    return this.buf.slice(0, this.len);
  }
}

type CompressFn = (raw: Uint8Array, level: number) => Uint8Array;
let cachedCompressFn: CompressFn | null = null;

async function getZstdCompressor(zstdWasmUrl?: string): Promise<CompressFn> {
  if (cachedCompressFn) return cachedCompressFn;

  // Node 24+ native C++ Zstd (instant, zero WASM fetch)
  try {
    const proc = (globalThis as { process?: { versions?: { node?: string } } }).process;
    if (proc?.versions?.node) {
      const modName = 'node:' + 'zlib';
      const zlib = (await import(/* @vite-ignore */ modName)) as {
        zstdCompressSync?: (buf: Uint8Array, opts?: unknown) => Uint8Array;
        constants?: { ZSTD_c_compressionLevel?: number };
      };
      if (typeof zlib.zstdCompressSync === 'function') {
        const fn = zlib.zstdCompressSync;
        const lvlKey = zlib.constants?.ZSTD_c_compressionLevel;
        cachedCompressFn = (raw: Uint8Array, level: number) => {
          if (raw.byteLength === 0) return new Uint8Array(0);
          const out = lvlKey !== undefined ? fn(raw, { params: { [lvlKey]: level } }) : fn(raw);
          return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
        };
        return cachedCompressFn;
      }
    }
  } catch {
    // browser path below
  }

  // Browser universal Wasm32 Zstd encoder (@bokuweb/zstd-wasm)
  const zw = await import('@bokuweb/zstd-wasm');
  await (zw.init as (path?: string) => Promise<void>)(zstdWasmUrl);
  cachedCompressFn = (raw: Uint8Array, level: number) => {
    if (raw.byteLength === 0) return new Uint8Array(0);
    return zw.compress(raw, level);
  };
  return cachedCompressFn;
}

function extractVepSummaryJs(vepVal: string): string {
  if (!vepVal || vepVal === '.') return '';
  let bestFirst = '';
  for (const entry of vepVal.split(',')) {
    const cols = entry.split('|');
    const csq = cols[1] ?? '';
    const impact = cols[2] ?? '';
    const sym = cols[3] ?? '';
    const hgvsp = cols[11] ?? '';
    const summary = hgvsp ? `${csq}|${impact}|${sym}|${hgvsp}` : `${csq}|${impact}|${sym}`;
    if (!bestFirst) bestFirst = summary;
    if (cols.some((c) => c === 'YES')) return summary;
  }
  return bestFirst;
}

function parseFirstFloat(s: string | undefined): number {
  if (!s || s === '.') return Number.NaN;
  const comma = s.indexOf(',');
  const sub = comma === -1 ? s : s.slice(0, comma);
  const v = Number.parseFloat(sub);
  return Number.isFinite(v) ? v : Number.NaN;
}

function parseFirstU32(s: string | undefined): number {
  if (!s || s === '.') return 0xffffffff;
  const comma = s.indexOf(',');
  const sub = comma === -1 ? s : s.slice(0, comma);
  const v = Number.parseInt(sub, 10);
  return Number.isFinite(v) && v >= 0 ? v >>> 0 : 0xffffffff;
}

export interface BrowserPackOptions {
  /** Privacy-safe Pile B mode: strip 100% of individual sample IDs & genotypes, keeping cohort AC/AN/AF/nhomalt totals. */
  sitesOnly?: boolean;
  /** Variants per chunk (default 3072). */
  chunkSize?: number;
  /** Zstd compression level 1..15 (default 6 for fast interactive browser packing). */
  zstdLevel?: number;
  /** Optional explicit list of Hot INFO keys to promote into Section A2. Auto-detects common clinical/gnomAD keys if omitted. */
  hotInfoKeys?: string[];
  /** Include cold/overflow INFO Stream 6 (default true). */
  includeInfo?: boolean;
  /** Optional custom URL to zstd.wasm for browser Wasm32 Zstd encoder. */
  zstdWasmUrl?: string;
  /** Maximum compressed input size allowed for in-browser packing (default 200 MB). Larger files should use the CLI packer. */
  maxInputBytes?: number;
  /** Optional progress callback during streaming pack. */
  onProgress?: (info: { variantsPacked: number; chunksPacked: number; bytesRead: number }) => void;
}

export interface BrowserPackResult {
  blob: Blob;
  bytes: Uint8Array;
  contig: string;
  numVariants: number;
  numChunks: number;
  inputSampleCount: number;
  outputSampleCount: number;
  sitesOnly: boolean;
  hotInfoFields: HotInfoFieldSpec[];
  inputBytes: number;
  outputBytes: number;
  packMs: number;
}

/**
 * Zero-CLI In-Browser VCF / VCF.gz -> Seekable OZLVCF04 (.vcf.ozl) Packer.
 * Uses BGZF-aware DecompressionStream('gzip') + universal Wasm32 Zstd (@bokuweb/zstd-wasm)
 * so wet-lab biologists can pack & publish directly from Chrome/Safari/Firefox without installing a CLI.
 */
export async function packVcfToOzlInBrowser(
  file: Blob,
  options: BrowserPackOptions = {}
): Promise<BrowserPackResult> {
  const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const maxInputBytes = options.maxInputBytes ?? 200 * 1024 * 1024;
  if (file.size > maxInputBytes) {
    throw new Error(
      `In-browser packing is capped at ${(maxInputBytes / (1024 * 1024)).toFixed(0)} MB compressed input ` +
        `(this file is ${(file.size / (1024 * 1024)).toFixed(1)} MB) to avoid browser memory limits. ` +
        `Pack multi-GB cohorts in seconds with the local CLI: ozl-vcf pack input.vcf.gz -o output.vcf.ozl`
    );
  }
  const sitesOnly = options.sitesOnly ?? false;
  const chunkSize = options.chunkSize ?? 3072;
  const zstdLevel = Math.max(1, Math.min(15, options.zstdLevel ?? 6));
  const includeInfo = options.includeInfo ?? true;
  const bloomShards = 16;
  const bloomBitsPerVar = 18;
  const totalBlocksPerChunk = Math.max(bloomShards, Math.floor((chunkSize * bloomBitsPerVar + 255) / 256));
  const blocksPerShard = Math.max(1, Math.ceil(totalBlocksPerChunk / bloomShards));
  const shardByteLen = blocksPerShard * 8 * 4;

  const compressZstd = await getZstdCompressor(options.zstdWasmUrl);

  const byteStream = await openVcfByteStream(file);

  const reader = byteStream.getReader();
  const utf8 = new TextDecoder('utf-8');

  let contig = '';
  let inputSampleNames: string[] = [];
  let sampleNames: string[] = [];
  let gtRowBytes = 0;
  let metaLinesCount = 0;
  let headerParsed = false;
  const headerInfoTypes = new Map<string, HotInfoFieldType>();
  let hasVepInHeader = false;
  let vepKey = 'vep';

  const filterVocab: string[] = ['PASS', '.'];
  const filterMap = new Map<string, number>([
    ['PASS', 0],
    ['.', 1],
  ]);
  const internFilter = (f: string): number => {
    const key = f || '.';
    let idx = filterMap.get(key);
    if (idx === undefined) {
      idx = filterVocab.length;
      filterVocab.push(key);
      filterMap.set(key, idx);
    }
    return idx;
  };

  let hotFields: HotInfoFieldSpec[] = [];
  const hotLookup = new Map<string, number>();
  let vepSummaryIdx = -1;
  let numStreams = 8;

  const secFrames: Uint8Array[][] = [[], [], [], [], []];
  const secPos = [0, 0, 0, 0, 0];
  const bloomShardsRaw: Uint8Array[][] = Array.from({ length: bloomShards }, () => []);

  interface RelEntry {
    startPos: number;
    endPos: number;
    numVariants: number;
    relOffsets: number[];
    lengths: number[];
  }
  const relEntries: RelEntry[] = [];

  // Per-chunk accumulators
  let positions: number[] = [];
  let alleleCounts: number[] = [];
  let alleleStrings = new ByteWriter(8192);
  let quals: number[] = [];
  let filterIds = new ByteWriter(4096);
  let afs: number[] = [];
  let ids = new ByteWriter(8192);
  let infos = new ByteWriter(32768);
  let gts = new ByteWriter(4096);
  let gtExceptions: Array<{ cell: number; rawGt: string }> = [];
  let extraFmtRows: Array<{ fmt: string; extra: string }> = [];
  let chunkHasExtraFmt = false;
  let phaseDetected = false;
  let defaultUnphased = false;
  let expectedSep = '|';
  let chunkBloomShards: Uint32Array[] = [];
  let hotU32: number[][] = [];
  let hotF32: number[][] = [];
  let hotFlag: Uint8Array[] = [];
  let hotStr: ByteWriter[] = [];

  const resetChunk = () => {
    positions = [];
    alleleCounts = [];
    alleleStrings = new ByteWriter(8192);
    quals = [];
    filterIds = new ByteWriter(4096);
    afs = [];
    ids = new ByteWriter(8192);
    infos = new ByteWriter(32768);
    gts = new ByteWriter(gtRowBytes > 0 ? chunkSize * gtRowBytes : 64);
    gtExceptions = [];
    extraFmtRows = [];
    chunkHasExtraFmt = false;
    phaseDetected = false;
    defaultUnphased = false;
    expectedSep = '|';
    chunkBloomShards = Array.from({ length: bloomShards }, () => new Uint32Array(blocksPerShard * 8));
    hotU32 = hotFields.map(() => []);
    hotF32 = hotFields.map(() => []);
    hotFlag = hotFields.map(() => new Uint8Array(Math.ceil(chunkSize / 8)));
    hotStr = hotFields.map(() => new ByteWriter(4096));
  };

  const insertBloom = (idField: string) => {
    if (!idField || idField === '.') return;
    for (const tok of idField.split(';')) {
      if (!tok || tok === '.') continue;
      const bytes = textEncoder.encode(tok);
      const h1 = murmur3_32(bytes, 0x9747b28c);
      const h2 = murmur3_32(bytes, 0x5bd1e995);
      const shardIdx = h1 % bloomShards;
      const blockIdx = Math.floor(h1 / bloomShards) % blocksPerShard;
      const base = blockIdx * 8;
      const arr = chunkBloomShards[shardIdx];
      for (let j = 0; j < 8; j++) {
        const bit = Math.imul(h2, BLOOM_SALT[j]) >>> 27;
        arr[base + j] = (arr[base + j] | (1 << bit)) >>> 0;
      }
    }
  };

  const configureHotFields = () => {
    const keys: string[] = [];
    if (options.hotInfoKeys && options.hotInfoKeys.length > 0) {
      keys.push(...options.hotInfoKeys);
    } else {
      // Auto-promote recognized high-value clinical/population INFO columns present in VCF header
      for (const k of Object.keys(KNOWN_HOT_INFO_TYPES)) {
        if (k === 'vep_summary') {
          if (hasVepInHeader) keys.push('vep_summary');
        } else if (headerInfoTypes.has(k)) {
          keys.push(k);
        }
      }
    }
    if (sitesOnly && inputSampleNames.length > 0) {
      for (const k of ['AC', 'AN', 'nhomalt']) {
        if (!keys.includes(k)) keys.push(k);
      }
    }
    hotFields = [];
    hotLookup.clear();
    vepSummaryIdx = -1;
    for (const k of keys) {
      if (hotLookup.has(k)) continue;
      const idx = hotFields.length;
      const streamIdx = 8 + idx;
      const type: HotInfoFieldType =
        KNOWN_HOT_INFO_TYPES[k] ?? headerInfoTypes.get(k) ?? 'str';
      hotFields.push({ name: k, type, stream_index: streamIdx });
      hotLookup.set(k, idx);
      if (k === 'vep_summary') vepSummaryIdx = idx;
    }
    numStreams = 8 + hotFields.length;
    resetChunk();
  };

  let totalVariants = 0;

  const flushChunk = () => {
    const M = positions.length;
    if (M === 0) return;

    const rawStreams: Uint8Array[] = new Array(numStreams);

    // Stream 0: ZigZag delta-varint POS
    const s0 = new ByteWriter(M * 2 + 8);
    let prevPos = 0;
    for (let i = 0; i < M; i++) {
      s0.pushZigZagVarint(positions[i] - prevPos);
      prevPos = positions[i];
    }
    rawStreams[0] = s0.toUint8Array();

    // Stream 1: alleleCount[M] + alleleStrings
    const aStr = alleleStrings.toUint8Array();
    const s1 = new Uint8Array(M + aStr.byteLength);
    for (let i = 0; i < M; i++) s1[i] = alleleCounts[i];
    s1.set(aStr, M);
    rawStreams[1] = s1;

    // Stream 2: quals f32[M] + filterIds
    const fIds = filterIds.toUint8Array();
    const s2 = new Uint8Array(M * 4 + fIds.byteLength);
    const s2Dv = new DataView(s2.buffer);
    for (let i = 0; i < M; i++) s2Dv.setFloat32(i * 4, quals[i], true);
    s2.set(fIds, M * 4);
    rawStreams[2] = s2;

    // Stream 3: afs f32[M]
    const s3 = new Uint8Array(M * 4);
    const s3Dv = new DataView(s3.buffer);
    for (let i = 0; i < M; i++) s3Dv.setFloat32(i * 4, afs[i], true);
    rawStreams[3] = s3;

    // Stream 4: IDs
    rawStreams[4] = ids.toUint8Array();

    // Stream 5: 2-bit GT fast matrix
    rawStreams[5] = sampleNames.length > 0 ? gts.toUint8Array() : new Uint8Array(0);

    // Stream 6: Cold/Overflow INFO
    rawStreams[6] = includeInfo ? infos.toUint8Array() : new Uint8Array(0);

    // Stream 7: GT exceptions & extra FORMAT
    if (sampleNames.length > 0) {
      const s7 = new ByteWriter(64);
      let s7Flags = 0;
      if (gtExceptions.length > 0) s7Flags |= 1;
      if (chunkHasExtraFmt) s7Flags |= 2;
      if (defaultUnphased) s7Flags |= 4;
      s7.pushByte(s7Flags);
      if (gtExceptions.length > 0) {
        s7.pushUleb128(gtExceptions.length);
        let prevCell = 0;
        for (const ex of gtExceptions) {
          s7.pushUleb128(ex.cell - prevCell);
          prevCell = ex.cell;
          const b = textEncoder.encode(ex.rawGt);
          s7.pushUleb128(b.byteLength);
          s7.pushBytes(b);
        }
      }
      if (chunkHasExtraFmt) {
        for (let v = 0; v < M; v++) {
          const row = extraFmtRows[v] ?? { fmt: 'GT', extra: '' };
          const fb = textEncoder.encode(row.fmt);
          s7.pushUleb128(fb.byteLength);
          s7.pushBytes(fb);
          const eb = textEncoder.encode(row.extra);
          s7.pushUleb128(eb.byteLength);
          s7.pushBytes(eb);
        }
      }
      rawStreams[7] = s7.toUint8Array();
    } else {
      rawStreams[7] = new Uint8Array(0);
    }

    // Streams 8..8+K-1: Hot INFO
    for (let k = 0; k < hotFields.length; k++) {
      const t = hotFields[k].type;
      if (t === 'u32') {
        const b = new Uint8Array(M * 4);
        const dv = new DataView(b.buffer);
        for (let i = 0; i < M; i++) dv.setUint32(i * 4, hotU32[k][i] >>> 0, true);
        rawStreams[8 + k] = b;
      } else if (t === 'f32') {
        const b = new Uint8Array(M * 4);
        const dv = new DataView(b.buffer);
        for (let i = 0; i < M; i++) dv.setFloat32(i * 4, hotF32[k][i], true);
        rawStreams[8 + k] = b;
      } else if (t === 'flag') {
        rawStreams[8 + k] = hotFlag[k].slice(0, Math.ceil(M / 8));
      } else {
        rawStreams[8 + k] = hotStr[k].toUint8Array();
      }
    }

    const relOffsets = new Array<number>(numStreams).fill(0);
    const lengths = new Array<number>(numStreams).fill(0);

    const emit = (sIdx: number, secId: number) => {
      relOffsets[sIdx] = secPos[secId];
      const raw = rawStreams[sIdx];
      const comp = raw.byteLength > 0 ? compressZstd(raw, zstdLevel) : new Uint8Array(0);
      lengths[sIdx] = comp.byteLength;
      if (comp.byteLength > 0) {
        secFrames[secId].push(comp);
        secPos[secId] += comp.byteLength;
      }
    };

    emit(0, 0);
    emit(1, 0);
    emit(2, 0);
    emit(3, 0);
    for (let k = 0; k < hotFields.length; k++) emit(8 + k, 1);
    emit(4, 2);
    emit(6, 3);
    emit(5, 4);
    emit(7, 4);

    for (let sh = 0; sh < bloomShards; sh++) {
      const u8 = new Uint8Array(chunkBloomShards[sh].buffer.slice(0, shardByteLen));
      bloomShardsRaw[sh].push(u8);
    }

    relEntries.push({
      startPos: positions[0],
      endPos: positions[M - 1],
      numVariants: M,
      relOffsets,
      lengths,
    });
    totalVariants += M;
    resetChunk();
  };

  let carry = '';
  let bytesRead = 0;

  const processLine = (rawLine: string) => {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (!line) return;
    if (line.startsWith('##')) {
      metaLinesCount++;
      if (line.startsWith('##INFO=<')) {
        const idM = /ID=([^,>]+)/.exec(line);
        const typeM = /Type=([^,>]+)/.exec(line);
        if (idM) {
          const id = idM[1];
          if (id === 'vep' || id === 'CSQ') {
            hasVepInHeader = true;
            vepKey = id;
          }
          const t = typeM?.[1] ?? 'String';
          headerInfoTypes.set(
            id,
            t === 'Integer' ? 'u32' : t === 'Float' ? 'f32' : t === 'Flag' ? 'flag' : 'str'
          );
        }
      }
      return;
    }
    if (line.startsWith('#CHROM')) {
      const cols = line.split('\t');
      inputSampleNames = cols.length > 9 ? cols.slice(9) : [];
      sampleNames = sitesOnly ? [] : [...inputSampleNames];
      gtRowBytes = sampleNames.length > 0 ? Math.ceil((sampleNames.length * 2) / 8) : 0;
      headerParsed = true;
      configureHotFields();
      return;
    }
    if (!headerParsed) return;

    const cols = line.split('\t');
    if (cols.length < 8) return;
    const chrom = cols[0];
    if (!contig) contig = chrom;
    else if (chrom !== contig) return; // Single-contig OZLVCF04 container

    const pos = Number.parseInt(cols[1], 10);
    if (!Number.isFinite(pos) || pos <= 0) return;

    const vIdx = positions.length;
    positions.push(pos);

    const idStr = cols[2] || '.';
    const ref = cols[3] || 'N';
    const alt = cols[4] || '.';
    const qual = cols[5] && cols[5] !== '.' ? Number.parseFloat(cols[5]) : Number.NaN;
    const fltIdx = internFilter(cols[6] || '.');

    const altCount = alt === '.' ? 0 : alt.split(',').length;
    alleleCounts.push(Math.min(255, 1 + altCount));
    const refB = textEncoder.encode(ref);
    alleleStrings.pushUleb128(refB.byteLength);
    alleleStrings.pushBytes(refB);
    const altB = textEncoder.encode(alt);
    alleleStrings.pushUleb128(altB.byteLength);
    alleleStrings.pushBytes(altB);

    quals.push(Number.isFinite(qual) ? qual : Number.NaN);
    filterIds.pushUleb128(fltIdx);

    if (idStr === '.' || !idStr) {
      ids.pushByte(0);
    } else {
      const idB = textEncoder.encode(idStr);
      ids.pushUleb128(idB.byteLength);
      ids.pushBytes(idB);
      insertBloom(idStr);
    }

    // Parse INFO
    const infoStr = cols[7] || '.';
    let af = Number.NaN;
    let hasAf = false;
    const rowU32 = hotFields.map(() => 0xffffffff);
    const rowF32 = hotFields.map(() => Number.NaN);
    const rowFlag = hotFields.map(() => 0);
    const rowStr = hotFields.map(() => '');
    const coldParts: string[] = [];

    if (infoStr && infoStr !== '.') {
      for (const tok of infoStr.split(';')) {
        if (!tok) continue;
        const eq = tok.indexOf('=');
        const k = eq === -1 ? tok : tok.slice(0, eq);
        const v = eq === -1 ? '' : tok.slice(eq + 1);

        if (eq !== -1 && k === 'AF') {
          af = parseFirstFloat(v);
          hasAf = Number.isFinite(af);
        } else if (eq !== -1 && !hasAf && (k === 'AF_EXAC' || k === 'AF_TGP' || k === 'AF_ESP')) {
          const fb = parseFirstFloat(v);
          if (Number.isFinite(fb)) {
            af = fb;
            hasAf = true;
          }
        }

        let promoted = false;
        const hIdx = hotLookup.get(k);
        if (hIdx !== undefined) {
          const spec = hotFields[hIdx];
          if (spec.type === 'u32') rowU32[hIdx] = eq !== -1 ? parseFirstU32(v) : 0xffffffff;
          else if (spec.type === 'f32') rowF32[hIdx] = eq !== -1 ? parseFirstFloat(v) : Number.NaN;
          else if (spec.type === 'flag') rowFlag[hIdx] = 1;
          else rowStr[hIdx] = v;
          if (spec.name !== 'vep_summary') promoted = true;
        }
        if (vepSummaryIdx >= 0 && eq !== -1 && k === vepKey) {
          rowStr[vepSummaryIdx] = extractVepSummaryJs(v);
        }
        if (includeInfo && hotFields.length > 0 && !promoted) {
          coldParts.push(tok);
        }
      }
    }

    // Sample genotypes (either sites-only Pile B summary tallying OR full lossless 2-bit GT + exceptions)
    const nInSamples = inputSampleNames.length;
    if (sitesOnly && nInSamples > 0 && cols.length > 9) {
      let ac = 0;
      let an = 0;
      let homAlt = 0;
      for (let s = 0; s < nInSamples && 9 + s < cols.length; s++) {
        const cell = cols[9 + s];
        const colon = cell.indexOf(':');
        const gt = colon === -1 ? cell : cell.slice(0, colon);
        if (gt.length === 3 && (gt[0] === '0' || gt[0] === '1') && (gt[1] === '|' || gt[1] === '/') && (gt[2] === '0' || gt[2] === '1')) {
          const a = gt.charCodeAt(0) - 48;
          const b = gt.charCodeAt(2) - 48;
          ac += a + b;
          an += 2;
          if (a === 1 && b === 1) homAlt++;
        } else if (gt && gt !== '.' && gt !== './.' && gt !== '.|.') {
          const alleles = gt.split(/[|/]/);
          let sAlt = 0;
          let sCal = 0;
          for (const al of alleles) {
            if (!al || al === '.') continue;
            const v = Number.parseInt(al, 10);
            if (Number.isFinite(v)) {
              sCal++;
              if (v > 0) sAlt++;
            }
          }
          ac += sAlt;
          an += sCal;
          if (sCal >= 2 && sAlt === sCal) homAlt++;
        }
      }
      if (!hasAf) af = an > 0 ? ac / an : 0;
      for (let k = 0; k < hotFields.length; k++) {
        if (hotFields[k].type === 'u32' && rowU32[k] === 0xffffffff) {
          if (hotFields[k].name === 'AC') rowU32[k] = ac;
          else if (hotFields[k].name === 'AN') rowU32[k] = an;
          else if (hotFields[k].name === 'nhomalt') rowU32[k] = homAlt;
        }
      }
    } else if (!sitesOnly && sampleNames.length > 0 && cols.length > 9) {
      const fmt = cols[8] || 'GT';
      const hasExtra = fmt !== 'GT';
      if (hasExtra && !chunkHasExtraFmt) {
        chunkHasExtraFmt = true;
        while (extraFmtRows.length < vIdx) extraFmtRows.push({ fmt: 'GT', extra: '' });
      }
      const extraParts: string[] = [];
      const gtRow = new Uint8Array(gtRowBytes);
      let ac = 0;
      let an = 0;
      const cellBase = vIdx * sampleNames.length;

      for (let s = 0; s < sampleNames.length && 9 + s < cols.length; s++) {
        const cell = cols[9 + s];
        const colon = cell.indexOf(':');
        const gt = colon === -1 ? cell : cell.slice(0, colon);
        if (hasExtra) extraParts.push(colon === -1 ? '' : cell.slice(colon + 1));

        let fast = false;
        if (gt.length === 3 && (gt[0] === '0' || gt[0] === '1') && (gt[1] === '|' || gt[1] === '/') && (gt[2] === '0' || gt[2] === '1')) {
          if (!phaseDetected) {
            phaseDetected = true;
            defaultUnphased = gt[1] === '/';
            expectedSep = defaultUnphased ? '/' : '|';
          }
          if (gt[1] === expectedSep) {
            fast = true;
            const a = gt.charCodeAt(0) - 48;
            const b = gt.charCodeAt(2) - 48;
            const code = (a << 1) | b;
            gtRow[s >> 2] |= code << ((s & 3) * 2);
            ac += a + b;
            an += 2;
          }
        }
        if (!fast) {
          gtExceptions.push({ cell: cellBase + s, rawGt: gt });
          let aVal = 0;
          let bVal = 0;
          const parts = gt.split(/[|/]/);
          for (let j = 0; j < parts.length; j++) {
            if (!parts[j] || parts[j] === '.') continue;
            const v = Number.parseInt(parts[j], 10);
            if (Number.isFinite(v)) {
              an++;
              if (v > 0) ac++;
              if (j === 0) aVal = v > 0 ? 1 : 0;
              else if (j === 1) bVal = v > 0 ? 1 : 0;
            }
          }
          gtRow[s >> 2] |= ((aVal << 1) | bVal) << ((s & 3) * 2);
        }
      }
      gts.pushBytes(gtRow);
      if (chunkHasExtraFmt) {
        extraFmtRows.push({ fmt, extra: hasExtra ? extraParts.join('\t') : '' });
      }
      if (!hasAf) af = an > 0 ? ac / an : 0;
    }

    // Flush Hot INFO
    for (let k = 0; k < hotFields.length; k++) {
      const t = hotFields[k].type;
      if (t === 'u32') hotU32[k].push(rowU32[k]);
      else if (t === 'f32') hotF32[k].push(rowF32[k]);
      else if (t === 'flag') {
        if (rowFlag[k]) hotFlag[k][vIdx >> 3] |= 1 << (vIdx & 7);
      } else {
        const sv = rowStr[k];
        if (!sv || sv === '.') hotStr[k].pushByte(0);
        else {
          const b = textEncoder.encode(sv);
          hotStr[k].pushUleb128(b.byteLength);
          hotStr[k].pushBytes(b);
        }
      }
    }

    if (includeInfo) {
      const coldStr = hotFields.length > 0 ? coldParts.join(';') : infoStr;
      if (!coldStr || coldStr === '.') infos.pushByte(0);
      else {
        const b = textEncoder.encode(coldStr);
        infos.pushUleb128(b.byteLength);
        infos.pushBytes(b);
      }
    }

    afs.push(af);
    if (positions.length >= chunkSize) {
      flushChunk();
      options.onProgress?.({ variantsPacked: totalVariants, chunksPacked: relEntries.length, bytesRead });
    }
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    bytesRead += value.byteLength;
    const text = carry + utf8.decode(value, { stream: true });
    let start = 0;
    while (true) {
      const nl = text.indexOf('\n', start);
      if (nl === -1) break;
      processLine(text.slice(start, nl));
      start = nl + 1;
    }
    carry = text.slice(start);
  }
  const rem = carry + utf8.decode();
  if (rem.trim()) processLine(rem);
  flushChunk();

  if (relEntries.length === 0) {
    throw new Error('VCF contained 0 valid variants to pack.');
  }

  // Compress 16 Bloom shards with RFC 8878 Zstd
  const bloomShardsComp: Uint8Array[] = [];
  for (let sh = 0; sh < bloomShards; sh++) {
    const rawTotal = bloomShardsRaw[sh].length * shardByteLen;
    const merged = new Uint8Array(rawTotal);
    let off = 0;
    for (const part of bloomShardsRaw[sh]) {
      merged.set(part, off);
      off += part.byteLength;
    }
    bloomShardsComp.push(compressZstd(merged, Math.min(zstdLevel, 9)));
  }

  const indexLen = relEntries.length * (12 + numStreams * 12);
  const buildHeaderJson = (indexOffset: number, bloomOffsets: number[], padLen = 0): string => {
    const obj: Record<string, unknown> = {
      version: 4,
      layout: 'section-major',
      codec: 'zstd',
      pos_encoding: 'zigzag_delta_varint',
      num_streams: numStreams,
      contig: contig || 'chr1',
      num_samples: sampleNames.length,
      sample_names: sampleNames,
      filter_vocab: filterVocab,
      ...(hotFields.length > 0 ? { hot_info_fields: hotFields } : {}),
      chunk_variants: chunkSize,
      num_chunks: relEntries.length,
      gt_row_bytes: gtRowBytes,
      has_info: includeInfo,
      index_offset: indexOffset,
      index_len: indexLen,
      bloom_shards: bloomShards,
      bloom_blocks_per_chunk_per_shard: blocksPerShard,
      bloom_shard_offsets: bloomOffsets,
      bloom_shard_lengths: bloomShardsComp.map((b) => b.byteLength),
      vcf_meta_lines_count: metaLinesCount,
    };
    let s = JSON.stringify(obj);
    if (padLen > s.length) s += ' '.repeat(padLen - s.length);
    return s;
  };

  const dummyOffs = Array.from({ length: bloomShards }, () => 1000000000000);
  const reservedHdrLen = textEncoder.encode(buildHeaderJson(1000000000000, dummyOffs)).byteLength + 256;

  const secBase = [16 + reservedHdrLen, 0, 0, 0, 0];
  for (let i = 1; i < 5; i++) secBase[i] = secBase[i - 1] + secPos[i - 1];
  const finalIndexOffset = secBase[4] + secPos[4];
  const bloomOffsets: number[] = [];
  let curBloom = finalIndexOffset + indexLen;
  for (let sh = 0; sh < bloomShards; sh++) {
    bloomOffsets.push(curBloom);
    curBloom += bloomShardsComp[sh].byteLength;
  }

  const hdrBytes = textEncoder.encode(buildHeaderJson(finalIndexOffset, bloomOffsets, reservedHdrLen));
  const flags =
    (1 << 0) | // bloom compressed
    (1 << 1) | // section-major
    (includeInfo ? 1 << 2 : 0) |
    (hotFields.length > 0 ? 1 << 3 : 0) |
    (1 << 4); // zstd codec

  const outWriter = new ByteWriter(curBloom);
  outWriter.pushBytes(textEncoder.encode('OZLVCF04'));
  outWriter.pushU16(4);
  outWriter.pushU16(flags);
  outWriter.pushU32(hdrBytes.byteLength);
  outWriter.pushBytes(hdrBytes);

  for (let sec = 0; sec < 5; sec++) {
    for (const frame of secFrames[sec]) outWriter.pushBytes(frame);
  }

  // Write Chunk Index Table
  for (const re of relEntries) {
    outWriter.pushU32(re.startPos);
    outWriter.pushU32(re.endPos);
    outWriter.pushU32(re.numVariants);
    for (let s = 0; s < numStreams; s++) {
      const secId = s <= 3 ? 0 : s >= 8 ? 1 : s === 4 ? 2 : s === 6 ? 3 : 4;
      outWriter.pushU64(secBase[secId] + re.relOffsets[s]);
    }
    for (let s = 0; s < numStreams; s++) {
      outWriter.pushU32(re.lengths[s]);
    }
  }

  for (const b of bloomShardsComp) outWriter.pushBytes(b);

  const bytes = outWriter.toUint8Array();
  const packMs = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0;
  return {
    blob: new Blob([bytes.buffer as ArrayBuffer], { type: 'application/octet-stream' }),
    bytes,
    contig: contig || 'chr1',
    numVariants: totalVariants,
    numChunks: relEntries.length,
    inputSampleCount: inputSampleNames.length,
    outputSampleCount: sampleNames.length,
    sitesOnly,
    hotInfoFields: hotFields,
    inputBytes: file.size,
    outputBytes: bytes.byteLength,
    packMs,
  };
}
