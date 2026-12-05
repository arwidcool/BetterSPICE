// Where the user-facing text of BetterSPICE is, for the voice checks (ui/tests/voice-lint.test.mjs, tools/manual/build.mjs):
//   uiTexts()     every string, template and JSX text of ui/src (as ui/tests/ui-text-rules.test.mjs reads them)
//   pageTexts()   the HTML pages the build and the web worker generate (ui/vite*.ts, web/*.js): their template text
//   rustTexts()   the string literals of the Rust sources outside tests (errors, diagnostics, CLI output, dialogs)
//   docFiles()    README.md, docs/USER_GUIDE.md, the manual's content files and the built in-app guide
//   agentTexts() / agentDocFiles()   the MCP tool list (web/mcp-tools.json) and the skill the app ships to agents
//   installerTexts() / installerDocFiles()   the setup texts of every platform (NSIS, Linux package, desktop entry, Tauri bundle) and the installer READMEs
//   userDocFiles() / refDocFiles()   the other user documents of docs/ (all rules) and the reference documents of docs/ (vague tails only)
// Each piece: { at: 'file:line', kind, s, line } (line = the source line, for the code-line filters and the allow marker).
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const require = createRequire(path.join(root, 'ui', 'package.json'));
const { parse } = require('@babel/parser');

function walkFiles(dir, test, skipDir = /^(node_modules|wasm|target|\.git)$/) {
  const out = [];
  (function walk(d) {
    if (!fs.existsSync(d)) return;
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) { if (!skipDir.test(e.name)) walk(p); } else if (test(p)) out.push(p);
    }
  })(dir);
  return out;
}

const rel = f => path.relative(root, f).replace(/\\/g, '/');

/** Strings, template text and JSX text of one JS / TS file. */
export function jsTexts(file) {
  const code = fs.readFileSync(file, 'utf8'), lines = code.split('\n'), out = [], r = rel(file);
  if (file.endsWith('.json')) {
    let data; try { data = JSON.parse(code); } catch { return out; }
    (function walk(v) { if (typeof v === 'string') out.push({ at: r, kind: 'json', s: v, line: '' }); else if (Array.isArray(v)) v.forEach(walk); else if (v && typeof v === 'object') Object.values(v).forEach(walk); })(data);
    return out;
  }
  const ast = parse(code, { sourceType: 'module', plugins: ['typescript', 'jsx'], errorRecovery: true });
  const at = n => `${r}:${n.loc.start.line}`;
  const src = n => lines[n.loc.start.line - 1] ?? '';
  (function walk(n, parent) {
    if (!n || typeof n.type !== 'string') return;
    switch (n.type) {
      case 'ImportDeclaration': case 'ExportAllDeclaration': return;
      case 'StringLiteral':
        if (!(parent?.type === 'ImportDeclaration' || parent?.type === 'ExportNamedDeclaration' || parent?.type === 'TSLiteralType' || parent?.type === 'ObjectProperty' && parent.key === n && !parent.computed))
          out.push({ at: at(n), kind: parent?.type === 'JSXAttribute' ? 'attr' : 'string', s: n.value, line: src(n), attr: parent?.type === 'JSXAttribute' ? parent.name?.name : undefined });
        break;
      case 'TemplateElement': out.push({ at: at(n), kind: 'template', s: n.value.cooked ?? n.value.raw, line: src(n) }); break;
      case 'JSXText': if (n.value.trim()) out.push({ at: at(n), kind: 'jsx', s: n.value.replace(/\s+/g, ' ').trim(), line: src(n) }); break;
      default:
    }
    for (const k of Object.keys(n)) {
      if (k === 'loc' || k === 'leadingComments' || k === 'trailingComments' || k === 'innerComments') continue;
      const v = n[k];
      if (Array.isArray(v)) v.forEach(c => c && typeof c.type === 'string' && walk(c, n)); else if (v && typeof v.type === 'string') walk(v, n);
    }
  })(ast.program, null);
  return out;
}

