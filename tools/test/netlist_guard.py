#!/usr/bin/env python3
"""Netlist-diff guard (audit item 2.3).

Exports the ngspice netlist of every circuit in examples/ with `bspice export-spice` and compares it with the
golden copy in tools/netlist-golden/ (one file per examples/ folder, one section per circuit). A netlist that
changed without its golden section changing in the same commit fails, and the unified diff names the circuit.

    python tools/test/netlist_guard.py --bspice target/quick/bspice.exe            # check, exit 1 on any change
    python tools/test/netlist_guard.py --bspice ... --update                       # rewrite the golden files
    python tools/test/netlist_guard.py --bspice ... --examples DIR --golden DIR    # scratch copies (the proof)

The heavy part is the bspice exe; this script only starts it (4 workers at most) and compares text.
"""
import argparse, difflib, os, subprocess, sys
from concurrent.futures import ThreadPoolExecutor

REPO = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
MARK = '*#### '  # section header; the circuit path follows


def circuits(root):
    out = []
    for d, _, fs in os.walk(root):
        for f in fs:
            if f.endswith('.bsc'):
                out.append(os.path.relpath(os.path.join(d, f), root).replace(os.sep, '/'))
    return sorted(out)


def models_dir():
    """BSPICE_MODELS, else the bspice_models line of local-tests.txt (as run_tier.py does), else ''."""
    m = os.environ.get('BSPICE_MODELS', '')
    if not m:
        try:
            for line in open(os.path.join(REPO, 'local-tests.txt'), encoding='utf-8'):
                if line.strip().startswith('bspice_models'):
                    m = line.split('=', 1)[1].strip()
        except OSError:
            pass
    return m if m and os.path.isdir(m) else ''


def export(bspice, root, rel, env, models=''):
    try:
        p = subprocess.run([bspice, 'export-spice', os.path.join(root, rel)], stdin=subprocess.DEVNULL,
                           capture_output=True, timeout=120, env=env)
    except subprocess.TimeoutExpired:
        return rel, 'EXPORT TIMEOUT\n'
    text = p.stdout.decode('utf-8', 'replace').replace('\r\n', '\n')
    if models:  # the model folder is machine-specific: the golden file says <models>
        for m in {models, models.replace('/', '\\'), models.replace('\\', '/')}:
            text = text.replace(m, '<models>')
        text = ''.join(l.replace('\\', '/') if '<models>' in l else l for l in text.splitlines(keepends=True))
    if p.returncode != 0 and 'E_MODEL' in (p.stdout + p.stderr).decode('utf-8', 'replace'):
        return rel, 'NEEDS MODELS\n'
    if p.returncode != 0:
        text = 'EXPORT FAILED (exit %d)\n%s' % (p.returncode, p.stderr.decode('utf-8', 'replace').replace('\r\n', '\n')[:2000])
    return rel, text if text.endswith('\n') else text + '\n'


def folder_files(texts):
    """{golden file name: text} grouped by the first folder of the circuit path."""
    g = {}
    for rel in sorted(texts):
        top = rel.split('/')[0] if '/' in rel else '_root'
        g.setdefault(top + '.cir', []).append(MARK + rel + '\n' + texts[rel])
    return {k: ''.join(v) for k, v in g.items()}


def sections(text):
    out, cur = {}, None
    for line in text.splitlines(keepends=True):
        if line.startswith(MARK):
            cur = line[len(MARK):].strip()
            out[cur] = []
        elif cur is not None:
            out[cur].append(line)
    return {k: ''.join(v) for k, v in out.items()}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--bspice', required=True)
    ap.add_argument('--examples', default=os.path.join(REPO, 'examples'))
    ap.add_argument('--golden', default=os.path.join(REPO, 'tools', 'netlist-golden'))
    ap.add_argument('--update', action='store_true')
    ap.add_argument('--workers', type=int, default=4)
    ap.add_argument('--max-diff-lines', type=int, default=60, help='diff lines printed per changed circuit')
    a = ap.parse_args()
    models = models_dir()
    env = {k: v for k, v in os.environ.items() if k != 'BSPICE_MODELS'}
    env.update(BSPICE_PORT='1', BSPICE_PSPICE='off')
    if models:
        env['BSPICE_MODELS'] = models
    rels = circuits(a.examples)
    if not rels:
        print('netlist guard: no circuits under %s' % a.examples)
        return 1
    with ThreadPoolExecutor(max(1, min(a.workers, 4))) as ex:
        texts = dict(ex.map(lambda r: export(a.bspice, a.examples, r, env, models), rels))
    need = [r for r in rels if texts[r] == 'NEEDS MODELS\n']
    if a.update and need:
        print('netlist guard: %d circuits need the model library (set BSPICE_MODELS or bspice_models in local-tests.txt): not updated' % len(need))
        return 2
    for r in need:  # without the model library these cannot be compared: said loudly, never a pass
        texts[r] = None
    files = folder_files(texts) if not need else None
    if a.update:
        os.makedirs(a.golden, exist_ok=True)
        for old in os.listdir(a.golden):
            if old.endswith('.cir') and old not in files:
                os.remove(os.path.join(a.golden, old))
        for name, t in files.items():
            with open(os.path.join(a.golden, name), 'w', encoding='utf-8', newline='\n') as f:
                f.write(t)
        print('netlist guard: wrote %d golden files, %d circuits' % (len(files), len(rels)))
        return 0
    gold = {}
    if os.path.isdir(a.golden):
        for name in os.listdir(a.golden):
            if name.endswith('.cir'):
                with open(os.path.join(a.golden, name), encoding='utf-8', newline='') as f:
                    gold.update(sections(f.read().replace('\r\n', '\n')))
    changed, added, removed = [], [], []
    skipped = need
    rels = [r for r in rels if r not in need]
    for rel in rels:
        if rel not in gold:
            added.append(rel)
        elif gold[rel] != texts[rel]:
            changed.append(rel)
    removed = sorted(set(gold) - set(rels) - set(skipped))
    failed = [r for r in rels if texts[r].startswith(('EXPORT FAILED', 'EXPORT TIMEOUT'))]
    for rel in changed:
        print('CHANGED %s' % rel)
        d = list(difflib.unified_diff(gold[rel].splitlines(), texts[rel].splitlines(), 'golden/' + rel, 'now/' + rel, lineterm='', n=1))
        for line in d[:a.max_diff_lines]:
            print('  ' + line)
        if len(d) > a.max_diff_lines:
            print('  ... %d more diff lines' % (len(d) - a.max_diff_lines))
    for rel in added:
        print('NEW (no golden copy) %s' % rel)
    for rel in removed:
        print('GONE (golden copy of a deleted circuit) %s' % rel)
    for rel in failed:
        print('EXPORT FAILED %s: %s' % (rel, texts[rel].splitlines()[1:2]))
    bad = len(changed) + len(added) + len(removed) + len(failed)
    if skipped:
        print('SKIPPED %d circuits (no model library): %s' % (len(skipped), ', '.join(skipped)))
    print('netlist guard: %d circuits compared, %d changed, %d new, %d gone, %d export errors, %d skipped' % (len(rels), len(changed), len(added), len(removed), len(failed), len(skipped)))
    if not rels:
        print('BS-SKIP: nothing compared')
    if bad:
        print('Update with: python tools/test/netlist_guard.py --bspice <bspice> --update   (commit the golden files with the change)')
    return 1 if bad else 0


if __name__ == '__main__':
    sys.exit(main())
