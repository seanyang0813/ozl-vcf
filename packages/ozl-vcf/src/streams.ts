import { ChunkIndexEntry, HotInfoColumnData, HotInfoFieldType } from './types.js';

const textDecoder = new TextDecoder('ascii');
const utf8Decoder = new TextDecoder('utf-8');

export interface CoalescedRange {
  start: number;
  end: number; // exclusive
  streamIndices: number[];
}

export interface StreamReadItem {
  chunkIndex: number;
  streamIndex: number;
  offset: number;
  length: number;
}

export interface CoalescedMultiChunkRange {
  start: number;
  end: number; // exclusive
  items: StreamReadItem[];
}

export function coalesceStreamRanges(
  entry: ChunkIndexEntry,
  streamIndices: number[],
  maxGapBytes = 0
): CoalescedRange[] {
  const uniqueSorted = Array.from(new Set(streamIndices)).sort((a, b) => a - b);
  const ranges: CoalescedRange[] = [];

  for (const s of uniqueSorted) {
    const off = entry.streamOffsets[s];
    const len = entry.streamLengths[s];
    if (!len) continue;
    const end = off + len;
    const prev = ranges[ranges.length - 1];
    if (prev && off - prev.end <= maxGapBytes) {
      prev.end = end;
      prev.streamIndices.push(s);
    } else {
      ranges.push({ start: off, end, streamIndices: [s] });
    }
  }
  return ranges;
}

/**
 * Cross-chunk Range coalescer for section-major v0.2 layout and multi-region Query Planner.
 * Sorts all requested (chunk, stream) byte spans by file offset and merges spans whose gap
 * is <= maxGapBytes (and total merged span <= maxRangeBytes).
 */
export function coalesceCrossChunkRanges(
  items: StreamReadItem[],
  maxGapBytes = 16384,
  maxRangeBytes = 8 * 1024 * 1024
): CoalescedMultiChunkRange[] {
  const nonEmpty = items.filter((it) => it.length > 0);
  if (nonEmpty.length === 0) return [];

  nonEmpty.sort((a, b) => a.offset - b.offset);

  const ranges: CoalescedMultiChunkRange[] = [];
  for (const it of nonEmpty) {
    const end = it.offset + it.length;
    const prev = ranges[ranges.length - 1];
    if (
      prev &&
      it.offset - prev.end <= maxGapBytes &&
      end - prev.start <= maxRangeBytes
    ) {
      if (end > prev.end) prev.end = end;
      prev.items.push(it);
    } else {
      ranges.push({ start: it.offset, end, items: [it] });
    }
  }
  return ranges;
}

function readUleb128(raw: Uint8Array, state: { pos: number }): number {
  let val = 0;
  let shift = 0;
  while (true) {
    const b = raw[state.pos++];
    val += (b & 0x7f) * (shift < 28 ? 1 << shift : Math.pow(2, shift));
    if ((b & 0x80) === 0) break;
    shift += 7;
  }
  return val;
}

export function decodeStream0Pos(raw: Uint8Array, numVariants: number): Uint32Array {
  if (raw.byteOffset % 4 === 0 && raw.byteLength >= numVariants * 4) {
    return new Uint32Array(raw.buffer, raw.byteOffset, numVariants);
  }
  const out = new Uint32Array(numVariants);
  const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  for (let i = 0; i < numVariants; i++) {
    out[i] = dv.getUint32(i * 4, true);
  }
  return out;
}

/**
 * Decodes OZLVCF04 Stream 0 (ZigZag delta-varint ULEB128 genomic positions).
 */
export function decodeStream0PosDeltaVarint(raw: Uint8Array, numVariants: number): Uint32Array {
  const out = new Uint32Array(numVariants);
  const st = { pos: 0 };
  let cur = 0;
  for (let i = 0; i < numVariants; i++) {
    const zz = readUleb128(raw, st);
    const delta = zz % 2 === 1 ? -((zz + 1) / 2) : zz / 2;
    cur += delta;
    out[i] = cur >>> 0;
  }
  return out;
}

export interface DecodedAlleles {
  alleleCount: Uint8Array;
  ref: string[];
  alt: string[];
}

export function decodeStream1Alleles(raw: Uint8Array, numVariants: number): DecodedAlleles {
  const alleleCount = raw.subarray(0, numVariants);
  const ref = new Array<string>(numVariants);
  const alt = new Array<string>(numVariants);

  const st = { pos: numVariants };
  for (let i = 0; i < numVariants; i++) {
    const refLen = readUleb128(raw, st);
    ref[i] =
      refLen === 1
        ? String.fromCharCode(raw[st.pos])
        : textDecoder.decode(raw.subarray(st.pos, st.pos + refLen));
    st.pos += refLen;

    const altLen = readUleb128(raw, st);
    alt[i] =
      altLen === 1
        ? String.fromCharCode(raw[st.pos])
        : textDecoder.decode(raw.subarray(st.pos, st.pos + altLen));
    st.pos += altLen;
  }

  return { alleleCount, ref, alt };
}

