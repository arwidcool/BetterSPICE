// Signs the code the Mac app carries besides its own executables: the bundled ngspice (libngspice.dylib and its XSPICE
// code models lib/ngspice/*.cm). Each file gets the app's signing identity, the innermost files first. prepare-bundle.mjs
// runs this before Tauri builds the app, and Tauri signs bspice and the app afterwards, so the whole bundle is signed
// inside out with one identity.
//
// Why the app also has the disable-library-validation entitlement (src-tauri/macos.entitlements): the Mac build is
// signed ad hoc ("-"), and an ad-hoc signature has no Team ID. With the hardened runtime on, macOS loads only libraries
// with the process's Team ID, and "no Team ID" never matches, so signing the libraries ad hoc as well is not enough.
// With a Developer ID identity the Team IDs match and the entitlement can go.
//
//   node scripts/installer/mac-sign.mjs <folder> [identity]     (identity: $APPLE_SIGNING_IDENTITY, else the one in
//                                                                src-tauri/tauri.macos.conf.json, else "-")
import { readdirSync, readFileSync, openSync, readSync, closeSync, statSync } from 'node:fs';
import { join, dirname, relative, sep, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const MAC_CONF = join(root, 'src-tauri', 'tauri.macos.conf.json');

/// Extensions of code that ngspice loads: the library and its code models.
export const CODE_EXT = ['.dylib', '.cm', '.so'];
/// Mach-O magic numbers (32 and 64 bit, both byte orders) and the universal (fat) header.
const MAGIC = new Set([0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe, 0xcafebabe, 0xbebafeca]);

export function isMachO(file) {
  const b = Buffer.alloc(4);
  const fd = openSync(file, 'r');
  try {
    if (readSync(fd, b, 0, 4, 0) < 4) return false;
  } finally {
    closeSync(fd);
  }
  return MAGIC.has(b.readUInt32BE(0));
}

/// Every file below `dir` that needs a signature: a code extension, or a Mach-O file under any name.
export function nestedCode(dir) {
  const out = [];
  const walk = d => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile() && (CODE_EXT.some(x => e.name.toLowerCase().endsWith(x)) || isMachO(p))) out.push(p);
    }
  };
  walk(dir);
  return out;
}

/// Inside out: deeper files first, then by path, so a file is signed before anything in a folder above it.
export function insideOut(files, base) {
  const depth = f => relative(base, f).split(sep).length;
  return [...files].sort((a, b) => depth(b) - depth(a) || (a < b ? -1 : a > b ? 1 : 0));
}

/// The identity Tauri signs the app with: $APPLE_SIGNING_IDENTITY first (Tauri reads it too), then the config.
export function signingIdentity(env = process.env, conf = MAC_CONF) {
  if (env.APPLE_SIGNING_IDENTITY) return env.APPLE_SIGNING_IDENTITY;
  try {
    return JSON.parse(readFileSync(conf, 'utf8')).bundle?.macOS?.signingIdentity || '-';
  } catch {
    return '-';
  }
}

/// codesign arguments for one file. A real identity gets a secure timestamp (notarization needs it); ad hoc has none.
export function codesignArgs(file, identity) {
  return ['--force', '--sign', identity, '--options', 'runtime', identity === '-' ? '--timestamp=none' : '--timestamp', file];
}

/// The commands, in order.
export function signPlan(dir, identity) {
  return insideOut(nestedCode(dir), dir).map(f => codesignArgs(f, identity));
}

/// Signs and then checks every file. Throws with codesign's message on the first failure.
export function signAll(dir, identity = signingIdentity(), run = spawnSync) {
  const plan = signPlan(dir, identity);
  for (const args of plan) {
    const r = run('codesign', args, { encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`codesign ${args.join(' ')}: ${r.stderr || r.error}`);
    const v = run('codesign', ['--verify', '--strict', args[args.length - 1]], { encoding: 'utf8' });
    if (v.status !== 0) throw new Error(`codesign --verify ${args[args.length - 1]}: ${v.stderr || v.error}`);
  }
  return plan.length;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dir = process.argv[2];
  if (!dir || !statSync(dir, { throwIfNoEntry: false })?.isDirectory()) {
    console.error('usage: node scripts/installer/mac-sign.mjs <folder> [identity]');
    process.exit(2);
  }
  const id = process.argv[3] || signingIdentity();
  const n = signAll(dir, id);
  console.log(`[mac-sign] ${n} files in ${dir} signed with "${id}", inside out`);
}
