"""Tests for the notices check: python -I tools/gen_notices_test.py
The check must fail without the file and with a stale file, and pass with the generated one; release.py must refuse
a release (check_notices) in the first two cases. Temp copies only (NOTICES_FILE), the real file is never touched."""
import importlib.util, os, pathlib, subprocess, sys, tempfile

ROOT = pathlib.Path(__file__).resolve().parents[1]
GEN = ROOT / 'tools' / 'gen_notices.py'


def run(path):
    env = dict(os.environ, NOTICES_FILE=str(path))
    return subprocess.run([sys.executable, '-I', str(GEN), '--check'], env=env, capture_output=True, text=True, timeout=180)


def release_check(path):
    os.environ['NOTICES_FILE'] = str(path)
    spec = importlib.util.spec_from_file_location('release', ROOT / 'scripts' / 'release' / 'release.py')
    m = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(m)
    try:
        m.check_notices()
        return True
    except SystemExit:
        return False


def main():
    d = pathlib.Path(tempfile.mkdtemp(dir=os.environ.get('NOTICES_TEST_TMP') or None))
    f = d / 'N.md'
    ok = True

    def expect(name, cond):
        nonlocal ok
        print(('pass ' if cond else 'FAIL ') + name)
        ok = ok and cond

    expect('check fails without the file', run(f).returncode == 1)
    expect('release.py refuses without the file', release_check(f) is False)
    real = ROOT / 'THIRD-PARTY-NOTICES.md'
    f.write_bytes(real.read_bytes())
    expect('check passes with the committed file', run(f).returncode == 0)
    expect('release.py accepts the committed file', release_check(f) is True)
    f.write_bytes(real.read_bytes().replace(b'| MIT |', b'| GPL-3.0 |', 1))
    expect('check fails on a stale file (a licence changed)', run(f).returncode == 1)
    expect('release.py refuses a stale file', release_check(f) is False)
    f.write_bytes(real.read_bytes().replace(b'## npm packages', b'## npm pkgs', 1))
    expect('check fails on an edited file', run(f).returncode == 1)
    return 0 if ok else 1


if __name__ == '__main__':
    sys.exit(main())
