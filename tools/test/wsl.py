#!/usr/bin/env python3
"""Linux runs of the cargo tests (P01) and the UI node tests (P03) in a THROWAWAY WSL distro of our own.

  python tools/test/wsl.py setup            import the distro wp5lin from D:/BetterSPICE-temp/wsl/wp5-base.tar (once)
  python tools/test/wsl.py cargo            sync the working tree, cargo test --profile quick (target on the distro's ext4)
  python tools/test/wsl.py ui [tests...]    sync the working tree, npm ci if needed, node --test over ui/tests (or the
                                            named ones, e.g. tests/axis-digits.test.mjs)
  python tools/test/wsl.py destroy          unregister wp5lin (only that name)
Never touches any other distro: the name is fixed here and every wsl call names it with -d. Set BS_WSL_DISTRO only for another
throwaway distro made for this suite. BS_WSL_SRC (default /root/bs) is the checkout inside it: another folder lets a
second run go beside a lane that is running there. The cargo and node output is printed as it comes, run_tier.py counts it.
"""
import os, shlex, subprocess, sys

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.abspath(os.path.join(HERE, '..', '..'))
DISTRO = os.environ.get('BS_WSL_DISTRO', 'wp5lin')
FORBIDDEN = {'TokU', 'TokA', 'P2U', 'P2A', 'P2N', 'P2I', 'Ubuntu-24.04'}
TAR = os.environ.get('BS_WSL_TAR', 'D:/BetterSPICE-temp/wsl/wp5-base.tar')
DISK = os.environ.get('BS_WSL_DIR', 'D:/BetterSPICE-temp/wsl/wp5')
SRC = os.environ.get('BS_WSL_SRC', '/root/bs')
assert SRC.startswith('/root/') and ' ' not in SRC and SRC.rstrip('/') != '/root', 'BS_WSL_SRC must be a folder under /root'
PATHADD = '/opt/node22/bin'  # node 22 ships in the base image


def wsl(args, **kw):
    assert DISTRO not in FORBIDDEN, 'refusing to touch ' + DISTRO
    return subprocess.run(['wsl.exe', '-d', DISTRO, '--cd', '/root', '-e', *args], stdin=subprocess.DEVNULL, **kw)


def registered():
    out = subprocess.run(['wsl.exe', '-l', '-q'], capture_output=True, stdin=subprocess.DEVNULL).stdout.decode('utf-16-le', 'ignore')
    return DISTRO in [l.strip() for l in out.splitlines()]


def setup():
    assert DISTRO not in FORBIDDEN
    if registered():
        return 0
    if not os.path.exists(TAR):
        print(f'wsl: {TAR} is missing (export a stopped, read-only copy of a Linux distro first)')
        return 2
    os.makedirs(DISK, exist_ok=True)
    return subprocess.run(['wsl.exe', '--import', DISTRO, DISK, TAR, '--version', '2'], stdin=subprocess.DEVNULL).returncode


