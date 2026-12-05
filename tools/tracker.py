#!/usr/bin/env python3
"""The one writer of the plan tracker.

Agents and the lead change the tracker only through this script, never by editing the JSON by hand. The data file is
projects/audit-tracker/data/tracker.json in the MAIN working tree (found through `git rev-parse --git-common-dir`, so
an agent in a worktree updates the same file). TRACKER_FILE overrides the path (tests use a copy). Each change takes a
lock (exclusive create of <file>.lock, retried, stale after 30 s), writes atomically (temp file, then replace), appends
one line to the activity log (time, agent, item, kind, text) and regenerates <file stem>.js for pages opened from disk.

  start ITEM --agent NAME [--note TEXT]            an agent starts work (In progress)
  progress ITEM --agent NAME --note TEXT [--left TEXT]   what was done, and what is left if the agent stops here
  proof ITEM --agent NAME --before fail|pass|none --after fail|pass|pending --test NAME [--reason TEXT]
  commit ITEM SHA --agent NAME [--note TEXT]       record a commit on the item
  done ITEM --agent NAME [--note TEXT] [--no-commit REASON]
        refused unless the proof failed before (or has no before check, with --reason given to proof), passes after,
        and the item has a commit (items marked no_code may give --no-commit REASON instead)
  block ITEM --agent NAME --waits X --note TEXT    blocked, waiting for X (an item, a decision or anything else)
  unblock ITEM --agent NAME [--note TEXT]
  note ITEM|- --agent NAME --note TEXT              a note on an item, or a general note with -
  decision D# [--state open|asked|decided] [--answer TEXT] [--by owner|lead] [--agent NAME]
        [--authority owner|lead] [--default TEXT] [--blocked TEXT] [--before-wave N]
        deciding a decision whose authority is owner (or has none set) is refused unless --by owner is given
  rule RL-x.yy --state adopted|later|rejected|open [--note TEXT] [--agent NAME]
  release ITEM 1.1.0|1.2.0|later|none [--agent NAME]
  lead S-# --state todo|doing|proving|done [--agent NAME]   state of a private lead (one line only, never details)
  plan-start YYYY-MM-DD [--agent NAME]              date of wave 1 (the plan runs in waves, not calendar days)
  wave open|close N [--agent NAME] [--note TEXT]    the lead opens a wave (a batch of agents run together) and closes it after review
  tier ITEM haiku|sonnet|opus [--agent NAME] [--note TEXT]   the model tier of an item; raising it records the escalation
  check                                             validate the plan: dangling needs, cycles, wave order, proof text, decisions, writes; exit 1 on an error
  ready [--wave N]                                  items that can start now (To do, needs Done, no open decision, no writes overlap)
  writes ITEM --add GLOB [--add GLOB ...] [--remove]   the files an item may change (globs, repo-relative); --remove takes them off
  needs ITEM --add ID [--add ID ...] [--remove]     plan dependencies (item or decision IDs, or ext:TEXT for something outside the plan)
  check-writes --items A,B --commits SHA,...        files the commits touched outside the items' writes (exit 1 when there are some)
  status                                            a short summary
  show ITEM                                         one item as JSON
  check-agent NAME [--items A,B] [--since ISO] [--commits SHA,...]
        exit 0 when the agent has a progress, proof, commit, done or block entry on each item since its start, left no
        item In progress or Proving without --left, and every listed commit is recorded. Used by the stop hook.

Exit codes: 0 done, 1 refused (a rule of the tracker is not met), 2 wrong arguments, 3 lock or file error,
4 unknown item, decision, rule or lead.
"""
import argparse
import datetime as dt
import fnmatch
import json
import os
import re
import subprocess
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
REL = os.path.join('projects', 'audit-tracker', 'data', 'tracker.json')
KINDS_WORK = ('progress', 'proof', 'commit', 'done', 'block')
ST_NAME = {'todo': 'To do', 'doing': 'In progress', 'proving': 'Proving', 'done': 'Done', 'blocked': 'Blocked'}


class Refused(Exception):
    def __init__(self, msg, code=1):
        super().__init__(msg)
        self.code = code


def main_root():
    try:
        r = subprocess.run(['git', 'rev-parse', '--git-common-dir'], cwd=HERE, capture_output=True, text=True, timeout=10)
        common = r.stdout.strip()
        if r.returncode == 0 and common:
            common = common if os.path.isabs(common) else os.path.join(HERE, common)
            return os.path.dirname(os.path.normpath(common))
    except (OSError, subprocess.SubprocessError):
        pass
    return os.path.dirname(HERE)


def data_file():
    return os.environ.get('TRACKER_FILE') or os.path.join(main_root(), REL)


def now():
    return dt.datetime.now().astimezone().replace(microsecond=0).isoformat()


def parse_t(s):
    t = dt.datetime.fromisoformat(s.replace('Z', '+00:00'))
    return t if t.tzinfo else t.astimezone()


# ---------- file access: lock, read, atomic write ----------

