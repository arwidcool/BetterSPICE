// The voice lint over each body of BetterSPICE text, with what is allowed and why (tools/voice/lint.mjs has the rules,
// tools/voice/texts.mjs finds the text). Used by ui/tests/voice-lint.test.mjs and tools/manual/build.mjs. The bar is
// zero hits: each function returns the hits left, as one line each.
//   node tools/voice/check.mjs [ui|pages|rust|docs|manual|examples|website|whatsnew|codedocs|agent|installer|userdocs|refdocs]...   prints the hits, exit code 1 when there are any
// The examples, website, whatsnew and codedocs areas also hold prose to VOICE.md P3, no semicolon (rule id P3).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { lintText, lintMarkdown, proseOf } from './lint.mjs';
import { checkReadmes } from '../codedocs/check.mjs';
import { uiTexts, pageTexts, rustTexts, docFiles, jsTexts, looksProse, root, exampleTexts, websiteFiles, whatsNewTexts, agentTexts, agentDocFiles, installerTexts, installerDocFiles, userDocFiles, refDocFiles } from './texts.mjs';

/** Code and data whose hits are not prose: [where (regex on file:line), rule ids or null for all, why] */
export const ALLOW = [
  [/^(ui\/src\/panels\/inspector\/(mculang\.ts|CodeTab\.tsx)|ui\/src\/engine\/js\/j2\/mcu-(lang|syntax)\.ts|crates\/bs-engine\/src\/devices\/ext\/mcu_(lang|syntax|run)\.rs)/, ['LT90', 'LT91'], 'the MCU language: 10ms, pwm 25kHz and 50% are its literal syntax'],
  [/^ui\/src\/editor\/symbols\/ext-pins\.ts/, ['LT90'], 'pin names of logic chips (1A, 2A)'],
  [/^crates\/bs-parts\/src\/quick\.rs/, ['LT90'], 'relay contact forms 1A, 2A'],
  [/^ui\/src\/panels\/library\/(datasheet-|key-figures)/, null, 'vendor datasheet titles, quoted as the maker wrote them'],
  [/^ui\/src\/editor\/symbols\/symdoc\.ts/, ['LT4'], 'a generated table of pin mappings (a -> b), for developers'],
  [/^crates\/bs-ngspice\/src\/crtquiet\.rs/, null, 'text of the C runtime that the code matches, not ours'],
  [/^(crates\/bs-cli\/src\/main\.rs|crates\/bs-verify\/src\/html\.rs)/, ['LT2'], 'the verify status token PASS! (a known ngspice difference)'],
  [/^ui\/src\/panels\/scope\/ScopeMenu\.tsx|^ui\/src\/shell\/menus?\.tsx/, ['LT4'], 'menu check marks and submenu arrows drawn as text'],
  [/^crates\/bs-models\/src\/(ic|pspice_validate)\.rs/, ['LT95'], 'validate notes stored in the catalog records (ui/public/catalog model-status): the wording changes with the next catalog rebuild, so old and new notes stay alike'],
];

/** Documents that quote the app's own on-screen labels, the MCU language or pin names: [file, rule ids, context, why] */
export const ALLOW_DOC = [
  [/tools\/manual\/content\/mcu\.mjs$/, ['LT90', 'LT91'], /./, 'the MCU language chapter: 10ms, pwm 25kHz are its syntax'],
  [/tools\/manual\/content\/(learn|parts-models)\.mjs$/, ['LT4'], /pin chips|Device pins/, 'the Part Wizard’s device pin chips read "in → 1" on screen'],
  [/tools\/manual\/content\/part2\.mjs$/, ['LT4'], /← back/, 'the library’s "← back" button, as labelled'],
  [/tools\/manual\/content\/part3\.mjs$/, ['LT3', 'LT4'], /✓/, 'the trace picker’s tick, as drawn'],
  [/tools\/manual\/content\/fix\.mjs$/, ['LT4'], /→ text/, 'the Console echoes a sent line as "→ text"'],
  [/tools\/manual\/content\/fix\.mjs$/, ['LT2'], /Assertion failed!/, 'the title of the C runtime’s own box, quoted'],
  [/tools\/manual\/content\/devices-ext-b\.mjs$/, ['LT90'], /VMOT, GND, 1A, 1B, 2A/, 'stepper driver pin names'],
  [/tools\/manual\/content\/calc-filter\.mjs$/, ['LT90'], /Z-parameters/, 'a formula (2A), not a current'],
  [/docs\/USER_GUIDE\.md$|tools\/manual\/content\/part1\.mjs$/, ['LT81'], /Save to keep/, 'the app’s own restore message, quoted'],
];