def sync():
    """working tree (tracked + untracked, not ignored, deleted files dropped) plus the built WASM package into /root/bs."""
    files = subprocess.run(['git', '-C', REPO, 'ls-files', '-z', '-c', '-o', '--exclude-standard'], capture_output=True).stdout.split(b'\0')
    files = [f.decode() for f in files if f and os.path.exists(os.path.join(REPO, f.decode()))]
    # the copy has no .git: tools/codedocs/check.mjs reads this list (the git file list, without the built WASM package) instead of `git ls-files`
    gitlist = os.path.join(os.environ.get('TMP', '.'), 'wsl-gitfiles.txt')
    tracked = subprocess.run(['git', '-C', REPO, 'ls-files', '-z'], capture_output=True).stdout.split(b'\0')  # what git ls-files gives on Windows
    open(gitlist, 'w', encoding='utf-8', newline='\n').write('\n'.join(f.decode() for f in tracked if f) + '\n')
    pkg = 'ui/src/engine/wasm/pkg'
    for f in os.listdir(os.path.join(REPO, pkg)):
        files.append(f'{pkg}/{f}')
    lst = os.path.join(os.environ.get('TMP', '.'), 'wsl-files.txt')
    open(lst, 'w', encoding='utf-8', newline='\n').write('\n'.join(dict.fromkeys(files)) + '\n')
    wsl(['bash', '-c', f'mkdir -p {SRC}'])
    p1 = subprocess.Popen(['tar', '-cf', '-', '-T', lst], cwd=REPO, stdout=subprocess.PIPE, stdin=subprocess.DEVNULL)
    p2 = subprocess.Popen(['wsl.exe', '-d', DISTRO, '--cd', '/root', '-e', 'tar', '-xf', '-', '-C', SRC], stdin=p1.stdout)
    p1.stdout.close()
    rc = p2.wait()
    with open(gitlist, 'rb') as g:
        rc = rc or subprocess.run(['wsl.exe', '-d', DISTRO, '--cd', '/root', '-e', 'bash', '-c', f'cat > {SRC}/.bs-git-files'], stdin=g).returncode
    # the README check also needs the public mirror's rules (BS_MIRROR_RULES or git config bspice.mirrorRules); the copy has no git config
    rules = os.environ.get('BS_MIRROR_RULES') or subprocess.run(['git', '-C', REPO, 'config', '--get', 'bspice.mirrorRules'], capture_output=True, text=True).stdout.strip()
    if rc == 0 and rules and os.path.isfile(os.path.join(rules, 'public-exclude.txt')):
        with open(os.path.join(rules, 'public-exclude.txt'), 'rb') as g:
            rc = subprocess.run(['wsl.exe', '-d', DISTRO, '--cd', '/root', '-e', 'bash', '-c', f'mkdir -p {SRC}/.bs-mirror-rules && cat > {SRC}/.bs-mirror-rules/public-exclude.txt'], stdin=g).returncode
    return rc


def main():
    cmd = sys.argv[1] if len(sys.argv) > 1 else 'setup'
    if cmd == 'setup':
        return setup()
    if cmd == 'destroy':
        assert DISTRO not in FORBIDDEN
        return subprocess.run(['wsl.exe', '--unregister', DISTRO], stdin=subprocess.DEVNULL).returncode
    if setup():
        return 2
    if sync():
        print('wsl: sync failed')
        return 2
    if cmd == 'cargo':
        # the machine's limit for every cargo command (CARGO_BUILD_JOBS, 3 on this PC): 4 was fixed here (T1)
        JOBS = int(os.environ.get('CARGO_BUILD_JOBS', '3'))
        return wsl(['bash', '-lc', f'export PATH={PATHADD}:$PATH; cd {SRC} && export CARGO_BUILD_JOBS={JOBS} CARGO_TARGET_DIR=/root/target && cargo test --profile quick --workspace --exclude betterspice --lib --bins --tests --no-fail-fast -- --nocapture 2>&1']).returncode
    if cmd == 'ui':
        tests = ' '.join(shlex.quote(t) for t in sys.argv[2:]) or 'tests/*.test.mjs'
        return wsl(['bash', '-lc', f'export PATH={PATHADD}:$PATH BS_MIRROR_RULES={SRC}/.bs-mirror-rules; cd {SRC}/ui && ([ -d node_modules ] || cp -a /root/src/ui/node_modules . 2>/dev/null || cp -a /root/bs/ui/node_modules . 2>/dev/null || npm ci --no-audit --no-fund >/tmp/npm.log 2>&1 || {{ tail -20 /tmp/npm.log; exit 3; }}) && '
                    f'BSPICE_BIN= node --test --test-concurrency=4 {tests} 2>&1']).returncode
    print('usage: wsl.py setup | cargo | ui | destroy')
    return 2


if __name__ == '__main__':
    sys.exit(main())
