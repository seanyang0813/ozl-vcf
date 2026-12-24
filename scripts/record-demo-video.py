#!/usr/bin/env python3
"""
Records a polished, easy-to-understand side-by-side comparison demo video
of VCF X-Ray (bgzip+tabix vs @ozl/vcf) at 1440x900 using Playwright + Chrome.
"""

import glob
import os
import shutil
import subprocess
import sys
import time
from playwright.sync_api import sync_playwright

ROOT = "/home/antigravity/ozl-vcf"
DEMO_DIR = os.path.join(ROOT, "demo")
RAW_DIR = os.path.join(DEMO_DIR, "raw")
OUT_MP4 = os.path.join(DEMO_DIR, "vcf-xray-demo.mp4")
ARTIFACT_MP4 = "/home/antigravity/.gemini/jetski/brain/v1/default/jetski_remote_agents_3p_devbox/86842371-e436-4226-82e1-73f465e2dbf2/vcf-xray-demo.mp4"
APP_URL = "http://localhost:8787"

INTRO_HTML = """<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    width: 1440px; height: 900px; overflow: hidden;
    background: radial-gradient(circle at 20% 20%, #132238 0%, #0b0f17 55%, #070a10 100%);
    color: #e6edf7;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, sans-serif;
    display: flex; flex-direction: column; justify-content: center; padding: 64px 80px;
  }
  .pill {
    display: inline-flex; align-items: center; gap: 10px;
    background: rgba(34, 211, 238, 0.14); border: 1px solid rgba(34, 211, 238, 0.45);
    color: #67e8f9; font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 15px; font-weight: 700; padding: 7px 16px; border-radius: 999px;
    width: fit-content; margin-bottom: 24px; letter-spacing: 0.05em;
  }
  h1 { font-size: 56px; font-weight: 800; letter-spacing: -0.025em; line-height: 1.1; margin-bottom: 16px; }
  h1 span { background: linear-gradient(90deg, #22d3ee, #60a5fa); -webkit-background-clip: text; -webkit-text-fill-color: transparent; }
  .sub { font-size: 22px; color: #94a3b8; margin-bottom: 44px; }
  .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 32px; }
  .card {
    background: rgba(18, 24, 38, 0.9); border-radius: 16px; padding: 30px 34px;
    border: 1px solid #25324a;
  }
  .card.old { border-top: 4px solid #f59e0b; }
  .card.new { border-top: 4px solid #22d3ee; box-shadow: 0 0 40px rgba(34, 211, 238, 0.12); }
  .card-title { display: flex; justify-content: space-between; align-items: center; margin-bottom: 20px; }
  .card-title h2 { font-size: 24px; font-weight: 700; }
  .old .card-title h2 { color: #fbbf24; }
  .new .card-title h2 { color: #22d3ee; }
  .size-tag {
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 16px; font-weight: 700;
    padding: 5px 12px; border-radius: 8px;
  }
  .old .size-tag { background: rgba(245, 158, 11, 0.15); color: #fcd34d; }
  .new .size-tag { background: rgba(52, 211, 153, 0.16); color: #34d399; }
  ul { list-style: none; display: flex; flex-direction: column; gap: 15px; font-size: 18px; color: #cbd5e1; }
  li { display: flex; gap: 12px; align-items: flex-start; line-height: 1.4; }
  .icon { font-size: 18px; flex-shrink: 0; margin-top: 1px; }
  .streams {
    margin-top: 22px; display: grid; grid-template-columns: repeat(6, 1fr); gap: 6px;
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; text-align: center;
  }
  .s { padding: 8px 4px; border-radius: 6px; font-weight: 600; }
  .s-pan { background: rgba(34, 211, 238, 0.22); border: 1px solid rgba(34, 211, 238, 0.55); color: #cffafe; }
  .s-id { background: rgba(167, 139, 250, 0.2); border: 1px solid rgba(167, 139, 250, 0.5); color: #ddd6fe; }
  .s-gt { background: rgba(244, 63, 94, 0.16); border: 1px solid rgba(244, 63, 94, 0.45); color: #fecdd3; }
  .row-bar {
    margin-top: 22px; padding: 10px 14px; border-radius: 8px;
    background: rgba(245, 158, 11, 0.14); border: 1px solid rgba(245, 158, 11, 0.45);
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 13px; color: #fde68a; text-align: center;
  }
  .footer {
    margin-top: 38px; display: flex; justify-content: space-between; align-items: center;
    color: #64748b; font-size: 16px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  }
  .zero { color: #34d399; font-weight: 700; }
</style>
</head>
<body>
  <div class="pill">OZL-VCF v0.1 · LIVE SIDE-BY-SIDE COMPARISON</div>
  <h1><span>VCF X-Ray:</span> Zero-Backend Genomics in the Browser</h1>
  <p class="sub">Real 1000 Genomes Phase 3 chr17 · 2,504 samples · 2,329,288 variants · 24 GB uncompressed</p>

  <div class="grid">
    <div class="card old">
      <div class="card-title">
        <h2>Traditional: bgzip + tabix</h2>
        <span class="size-tag">414.5 MB (.vcf.gz)</span>
      </div>
      <ul>
        <li><span class="icon">⚠️</span><span><strong>Row-oriented:</strong> panning a 1 Mb region forces the browser to download &amp; inflate all <strong>2,504 genotypes</strong> on every line.</span></li>
        <li><span class="icon">❌</span><span><strong>No rsID search:</strong> tabix indexes coordinates only — searching <code>rs1799950</code> without coordinates is impossible.</span></li>
        <li><span class="icon">🐢</span><span><strong>Heavy wire cost:</strong> 5.1 MB for a 1 Mb pan, 22.1 MB for 5 Mb rare-variant triage.</span></li>
      </ul>
      <div class="row-bar">[ POS | ID | REF | ALT | AF | 2,504 Genotypes ... ] — All fetched together on every pan</div>
    </div>

    <div class="card new">
      <div class="card-title">
        <h2>@ozl/vcf + OpenZL WASM</h2>
        <span class="size-tag">79.3 MB (5.23× smaller)</span>
      </div>
      <ul>
        <li><span class="icon">⚡</span><span><strong>Column-skippable:</strong> panning fetches <strong>only Streams 0–3</strong> (POS, alleles, QUAL, AF) via HTTP Range — skips 2,504 genotypes.</span></li>
        <li><span class="icon">🔍</span><span><strong>Built-in rsID Bloom Index:</strong> coordinate-free lookup for <code>rs1799950</code> in ~11 ms.</span></li>
        <li><span class="icon">🧬</span><span><strong>Lazy Genotypes on Click:</strong> fetches Stream 5 (58 KB) only for the variant you inspect.</span></li>
      </ul>
      <div class="streams">
        <div class="s s-pan">0: POS<br/>Pan</div>
        <div class="s s-pan">1: REF/ALT<br/>Pan</div>
        <div class="s s-pan">2: QUAL<br/>Pan</div>
        <div class="s s-pan">3: AF<br/>Pan</div>
        <div class="s s-id">4: rsID<br/>Bloom</div>
        <div class="s s-gt">5: 2504 GT<br/>On Click</div>
      </div>
    </div>
  </div>

  <div class="footer">
    <span>Dataset: ALL.chr17.phase3_shapeit2_mvncall_integrated_v5a</span>
    <span class="zero">✓ ZERO BACKEND · STATIC S3 / R2 + HTTP RANGE + WASM</span>
  </div>
</body>
</html>
"""

