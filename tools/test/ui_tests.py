#!/usr/bin/env python3
"""Run ui/tests/*.test.mjs through `node --test` from a list in ui-tests.json.

  python tools/test/ui_tests.py quick     every file except the heavy ones and the sharded one
  python tools/test/ui_tests.py heavy     only the heavy files (calc-*, h1-fuzz, examples-text, tran-all-big)
  python tools/test/ui_tests.py all       every file except the sharded one (those run as shards: H1_SHARD=k/6)
  python tools/test/ui_tests.py shard k/n   the sharded file, shard k of n
Skipped tests (t.skip) show up as "skipped" in the node summary and are counted as skips by run_tier.py.
"""
import fnmatch, json, os, subprocess, sys

HERE = os.path.dirname(os.path.abspath(__file__))
UI = os.path.abspath(os.path.join(HERE, '..', '..', 'ui'))


def main():
    cfg = json.load(open(os.path.join(HERE, 'ui-tests.json'), encoding='utf-8'))
    mode = sys.argv[1] if len(sys.argv) > 1 else 'quick'
    env = dict(os.environ)
    allf = sorted(f for f in os.listdir(os.path.join(UI, 'tests')) if f.endswith('.test.mjs'))
    sharded = [f for f in allf if f[:-len('.test.mjs')] in cfg['sharded']]
    heavy = [f for f in allf if any(fnmatch.fnmatch(f[:-len('.test.mjs')], p) for p in cfg['heavy']) and f not in sharded]
    if mode == 'quick':
        files = [f for f in allf if f not in sharded and f not in heavy]
    elif mode == 'heavy':
        files = heavy
    elif mode == 'all':
        files = [f for f in allf if f not in sharded]
    elif mode == 'shard':
        files = sharded
        env['H1_SHARD'] = sys.argv[2]
    else:
        raise SystemExit('mode: quick | heavy | all | shard k/n')
    conc = os.environ.get('BS_UI_CONC', '6')
    cmd = ['node', '--test', f'--test-concurrency={conc}'] + [os.path.join('tests', f) for f in files]
    print(f'ui_tests {mode}: {len(files)} files, concurrency {conc}', flush=True)
    return subprocess.run(cmd, cwd=UI, env=env, stdin=subprocess.DEVNULL, shell=(os.name == 'nt' and False)).returncode


if __name__ == '__main__':
    sys.exit(main())
