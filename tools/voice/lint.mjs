// BetterSPICE copy lint: the owner's writing rules (ARS voice, 03-voice/LINT.md version 1.0 of 2 November 2026), copied
// here so the repo does not depend on the ARS folder. The rule IDs are LINT.md's. Rules that only concern ARS products
// (road legality, emissions approvals, waterproof claims) and the thousands grouping (LT93 / LT94: the app prints
// counts with toLocaleString, a change of code, not of wording) are left out.
//
//   import { lintText, lintMarkdown, lintHtml, RULES } from '../../tools/voice/lint.mjs'
//   lintText('A robust solver!')  ->  [{ id: 'LT2', match: '!', instead: '...' }, { id: 'LT22', match: 'robust', ... }]
//   node tools/voice/lint.mjs FILE_OR_FOLDER ...   (Markdown, HTML or text; exit code 1 on any hit)
//
// Text that discusses these words on purpose is wrapped in <!-- lint: off --> and <!-- lint: on --> (Markdown and HTML),
// or carries the marker `voice-lint: allow LTnn` on its source line (code).

/** [id, pattern, what to write instead]. Words and phrases ignore case; units and characters do not (kPa is not KPa). */
const TABLE = [
  // characters
  ['LT1', '\u2014', 'a comma, colon, parentheses or a full stop, never an em dash'],
  ['LT2', '(?<=[A-Za-z0-9.)\\]"\u2019\'])!(?![=\\[])(?=\\s|$|["\u201d)])', 'a full stop, no exclamation marks'],
  ['LT3', '[\\u{1F300}-\\u{1FAFF}\\u2600-\\u27BF\\u2B50\\u2705]', 'nothing: no emoji or decorative symbols'],
  ['LT4', '[\u2192\u2190\u21D2\u2713\u2714\u2717\u2718]', 'words: no typed arrows or ticks in prose'],
  // verbs
  ['LT10', '\\bdelv(e|es|ed|ing)\\b', 'say the thing'],
  // the verb only: "letters, digits and underscores" names the character
  ['LT11', '\\bunderscor(ed|ing)\\b|\\bunderscores? (the|its|our|how|that|this|a|an)\\b', 'shows, or delete'],
  ['LT12', '\\bshowcas(e|es|ed|ing)\\b', 'shows'],
  ['LT13', '\\bleverag(e|es|ed|ing)\\b', 'uses'],
  ['LT14', '\\bharness(es|ed|ing)? (the|its|our|their|this|these|every)\\b', 'uses (a test harness is fine, this flags the verb)'],
  ['LT15', '\\bseamless(ly)?\\b', 'say what needs no step'],
  ['LT16', '\\bstreamlin(e|es|ed|ing)\\b', 'say what was removed'],
  ['LT17', '\\bempower(s|ed|ing)?\\b', 'lets, or say what the reader can now do'],
  ['LT18', '\\bunlock(s|ed|ing)? (the|its|your|new|more|full|potential|power)\\b', 'say what changes, with a number'],
  ['LT19', '\\belevat(e|es|ed|ing)\\b', 'say what improves, by how much'],
  ['LT20', '\\bfacilitat(e|es|ed|ing)\\b', 'helps, allows, or the actual verb'],
  // Foster is also a name: the Foster RC network of a thermal model
  ['LT21', '\\bfoster(s|ed|ing)?\\b(?! (fit|network|model|ladder|form|stages?|stack|RC))', 'delete'],
  // adjectives and nouns
  ['LT22', '\\brobust(ly|ness)?\\b', 'the test it passed, or delete'],
  ['LT23', '\\bpowerful\\b', 'the figure'],
  ['LT24', '\\bcomprehensive\\b', 'list what is included'],
  ['LT25', '\\bcutting[- ]edge\\b', 'the date, the version or the number'],
  ['LT26', '\\bstate[- ]of[- ]the[- ]art\\b', 'the date, the version or the number'],
  ['LT27', '\\binnovative\\b', 'say what it does that the previous thing did not'],
  ['LT28', '\\bgame[- ]chang(er|ing)\\b', 'delete'],
  ['LT29', '\\brevolutionar(y|ize|ise|izes|ises)\\b', 'delete'],
  ['LT30', '\\bgroundbreaking\\b', 'delete'],
  ['LT31', '\\bworld[- ]class\\b', 'delete'],
  ['LT32', '\\bbest[- ]in[- ]class\\b', 'delete'],
  ['LT33', '\\bindustry[- ]leading\\b', 'delete'],
  ['LT34', '\\bmarket[- ]leading\\b', 'delete'],
  ['LT35', '\\bnext[- ]level\\b', 'delete'],
  ['LT36', '\\bpremium\\b', 'say what the material or the test is'],
  ['LT37', '\\bmeticulous(ly)?\\b', 'delete'],
  ['LT38', '\\bintricate\\b', 'delete or describe'],
  ['LT39', '\\bcrucial\\b', 'delete'],
  ['LT40', '\\bpivotal\\b', 'delete'],
  ['LT41', '\\bvital\\b', 'delete'],
  ['LT42', '\\bversatil(e|ity)\\b', 'list what it does'],
  ['LT43', '\\btestament\\b', 'delete'],
  // "landscape" is also a page orientation (PDF export, print): only the figure of speech is flagged
  ['LT44', '\\blandscape\\b(?! (page|paper|orientation|A4|A3|letter|format|mode))(?<!(in|to|or|and|page|paper) landscape)', 'the market, the field, the actual noun'],
  ['LT45', '\\becosystem\\b', 'the products, the parts, the actual noun'],
  ['LT46', '\\bjourney\\b', 'project, process, the actual noun'],
  ['LT47', '\\brealm\\b', 'delete'],
  ['LT48', '\\btapestry\\b', 'delete'],
  // phrases that claim
  ['LT49', '\\bboast(s|ed|ing)?\\b', 'has'],
  ['LT50', '\\bserv(es|ed|ing) as\\b', 'is'],
  ['LT51', '\\bstands as\\b', 'is'],
  ['LT52', '\\bfuture[- ]proof\\b', 'delete'],
  ['LT53', '\\bunparalleled\\b', 'delete'],
  ['LT54', '\\bmilitary[- ]grade\\b', 'the test standard and result'],
  ['LT57', '\\bplug[- ]and[- ]play\\b', 'say exactly what needs no configuration'],
  ['LT61', '\\bguarantee(d|s)?\\b', 'state what was tested'],
  ['LT62', '\\b(truly|deeply|effortlessly|notably|particularly|simply|quietly|incredibly)\\b', 'delete the adverb'],
  // phrases and sentence shapes
  // vague tails that point back instead of saying the thing (owner 5 Dec: "and it says so", "it does so")
  ['LT63', '\\b(say|says|said|saying|do|does|did|doing|tell|tells|told|show|shows|showed|note|notes|noted|mark|marks|marked|warn|warns|warned) so\\b(?! (far|much|many|that|long|often|fast|well|little))', 'say what it says or does: name the message, the place or the result, or delete'],
  ['LT70', '\\bnot (just|only|merely)\\b', 'delete the first half, keep the claim'],
  ['LT71', "\\bit[\u2019']?s not about\\b", 'state what it is about'],
  ['LT72', "\\b(it[\u2019']?s|it is) (worth noting|important to note)\\b", 'delete the lead-in'],
  ['LT73', '\\bkeep in mind\\b', 'delete the lead-in'],
  // at a sentence start: the start of a line (also after the spaces a blanked HTML tag leaves) or after . ? ! :
  ['LT74', '(?<=^\\s*|[.?!:]\\s+)(Moreover|Furthermore|Additionally|Ultimately|Overall),', 'reorder so the link is obvious'],
  ['LT75', '\\b(in summary|in conclusion|to sum up)\\b', 'delete the summary'],
  ['LT76', "\\b(in today[\u2019']?s|in an ever)[- ]", 'start with the fact'],
  ['LT77', "\\b(let[\u2019']?s (dive|break)|here[\u2019']?s the thing|think of it as|imagine a)\\b", 'do the explanation'],
  ['LT78', '\\b(experts|studies|research|industry reports?) (say|says|show|shows|suggest)\\b', 'name the source and year'],
  ['LT79', "\\bwhether you[\u2019']?re an? .{1,40} or an?\\b", 'write for one reader'],
  ['LT80', ', (ensuring|enabling|allowing|giving|providing|making) ', 'a second sentence with a fact, or delete'],
  // a list dressed as a range ("from sensors to software to support"): a real range has figures or ends the clause
  ['LT81', '\\bfrom [^\\d.,:;·]{1,30} to [^\\d.,:;·]{1,30} to \\b', 'list the items'],
  ['LT82', '\\b(certainly|absolutely|great question|i hope this helps|let me know if|as an ai)\\b', 'delete: the text is the deliverable'],
  ['LT83', "\\b(we[\u2019']?re (thrilled|excited|proud|passionate))\\b", 'state the fact'],
  ['LT84', '\\bmay potentially\\b|\\bcould potentially\\b|\\bmight possibly\\b', 'one hedge, or none'],
  ['LT85', '\\[(INSERT|TBD|TODO)[^\\]]*\\]|\\butm_[a-z]+=', 'fill it or delete it'],
  ['LT86', '\\[SPEC NEEDED[^\\]]*\\]', 'fill it: a text with this marker does not ship'],
  // units and figures
  ['LT90', '(?<![#\\w.\\-+"\'“])\\d+(\\.\\d+)?(V|mV|kV|A|mA|uA|\u00b5A|W|mW|kW|Hz|kHz|MHz|GHz|ms|us|\u00b5s|ns|ps|mm|kPa|bar|psi|rpm|Nm|kg|g|\u03a9|k\u03a9|M\u03a9|dB|dBV)\\b(?![\\w(-])', 'a space between number and unit: 5 V, 250 ms'],
  ['LT91', '\\d%(?!["\'\\w])', 'a space before percent: 30 %'],
  ['LT92', '\\d\u00b0C', 'a space before the degree Celsius: 105 \u00b0C'],
  ['LT95', '\\b\\d+(\\.\\d+)? ?(-|\u2013) ?\\d+(\\.\\d+)? ?(V|A|Hz|mm|\u00b0C|kPa|rpm)\\b', 'in prose a range uses "to" and repeats the unit: 9 V to 16 V'],
  ['LT96', '(?<=\\d ?)(VDC|VAC|Vdc|Vmax|Vmin)\\b', 'put the qualifier on the quantity: supply voltage 12 V (DC)'],
];