class Locked:
    def __init__(self, path):
        self.lock = path + '.lock'

    def __enter__(self):
        deadline = time.time() + 15
        while True:
            try:
                fd = os.open(self.lock, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
                os.write(fd, f'{os.getpid()} {now()}\n'.encode())
                os.close(fd)
                return self
            except (FileExistsError, PermissionError):
                try:
                    if time.time() - os.path.getmtime(self.lock) > 30:
                        os.remove(self.lock)  # stale: its writer died
                        continue
                except OSError:
                    pass
                if time.time() > deadline:
                    raise Refused(f'the tracker stays locked by another writer ({self.lock}); try again', 3)
                time.sleep(0.05)

    def __exit__(self, *a):
        try:
            os.remove(self.lock)
        except OSError:
            pass


def read(path):
    try:
        with open(path, encoding='utf-8') as f:
            return json.load(f)
    except FileNotFoundError:
        raise Refused(f'no tracker file at {path}', 3)
    except (OSError, ValueError) as e:
        raise Refused(f'cannot read {path}: {e}', 3)


def replace_retry(tmp, dst):
    deadline = time.time() + 5
    while True:
        try:
            os.replace(tmp, dst)
            return
        except PermissionError:  # Windows: a reader holds the file open for a moment
            if time.time() > deadline:
                raise
            time.sleep(0.05)


def write(path, D):
    derive(D)
    body = json.dumps(D, ensure_ascii=False, indent=1) + '\n'
    js = '// Generated by tools/tracker.py from ' + os.path.basename(path) + '. Do not edit.\nwindow.AUDIT_TRACKER = ' + \
        json.dumps(D, ensure_ascii=False) + ';\n'
    stem = os.path.splitext(path)[0]
    for dst, text in ((path, body), (stem + '.js', js)):
        tmp = f'{dst}.{os.getpid()}.tmp'
        with open(tmp, 'w', encoding='utf-8', newline='\n') as f:
            f.write(text)
        replace_retry(tmp, dst)


def derive(D):
    """Fields computed from the others: umbrella items, agent runs, activity order."""
    by = {i['id']: i for i in D['items']}
    for i in D['items']:
        kids = [by[k] for k in i.get('children') or [] if k in by]
        if not kids:
            continue
        sts = [k['status'] for k in kids]
        i['status'] = 'done' if all(s == 'done' for s in sts) else 'todo' if all(s == 'todo' for s in sts) else 'doing'
        i['commits'] = sorted({c for k in kids for c in k['commits']})
        i['agents'] = sorted({a for k in kids for a in k['agents']})
        i['agent'] = next((k['agent'] for k in kids if k['agent'] and k['status'] not in ('todo', 'done')), i['agents'][-1] if i['agents'] else None)
        starts = sorted(k['started_at'] for k in kids if k.get('started_at'))
        i['started_at'] = starts[0] if starts else None
        i['done_at'] = max(k['done_at'] for k in kids) if i['status'] == 'done' else None
    D['activity'].sort(key=lambda a: parse_t(a['t']), reverse=True)
    starters = {a['who'] for a in D['activity'] if a['kind'] == 'start' and a['who'] not in ('owner', 'lead')}
    D['meta']['runs_used'] = len(starters)


# ---------- lookups ----------

def norm_item(s):
    s = s.strip()
    return s.upper() if re.fullmatch(r'[qpbQPB]\d+', s) else s


def item(D, iid):
    iid = norm_item(iid)
    for i in D['items']:
        if i['id'] == iid:
            return i
    raise Refused(f'unknown item {iid!r}. Items: ' + ', '.join(i['id'] for i in D['items']), 4)


def find(lst, key, what):
    for x in lst:
        if x['id'] == key:
            return x
    raise Refused(f'unknown {what} {key!r}. Known: ' + ', '.join(x['id'] for x in lst), 4)


def need_agent(a):
    if not a.agent:
        raise Refused('give --agent NAME (the name from your brief, the same on every call)', 2)
    return a.agent


def log(D, who, iid, kind, text, **extra):
    e = {'t': now(), 'who': who, 'item': iid, 'kind': kind, 'text': text}
    e.update({k: v for k, v in extra.items() if v is not None})
    D['activity'].insert(0, e)
    D['meta']['updated'] = e['t']
    D['meta']['updated_by'] = who
    return e


def touch(i, who):
    i['updated_at'] = now()
    if who not in i['agents'] and who not in ('lead', 'owner'):
        i['agents'].append(who)


def no_umbrella(i):
    if i.get('children'):
        raise Refused(f"{i['id']} is the umbrella of {', '.join(i['children'])}: record the work on those items, its state follows them")


# ---------- commands ----------

def c_start(D, a):
    who = need_agent(a)
    i = item(D, a.item)
    if i.get('children'):  # the umbrella: start each of its items that is not done yet
        changed = False
        for k in i['children']:
            if item(D, k)['status'] != 'done':
                changed = c_start(D, argparse.Namespace(**dict(vars(a), item=k))) or changed
        return changed
    if i['status'] == 'done':
        raise Refused(f"{i['id']} is already Done. Ask the lead before reopening it")
    at = parse_t(a.at).astimezone().replace(microsecond=0).isoformat() if a.at else now()
    for e in D['activity']:
        if e['kind'] == 'start' and e['who'] == who and e['item'] == i['id'] and i['status'] in ('doing', 'proving', 'blocked'):
            print(f"{i['id']} already started by {who} at {e['t']}")
            return False
    i['status'] = 'doing' if i['status'] != 'blocked' else 'blocked'
    i['agent'] = who
    i['started_at'] = i['started_at'] or at
    i['runs_used'] = i.get('runs_used', 0) + 1
    i['left'] = None
    touch(i, who)
    text = a.note or ('Started' + (' (recorded by the start hook)' if a.auto else ''))
    e = log(D, who, i['id'], 'start', text, agent_id=a.agent_id)
    e['t'] = at
    print(f"{i['id']} In progress, agent {who}")
    return True


def c_progress(D, a):
    who = need_agent(a)
    i = item(D, a.item)
    no_umbrella(i)
    if not a.note:
        raise Refused('give --note with what was done', 2)
    if i['status'] == 'todo':
        i['status'] = 'doing'
        i['agent'] = who
        i['started_at'] = i['started_at'] or now()
    i['note'] = a.note
    if a.left is not None:
        i['left'], i['left_by'], i['left_at'] = a.left, who, now()
    touch(i, who)
    log(D, who, i['id'], 'progress', a.note + (f' Left: {a.left}' if a.left else ''))
    print(f"{i['id']} progress recorded")
    return True


def c_proof(D, a):
    who = need_agent(a)
    i = item(D, a.item)
    no_umbrella(i)
    if a.before == 'none' and not a.reason:
        raise Refused('--before none needs --reason (why there is no check that fails on the old code)', 2)
    p = i['proof']
    p.update({'before': a.before, 'after': a.after, 'test': a.test, 'reason': a.reason})
    if i['status'] in ('todo', 'doing') and a.after == 'pass':
        i['status'] = 'proving'
    elif i['status'] == 'todo':
        i['status'] = 'doing'
    i['agent'] = i['agent'] or who
    touch(i, who)
    txt = f'Proof {a.test}: before {a.before}, after {a.after}' + (f' ({a.reason})' if a.reason else '') + (f'. {a.note}' if a.note else '')
    log(D, who, i['id'], 'proof', txt, test=a.test)
    print(f"{i['id']} proof recorded: before {a.before}, after {a.after}")
    return True


def resolve_sha(sha):
    if not re.fullmatch(r'[0-9a-fA-F]{7,40}', sha):
        raise Refused(f'{sha!r} is not a commit hash (7 to 40 hex digits)', 2)
    try:
        r = subprocess.run(['git', 'rev-parse', '--verify', '--quiet', sha + '^{commit}'], cwd=main_root(),
                           capture_output=True, text=True, timeout=10)
        if r.returncode == 0 and r.stdout.strip():
            full = r.stdout.strip()
            s = subprocess.run(['git', 'log', '-1', '--format=%s', full], cwd=main_root(), capture_output=True, text=True, timeout=10)
            return full[:9], s.stdout.strip()[:120]
        if os.environ.get('TRACKER_FILE'):
            return sha.lower()[:9], None  # test copies may name made-up commits
        raise Refused(f'commit {sha} is not in the repository (commit first, then record it)')
    except (OSError, subprocess.SubprocessError):
        return sha.lower()[:9], None


def c_commit(D, a):
    who = need_agent(a)
    i = item(D, a.item)
    no_umbrella(i)
    short, subj = resolve_sha(a.sha)
    if short in i['commits']:
        print(f'{short} already recorded on {i["id"]}')
        return False
    i['commits'].append(short)
    if i['status'] == 'todo':
        i['status'] = 'doing'
    i['agent'] = i['agent'] or who
    touch(i, who)
    log(D, who, i['id'], 'commit', f'Commit {short}' + (f': {subj}' if subj else '') + (f'. {a.note}' if a.note else ''), sha=short)
    print(f"{i['id']} commit {short} recorded")
    return True


def done_problems(i, no_commit):
    p, bad = i['proof'], []
    if not (p['before'] == 'fail' or (p['before'] == 'none' and p.get('reason'))):
        bad.append(f"the proof must fail before the change (now: before {p['before']}). Record it: tracker.py proof {i['id']} --before fail --after pass --test NAME")
    if p['after'] != 'pass':
        bad.append(f"the proof must pass after the change (now: after {p['after']})")
    if not i['commits']:
        if i.get('no_code') and no_commit:
            pass
        elif i.get('no_code'):
            bad.append(f"no commit recorded: give tracker.py commit {i['id']} SHA, or --no-commit REASON (this item makes no code)")
        else:
            bad.append(f"no commit recorded: tracker.py commit {i['id']} SHA")
    return bad


def c_done(D, a):
    who = need_agent(a)
    i = item(D, a.item)
    no_umbrella(i)
    if i['status'] == 'done':
        print(f"{i['id']} is already Done")
        return False
    bad = done_problems(i, a.no_commit)
    if bad:
        raise Refused(f"{i['id']} cannot be Done yet:\n  - " + '\n  - '.join(bad))
    i['status'] = 'done'
    i['done_at'] = now()
    i['left'] = None
    if a.note:
        i['note'] = a.note
    touch(i, who)
    log(D, who, i['id'], 'done', (a.note or 'Done') + (f' (no commit: {a.no_commit})' if a.no_commit and not i['commits'] else ''))
    print(f"{i['id']} Done")
    return True


def c_block(D, a):
    who = need_agent(a)
    i = item(D, a.item)
    no_umbrella(i)
    i['status'] = 'blocked'
    w = [x.strip() for x in a.waits.split(',') if x.strip()]
    i['waits'] = sorted(set(i.get('waits', [])) | set(w))
    i['note'] = a.note
    touch(i, who)
    log(D, who, i['id'], 'block', f"Waits for {', '.join(w)}. {a.note}")
    print(f"{i['id']} Blocked, waits for {', '.join(w)}")
    return True


def c_unblock(D, a):
    who = need_agent(a)
    i = item(D, a.item)
    no_umbrella(i)
    if i['status'] != 'blocked':
        raise Refused(f"{i['id']} is not Blocked (it is {ST_NAME[i['status']]})")
    i['status'] = 'doing' if i['agent'] else 'todo'
    i['waits'] = []
    if a.note:
        i['note'] = a.note
    touch(i, who)
    log(D, who, i['id'], 'unblock', a.note or 'Unblocked')
    print(f"{i['id']} {ST_NAME[i['status']]}")
    return True


def c_note(D, a):
    who = need_agent(a)
    if not a.note:
        raise Refused('give --note TEXT', 2)
    if a.item == '-':
        D['notes'].insert(0, {'t': now(), 'who': who, 'text': a.note})
        log(D, who, None, 'note', a.note)
    else:
        i = item(D, a.item)
        i['note'] = a.note
        touch(i, who)
        log(D, who, i['id'], 'note', a.note)
    print('note recorded')
    return True


def dec_wave(d):
    return d.get('needed_before_wave', d.get('before_wave'))


def c_decision(D, a):
    who = a.by or a.agent or 'lead'
    d = find(D['decisions'], a.id.upper(), 'decision')
    fields = {'authority': a.authority, 'default_if_unanswered': a.default, 'blocked_behavior': a.blocked,
              'needed_before_wave': a.before_wave}
    if a.state is None and all(v is None for v in fields.values()):
        raise Refused('give --state, or a field to set (--authority, --default, --blocked, --before-wave)', 2)
    if a.authority not in (None, 'owner', 'lead'):
        raise Refused('--authority is owner or lead', 2)
    if a.state == 'decided' and not a.answer:
        raise Refused('a decided decision needs --answer TEXT (the owner\'s answer)', 2)
    if a.state == 'decided':
        auth = d.get('authority') or 'owner'  # no authority set: treat as the owner's, an agent never decides for the owner
        if auth == 'owner' and a.by != 'owner':
            raise Refused(f"{d['id']} is the owner's decision: it is set decided only with --by owner, after the owner has answered in chat. "
                          'Agents never decide for the owner. Ask it with --state asked, or leave it open (the default applies: '
                          + (d.get('default_if_unanswered') or 'see the plan') + ')')
        if auth == 'lead' and who not in ('owner', 'lead'):
            raise Refused(f"{d['id']} is the lead's decision: an agent ({who}) does not set it. Tell the lead")
    for k, v in fields.items():
        if v is not None:
            d[k] = v
            if k == 'needed_before_wave' and 'before_wave' in d:
                d['before_wave'] = v
    if a.state:
        d['state'] = a.state
        if a.answer:
            d['answer'] = a.answer
        d['at'], d['by'] = now(), who
    bits = ([f'{d["id"]} {a.state}' + (f': {a.answer}' if a.answer else '')] if a.state else []) + \
        [f'{k} {v}' for k, v in fields.items() if v is not None]
    log(D, who, d['id'], 'decision', '; '.join(bits))
    print(f"{d['id']} " + ', '.join(bits[1:] if a.state else bits) if not a.state else f"{d['id']} {a.state}")
    return True


def c_rule(D, a):
    who = a.agent or 'lead'
    rid = a.id if a.id.upper().startswith('RL-') else 'RL-' + a.id
    r = find(D['rules'], rid.upper(), 'rule')
    r['state'], r['at'], r['by'] = a.state, now(), who
    if a.note:
        r['note'] = a.note
    log(D, who, None, 'rule', f"{r['id']} {a.state}" + (f": {a.note}" if a.note else ''))
    print(f"{r['id']} {a.state}")
    return True


def c_release(D, a):
    who = a.agent or 'lead'
    i = item(D, a.item)
    i['release'] = None if a.release == 'none' else a.release
    touch(i, who)
    log(D, who, i['id'], 'release', f"Release {a.release}")
    print(f"{i['id']} release {a.release}")
    return True


def c_lead(D, a):
    who = a.agent or 'lead'
    s = find(D['security'], a.id.upper(), 'lead')
    s['state'] = a.state
    log(D, who, None, 'lead', f"{s['id']} now {ST_NAME[a.state]}")
    print(f"{s['id']} {ST_NAME[a.state]}")
    return True


def c_plan_start(D, a):
    who = a.agent or 'lead'
    try:
        dt.date.fromisoformat(a.date)
    except ValueError:
        raise Refused(f'{a.date!r} is not a date (YYYY-MM-DD)', 2)
    D['meta']['start_date'] = a.date
    log(D, who, None, 'plan', f'Wave 1 of the plan is on {a.date}')
    print(f'plan starts {a.date}')
    return True


def c_wave(D, a):
    who = a.agent or 'lead'
    ws = D['meta'].get('waves') or []
    w = next((x for x in ws if x['n'] == a.n), None)
    if not w:
        raise Refused(f"unknown wave {a.n}. Waves: {', '.join(str(x['n']) for x in ws)}", 4)
    if a.what == 'open':
        if w.get('started_at'):
            print(f'wave {w["n"]} was already opened')
            return False
        w['started_at'] = now()
        if not D['meta'].get('start_date'):
            D['meta']['start_date'] = w['started_at'][:10]
        log(D, who, None, 'wave', f"Wave {w['n']} opened: {w['name']}" + (f'. {a.note}' if a.note else ''))
    else:
        if not w.get('started_at'):
            raise Refused(f'wave {w["n"]} was never opened')
        w['closed_at'] = now()
        log(D, who, None, 'wave', f"Wave {w['n']} closed" + (f'. {a.note}' if a.note else ''))
    print(f"wave {w['n']} {a.what}")
    return True


def c_tier(D, a):
    who = a.agent or 'lead'
    i = item(D, a.item)
    order = ['haiku', 'sonnet', 'opus']
    old = i.get('tier')
    i['tier'] = a.tier
    touch(i, who)
    esc = old in order and order.index(a.tier) > order.index(old)
    log(D, who, i['id'], 'note', (f"Escalated from {old} to {a.tier}" if esc else f"Model tier {a.tier}") + (f'. {a.note}' if a.note else ''))
    print(f"{i['id']} tier {a.tier}" + (' (escalated)' if esc else ''))
    return True


# ---------- plan: check, ready, writes, needs ----------

def real_items(D):
    return [i for i in D['items'] if not i.get('children')]


def split_needs(D, i):
    """Entries of i['needs'] as (items, decisions, external, unknown)."""
    its = {x['id'] for x in D['items']}
    ds = {x['id'] for x in D['decisions']}
    out = ([], [], [], [])
    for n in i.get('needs') or []:
        out[0 if n in its else 1 if n in ds else 2 if n.startswith('ext:') else 3].append(n)
    return out


def wave_span(i):
    p = i.get('plan')
    return (p[0], p[1] if len(p) > 1 and p[1] else p[0]) if p else None


def glob_norm(g):
    g = g.replace('\\', '/').lstrip('./') if g.startswith('./') else g.replace('\\', '/')
    return g + '**' if g.endswith('/') else g


def glob_base(g):
    m = re.search(r'[*?\[]', g)
    return g[:m.start()] if m else g


def globs_overlap(a, b):
    a, b = glob_norm(a), glob_norm(b)
    if a == b or fnmatch.fnmatchcase(a, b) or fnmatch.fnmatchcase(b, a):
        return True
    # a bare directory (no wildcard, no extension) covers what is below it
    for x, y in ((a, b), (b, a)):
        if x.endswith('/**') and glob_base(x[:-2]) and y.startswith(glob_base(x[:-2])):
            return True
    return False


def writes_overlap(wa, wb):
    return [(x, y) for x in wa for y in wb if globs_overlap(x, y)]


def depends(D):
    """needs between real items, umbrella needs expanded to their children: {id: set of ids it needs}."""
    by = {i['id']: i for i in D['items']}
    g = {}
    for i in D['items']:
        s = set()
        for n in split_needs(D, i)[0]:
            s |= set(by[n].get('children') or [n])
        g[i['id']] = s
    return g


def ancestors(g, n, seen=None):
    seen = set() if seen is None else seen
    for m in g.get(n, ()):
        if m not in seen:
            seen.add(m)
            ancestors(g, m, seen)
    return seen


def find_cycles(g):
    cycles, state, stack = [], {}, []

    def visit(n):
        state[n] = 1
        stack.append(n)
        for m in sorted(g.get(n, ())):
            if state.get(m) == 1:
                cycles.append(stack[stack.index(m):] + [m])
            elif m not in state:
                visit(m)
        stack.pop()
        state[n] = 2
    for n in sorted(g):
        if n not in state:
            visit(n)
    return cycles


def plan_problems(D):
    errs, warns = [], []
    by = {i['id']: i for i in D['items']}
    ds = {d['id']: d for d in D['decisions']}
    nwaves = {w['n'] for w in D['meta'].get('waves') or []}
    for i in D['items']:
        iid = i['id']
        its, decs, ext, unk = split_needs(D, i)
        for n in unk:
            errs.append(f'{iid}: needs {n!r}, which is no item and no decision' + (' (a decision that does not exist)' if re.fullmatch(r'D\d+', n) else
                                                                                   ' (write something outside the plan as ext:TEXT)'))
        for n in i.get('waits') or []:
            if re.fullmatch(r'D\d+', n) and n not in ds:
                errs.append(f'{iid}: waits for decision {n}, which does not exist')
        if not (i.get('proof') or {}).get('text', '').strip():
            errs.append(f'{iid}: no proof text (what the lead reruns to close it)')
        p = i.get('plan')
        if not p:
            errs.append(f'{iid}: no planned wave (plan)')
        else:
            if len(p) != 2 or p[0] > p[1]:
                errs.append(f'{iid}: plan {p} is not [first wave, last wave]')
            for w in p:
                if nwaves and w not in nwaves:
                    errs.append(f'{iid}: planned in wave {w}, which is not in meta.waves')
        for k in i.get('children') or []:
            if k not in by:
                errs.append(f'{iid}: child {k} does not exist')
            elif by[k].get('parent') != iid:
                errs.append(f'{iid}: child {k} has parent {by[k].get("parent")!r}')
        if i.get('parent') and (i['parent'] not in by or iid not in (by[i['parent']].get('children') or [])):
            errs.append(f'{iid}: parent {i["parent"]} does not list it as a child')
        a = wave_span(i)
        for n in its:
            b = wave_span(by[n])
            if a and b and a[0] < b[1]:
                errs.append(f'{iid} is planned from wave {a[0]} but needs {n}, which is planned until wave {b[1]}')
        for n in decs:
            w = dec_wave(ds[n])
            if a and w and a[0] < w:
                errs.append(f'{iid} is planned from wave {a[0]} but needs {n}, which is needed before wave {w}')
    for d in D['decisions']:
        for b in d.get('blocks') or []:
            if b not in by:
                errs.append(f'{d["id"]}: blocks {b}, which is no item')
        for k in ('authority', 'default_if_unanswered', 'blocked_behavior'):
            if not d.get(k):
                warns.append(f'{d["id"]}: no {k}')
        if not dec_wave(d):
            warns.append(f'{d["id"]}: no needed_before_wave')
    for c in find_cycles(depends(D)):
        errs.append('cycle in needs: ' + ' -> '.join(c))
    # writes overlaps: items that can run at the same time (no dependency between them)
    g = depends(D)
    its = [i for i in real_items(D) if i.get('writes') and i['status'] != 'done']
    for x in range(len(its)):
        for y in range(x + 1, len(its)):
            i, j = its[x], its[y]
            if i['id'] in ancestors(g, j['id']) or j['id'] in ancestors(g, i['id']):
                continue
            a, b = wave_span(i), wave_span(j)
            busy = i['status'] in ('doing', 'proving') and j['status'] in ('doing', 'proving')
            if busy or (a and b and a[0] <= b[1] and b[0] <= a[1]):
                ov = writes_overlap(i['writes'], j['writes'])
                if ov:
                    errs.append(f'{i["id"]} and {j["id"]} overlap in writes ({ov[0][0]} and {ov[0][1]}' + (f', {len(ov) - 1} more' if len(ov) > 1 else '') +
                                ') and can run at the same time: separate the files or make one need the other')
    return errs, warns


def c_check(D, a):
    errs, warns = plan_problems(D)
    g = depends(D)
    real = {i['id']: i for i in real_items(D)}
    best = {}

    def depth(n):
        if n not in best:
            best[n] = 0
            best[n] = 1 + max([depth(m) for m in g.get(n, ()) if m in real] or [0])
        return best[n]
    chain = []
    if not any('cycle' in e for e in errs):
        end = max(real, key=depth, default=None)
        while end:
            chain.append(end)
            nxt = [m for m in g.get(end, ()) if m in real]
            end = max(nxt, key=depth, default=None)
        chain.reverse()
    print(f'{len(real)} items, {len(D["decisions"])} decisions, {sum(len(i.get("needs") or []) for i in D["items"])} needs, '
          f'{sum(1 for i in real.values() if i.get("writes"))} items with writes.')
    if chain:
        print(f'Longest chain: {len(chain)} items: ' + ' -> '.join(chain))
    per = {}
    for i in real.values():
        sp = wave_span(i)
        if sp:
            per.setdefault(sp[0], []).append(i['id'])
    print('Items by first wave: ' + ', '.join(f'wave {w}: {len(v)}' for w, v in sorted(per.items())))
    for w in warns:
        print(f'  warning: {w}')
    for e in errs:
        print(f'  ERROR: {e}')
    print(f'{len(errs)} errors, {len(warns)} warnings')
    if errs:
        raise Refused('', 1)
    return False


def ready_items(D, wave=None):
    by = {i['id']: i for i in D['items']}
    ds = {d['id']: d for d in D['decisions']}
    busy = [i for i in real_items(D) if i['status'] in ('doing', 'proving') and i.get('writes')]
    out = []
    for i in real_items(D):
        if i['status'] != 'todo':
            continue
        sp = wave_span(i)
        if wave is not None and not (sp and sp[0] <= wave <= sp[1]):
            continue
        its, decs, ext, unk = split_needs(D, i)
        if unk or any(by[n]['status'] != 'done' for n in its) or ext:
            continue
        if any(ds[n]['state'] != 'decided' for n in decs):
            continue
        if any(i['id'] in (d.get('blocks') or []) and d['state'] != 'decided' for d in D['decisions']):
            continue
        clash = [(b['id'], w[0]) for b in busy if b['id'] != i['id'] for w in writes_overlap(i.get('writes') or [], b['writes'])[:1]]
        if clash:
            continue
        out.append(i)
    return out


def c_ready(D, a):
    rs = ready_items(D, a.wave)
    if not rs:
        print('nothing is ready' + (f' in wave {a.wave}' if a.wave else ''))
        return False
    for i in sorted(rs, key=lambda x: (wave_span(x) or (99, 99), x['id'])):
        sp = wave_span(i)
        print(f"{i['id']:<5} wave {sp[0] if sp else '-'}  {i.get('tier') or '-':<7} lane {i.get('lane') or '-'}  {i['title'][:70]}")
    print(f'{len(rs)} ready')
    return False


def c_writes(D, a):
    who = a.agent or 'lead'
    i = item(D, a.item)
    no_umbrella(i)
    w = i.setdefault('writes', [])
    adds = [glob_norm(x.strip()) if x.strip().endswith('/') else x.strip().replace('\\', '/') for x in a.add or [] if x.strip()]
    if not adds:
        print(json.dumps(w, indent=1))
        return False
    changed = False
    for g in adds:
        if a.remove and g in w:
            w.remove(g)
            changed = True
        elif not a.remove and g not in w:
            w.append(g)
            changed = True
    if changed:
        log(D, who, i['id'], 'plan', ('Writes removed: ' if a.remove else 'Writes added: ') + ', '.join(adds))
    print(f"{i['id']} writes: {', '.join(w) or 'none'}")
    return changed


def c_needs(D, a):
    who = a.agent or 'lead'
    i = item(D, a.item)
    no_umbrella(i)
    n = i.setdefault('needs', [])
    adds = [x.strip() if x.strip().startswith('ext:') else norm_item(x) for x in a.add or [] if x.strip()]
    changed = False
    for g in adds:
        if a.remove and g in n:
            n.remove(g)
            changed = True
        elif not a.remove and g not in n:
            n.append(g)
            changed = True
    if changed:
        log(D, who, i['id'], 'plan', ('Needs removed: ' if a.remove else 'Needs added: ') + ', '.join(adds))
    print(f"{i['id']} needs: {', '.join(n) or 'nothing'}")
    return changed


def git_files(sha):
    r = subprocess.run(['git', 'show', '--name-only', '--format=', sha], cwd=os.environ.get('TRACKER_GIT_DIR') or main_root(),
                       capture_output=True, text=True, timeout=30)
    return [x.strip() for x in r.stdout.splitlines() if x.strip()] if r.returncode == 0 else []


def c_check_writes(D, a):
    ids = []
    for x in (a.items or '').split(','):
        x = norm_item(x)
        if x:
            it = item(D, x)
            ids.extend(it.get('children') or [x])
    globs = [g for x in dict.fromkeys(ids) for g in (item(D, x).get('writes') or [])]
    if not globs:
        print('no writes declared for these items: nothing to compare')
        return False
    files = sorted({f for s in (a.commits or '').split(',') if s.strip() for f in git_files(s.strip())})
    pats = [glob_norm(g) for g in globs]
    bases = [glob_base(p).rsplit('/', 1)[0] for p in pats]
    out = []
    for f in files:
        if any(fnmatch.fnmatchcase(f, p) or globs_overlap(f, p) for p in pats):
            continue
        d = f.rsplit('/', 1)[0] if '/' in f else ''
        if f.rsplit('/', 1)[-1] == 'README.md' and any(b.startswith(d) or d.startswith(b) for b in bases if b or not d):
            continue  # the README of a folder the item works in
        out.append(f)
    for f in out:
        print(f'outside writes: {f}')
    if out:
        print(f"{len(out)} of {len(files)} files are outside the writes of {', '.join(dict.fromkeys(ids))} ({', '.join(globs)[:200]})")
        raise Refused('', 1)
    print(f'{len(files)} files, all inside the writes of {", ".join(dict.fromkeys(ids))}')
    return False


def c_status(D, a):
    items = [i for i in D['items'] if not i.get('children')]
    c = {k: sum(1 for i in items if i['status'] == k) for k in ST_NAME}
    m = D['meta']
    print(f"{m['title']}: {c['done']} of {len(items)} done, {c['proving']} proving, {c['doing']} in progress, {c['blocked']} blocked, {c['todo']} to do")
    print(f"Plan start (wave 1): {m['start_date'] or 'not set'}. Updated {m['updated']} by {m['updated_by']}. Agent runs {m['runs_used']} of {m['runs_planned']}.")
    for k in ('doing', 'proving', 'blocked'):
        for i in items:
            if i['status'] == k:
                extra = f" waits for {', '.join(i.get('waits') or i['needs'])}" if k == 'blocked' else (f" left: {i['left']}" if i.get('left') else '')
                print(f"  {ST_NAME[k]:<12} {i['id']:<4} {i['agent'] or '':<8} {i['title'][:60]}{extra}")
    op = [d['id'] for d in D['decisions'] if d['state'] in ('open', 'asked')]
    print(f"Decisions open: {', '.join(op) or 'none'}")
    for e in D['activity'][:5]:
        print(f"  {e['t'][:16]} {e['who']:<8} {e['item'] or '-':<4} {e['kind']:<8} {e['text'][:80]}")
    return False


def c_show(D, a):
    print(json.dumps(item(D, a.item), ensure_ascii=False, indent=1))
    return False


def c_check_agent(D, a):
    who = a.name
    ids = []
    for x in (a.items.split(',') if a.items else []):
        x = norm_item(x)
        if not x:
            continue
        it = next((i for i in D['items'] if i['id'] == x), None)
        if it is None:
            print(f'warn: unknown item {x} ignored')
            continue
        ids.extend(it.get('children') or [x])
    if not a.items:
        ids = [i['id'] for i in D['items'] if who in i['agents'] and not i.get('children')]
    since = parse_t(a.since) if a.since else None
    problems = []
    for iid in dict.fromkeys(ids):
        i = item(D, iid)
        mine = [e for e in D['activity'] if e['who'] == who and e['item'] == iid]
        st = since
        if st is None:
            starts = [parse_t(e['t']) for e in mine if e['kind'] == 'start']
            if not starts:
                problems.append(f'{iid}: no start recorded for {who}. Run: python tools/tracker.py start {iid} --agent {who}')
                continue
            st = max(starts)
        work = [e for e in mine if e['kind'] in KINDS_WORK and parse_t(e['t']) >= st]
        if not work:
            problems.append(f'{iid}: nothing recorded by {who} since its start. Run: python tools/tracker.py progress {iid} '
                            f'--agent {who} --note "what you did" --left "what is left" (or proof, commit, done, block)')
        if i['status'] in ('doing', 'proving'):
            ok = i.get('left') and i.get('left_by') == who and i.get('left_at') and parse_t(i['left_at']) >= st
            if not ok:
                problems.append(f"{iid} is still {ST_NAME[i['status']]}. Finish it with: python tools/tracker.py done {iid} --agent {who} "
                                f'(needs the proof and a commit), or say what is left: python tools/tracker.py progress {iid} '
                                f'--agent {who} --note "what you did" --left "what is left"')
    recorded = {c for i in D['items'] for c in i['commits']}
    for sha in [s.strip().lower() for s in (a.commits or '').split(',') if s.strip()]:
        if not any(sha.startswith(c) or c.startswith(sha) for c in recorded if len(c) >= 7):
            problems.append(f'commit {sha[:9]} is not recorded on any item. Run: python tools/tracker.py commit '
                            f'{ids[0] if ids else "ITEM"} {sha[:9]} --agent {who}')
    for p in problems:
        print(p)
    if problems:
        raise Refused('', 1)
    print(f'{who}: tracker complete for {", ".join(dict.fromkeys(ids)) or "no items"}')
    return False


def parser():
    P = argparse.ArgumentParser(prog='tracker.py', description='The one writer of the plan tracker.',
                                formatter_class=argparse.RawDescriptionHelpFormatter)
    S = P.add_subparsers(dest='cmd', required=True, metavar='COMMAND')

    def sub(name, fn, *args, **kw):
        p = S.add_parser(name, help=kw.pop('help', None))
        p.add_argument('--agent', help='your agent name (from the brief)')
        p.set_defaults(fn=fn)
        for a in args:
            p.add_argument(a)
        return p

    p = sub('start', c_start, 'item', help='an agent starts work on an item')
    p.add_argument('--note'); p.add_argument('--at', help=argparse.SUPPRESS); p.add_argument('--agent-id', help=argparse.SUPPRESS)
    p.add_argument('--auto', action='store_true', help=argparse.SUPPRESS)
    p = sub('progress', c_progress, 'item', help='what was done, what is left')
    p.add_argument('--note', required=True); p.add_argument('--left')
    p = sub('proof', c_proof, 'item', help='the check that fails before and passes after')
    p.add_argument('--before', required=True, choices=['fail', 'pass', 'none'])
    p.add_argument('--after', required=True, choices=['fail', 'pass', 'pending'])
    p.add_argument('--test', required=True); p.add_argument('--reason'); p.add_argument('--note')
    p = sub('commit', c_commit, 'item', 'sha', help='record a commit'); p.add_argument('--note')
    p = sub('done', c_done, 'item', help='mark done (proof and a commit needed)')
    p.add_argument('--note'); p.add_argument('--no-commit', metavar='REASON')
    p = sub('block', c_block, 'item', help='blocked, waits for something')
    p.add_argument('--waits', required=True); p.add_argument('--note', required=True)
    p = sub('unblock', c_unblock, 'item', help='no longer blocked'); p.add_argument('--note')
    p = sub('note', c_note, 'item', help='a note on an item, or - for a general note'); p.add_argument('--note', required=True)
    p = sub('decision', c_decision, 'id', help='an owner decision')
    p.add_argument('--state', choices=['open', 'asked', 'decided']); p.add_argument('--answer')
    p.add_argument('--by', help='who decided: owner for the owner\'s decisions'); p.add_argument('--authority')
    p.add_argument('--default'); p.add_argument('--blocked'); p.add_argument('--before-wave', type=int)
    p = sub('rule', c_rule, 'id', help='a proposed rule')
    p.add_argument('--state', required=True, choices=['adopted', 'later', 'rejected', 'open']); p.add_argument('--note')
    p = sub('release', c_release, 'item', 'release', help='which release an item goes in')
    p.set_defaults(_rel=True)
    p = sub('lead', c_lead, 'id', help='state of a private lead (one line, no details)')
    p.add_argument('--state', required=True, choices=list(ST_NAME))
    sub('plan-start', c_plan_start, 'date', help='set the date of wave 1')
    p = sub('wave', c_wave, 'what', help='open or close a wave')
    p.add_argument('n', type=int); p.add_argument('--note')
    p.set_defaults(_wave=True)
    p = sub('tier', c_tier, 'item', 'tier', help='model tier of an item (haiku, sonnet, opus)'); p.add_argument('--note')
    sub('check', c_check, help='validate the plan data')
    p = sub('ready', c_ready, help='items that can start now'); p.add_argument('--wave', type=int)
    p = sub('writes', c_writes, 'item', help='files an item may change'); p.add_argument('--add', action='append'); p.add_argument('--remove', action='store_true')
    p = sub('needs', c_needs, 'item', help='plan dependencies of an item'); p.add_argument('--add', action='append'); p.add_argument('--remove', action='store_true')
    p = sub('check-writes', c_check_writes, help='files of commits outside the items\' writes')
    p.add_argument('--items', required=True); p.add_argument('--commits', default='')
    sub('status', c_status, help='a short summary')
    sub('show', c_show, 'item', help='one item as JSON')
    p = sub('check-agent', c_check_agent, 'name', help='did this agent record its work (for the stop hook)')
    p.add_argument('--items'); p.add_argument('--since'); p.add_argument('--commits'); p.add_argument('--agent-id')
    return P


def main(argv=None):
    a = parser().parse_args(argv)
    if a.cmd == 'wave' and a.what not in ('open', 'close'):
        print('tracker.py: wave takes open or close, then the wave number', file=sys.stderr)
        return 2
    if a.cmd == 'tier' and a.tier not in ('haiku', 'sonnet', 'opus'):
        print('tracker.py: tier must be haiku, sonnet or opus', file=sys.stderr)
        return 2
    if getattr(a, '_rel', False) and a.release not in ('1.1.0', '1.2.0', 'later', 'none'):
        print('tracker.py: release must be 1.1.0, 1.2.0, later or none (no 1.0.x patch releases unless the owner calls a big bug)', file=sys.stderr)
        return 2
    path = data_file()
    try:
        if a.cmd in ('status', 'show', 'check-agent', 'check', 'ready', 'check-writes'):
            a.fn(read(path), a)
            return 0
        with Locked(path):
            D = read(path)
            if a.fn(D, a):
                write(path, D)
        return 0
    except Refused as e:
        if str(e):
            print(f'tracker.py: {e}', file=sys.stderr)
        return e.code


if __name__ == '__main__':
    sys.exit(main())
