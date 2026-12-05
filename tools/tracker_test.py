#!/usr/bin/env python3
"""Tests of tools/tracker.py on a small tracker file of its own (TRACKER_FILE), never the real one.

Run: python -I tools/tracker_test.py
"""
import json
import os
import subprocess
import sys
import tempfile
import threading
import time
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
TRACKER = os.path.join(HERE, 'tracker.py')


def fixture():
    item = lambda iid, **kw: dict({'id': iid, 'phase': '1', 'lane': 'C', 'title': f'Item {iid}', 'tags': [], 'audit': [],
                                   'release': None, 'plan': [1, 1], 'needs': [], 'status': 'todo', 'agent': None, 'agents': [],
                                   'runs_used': 0, 'proof': {'text': 'x', 'before': 'pending', 'after': 'pending', 'test': None,
                                                             'reason': None},
                                   'commits': [], 'started_at': None, 'done_at': None, 'note': None, 'left': None,
                                   'left_by': None, 'left_at': None, 'waits': [], 'updated_at': None}, **kw)
    return {
        'schema': 1,
        'meta': {'title': 'Test plan', 'start_date': None, 'days': 14, 'runs_planned': '2', 'runs_used': 0,
                 'created': '2026-12-05T10:00:00+01:00', 'updated': '2026-12-05T10:00:00+01:00', 'updated_by': 'test'},
        'items': [item('1.1'), item('1.2'), item('0.1', no_code=True), item('0.3', children=['Q1', 'Q2']),
                  item('Q1', parent='0.3'), item('Q2', parent='0.3')],
        'decisions': [{'id': 'D1', 'title': 't', 'rec': 'r', 'state': 'open', 'answer': None, 'at': None, 'by': None, 'blocks': []}],
        'rules': [{'id': 'RL-1.01', 'group': 'brief', 'state': 'open', 'via': None, 'note': None, 'at': None, 'by': None}],
        'security': [{'id': 'S-1', 'line': 'one line', 'state': 'todo'}],
        'activity': [{'t': '2026-12-05T10:00:00+01:00', 'who': 'test', 'item': None, 'kind': 'created', 'text': 'created'}],
        'notes': [],
    }