const caseless = id => { const n = +id.slice(2); return n >= 10 && n < 90; };
export const RULES = TABLE.map(([id, pat, instead]) => ({ id, re: new RegExp(pat, (caseless(id) ? 'gimu' : 'gmu')), instead }));

/** Every hit in one piece of plain text (already free of markup). `allow`: rule ids to skip. */
export function lintText(text, allow = []) {
  const out = [];
  for (const r of RULES) {
    if (allow.includes(r.id)) continue;
    r.re.lastIndex = 0;
    for (const m of String(text).matchAll(r.re)) out.push({ id: r.id, match: m[0].trim(), index: m.index, instead: r.instead });
  }
  return out;
}

const blank = s => s.replace(/[^\n]/g, ' ');
/** Markdown or HTML with everything that is not prose blanked out, line numbers kept (lint_copy.py's clean()). */
export function proseOf(text) {
  let t = String(text);
  t = t.replace(/<!--\s*lint:\s*off\s*-->[\s\S]*?(<!--\s*lint:\s*on\s*-->|$)/g, blank);
  t = t.replace(/```[\s\S]*?```/g, blank);
  t = t.replace(/<!--[\s\S]*?-->/g, blank);
  t = t.replace(/<(script|style|code|pre|kbd|samp)\b[\s\S]*?<\/\1>/gi, blank);
  t = t.replace(/`[^`\n]*`/g, blank);
  t = t.replace(/<[^>\n]*>/g, blank);
  t = t.replace(/\]\([^)\n]*\)/g, blank); // link targets
  t = t.replace(/&nbsp;|&#160;/g, ' ').replace(/&amp;/g, '&').replace(/&mdash;/g, '\u2014').replace(/&rarr;/g, '\u2192').replace(/&[a-z]+;|&#\d+;/g, ' ');
  return t;
}

/** Hits in a Markdown or HTML document, with 1-based line numbers. */
export function lintMarkdown(text, allow = []) {
  const out = [];
  proseOf(text).split('\n').forEach((line, i) => { for (const h of lintText(line, allow)) out.push({ ...h, line: i + 1 }); });
  return out;
}
export const lintHtml = lintMarkdown;

// the command line: node tools/voice/lint.mjs FILE_OR_FOLDER ...
import { fileURLToPath } from 'node:url';
if (process.argv[1] && fileURLToPath(import.meta.url) === (await import('node:path')).resolve(process.argv[1])) {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const files = [];
  const add = p => { const s = fs.statSync(p); if (s.isDirectory()) { for (const e of fs.readdirSync(p)) if (!/^(node_modules|\.git)$/.test(e)) add(path.join(p, e)); } else if (/\.(md|html?|txt)$/i.test(p)) files.push(p); };
  for (const a of process.argv.slice(2)) add(a);
  let n = 0;
  for (const f of files) for (const h of lintMarkdown(fs.readFileSync(f, 'utf8'))) { n++; console.log(`${f}:${h.line}: ${h.id} '${h.match}' -> ${h.instead}`); }
  console.log(`${n} hit(s), ${RULES.length} rules, ${files.length} file(s)`);
  process.exit(n ? 1 : 0);
}