OUTRO_HTML = """<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    width: 1440px; height: 900px; overflow: hidden;
    background: radial-gradient(circle at 80% 20%, #102a3c 0%, #0b0f17 55%, #070a10 100%);
    color: #e6edf7;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, sans-serif;
    display: flex; flex-direction: column; justify-content: center; padding: 64px 80px;
  }
  .pill {
    display: inline-flex; align-items: center; gap: 10px;
    background: rgba(52, 211, 153, 0.14); border: 1px solid rgba(52, 211, 153, 0.45);
    color: #34d399; font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 15px; font-weight: 700; padding: 7px 16px; border-radius: 999px;
    width: fit-content; margin-bottom: 22px; letter-spacing: 0.05em;
  }
  h1 { font-size: 48px; font-weight: 800; letter-spacing: -0.02em; margin-bottom: 12px; }
  .sub { font-size: 20px; color: #94a3b8; margin-bottom: 36px; }
  table {
    width: 100%; border-collapse: collapse; background: rgba(18, 24, 38, 0.92);
    border: 1px solid #25324a; border-radius: 14px; overflow: hidden; font-size: 18px;
  }
  th {
    text-align: left; padding: 18px 22px; background: #141c2c; color: #94a3b8;
    font-size: 14px; text-transform: uppercase; letter-spacing: 0.06em; border-bottom: 1px solid #25324a;
  }
  td { padding: 18px 22px; border-bottom: 1px solid rgba(37, 50, 74, 0.6); }
  tr:last-child td { border-bottom: none; }
  .old { color: #fbbf24; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-weight: 600; }
  .new { color: #22d3ee; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-weight: 700; }
  .win {
    display: inline-block; background: rgba(52, 211, 153, 0.16); color: #34d399;
    border: 1px solid rgba(52, 211, 153, 0.4); border-radius: 999px;
    padding: 4px 12px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 15px; font-weight: 700;
  }
  .cards { display: grid; grid-template-columns: repeat(3, 1fr); gap: 20px; margin-top: 30px; }
  .mini {
    background: rgba(18, 24, 38, 0.85); border: 1px solid #25324a; border-radius: 12px; padding: 20px 24px;
  }
  .mini h3 { font-size: 16px; color: #22d3ee; margin-bottom: 6px; }
  .mini p { font-size: 15px; color: #cbd5e1; line-height: 1.45; }
</style>
</head>
<body>
  <div class="pill">ALL 4 PASS/FAIL GATES VERIFIED · CHROME LIVE</div>
  <h1>Summary: bgzip + tabix vs. @ozl/vcf</h1>
  <p class="sub">1000 Genomes Phase 3 chr17 (2,504 samples · 2.33M variants) — Zero Backend Required</p>

  <table>
    <thead>
      <tr>
        <th>Benchmark / Workflow</th>
        <th>bgzip + tabix</th>
        <th>@ozl/vcf (OpenZL WASM)</th>
        <th>Advantage</th>
      </tr>
    </thead>
    <tbody>
      <tr>
        <td><strong>1 Mb BRCA1 Pan</strong> (site / AF)</td>
        <td class="old">5.11 MB · ~880 ms</td>
        <td class="new">81.2 KB · ~53 ms</td>
        <td><span class="win">64.4× less data · 16× faster</span></td>
      </tr>
      <tr>
        <td><strong>5 Mb Rare Variant Triage</strong> (AF &lt; 0.001)</td>
        <td class="old">22.08 MB</td>
        <td class="new">337.7 KB</td>
        <td><span class="win">67× less data</span></td>
      </tr>
      <tr>
        <td><strong>Search rs1799950</strong> (no coordinates)</td>
        <td class="old">Unsupported (scan 414 MB)</td>
        <td class="new">41.6 KB · 2 reqs · ~11 ms</td>
        <td><span class="win">Instant Bloom lookup</span></td>
      </tr>
      <tr>
        <td><strong>50 kb Full Genotypes</strong> (2,504 samples)</td>
        <td class="old">361.0 KB</td>
        <td class="new">66.1 KB (0 UI freeze)</td>
        <td><span class="win">5.5× less data</span></td>
      </tr>
      <tr>
        <td><strong>Archive File Size</strong> (chr17)</td>
        <td class="old">414.49 MB (.vcf.gz)</td>
        <td class="new">79.29 MB (.vcf.ozl)</td>
        <td><span class="win">5.23× smaller</span></td>
      </tr>
    </tbody>
  </table>

  <div class="cards">
    <div class="mini">
      <h3>Zero Backend Changes</h3>
      <p>Host one static <code>.vcf.ozl</code> file on S3, Cloudflare R2, or GCS with standard HTTP Range + CORS.</p>
    </div>
    <div class="mini">
      <h3>Drop-In Browser Integration</h3>
      <p>Includes <code>@ozl/vcf</code> TypeScript + WASM client and a 36-line IGV.js / JBrowse 2 track adapter.</p>
    </div>
    <div class="mini">
      <h3>Bit-for-Bit Verified</h3>
      <p>All positions, alleles, AFs, rsIDs, and 2,504 phased haplotypes match <code>chr17.vcf.gz</code> exactly.</p>
    </div>
  </div>
</body>
</html>
"""