const allowed = (at, id) => ALLOW.some(([re, ids]) => re.test(at) && (!ids || ids.includes(id)));
const allowedDoc = (f, id, ctx) => { const n = f.replace(/\\/g, '/'); return ALLOW_DOC.some(([re, ids, c]) => re.test(n) && ids.includes(id) && c.test(ctx ?? '')); };
// an icon button or a key cap: the string is only symbols
const glyphOnly = s => !/[A-Za-z]{2}/.test(s);
const glyph = (id, s) => (id === 'LT3' || id === 'LT4') && glyphOnly(s);
// a source line may carry `voice-lint: allow LT90` (a comment) for a hit that is not prose
const MARK = /voice-lint: allow (LT\d+(?:,\s*LT\d+)*)/;
const marked = (line, id) => { const m = MARK.exec(line ?? ''); return !!m && m[1].split(/,\s*/).includes(id); };
// JSX attributes a person reads (an SVG width="100%" is not one)
const TEXT_ATTRS = /^(title|aria-label|aria-description|aria-roledescription|placeholder|alt|label|hint|ph|heading|note|help|text|tip|summary|caption|message)$/;
const isProse = t => t.kind === 'jsx' || (t.kind === 'attr' && TEXT_ATTRS.test(t.attr ?? '')) || looksProse(t.s);

/** Hits in pieces of code text (UI strings, page templates, Rust literals). */
export function codeHits(texts) {
  const out = [];
  for (const t of texts) {
    if (!isProse(t)) continue;
    for (const h of lintText(proseOf(t.s))) {
      if (allowed(t.at, h.id) || marked(t.line, h.id) || glyph(h.id, t.s)) continue;
      out.push(`${t.at} ${h.id} '${h.match}' in "${t.s.replace(/\s+/g, ' ').slice(0, 90)}" (${h.instead})`);
    }
  }
  return out;
}

/** Hits in Markdown files and in the manual's content modules (HTML in template strings). */
export function docHits(files = docFiles()) {
  const out = [];
  for (const f of files) {
    const rel = path.relative(root, f).replace(/\\/g, '/');
    if (f.endsWith('.md')) {
      const lines = fs.readFileSync(f, 'utf8').split('\n');
      for (const h of lintMarkdown(lines.join('\n'))) if (!allowedDoc(f, h.id, lines[h.line - 1])) out.push(`${rel}:${h.line} ${h.id} '${h.match}' (${h.instead})`);
      continue;
    }
    for (const t of jsTexts(f)) {
      if (t.kind !== 'template' && t.kind !== 'string') continue;
      const p = proseOf(t.s);
      for (const h of lintText(p)) if (!marked(t.line, h.id) && !glyph(h.id, p) && !allowedDoc(f, h.id, t.s)) out.push(`${t.at} ${h.id} '${h.match}' in "${p.replace(/\s+/g, ' ').trim().slice(0, 90)}" (${h.instead})`);
    }
  }
  return out;
}

export const manualFiles = () => docFiles().filter(f => /[\\/]tools[\\/]manual[\\/]content[\\/]/.test(f));
/* ---------------------------------------------------------------- examples, website, What's new (V6) */

