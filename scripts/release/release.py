#!/usr/bin/env python
"""Release side of the app's updates (crates/bs-update), from the build PC only.

  stage [--out DIR]       update.json with the read-only token, for the builds to carry beside the app. The token comes from
                          ~/.betterspice/update_token.txt (read-only, this repo only; none needed once the repo is public). No token: the file says so
                          and the app can't check by itself (a patch file still installs).
  publish --version V --commit C --dir DIR [--notes-file F] [--prerelease] [--dry-run] [--allow-stale-version REASON] [--hold]
                          one release, tag betterspice-v<V>: every package found in DIR, app.json and its signature, checked by
                          name against the rules below. A draft until everything has arrived. --hold leaves it a draft (nobody sees
                          it, no release email), so that more files can be added first; go then publishes it.
  go --version V          publish the held draft of V: from this moment the release is public and the release email goes out
  add --version V --commit C --dir DIR   more packages on a release that is out, and a new signed app.json listing everything in DIR
  latest --version V --commit C --dir DIR [--out OUT]
                          latest.json and latest.json.sig for the site (https://bspicesim.com/update/): the signed manifest of a stable release plus
                          download_base, the first place the app's daily check asks (GitHub's API is only the fallback). publish and add write the
                          pair to DIR/site-update/ by themselves (never for a pre-release). Uploading it to the site is the website session's step.
  delete --tag T          a release and its tag (update test builds)
  list                    the releases on the server
  web [--preview | --live]
                          the hosted web app (https://app.bspicesim.com) through scripts/web/deploy-app.sh: no flag = check (build, assemble, check,
                          wrangler dry run, publishes nothing), --preview = a preview URL, --live = the live site. Run it AFTER the desktop packages
                          are published (publish / add), from the same commit, so web and desktop carry the same version (src-tauri/tauri.conf.json):
                          the web app tells open tabs about the new build by that number.

Writing uses the login Git Credential Manager keeps for github.com (the same as git push), or GITHUB_TOKEN; never printed.
The signing key is ~/.betterspice/release_signing.key (or the file named by BETTERSPICE_KEY_FILE): keep a copy (docs/RELEASING.md); a new key means older copies refuse new patches.
"""
import argparse, datetime, hashlib, json, os, pathlib, re, subprocess, sys, urllib.error, urllib.parse, urllib.request

try:  # Windows' own certificate store: Python's fails on some PCs with "unable to get issuer certificate"
    import truststore
    truststore.inject_into_ssl()
except ImportError:
    pass

REPO = 'arwidcool/BetterSPICE'
API = 'https://api.github.com'
UPLOADS = 'https://uploads.github.com'
HOME = os.path.join(os.path.expanduser('~'), '.betterspice')
KEY = os.environ.get('BETTERSPICE_KEY_FILE') or os.path.join(HOME, 'release_signing.key')
TOKEN = os.path.join(HOME, 'update_token.txt')
TAG = 'betterspice-v'

# name -> (platform, kind). Anything else in the folder is not published.
RULES = [
    (r'-Windows-Patch\.exe$', 'windows-x64', 'patch'),
    (r'-Windows-Setup\.exe$', 'windows-x64', 'setup'),
    (r'-Linux-deb-Patch$', 'linux-deb-x86_64', 'patch'),
    (r'-Arch-Patch$', 'linux-arch-x86_64', 'patch'),
    (r'-Linux-Full-x86_64\.AppImage$', 'linux-appimage-full-x86_64', 'appimage'),
    (r'-Linux-x86_64\.AppImage$', 'linux-appimage-x86_64', 'appimage'),
    (r'-macOS-arm64-Full\.pkg$', 'macos-arm64', 'pkg'),
    (r'-macOS-arm64\.app\.tar\.gz$', 'macos-arm64', 'app'),
    (r'-macOS-arm64\.dmg$', 'macos-arm64', 'dmg'),
]


def write_token():
    if os.environ.get('GITHUB_TOKEN'):
        return os.environ['GITHUB_TOKEN']
    r = subprocess.run(['git', 'credential', 'fill'], input='protocol=https\nhost=github.com\n\n', capture_output=True, text=True, timeout=30, env={**os.environ, 'GIT_TERMINAL_PROMPT': '0'})
    for ln in r.stdout.splitlines():
        if ln.startswith('password='):
            return ln[9:]
    sys.exit('no GitHub login with write access on this PC (set GITHUB_TOKEN or sign in once with git)')