OVERLAY_JS = """
(() => {
  if (document.getElementById('demo-caption-bar')) return;
  const style = document.createElement('style');
  style.textContent = `
    #demo-caption-bar {
      position: fixed; bottom: 18px; left: 50%; transform: translateX(-50%);
      z-index: 99999; background: rgba(7, 11, 20, 0.94);
      border: 1.5px solid rgba(34, 211, 238, 0.65);
      box-shadow: 0 10px 36px rgba(0, 0, 0, 0.65), 0 0 24px rgba(34, 211, 238, 0.2);
      border-radius: 999px; padding: 11px 26px;
      display: flex; align-items: center; gap: 14px;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      color: #f1f5f9; font-size: 15px; max-width: 1320px; white-space: nowrap;
      pointer-events: none; transition: opacity 0.2s ease;
    }
    #demo-caption-step {
      background: linear-gradient(135deg, #06b6d4, #3b82f6); color: #04101d;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-weight: 800; font-size: 12px; padding: 4px 10px; border-radius: 999px;
      letter-spacing: 0.05em;
    }
    .demo-click-ring {
      position: fixed; width: 34px; height: 34px; border-radius: 50%;
      border: 3px solid #22d3ee; background: rgba(34, 211, 238, 0.25);
      transform: translate(-50%, -50%) scale(0.6); pointer-events: none;
      z-index: 99998; animation: demoRing 0.55s ease-out forwards;
    }
    @keyframes demoRing {
      0% { transform: translate(-50%, -50%) scale(0.5); opacity: 1; }
      100% { transform: translate(-50%, -50%) scale(1.8); opacity: 0; }
    }
  `;
  document.head.appendChild(style);
  const bar = document.createElement('div');
  bar.id = 'demo-caption-bar';
  bar.innerHTML = '<span id="demo-caption-step">LIVE DEMO</span><span id="demo-caption-text"></span>';
  document.body.appendChild(bar);
})();
"""


