#!/usr/bin/env python3
"""Self check of the loud skips (audit item 1.2): a test that needs ngspice must fail under BS_REQUIRE_ALL=1,
skip with a SKIPPED line without it, and pass with ngspice.

  python tools/test/loud_skips_check.py [--with-ngspice]

It builds the `digital` test binary of bs-models, then runs it from an empty folder with BSPICE_NGSPICE pointing at
nothing (the library search also starts at the current folder, so the folder is outside the repo):
  1. BS_REQUIRE_ALL=1  -> exit code not 0 and the message names BS_REQUIRE_ALL and ngspice
  2. switch unset      -> exit code 0 and a SKIPPED line for every ngspice test
With --with-ngspice it also runs the binary from the repo with the library visible and expects a pass with no SKIPPED line.
Exit 0 when every expectation holds.
"""
import json, os, subprocess, sys, tempfile

REPO = os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..'))


def test_exe():
    cmd = ['cargo', 'test', '--profile', 'quick', '-p', 'bs-models', '--test', 'digital', '--no-run', '--message-format=json']
    out = subprocess.run(cmd, cwd=REPO, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, encoding='utf-8', errors='replace')
    if out.returncode:
        raise SystemExit('build failed:\n' + out.stderr[-2000:])
    exe = None
    for ln in out.stdout.splitlines():
        try:
            m = json.loads(ln)
        except ValueError:
            continue
        if m.get('reason') == 'compiler-artifact' and m.get('executable') and m['target']['name'] == 'digital':
            exe = m['executable']
    if not exe:
        raise SystemExit('no test binary found in the cargo output')
    return exe


def run(exe, cwd, env_extra):
    env = {k: v for k, v in os.environ.items() if k not in ('BS_REQUIRE_ALL', 'BSPICE_NGSPICE')}
    env.update(env_extra)
    p = subprocess.run([exe, '--test-threads=2', '--nocapture'], cwd=cwd, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                       stderr=subprocess.STDOUT, text=True, encoding='utf-8', errors='replace', timeout=300)
    return p.returncode, p.stdout


def main():
    exe = test_exe()
    bad = []
    with tempfile.TemporaryDirectory() as empty:
        # the library is also searched next to the program and in the checkout the program was built in (target/...), so
        # the hidden runs use a copy of the test binary placed in the empty folder
        import shutil
        exe_in = os.path.join(empty, 'digital-copy' + os.path.splitext(exe)[1])
        shutil.copy2(exe, exe_in)
        hide = {'BSPICE_NGSPICE': os.path.join(empty, 'no-such-ngspice')}
        rc, out = run(exe_in, empty, dict(hide, BS_REQUIRE_ALL='1'))
        ok = rc != 0 and 'BS_REQUIRE_ALL=1' in out and 'ngspice library not found' in out
        print(f'require-all, ngspice hidden: exit {rc}, message {"present" if ok else "MISSING"}')
        if not ok:
            bad.append('BS_REQUIRE_ALL=1 did not fail the tests with a clear message')
        rc, out = run(exe_in, empty, hide)
        n = out.count('SKIPPED')
        ok = rc == 0 and n > 0
        print(f'no switch, ngspice hidden: exit {rc}, {n} SKIPPED lines')
        if not ok:
            bad.append('without the switch the tests must skip loudly (exit 0 and SKIPPED lines)')
    if '--with-ngspice' in sys.argv:
        vendor = os.path.join(REPO, 'vendor', 'ngspice', 'bin')
        extra = {'BS_REQUIRE_ALL': '1'}
        if os.path.isdir(vendor) and not os.environ.get('BSPICE_NGSPICE'):
            extra['BSPICE_NGSPICE'] = vendor  # a test binary in a target folder outside the checkout does not find it by itself
        if os.environ.get('BSPICE_NGSPICE'):
            extra['BSPICE_NGSPICE'] = os.environ['BSPICE_NGSPICE']
        rc, out = run(exe, REPO, extra)
        ok = rc == 0 and 'SKIPPED' not in out
        print(f'require-all, ngspice present: exit {rc}, {"no skips" if "SKIPPED" not in out else "SKIPS FOUND"}')
        if not ok:
            bad.append('with ngspice the tests must pass without skips')
    for b in bad:
        print('FAIL:', b, file=sys.stderr)
    return 1 if bad else 0


if __name__ == '__main__':
    sys.exit(main())