def call(method, url, tok, data=None, ctype='application/json', timeout=120, size=None):
    h = {'Accept': 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'BetterSPICE-release', 'Authorization': f'Bearer {tok}', 'Content-Type': ctype}
    if size is not None:
        h['Content-Length'] = str(size)
    req = urllib.request.Request(url, data=data, method=method, headers=h)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            body = r.read()
            return json.loads(body) if body else {}
    except urllib.error.HTTPError as e:
        sys.exit(f'{method} {url.split("?")[0]}: HTTP {e.code} {e.read()[:300]!r}')


def sha256(path):
    h = hashlib.sha256()
    with open(path, 'rb') as f:
        for c in iter(lambda: f.read(1 << 20), b''):
            h.update(c)
    return h.hexdigest()


def classify(name):
    for pat, plat, kind in RULES:
        if re.search(pat, name):
            return plat, kind
    return None


def manifest(version, commit, folder, notes, min_from, date=''):
    pk = []
    for f in sorted(os.listdir(folder)):
        p = os.path.join(folder, f)
        c = classify(f) if os.path.isfile(p) else None
        if c is None:
            continue
        if version not in f:
            sys.exit(f'{f}: the name does not carry the version {version}')
        e = {'asset': f, 'platform': c[0], 'kind': c[1], 'size': os.path.getsize(p), 'sha256': sha256(p)}
        if c[1] == 'patch':
            e['min_from'] = min_from
        pk.append(e)
    if not pk:
        sys.exit(f'no packages in {folder}')
    return {'format': 1, 'app': 'betterspice', 'name': 'BetterSPICE', 'version': version, 'commit': commit, 'date': date or datetime.date.today().isoformat(), 'notes': notes, 'packages': pk}


def check_no_token(m, folder):
    """Refuse a release whose files carry a GitHub token: the read-only update token (when this PC has one) or anything that looks
    like one. A packed file (the setup) can hide it, so the builds also ship an update.json with an empty token (build scripts)."""
    needles = [b'github_pat_', b'ghp_']
    if os.path.exists(TOKEN):
        t = open(TOKEN, encoding='utf-8').read().strip().encode()
        if len(t) > 12:
            needles.append(t)
    keep = max(len(n) for n in needles)
    for p in m['packages']:
        tail = b''
        with open(os.path.join(folder, p['asset']), 'rb') as f:
            for blk in iter(lambda: f.read(1 << 22), b''):
                data = tail + blk
                for n in needles:
                    if n in data:
                        sys.exit(f"{p['asset']} holds something that looks like a GitHub token: not published")
                tail = data[-keep:]


def sign(bs_patch, path):
    r = subprocess.run([bs_patch, 'sign', '--key', KEY, path], capture_output=True, text=True, timeout=60)
    if r.returncode:
        sys.exit(f'signing failed: {r.stderr.strip()}')
    return r.stdout.strip()


def write_latest(m, out, bs_patch):
    """latest.json = the release's app.json plus download_base, signed with the release key (the same one as app.json)."""
    latest = dict(m)
    latest['download_base'] = f"https://github.com/{REPO}/releases/download/{TAG + m['version']}"
    os.makedirs(out, exist_ok=True)
    path = os.path.join(out, 'latest.json')
    with open(path, 'wb') as f:
        f.write(json.dumps(latest, indent=2).encode())
    sig = sign(bs_patch, path)
    with open(path + '.sig', 'w', encoding='ascii') as f:
        f.write(sig)
    print(f"{path} and {path}.sig: {len(m['packages'])} packages; the website session publishes both at /update/")
    return path


def cmd_latest(a):
    notes = open(a.notes_file, encoding='utf-8').read().strip() if a.notes_file else a.notes
    m = manifest(a.version, a.commit[:8], a.dir, notes, a.min_from)
    write_latest(m, a.out or os.path.join(a.dir, 'site-update'), a.bs_patch)
    return 0


