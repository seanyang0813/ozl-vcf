import { decompress as fzstdDecompress } from 'fzstd';

type NodeZstdDecompressFn = (buf: Uint8Array) => Uint8Array;
let nodeZstdDecompress: NodeZstdDecompressFn | null | undefined = undefined;

async function detectNodeNativeZstd(): Promise<NodeZstdDecompressFn | null> {
  if (nodeZstdDecompress !== undefined) return nodeZstdDecompress;
  try {
    const proc = (globalThis as { process?: { versions?: { node?: string } } }).process;
    if (proc?.versions?.node) {
      const modName = 'node:' + 'zlib';
      const zlib = (await import(/* @vite-ignore */ modName)) as {
        zstdDecompressSync?: (buf: Uint8Array) => Uint8Array;
      };
      if (typeof zlib.zstdDecompressSync === 'function') {
        const fn = zlib.zstdDecompressSync;
        nodeZstdDecompress = (buf: Uint8Array) => {
          const out = fn(buf);
          return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
        };
        return nodeZstdDecompress;
      }
    }
  } catch {
    // Browser environment or Node < 24: fall through to pure-JS fzstd
  }
  nodeZstdDecompress = null;
  return null;
}

/**
 * Universal RFC 8878 Zstandard frame decompressor (no Wasm64 / MEMORY64 required):
 *  - Browsers (Safari, iOS, Chrome, Firefox, Edge): 8 KB pure-JS `fzstd`
 *  - Node 24+: native C++ `node:zlib` `zstdDecompressSync`
 */
export class OzlWasmDecoder {
  private readonly nativeFn: NodeZstdDecompressFn | null;

  private constructor(nativeFn: NodeZstdDecompressFn | null) {
    this.nativeFn = nativeFn;
  }

  static async create(_wasmUrl?: string): Promise<OzlWasmDecoder> {
    const nativeFn = await detectNodeNativeZstd();
    return new OzlWasmDecoder(nativeFn);
  }

  decompressFrame(compressed: Uint8Array): Uint8Array {
    if (compressed.byteLength === 0) {
      return new Uint8Array(0);
    }
    if (this.nativeFn) {
      return this.nativeFn(compressed);
    }
    return fzstdDecompress(compressed);
  }

  dispose(): void {
    // Stateless; nothing to free
  }
}

let sharedDecoderPromise: Promise<OzlWasmDecoder> | null = null;

export function getSharedDecoder(wasmUrl?: string): Promise<OzlWasmDecoder> {
  if (!sharedDecoderPromise) {
    sharedDecoderPromise = OzlWasmDecoder.create(wasmUrl);
  }
  return sharedDecoderPromise;
}
