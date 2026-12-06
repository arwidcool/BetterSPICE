"""release.py publish --hold and go: a held release stays a draft with every file uploaded (nobody sees it, no release email),
and go publishes only a draft that is complete. Nothing here talks to GitHub. Run: python scripts/release/test_release_hold.py"""
import os, sys, tempfile, types, unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
sys.argv = ['release.py']
import release as R

FULL = ['pkg.exe', 'SHA256SUMS.txt', 'app.json', 'app.json.sig']


def with_fakes(releases, body):
    """Run body() against a recorder in place of GitHub; returns (calls, exit message or None)."""
    log = []

    def fake_call(method, url, tok, data=None, ctype='application/json', timeout=120, size=None):
        what = url.split('name=')[-1] if 'name=' in url else url.rsplit('/', 1)[-1]
        sent = data if isinstance(data, bytes) else b''
        log.append((method, what, sent))
        return {'id': 7}

    names = ('call', 'write_token', 'releases', 'manifest', 'check_no_token', 'check_notices', 'check_version_sweep', 'sign', 'write_latest')
    saved = {n: getattr(R, n) for n in names}
    R.call = fake_call
    R.write_token = lambda: 't'
    R.releases = lambda tok: releases
    R.manifest = lambda *a, **k: {'packages': [{'asset': 'pkg.exe', 'size': 1, 'sha256': 'x', 'platform': 'p', 'kind': 'k'}]}
    R.check_no_token = R.check_notices = R.check_version_sweep = R.write_latest = lambda *a, **k: None
    R.sign = lambda *a: 'sig'
    code = None
    try:
        body()
    except SystemExit as e:
        code = str(e)
    finally:
        for n, f in saved.items():
            setattr(R, n, f)
    return log, code


def publish(hold):
    d = tempfile.mkdtemp()
    open(os.path.join(d, 'pkg.exe'), 'wb').write(b'x')
    a = types.SimpleNamespace(version='9.9.9', commit='abcdef012345', dir=d, notes_file=None, notes='n', min_from='0.1.0', bs_patch='x',
                              prerelease=False, dry_run=False, allow_stale_version='', hold=hold)
    return with_fakes([], lambda: R.cmd_publish(a))


def draft(names, is_draft=True, state='uploaded'):
    return {'tag_name': R.TAG + '9.9.9', 'id': 7, 'draft': is_draft, 'assets': [{'name': n, 'state': state} for n in names]}


def go(releases):
    return with_fakes(releases, lambda: R.cmd_go(types.SimpleNamespace(version='9.9.9')))


def published(log):
    return [c for c in log if c[0] == 'PATCH' and b'"draft": false' in c[2]]


class Hold(unittest.TestCase):
    def test_hold_uploads_everything_and_publishes_nothing(self):
        log, code = publish(True)
        self.assertIsNone(code)
        self.assertEqual([w for m, w, _ in log if m == 'POST' and w != 'releases'], ['pkg.exe', 'SHA256SUMS.txt', 'app.json', 'app.json.sig'])
        self.assertEqual(published(log), [])
        self.assertTrue(any(b'"draft": true' in c[2] for c in log if c[1] == 'releases'))

    def test_publish_without_hold_still_publishes(self):
        log, code = publish(False)
        self.assertIsNone(code)
        self.assertEqual(len(published(log)), 1)

    def test_go_publishes_a_complete_draft_once(self):
        log, code = go([draft(FULL)])
        self.assertIsNone(code)
        self.assertEqual(len(published(log)), 1)

    def test_go_refuses_anything_else(self):
        for releases in ([], [draft(FULL, is_draft=False)], [draft(FULL), draft(FULL)], [draft(FULL[:-1])], [draft(FULL, state='new')]):
            log, code = go(releases)
            self.assertIsNotNone(code, releases)
            self.assertEqual(published(log), [], releases)


if __name__ == '__main__':
    unittest.main()