def cmd_stage(a):
    tok = ''
    if os.path.exists(TOKEN):
        tok = open(TOKEN, encoding='utf-8').read().strip()
    os.makedirs(a.out, exist_ok=True)
    p = os.path.join(a.out, 'update.json')
    with open(p, 'w', encoding='utf-8') as f:
        json.dump({'repo': REPO, 'token': tok}, f, indent=2)
    print(f'{p}: ' + (f'read-only token, {len(tok)} characters' if tok else 'NO TOKEN: this build can not check for updates by itself'))


def check_no_mentions(notes):
    # GitHub turns a bare @name in a release body into a mention of that user (1.0.0's "@M1[rpm]" notified the user m1)
    bad = re.findall(r'(?<![`\w])@[A-Za-z0-9][\w-]*', notes)
    if bad:
        sys.exit(f'release notes mention GitHub users {sorted(set(bad))}: put them in backticks')


def check_notices():
    # a release goes out only with THIRD-PARTY-NOTICES.md matching Cargo.lock and ui/package-lock.json (tools/gen_notices.py)
    gen = pathlib.Path(__file__).resolve().parents[2] / 'tools' / 'gen_notices.py'
    r = subprocess.run([sys.executable, '-I', str(gen), '--check'], capture_output=True, text=True, timeout=180)
    if r.returncode != 0:
        sys.exit('third-party notices check failed: ' + (r.stdout + r.stderr).strip())


def check_version_sweep(version, reason):
    """No release goes out while an old version or an old figure is still in the repo or the website source
    (tools/release/version_sweep.py). --allow-stale-version REASON goes ahead and logs the reason."""
    root = pathlib.Path(__file__).resolve().parents[2]
    cmd = [sys.executable, '-I', str(root / 'tools' / 'release' / 'version_sweep.py'), '--to', version]
    site = os.environ.get('BS_SITE_STAGING', '')
    if site:
        cmd += ['--site', site]
    r = subprocess.run(cmd, capture_output=True, text=True, encoding='utf-8', errors='replace', timeout=300, stdin=subprocess.DEVNULL, cwd=root)
    if r.returncode == 0:
        print(r.stdout.strip().splitlines()[-1])
        return
    log = root / '.claude' / 'version-sweep-override.log'
    if reason:
        with open(log, 'a', encoding='utf-8') as f:
            f.write(f"{datetime.datetime.now().isoformat(timespec='seconds')} publish {version}: {reason}"+chr(10))
        print(f'version sweep failed, going on because of --allow-stale-version ({reason}); logged in {log}')
        return
    tail = chr(10).join((r.stdout + r.stderr).strip().splitlines()[-12:])
    sys.exit('version sweep failed: the old version or an old figure is still named (details: python tools/release/version_sweep.py --to ' + version + ')' + chr(10) + tail + chr(10) + 'Fix them, or go on with --allow-stale-version "<reason>".')