export function uiFiles() {
  return walkFiles(path.join(root, 'ui', 'src'), p => /\.(tsx?|json)$/.test(p) && !/\.d\.ts$/.test(p));
}
export const uiTexts = () => uiFiles().flatMap(jsTexts);

/** The page generators: their template text, with the HTML tags taken out. */
export function pageFiles() {
  return [
    ...walkFiles(path.join(root, 'ui'), p => /[\\/]ui[\\/]vite[^\\/]*\.ts$/.test(p), /.*/),
    ...walkFiles(path.join(root, 'web'), p => /\.js$/.test(p), /^(node_modules|\.wrangler)$/),
  ];
}
export const pageTexts = () => pageFiles().flatMap(jsTexts).filter(t => t.kind === 'template' || t.kind === 'string');

/* ---------------------------------------------------------------- Rust */

/** String literals of one Rust file, outside `#[cfg(test)]` items: { at, s, line }. */
export function rustLiterals(file) {
  const code = fs.readFileSync(file, 'utf8'), lines = code.split('\n'), out = [], r = rel(file);
  // the spans of #[cfg(test)] items (a module or a function): from the attribute to the matching close brace
  const skip = [];
  for (const m of code.matchAll(/#\[cfg\(test\)\]/g)) {
    const open = code.indexOf('{', m.index);
    const semi = code.indexOf(';', m.index);
    if (open < 0 || (semi >= 0 && semi < open)) continue;
    let depth = 0, i = open;
    for (; i < code.length; i++) {
      const c = code[i];
      if (c === '"' ) { i++; while (i < code.length && code[i] !== '"') { if (code[i] === '\\') i++; i++; } continue; }
      if (c === '/' && code[i + 1] === '/') { while (i < code.length && code[i] !== '\n') i++; continue; }
      if (c === '{') depth++;
      else if (c === '}') { depth--; if (depth === 0) break; }
    }
    skip.push([m.index, i]);
  }
  const lineAt = (() => { const starts = [0]; for (let i = 0; i < code.length; i++) if (code[i] === '\n') starts.push(i + 1); return idx => { let lo = 0, hi = starts.length - 1; while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (starts[mid] <= idx) lo = mid; else hi = mid - 1; } return lo + 1; }; })();
  let i = 0;
  while (i < code.length) {
    const c = code[i];
    if (c === '/' && code[i + 1] === '/') { while (i < code.length && code[i] !== '\n') i++; continue; }
    if (c === '/' && code[i + 1] === '*') { const e = code.indexOf('*/', i + 2); i = e < 0 ? code.length : e + 2; continue; }
    // char literals ('"', '\'', 'a') and lifetimes ('a, 'static)
    if (c === "'") {
      const m = /^'(\\.|\\u\{[0-9a-fA-F]+\}|\\x[0-9a-fA-F]{2}|[^\\'])'/.exec(code.slice(i, i + 12));
      i += m ? m[0].length : 1; continue;
    }
    // raw strings r"..." r#"..."# (also br)
    const raw = /^b?r(#*)"/.exec(code.slice(i, i + 12));
    if (raw && !/[A-Za-z0-9_]/.test(code[i - 1] ?? '')) {
      const end = '"' + raw[1];
      const s0 = i + raw[0].length, e = code.indexOf(end, s0);
      const s = code.slice(s0, e < 0 ? code.length : e);
      if (!skip.some(([a, b]) => i >= a && i <= b)) out.push({ at: `${r}:${lineAt(i)}`, s, line: lines[lineAt(i) - 1] ?? '' });
      i = (e < 0 ? code.length : e + end.length); continue;
    }
    if (c === '"') {
      let j = i + 1, s = '';
      while (j < code.length && code[j] !== '"') {
        if (code[j] === '\\') {
          const n = code[j + 1];
          if (n === '\n' || n === '\r') { j += 2; while (/\s/.test(code[j] ?? '')) j++; continue; } // line continuation
          s += n === 'n' ? '\n' : n === 't' ? '\t' : n === 'u' ? (() => { const m = /^u\{([0-9a-fA-F]+)\}/.exec(code.slice(j + 1, j + 12)); if (m) { j += m[0].length - 1; return String.fromCodePoint(parseInt(m[1], 16)); } return 'u'; })() : n;
          j += 2; continue;
        }
        s += code[j++];
      }
      if (!skip.some(([a, b]) => i >= a && i <= b)) out.push({ at: `${r}:${lineAt(i)}`, s, line: lines[lineAt(i) - 1] ?? '' });
      i = j + 1; continue;
    }
    i++;
  }
  return out;
}

