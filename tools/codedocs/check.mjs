// The code-folder README check: every folder of the repository that holds source code has a README.md, and that README
// names every file and every subfolder in it, so a reader who opens the folder on GitHub finds each file described.
// Data folders (example circuits, the catalog, fonts, test fixtures) need one README.md at their top and no file list.
//
//   node tools/codedocs/check.mjs            prints what is missing, exit code 1 when anything is
//   node tools/codedocs/check.mjs --list     prints each source folder and the names its README has to carry
//   import { checkReadmes } from './check.mjs'   ->  { folders, problems: ['ui/src/x: no README.md', ...] }
//
// A file counts as named when its name appears in the README in backticks (`name.rs`), a subfolder as `name/`.
// Only files git tracks have to be named (a README.md counts once it is on disk, so a new one can be checked before its commit). Paths the public mirror drops (public-exclude.txt in the folder that
// BS_MIRROR_RULES or `git config bspice.mirrorRules` names, see docs/RELEASING.md) are neither required nor checked.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/** A folder with one of these files (or a Cargo.toml or package.json) is a source folder. */
export const SOURCE = /\.(rs|ts|tsx|js|mjs|cjs|py|sh|ps1|bat|css|html|nix)$/;

/** Data folders: one README.md at the top describes the whole tree. A `_src` folder inside one is source again. */
export const DATA = [
  'examples', 'library', 'parts', 'ui/public', 'verification/circuits', 'verification/params', 'tests/fixtures',
  'crates/bs-engine/tests/circuits', 'crates/bs-import/tests/fixtures', 'docs',
];

/** Paths the public mirror drops, as public-exclude.txt lists them (files, folders ending in /, glob: lines). */
export function mirrorExcludes() {
  let dir = process.env.BS_MIRROR_RULES;
  if (!dir) { try { dir = execFileSync('git', ['config', '--get', 'bspice.mirrorRules'], { cwd: root, encoding: 'utf8' }).trim(); } catch { dir = ''; } }
  const f = dir && path.join(dir, 'public-exclude.txt');
  if (!f || !fs.existsSync(f)) return { known: false, test: () => false };
  const pats = fs.readFileSync(f, 'utf8').split(/\r?\n/).map(s => s.trim()).filter(s => s && !s.startsWith('#'));
  const res = pats.map(p => {
    if (p.startsWith('regex:')) return new RegExp(p.slice(6));
    if (p.startsWith('glob:')) return new RegExp('^' + p.slice(5).replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*/g, '\u0000').replace(/\*/g, '[^/]*').replace(/\u0000/g, '.*') + '$');
    const e = p.replace(/[.+^${}()|[\]\\*?]/g, '\\$&');
    return p.endsWith('/') ? new RegExp('^' + e) : new RegExp('^' + e + '$');
  });
  return { known: true, test: p => res.some(r => r.test(p)) };
}

const inData = d => DATA.some(r => d === r || d.startsWith(r + '/'));
const dataRoot = d => DATA.find(r => d === r || d.startsWith(r + '/'));

/** The files git tracks. A copy without .git (the WSL test copy) reads the list tools/test/wsl.py writes beside it
 *  (.bs-git-files, one path per line), or else walks the folder, skipping what git ignores in this repository. */
function trackedFiles() {
  if (fs.existsSync(path.join(root, '.git'))) {
    return execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8', maxBuffer: 1 << 28 }).split('\0');
  }
  const list = path.join(root, '.bs-git-files');
  if (fs.existsSync(list)) return fs.readFileSync(list, 'utf8').split(/\r?\n/);
  const skip = new Set(['.git', 'node_modules', 'target', 'dist', '.wrangler', '__pycache__']);
  const out = [];
  const walk = rel => {
    for (const e of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
      if (skip.has(e.name)) continue;
      const r = rel ? rel + '/' + e.name : e.name;
      if (e.isDirectory()) walk(r); else out.push(r);
    }
  };
  walk('');
  return out;
}

export function checkReadmes() {
  const ex = mirrorExcludes();
  const files = trackedFiles()
    .filter(Boolean).filter(f => !ex.test(f) && fs.existsSync(path.join(root, f)));
  const byDir = new Map();
  for (const f of files) {
    const d = path.posix.dirname(f);
    if (!byDir.has(d)) byDir.set(d, []);
    byDir.get(d).push(path.posix.basename(f));
  }
  const problems = [], folders = [], required = new Map();
  // the source folders: any folder with a source file, outside the data trees (or a _src folder inside one), not the root
  for (const [d, names] of [...byDir].sort()) {
    if (d === '.') continue;
    if (!names.some(n => SOURCE.test(n) || n === 'Cargo.toml' || n === 'package.json')) continue;
    if (inData(d) && !d.split('/').includes('_src')) continue;
    folders.push(d);
    const subs = new Set();
    for (const k of byDir.keys()) if (k.startsWith(d + '/')) subs.add(k.slice(d.length + 1).split('/')[0]);
    required.set(d, [...names.filter(n => n !== 'README.md').sort(), ...[...subs].sort().map(s => s + '/')]);
    if (!fs.existsSync(path.join(root, d, 'README.md'))) { problems.push(`${d}: no README.md`); continue; }
    const text = fs.readFileSync(path.join(root, d, 'README.md'), 'utf8');
    for (const n of required.get(d)) if (!text.includes('`' + n + '`')) problems.push(`${d}/${n}: not named in ${d}/README.md`);
  }
  // the data trees: a README.md at the top of each one git tracks
  for (const r of DATA) {
    if (![...byDir.keys()].some(k => k === r || k.startsWith(r + '/'))) continue;
    folders.push(r + ' (data)');
    if (!fs.existsSync(path.join(root, r, 'README.md'))) problems.push(`${r}: no README.md (data folder)`);
  }
  return { folders, problems, required, excludesKnown: ex.known, dataRoot };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const { folders, problems, required, excludesKnown } = checkReadmes();
  if (process.argv.includes('--list')) { for (const [d, names] of required) console.log(`${d}	${names.join(' ')}`); process.exit(0); }
  for (const p of problems) console.log(p);
  if (!excludesKnown) console.log('note: no public-exclude.txt found (BS_MIRROR_RULES or git config bspice.mirrorRules), so every tracked file is checked');
  console.log(`${problems.length} problem(s), ${folders.length} folder(s)`);
  process.exit(problems.length ? 1 : 0);
}