def cmd_publish(a):
    notes = open(a.notes_file, encoding='utf-8').read().strip() if a.notes_file else a.notes
    check_no_mentions(notes)
    check_notices()
    if not a.dry_run:
        check_version_sweep(a.version, a.allow_stale_version)
    m = manifest(a.version, a.commit[:8], a.dir, notes, a.min_from)
    check_no_token(m, a.dir)
    for p in m['packages']:
        print(f"  {p['asset']:52s} {p['size'] / 1e6:7.1f} MB  {p['platform']:28s} {p['kind']:9s} {p['sha256'][:16]}")
    if a.dry_run:
        print(json.dumps(m, indent=2))
        return 0
    tok = write_token()
    tag = TAG + a.version
    work = os.path.join(a.dir, '.publish')
    os.makedirs(work, exist_ok=True)
    mpath = os.path.join(work, 'app.json')
    with open(mpath, 'wb') as f:
        f.write(json.dumps(m, indent=2).encode())
    sig = sign(a.bs_patch, mpath)
    body = f"BetterSPICE {a.version}, built from {a.commit[:8]}.\n\n{notes}\n\nInstalled copies find this release through the app's update check."
    # the tag goes on the commit the packages were built from, not on whatever main is now
    r = subprocess.run(['git', 'rev-parse', '--verify', '--quiet', a.commit + '^{commit}'], capture_output=True, text=True)
    full = r.stdout.strip() if r.returncode == 0 else ''
    rel = call('POST', f'{API}/repos/{REPO}/releases', tok, json.dumps({'tag_name': tag, **({'target_commitish': full} if full else {}), 'name': f'BetterSPICE {a.version}', 'body': body, 'draft': True, 'prerelease': a.prerelease}).encode())
    up = f"{UPLOADS}/repos/{REPO}/releases/{rel['id']}/assets?name="
    sums = []
    for p in m['packages']:
        path = os.path.join(a.dir, p['asset'])
        print(f"uploading {p['asset']} ...", flush=True)
        with open(path, 'rb') as fh:
            call('POST', up + urllib.parse.quote(p['asset']), tok, fh, 'application/octet-stream', timeout=7200, size=os.path.getsize(path))
        sums.append(f"{p['sha256']}  {p['asset']}")
    call('POST', up + 'SHA256SUMS.txt', tok, ('\n'.join(sums) + '\n').encode(), 'text/plain')
    call('POST', up + 'app.json', tok, open(mpath, 'rb').read())
    call('POST', up + 'app.json.sig', tok, sig.encode(), 'text/plain')
    hold = getattr(a, 'hold', False)
    if not hold:
        call('PATCH', f"{API}/repos/{REPO}/releases/{rel['id']}", tok, json.dumps({'draft': False}).encode())
    os.remove(mpath)
    os.rmdir(work)
    state = f'held as a draft (publish it with: release.py go --version {a.version})' if hold else 'published'
    print(f"{state} {tag}{' (pre-release)' if a.prerelease else ''}: {len(m['packages'])} packages + app.json + signature")
    if not a.prerelease:
        write_latest(m, os.path.join(a.dir, 'site-update'), a.bs_patch)
    return 0


def cmd_go(a):
    tok = write_token()
    tag = TAG + a.version
    held = [r for r in releases(tok) if r['tag_name'] == tag]
    if len(held) != 1 or not held[0]['draft']:
        sys.exit(f'{tag}: expected exactly one draft, found {len(held)} release(s), drafts: {sum(r["draft"] for r in held)}')
    assets = held[0]['assets']
    missing = {'app.json', 'app.json.sig', 'SHA256SUMS.txt'} - {x['name'] for x in assets}
    half = [x['name'] for x in assets if x.get('state', 'uploaded') != 'uploaded']
    if missing or half:
        sys.exit(f'{tag} is not complete, nothing published. Missing: {sorted(missing)}. Not fully uploaded: {half}')
    call('PATCH', f"{API}/repos/{REPO}/releases/{held[0]['id']}", tok, json.dumps({'draft': False}).encode())
    print(f'published {tag}: {len(assets)} files')
    return 0


def merge_manifest(old, new, assets, sums):
    """The manifest `add` signs: every package of the release's current signed app.json, plus the ones in DIR (a package
    with the same asset name is replaced by the new one). Each kept package is checked against the release: its asset must
    be on the release with the same size, and its sha256 must be the one in the release's SHA256SUMS.txt (a package missing
    there or differing refuses the add, so a damaged old entry is never signed again). Pure: no network."""
    size = {x['name']: x['size'] for x in assets}
    listed = {}
    for ln in (sums or '').splitlines():
        parts = ln.split()
        if len(parts) == 2:
            listed[parts[1].lstrip('*')] = parts[0].lower()
    fresh = {p['asset'] for p in new['packages']}
    kept = []
    for p in old.get('packages', []):
        n = p['asset']
        if n in fresh:
            continue
        if n not in size:
            sys.exit(f'{n} is in the release app.json but not on the release: not signed again')
        if size[n] != p['size']:
            sys.exit(f"{n}: the release has {size[n]} bytes, its app.json entry {p['size']}: not signed again")
        if listed.get(n) != p['sha256'].lower():
            sys.exit(f'{n}: its sha256 in app.json does not match SHA256SUMS.txt on the release: not signed again')
        kept.append(p)
    merged = dict(new)
    merged['packages'] = kept + list(new['packages'])
    return merged


