#!/usr/bin/env python3
"""Run the real-app scripts (tools/qa/*-exe.mjs and friends) through tools/qa/real-exe.py, in parallel apps.

  python tools/test/realexe.py smoke|all [--jobs N] [--only name,name] [--list realexe-v100.json]

The harness exe (tools/test/harness.sh) is copied N times with the Tauri identifier and the debug port patched to other values of
the SAME length, so the single-instance mutex differs and N apps run side by side (shown to work with 2 at once, A5 section 2 K).
Every app gets its own BSPICE_PORT (a free one, never port 1: D40) and its own scratch folder. Scripts marked "serial" wait on real
time (live runs, streams, frame rates) and run one at a time on the original exe after the parallel ones.
Prints one JSON line per script (runner contract): ok = exit code 0 and no line containing FAIL.
"""
import argparse, concurrent.futures, hashlib, json, os, queue, re, shutil, socket, subprocess, sys, time

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.abspath(os.path.join(HERE, '..', '..'))
sys.path.insert(0, HERE)
import run_tier as rt  # noqa: E402

ID0 = os.environ.get('BS_HARNESS_ID', 'app.betterspice.wp5harness')
PORT0 = int(os.environ.get('BS_HARNESS_PORT', '9345'))


# the app loads ngspice.dll from BSPICE_NGSPICE, next to its exe or a checkout's vendor/ngspice/bin; a harness exe on D:
# has none of them, so Simulate in accurate mode failed ("ngspice.dll was not found") and run-stream-exe / run-steps-exe failed in
# every run. ui-suite.py gives the repo's dll the same way (T1)
_NGS = os.path.join(REPO, 'vendor', 'ngspice', 'bin', 'ngspice.dll')
NGSPICE_ENV = ['--env', 'BSPICE_NGSPICE=' + _NGS] if os.path.exists(_NGS) else []


def free_port():
    s = socket.socket(); s.bind(('127.0.0.1', 0)); p = s.getsockname()[1]; s.close()
    return p


def patched_copy(src, k):
    """copy of src whose identifier and debug port differ from every other copy (same byte length)."""
    dst = f'{src[:-4]}-p{k}.exe'
    ident = ID0[:-3] + f'{k:03d}'          # same length
    port = PORT0 + 100 + k                 # 4 digits stay 4 digits
    if os.path.exists(dst) and os.path.getmtime(dst) >= os.path.getmtime(src):
        return dst, ident, port
    b = open(src, 'rb').read()
    for old, new in ((ID0, ident), (f'--remote-debugging-port={PORT0}', f'--remote-debugging-port={port}')):
        for enc in ('utf-8', 'utf-16-le'):
            o, n = old.encode(enc), new.encode(enc)
            b = b.replace(o, n)
    open(dst, 'wb').write(b)
    return dst, ident, port


