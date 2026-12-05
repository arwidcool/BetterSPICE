// Prepares what the installer ships besides the app (run by `tauri build --config src-tauri/tauri.bundle.json`):
// - bspice.exe (the CLI / MCP server) built in release and copied to src-tauri/binaries/bspice-<target triple>.exe,
//   which Tauri's externalBin installs next to betterspice.exe as bspice.exe;
// - checks that ngspice (vendor/ngspice/bin/ngspice.dll, scripts/fetch-ngspice.ps1) is there, since the bundle copies
//   that folder to <install>/vendor/ngspice/bin, where bs-ngspice finds it next to the exe, and drops the absolute
//   `codemodel` / `osdi` paths from its spinit;
// - on a Mac, signs that folder's libraries and code models with the app's identity (scripts/installer/mac-sign.mjs),
//   before Tauri signs bspice and the app, so the bundle is signed inside out;
// Stops the build with the reason when either is missing: an installer without them used to be built silently.
import { existsSync, mkdirSync, copyFileSync, statSync, readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { signAll } from './installer/mac-sign.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const fail = m => { console.error(`[prepare-bundle] ${m}`); process.exit(1); };

const dll = join(root, 'vendor', 'ngspice', 'bin', process.platform === 'win32' ? 'ngspice.dll' : process.platform === 'darwin' ? 'libngspice.dylib' : 'libngspice.so');
if (!existsSync(dll)) fail(`ngspice is missing (${dll}). Run scripts/fetch-ngspice.ps1 first; the installer bundles that folder.`);

// The bundled spinit names no folder: its `codemodel` and `osdi` lines hold absolute paths of the machine that unpacked
// or built ngspice (scripts/fetch-ngspice.ps1 before 1.1.0 wrote the checkout's path there), and ngspice loads code models
// from those paths at every start. They are dropped here, as the fetch and build scripts now do: bs-ngspice loads
// <library folder>/lib/ngspice/*.cm itself when spinit names none (codemodel_fallback).
const spinit = join(dirname(dll), 'share', 'ngspice', 'scripts', 'spinit');
if (existsSync(spinit)) {
  const lines = readFileSync(spinit, 'utf8').split(/(?<=\n)/);
  const kept = lines.filter(l => !/^\s*(codemodel|osdi)\s/i.test(l));
  if (kept.length !== lines.length) {
    writeFileSync(spinit, kept.join(''));
    console.log(`[prepare-bundle] ${spinit}: ${lines.length - kept.length} codemodel/osdi lines with absolute paths removed`);
  }
}

if (process.platform === 'darwin') {
  try {
    const n = signAll(dirname(dll));
    console.log(`[prepare-bundle] ${n} ngspice libraries and code models signed`);
  } catch (e) {
    fail(e.message);
  }
}

const triple = (() => {
  const r = spawnSync('rustc', ['-vV'], { encoding: 'utf8' });
  const m = /host:\s*(\S+)/.exec(r.stdout || '');
  if (!m) fail(`cannot read the target triple from rustc -vV: ${r.stderr || r.error}`);
  return m[1];
})();
console.log('[prepare-bundle] building bspice (release)...');
const b = spawnSync('cargo', ['build', '--release', '-p', 'bs-cli'], { cwd: root, stdio: 'inherit', shell: process.platform === 'win32' });
if (b.status !== 0) fail('cargo build -p bs-cli --release failed (see above).');
const target = process.env.CARGO_TARGET_DIR || join(root, 'target');
const exe = join(target, 'release', process.platform === 'win32' ? 'bspice.exe' : 'bspice');
if (!existsSync(exe)) fail(`built bspice not found at ${exe}`);
const out = join(root, 'src-tauri', 'binaries');
mkdirSync(out, { recursive: true });
const dest = join(out, `bspice-${triple}${process.platform === 'win32' ? '.exe' : ''}`);
copyFileSync(exe, dest);
console.log(`[prepare-bundle] ${dest} (${(statSync(dest).size / 1048576).toFixed(1)} MB), ngspice ${dll}`);
