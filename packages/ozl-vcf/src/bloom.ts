const BLOOM_SALT = new Uint32Array([
  0x47b6137b, 0x44974d91, 0x8824ad5b, 0xa2b7289d,
  0x705495c7, 0x2df1424b, 0x9efc4947, 0x5c6bfb31,
]);

const textEncoder = new TextEncoder();

function rotl32(x: number, r: number): number {
  return ((x << r) | (x >>> (32 - r))) >>> 0;
}

function fmix32(h: number): number {
  h = (h ^ (h >>> 16)) >>> 0;
  h = Math.imul(h, 0x85ebca6b) >>> 0;
  h = (h ^ (h >>> 13)) >>> 0;
  h = Math.imul(h, 0xc2b2ae35) >>> 0;
  h = (h ^ (h >>> 16)) >>> 0;
  return h;
}

// Bit-identical to C++ murmur3_32 in packer/src/bloom.hpp
export function murmur3_32(data: Uint8Array, seed: number): number {
  const c1 = 0xcc9e2d51;
  const c2 = 0x1b873593;
  let h1 = seed >>> 0;

  const len = data.length;
  const nblocks = len >>> 2;

  for (let i = 0; i < nblocks; i++) {
    const off = i << 2;
    let k1 =
      (data[off] |
        (data[off + 1] << 8) |
        (data[off + 2] << 16) |
        (data[off + 3] << 24)) >>>
      0;
    k1 = Math.imul(k1, c1) >>> 0;
    k1 = rotl32(k1, 15);
    k1 = Math.imul(k1, c2) >>> 0;

    h1 = (h1 ^ k1) >>> 0;
    h1 = rotl32(h1, 13);
    h1 = (Math.imul(h1, 5) + 0xe6546b64) >>> 0;
  }

  const tailOff = nblocks << 2;
  let k1 = 0;
  switch (len & 3) {
    case 3:
      k1 = (k1 ^ (data[tailOff + 2] << 16)) >>> 0;
    // falls through
    case 2:
      k1 = (k1 ^ (data[tailOff + 1] << 8)) >>> 0;
    // falls through
    case 1:
      k1 = (k1 ^ data[tailOff]) >>> 0;
      k1 = Math.imul(k1, c1) >>> 0;
      k1 = rotl32(k1, 15);
      k1 = Math.imul(k1, c2) >>> 0;
      h1 = (h1 ^ k1) >>> 0;
      break;
  }

  h1 = (h1 ^ len) >>> 0;
  return fmix32(h1);
}

export function getBloomShardIndex(rsid: string, numShards: number): number {
  const bytes = textEncoder.encode(rsid);
  const h1 = murmur3_32(bytes, 0x9747b28c);
  return h1 % numShards;
}

/**
 * Probes a v0.2 Bloom shard across all chunks (< 0.5 ms).
 * Shard routing matches C++ ShardedSplitBlockBloom::insert bit-for-bit.
 */
export function probeBloomShard(
  shardRaw: Uint8Array,
  numChunks: number,
  numShards: number,
  blocksPerChunkPerShard: number,
  rsid: string
): number[] {
  if (blocksPerChunkPerShard === 0 || numChunks === 0 || numShards === 0 || !rsid) {
    return [];
  }

  const bytes = textEncoder.encode(rsid);
  const h1 = murmur3_32(bytes, 0x9747b28c);
  const h2 = murmur3_32(bytes, 0x5bd1e995);
  const blockIdx = Math.floor(h1 / numShards) % blocksPerChunkPerShard;

  const masks = new Uint32Array(8);
  for (let j = 0; j < 8; j++) {
    const bit = (Math.imul(h2, BLOOM_SALT[j]) >>> 0) >>> 27;
    masks[j] = (1 << bit) >>> 0;
  }

  const words = new Uint32Array(
    shardRaw.buffer,
    shardRaw.byteOffset,
    shardRaw.byteLength >>> 2
  );
  const wordsPerChunk = blocksPerChunkPerShard * 8;
  const blockWordOffset = blockIdx * 8;

  const candidates: number[] = [];
  for (let c = 0; c < numChunks; c++) {
    const base = c * wordsPerChunk + blockWordOffset;
    if (
      (words[base] & masks[0]) !== 0 &&
      (words[base + 1] & masks[1]) !== 0 &&
      (words[base + 2] & masks[2]) !== 0 &&
      (words[base + 3] & masks[3]) !== 0 &&
      (words[base + 4] & masks[4]) !== 0 &&
      (words[base + 5] & masks[5]) !== 0 &&
      (words[base + 6] & masks[6]) !== 0 &&
      (words[base + 7] & masks[7]) !== 0
    ) {
      candidates.push(c);
    }
  }
  return candidates;
}

/**
 * Backward-compatible v0.1 single-block Bloom probe.
 */
export function probeAllChunkBlooms(
  bloomRaw: Uint8Array,
  numChunks: number,
  blocksPerChunk: number,
  rsid: string
): number[] {
  return probeBloomShard(bloomRaw, numChunks, 1, blocksPerChunk, rsid);
}
