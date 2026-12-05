"""BetterSPICE bug report receiver: pulls the reports users sent with Help > Report a problem > Send from the report
Worker (web/report/worker.js), saves each one in its own folder and shows a Windows notification.

Every minute it asks GET /api/owner/reports with the owner token, and for each new report:
  <out>/<YYYY-MM-DD>-<id>/report.md        what the user wrote, version, system, contact (when given), what is attached
  <out>/<YYYY-MM-DD>-<id>/diagnostics.txt  the diagnostics text the user saw in the dialog
  <out>/<YYYY-MM-DD>-<id>/<circuit>.bsc    the circuit, when the user attached it
  <out>/<YYYY-MM-DD>-<id>/screenshot.png   the picture (or .jpg), when the user attached it
  <out>/<YYYY-MM-DD>-<id>/picture1.png     the pictures a user added to a suggestion (picture1 to picture3, .png or .jpg)
  <out>/<YYYY-MM-DD>-<id>/report.json      the report as the Worker gave it (without the files); "kind" is "bug" or "suggestion"
Only after every file is written does it delete the report on the Worker. Then it shows the notification
"New BetterSPICE bug report" or "New BetterSPICE feature suggestion": <first line>"; clicking it opens the folder.

The token is read from %USERPROFILE%\\.bspicesim\\report-owner-token (one line, kept outside git; BSR_TOKEN_FILE replaces
the path). It is sent only to the report Worker and never printed or logged.

  pythonw receiver.py                 run for good (the scheduled task starts it; a second copy exits at once)
  python  receiver.py --once          one pull, then exit (prints what it did)
  options: --out DIR (default D:\\BetterSPICE Reports, or ~/BetterSPICE Reports without a D: drive), --url URL,
           --every SECONDS (60), --no-toast, --test-toast (show one notification and exit)
  BSR_URL replaces the Worker address for tests, and only with a loopback http address (127.0.0.1, localhost, [::1]).
Install: docs/REPORTS.md.
"""
import argparse, base64, json, os, re, socket, subprocess, sys, time, traceback, urllib.error, urllib.request
from datetime import datetime
from pathlib import Path

DEFAULT_URL = 'https://report.bspicesim.com'
LOCK_PORT = int(os.environ.get('BSR_LOCK_PORT') or 8791)     # one receiver per PC: it holds this loopback port
HOME = Path(os.environ.get('USERPROFILE') or str(Path.home()))
TOKEN_FILE = Path(os.environ.get('BSR_TOKEN_FILE') or HOME / '.bspicesim' / 'report-owner-token')
UA = 'BetterSPICE-ReportReceiver/1'
# PowerShell's own AppUserModelID: a toast needs a registered app id, and this one exists on every Windows 10 / 11
TOAST_APP_ID = r'{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\WindowsPowerShell\v1.0\powershell.exe'
ID_RE = re.compile(r'^[A-Za-z0-9]{10}$')


def default_out():
    return Path('D:/BetterSPICE Reports') if os.name == 'nt' and Path('D:/').exists() else HOME / 'BetterSPICE Reports'


def is_loopback_http(u):
    m = re.match(r'^http://(127\.0\.0\.1|localhost|\[::1\])(:\d+)?/?$', u)
    return bool(m)


def base_url(arg):
    env = os.environ.get('BSR_URL')
    if env:
        if not is_loopback_http(env):
            raise SystemExit('BSR_URL must be a loopback http address (http://127.0.0.1:<port>); use --url for anything else.')
        return env.rstrip('/')
    u = (arg or DEFAULT_URL).rstrip('/')
    if not (u.startswith('https://') or is_loopback_http(u)):
        raise SystemExit('The Worker address must be https:// (or a loopback http address for tests).')
    return u


def read_token():
    try:
        t = TOKEN_FILE.read_text(encoding='utf-8').strip()
    except OSError:
        return None
    return t or None


class Api:
    def __init__(self, url, token):
        self.url, self.token = url, token

    def call(self, method, path):
        req = urllib.request.Request(self.url + path, method=method,
                                     headers={'Authorization': 'Bearer ' + self.token, 'User-Agent': UA, 'Accept': 'application/json'})
        with urllib.request.urlopen(req, timeout=30) as r:
            return json.loads(r.read().decode('utf-8'))


def safe_name(name, fallback):
    """A file name without folders or characters Windows refuses."""
    n = re.sub(r'[\\/:*?"<>|\x00-\x1f]', '_', Path(str(name or '')).name).strip(' .')
    return n[:120] or fallback


