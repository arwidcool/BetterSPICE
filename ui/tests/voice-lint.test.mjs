// V5 (1.0.0): the owner's word and pattern lint (tools/voice/lint.mjs, a copy of the ARS voice LINT.md rules) over every
// piece of user-facing text: the UI strings of ui/src, the pages the build and the web worker generate, the Rust messages
// (errors, diagnostics, CLI output, dialogs), README.md, docs/USER_GUIDE.md and the manual's sources (which also make the
// in-app guide). The bar is zero hits. A hit that is not prose (a code sample, the MCU language's own syntax, a pin or
// package name, a vendor title) is either taken out by the prose filter or listed in tools/voice/check.mjs with the reason.
// The manual build (tools/manual/build.mjs) refuses to build with a hit in its sources.
// Run: node --test ui/tests/voice-lint.test.mjs     See the hits: node tools/voice/check.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { lintText, lintMarkdown, RULES } from '../../tools/voice/lint.mjs';
import { uiTexts, pageTexts, rustTexts, docFiles } from '../../tools/voice/texts.mjs';
import { codeHits, docHits } from '../../tools/voice/check.mjs';

test('the lint knows its rules and finds what it should (guard against a blind lint)', () => {
  assert.ok(RULES.length >= 70, `${RULES.length} rules`);
  const ids = s => lintText(s).map(h => h.id);
  assert.deepEqual(ids('A robust, seamless solver!'), ['LT2', 'LT15', 'LT22']);
  assert.deepEqual(ids('It runs at 5V and 30%, from 0-5 V, at 85°C.'), ['LT90', 'LT91', 'LT92', 'LT95']);
  assert.deepEqual(ids('Press File \u2192 Open \u2014 then wait.'), ['LT1', 'LT4']);
  assert.deepEqual(ids('It is not only fast, ensuring results.'), ['LT70', 'LT80']);
  assert.deepEqual(ids('From sensors to software to support, in summary.'), ['LT75', 'LT81']);
  // not hits: units with a space, a != in code, a page in landscape, a quoted syntax example, a Foster fit, a test harness,
  // a package name, a real range with figures, "letters and underscores"
  assert.deepEqual(ids('5 V, 30 %, 85 \u00b0C, 1.2 V to 3.3 V, x != y, landscape page, print in landscape, "5V", Foster fit, the test harness, 5mm-LED, from 1 mV to 1 kV to 2 kV, letters and underscores'), []);
  assert.deepEqual(lintMarkdown('ok\n<!-- lint: off -->\nA robust thing!\n<!-- lint: on -->\n`5V` and ```\n5V\n```'), []);
  // the code-text filter: CSS and SVG attribute values are not prose, an aria-label is
  assert.deepEqual(codeHits([{ at: 'x.tsx:1', kind: 'attr', attr: 'width', s: '100%' }, { at: 'x.tsx:2', kind: 'template', s: '.a { width: 50%; color: red; }' }]), []);
  assert.equal(codeHits([{ at: 'x.tsx:3', kind: 'attr', attr: 'aria-label', s: 'A robust knob' }]).length, 1);
});

test('the UI strings of ui/src: zero lint hits', () => {
  const t = uiTexts();
  assert.ok(t.length > 50000, `${t.length} texts`);
  assert.deepEqual(codeHits(t), []);
});

test('the pages the build and the web worker generate: zero lint hits', () => {
  const t = pageTexts();
  assert.ok(t.length > 200, `${t.length} texts`);
  assert.ok(t.some(x => /third-party parts of the web app/.test(x.s)), 'the Notices page text is read');
  assert.deepEqual(codeHits(t), []);
});

test('the Rust messages (errors, diagnostics, CLI output, dialogs): zero lint hits', () => {
  const t = rustTexts();
  assert.ok(t.length > 20000, `${t.length} literals`);
  assert.ok(t.some(x => /Save before closing BetterSPICE/.test(x.s)), 'src-tauri is read');
  assert.ok(!t.some(x => /C:\/a\.bsc\\ncancel/.test(x.s) || x.s === 'C:/nowhere/q.txt'), 'test modules are left out');
  assert.deepEqual(codeHits(t), []);
});