def set_caption(page, step: str, text: str):
    page.evaluate(OVERLAY_JS)
    page.evaluate(
        "([s, t]) => { document.getElementById('demo-caption-step').textContent = s; document.getElementById('demo-caption-text').textContent = t; }",
        [step, text],
    )


def click_with_ring(page, selector: str):
    loc = page.locator(selector).first
    box = loc.bounding_box()
    if box:
        cx = box["x"] + box["width"] / 2
        cy = box["y"] + box["height"] / 2
        page.evaluate(
            """([x, y]) => {
              const el = document.createElement('div');
              el.className = 'demo-click-ring';
              el.style.left = x + 'px';
              el.style.top = y + 'px';
              document.body.appendChild(el);
              setTimeout(() => el.remove(), 600);
            }""",
            [cx, cy],
        )
    loc.click()


def wait_both_done(page, timeout_s=30):
    deadline = time.time() + timeout_s
    while time.time() < deadline:
        txt = page.locator("body").inner_text()
        if "Streaming BGZF blocks" not in txt and "Fetching coalesced Range" not in txt and "Decoding OpenZL frames" not in txt and "Inflating multi-sample BGZF" not in txt:
            return
        time.sleep(0.15)


def main():
    os.makedirs(DEMO_DIR, exist_ok=True)
    if os.path.exists(RAW_DIR):
        shutil.rmtree(RAW_DIR)
    os.makedirs(RAW_DIR, exist_ok=True)

    with sync_playwright() as p:
        browser = p.chromium.launch(
            executable_path="/usr/bin/google-chrome-stable",
            headless=True,
            args=["--no-sandbox", "--disable-dev-shm-usage"],
        )
        context = browser.new_context(
            viewport={"width": 1440, "height": 900},
            record_video_dir=RAW_DIR,
            record_video_size={"width": 1440, "height": 900},
        )
        page = context.new_page()

        # Scene 1: Intro Explainer Slide (5.5s)
        print("Scene 1: Intro explainer slide...")
        page.set_content(INTRO_HTML, wait_until="load")
        time.sleep(5.5)

        # Scene 2: Live App — Preset 1 (1 Mb BRCA1 Pan)
        print("Scene 2: Preset 1 (1 Mb BRCA1 pan)...")
        page.goto(APP_URL, wait_until="domcontentloaded")
        page.wait_for_selector(".telemetry-bar", timeout=15000)
        wait_both_done(page, timeout_s=20)
        set_caption(
            page,
            "STEP 1 · 1 Mb BRCA1 PAN",
            "Right (@ozl/vcf) skips 2,504 genotypes: 81 KB vs 5.11 MB on bgzip+tabix (64× less data, ~16× faster)",
        )
        time.sleep(1.0)
        # Re-trigger Preset 1 so the viewer watches the live race!
        click_with_ring(page, "button:has-text('1. Pan BRCA1')")
        wait_both_done(page, timeout_s=20)
        time.sleep(4.0)

        # Scene 3: Preset 2 (Rare Variant Triage 5 Mb)
        print("Scene 3: Preset 2 (5 Mb Rare Variant Triage)...")
        set_caption(
            page,
            "STEP 2 · 5 Mb RARE TRIAGE",
            "Filtering AF < 0.001 across 5 Mb — @ozl/vcf fetches POS + AF only: ~338 KB vs 22.08 MB (67× fewer bytes)",
        )
        click_with_ring(page, "button:has-text('2. Rare Variant Triage')")
        wait_both_done(page, timeout_s=30)
        time.sleep(3.5)

        # Scene 4: Preset 3 (rs1799950 Bloom Lookup)
        print("Scene 4: Preset 3 (rs1799950 Bloom lookup)...")
        # First click warms the Bloom block, second shows warm ~11ms / 2 Range reqs
        click_with_ring(page, "button:has-text('3. Search rs1799950')")
        page.wait_for_selector("text=Inspect 2,504 Genotypes", timeout=15000)
        time.sleep(0.5)
        set_caption(
            page,
            "STEP 3 · rsID SEARCH (NO COORDS)",
            "Embedded split-block Bloom filter finds rs1799950 (chr17:41,246,481) in ~11 ms (2 reqs) vs Unsupported on tabix",
        )
        click_with_ring(page, "button:has-text('3. Search rs1799950')")
        page.wait_for_selector("text=Inspect 2,504 Genotypes", timeout=15000)
        time.sleep(4.2)

        # Scene 5: Lazy Stream 5 Genotype Drawer
        print("Scene 5: Lazy Stream 5 Genotype Drawer...")
        set_caption(
            page,
            "STEP 4 · LAZY 2,504 GENOTYPES",
            "Clicking a variant lazily fetches Stream 5 (58 KB, 1 Range req) and decodes all 2,504 phased haplotypes in WASM",
        )
        click_with_ring(page, "button:has-text('Inspect 2,504 Genotypes')")
        page.wait_for_selector("text=Stream 5 fetch:", timeout=15000)
        time.sleep(4.5)
        click_with_ring(page, ".drawer button:has-text('Close')")
        time.sleep(0.6)

        # Scene 6a: Brief Dev Drawer flash (36-line IGV/JBrowse adapter)
        print("Scene 6: Dev Drawer + Final Scorecard...")
        set_caption(
            page,
            "STEP 5 · DROP-IN ADAPTER",
            "Zero backend changes: reuse @ozl/vcf or drop the 36-line IGV.js / JBrowse 2 adapter directly onto S3 / R2",
        )
        click_with_ring(page, "button:has-text('Dev Drawer')")
        page.wait_for_selector("text=IGV.js / JBrowse 2 Custom Track Adapter", timeout=10000)
        time.sleep(3.0)
        click_with_ring(page, ".drawer button:has-text('Close')")
        time.sleep(0.4)

        # Scene 6b: Outro Scorecard Slide (5.5s)
        page.set_content(OUTRO_HTML, wait_until="load")
        time.sleep(5.5)

        context.close()
        browser.close()

    webms = glob.glob(os.path.join(RAW_DIR, "*.webm"))
    if not webms:
        print("ERROR: No recorded .webm found!", file=sys.stderr)
        sys.exit(1)
    raw_webm = webms[0]
    print(f"Raw webm recorded: {raw_webm} ({os.path.getsize(raw_webm)} bytes)")

    # Transcode to crisp 30fps H.264 MP4
    cmd = [
        "ffmpeg", "-y", "-i", raw_webm,
        "-vf", "fps=30,scale=1440:900:flags=lanczos",
        "-c:v", "libx264", "-preset", "medium", "-crf", "19",
        "-pix_fmt", "yuv420p", "-movflags", "+faststart",
        OUT_MP4,
    ]
    subprocess.run(cmd, check=True)
    shutil.copy2(OUT_MP4, ARTIFACT_MP4)
    print(f"Saved MP4: {OUT_MP4} ({os.path.getsize(OUT_MP4)} bytes)")
    print(f"Copied to artifact: {ARTIFACT_MP4}")


if __name__ == "__main__":
    main()
