#!/usr/bin/env python3
"""
Builds a fair, static, HTTP-Range-friendly 16-shard rsID sidecar index for bgzip+tabix.
Format:
  - <prefix>.rsid.bin: 16 gzip-compressed JSON bucket maps { rsid: pos } concatenated contiguously.
  - <prefix>.rsid.idx.json: { contig, num_shards: 16, offsets: [...], lengths: [...] }
Lookup flow for bgzip+tabix + rsID sidecar:
  1) Fetch .rsid.idx.json once on open() (~500 B).
  2) On search(rsid): hash(rsid) & 15 -> 1 HTTP Range fetch of that shard -> get exact POS -> 1 Tabix range fetch!
"""
import gzip
import json
import os
import sys

def fnv1a_32(s: str) -> int:
    h = 0x811c9dc5
    for b in s.encode("utf-8"):
        h ^= b
        h = (h * 0x01000193) & 0xFFFFFFFF
    return h

def build_sidecar(vcf_gz: str, out_prefix: str, num_shards: int = 16):
    buckets = [{} for _ in range(num_shards)]
    contig = ""
    total_ids = 0
    with gzip.open(vcf_gz, "rb") as f:
        for line in f:
            if line.startswith(b"#"):
                continue
            parts = line.split(b"\t", 3)
            if not contig:
                contig = parts[0].decode("ascii")
            id_field = parts[2].decode("ascii")
            if id_field == "." or not id_field:
                continue
            pos = int(parts[1])
            for tok in id_field.split(";"):
                if tok and tok != ".":
                    sh = fnv1a_32(tok) % num_shards
                    buckets[sh][tok] = pos
                    total_ids += 1

    bin_path = out_prefix + ".rsid.bin"
    idx_path = out_prefix + ".rsid.idx.json"
    offsets = []
    lengths = []
    cursor = 0
    with open(bin_path, "wb") as out:
        for sh in range(num_shards):
            raw = json.dumps(buckets[sh], separators=(",", ":")).encode("utf-8")
            comp = gzip.compress(raw, compresslevel=6)
            offsets.append(cursor)
            lengths.append(len(comp))
            out.write(comp)
            cursor += len(comp)

    meta = {
        "contig": contig,
        "num_shards": num_shards,
        "total_ids": total_ids,
        "bin_bytes": cursor,
        "offsets": offsets,
        "lengths": lengths,
    }
    with open(idx_path, "w") as mf:
        json.dump(meta, mf, indent=2)
    print(f"Built rsID sidecar for {os.path.basename(vcf_gz)}: {total_ids:,} IDs, {cursor/1024/1024:.2f} MB across {num_shards} shards (avg {cursor/num_shards/1024:.1f} KB/shard)")

if __name__ == "__main__":
    if len(sys.argv) < 3:
        print("Usage: build-rsid-sidecar.py <input.vcf.gz> <out_prefix>")
        sys.exit(1)
    build_sidecar(sys.argv[1], sys.argv[2])
