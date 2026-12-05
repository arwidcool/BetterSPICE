// U1: the Mac bundle's ngspice loads under the hardened runtime. Runs on any system (no codesign needed):
//   node --test scripts/installer/mac-sign.test.mjs
// - every library and code model of the ngspice folder (as build-ngspice-macos.sh lays it out) is in the signing plan,
//   once, inside out, with the app's identity;
// - the app keeps the hardened runtime and has the disable-library-validation entitlement (needed while it is signed
//   ad hoc: an ad-hoc signature has no Team ID, so library validation refuses every library that is not Apple's);
// - prepare-bundle.mjs signs them on a Mac, and it runs before Tauri signs the app.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { nestedCode, signPlan, signAll, signingIdentity, codesignArgs, MAC_CONF } from './mac-sign.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const MACHO64 = Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0x0c, 0x00, 0x00, 0x01]);
const CMS = ['analog', 'digital', 'spice2poly', 'table', 'xtradev', 'xtraevt'];

/// A folder laid out like build-ngspice-macos.sh's output.
function fakeNgspice() {
  const d = mkdtempSync(join(tmpdir(), 'mac-sign-'));
  writeFileSync(join(d, 'libngspice.dylib'), MACHO64);
  mkdirSync(join(d, 'lib', 'ngspice'), { recursive: true });
  for (const c of CMS) writeFileSync(join(d, 'lib', 'ngspice', `${c}.cm`), MACHO64);
  mkdirSync(join(d, 'share', 'ngspice', 'scripts'), { recursive: true });
  writeFileSync(join(d, 'share', 'ngspice', 'scripts', 'spinit'), 'set ngbehavior=ps\n');
  writeFileSync(join(d, 'VERSION.txt'), 'ngspice-47\n');
  writeFileSync(join(d, '.built-47-0123456789abcdef'), '');
  // a Mach-O file under a name with no code extension is signed too
  writeFileSync(join(d, 'lib', 'ngspice', 'helper'), MACHO64);
  return d;
}

test('every library and code model is in the signing plan, once, inside out', () => {
  const d = fakeNgspice();
  try {
    const plan = signPlan(d, '-');
    const files = plan.map(a => relative(d, a[a.length - 1]).split(sep).join('/'));
    const want = ['libngspice.dylib', 'lib/ngspice/helper', ...CMS.map(c => `lib/ngspice/${c}.cm`)];
    assert.deepEqual([...files].sort(), [...want].sort());
    assert.equal(new Set(files).size, files.length, 'a file is signed twice');
    // inside out: nothing is signed before a file in a folder below it
    for (let i = 0; i < files.length; i++)
      for (let j = i + 1; j < files.length; j++) {
        const outer = dirname(files[i]);
        assert.ok(!(dirname(files[j]) !== outer && (outer === '.' || dirname(files[j]).startsWith(outer + '/'))), `${files[i]} is signed before ${files[j]}, which lies below it`);
      }
    assert.equal(files[files.length - 1], 'libngspice.dylib', 'the library is signed after its code models');
    for (const a of plan) assert.deepEqual(a.slice(0, 3), ['--force', '--sign', '-']);
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test('signAll runs codesign on each file in plan order and checks each one', () => {
  const d = fakeNgspice();
  try {
    const calls = [];
    const n = signAll(d, 'Developer ID Application: Test (TEAM123456)', (cmd, args) => (calls.push([cmd, ...args]), { status: 0 }));
    assert.equal(n, CMS.length + 2);
    assert.equal(calls.length, 2 * n);
    const plan = signPlan(d, 'Developer ID Application: Test (TEAM123456)');
    plan.forEach((args, i) => {
      assert.deepEqual(calls[2 * i], ['codesign', ...args]);
      assert.deepEqual(calls[2 * i + 1], ['codesign', '--verify', '--strict', args[args.length - 1]]);
    });
    assert.throws(() => signAll(d, '-', () => ({ status: 1, stderr: 'no identity' })), /no identity/);
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test('the identity is the one Tauri signs the app with; a real one gets a timestamp', () => {
  const conf = JSON.parse(readFileSync(MAC_CONF, 'utf8'));
  assert.equal(signingIdentity({}), conf.bundle.macOS.signingIdentity);
  assert.equal(signingIdentity({ APPLE_SIGNING_IDENTITY: 'Developer ID Application: X (T)' }), 'Developer ID Application: X (T)');
  assert.ok(codesignArgs('f', '-').includes('--timestamp=none'));
  assert.ok(codesignArgs('f', 'Developer ID Application: X (T)').includes('--timestamp'));
});

test('the app keeps the hardened runtime and may load the bundled libraries', () => {
  const mac = JSON.parse(readFileSync(MAC_CONF, 'utf8')).bundle.macOS;
  assert.equal(mac.hardenedRuntime, true, 'hardenedRuntime must stay on');
  assert.ok(mac.entitlements, 'tauri.macos.conf.json names no entitlements file');
  const ent = join(root, 'src-tauri', mac.entitlements);
  assert.ok(existsSync(ent), `${ent} is missing`);
  const xml = readFileSync(ent, 'utf8');
  if (mac.signingIdentity === '-' || !mac.signingIdentity) {
    // ad hoc: no Team ID, so library validation must be off for ngspice to load
    assert.match(xml, /<key>com\.apple\.security\.cs\.disable-library-validation<\/key>\s*<true\/>/);
  }
  // nothing else is loosened
  const keys = [...xml.matchAll(/<key>([^<]+)<\/key>/g)].map(m => m[1]);
  assert.deepEqual(keys, ['com.apple.security.cs.disable-library-validation']);
});

test('prepare-bundle signs the ngspice folder on a Mac, before Tauri signs the app', () => {
  const prep = readFileSync(join(root, 'scripts', 'prepare-bundle.mjs'), 'utf8');
  assert.match(prep, /import \{ signAll \} from '\.\/installer\/mac-sign\.mjs'/);
  assert.match(prep, /process\.platform === 'darwin'[\s\S]{0,80}signAll\(dirname\(dll\)\)/);
  const bundle = JSON.parse(readFileSync(join(root, 'src-tauri', 'tauri.bundle.json'), 'utf8'));
  assert.match(bundle.build.beforeBuildCommand.script, /prepare-bundle\.mjs/, 'prepare-bundle must run as the before-build command');
  assert.equal(bundle.bundle.resources['../vendor/ngspice/bin/'], 'vendor/ngspice/bin/', 'the signed folder is the one the bundle ships');
});

test('the code models land where the signing plan looks (build-ngspice-macos.sh)', () => {
  const sh = readFileSync(join(root, 'scripts', 'installer', 'build-ngspice-macos.sh'), 'utf8');
  assert.match(sh, /cp -L "\$P\/lib\/libngspice\.dylib" "\$DEST\/libngspice\.dylib"/);
  assert.match(sh, /cp "\$P"\/lib\/ngspice\/\*\.cm "\$DEST\/lib\/ngspice\/"/);
  // a real ngspice folder, when this checkout has one: every library and code model is found
  const real = join(root, 'vendor', 'ngspice', 'bin');
  if (existsSync(real)) {
    const found = new Set(nestedCode(real));
    const walk = d => {
      for (const e of readdirSync(d, { withFileTypes: true })) {
        const p = join(d, e.name);
        if (e.isDirectory()) walk(p);
        else if (/\.(dylib|cm|so)$/i.test(e.name)) assert.ok(found.has(p), `${p} is not in the signing plan`);
      }
    };
    walk(real);
  }
});