class _NoAuthRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        r = super().redirect_request(req, fp, code, msg, headers, newurl)
        if r is not None:
            r.headers.pop('Authorization', None)
            r.unredirected_hdrs.pop('Authorization', None)
        return r


def fetch_asset(tok, asset):
    """The text of one small release asset (app.json, SHA256SUMS.txt). The token is not sent on to the storage host."""
    req = urllib.request.Request(asset['url'], headers={'Accept': 'application/octet-stream', 'User-Agent': 'BetterSPICE-release', 'Authorization': f'Bearer {tok}'})
    try:
        with urllib.request.build_opener(_NoAuthRedirect).open(req, timeout=120) as r:
            return r.read().decode('utf-8')
    except urllib.error.HTTPError as e:
        sys.exit(f"GET {asset['name']}: HTTP {e.code}")


def cmd_add(a):
    """More packages on a release that is out: the new files first, then a new signed app.json that lists every package already on the release plus the ones in DIR."""
    tok = write_token()
    rel = next((r for r in releases(tok) if r['tag_name'] == TAG + a.version), None)
    if not rel:
        sys.exit(f'no release {TAG + a.version}')
    notes = open(a.notes_file, encoding='utf-8').read().strip() if a.notes_file else a.notes
    check_no_mentions(notes)
    check_notices()
    new_m = manifest(a.version, a.commit[:8], a.dir, notes, a.min_from)
    check_no_token(new_m, a.dir)
    have = {x['name']: x for x in rel['assets']}
    if 'app.json' in have:
        old_m = json.loads(fetch_asset(tok, have['app.json']))
        sums = fetch_asset(tok, have['SHA256SUMS.txt']) if 'SHA256SUMS.txt' in have else ''
        m = merge_manifest(old_m, new_m, rel['assets'], sums)
    else:
        m = new_m
    up = f"{UPLOADS}/repos/{REPO}/releases/{rel['id']}/assets?name="
    for p in new_m['packages']:
        if p['asset'] in have:
            if have[p['asset']]['size'] != p['size']:
                sys.exit(f"{p['asset']} is on the release with another size: not replaced")
            continue
        path = os.path.join(a.dir, p['asset'])
        print(f"uploading {p['asset']} ({p['size'] / 1e6:.1f} MB) ...", flush=True)
        with open(path, 'rb') as fh:
            call('POST', up + urllib.parse.quote(p['asset']), tok, fh, 'application/octet-stream', timeout=7200, size=os.path.getsize(path))
    work = os.path.join(a.dir, '.publish')
    os.makedirs(work, exist_ok=True)
    mpath = os.path.join(work, 'app.json')
    with open(mpath, 'wb') as f:
        f.write(json.dumps(m, indent=2).encode())
    sig = sign(a.bs_patch, mpath)
    # The new manifest, checksums and signature go up under temporary names first, and the release keeps its old signed
    # app.json until every one of them is verified on the server (a failed upload used to leave a release with none).
    # Only then are the old ones deleted and the new ones renamed; the signature goes last: until then a copy checking
    # finds no signature pair and skips this release for a moment.
    sums = ('\n'.join(f"{p['sha256']}  {p['asset']}" for p in m['packages']) + '\n').encode()
    new = {'SHA256SUMS.txt': (sums, 'text/plain'), 'app.json': (pathlib.Path(mpath).read_bytes(), 'application/json'), 'app.json.sig': (sig.encode(), 'text/plain')}
    for n in new:  # left behind by an add that stopped half way
        if n + '.new' in have:
            call('DELETE', f"{API}/repos/{REPO}/releases/assets/{have[n + '.new']['id']}", tok)
    fresh = {}
    for n, (body, ctype) in new.items():
        r = call('POST', up + n + '.new', tok, body, ctype)
        if not isinstance(r, dict) or 'id' not in r or r.get('size') != len(body) or r.get('state', 'uploaded') != 'uploaded':
            sys.exit(f"{n}.new did not upload correctly (got {r!r}); the release still has its old {n}. Run add again.")
        fresh[n] = r['id']
    try:
        for n in ('app.json.sig', 'app.json', 'SHA256SUMS.txt'):
            if n in have:
                call('DELETE', f"{API}/repos/{REPO}/releases/assets/{have[n]['id']}", tok)
        for n in ('SHA256SUMS.txt', 'app.json', 'app.json.sig'):
            call('PATCH', f"{API}/repos/{REPO}/releases/assets/{fresh[n]}", tok, json.dumps({'name': n}).encode())
    except SystemExit as e:
        print(f"{e}\n"
              f"The new files are on the release as app.json.new, app.json.sig.new and SHA256SUMS.txt.new (verified); "
              f"{work} keeps the local copies. Run `release.py add` again: it finishes the swap.", file=sys.stderr)
        raise
    os.remove(mpath)
    os.rmdir(work)
    print(f"{TAG + a.version}: {len(m['packages'])} packages + app.json + signature")
    write_latest(m, os.path.join(a.dir, 'site-update'), a.bs_patch)
    return 0


