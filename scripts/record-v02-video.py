#!/usr/bin/env python3
"""
Records a smooth ~35-45s 1440x900 H.264 walkthrough video of the ozl-vcf v0.2
4-tab showcase (3-Way Live Race, Public Genome Browser, Static/Hybrid/Server).
"""
import os
import shutil
import subprocess
import tempfile
from playwright.sync_api import sync_playwright

OUT_REPO = "/home/antigravity/ozl-vcf/demo/ozl-vcf-v02-walkthrough.mp4"
OUT_ART = "/home/antigravity/.gemini/jetski/brain/v1/default/jetski_remote_agents_3p_devbox/86842371-e436-4226-82e1-73f465e2dbf2/ozl-vcf-v02-walkthrough.mp4"


def main():
    os.makedirs(os.path.dirname(OUT_REPO), exist_ok=True)
    tmp_dir = tempfile.mkdtemp(prefix="ozl_v02_vid_")
    webm_path = None

    with sync_playwright() as p:
        browser = p.chromium.launch(
            executable_path="/usr/bin/google-chrome-stable",
            headless=True,
            args=["--no-sandbox", "--disable-dev-shm-usage"],
        )
        ctx = browser.new_context(
            viewport={"width": 1440, "height": 900},
            record_video_dir=tmp_dir,
            record_video_size={"width": 1440, "height": 900},
        )
        page = ctx.new_page()

        # Scene 1: 3-Way Live Race (auto-runs 5-Chr Clinical Panel)
        page.goto("http://localhost:8787/#/race", wait_until="networkidle")
        page.wait_for_timeout(4500)

        # Click Cross-Chr rs429358 (APOE e4)
        page.click('button:has-text("Cross-Chr rs429358")')
        page.wait_for_timeout(4000)

        # Click 100-Exon Batch Query
        page.click('button:has-text("100-Exon Batch")')
        page.wait_for_timeout(4500)

        # Scene 2: Public Genome Browser (gnomAD/Ensembl-style + 3-col Reality Check)
        page.click('button[role="tab"]:has-text("Public Genome Browser")')
        page.wait_for_timeout(3000)

        # Click rs429358 chip -> auto-loads APOE + 2,504-sample genotype inspector
        page.click('button:has-text("rs429358")')
        page.wait_for_timeout(4500)

        # Click BRCA1 gene chip
        page.click('button.gene-chip:has-text("BRCA1")')
        page.wait_for_timeout(3500)

        # Click rs1799950 chip -> opens BRCA1 Q356R 2,504-sample genotype inspector
        page.click('button:has-text("rs1799950")')
        page.wait_for_timeout(4000)

        # Scene 3: 3-Config Deployment & Benchmarks (Static / Hybrid / Server)
        page.click('button[role="tab"]:has-text("Static / Hybrid / Server")')
        page.wait_for_timeout(3500)

        # Smooth scroll down to show Chromium CDP Mobile 120ms RTT latency charts
        page.evaluate("window.scrollTo({ top: 440, behavior: 'smooth' })")
        page.wait_for_timeout(4500)

        webm_path = page.video.path()
        ctx.close()
        browser.close()

    print(f"Recorded raw webm: {webm_path}")
    subprocess.run(
        [
            "ffmpeg",
            "-y",
            "-i",
            webm_path,
            "-c:v",
            "libx264",
            "-preset",
            "medium",
            "-crf",
            "20",
            "-pix_fmt",
            "yuv420p",
            "-movflags",
            "+faststart",
            OUT_REPO,
        ],
        check=True,
    )
    shutil.copy2(OUT_REPO, OUT_ART)
    shutil.rmtree(tmp_dir, ignore_errors=True)
    print(f"Saved H.264 MP4 to:\n  {OUT_REPO}\n  {OUT_ART}")


if __name__ == "__main__":
    main()