/** VOICE.md P3: a semicolon in prose (rule id P3 here; an HTML entity is not one). */
const semis = s => [...String(s).replace(/&#?x?[0-9a-z]+;/gi, ' ').matchAll(/[A-Za-z0-9)\]%"'µΩ]\s*;\s*(?=\S)/g)].map(m => ({ id: 'P3', match: ';', index: m.index, instead: 'two sentences, or a comma' }));

/** Example text that is not prose or is a term, with the reason: [where (regex on 'file field'), rule ids, context (regex on the text), why] */
export const ALLOW_EXAMPLES = [
  [/batteries-and-charging\/li-ion-cc-cv-linear-charger/, ['LT62'], /deeply\sdischarged\scell/, 'battery term: the pre-charge of a deeply discharged cell (charger datasheets use the words)'],
  [/digital-control\/mcu-(blink|dac-sine)\.bsc/, ['LT90'], /"(wait|every)\s\d+(ms|us)"/, 'the MCU language’s own syntax quoted from the Code tab (wait 500ms, every 50us)'],
  [/center-tapped-full-wave-rectifier-dual-schottky-bat54c/, ['LT95'], /6-0-6 V/, 'a transformer’s name for a 6 V, centre tap, 6 V secondary, not a range'],
  [/interface\/pwm-to-0-10v-converter\.bsc \.name/, ['LT95'], /0-10 V analog output/, 'the name of the 0-10 V interface standard, like 4-20 mA'],
  [/state-machines\/turnstile-controller/, ['LT18'], /coin unlocks the turnstile/, 'a turnstile is unlocked: the literal meaning, not the marketing verb'],
];
export function exampleHits(texts = exampleTexts()) {
  const out = [];
  for (const t of texts) for (const h of [...lintText(t.s), ...semis(t.s)]) {
    if (ALLOW_EXAMPLES.some(([re, ids, ctx]) => re.test(t.at) && ids.includes(h.id) && ctx.test(t.s))) continue;
    out.push(`${t.at} ${h.id} '${h.match}' in "${t.s.slice(Math.max(0, h.index - 40), h.index + 50).replace(/\s+/g, ' ')}" (${h.instead})`);
  }
  return out;
}

/** Website text that is not prose, with the reason: [file regex, rule ids, source line context regex, why] */
export const ALLOW_WEBSITE = [
  [/calculators\/impedance\.html$/, ['LT4'], /εeff → εr/, 'a limit written in a formula list (εeff tends to εr), not a decorative arrow'],
  [/license\.html$/, ['P3'], /Remote Network Interaction; Use with the GNU General Public License/, 'the title of section 13 of the AGPL, quoted as the licence writes it'],
];
/** Lint and P3 over the website source pages. license.html wraps the verbatim AGPL text in lint: off (legal text, as published). */
export function websiteHits(files = websiteFiles()) {
  const out = [];
  for (const f of files) {
    const rel = path.relative(root, f).replace(/\\/g, '/');
    const html = fs.readFileSync(f, 'utf8');
    const raw = html.split('\n');
    const lineOf = i => html.slice(0, i).split('\n').length;
    // what a visitor reads besides the page body: title, alt, aria-label, placeholder and the page descriptions
    const attrs = [...html.matchAll(/\b(title|alt|aria-label|placeholder)="([^"]+)"|<meta[^>]+(?:name|property)="(?:description|og:description|twitter:description|og:title|twitter:title)"[^>]*content="([^"]+)"/g)]
      .map(m => ({ s: (m[2] ?? m[3]).replace(/&amp;/g, '&').replace(/&#x27;|&#39;/g, '’').replace(/&[a-z]+;/g, ' '), line: lineOf(m.index) }));
    const lines = proseOf(html).split('\n').map((s, i) => ({ s, line: i + 1 }));
    for (const t of [...lines, ...attrs]) for (const h of [...lintText(t.s), ...semis(t.s)]) {
      if (ALLOW_WEBSITE.some(([re, ids, ctx]) => re.test(rel) && ids.includes(h.id) && ctx.test(raw[t.line - 1] ?? ''))) continue;
      out.push(`${rel}:${t.line} ${h.id} '${h.match}' in "${t.s.slice(Math.max(0, h.index - 40), h.index + 50).replace(/\s+/g, ' ').trim()}" (${h.instead})`);
    }
  }
  return out;
}

/** What's new: the lint and P3 over every title and text. */
export const whatsNewHits = (texts = whatsNewTexts()) => texts.flatMap(t => [...lintText(t.s), ...semis(t.s)].map(h => `${t.at} ${h.id} '${h.match}' in "${t.s.slice(0, 90)}" (${h.instead})`));

/** The code guide and the folder READMEs (CODEBASE.md at the root, the folders of tools/codedocs/check.mjs): the lint and P3 over their prose. */
export function codeDocFiles() {
  const { folders } = checkReadmes();
  const fs2 = folders.map(d => path.join(root, d.replace(/ \(data\)$/, ''), 'README.md'));
  return [path.join(root, 'CODEBASE.md'), ...fs2].filter(f => fs.existsSync(f));
}
export function codeDocHits(files = codeDocFiles()) {
  const out = [];
  for (const f of files) {
    const rel = path.relative(root, f).replace(/\\/g, '/');
    proseOf(fs.readFileSync(f, 'utf8')).split('\n').forEach((s, i) => {
      for (const h of [...lintText(s), ...semis(s)]) out.push(`${rel}:${i + 1} ${h.id} '${h.match}' in "${s.slice(Math.max(0, h.index - 40), h.index + 50).replace(/\s+/g, ' ').trim()}" (${h.instead})`);
    });
  }
  return out;
}

export const uiHits = () => codeHits(uiTexts());
export const pageHits = () => codeHits(pageTexts());
export const rustHits = () => codeHits(rustTexts());
export const manualHits = () => docHits(manualFiles());
/** The MCP tool list and the agent skill the app ships (W4E). */
export const agentHits = () => [...codeHits(agentTexts()), ...docHits(agentDocFiles())];
/** The setup texts of every platform and the installer READMEs. */
export const installerHits = () => [...codeHits(installerTexts()), ...docHits(installerDocFiles()), ...websiteHits([path.join(root, 'scripts', 'installer', 'guide', 'README.html')])];
/** The user documents of docs/ besides the user guide: all rules. */
export const userDocHits = () => docHits(userDocFiles());
/** The reference documents of docs/ (file contracts, model pipeline, generated tables): only the vague tails (LT63), because they hold notation the other prose rules do not fit. */
export const refDocHits = () => docHits(refDocFiles()).filter(h => / LT63 /.test(h));

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const what = process.argv.slice(2).length ? process.argv.slice(2) : ['ui', 'pages', 'rust', 'docs', 'manual', 'examples', 'website', 'whatsnew', 'codedocs', 'agent', 'installer', 'userdocs', 'refdocs'];
  const run = { ui: uiHits, pages: pageHits, rust: rustHits, docs: () => docHits(), manual: manualHits, examples: () => exampleHits(), website: () => websiteHits(), whatsnew: () => whatsNewHits(), codedocs: () => codeDocHits(), agent: agentHits, installer: installerHits, userdocs: userDocHits, refdocs: refDocHits };
  let n = 0;
  for (const w of what) { const h = run[w](); n += h.length; for (const l of h) console.log(l); console.log(`${w}: ${h.length} hit(s)`); }
  process.exit(n ? 1 : 0);
}