class TrackerTest(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix='tracker-test-')
        self.file = os.path.join(self.dir, 'tracker.json')
        with open(self.file, 'w', encoding='utf-8') as f:
            json.dump(fixture(), f)

    def run_t(self, *args):
        env = dict(os.environ, TRACKER_FILE=self.file)
        r = subprocess.run([sys.executable, TRACKER, *args], capture_output=True, text=True, env=env, timeout=60)
        return r.returncode, r.stdout + r.stderr

    def data(self):
        with open(self.file, encoding='utf-8') as f:
            return json.load(f)

    def it(self, iid):
        return next(i for i in self.data()['items'] if i['id'] == iid)

    def test_flow_and_done_rules(self):
        self.assertEqual(self.run_t('start', '1.1', '--agent', 'A1')[0], 0)
        self.assertEqual(self.it('1.1')['status'], 'doing')
        code, out = self.run_t('done', '1.1', '--agent', 'A1')
        self.assertEqual(code, 1, out)  # no proof, no commit
        self.assertIn('fail before', out)
        self.run_t('proof', '1.1', '--agent', 'A1', '--before', 'pass', '--after', 'pass', '--test', 't1')
        code, out = self.run_t('done', '1.1', '--agent', 'A1')
        self.assertEqual(code, 1, out)  # a check that passed before proves nothing
        self.assertEqual(self.run_t('proof', '1.1', '--agent', 'A1', '--before', 'none', '--after', 'pass', '--test', 't1')[0], 2)
        self.run_t('proof', '1.1', '--agent', 'A1', '--before', 'fail', '--after', 'pass', '--test', 't1')
        self.assertEqual(self.it('1.1')['status'], 'proving')
        code, out = self.run_t('done', '1.1', '--agent', 'A1')
        self.assertEqual(code, 1, out)
        self.assertIn('no commit', out)
        self.assertEqual(self.run_t('commit', '1.1', 'abc1234def', '--agent', 'A1')[0], 0)
        self.assertEqual(self.run_t('done', '1.1', '--agent', 'A1')[0], 0)
        i = self.it('1.1')
        self.assertEqual((i['status'], i['commits']), ('done', ['abc1234de']))
        kinds = [e['kind'] for e in self.data()['activity'] if e['item'] == '1.1']
        self.assertEqual(sorted(kinds), sorted(['start', 'proof', 'proof', 'commit', 'done']))
        self.assertTrue(os.path.exists(os.path.join(self.dir, 'tracker.js')))

    def test_no_code_item_and_umbrella(self):
        self.run_t('start', '0.1', '--agent', 'A2')
        self.run_t('proof', '0.1', '--agent', 'A2', '--before', 'none', '--reason', 'nothing to fail', '--after', 'pass', '--test', 'read')
        self.assertEqual(self.run_t('done', '0.1', '--agent', 'A2')[0], 1)
        self.assertEqual(self.run_t('done', '0.1', '--agent', 'A2', '--no-commit', 'owner reading only')[0], 0)
        self.assertEqual(self.run_t('progress', '0.3', '--agent', 'A2', '--note', 'x')[0], 1)  # the umbrella follows its children
        self.assertEqual(self.run_t('start', '0.3', '--agent', 'A2')[0], 0)  # starts each quick win
        self.assertEqual((self.it('Q1')['status'], self.it('Q2')['status']), ('doing', 'doing'))
        self.run_t('start', 'q1', '--agent', 'A2')
        self.assertEqual(self.it('0.3')['status'], 'doing')

    def test_start_is_idempotent_and_needs_agent(self):
        self.assertEqual(self.run_t('start', '1.2')[0], 2)
        self.run_t('start', '1.2', '--agent', 'A3')
        self.run_t('start', '1.2', '--agent', 'A3', '--auto')
        starts = [e for e in self.data()['activity'] if e['kind'] == 'start']
        self.assertEqual(len(starts), 1)
        self.assertEqual(self.data()['meta']['runs_used'], 1)
        self.assertEqual(self.run_t('start', '9.9', '--agent', 'A3')[0], 4)

    def test_check_agent(self):
        self.run_t('start', '1.1', '--agent', 'A4')
        code, out = self.run_t('check-agent', 'A4', '--items', '1.1')
        self.assertEqual(code, 1, out)
        self.assertIn('nothing recorded', out)
        self.run_t('progress', '1.1', '--agent', 'A4', '--note', 'half way')
        code, out = self.run_t('check-agent', 'A4', '--items', '1.1')
        self.assertEqual(code, 1, out)
        self.assertIn('still In progress', out)
        self.run_t('progress', '1.1', '--agent', 'A4', '--note', 'half way', '--left', 'the second case')
        self.assertEqual(self.run_t('check-agent', 'A4', '--items', '1.1')[0], 0)
        code, out = self.run_t('check-agent', 'A4', '--items', '1.1', '--commits', 'feedbeef12')
        self.assertEqual(code, 1, out)
        self.assertIn('commit feedbeef1', out)
        self.run_t('commit', '1.1', 'feedbeef12', '--agent', 'A4')
        self.assertEqual(self.run_t('check-agent', 'A4', '--items', '1.1', '--commits', 'feedbeef12')[0], 0)
        # another agent's entries do not count for A5
        self.run_t('start', '1.2', '--agent', 'A5')
        self.run_t('block', '1.2', '--agent', 'A4', '--waits', 'D1', '--note', 'x')
        self.assertEqual(self.run_t('check-agent', 'A5', '--items', '1.2')[0], 1)

    def test_decision_rule_lead_plan(self):
        self.assertEqual(self.run_t('decision', 'd1', '--state', 'decided')[0], 2)
        self.assertEqual(self.run_t('decision', 'D1', '--state', 'decided', '--answer', '(a)')[0], 0)
        self.assertEqual(self.run_t('rule', '1.01', '--state', 'adopted')[0], 0)
        self.assertEqual(self.run_t('lead', 's-1', '--state', 'doing')[0], 0)
        self.assertEqual(self.run_t('plan-start', '2026-12-07')[0], 0)
        self.assertEqual(self.run_t('release', '1.2', '2.0')[0], 2)
        D = self.data()
        self.assertEqual((D['decisions'][0]['state'], D['rules'][0]['state'], D['security'][0]['state'], D['meta']['start_date']),
                         ('decided', 'adopted', 'doing', '2026-12-07'))

    def test_waves_and_tiers(self):
        F = self.file
        D = self.data(); D['meta']['waves'] = [{'n': 1, 'name': 'One', 'hours': 3, 'started_at': None, 'closed_at': None}]
        open(F, 'w', encoding='utf-8').write(json.dumps(D))
        self.assertEqual(self.run_t('wave', 'close', '1')[0], 1)
        self.assertEqual(self.run_t('wave', 'open', '9')[0], 4)
        self.assertEqual(self.run_t('wave', 'open', '1')[0], 0)
        self.assertEqual(self.run_t('wave', 'close', '1', '--note', 'ok')[0], 0)
        w = self.data()['meta']['waves'][0]
        self.assertTrue(w['started_at'] and w['closed_at'] and self.data()['meta']['start_date'])
        self.assertEqual(self.run_t('tier', '1.1', 'gpt')[0], 2)
        self.assertEqual(self.run_t('tier', '1.1', 'haiku')[0], 0)
        rc, out = self.run_t('tier', '1.1', 'sonnet', '--note', 'first try failed review')
        self.assertIn('escalated', out)
        self.assertEqual(self.it('1.1')['tier'], 'sonnet')

    def test_parallel_writers_lose_nothing(self):
        errs = []

        def worker(n):
            code, out = self.run_t('note', '-', '--agent', f'W{n}', '--note', f'note {n}')
            if code:
                errs.append(out)
        ts = [threading.Thread(target=worker, args=(n,)) for n in range(8)]
        [t.start() for t in ts]
        [t.join() for t in ts]
        self.assertEqual(errs, [])
        self.assertEqual(len(self.data()['notes']), 8)

    def test_stale_lock_is_taken_over(self):
        lock = self.file + '.lock'
        with open(lock, 'w') as f:
            f.write('dead')
        old = time.time() - 60
        os.utime(lock, (old, old))
        self.assertEqual(self.run_t('note', '-', '--agent', 'A6', '--note', 'after a stale lock')[0], 0)
        self.assertFalse(os.path.exists(lock))


if __name__ == '__main__':
    unittest.main()
