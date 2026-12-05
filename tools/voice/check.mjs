// The voice lint over each body of BetterSPICE text, with what is allowed and why (tools/voice/lint.mjs has the rules,
// tools/voice/texts.mjs finds the text). Used by ui/tests/voice-lint.test.mjs and tools/manual/build.mjs. The bar is
// zero hits: each function returns the hits left, as one line each.
//   node tools/voice/check.mjs [ui|pages|rust|docs|manual|examples|website|whatsnew|codedocs|agent|installer|userdocs|refdocs]...   prints the hits, exit code 1 when there are any
// The examples, website, whatsnew and codedocs areas also hold prose to VOICE.md P3, no semicolon (rule id P3).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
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
const unent = s => String(s).replace(/&amp;/g, '&').replace(/&#x27;|&#39;|&rsquo;/g, '’').replace(/&quot;/g, '"').replace(/&[a-z]+;|&#\d+;/g, ' ');

/** Attributes a visitor, a screen reader or a crawler reads besides the body text. */
const SITE_ATTRS = /\b(title|alt|aria-label|aria-description|placeholder|data-label|data-cap|data-alt|data-tip)="([^"]+)"/g;
/** The meta tags whose content is shown in search results, link previews and AI answers (any attribute order). */
const SITE_META = /^(description|og:description|twitter:description|og:title|twitter:title|og:image:alt|twitter:image:alt|og:site_name)$/;
/** JSON-LD keys whose values are not prose. */
const LD_SKIP = /^(@context|@type|@id|url|image|logo|sameAs|item|contentUrl|downloadUrl|thumbnailUrl|embedUrl|inLanguage|datePublished|dateModified|uploadDate|encodingFormat|fileSize|priceCurrency|price|softwareVersion|operatingSystem|applicationCategory|license|email|telephone|duration)$/;

/** Every piece of text a person or a crawler reads on one site file, each with its line: the prose lines, the attributes,
 *  the meta tags and every JSON-LD string (FAQ answers, descriptions), which search engines and AI assistants quote most. */