export interface DecodedQualFilter {
  qual: Float32Array;
  filterPass: Uint8Array;
  filter: string[];
}

export function decodeStream2QualFilter(
  raw: Uint8Array,
  numVariants: number,
  filterVocab?: string[]
): DecodedQualFilter {
  const qualBytes = numVariants * 4;
  let qual: Float32Array;
  if (raw.byteOffset % 4 === 0 && raw.byteLength >= qualBytes) {
    qual = new Float32Array(raw.buffer, raw.byteOffset, numVariants);
  } else {
    qual = new Float32Array(numVariants);
    const dv = new DataView(raw.buffer, raw.byteOffset, qualBytes);
    for (let i = 0; i < numVariants; i++) {
      qual[i] = dv.getFloat32(i * 4, true);
    }
  }

  const filterPass = new Uint8Array(numVariants);
  const filter = new Array<string>(numVariants);

  if (filterVocab && filterVocab.length > 0) {
    // v0.2: exact uleb128 vocabulary indices
    const st = { pos: qualBytes };
    for (let i = 0; i < numVariants; i++) {
      const idx = readUleb128(raw, st);
      const label = filterVocab[idx] ?? '.';
      filter[i] = label;
      filterPass[i] = label === 'PASS' ? 1 : 0;
    }
  } else {
    // v0.1 backward compatibility: bitpacked PASS flags
    for (let i = 0; i < numVariants; i++) {
      const pass = (raw[qualBytes + (i >>> 3)] >>> (i & 7)) & 1;
      filterPass[i] = pass;
      filter[i] = pass === 1 ? 'PASS' : '.';
    }
  }

  return { qual, filterPass, filter };
}

export function decodeStream3Af(raw: Uint8Array, numVariants: number): Float32Array {
  if (raw.byteOffset % 4 === 0 && raw.byteLength >= numVariants * 4) {
    return new Float32Array(raw.buffer, raw.byteOffset, numVariants);
  }
  const out = new Float32Array(numVariants);
  const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  for (let i = 0; i < numVariants; i++) {
    out[i] = dv.getFloat32(i * 4, true);
  }
  return out;
}

export function decodeStream4Ids(raw: Uint8Array, numVariants: number): string[] {
  const ids = new Array<string>(numVariants);
  const st = { pos: 0 };
  for (let i = 0; i < numVariants; i++) {
    const len = readUleb128(raw, st);
    if (len === 0) {
      ids[i] = '.';
    } else {
      ids[i] = textDecoder.decode(raw.subarray(st.pos, st.pos + len));
      st.pos += len;
    }
  }
  return ids;
}

export function decodeStream6Info(raw: Uint8Array, numVariants: number): string[] {
  const infos = new Array<string>(numVariants);
  if (raw.byteLength === 0) {
    infos.fill('.');
    return infos;
  }
  const st = { pos: 0 };
  for (let i = 0; i < numVariants; i++) {
    const len = readUleb128(raw, st);
    if (len === 0) {
      infos[i] = '.';
    } else {
      infos[i] = utf8Decoder.decode(raw.subarray(st.pos, st.pos + len));
      st.pos += len;
    }
  }
  return infos;
}

export function decodeHotInfoStream(
  raw: Uint8Array,
  numVariants: number,
  type: HotInfoFieldType
): HotInfoColumnData {
  if (type === 'u32') {
    if (raw.byteLength === 0) {
      const out = new Uint32Array(numVariants);
      out.fill(0xffffffff);
      return out;
    }
    if (raw.byteOffset % 4 === 0 && raw.byteLength >= numVariants * 4) {
      return new Uint32Array(raw.buffer, raw.byteOffset, numVariants);
    }
    const out = new Uint32Array(numVariants);
    const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    for (let i = 0; i < numVariants; i++) {
      out[i] = dv.getUint32(i * 4, true);
    }
    return out;
  }
  if (type === 'f32') {
    if (raw.byteLength === 0) {
      const out = new Float32Array(numVariants);
      out.fill(NaN);
      return out;
    }
    if (raw.byteOffset % 4 === 0 && raw.byteLength >= numVariants * 4) {
      return new Float32Array(raw.buffer, raw.byteOffset, numVariants);
    }
    const out = new Float32Array(numVariants);
    const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    for (let i = 0; i < numVariants; i++) {
      out[i] = dv.getFloat32(i * 4, true);
    }
    return out;
  }
  if (type === 'flag') {
    const out = new Uint8Array(numVariants);
    if (raw.byteLength === 0) return out;
    for (let i = 0; i < numVariants; i++) {
      out[i] = (raw[i >>> 3] >>> (i & 7)) & 1;
    }
    return out;
  }
  // 'str'
  const out = new Array<string>(numVariants);
  if (raw.byteLength === 0) {
    out.fill('');
    return out;
  }
  const st = { pos: 0 };
  for (let i = 0; i < numVariants; i++) {
    const len = readUleb128(raw, st);
    if (len === 0) {
      out[i] = '';
    } else {
      out[i] = utf8Decoder.decode(raw.subarray(st.pos, st.pos + len));
      st.pos += len;
    }
  }
  return out;
}

