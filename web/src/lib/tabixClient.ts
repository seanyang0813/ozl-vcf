import { TabixIndexedFile } from '@gmod/tabix';
import type { QueryTelemetry } from '@ozl/vcf';

export interface TabixVariantRow {
  pos: number;
  id: string;
  ref: string;
  alt: string;
  qual: number;
  filterPass: boolean;
  af: number;
}

class MeteredRangeFilehandle {
  private url: string;
  private cachedSize: number | null = null;
  bytesTransferred = 0;
  httpRequests = 0;
  fetchMs = 0;

  constructor(url: string) {
    this.url = url;
  }

  resetMetrics(): void {
    this.bytesTransferred = 0;
    this.httpRequests = 0;
    this.fetchMs = 0;
  }

  async stat(): Promise<{ size: number }> {
    if (this.cachedSize !== null) {
      return { size: this.cachedSize };
    }
    const t0 = performance.now();
    const res = await fetch(this.url, { method: 'HEAD', cache: 'no-store' });
    this.fetchMs += performance.now() - t0;
    this.httpRequests += 1;
    const len = parseInt(res.headers.get('content-length') || '0', 10);
    this.cachedSize = len;
    return { size: len };
  }

  async read(length: number, position = 0): Promise<Uint8Array> {
    if (length <= 0) {
      return new Uint8Array(0);
    }
    const start = position;
    const end = position + length - 1;
    const t0 = performance.now();
    const res = await fetch(this.url, {
      headers: { Range: `bytes=${start}-${end}` },
      cache: 'no-store',
    });
    if (!res.ok && res.status !== 206) {
      throw new Error(`Tabix Range fetch failed: HTTP ${res.status}`);
    }
    const ab = await res.arrayBuffer();
    this.fetchMs += performance.now() - t0;
    this.httpRequests += 1;
    this.bytesTransferred += ab.byteLength;
    return new Uint8Array(ab);
  }

  async readFile(): Promise<Uint8Array> {
    const t0 = performance.now();
    const res = await fetch(this.url, { cache: 'no-store' });
    if (!res.ok) {
      throw new Error(`Tabix readFile failed: HTTP ${res.status}`);
    }
    const ab = await res.arrayBuffer();
    this.fetchMs += performance.now() - t0;
    this.httpRequests += 1;
    this.bytesTransferred += ab.byteLength;
    return new Uint8Array(ab);
  }
}

export class TabixVcfClient {
  private filehandle: MeteredRangeFilehandle;
  private tbiFilehandle: MeteredRangeFilehandle;
  private tabix: TabixIndexedFile;
  private refNames: Set<string> = new Set();
  fileSize = 0;

  constructor(vcfUrl: string, tbiUrl: string) {
    this.filehandle = new MeteredRangeFilehandle(vcfUrl);
    this.tbiFilehandle = new MeteredRangeFilehandle(tbiUrl);
    this.tabix = new TabixIndexedFile({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      filehandle: this.filehandle as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      tbiFilehandle: this.tbiFilehandle as any,
      // 1 byte (truthy) prevents @gmod/tabix `chunkCacheSize || 5MB` default fallback
      chunkCacheSize: 1,
    });
  }

  async init(): Promise<number> {
    const st = await this.filehandle.stat();
    this.fileSize = st.size;
    // Warm the .tbi index once (just like OzlVcfReader.open fetches the chunk index once)
    await this.tabix.getHeader();
    try {
      const names = await this.tabix.getReferenceSequenceNames();
      this.refNames = new Set(names);
    } catch {
      this.refNames = new Set();
    }
    this.filehandle.resetMetrics();
    this.tbiFilehandle.resetMetrics();
    return this.fileSize;
  }

  private resolveRefSeq(contig: string): string {
    if (this.refNames.has(contig)) return contig;
    const bare = contig.replace(/^chr/i, '');
    if (this.refNames.has(bare)) return bare;
    const prefixed = `chr${bare}`;
    if (this.refNames.has(prefixed)) return prefixed;
    return contig;
  }

  async queryRegion(
    contig: string,
    start: number,
    end: number,
    options?: { afBelow?: number }
  ): Promise<{ variants: TabixVariantRow[]; totalScanned: number; telemetry: QueryTelemetry }> {
    this.filehandle.resetMetrics();
    this.tbiFilehandle.resetMetrics();

    const refSeq = this.resolveRefSeq(contig);
    const variants: TabixVariantRow[] = [];
    let totalScanned = 0;
    const afBelow = options?.afBelow;

    const tWall0 = performance.now();
    // @gmod/tabix getLines uses 0-based half-open [start-1, end)
    await this.tabix.getLines(refSeq, Math.max(0, start - 1), end, (line: string) => {
      if (!line || line.charCodeAt(0) === 35) return;
      totalScanned++;

      // Fast tab scan for first 8 columns (avoids splitting 2,504 sample columns!)
      let p0 = line.indexOf('\t');
      if (p0 === -1) return;
      let p1 = line.indexOf('\t', p0 + 1);
      if (p1 === -1) return;
      const pos = parseInt(line.slice(p0 + 1, p1), 10);
      if (pos < start || pos > end) return;

      let p2 = line.indexOf('\t', p1 + 1);
      let p3 = line.indexOf('\t', p2 + 1);
      let p4 = line.indexOf('\t', p3 + 1);
      let p5 = line.indexOf('\t', p4 + 1);
      let p6 = line.indexOf('\t', p5 + 1);
      let p7 = line.indexOf('\t', p6 + 1);
      if (p7 === -1) p7 = line.length;

      const info = line.slice(p6 + 1, p7);
      let af = NaN;
      const afIdx = info.indexOf('AF=');
      if (afIdx !== -1 && (afIdx === 0 || info.charCodeAt(afIdx - 1) === 59)) {
        const valStart = afIdx + 3;
        let valEnd = info.indexOf(';', valStart);
        if (valEnd === -1) valEnd = info.length;
        const comma = info.indexOf(',', valStart);
        if (comma !== -1 && comma < valEnd) valEnd = comma;
        af = parseFloat(info.slice(valStart, valEnd));
      }

      if (afBelow !== undefined && !(af < afBelow)) {
        return;
      }

      const id = line.slice(p1 + 1, p2);
      const ref = line.slice(p2 + 1, p3);
      const alt = line.slice(p3 + 1, p4);
      const qualStr = line.slice(p4 + 1, p5);
      const qual = qualStr === '.' ? NaN : parseFloat(qualStr);
      const filterPass = line.slice(p5 + 1, p6) === 'PASS';

      variants.push({ pos, id, ref, alt, qual, filterPass, af });
    });

    const totalMs = performance.now() - tWall0;
    const fetchMs = this.filehandle.fetchMs + this.tbiFilehandle.fetchMs;
    const decodeMs = Math.max(0, totalMs - fetchMs);

    return {
      variants,
      totalScanned,
      telemetry: {
        bytesTransferred: this.filehandle.bytesTransferred + this.tbiFilehandle.bytesTransferred,
        httpRequests: this.filehandle.httpRequests + this.tbiFilehandle.httpRequests,
        fetchMs,
        decodeMs,
      },
    };
  }
}
