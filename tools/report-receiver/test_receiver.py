"""Tests of receiver.py. The end-to-end part runs against the report Worker served locally by wrangler dev (never the
live one); it is skipped when no local Worker answers.

  WRANGLER_SEND_METRICS=false npx wrangler@4 d1 execute bspice-reports --local --file=web/report/schema.sql --config web/report/wrangler.dev.jsonc
  WRANGLER_SEND_METRICS=false npx wrangler@4 dev --local --config web/report/wrangler.dev.jsonc --port 8797
  python -I tools/report-receiver/test_receiver.py            (BSR_TEST_URL=http://127.0.0.1:8797 is the default)
"""
import base64, json, os, sys, tempfile, unittest, urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import receiver  # noqa: E402

URL = os.environ.get('BSR_TEST_URL', 'http://127.0.0.1:8797')
DEV_TOKEN = 'local-test-owner-token-0123456789abcdef'   # web/report/wrangler.dev.jsonc, test only
PNG = base64.b64decode('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==')
CIRCUIT = json.dumps({'bsc': 1, 'name': 'rc', 'parts': [], 'wires': [], 'labels': [], 'probes': []})


def worker_up():
    try:
        urllib.request.urlopen(URL + '/api/owner/reports', timeout=3)
    except urllib.error.HTTPError:
        return True
    except OSError:
        return False
    return True


def post(report):
    req = urllib.request.Request(URL + '/api/report', data=json.dumps(report).encode(), method='POST',
                                 headers={'content-type': 'application/json', 'x-bspice': '1'})
    with urllib.request.urlopen(req, timeout=10) as r:
        return json.loads(r.read())['id']


class Unit(unittest.TestCase):
    def test_safe_name_keeps_no_folders_or_bad_characters(self):
        self.assertEqual(receiver.safe_name('..\\..\\Windows\\evil.bsc', 'x'), 'evil.bsc')
        self.assertEqual(receiver.safe_name('../a/b:c?.bsc', 'x'), 'b_c_.bsc')
        self.assertEqual(receiver.safe_name('', 'circuit.bsc'), 'circuit.bsc')
        self.assertEqual(receiver.safe_name('...', 'circuit.bsc'), 'circuit.bsc')

    def test_toast_xml_escapes_the_text_and_opens_the_folder(self):
        x = receiver.toast_xml('New BetterSPICE bug report', 'R1 <b> & "C2"', Path(tempfile.gettempdir()))
        self.assertIn('R1 &lt;b&gt; &amp; &quot;C2&quot;', x)
        self.assertIn('activationType="protocol" launch="file:///', x)
        self.assertIn('<audio silent="true"/>', x)

    def test_only_loopback_http_or_https(self):
        for ok in ['http://127.0.0.1:8797', 'http://localhost:1', 'http://[::1]:80']:
            self.assertTrue(receiver.is_loopback_http(ok), ok)
        for bad in ['http://127.0.0.1.evil.com', 'http://localhost@evil.com', 'http://example.com', 'http://127.0.0.1:80/x']:
            self.assertFalse(receiver.is_loopback_http(bad), bad)
        os.environ.pop('BSR_URL', None)
        self.assertEqual(receiver.base_url(None), receiver.DEFAULT_URL)
        with self.assertRaises(SystemExit):
            receiver.base_url('http://example.com')
        os.environ['BSR_URL'] = 'http://example.com'
        try:
            with self.assertRaises(SystemExit):
                receiver.base_url(None)
        finally:
            os.environ.pop('BSR_URL', None)

    def test_report_md_names_what_is_attached(self):
        md = receiver.report_md({'id': 'abcdefghij', 'created': 1795800000000, 'summary': 'It froze', 'description': 'It froze\nwhen I clicked',
                                 'version': '1.0.0', 'build': 'web app', 'os': 'linux', 'contact': None}, ['rc.bsc'])
        self.assertTrue(md.startswith('# It froze\n'))
        self.assertIn('- Contact: none given', md)
        self.assertIn('- Attached: rc.bsc', md)
        self.assertIn('- Kind: bug', md)
        self.assertIn('when I clicked', md)


    def test_a_suggestion_is_saved_with_its_kind_and_pictures(self):
        jpg = base64.b64encode(b'JPEGX' + b'0' * 20).decode()
        png = base64.b64encode(PNG).decode()
        rep = {'id': 'abcdefghij', 'created': 1795800000000, 'summary': 'A Smith chart', 'description': 'A Smith chart'+chr(10)*2+'why', 'version': '1.1.0',
               'build': 'desktop app', 'os': 'linux', 'diagnostics': '', 'contact': None, 'kind': 'suggestion',
               'pictures': [{'name': 'picture1', 'type': 'image/png', 'bytes': 1}, {'name': 'picture2', 'type': 'image/jpeg', 'bytes': 1}, {'name': '../evil', 'type': 'image/png', 'bytes': 1}]}
        class Fake:
            def call(self, method, path):
                if path.endswith('/picture1'): return {'type': 'image/png', 'data': png}
                if path.endswith('/picture2'): return {'type': 'image/jpeg', 'data': jpg}
                if path.endswith('/abcdefghij'): return rep
                raise AssertionError(path)
        with tempfile.TemporaryDirectory() as td:
            folder, summary, kind = receiver.save_report(Fake(), Path(td), {'id': 'abcdefghij'})
            self.assertEqual(kind, 'suggestion')
            self.assertEqual(sorted(p.name for p in folder.iterdir()), ['diagnostics.txt', 'picture1.png', 'picture2.jpg', 'report.json', 'report.md'])
            self.assertEqual((folder / 'picture1.png').read_bytes(), PNG)
            self.assertEqual(json.loads((folder / 'report.json').read_text(encoding='utf-8'))['kind'], 'suggestion')
            md = (folder / 'report.md').read_text(encoding='utf-8')
            self.assertIn('- Kind: suggestion', md)
            self.assertIn('Attached: picture1.png, picture2.jpg', md)


