"""Check the Faust programs written by `bspice export-faust --method sos` against the analog cascade they encode.

For each example: export it, then for each h_* definition render its frequency response with faustprobe
(double precision, 48 kHz) and compare it with
  - the digital response the coefficients predict (bilinear transform prewarped at each section's w1): exactness;
  - the analog response of the same cascade (which the cargo tests prove equal to the engine's AC analysis):
    what the bilinear transform changes.
Usage, from the repository root (faustprobe from faust-rs on the PATH):
  python3 -I tools/faust/verify.py target/debug/bspice <out-dir> examples/audio/*.bsc
SR=96000 in the environment renders at 96 kHz instead of 48 kHz.
"""
import cmath, csv, io, math, os, re, subprocess, sys

SR = float(os.environ.get("SR", "48000"))
bspice, outdir, files = sys.argv[1], sys.argv[2], sys.argv[3:]
num = r"[-+0-9.eE]+"

def parse(text):
    defs, cur = {}, None
    for line in text.splitlines():
        code = line.split("//")[0].strip()
        m = re.match(r"(h_\w+) = (.*)", code)
        if m:
            cur = m.group(1); defs[cur] = []; code = m.group(2)
        elif cur and code.startswith(":"):
            code = code[1:].strip()
        else:
            cur = None if not code else cur
            continue
        end = code.endswith(";")
        code = code.rstrip(";").strip()
        if m2 := re.fullmatch(r"fi\.tf2s\((.*)\)", code):
            defs[cur].append(("tf2s", [float(x) for x in m2.group(1).split(",")]))
        elif m2 := re.fullmatch(r"fi\.tf1s\((.*)\)", code):
            defs[cur].append(("tf1s", [float(x) for x in m2.group(1).split(",")]))
        elif m2 := re.fullmatch(r"\*\((.*)\)", code):
            defs[cur].append(("gain", [float(m2.group(1))]))
        else:
            raise SystemExit(f"cannot read stage: {code}")
        if end:
            cur = None
    return defs

def response(stages, f, digital):
    h = 1 + 0j
    for kind, c in stages:
        if kind == "gain":
            h *= c[0]; continue
        w1 = c[-1]
        S = 1j * (math.tan(math.pi * f / SR) / math.tan(w1 / (2 * SR)) if digital else 2 * math.pi * f / w1)
        if kind == "tf2s":
            b2, b1, b0, a1, a0, _ = c
            h *= (b2 * S * S + b1 * S + b0) / (S * S + a1 * S + a0)
        else:
            b1, b0, a0, _ = c
            h *= (b1 * S + b0) / (S + a0)
    return h

def db(x):
    return 20 * math.log10(max(abs(x), 1e-300))

print(f"{'example / transfer':72} {'faust vs coeffs':>15} {'bilinear @10k':>14} {'@20k':>8}")
worst = 0.0
for f in files:
    name = os.path.basename(f)[:-4]
    dsp = os.path.join(outdir, name + ".dsp")
    r = subprocess.run([bspice, "export-faust", f, "--method", "sos", "-o", dsp], capture_output=True, text=True)
    if r.returncode != 0:
        print(f"{name:72} not exported"); continue
    defs = parse(open(dsp).read())
    for h, stages in defs.items():
        p = subprocess.run(["faustprobe", dsp, "--double", "--eval", h, "--sr", str(int(SR)), "--freqresp", "80:20:20000", "-n", str(1 << 19)], capture_output=True, text=True)
        if p.returncode != 0:
            print(f"{name} {h}: faustprobe failed: {p.stderr.strip()[:200]}"); continue
        rows = [l for l in p.stdout.splitlines() if l and not l.startswith("#")]
        data = list(csv.DictReader(io.StringIO("\n".join(rows))))
        peak = max(10 ** (float(d["mag_db_out0"]) / 20) for d in data)
        exact, w10, w20 = 0.0, 0.0, 0.0
        for d in data:
            fq = float(d["hz"]); g = cmath.rect(10 ** (float(d["mag_db_out0"]) / 20), float(d["phase_out0"]))
            e = response(stages, fq, True)
            exact = max(exact, abs(g - e) / max(abs(e), 1e-6 * peak))
            a = response(stages, fq, False)
            if abs(a) > 1e-4 * peak:
                dd = abs(db(g) - db(a))
                w20 = max(w20, dd)
                if fq <= 10000: w10 = max(w10, dd)
        worst = max(worst, exact)
        print(f"{(name + ' ' + h)[:72]:72} {exact:15.1e} {w10:11.3f} dB {w20:5.2f} dB")
print(f"largest relative difference between faust and the coefficients: {worst:.1e}")
