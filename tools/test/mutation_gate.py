"""Release gate for rule RL-3.01 (every test must be able to fail): the mutation set must still be caught in full.

Runs tools/mutation (mutate-verify) on the current commit: it plants each engine bug of
verification/mutations/set.txt in a scratch worktree, builds bspice with it and runs bspice verify. The gate fails
unless every mutation of the set is killed: a survivor, an unexercised or equivalent mutation, a failed patch or
build, or a mutation that did not run all fail it. The heavy work is cargo and bspice; this file is only glue.

    python tools/test/mutation_gate.py                 # full run (about 70 min), work folder on D:
    python tools/test/mutation_gate.py --check FILE    # only judge an existing kill-table.md (seconds)

Work folder: BS_MUTATION_WORK, default D:/BetterSPICE-temp/mutation-gate (worktree, target and results; several GB).
"""
import os
import re
import shutil
import subprocess
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
SET = os.path.join(ROOT, 'verification', 'mutations', 'set.txt')
LINE = re.compile(r'Detection rate over valid, exercised mutations: (\d+) of (\d+)\. Not exercised or equivalent: (\d+)\. '
                  r'Invalid \(patch or build failed\): (\d+)\. Not run: (\d+)\.')


def set_size():
    ids = set()
    for ln in open(SET, encoding='utf-8'):
        m = re.match(r'\s*\[(M\d+)\]', ln)
        if m:
            ids.add(m.group(1))
    return len(ids)


def judge(md_path, expected):
    """0 when every mutation of the set is killed, else 1, with the reason on stdout."""
    text = open(md_path, encoding='utf-8').read()
    m = LINE.search(text)
    if not m:
        print(f'FAIL: no detection-rate line in {md_path}')
        return 1
    killed, valid, unex, invalid, not_run = map(int, m.groups())
    print(m.group(0))
    bad = []
    if killed != valid:
        bad.append(f'{valid - killed} survived')
    if unex:
        bad.append(f'{unex} not exercised or equivalent')
    if invalid:
        bad.append(f'{invalid} failed to patch or build')
    if not_run:
        bad.append(f'{not_run} did not run')
    if killed != expected:
        bad.append(f'{killed} killed of the {expected} in set.txt')
    if bad:
        print('FAIL: ' + '; '.join(bad) + '. Each survivor needs a witness circuit in verification/ (see tools/mutation/README.md).')
        return 1
    print(f'PASS: all {expected} planted engine bugs caught')
    return 0


def run(cmd, **kw):
    print('$ ' + ' '.join(cmd), flush=True)
    return subprocess.run(cmd, cwd=ROOT, stdin=subprocess.DEVNULL, **kw).returncode


def main():
    a = sys.argv[1:]
    expected = set_size()
    if a[:1] == ['--check']:
        return judge(a[1], expected)
    work = os.environ.get('BS_MUTATION_WORK', 'D:/BetterSPICE-temp/mutation-gate')
    tool_dir = os.path.join(work, 'tool')
    env = dict(os.environ, CARGO_TARGET_DIR=tool_dir)
    if run(['cargo', 'build', '--release', '--manifest-path', 'tools/mutation/Cargo.toml'], env=env):
        print('FAIL: mutate-verify did not build')
        return 1
    exe = os.path.join(tool_dir, 'release', 'mutate-verify' + ('.exe' if os.name == 'nt' else ''))
    results = os.path.join(work, 'mutations', 'results')
    shutil.rmtree(results, ignore_errors=True)  # never judge a table left from an older commit
    for step in (['selftest'], ['prepare', '--work', work], ['patches', '--work', work], ['run', '--work', work, '--rebaseline']):
        if run([exe] + step):
            print(f'FAIL: mutate-verify {step[0]} failed')
            return 1
    md = os.path.join(results, 'kill-table.md')
    if not os.path.isfile(md):
        print(f'FAIL: no {md}')
        return 1
    return judge(md, expected)


if __name__ == '__main__':
    sys.exit(main())
