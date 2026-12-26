import createOzlDecoder from '../wasm/ozl_dec.js';

interface EmscriptenOzlModule {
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
}

const SIZE_MAX_64 = 0xffffffffffffffffn;

export class OzlWasmDecoder {
  private mod: EmscriptenOzlModule;
  private srcPtr = 0n;
  private srcCap = 0;
  private dstPtr = 0n;
  private dstCap = 0;

  private constructor(mod: EmscriptenOzlModule) {
    this.mod = mod;
  }

  static async create(wasmUrl?: string): Promise<OzlWasmDecoder> {

    const opts: Record<string, unknown> = {};
    if (wasmUrl) {
      opts.locateFile = (path: string) =>
        path.endsWith('.wasm') ? wasmUrl : path;
    }

    const mod = await createOzlDecoder(opts);
    return new OzlWasmDecoder(mod);
  }

  private ensureSrcBuffer(size: number): bigint {
    if (size > this.srcCap) {
      if (this.srcPtr !== 0n) {
        this.mod._ozl_free(this.srcPtr);
      }
      const nextCap = Math.max(size, 64 * 1024);
      const ptr = this.mod._ozl_malloc(BigInt(nextCap));
      if (ptr === 0n) {
        throw new Error(`WASM ozl_malloc(${nextCap}) failed for src buffer`);
      }
      this.srcPtr = ptr;
      this.srcCap = nextCap;
    }
    return this.srcPtr;
  }

  private ensureDstBuffer(size: number): bigint {
    if (size > this.dstCap) {
      if (this.dstPtr !== 0n) {
        this.mod._ozl_free(this.dstPtr);
      }
      const nextCap = Math.max(size, 256 * 1024);
      const ptr = this.mod._ozl_malloc(BigInt(nextCap));
      if (ptr === 0n) {
        throw new Error(`WASM ozl_malloc(${nextCap}) failed for dst buffer`);
      }
      this.dstPtr = ptr;
      this.dstCap = nextCap;
    }
    return this.dstPtr;
  }

  /**
   * Decompresses a single OpenZL frame into a freshly allocated Uint8Array.
   */
  decompressFrame(compressed: Uint8Array): Uint8Array {
    if (compressed.byteLength === 0) {
      return new Uint8Array(0);
    }

    const srcPtr = this.ensureSrcBuffer(compressed.byteLength);
    // Re-read HEAPU8 after malloc in case memory grew
    this.mod.HEAPU8.set(compressed, Number(srcPtr));

    const expectedBig = this.mod._ozl_decompressed_size(
      srcPtr,
      BigInt(compressed.byteLength)
    );
    if (expectedBig === SIZE_MAX_64) {
      throw new Error('OpenZL frame header invalid: ozl_decompressed_size failed');
    }
    const expected = Number(expectedBig);
    if (expected === 0) {
      return new Uint8Array(0);
    }

    const dstPtr = this.ensureDstBuffer(expected);
    const writtenBig = this.mod._ozl_decompress_frame(
      srcPtr,
      BigInt(compressed.byteLength),
      dstPtr,
      BigInt(expected)
    );
    if (writtenBig === SIZE_MAX_64) {
      throw new Error('OpenZL frame decompression failed');
    }

    const written = Number(writtenBig);
    const dstOff = Number(dstPtr);
    // Copy out of WASM linear memory so caller owns an independent Uint8Array
    return this.mod.HEAPU8.slice(dstOff, dstOff + written);
  }

  dispose(): void {
    if (this.srcPtr !== 0n) {
      this.mod._ozl_free(this.srcPtr);
      this.srcPtr = 0n;
      this.srcCap = 0;
    }
    if (this.dstPtr !== 0n) {
      this.mod._ozl_free(this.dstPtr);
      this.dstPtr = 0n;
      this.dstCap = 0;
    }
  }
}

const sharedDecoderByUrl = new Map<string, Promise<OzlWasmDecoder>>();

export function getSharedDecoder(wasmUrl?: string): Promise<OzlWasmDecoder> {
  const key = wasmUrl ?? '__default__';
  let promise = sharedDecoderByUrl.get(key);
  if (!promise) {
    promise = OzlWasmDecoder.create(wasmUrl).catch((err) => {
      sharedDecoderByUrl.delete(key);
      throw err;
    });
    sharedDecoderByUrl.set(key, promise);
  }
  return promise;
}