export function rustFiles() {
  const dirs = [path.join(root, 'src-tauri', 'src'), ...fs.readdirSync(path.join(root, 'crates')).map(c => path.join(root, 'crates', c, 'src'))];
  return dirs.flatMap(d => walkFiles(d, p => p.endsWith('.rs') && !/[\\/]tests?\.rs$|[\\/]tests[\\/]/.test(p)));
}
export const rustTexts = () => rustFiles().flatMap(rustLiterals);

/* ---------------------------------------------------------------- documents */

export function docFiles() {
  return [
    path.join(root, 'README.md'),
    path.join(root, 'docs', 'USER_GUIDE.md'),
    ...walkFiles(path.join(root, 'tools', 'manual', 'content'), p => p.endsWith('.mjs')),
  ].filter(f => fs.existsSync(f));
}

/* ---------------------------------------------------------------- examples, website, What's new (V6) */

// The text of an example a user reads: the Examples browser shows name and description (index.json carries the same two
// strings, checked equal by tools/validate-examples), the canvas shows the notes (graphics text) and the sheet names, and
// a vendor part's live-view stand-in reads out equiv.how. Not linted: part ids, net labels, probe labels (signal names
// that scopes, verify sidecars and tests refer to), MCU code, and parts[].p.value (schematic value labels in the compact
// form of a drawn schematic: 100k, 10µH, 2×22µF X5R).
const EXAMPLE_TEXT = /^\.(name|description|graphics\[\]\.text|sheets\[\]\.(name|doc\.name|doc\.description|doc\.graphics\[\]\.text)|parts\[\]\.p\.equiv\.how)$/;
export function exampleFiles() {
  return walkFiles(path.join(root, 'examples'), p => p.endsWith('.bsc'), /^(_\w+|node_modules)$/).sort();
}
/** Every user-visible text field of the example circuits: { at: 'examples/<dir>/<slug>.bsc .graphics[2].text', kind: 'example', s }. */
export function exampleTexts() {
  const out = [];
  for (const f of exampleFiles()) {
    const r = rel(f);
    (function walk(v, p) {
      if (typeof v === 'string') { if (EXAMPLE_TEXT.test(p.replace(/\[\d+\]/g, '[]'))) out.push({ at: `${r} ${p}`, kind: 'example', s: v, line: '' }); }
      else if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${p}[${i}]`));
      else if (v && typeof v === 'object') for (const k of Object.keys(v)) walk(v[k], `${p}.${k}`);
    })(JSON.parse(fs.readFileSync(f, 'utf8')), '');
  }
  return out;
}

/** The website's source pages (the design mockup, not in git: the list is empty in a checkout without it). The online
 *  manual under manual/ is generated from tools/manual/content (linted as `manual`) and left out. */
export function websiteFiles() {
  // BS_SITE_SRC: a staging copy of the site (deploy.sh SRC=...), so the deploy gate checks what it publishes
  const site = process.env.BS_SITE_SRC ? path.resolve(process.env.BS_SITE_SRC) : path.join(root, 'ui-mockups', 'website-v4');
  if (!fs.existsSync(site)) return [];
  const top = fs.readdirSync(site).filter(f => f.endsWith('.html')).map(f => path.join(site, f));
  const calc = walkFiles(path.join(site, 'calculators'), p => p.endsWith('.html'));
  // llms.txt and robots.txt: read by AI crawlers and search engines, so held to the same rules
  return [...top, ...calc, path.join(site, 'calc', 'index.html'), path.join(site, 'view', 'index.html'), path.join(site, 'llms.txt'), path.join(site, 'robots.txt')].filter(f => fs.existsSync(f));
}

/** The What's new entries (ui/src/shell/whatsnew.ts), title and text, as the dialog shows them. */
export function whatsNewTexts() {
  const f = path.join(root, 'ui', 'src', 'shell', 'whatsnew.ts');
  const out = [];
  const ast = parse(fs.readFileSync(f, 'utf8'), { sourceType: 'module', plugins: ['typescript'] });
  (function walk(n) {
    if (!n || typeof n.type !== 'string') return;
    if (n.type === 'ObjectExpression') {
      const prop = k => n.properties.find(p => p.key?.name === k && p.value?.type === 'StringLiteral');
      const t = prop('title'), x = prop('text');
      if (t && x) for (const p of [t, x]) out.push({ at: `${rel(f)}:${p.loc.start.line}`, kind: 'whatsnew', s: p.value.value, line: '' });
    }
    for (const k of Object.keys(n)) { if (k === 'loc') continue; const v = n[k]; if (Array.isArray(v)) v.forEach(walk); else if (v && typeof v.type === 'string') walk(v); }
  })(ast.program);
  return out;
}

/** Text that reads as a sentence or a phrase a person reads (not an identifier, a CSS value, a path or a format). */
export function looksProse(s) {
  const raw = String(s);
  if (/[a-z-]+\s*:[^;{}]*;\s*[a-z-]+\s*:/.test(raw) || /\{\s*[a-z-]+\s*:[^}]*\}/.test(raw) || /\bcalc\(/.test(raw)) return false; // CSS
  if (/(^|\s|<\w+\s)[a-zA-Z-]+="[^"]*"?/.test(raw) && !/[A-Za-z]{3,} [a-z]{2,} [a-z]{2,}[^"<>]*$/.test(raw.replace(/<[^>]*>?/g, ''))) return false; // markup
  const t = raw.replace(/\$\{[^}]*\}|\{[^}]*\}/g, 'x').trim();
  if (!/[A-Za-z]{3,}[^A-Za-z]+[A-Za-z]{2,}/.test(t)) return false;           // at least two words
  if (/^[\w.-]+(\/[\w.-]+)+$/.test(t)) return false;                         // a path
  if (/^[\w-]+:\s*[^ ]+;?$/.test(t) || /[a-z-]+\s*:[^;]*;\s*[a-z-]+\s*:/.test(t)) return false; // CSS
  if (/^(https?:|data:|#[0-9a-f]{3,8}$)/i.test(t)) return false;
  if (/^[.#]?[a-z][\w-]*([ >.#:[\]=~+*"'-]+[a-z][\w-]*)*$/.test(t) && !/[A-Z]/.test(t) && !/\b(the|a|an|is|to|of|and|or|in|on|no|not)\b/.test(t)) return false; // class lists, selectors
  return true;
}

/* ---------------------------------------------------------------- agent texts, installers, shipped pages (W4E) */

const readTracked = rels => rels.map(r => path.join(root, r)).filter(f => fs.existsSync(f));

/** What an AI agent reads: the MCP tool list (web/mcp-tools.json: names, descriptions, argument notes) as pieces, and the skill
 *  the app ships to agents (crates/bs-cli/skills/betterspice, SKILL.md and its references) as Markdown files. */
export function agentTexts() { return readTracked(['web/mcp-tools.json']).flatMap(jsTexts); }
export function agentDocFiles() {
  return walkFiles(path.join(root, 'crates', 'bs-cli', 'skills'), p => p.endsWith('.md'));
}

/** Quoted strings of a script or an installer source, one piece each: NSIS (installer-hooks.nsh, model-library.nsi) and shell
 *  scripts (the install and uninstall steps of the Linux package, the model library installer). Comment lines are left out. */
function quotedTexts(file) {
  const lines = fs.readFileSync(file, 'utf8').split('\n'), out = [], r = rel(file);
  const nsis = /\.ns[ih]$/.test(file);
  lines.forEach((line, i) => {
    const t = line.trim();
    if (!t || t.startsWith(';') || t.startsWith('#')) return;
    for (const m of line.matchAll(/"([^"\n]*)"|'([^'\n]*)'/g)) {
      let s = m[1] ?? m[2];
      if (nsis) s = s.replace(/\$\\[rnt]/g, ' ');
      else if (/^\s*(echo|printf|read|log|say|warn|die|fail)\b/.test(t) === false) continue; // a shell script: only what it prints
      out.push({ at: `${r}:${i + 1}`, kind: 'string', s: s.replace(/\s+/g, ' ').trim(), line });
    }
  });
  return out;
}
/** The setup texts every platform shows: the Windows NSIS setup and its hooks, the Model library setup, the Linux package scripts,
 *  the desktop entry and the package description, and the Tauri bundle settings (names, descriptions, installer texts). */
export function installerTexts() {
  const out = [];
  for (const f of readTracked(['src-tauri/installer/installer-hooks.nsh', 'scripts/installer/model-library.nsi',
    'scripts/installer/install-model-library.sh', 'scripts/installer/run-betterspice-nixos.sh',
    'src-tauri/installer/linux/postinst.sh', 'src-tauri/installer/linux/postrm.sh'])) out.push(...quotedTexts(f));
  for (const f of readTracked(['src-tauri/installer/linux/betterspice.desktop'])) {
    fs.readFileSync(f, 'utf8').split('\n').forEach((line, i) => { const m = /^(Name|GenericName|Comment|Keywords)(\[[^\]]+\])?=(.+)$/.exec(line); if (m) out.push({ at: `${rel(f)}:${i + 1}`, kind: 'string', s: m[3], line }); });
  }
  for (const f of readTracked(['src-tauri/installer/linux/betterspice-mime.xml'])) {
    fs.readFileSync(f, 'utf8').split('\n').forEach((line, i) => { const m = /<comment[^>]*>([^<]+)<\/comment>/.exec(line); if (m) out.push({ at: `${rel(f)}:${i + 1}`, kind: 'string', s: m[1], line }); });
  }
  for (const f of readTracked(['scripts/installer/arch/PKGBUILD'])) {
    fs.readFileSync(f, 'utf8').split('\n').forEach((line, i) => { const m = /^pkgdesc=["'](.+)["']\s*$/.exec(line); if (m) out.push({ at: `${rel(f)}:${i + 1}`, kind: 'string', s: m[1], line }); });
  }
  for (const f of readTracked(fs.readdirSync(path.join(root, 'src-tauri')).filter(n => /^tauri.*\.json$/.test(n)).map(n => `src-tauri/${n}`))) out.push(...jsTexts(f));
  return out;
}
/** The installer folders' Markdown that people read: the installer guide shown in the setup, the Arch and Linux package notes. */
export function installerDocFiles() {
  return readTracked(['scripts/installer/README.md', 'scripts/installer/guide/README.md', 'scripts/installer/arch/README.md', 'src-tauri/installer/linux/README.md']);
}

// Not read, on purpose: ui/public/catalog (vendor data, catalog-generated), ui/public/guide (built from the manual's sources, which the
// `manual` area reads), ui/public/examples (copies of examples/, read as `examples`), fonts and the brand banner (no prose).

/** The user documents of docs/ besides the user guide: installation, getting started, hotkeys, privacy, importing and the agent API. All rules apply. */
export const USER_DOCS = ['INSTALL', 'GETTING_STARTED', 'QUICK_START', 'HOTKEYS', 'PRIVACY', 'COMPATIBILITY', 'AGENT_API', 'IMPORT', 'REPORTS'];
export function userDocFiles() { return readTracked(USER_DOCS.map(n => `docs/${n}.md`)); }
/** Every other docs/*.md (the file contracts, the model pipeline notes, the reference tables). They hold notation the prose rules do not fit
 *  (mappings written a -> b, ranges, generated tables), so only the vague tails (LT63) are checked there. */
export function refDocFiles() {
  const user = new Set(USER_DOCS.map(n => `${n}.md`));
  return walkFiles(path.join(root, 'docs'), p => p.endsWith('.md') && path.dirname(p) === path.join(root, 'docs') && !user.has(path.basename(p)));
}