def run_one(item, exe, ident, port, d, scratch_root, timeout):
    name = item['name']
    # the scratch folder's name: the script and a short hash of its arguments. The whole argument text (live-native-exe's
    # four example paths) made a path the app's WebView2 folders could not live under: it exited before its debug port
    # opened (exit 101), in every run of the list
    args = item.get('args', '')
    sc = os.path.join(scratch_root, re.sub(r'\W', '_', name) + ('_' + hashlib.sha1(args.encode()).hexdigest()[:8] if args else ''))
    shutil.rmtree(sc, ignore_errors=True); os.makedirs(sc, exist_ok=True)
    script = os.path.join('tools', 'qa', name + '.mjs')
    t0 = time.time()
    # `phases`: a script that restarts the app between its phases (restore-exe: the session survives a restart) runs once
    # per phase on the same scratch folder, with --phase 1..N, and stops at the first phase that fails
    phases = item.get('phases')
    out, rc = '', 0
    for ph in (range(1, phases + 1) if phases else [None]):
        cmd = [sys.executable, 'tools/qa/real-exe.py', '--exe', exe, '--scratch', sc, '--examples', os.path.join(d, 'examples'), '--timeout', str(item.get('timeout_s', timeout)),
               '--identifier', ident, '--port', str(port), '--env', f'BSPICE_PORT={free_port()}', *NGSPICE_ENV, '--', 'node', script, *item.get('args', '').split(),
               *(['--phase', str(ph)] if ph else [])]
        try:
            r = subprocess.run(cmd, cwd=REPO, stdin=subprocess.DEVNULL, capture_output=True, text=True, encoding='utf-8', errors='replace', timeout=item.get('timeout_s', timeout) + 90,
                               env=dict(os.environ, PYTHONIOENCODING='utf-8'))
            out += r.stdout + r.stderr
            rc = r.returncode
        except subprocess.TimeoutExpired:
            out, rc = out + 'timeout', 124
        if rc or re.search(r'FAIL', out):
            break
    fails = [l.strip() for l in out.splitlines() if re.search(r'\bFAIL', l)]
    ok = rc == 0 and not fails
    # a script that has nothing to check on this PC prints '<reason>: skipped' (D22): a skip, not a pass (T1)
    sk = [l.strip() for l in out.splitlines() if re.search(r'[:;] skipped\.?\s*$', l)] if ok else []
    msg = '' if ok else (f'exit {rc}; ' + ' | '.join(fails[:3]) + ' | ' + out.strip().splitlines()[-1][:160] if out.strip() else f'exit {rc}')
    print(json.dumps({'id': name + (' ' + item['args'] if item.get('args') else ''), 'ok': ok, 'skip': bool(sk), 'ms': int((time.time() - t0) * 1000), 'msg': sk[0][:200] if sk else msg}), flush=True)
    return ok


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('which', choices=['smoke', 'all'])
    ap.add_argument('--jobs', type=int, default=3)
    ap.add_argument('--only', default='')
    ap.add_argument('--timeout', type=int, default=400)
    # another list of scripts beside this folder (realexe-v100.json: the 1.0.0 scripts, their own tier entry)
    ap.add_argument('--list', default='realexe-list.json')
    # first patched-copy slot (copies slot0 + 1 .. slot0 + jobs). With a slot0 above 0 the serial scripts run one at a time
    # on copy slot0 + 9 instead of the original exe, so this run can share the machine with realexe-all (slots 1 to 4 and
    # the original): realexe-v100 runs in a lane of its own with --slot0 10
    ap.add_argument('--slot0', type=int, default=0)
    a = ap.parse_args()
    lst = json.load(open(os.path.join(HERE, a.list), encoding='utf-8'))['scripts']
    if a.which == 'smoke':
        lst = [x for x in lst if x.get('smoke')]
    only = [x for x in a.only.split(',') if x]
    if only:
        lst = [x for x in lst if x['name'] in only]
    exe, d = rt.harness_paths()
    if not os.path.exists(exe):
        print(json.dumps({'id': 'harness', 'ok': False, 'skip': True, 'ms': 0, 'msg': f'harness exe missing: {exe}'}))
        return 0
    scratch_root = os.path.join(os.environ.get('TMP', d), 'realexe-scratch')
    par = [x for x in lst if not x.get('serial')]
    ser = [x for x in lst if x.get('serial')]
    ok = True
    if par:
        n = max(1, min(a.jobs, len(par)))
        workers = [patched_copy(exe, a.slot0 + k + 1) for k in range(n)]
        q = queue.Queue()
        for x in par:
            q.put(x)

        def work(w):
            res = True
            while True:
                try:
                    it = q.get_nowait()
                except queue.Empty:
                    return res
                res &= run_one(it, w[0], w[1], w[2], d, scratch_root, a.timeout)
        with concurrent.futures.ThreadPoolExecutor(n) as ex:
            ok &= all(f.result() for f in [ex.submit(work, w) for w in workers])
    sexe, sid, sport = patched_copy(exe, a.slot0 + 9) if a.slot0 > 0 and ser else (exe, ID0, PORT0)
    for it in ser:
        ok &= run_one(it, sexe, sid, sport, d, scratch_root, a.timeout)
    return 0 if ok else 1


if __name__ == '__main__':
    sys.exit(main())
