#!/usr/bin/env python3
"""
Reproducible Chromium CDP Network-Emulated Benchmark Suite for ozl-vcf v0.2 vs bgzip+tabix.
Measures:
  - 3 sample counts: 100 (chr22_100s), 2,504 (chr17 & chr22), 3,202 (NYGC 30x GRCh38 chr22)
  - 2 network profiles:
      * Fast Broadband: 100 Mbps down / 20 Mbps up / 15 ms RTT
      * High-Latency Mobile: 10 Mbps down / 2 Mbps up / 120 ms RTT
  - Cold browser session (fresh context + open + first query) & Warm browser session
  - 5 workloads:
      1) 1 Mb Pan (site/AF)
      2) 5 Mb Rare Variant Triage (AF < 0.001)
      3) 50 kb Full Genotypes
      4) rsID Lookup (@ozl/vcf 16-shard Bloom vs bgzip+tabix+16-shard rsID sidecar)
      5) 100-Region Exon/Gene Batch Query (@ozl/vcf Query Planner vs bgzip+tabix)
"""
import json
import os
import sys
import time
from playwright.sync_api import sync_playwright

BENCH_URL = "http://localhost:8787/?bench=1"
DATA_BASE = "http://localhost:8787/data/corpus"
OUT_JSON = "/home/antigravity/ozl-vcf/benchmark/browser_results.json"

NETWORK_PROFILES = {
    "broadband_15ms": {
        "label": "Fast Broadband (100 Mbps, 15 ms RTT)",
        "latency": 15,
        "downloadThroughput": int(100 * 1024 * 1024 / 8),
        "uploadThroughput": int(20 * 1024 * 1024 / 8),
    },
    "mobile_120ms": {
        "label": "High-Latency Mobile (10 Mbps, 120 ms RTT)",
        "latency": 120,
        "downloadThroughput": int(10 * 1024 * 1024 / 8),
        "uploadThroughput": int(2 * 1024 * 1024 / 8),
    },
}

DATASETS = [
    {
        "id": "1kgp3_chr22_100s",
        "label": "1000G Phase 3 chr22 (100 samples)",
        "samples": 100,
        "contig": "22",
        "vcf": "1kgp3_chr22_100s.vcf.gz",
        "ozl": "1kgp3_chr22_100s.vcf.ozl",
        "rsid_prefix": "1kgp3_chr22_100s",
        "pan_1mb": [20000000, 21000000],
        "pan_1mb_warm": [22000000, 23000000],
        "triage_5mb": [20000000, 25000000],
        "gt_50kb": [26000000, 26050000],
        "rsid_query": "rs5746647",
        "rsid_query_warm": "rs200965182",
        "batch_start": 20000000,
    },
    {
        "id": "1kgp3_chr17_2504s",
        "label": "1000G Phase 3 chr17 (2,504 samples)",
        "samples": 2504,
        "contig": "17",
        "vcf": "1kgp3_chr17.vcf.gz",
        "ozl": "1kgp3_chr17.vcf.ozl",
        "rsid_prefix": "1kgp3_chr17",
        "pan_1mb": [41196312, 42196312],
        "pan_1mb_warm": [43000000, 44000000],
        "triage_5mb": [40000000, 45000000],
        "gt_50kb": [46000000, 46050000],
        "rsid_query": "rs1799950",
        "rsid_query_warm": "rs531230798",
        "batch_start": 40000000,
    },
    {
        "id": "nygc30x_chr22_3202s",
        "label": "1000G 30x NYGC GRCh38 chr22 (3,202 samples)",
        "samples": 3202,
        "contig": "chr22",
        "vcf": "nygc30x_chr22_3202s.vcf.gz",
        "ozl": "nygc30x_chr22_3202s.vcf.ozl",
        "rsid_prefix": None,  # NYGC uses CHROM:POS:REF:ALT IDs
        "pan_1mb": [20000000, 21000000],
        "pan_1mb_warm": [22000000, 23000000],
        "triage_5mb": [20000000, 25000000],
        "gt_50kb": [26000000, 26050000],
        "rsid_query": None,
        "rsid_query_warm": None,
        "batch_start": 20000000,
    },
]