def releases(tok):
    return call('GET', f'{API}/repos/{REPO}/releases?per_page=100', tok)


def cmd_delete(a):
    tok = write_token()
    for r in releases(tok):
        if r['tag_name'] == a.tag:
            call('DELETE', f"{API}/repos/{REPO}/releases/{r['id']}", tok)
            call('DELETE', f"{API}/repos/{REPO}/git/refs/tags/{urllib.parse.quote(a.tag)}", tok)
            print(f'deleted {a.tag}')
            return 0
    print(f'no release {a.tag}')
    return 1


def cmd_list(a):
    for r in releases(write_token()):
        size = sum(x['size'] for x in r['assets']) / 1e6
        print(f"{r['tag_name']:32s} {'pre-release' if r['prerelease'] else 'draft' if r['draft'] else 'release':12s} {len(r['assets'])} files, {size:.0f} MB")
    return 0


def cmd_web(a):
    script = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'web', 'deploy-app.sh')
    mode = 'live' if a.live else 'preview' if a.preview else 'check'
    return subprocess.call(['bash', script, mode])


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest='cmd', required=True)
    s = sub.add_parser('stage')
    s.add_argument('--out', default='target/update-stage')
    p = sub.add_parser('publish')
    p.add_argument('--version', required=True)
    p.add_argument('--commit', required=True)
    p.add_argument('--dir', required=True)
    p.add_argument('--min-from', default='0.2.0', help='the lowest version the patches apply to')
    p.add_argument('--notes', default='')
    p.add_argument('--notes-file', default='')
    p.add_argument('--bs-patch', default='bs-patch')
    p.add_argument('--prerelease', action='store_true')
    p.add_argument('--dry-run', action='store_true')
    p.add_argument('--allow-stale-version', default='', metavar='REASON', help='publish although the version sweep fails; the reason is logged')
    p.add_argument('--hold', action='store_true', help='upload everything but leave the release a draft; publish it later with go')
    g_ = sub.add_parser('go')
    g_.add_argument('--version', required=True)
    q = sub.add_parser('add')
    q.add_argument('--version', required=True)
    q.add_argument('--commit', required=True)
    q.add_argument('--dir', required=True)
    q.add_argument('--min-from', default='0.2.0')
    q.add_argument('--notes', default='')
    q.add_argument('--notes-file', default='')
    q.add_argument('--bs-patch', default='bs-patch')
    l = sub.add_parser('latest')
    l.add_argument('--version', required=True)
    l.add_argument('--commit', required=True)
    l.add_argument('--dir', required=True)
    l.add_argument('--out', default='')
    l.add_argument('--min-from', default='0.2.0')
    l.add_argument('--notes', default='')
    l.add_argument('--notes-file', default='')
    l.add_argument('--bs-patch', default='bs-patch')
    d = sub.add_parser('delete')
    d.add_argument('--tag', required=True)
    sub.add_parser('list')
    w = sub.add_parser('web')
    g = w.add_mutually_exclusive_group()
    g.add_argument('--preview', action='store_true')
    g.add_argument('--live', action='store_true')
    a = ap.parse_args()
    return {'stage': cmd_stage, 'publish': cmd_publish, 'go': cmd_go, 'add': cmd_add, 'latest': cmd_latest, 'delete': cmd_delete, 'list': cmd_list, 'web': cmd_web}[a.cmd](a) or 0


if __name__ == '__main__':
    sys.exit(main())