export function siteTexts(html) {
  const lineOf = i => html.slice(0, i).split('\n').length;
  const out = proseOf(html).split('\n').map((s, i) => ({ s, line: i + 1, kind: 'prose' }));
  for (const m of html.matchAll(SITE_ATTRS)) out.push({ s: unent(m[2]), line: lineOf(m.index), kind: m[1] });
  for (const m of html.matchAll(/<meta\b[^>]*>/gi)) {
    const a = Object.fromEntries([...m[0].matchAll(/([\w:-]+)\s*=\s*"([^"]*)"/g)].map(x => [x[1].toLowerCase(), x[2]]));
    const key = a.name ?? a.property;
    if (key && SITE_META.test(key) && a.content) out.push({ s: unent(a.content), line: lineOf(m.index), kind: `meta ${key}` });
  }
  for (const m of html.matchAll(/<script[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/gi)) {
    let data;
    try { data = JSON.parse(m[1]); } catch { out.push({ s: '', line: lineOf(m.index), kind: 'json-ld', bad: true }); continue; }
    const line = lineOf(m.index);
    (function walk(v, k) {
      if (typeof v === 'string') { if (!LD_SKIP.test(k) && /\s/.test(v.trim())) out.push({ s: unent(v), line, kind: `json-ld ${k}` }); }
      else if (Array.isArray(v)) v.forEach(x => walk(x, k));
      else if (v && typeof v === 'object') for (const [kk, vv] of Object.entries(v)) walk(vv, kk);
    })(data, '');
  }
  return out;
}

/** Names that keep their capitals inside a sentence-case title (W2). */
const PROPER = new Set(('BetterSPICE SPICE KiCad LTspice PSpice ngspice Multisim Live Windows Mac macOS Linux Arch Ubuntu Debian NixOS Nix ' +
  'EasyEDA Pro Altium Designer Claude Code Monte Carlo Google Chrome Edge Firefox Safari Apple Silicon GitHub Texas Instruments ' +
  'Analog Devices Microchip Infineon Arduino AGPL GNU Affero General Public License Commons Clause AppImage Standard Qucs Xyce ' +
  'TINA Proteus CircuitLab Micro-Cap MCP Bode Fourier Thevenin Norton Ohm Kirchhoff Schmitt Wheatstone Wien Colpitts ' +
  'Hartley Butterworth Chebyshev Bessel Sallen-Key Darlington Zener Schottky Hall Miller Nyquist Laplace Ebers-Moll Gummel-Poon ' +
  'National Instruments Cadence Keysight Autodesk Fusion Eagle OrCAD Allegro Mentor Siemens Wayland Intel AMD ARM RISC-V').split(' '));
/** VOICE.md AI23: a heading or title in Title Case (two or more ordinary words capitalized after the first word). */
function titleCase(s) {
  for (const part of String(s).split(/\s+[|·–—-]\s+/)) {
    const words = part.replace(/\([^)]*\)/g, ' ').split(/\s+/).slice(1).map(w => w.replace(/^[^A-Za-z]+|[^A-Za-z-]+$/g, '')).filter(w => w.length >= 4 && !PROPER.has(w));
    const caps = words.filter(w => /^[A-Z][a-z]+(-[A-Za-z][a-z]*)?$/.test(w));
    if (caps.length >= 2 && caps.length * 2 >= words.length) return caps.join(', ');
  }
  return null;
}

/** Faults that are not a word or a pattern on one line: generator artefacts (W1), Title Case titles and headings (W2), one
 *  quote style per page (P5, W3), a hyphen for a minus sign (N8, W4). */
function pageRules(rel, html, texts) {
  const out = [];
  for (const t of texts) {
    if (t.bad) { out.push(`${rel}:${t.line} W0 a JSON-LD block that does not parse (search engines skip it)`); continue; }
    const m = t.s.match(/\.html\.html|\bundefined\b|\bNaN\b|\[object Object\]|\$\{[^}]*\}/);
    if (m) out.push(`${rel}:${t.line} W1 '${m[0]}' in "${t.s.slice(Math.max(0, m.index - 50), m.index + 30).replace(/\s+/g, ' ').trim()}" (a generator fault: the text was not filled in)`);
  }
  if (/\.html?$/.test(rel)) {
    const lineOf = i => html.slice(0, i).split('\n').length;
    const live = html.replace(/<!--\s*lint:\s*off\s*-->[\s\S]*?(<!--\s*lint:\s*on\s*-->|$)/g, t => t.replace(/[^\n]/g, ' '));
    for (const m of live.matchAll(/<(title|h[1-6])\b[^>]*>([\s\S]*?)<\/\1>/gi)) {
      const s = unent(m[2].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
      const tc = titleCase(s);
      if (tc) out.push(`${rel}:${lineOf(m.index)} W2 <${m[1]}> in Title Case "${s.slice(0, 80)}" (${tc}: sentence case, VOICE.md AI23)`);
    }
  }
  const prose = texts.filter(t => t.kind === 'prose').map(t => t.s).join('\n');
  const straight = (prose.match(/[A-Za-z]'[A-Za-z]/g) ?? []).length, curly = (prose.match(/[A-Za-z]’[A-Za-z]/g) ?? []).length;
  if (straight && curly) out.push(`${rel} W3 apostrophes mixed: ${straight} straight (') and ${curly} curly (’) (one style per page, VOICE.md P5)`);
  texts.filter(t => t.kind === 'prose').forEach(t => {
    for (const m of t.s.matchAll(/(?<=[\s(=]|^)-(?=\d)/g)) out.push(`${rel}:${t.line} W4 '-${t.s.slice(m.index + 1).match(/^[\d.,]+/)[0]}' in "${t.s.slice(Math.max(0, m.index - 40), m.index + 30).trim()}" (a true minus sign −, VOICE.md N8)`);
  });
  return out;
}

const relOf = f => path.relative(root, f).split(path.sep).join('/');
const NUM = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19, twenty: 20 };
const num = s => NUM[String(s).toLowerCase()] ?? Number(String(s).replace(/,/g, ''));

/** Checks across all pages (VOICE.md V10 and AI7: one number and one name for one thing everywhere):
 *  W5 a term spelled two ways on the site, W6 the author as both "I" and "we",
 *  W7 a figure that disagrees with what it counts (features, manual pages, calculators) or with itself (Mac sizes). */
function siteRules(pages) {
  const out = [];
  const site = process.env.BS_SITE_SRC ? path.resolve(process.env.BS_SITE_SRC) : path.join(root, 'ui-mockups', 'website-v4');
  const scan = (re, kinds = /^(prose|meta|json-ld)/) => pages.flatMap(p => p.texts.filter(t => kinds.test(t.kind)).flatMap(t => [...t.s.matchAll(re)].map(m => ({ rel: p.rel, line: t.line, m, s: t.s }))));
  // W5: term pairs. The form used less often is the one to change.
  for (const [a, b, why] of [[/\bcatalog(s)?\b/g, /\bcatalogue(s)?\b/g, 'catalog'], [/\bI2C\b/g, /\bI²C\b/g, 'I2C'], [/\bopen[- ]source\b/gi, /\bsource-available\b/gi, 'the licence wording']]) {
    const ha = scan(a), hb = scan(b);
    if (ha.length && hb.length) for (const h of (ha.length >= hb.length ? hb : ha)) out.push(`${h.rel}:${h.line} W5 '${h.m[0]}' (${ha.length} '${ha[0].m[0]}' against ${hb.length} '${hb[0].m[0]}' on the site: one name for ${why}, VOICE.md AI7)`);
  }
  // W6: the author is one person. "we" and "our" against "I" as the subject of what the maker did.
  const we = scan(/\b(we|we're|we've|our|ours)\b/gi, /^prose/), me = scan(/\bI (make|made|built|build|wrote|write|test|tested|use|used|started|work|run|ran|check|checked|added|fixed|am|have|'m|'ve|’m|’ve)\b|\bI['’](m|ve)\b/g, /^prose/);
  if (we.length && me.length) for (const h of (we.length <= me.length ? we : me)) out.push(`${h.rel}:${h.line} W6 '${h.m[0]}' in "${h.s.slice(Math.max(0, h.m.index - 40), h.m.index + 40).trim()}" (the site says "I" ${me.length} times and "we" ${we.length} times: one voice for one author)`);
  // W7 figures
  const feat = path.join(site, 'features.html');
  if (fs.existsSync(feat)) {
    const html = fs.readFileSync(feat, 'utf8');
    const rows = (html.match(/<details\b/g) ?? []).length;
    const fig = (k) => html.match(new RegExp(`>${k}</div>\\s*<div class="v">([\\d,]+)<`))?.[1];
    if (rows && fig('Features') && num(fig('Features')) !== rows) out.push(`${relOf(feat)} W7 the Features counter says ${fig('Features')}, the page has ${rows} feature rows`);
    if (rows) for (const h of scan(/\b(\d+) features\b/g)) if (num(h.m[1]) !== rows) out.push(`${h.rel}:${h.line} W7 '${h.m[0]}' but features.html has ${rows} feature rows`);
  }
  const pdf = path.join(site, 'docs', 'BetterSPICE-User-Manual.pdf');
  if (fs.existsSync(pdf)) {
    // the page tree sits in compressed object streams, so ask Poppler's pdfinfo; without it the check is skipped
    let n = (fs.readFileSync(pdf, 'latin1').match(/\/Type\s*\/Pages\b[^>]*?\/Count\s+(\d+)/) ?? [])[1];
    if (!n) { const r = spawnSync('pdfinfo', [pdf], { encoding: 'utf8', timeout: 15000 }); n = (r.stdout ?? '').match(/^Pages:\s+(\d+)/m)?.[1]; }
    if (n) {
      for (const h of scan(/\b([\d,]+)-page manual\b/g)) if (num(h.m[1]) !== +n) out.push(`${h.rel}:${h.line} W7 '${h.m[0]}' but the manual PDF has ${n} pages`);
      const c = fs.existsSync(feat) && fs.readFileSync(feat, 'utf8').match(/>Manual pages<\/div>\s*<div class="v">([\d,]+)</)?.[1];
      if (c && num(c) !== +n) out.push(`${relOf(feat)} W7 the Manual pages counter says ${c}, the PDF has ${n} pages`);
    }
  }
  const calcs = fs.existsSync(path.join(site, 'calculators')) ? fs.readdirSync(path.join(site, 'calculators')).filter(f => f.endsWith('.html')).length : 0;
  if (calcs) for (const h of scan(/\b(\d+|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty)( design)? calculators\b|\b(\w+) of the calculators\b/gi))
    if (num(h.m[1] ?? h.m[3]) !== calcs && !Number.isNaN(num(h.m[1] ?? h.m[3]))) out.push(`${h.rel}:${h.line} W7 '${h.m[0]}' but the site has ${calcs} calculator pages`);
  // Mac sizes: every page gives the same .dmg and Full installer sizes
  for (const [label, re] of [['.dmg', /\.dmg\b[^.<\n]{0,60}?\(?([\d,]+) MB/gi], ['Mac full installer', /\bfull installer\b[^.<\n]{0,30}?([\d,]+) MB/gi]]) {
    const hits = scan(re, /^plain$/);
    const vals = [...new Set(hits.map(h => h.m[1]))];
    if (vals.length > 1) for (const h of hits) out.push(`${h.rel}:${h.line} W7 ${label} size ${h.m[1]} MB (the site gives ${vals.join(' and ')} MB: one size everywhere)`);
  }
  return out;
}

/** Lint and P3 over the website source pages and llms.txt / robots.txt, over every text a visitor or a crawler reads
 *  (siteTexts), plus the page rules W0 to W4 and the site rules W5 to W7. license.html wraps the verbatim AGPL text in
 *  lint: off (legal text, as published). */
export function websiteHits(files = websiteFiles()) {
  const out = [];
  const pages = [];
  for (const f of files) {
    const rel = path.relative(root, f).replace(/\\/g, '/');
    const html = fs.readFileSync(f, 'utf8');
    const raw = html.split('\n');
    const texts = siteTexts(html);
    // the page as plain text, code included (a size or a file name inside <code> is still a figure the visitor reads)
    const plain = unent(html.replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, m => m.replace(/[^\n]/g, ' ')).replace(/<[^>\n]*>/g, ' '));
    pages.push({ rel, texts: [...texts, ...plain.split('\n').map((s, i) => ({ s, line: i + 1, kind: 'plain' }))] });
    for (const t of texts) for (const h of [...lintText(t.s), ...semis(t.s)]) {
      if (ALLOW_WEBSITE.some(([re, ids, ctx]) => re.test(rel) && ids.includes(h.id) && ctx.test(raw[t.line - 1] ?? ''))) continue;
      out.push(`${rel}:${t.line} ${h.id} '${h.match}' in "${t.s.slice(Math.max(0, h.index - 40), h.index + 50).replace(/\s+/g, ' ').trim()}" (${h.instead})`);
    }
    out.push(...pageRules(rel, html, texts).filter(l => !ALLOW_WEBSITE.some(([re, ids, ctx]) => re.test(rel) && ids.some(id => l.includes(` ${id} `)) && ctx.test(l))));
  }
  if (files.length > 1) out.push(...siteRules(pages));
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