def folder_for(out, rep):
    day = datetime.fromtimestamp(rep['created'] / 1000).strftime('%Y-%m-%d')
    return out / f"{day}-{rep['id']}"


def report_md(rep, files):
    when = datetime.fromtimestamp(rep['created'] / 1000).strftime('%Y-%m-%d %H:%M:%S')
    kind = 'suggestion' if rep.get('kind') == 'suggestion' else 'bug'
    lines = [f"# {rep.get('summary') or 'Bug report'}", '',
             f"- Report: {rep['id']}", f'- Kind: {kind}', f'- Received: {when}', f"- Version: {rep.get('version', '')}",
             f"- Build: {rep.get('build', '')}", f"- System: {rep.get('os', '')}",
             f"- Contact: {rep['contact']}" if rep.get('contact') else '- Contact: none given']
    lines += [f'- Attached: {", ".join(files)}' if files else '- Attached: nothing', '', ('## What was suggested' if kind == 'suggestion' else '## What happened'), '', rep.get('description', ''), '',
              '## Diagnostics', '', 'See diagnostics.txt.', '']
    return '\n'.join(lines)


def save_report(api, out, entry):
    """Write one report's folder. Returns (folder, summary). Raises on any failure (then nothing is deleted)."""
    rid = entry['id']
    if not ID_RE.match(rid):
        raise ValueError(f'unexpected report id {rid!r}')
    rep = api.call('GET', f'/api/owner/reports/{rid}')
    folder = folder_for(out, rep)
    folder.mkdir(parents=True, exist_ok=True)
    files = []
    if rep.get('circuit_name'):
        c = api.call('GET', f'/api/owner/reports/{rid}/circuit')
        name = safe_name(c.get('name'), 'circuit.bsc')
        if not name.lower().endswith('.bsc'):
            name += '.bsc'
        (folder / name).write_text(c['text'], encoding='utf-8', newline='')
        files.append(name)
    if rep.get('shot_type'):
        s = api.call('GET', f'/api/owner/reports/{rid}/screenshot')
        name = 'screenshot.png' if s.get('type') == 'image/png' else 'screenshot.jpg'
        (folder / name).write_bytes(base64.b64decode(s['data'], validate=True))
        files.append(name)
    for pic in rep.get('pictures') or []:
        n = str(pic.get('name', ''))
        if not re.fullmatch(r'picture[1-3]', n):
            continue
        p = api.call('GET', f'/api/owner/reports/{rid}/{n}')
        name = n + ('.png' if p.get('type') == 'image/png' else '.jpg')
        (folder / name).write_bytes(base64.b64decode(p['data'], validate=True))
        files.append(name)
    (folder / 'diagnostics.txt').write_text(rep.get('diagnostics') or '', encoding='utf-8')
    (folder / 'report.json').write_text(json.dumps(rep, indent=2), encoding='utf-8')
    # report.md last: a folder with report.md is a finished one
    (folder / 'report.md').write_text(report_md(rep, files), encoding='utf-8')
    return folder, rep.get('summary') or 'Bug report', rep.get('kind') or 'bug'


def xml_escape(s):
    return (str(s).replace('&', '&amp;').replace('<', '&lt;').replace('>', '&gt;').replace('"', '&quot;').replace("'", '&apos;'))


def toast_xml(title, body, folder):
    uri = Path(folder).resolve().as_uri()
    return (f'<toast activationType="protocol" launch="{xml_escape(uri)}">'
            f'<visual><binding template="ToastGeneric"><text>{xml_escape(title)}</text><text>{xml_escape(body)}</text></binding></visual>'
            '<audio silent="true"/></toast>')


TOAST_PS = r'''
$ErrorActionPreference = 'Stop'
[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] > $null
[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] > $null
$x = New-Object Windows.Data.Xml.Dom.XmlDocument
$x.LoadXml($env:BSR_TOAST_XML)
$t = [Windows.UI.Notifications.ToastNotification]::new($x)
$t.Tag = $env:BSR_TOAST_TAG
$t.Group = 'bspice-reports'
[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($env:BSR_TOAST_APP).Show($t)
'shown'
'''