def make_100_exon_regions(base_pos: int):
    # 100 realistic 1.5 kb exons spaced every 25 kb across a 2.5 Mb locus
    return [{"start": base_pos + i * 25000, "end": base_pos + i * 25000 + 1500} for i in range(100)]


def apply_cdp_network(context, page, profile):
    cdp = context.new_cdp_session(page)
    cdp.send("Network.enable")
    cdp.send("Network.setCacheDisabled", {"cacheDisabled": True})
    cdp.send(
        "Network.emulateNetworkConditions",
        {
            "offline": False,
            "latency": profile["latency"],
            "downloadThroughput": profile["downloadThroughput"],
            "uploadThroughput": profile["uploadThroughput"],
        },
    )
    return cdp


def run_benchmark():
    results = {
        "generated_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "network_profiles": NETWORK_PROFILES,
        "runs": [],
    }

    with sync_playwright() as p:
        browser = p.chromium.launch(
            executable_path="/usr/bin/google-chrome-stable",
            headless=True,
            args=["--no-sandbox", "--disable-dev-shm-usage"],
        )

        for ds in DATASETS:
            ozl_path = f"/home/antigravity/ozl-vcf/data/corpus/{ds['ozl']}"
            if not os.path.exists(ozl_path):
                print(f"Skipping missing dataset {ds['id']} ({ozl_path})")
                continue

            for net_key, profile in NETWORK_PROFILES.items():
                print(f"\n=== {ds['label']} | {profile['label']} ===")
                entry = {
                    "dataset": ds["id"],
                    "label": ds["label"],
                    "samples": ds["samples"],
                    "network": net_key,
                    "network_label": profile["label"],
                    "workloads": {},
                }

                # 1) COLD session (fresh context, open + first 1 Mb pan)
                ctx_cold = browser.new_context()
                page_cold = ctx_cold.new_page()
                page_cold.goto(BENCH_URL, wait_until="load")
                apply_cdp_network(ctx_cold, page_cold, profile)

                ozl_open = page_cold.evaluate(
                    "url => window.__vcfBench.openOzl(url)",
                    f"{DATA_BASE}/{ds['ozl']}",
                )
                ozl_cold_pan = page_cold.evaluate(
                    "([s, e]) => window.__vcfBench.runOzlRegion(s, e, ['pos','alleles','qual','af'], undefined, true)",
                    ds["pan_1mb"],
                )
                tab_open = page_cold.evaluate(
                    "([v, t, r]) => window.__vcfBench.openTabix(v, t, r)",
                    [
                        f"{DATA_BASE}/{ds['vcf']}",
                        f"{DATA_BASE}/{ds['vcf']}.tbi",
                        f"{DATA_BASE}/{ds['rsid_prefix']}" if ds["rsid_prefix"] else None,
                    ],
                )
                tab_cold_pan = page_cold.evaluate(
                    "([c, s, e]) => window.__vcfBench.runTabixRegion(c, s, e)",
                    [ds["contig"], ds["pan_1mb"][0], ds["pan_1mb"][1]],
                )
                entry["cold_open_plus_pan1mb"] = {
                    "ozl_open_ms": ozl_open["openMs"],
                    "ozl_open_bytes": ozl_open["openBytes"],
                    "ozl_pan_ms": ozl_cold_pan["wallMs"],
                    "ozl_total_cold_ms": ozl_open["openMs"] + ozl_cold_pan["wallMs"],
                    "ozl_pan_bytes": ozl_cold_pan["bytesTransferred"],
                    "ozl_pan_reqs": ozl_cold_pan["httpRequests"],
                    "tabix_open_ms": tab_open["openMs"],
                    "tabix_pan_ms": tab_cold_pan["wallMs"],
                    "tabix_total_cold_ms": tab_open["openMs"] + tab_cold_pan["wallMs"],
                    "tabix_pan_bytes": tab_cold_pan["bytesTransferred"],
                    "tabix_pan_reqs": tab_cold_pan["httpRequests"],
                }
                print(
                    f"  [Cold Open+1Mb Pan] ozl={entry['cold_open_plus_pan1mb']['ozl_total_cold_ms']:.0f}ms ({ozl_cold_pan['httpRequests']} req, {ozl_cold_pan['bytesTransferred']/1024:.1f}KB) "
                    f"vs tabix={entry['cold_open_plus_pan1mb']['tabix_total_cold_ms']:.0f}ms ({tab_cold_pan['httpRequests']} req, {tab_cold_pan['bytesTransferred']/1024/1024:.2f}MB)"
                )

                # 2) WARM session workloads on the already-opened readers (non-overlapping uncached loci)
                # Workload 1: Warm 1 Mb Pan
                w1_ozl = page_cold.evaluate(
                    "([s, e]) => window.__vcfBench.runOzlRegion(s, e, ['pos','alleles','qual','af'], undefined, true)",
                    ds["pan_1mb_warm"],
                )
                w1_tab = page_cold.evaluate(
                    "([c, s, e]) => window.__vcfBench.runTabixRegion(c, s, e)",
                    [ds["contig"], ds["pan_1mb_warm"][0], ds["pan_1mb_warm"][1]],
                )
                entry["workloads"]["pan_1mb"] = {"ozl": w1_ozl, "tabix": w1_tab}
                print(
                    f"  [Warm 1 Mb Pan]     ozl={w1_ozl['wallMs']:.0f}ms ({w1_ozl['httpRequests']} req, {w1_ozl['bytesTransferred']/1024:.1f}KB) "
                    f"vs tabix={w1_tab['wallMs']:.0f}ms ({w1_tab['httpRequests']} req, {w1_tab['bytesTransferred']/1024/1024:.2f}MB)"
                )

                # Workload 2: Warm 5 Mb Rare Variant Triage (AF < 0.001)
                w2_ozl = page_cold.evaluate(
                    "([s, e]) => window.__vcfBench.runOzlRegion(s, e, ['pos','af'], 0.001, true)",
                    ds["triage_5mb"],
                )
                w2_tab = page_cold.evaluate(
                    "([c, s, e]) => window.__vcfBench.runTabixRegion(c, s, e, 0.001)",
                    [ds["contig"], ds["triage_5mb"][0], ds["triage_5mb"][1]],
                )
                entry["workloads"]["rare_triage_5mb"] = {"ozl": w2_ozl, "tabix": w2_tab}
                print(
                    f"  [Warm 5 Mb Triage]  ozl={w2_ozl['wallMs']:.0f}ms ({w2_ozl['httpRequests']} req, {w2_ozl['bytesTransferred']/1024:.1f}KB) "
                    f"vs tabix={w2_tab['wallMs']:.0f}ms ({w2_tab['httpRequests']} req, {w2_tab['bytesTransferred']/1024/1024:.2f}MB)"
                )

                # Workload 3: Warm 50 kb Full Genotypes
                w3_ozl = page_cold.evaluate(
                    "([s, e]) => window.__vcfBench.runOzlRegion(s, e, ['pos','alleles','qual','af','gt'], undefined, true)",
                    ds["gt_50kb"],
                )
                w3_tab = page_cold.evaluate(
                    "([c, s, e]) => window.__vcfBench.runTabixRegion(c, s, e)",
                    [ds["contig"], ds["gt_50kb"][0], ds["gt_50kb"][1]],
                )
                entry["workloads"]["full_gt_50kb"] = {"ozl": w3_ozl, "tabix": w3_tab}
                print(
                    f"  [Warm 50kb Full-GT] ozl={w3_ozl['wallMs']:.0f}ms ({w3_ozl['httpRequests']} req, {w3_ozl['bytesTransferred']/1024:.1f}KB) "
                    f"vs tabix={w3_tab['wallMs']:.0f}ms ({w3_tab['httpRequests']} req, {w3_tab['bytesTransferred']/1024:.1f}KB)"
                )

                # Workload 4: rsID Lookup (Cold Shard + Warm Shard on a second same-shard rsID) vs Fair bgzip+tabix+Sidecar
                if ds["rsid_query"] and ds["rsid_prefix"]:
                    w4_ozl_cold = page_cold.evaluate(
                        "id => window.__vcfBench.runOzlRsId(id, true)",
                        ds["rsid_query"],
                    )
                    w4_ozl_warm = page_cold.evaluate(
                        "id => window.__vcfBench.runOzlRsId(id, true)",
                        ds["rsid_query_warm"],
                    )
                    w4_tab_cold = page_cold.evaluate(
                        "id => window.__vcfBench.runTabixRsIdSidecar(id, true)",
                        ds["rsid_query"],
                    )
                    w4_tab_warm = page_cold.evaluate(
                        "id => window.__vcfBench.runTabixRsIdSidecar(id, false)",
                        ds["rsid_query_warm"],
                    )
                    entry["workloads"]["rsid_lookup"] = {
                        "rsid": ds["rsid_query"],
                        "rsid_warm": ds["rsid_query_warm"],
                        "ozl_cold": w4_ozl_cold,
                        "ozl_warm": w4_ozl_warm,
                        "tabix_sidecar_cold": w4_tab_cold,
                        "tabix_sidecar_warm": w4_tab_warm,
                    }
                    print(
                        f"  [rsID Cold]         ozl={w4_ozl_cold['wallMs']:.0f}ms ({w4_ozl_cold['httpRequests']} req, {w4_ozl_cold['bytesTransferred']/1024:.1f}KB) "
                        f"vs tabix+sidecar={w4_tab_cold['wallMs']:.0f}ms ({w4_tab_cold['httpRequests']} req, {w4_tab_cold['bytesTransferred']/1024:.1f}KB)"
                    )
                    print(
                        f"  [rsID Warm]         ozl={w4_ozl_warm['wallMs']:.0f}ms ({w4_ozl_warm['httpRequests']} req, {w4_ozl_warm['bytesTransferred']/1024:.1f}KB) "
                        f"vs tabix+sidecar={w4_tab_warm['wallMs']:.0f}ms ({w4_tab_warm['httpRequests']} req, {w4_tab_warm['bytesTransferred']/1024:.1f}KB)"
                    )

                # Workload 5: 100-Region Exon Batch Query (Query Planner vs Tabix)
                exon_regions = make_100_exon_regions(ds["batch_start"])
                w5_ozl = page_cold.evaluate(
                    "regs => window.__vcfBench.runOzlMultiRegion(regs, ['pos','alleles','qual','af'], true)",
                    exon_regions,
                )
                w5_tab = page_cold.evaluate(
                    "([c, regs]) => window.__vcfBench.runTabixMultiRegion(c, regs)",
                    [ds["contig"], exon_regions],
                )
                entry["workloads"]["batch_100_regions"] = {"ozl": w5_ozl, "tabix": w5_tab}
                print(
                    f"  [100-Region Batch]  ozl={w5_ozl['wallMs']:.0f}ms ({w5_ozl['httpRequests']} req, {w5_ozl['uniqueChunks']} chunks, {w5_ozl['bytesTransferred']/1024:.1f}KB) "
                    f"vs tabix={w5_tab['wallMs']:.0f}ms ({w5_tab['httpRequests']} req, {w5_tab['bytesTransferred']/1024/1024:.2f}MB)"
                )

                results["runs"].append(entry)
                ctx_cold.close()

        browser.close()

    with open(OUT_JSON, "w") as f:
        json.dump(results, f, indent=2)
    print(f"\nSaved full browser latency results to {OUT_JSON}")


if __name__ == "__main__":
    run_benchmark()