export interface DecodedStream7 {
  defaultUnphased: boolean;
  /** Map<variantIdxInChunk, Map<sampleIdx, rawGtString>> */
  exceptionsByVariant: Map<number, Map<number, string>>;
  hasExtraFormat: boolean;
  format?: string[];
  extraFormat?: string[];
}

export function decodeStream7GtExceptionsAndFormat(
  raw: Uint8Array,
  numVariants: number,
  numSamples: number
): DecodedStream7 {
  const exceptionsByVariant = new Map<number, Map<number, string>>();
  if (raw.byteLength === 0) {
    return { defaultUnphased: false, exceptionsByVariant, hasExtraFormat: false };
  }

  const flags = raw[0];
  const hasGtExceptions = (flags & 1) !== 0;
  const hasExtraFormat = (flags & 2) !== 0;
  const defaultUnphased = (flags & 4) !== 0;

  const st = { pos: 1 };

  if (hasGtExceptions && numSamples > 0) {
    const count = readUleb128(raw, st);
    let cell = 0;
    for (let i = 0; i < count; i++) {
      cell += readUleb128(raw, st);
      const len = readUleb128(raw, st);
      const rawGt = textDecoder.decode(raw.subarray(st.pos, st.pos + len));
      st.pos += len;

      const vIdx = Math.floor(cell / numSamples);
      const sIdx = cell - vIdx * numSamples;
      let vMap = exceptionsByVariant.get(vIdx);
      if (!vMap) {
        vMap = new Map<number, string>();
        exceptionsByVariant.set(vIdx, vMap);
      }
      vMap.set(sIdx, rawGt);
    }
  }

  let format: string[] | undefined;
  let extraFormat: string[] | undefined;
  if (hasExtraFormat) {
    format = new Array<string>(numVariants);
    extraFormat = new Array<string>(numVariants);
    for (let v = 0; v < numVariants; v++) {
      const flen = readUleb128(raw, st);
      format[v] = flen === 0 ? 'GT' : textDecoder.decode(raw.subarray(st.pos, st.pos + flen));
      st.pos += flen;
      const elen = readUleb128(raw, st);
      extraFormat[v] = elen === 0 ? '' : utf8Decoder.decode(raw.subarray(st.pos, st.pos + elen));
      st.pos += elen;
    }
  }

  return { defaultUnphased, exceptionsByVariant, hasExtraFormat, format, extraFormat };
}

/**
 * Unpacks one variant's 2-bit haplotype row into a Uint8Array(numSamples) where
 * 0 = 0|0, 1 = 1|0, 2 = 0|1, 3 = 1|1 (or '/' if unphased).
 */
export function unpackGenotypeRow(
  packedRow: Uint8Array,
  numSamples: number
): Uint8Array {
  const out = new Uint8Array(numSamples);
  const fullBytes = numSamples >>> 2;
  for (let b = 0; b < fullBytes; b++) {
    const v = packedRow[b];
    const base = b << 2;
    out[base] = v & 3;
    out[base + 1] = (v >>> 2) & 3;
    out[base + 2] = (v >>> 4) & 3;
    out[base + 3] = (v >>> 6) & 3;
  }
  for (let s = fullBytes << 2; s < numSamples; s++) {
    out[s] = (packedRow[s >>> 2] >>> ((s & 3) * 2)) & 3;
  }
  return out;
}

const PHASED_CODES = ['0|0', '0|1', '1|0', '1|1'];
const UNPHASED_CODES = ['0/0', '0/1', '1/0', '1/1'];

/**
 * Exact VCF 4.3 genotype string reconstruction combining fast 2-bit matrix + sparse Stream 7 exceptions.
 */
export function reconstructVariantGtStrings(
  packedRow: Uint8Array,
  numSamples: number,
  defaultUnphased: boolean,
  variantExceptions?: Map<number, string>
): string[] {
  const table = defaultUnphased ? UNPHASED_CODES : PHASED_CODES;
  const out = new Array<string>(numSamples);
  const fullBytes = numSamples >>> 2;
  for (let b = 0; b < fullBytes; b++) {
    const v = packedRow[b];
    const base = b << 2;
    out[base] = table[v & 3];
    out[base + 1] = table[(v >>> 2) & 3];
    out[base + 2] = table[(v >>> 4) & 3];
    out[base + 3] = table[(v >>> 6) & 3];
  }
  for (let s = fullBytes << 2; s < numSamples; s++) {
    out[s] = table[(packedRow[s >>> 2] >>> ((s & 3) * 2)) & 3];
  }
  if (variantExceptions) {
    for (const [sIdx, rawGt] of variantExceptions.entries()) {
      if (sIdx >= 0 && sIdx < numSamples) {
        out[sIdx] = rawGt;
      }
    }
  }
  return out;
}

export function matchRsIdInField(idField: string, target: string): boolean {
  if (idField === target) return true;
  if (idField.indexOf(';') === -1) return false;
  const parts = idField.split(';');
  for (let i = 0; i < parts.length; i++) {
    if (parts[i] === target) return true;
  }
  return false;
}