def show_toast(summary, folder, tag, kind='bug'):
    """A silent Windows notification; clicking it opens `folder`. True when Windows took it."""
    if os.name != 'nt':
        return False
    text = summary if len(summary) <= 120 else summary[:117] + '...'
    env = dict(os.environ, BSR_TOAST_XML=toast_xml('New BetterSPICE feature suggestion' if kind == 'suggestion' else 'New BetterSPICE bug report', text, folder), BSR_TOAST_TAG=str(tag)[:16], BSR_TOAST_APP=TOAST_APP_ID)
    cmd = ['powershell.exe', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand',
           base64.b64encode(TOAST_PS.encode('utf-16-le')).decode()]
    try:
        r = subprocess.run(cmd, env=env, capture_output=True, text=True, timeout=30, stdin=subprocess.DEVNULL,
                           creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
        return r.returncode == 0 and 'shown' in r.stdout
    except (OSError, subprocess.SubprocessError):
        return False


class Log:
    def __init__(self, out, echo):
        self.path, self.echo = out / 'receiver.log', echo

    def __call__(self, msg):
        line = f"{datetime.now().strftime('%Y-%m-%d %H:%M:%S')} {msg}"
        if self.echo:
            print(line, flush=True)
        try:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            # keep the log short: the last ~200 kB
            if self.path.exists() and self.path.stat().st_size > 400_000:
                self.path.write_text(self.path.read_text(encoding='utf-8', errors='replace')[-200_000:], encoding='utf-8')
            with self.path.open('a', encoding='utf-8') as f:
                f.write(line + '\n')
        except OSError:
            pass


def pull_once(api, out, log, toast=True):
    """One pull. Returns the folders saved. Errors are logged, never raised (the loop goes on)."""
    saved = []
    try:
        listing = api.call('GET', '/api/owner/reports')
    except urllib.error.HTTPError as e:
        log(f'list refused: HTTP {e.code}' + (' (the token in the token file is wrong or not set on the Worker)' if e.code in (401, 503) else ''))
        return saved
    except (urllib.error.URLError, OSError, ValueError) as e:
        log(f'list failed: {e}')
        return saved
    for entry in listing.get('reports', []):
        try:
            folder, summary, kind = save_report(api, out, entry)
        except Exception as e:  # keep it on the Worker; the next pull tries again
            log(f"report {entry.get('id')}: not saved ({e}); left on the server")
            continue
        try:
            api.call('DELETE', f"/api/owner/reports/{entry['id']}")
        except Exception as e:
            log(f"report {entry['id']}: saved in {folder} but not deleted on the server ({e}); the next pull saves it again over the same folder")
        log(f"report {entry['id']}: saved in {folder}")
        saved.append(folder)
        if toast and not show_toast(summary, folder, entry['id'], kind):
            log(f"report {entry['id']}: the notification could not be shown")
    return saved


def hold_lock():
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        s.bind(('127.0.0.1', LOCK_PORT))
        s.listen(1)
        return s
    except OSError:
        s.close()
        return None


def main(argv=None):
    ap = argparse.ArgumentParser(description='Pull BetterSPICE bug reports to this PC.')
    ap.add_argument('--out', type=Path, default=None)
    ap.add_argument('--url', default=None)
    ap.add_argument('--every', type=int, default=60)
    ap.add_argument('--once', action='store_true')
    ap.add_argument('--no-toast', action='store_true')
    ap.add_argument('--test-toast', action='store_true')
    a = ap.parse_args(argv)
    out = (a.out or default_out()).resolve()
    log = Log(out, echo=a.once or a.test_toast or (sys.stdout is not None and sys.stdout.isatty()))
    if a.test_toast:
        ok = show_toast('This is a test notification. Clicking it opens the reports folder.', out, 'test')
        log('test notification ' + ('shown' if ok else 'could not be shown'))
        return 0 if ok else 1
    url = base_url(a.url)
    token = read_token()
    if not token:
        log(f'no token: put the owner token in {TOKEN_FILE} (one line)')
        return 2
    api = Api(url, token)
    if a.once:
        saved = pull_once(api, out, log, toast=not a.no_toast)
        log(f'{len(saved)} report(s) saved')
        return 0
    lock = hold_lock()
    if lock is None:
        return 0  # another receiver runs already
    log(f'receiver started: {url}, every {a.every} s, saving to {out}')
    while True:
        try:
            pull_once(api, out, log, toast=not a.no_toast)
        except Exception:
            log('unexpected error: ' + traceback.format_exc(limit=3).replace('\n', ' | '))
        time.sleep(max(15, a.every))


if __name__ == '__main__':
    sys.exit(main())
