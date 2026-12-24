#!/usr/bin/env python3
"""
Generates a 500-variant, 64-sample VCF 4.3 torture fixture exercising:
- Missing genotypes: ./., .|., 0/., ./1, .
- Mixed phased (|) and unphased (/) diploid calls
- Multiallelics up to 6 ALTs: 0|2, 1/3, 2|5, 0/6, 3|4
- Haploid (0, 1) and triploid (0/1/2) calls
- Non-PASS, multi-token, and missing FILTERs: PASS, LowQual, VQSRTrancheSNP99.80to100.00, LowQual;HighDP, .
- Missing QUAL (.) and float QUALs
- Rich INFO annotations (flags, ANN=..., multi-AF, .)
- Extra FORMAT fields (GT:AD:DP:GQ:PL) with missing trailing fields
"""
import os
import random
import subprocess

OUT_VCF = "/home/antigravity/ozl-vcf/data/corpus/semantic_torture.vcf"
OUT_GZ = OUT_VCF + ".gz"

rng = random.Random(42)
num_samples = 64
samples = [f"SAMP_{i:03d}" for i in range(num_samples)]

filters = ["PASS", "LowQual", "VQSRTrancheSNP99.80to100.00", "LowQual;HighDP", "."]
ref_alt_pool = [
    ("A", "G"),
    ("C", "T,G"),
    ("G", "A,T,C"),
    ("AT", "A,ATT,ATTT,ATTTT,ATTTTT,ATTTTTT"),
    ("CGT", "C"),
    ("T", "C,G,A,TT"),
]

with open(OUT_VCF, "w") as f:
    f.write("##fileformat=VCFv4.3\n")
    f.write("##contig=<ID=chr22,length=50818468>\n")
    f.write('##FILTER=<ID=LowQual,Description="Low quality">\n')
    f.write('##FILTER=<ID=HighDP,Description="High depth">\n')
    f.write('##FILTER=<ID=VQSRTrancheSNP99.80to100.00,Description="VQSR tranche">\n')
    f.write('##INFO=<ID=AF,Number=A,Type=Float,Description="Allele Frequency">\n')
    f.write('##INFO=<ID=DP,Number=1,Type=Integer,Description="Total Depth">\n')
    f.write('##INFO=<ID=DB,Number=0,Type=Flag,Description="dbSNP membership">\n')
    f.write('##INFO=<ID=ANN,Number=.,Type=String,Description="Functional annotations">\n')
    f.write('##FORMAT=<ID=GT,Number=1,Type=String,Description="Genotype">\n')
    f.write('##FORMAT=<ID=AD,Number=R,Type=Integer,Description="Allelic depths">\n')
    f.write('##FORMAT=<ID=DP,Number=1,Type=Integer,Description="Read depth">\n')
    f.write('##FORMAT=<ID=GQ,Number=1,Type=Integer,Description="Genotype quality">\n')
    f.write('##FORMAT=<ID=PL,Number=G,Type=Integer,Description="Phred-scaled likelihoods">\n')
    f.write("#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO\tFORMAT\t" + "\t".join(samples) + "\n")

    pos = 16000000
    for v in range(500):
        pos += rng.randint(5, 150)
        ref, alt = ref_alt_pool[v % len(ref_alt_pool)]
        alts = alt.split(",")
        n_alleles = 1 + len(alts)

        if v == 123:
            vid = "rs1799950"
        elif v % 7 == 0:
            vid = "."
        elif v % 11 == 0:
            vid = f"rs{100000+v};rs{200000+v}"
        else:
            vid = f"rs{100000+v}"

        qual = "." if v % 9 == 0 else f"{rng.uniform(10.0, 999.9):.2f}"
        flt = filters[v % len(filters)]

        # Mix phased-majority chunks and unphased-majority chunks
        chunk_unphased = (v >= 250)
        use_extra_fmt = (v % 3 == 0)
        fmt = "GT:AD:DP:GQ:PL" if use_extra_fmt else "GT"

        gt_cells = []
        alt1_count = 0
        called_alleles = 0
        for s in range(num_samples):
            r = rng.random()
            sep = "/" if chunk_unphased else "|"
            if r < 0.05:
                gt = rng.choice(["./.", ".|.", "0/.", "./1", "."])
            elif r < 0.08:
                gt = rng.choice(["0", "1", "0/1/2"])
            elif r < 0.14 and n_alleles > 2:
                a0 = rng.randint(0, n_alleles - 1)
                a1 = rng.randint(2, n_alleles - 1)
                gt = f"{a0}{sep}{a1}"
            elif r < 0.19:
                # opposite phasing
                opp = "|" if chunk_unphased else "/"
                gt = f"{rng.randint(0,1)}{opp}{rng.randint(0,1)}"
            else:
                a0 = 1 if rng.random() < 0.15 else 0
                a1 = 1 if rng.random() < 0.15 else 0
                gt = f"{a0}{sep}{a1}"
                alt1_count += a0 + a1
                called_alleles += 2

            if use_extra_fmt:
                if gt == "." or gt == "./.":
                    cell = f"{gt}:.:0:.:."
                elif s % 13 == 0:
                    # Missing trailing fields
                    cell = f"{gt}:10,2:12"
                else:
                    dp = rng.randint(5, 60)
                    gq = rng.randint(10, 99)
                    cell = f"{gt}:{dp-2},2:{dp}:{gq}:0,30,450"
            else:
                cell = gt
            gt_cells.append(cell)

        af = alt1_count / max(1, called_alleles)
        if v % 17 == 0:
            info = "."
        else:
            af_str = ",".join([f"{af:.5f}"] + [f"{0.001*(k+1):.5f}" for k in range(len(alts)-1)])
            flag = ";DB" if v % 2 == 0 else ""
            ann = f";ANN={alts[0]}|missense_variant|MODERATE|GENE{v%5}|ENSG0000{v%5}" if v % 4 == 0 else ""
            info = f"AF={af_str};DP={rng.randint(500, 4000)}{flag}{ann}"

        f.write(f"chr22\t{pos}\t{vid}\t{ref}\t{alt}\t{qual}\t{flt}\t{info}\t{fmt}\t" + "\t".join(gt_cells) + "\n")

subprocess.run(["bgzip", "-f", OUT_VCF], check=True)
subprocess.run(["tabix", "-f", "-p", "vcf", OUT_GZ], check=True)
print("Generated:", OUT_GZ, os.path.getsize(OUT_GZ), "bytes")