test('README, the user guide and the manual sources (PDF manual and in-app guide): zero lint hits', () => {
  const files = docFiles();
  assert.ok(files.length > 25, `${files.length} files`);
  assert.deepEqual(docHits(files), []);
});

// V6 (1.0.0): the example circuits (name, description, canvas notes, sheet names, stand-in texts), the website's source
// pages (the design mockup, not in git: skipped in a checkout without it) and What's new, each at zero hits, with
// VOICE.md P3 (no semicolon in prose) on top of the lint. Allowed hits carry their reason in tools/voice/check.mjs.
import { exampleTexts, websiteFiles, whatsNewTexts } from '../../tools/voice/texts.mjs';
import { exampleHits, websiteHits, whatsNewHits } from '../../tools/voice/check.mjs';

test('the example circuits: zero lint hits and no semicolon in their text', () => {
  const t = exampleTexts();
  assert.ok(t.length > 6000, `${t.length} texts`);
  assert.ok(t.some(x => /\.graphics\[\d+\]\.text$/.test(x.at) && /^WHAT IT DOES/.test(x.s)), 'the canvas notes are read');
  assert.ok(!t.some(x => /\.probes\[|\.labels\[|\.parts\[\d+\]\.(id|p\.code)/.test(x.at)), 'signal names, labels and code are left out');
  assert.deepEqual(exampleHits(t), []);
  // the check is not blind: a semicolon and a glued unit in a note are caught
  assert.equal(exampleHits([{ at: 'examples/x/y.bsc .graphics[0].text', s: 'R1 halves 10V; R2 does not.' }]).length, 2);
});

test('the website source pages: zero lint hits and no semicolon in their prose', { skip: websiteFiles().length ? false : 'the design mockup is not in this checkout' }, () => {
  const f = websiteFiles();
  assert.ok(f.length >= 39, `${f.length} pages`);
  assert.deepEqual(websiteHits(f), []);
});

// The website check reads what search engines and AI assistants quote, not just the body (audit of 6 Dec 2026): a hype
// word in JSON-LD, an og:image:alt, a meta tag written content-first and a data-tip, a sentence-start "Moreover," inside
// a <p>, a generator artefact, a Title Case title, mixed apostrophes and a hyphen for a minus sign are all caught.
test('the website check is not blind (JSON-LD, meta, data-*, LT74 in HTML, page rules)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bs-voice-'));
  const f = path.join(dir, 'probe.html');
  fs.writeFileSync(f, [
    '<html><head><title>Free Circuit Simulator With Live View</title>',
    '<meta content="A groundbreaking tool" name="description">',
    '<meta property="og:image:alt" content="A robust editor">',
    '<script type="application/ld+json">{"@type":"FAQPage","mainEntity":[{"@type":"Question","name":"Is it fast?","acceptedAnswer":{"@type":"Answer","text":"Yes, a seamless run."}}]}</script>',
    '</head><body>',
    '<p>Moreover, it works.</p>',
    '<p>It runs. Overall, it scales.</p>',
    '<span data-tip="A cutting-edge knob">k</span>',
    '<p>See Manual 30.html.html for more. It doesn\'t stop, it isn’t slow. The rail is -12 V.</p>',
    '</body></html>'].join('\n'));
  try {
    const ids = websiteHits([f]).map(l => l.split(' ')[1]);
    for (const id of ['W2', 'LT74', 'W1', 'W3', 'W4']) assert.ok(ids.includes(id), `${id} caught: ${ids.join(',')}`);
    assert.equal(ids.filter(i => i === 'LT74').length, 2, 'LT74 at a line start and after a full stop');
    // groundbreaking (meta, content-first), robust (og:image:alt), seamless (JSON-LD), cutting-edge (data-tip)
    assert.ok(ids.filter(i => /^LT\d+$/.test(i) && i !== 'LT74').length >= 4, ids.join(','));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("What's new: zero lint hits and no semicolon", () => {
  const t = whatsNewTexts();
  assert.ok(t.length > 100, `${t.length} titles and texts`);
  assert.deepEqual(whatsNewHits(t), []);
  assert.equal(whatsNewHits([{ at: 'w:1', s: 'Honest estimates; robust runs' }]).length, 2);
});

// The code guide (CODEBASE.md) and the folder READMEs: every folder with source code has a README.md that names each of
// its files and subfolders (tools/codedocs/check.mjs), and their prose has zero lint hits and no semicolon. In the local
// repository the check needs the public mirror's rules (BS_MIRROR_RULES or `git config bspice.mirrorRules`) to leave out
// the files the mirror drops.
import { checkReadmes } from '../../tools/codedocs/check.mjs';
import { codeDocFiles, codeDocHits } from '../../tools/voice/check.mjs';

test('every source folder has a README.md that names each of its files and subfolders', () => {
  const { folders, problems, excludesKnown } = checkReadmes();
  assert.ok(folders.length > 150, `${folders.length} folders`);
  assert.deepEqual(problems, [], excludesKnown ? '' : 'no public-exclude.txt found: set BS_MIRROR_RULES or git config bspice.mirrorRules in the local repository');
});

test('CODEBASE.md and the folder READMEs: zero lint hits and no semicolon in their prose', () => {
  const f = codeDocFiles();
  assert.ok(f.some(x => /CODEBASE\.md$/.test(x)), 'CODEBASE.md is read');
  assert.ok(f.length > 150, `${f.length} files`);
  assert.deepEqual(codeDocHits(f), []);
});

// W4E (1.1.0): every other body of text a person or an agent reads, each at zero hits: the MCP tool list and the skill the app
// ships to agents, the setup texts of every platform (Windows NSIS, Model library setup, Linux package scripts, desktop entry,
// Tauri bundle, installer guide), the user documents of docs/ (all rules) and the reference documents of docs/ (the vague
// tails of rule LT63 only). The guard texts below show each rule reads: a vague tail is caught.
import { agentTexts, agentDocFiles, installerTexts, installerDocFiles, userDocFiles, refDocFiles } from '../../tools/voice/texts.mjs';
import { agentHits, installerHits, userDocHits, refDocHits } from '../../tools/voice/check.mjs';

test('vague tails ("says so", "does so", "doing so") are a lint hit (rule LT63)', () => {
  const ids = s => lintText(s).map(h => h.id);
  for (const s of ['The run says so.', 'Models say so in the library.', 'It does so at once.', 'Drop it, doing so.', 'It warned so.', 'Tell the user and say so.']) assert.deepEqual(ids(s), ['LT63'], s);
  // not a hit: "so" that is a real word after one of the verbs
  assert.deepEqual(ids('It runs so far, and the step shows so many points that it says so much.'), []);
});

test('the MCP tool list and the agent skill: zero lint hits', () => {
  const t = agentTexts();
  assert.ok(t.length > 300 && t.some(x => /^open_circuit$/.test(x.s)), `${t.length} texts of the tool list`);
  assert.ok(agentDocFiles().some(f => /SKILL\.md$/.test(f)), 'the skill is read');
  assert.deepEqual(agentHits(), []);
  assert.equal(codeHits([{ at: 'web/mcp-tools.json', kind: 'json', s: 'Opens the circuit and says so.', line: '' }]).length, 1);
});

test('the setup texts of every platform and the installer guide: zero lint hits', () => {
  const t = installerTexts();
  assert.ok(t.length > 300, `${t.length} setup texts`);
  assert.ok(t.some(x => /installer-hooks\.nsh/.test(x.at) && /Welcome to BetterSPICE/.test(x.s)), 'the Windows setup text is read');
  assert.ok(t.some(x => /model-library\.nsi/.test(x.at)), 'the Model library setup is read');
  assert.ok(t.some(x => /betterspice\.desktop/.test(x.at)), 'the desktop entry is read');
  assert.ok(t.some(x => /tauri\.conf\.json/.test(x.at)), 'the Tauri bundle text is read');
  assert.ok(installerDocFiles().length >= 3, 'the installer READMEs are read');
  assert.deepEqual(installerHits(), []);
});

test('the user documents of docs/ (all rules) and its reference documents (vague tails): zero hits', () => {
  const u = userDocFiles(), r = refDocFiles();
  assert.ok(u.length >= 8, `${u.length} user documents`);
  assert.ok(r.length >= 10, `${r.length} reference documents`);
  assert.ok(!r.some(f => /INSTALL\.md$|AGENT_API\.md$/.test(f)), 'a document is in one list only');
  assert.deepEqual(userDocHits(), []);
  assert.deepEqual(refDocHits(), []);
});