@unittest.skipUnless(worker_up(), f'no local report Worker at {URL}')
class EndToEnd(unittest.TestCase):
    def test_pull_saves_every_file_then_deletes_on_the_worker(self):
        api = receiver.Api(URL, DEV_TOKEN)
        for e in api.call('GET', '/api/owner/reports')['reports']:   # leftovers of an earlier run
            api.call('DELETE', f"/api/owner/reports/{e['id']}")
        a = post({'v': 1, 'description': 'Scope froze after moving R1\nSteps: open rc, drag R1.', 'version': '1.0.0', 'build': 'desktop app',
                  'os': 'windows x86_64', 'diagnostics': '### BetterSPICE diagnostics\n- Version: 1.0.0', 'contact': 'user@example.com',
                  'circuit': {'name': '..\\rc filter.bsc', 'text': CIRCUIT}, 'screenshot': {'type': 'image/png', 'data': base64.b64encode(PNG).decode()}})
        b = post({'v': 1, 'description': 'Only words', 'version': '1.0.0', 'build': 'web app', 'os': 'linux', 'diagnostics': 'd'})
        with tempfile.TemporaryDirectory() as td:
            out = Path(td)
            saved = receiver.pull_once(api, out, receiver.Log(out, echo=False), toast=False)
            self.assertEqual(len(saved), 2)
            fa = next(f for f in saved if f.name.endswith(a))
            fb = next(f for f in saved if f.name.endswith(b))
            self.assertRegex(fa.name, r'^\d{4}-\d{2}-\d{2}-' + a + '$')
            self.assertEqual(sorted(p.name for p in fa.iterdir()), ['diagnostics.txt', 'rc filter.bsc', 'report.json', 'report.md', 'screenshot.png'])
            self.assertEqual((fa / 'rc filter.bsc').read_text(encoding='utf-8'), CIRCUIT)
            self.assertEqual((fa / 'screenshot.png').read_bytes(), PNG)
            md = (fa / 'report.md').read_text(encoding='utf-8')
            self.assertIn('# Scope froze after moving R1', md)
            self.assertIn('- Contact: user@example.com', md)
            self.assertIn('Steps: open rc, drag R1.', md)
            self.assertEqual((fa / 'diagnostics.txt').read_text(encoding='utf-8'), '### BetterSPICE diagnostics\n- Version: 1.0.0')
            self.assertEqual(sorted(p.name for p in fb.iterdir()), ['diagnostics.txt', 'report.json', 'report.md'])
            self.assertEqual(api.call('GET', '/api/owner/reports')['reports'], [], 'deleted on the Worker after saving')
            self.assertEqual(receiver.pull_once(api, out, receiver.Log(out, echo=False), toast=False), [], 'nothing twice')

    def test_a_wrong_token_saves_nothing_and_says_why(self):
        with tempfile.TemporaryDirectory() as td:
            out = Path(td)
            lines = []
            log = lambda m: lines.append(m)
            self.assertEqual(receiver.pull_once(receiver.Api(URL, 'wrong-token-wrong-token-wrong-token'), out, log, toast=False), [])
            self.assertTrue(any('HTTP 401' in l for l in lines), lines)
            self.assertFalse(any(DEV_TOKEN in l for l in lines), 'the token is never logged')


if __name__ == '__main__':
    unittest.main(verbosity=2)
