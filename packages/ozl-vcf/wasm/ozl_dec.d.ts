export default function createOzlDecoder(
  opts?: Record<string, unknown>
): Promise<{
  HEAPU8: Uint8Array;
  _ozl_malloc(n: bigint): bigint;
  _ozl_free(ptr: bigint): void;
  _ozl_decompressed_size(src: bigint, srcLen: bigint): bigint;
  _ozl_decompress_frame(
    src: bigint,
    srcLen: bigint,
    dst: bigint,
    dstCap: bigint
  ): bigint;
}>;
