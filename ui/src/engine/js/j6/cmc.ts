// cmc characterised from datasheet curves: crates/bs-engine/src/devices/ext/cmc_curve.rs, line for line (docs/COMMON_MODE_CHOKE.md).
// The common-mode table zcm (rows [f, |Z|] or [f, |Z|, R, X]), the differential table zdm and the inductance against DC
// current lidc are fitted to a passive network when the part is built: per winding Rdc, then the differential network Zo
// (Foster cells, each R || L || C), then an ideal 1:1 onto the common node M, whose network Zm hangs to ground; a
// differential-only network Zd (node vd) carries i1 - i2 where the differential curve rises above 0.8 of the common-mode
// one. Magnitudes alone get the minimum phase from Bode's gain-phase relation. The cells are fitted by Levenberg-Marquardt
// on log |Z| and the phase in the log of each element, one cell at a time, then shaken by the same deterministic
// generator and polished. lidc gives the first Zm cell's inductor the knee law L(i) = Ls + (L0 - Ls) (1 + (i / I0)^n)^(-(n + 1) / n)
// as a flux of its own current.
// The Rust fit uses correctly rounded exp / ln / atan2 / hypot / pow (crate::math::CrMath); this one the engine's Math
// functions, which agree to an ulp or so, so the cells agree with the WASM engine's to the fit's own round-off.
import type { BscPart } from '../../types';
import { Dev, nv, stG, at, row, ag0, type Ctx, type LteRec, type ParamSpec } from '../devices';
import { partNum } from '../../format';
import { num } from '../j1/common';
import { Cap2 } from '../j1/common';
import { Coil, State } from './common-f';

const PI = Math.PI;
/** Is a curve entered on this part (the part then runs as the fitted network)? */
export function hasCurve(p: BscPart): boolean { const v = p.p?.zcm; return Array.isArray(v) && v.length > 0; }

type Cx = [number, number];
const cadd = (a: Cx, b: Cx): Cx => [a[0] + b[0], a[1] + b[1]];
const cinv = (a: Cx): Cx => { const d = a[0] * a[0] + a[1] * a[1]; return [a[0] / d, -a[1] / d]; };
const cabs = (a: Cx) => Math.hypot(a[0], a[1]);
const carg = (a: Cx) => Math.atan2(a[1], a[0]);
const clampv = (x: number, lo: number, hi: number) => Math.min(Math.max(x, lo), hi);
/** f64::clamp */
const clamp = (x: number, lo: number, hi: number) => (x < lo ? lo : x > hi ? hi : x);

export interface Curve { f: number[]; z: number[]; r: number[]; x: number[] }
const hasPhase = (c: Curve) => c.r.every((r, i) => Number.isFinite(r) && Number.isFinite(c.x[i]));

/** cmc_curve.rs num: a number or a value text (params.rs parse_value) */
function cnum(v: unknown): number | undefined {
  if (typeof v === 'number') return v;
  if (typeof v === 'string') { const x = partNum(v, NaN); return Number.isNaN(x) ? undefined : x; }
  return undefined;
}

/** cmc_curve.rs parse_curve: the table validated, every refusal says what to change */
export function parseCurve(rows: unknown, name: string): Curve | string {
  if (!Array.isArray(rows)) return `${name} must be a list of rows [frequency Hz, |Z| ohm] or [f, |Z|, R, X]`;
  if (rows.length < 5) return `${name} has ${rows.length} points. At least 5 are needed (a datasheet curve read at 8 to 20 frequencies fits well)`;
  const f: number[] = [], z: number[] = [], r: number[] = [], x: number[] = [];
  for (let k = 0; k < rows.length; k++) {
    const c = rows[k];
    if (!Array.isArray(c) || (c.length !== 2 && c.length !== 4)) return `${name} row ${k + 1}: expected [f, |Z|] or [f, |Z|, R, X]`;
    const vals = c.map(v => (v === null ? NaN : cnum(v)));
    if (vals.some(v => v === undefined)) return `${name} row ${k + 1} holds something that is not a number`;
    const vv = vals as number[], fk = vv[0], zk = vv[1];
    if (!(Number.isFinite(fk) && fk > 0)) return `${name} row ${k + 1}: frequency ${fk} must be above 0 Hz`;
    if (!(Number.isFinite(zk) && zk > 0)) return `${name} row ${k + 1}: |Z| = ${zk} must be above 0 ohm (a log scale cannot hold 0 or a negative value)`;
    if (f.length && fk <= f[f.length - 1]) return `${name} row ${k + 1}: frequency ${fk} Hz does not rise above the row before (${f[f.length - 1]} Hz). Sort the table and remove duplicates`;
    f.push(fk); z.push(zk);
    if (vv.length === 4) {
      const rk = vv[2], xk = vv[3];
      if (Number.isFinite(rk) && Number.isFinite(xk)) {
        const h = Math.hypot(rk, xk);
        if (rk < 0) return `${name} row ${k + 1}: R = ${rk} is negative. A passive choke has R >= 0`;
        if (h < 0.5 * zk || h > 2 * zk) return `${name} row ${k + 1}: R and X (|Z| = ${h.toExponential(4)}) do not match |Z| = ${zk.toExponential(4)}`;
      }
      r.push(rk); x.push(xk);
    } else { r.push(NaN); x.push(NaN); }
  }
  if (f[f.length - 1] < 10 * f[0]) return `${name} spans ${f[0].toExponential(3)} Hz to ${f[f.length - 1].toExponential(3)} Hz. It needs at least one decade`;
  return { f, z, r, x };
}

/** cmc_curve.rs min_phase: the phase of the minimum-phase impedance with magnitude z, Bode's gain-phase relation */
export function minPhase(f: number[], z: number[]): number[] {
  const u = f.map(x => Math.log(2 * PI * x)), m = z.map(x => Math.log(x)), n = u.length;
  const seg: [number, number, number][] = [];
  for (let j = 0; j < n - 1; j++) seg.push([u[j], u[j + 1], clamp((m[j + 1] - m[j]) / (u[j + 1] - u[j]), -1.5, 1.5)]);
  const lo = clamp(seg[0][2], -1, 1), hi = clamp(seg[n - 2][2], -1, 1);
  seg.unshift([u[0] - 14, u[0], lo]);
  seg.push([u[n - 1], u[n - 1] + 14, hi]);
  const lncoth = (v: number) => { const a = Math.max(Math.tanh(Math.abs(v) / 2), 1e-300); return -Math.log(a); };
  const part = (lo2: number, hi2: number) => {
    const p = Math.min(Math.abs(lo2), Math.abs(hi2)), q = Math.max(Math.abs(lo2), Math.abs(hi2));
    if (q - p < 1e-14) return 0;
    let acc = 0, prev = p;
    const steps = 200;
    for (let k = 1; k <= steps; k++) {
      const nxt = p === 0 ? q * Math.pow(k / steps, 3) : p + (q - p) * k / steps;
      const mid = 0.5 * (prev + nxt);
      acc += lncoth(mid) * (nxt - prev);
      prev = nxt;
    }
    return acc;
  };
  const integ = (a: number, b: number) => (a < 0 && b > 0 ? part(a, 0) + part(0, b) : part(a, b));
  return u.map(u0 => { let s = 0; for (const [a, b, sl] of seg) s += sl === 0 ? 0 : sl * integ(a - u0, b - u0) / PI; return s; });
}

export interface Cell { r: number; l: number; c: number }
/** Y = 1/R + 1/(jwL) + jwC */
const cellZ = (c: Cell, w: number): Cx => cinv([1 / c.r, w * c.c - 1 / (w * c.l)]);
function netZ(base: (w: number) => Cx, factor: number, cells: Cell[], w: number): Cx {
  let z = base(w);
  for (const c of cells) { const zc = cellZ(c, w); z = cadd(z, [zc[0] * factor, zc[1] * factor]); }
  return z;
}
export interface Fit { cells: Cell[]; rmsDb: number; maxDb: number; phaseRmsDeg: number; minPhase: boolean }
/** a cell from (ln L, ln R, ln C) */
function cellsFrom(p: number[]): Cell[] {
  const out: Cell[] = [];
  for (let k = 0; k < p.length; k += 3) out.push({ l: Math.exp(clampv(p[k], -34, 7)), c: Math.exp(clampv(p[k + 2], -42, -6)), r: Math.exp(clampv(p[k + 1], -7, 21)) });
  return out;
}
const cost = (r: number[]) => { let s = 0; for (const x of r) s += x * x; return s; };

/** cmc_curve.rs solve: Gaussian elimination with partial pivoting (small systems) */
function solve(a: number[], b: number[], n: number): number[] | null {
  const x = b.slice();
  for (let c = 0; c < n; c++) {
    // Iterator::max_by: the last of equal maxima
    let piv = c;
    for (let i = c + 1; i < n; i++) if (Math.abs(a[i * n + c]) >= Math.abs(a[piv * n + c])) piv = i;
    if (Math.abs(a[piv * n + c]) < 1e-300) return null;
    if (piv !== c) {
      for (let k = 0; k < n; k++) { const t = a[c * n + k]; a[c * n + k] = a[piv * n + k]; a[piv * n + k] = t; }
      const t = x[c]; x[c] = x[piv]; x[piv] = t;
    }
    for (let r = c + 1; r < n; r++) {
      const f = a[r * n + c] / a[c * n + c];
      for (let k = c; k < n; k++) a[r * n + k] -= f * a[c * n + k];
      x[r] -= f * x[c];
    }
  }
  for (let c = n - 1; c >= 0; c--) {
    let s = x[c];
    for (let k = c + 1; k < n; k++) s -= a[c * n + k] * x[k];
    x[c] = s / a[c * n + c];
    if (!Number.isFinite(x[c])) return null;
  }
  return x;
}

/** cmc_curve.rs lm: Levenberg-Marquardt on the log of every element; the cost at the end, p updated in place */
function lm(p: number[], resid: (p: number[]) => number[], iters: number): number {
  let lambda = 1e-2;
  let r = resid(p), c = cost(r);
  for (let it = 0; it < iters; it++) {
    const n = p.length, m = r.length, jac = new Array<number>(m * n).fill(0);
    for (let j = 0; j < n; j++) {
      const h = 1e-6, q = p.slice();
      q[j] += h;
      const rq = resid(q);
      for (let i = 0; i < m; i++) jac[i * n + j] = (rq[i] - r[i]) / h;
    }
    const a = new Array<number>(n * n).fill(0), g = new Array<number>(n).fill(0);
    for (let i = 0; i < m; i++) for (let j = 0; j < n; j++) {
      g[j] -= jac[i * n + j] * r[i];
      for (let l = 0; l < n; l++) a[j * n + l] += jac[i * n + j] * jac[i * n + l];
    }
    let improved = false;
    for (let s = 0; s < 14; s++) {
      const aa = a.slice();
      for (let j = 0; j < n; j++) aa[j * n + j] += lambda * Math.max(a[j * n + j], 1e-12);
      const d = solve(aa, g, n);
      if (!d) { lambda *= 10; continue; }
      const q = p.map((x, k) => x + clamp(d[k], -2, 2));
      const rq = resid(q), cq = cost(rq);
      if (cq < c) {
        const gain = c - cq;
        for (let k = 0; k < n; k++) p[k] = q[k];
        r = rq; c = cq;
        lambda = Math.max(lambda * 0.3, 1e-9);
        improved = true;
        if (gain < 1e-10 * (1 + c)) return c;
        break;
      }
      lambda *= 10;
    }
    if (!improved) break;
  }
  return c;
}
const wrap = (dp: number) => { while (dp > PI) dp -= 2 * PI; while (dp < -PI) dp += 2 * PI; return dp; };
const tzOf = (c: Curve) => c.f.map((_, i) => (Number.isFinite(c.r[i]) && Number.isFinite(c.x[i]) ? Math.hypot(c.r[i], c.x[i]) : c.z[i]));

/** u64 xorshift of the polish (seed 0x9E3779B97F4A7C15): values in [-0.5, 0.5) */
function xorshift() {
  const M = (1n << 64n) - 1n;
  let seed = 0x9E3779B97F4A7C15n;
  return () => {
    seed ^= (seed << 13n) & M;
    seed ^= seed >> 7n;
    seed ^= (seed << 17n) & M;
    return Number(seed >> 11n) / 2 ** 53 - 0.5;
  };
}

/** cmc_curve.rs fit_cells: factor * Foster(cells) in series with base fitted to the target, a cell at a time, then shaken */
function fitCells(target: Curve, phase: number[], base: (w: number) => Cx, factor: number, beta: number, maxCells: number, oc: Curve, oph: number[]): Fit {
  const w = target.f.map(f => 2 * PI * f), tz = tzOf(target), N = w.length;
  const lnTz = tz.map(x => Math.log(x));
  const resid = (p: number[]) => {
    const cells = cellsFrom(p), out: number[] = [];
    for (let i = 0; i < N; i++) {
      const z = netZ(base, factor, cells, w[i]);
      out.push(Math.log(cabs(z)) - lnTz[i]);
      out.push(beta * wrap(carg(z) - phase[i]));
    }
    return out;
  };
  const dbRms = (r: number[]) => { let s = 0; for (let i = 0; i < N; i++) { const x = 8.685889638 * r[2 * i]; s += x * x; } return Math.sqrt(s / N); };
  let p: number[] = [], bestCost = Infinity;
  for (let k = 0; k < maxCells; k++) {
    let spots: number[];
    if (k === 0) {
      let idx: number[] = [];
      for (let i = 1; i < N - 1; i++) if (tz[i] >= tz[i - 1] && tz[i] >= tz[i + 1]) idx.push(i);
      idx = stableSort(idx, (a, b) => tz[b] - tz[a]);
      idx = idx.slice(0, 3);
      if (!idx.length) { let mi = 0; for (let i = 1; i < N; i++) if (tz[i] >= tz[mi]) mi = i; idx.push(mi); }
      spots = idx;
    } else {
      const r = resid(p);
      let idx = Array.from({ length: N }, (_, i) => i);
      idx = stableSort(idx, (a, b) => Math.abs(r[2 * b]) - Math.abs(r[2 * a]));
      spots = idx.slice(0, 5);
    }
    spots = spots.filter((v, i) => i === 0 || v !== spots[i - 1]);
    let rb: [number[], number] | null = null;
    for (const i of spots) {
      for (const [lk, rk] of [[1, 1], [0.3, 1], [1, 0.4]]) {
        const l0 = k === 0 ? Math.max(tz[0] / w[0], 1e-12) * lk : Math.max(0.5 * tz[i] / w[i], 1e-12) * lk;
        const r0 = Math.max(tz[i] * rk, 1);
        const c0 = Math.max(1 / (w[i] * w[i] * l0), 1e-18);
        const q = [...p, Math.log(l0), Math.log(r0), Math.log(c0)];
        const c = lm(q, resid, 40);
        if (rb === null || c < rb[1]) rb = [q, c];
      }
    }
    const q = rb![0];
    const c = lm(q, resid, 150);
    if (c < bestCost * 0.97 || k === 0) { bestCost = c; p = q; } else break;
    if (dbRms(resid(p)) < 0.6) break;
  }
  const rnd = xorshift();
  let cur = lm(p.slice(), resid, 1);
  for (let t = 0; t < 24; t++) {
    const amp = t < 12 ? 0.35 : 0.9;
    const q = p.map(x => x + amp * rnd() * 2);
    const c = lm(q, resid, 80);
    if (c < cur * 0.98) { cur = c; p = q; }
  }
  const cells = cellsFrom(p);
  const db: number[] = [], ph: number[] = [];
  for (let i = 0; i < oc.f.length; i++) {
    const z = netZ(base, factor, cells, 2 * PI * oc.f[i]);
    const tzi = Number.isFinite(oc.r[i]) && Number.isFinite(oc.x[i]) ? Math.hypot(oc.r[i], oc.x[i]) : oc.z[i];
    db.push(8.685889638 * (Math.log(cabs(z)) - Math.log(tzi)));
    ph.push(wrap(carg(z) - oph[i]) * 180 / PI);
  }
  return { cells, rmsDb: Math.sqrt(db.reduce((a, x) => a + x * x, 0) / db.length), maxDb: db.reduce((a, x) => Math.max(a, Math.abs(x)), 0), phaseRmsDeg: Math.sqrt(ph.reduce((a, x) => a + x * x, 0) / ph.length), minPhase: false };
}
/** slice::sort_by (stable) */
function stableSort(a: number[], cmp: (x: number, y: number) => number) { return a.map((v, i) => [v, i]).sort((x, y) => cmp(x[0], y[0]) || x[1] - y[1]).map(x => x[0]); }

/** Impedance of one winding in differential mode: Rdc + Zo + 2 Zd */
function dmZ(rdc: number, zo: Cell[], zd: Cell[], w: number): Cx {
  let z: Cx = [rdc, 0];
  for (const c of zo) z = cadd(z, cellZ(c, w));
  for (const c of zd) { const zc = cellZ(c, w); z = cadd(z, [2 * zc[0], 2 * zc[1]]); }
  return z;
}
function dmStats(oc: Curve, oph: number[], rdc: number, zo: Cell[], zd: Cell[]): [number, number, number] {
  const db: number[] = [], ph: number[] = [];
  for (let i = 0; i < oc.f.length; i++) {
    const z = dmZ(rdc, zo, zd, 2 * PI * oc.f[i]);
    const tzi = Number.isFinite(oc.r[i]) && Number.isFinite(oc.x[i]) ? Math.hypot(oc.r[i], oc.x[i]) : oc.z[i];
    db.push(8.685889638 * (Math.log(cabs(z)) - Math.log(tzi)));
    ph.push(wrap(carg(z) - oph[i]) * 180 / PI);
  }
  const n = db.length;
  return [Math.sqrt(db.reduce((a, x) => a + x * x, 0) / n), db.reduce((a, x) => Math.max(a, Math.abs(x)), 0), Math.sqrt(ph.reduce((a, x) => a + x * x, 0) / n)];
}
/** cmc_curve.rs joint_polish: Zo and Zd refitted together to the whole differential target */
function jointPolish(target: Curve, phase: number[], beta: number, rdc: number, zo: Cell[], zd: Cell[]): [Cell[], Cell[]] | null {
  const nz = zo.length, w = target.f.map(f => 2 * PI * f), tz = tzOf(target);
  const lim = w.map(wi => cabs(dmZ(rdc, zo, [], wi)));
  const unpack = (p: number[]): [Cell[], Cell[]] => {
    const a: Cell[] = [];
    for (let k = 0; k < 2 * nz; k += 2) a.push({ l: Math.exp(clampv(p[k], -34, 7)), r: Math.exp(clampv(p[k + 1], -7, 21)), c: 1e-19 });
    return [a, cellsFrom(p.slice(2 * nz))];
  };
  const resid = (p: number[]) => {
    const [a, d] = unpack(p), out: number[] = [];
    for (let i = 0; i < w.length; i++) {
      out.push(4 * Math.max(Math.log(cabs(dmZ(rdc, a, [], w[i])) / lim[i]), 0));
      const z = dmZ(rdc, a, d, w[i]);
      out.push(Math.log(cabs(z)) - Math.log(tz[i]));
      out.push(beta * wrap(carg(z) - phase[i]));
    }
    return out;
  };
  const p: number[] = [...zo.flatMap(c => [Math.log(c.l), Math.log(c.r)]), ...zd.flatMap(c => [Math.log(c.l), Math.log(c.r), Math.log(c.c)])];
  const c0 = cost(resid(p)), c1 = lm(p, resid, 250);
  if (!(c1 < 0.97 * c0)) return null;
  const [a, d] = unpack(p);
  if (w.some((wi, i) => cabs(dmZ(rdc, a, [], wi)) > 1.05 * lim[i])) return null;
  return [a, d];
}
/** cmc_curve.rs densify: the table on a denser grid (at least per_decade points per decade, the entered points kept) */
function densify(c: Curve, perDecade: number): Curve {
  const f0 = c.f[0], f1 = c.f[c.f.length - 1];
  const n = Math.max(Math.ceil(Math.log10(f1 / f0) * perDecade), 1);
  const fs = c.f.slice();
  for (let k = 0; k <= n; k++) { const f = f0 * Math.pow(f1 / f0, k / n); if (!c.f.some(x => Math.abs(x / f - 1) < 0.02)) fs.push(f); }
  fs.sort((a, b) => a - b);
  const has = hasPhase(c), ph = has ? c.r.map((r, i) => Math.atan2(c.x[i], r)) : [];
  const atv = (v: number[], f: number, log: boolean) => {
    let j = 0; while (j < c.f.length && c.f[j] < f) j++;
    j = clamp(j, 1, c.f.length - 1);
    const a = c.f[j - 1], b = c.f[j], t = clamp(Math.log(f / a) / Math.log(b / a), 0, 1);
    return log ? Math.exp(Math.log(v[j - 1]) * (1 - t) + Math.log(v[j]) * t) : v[j - 1] * (1 - t) + v[j] * t;
  };
  const z: number[] = [], r: number[] = [], x: number[] = [];
  for (const f of fs) {
    const zi = atv(c.z, f, true);
    z.push(zi);
    if (has) { const p = atv(ph, f, false); r.push(zi * Math.cos(p)); x.push(zi * Math.sin(p)); } else { r.push(NaN); x.push(NaN); }
  }
  return { f: fs, z, r, x };
}

/** cmc_curve.rs LiCurve: inductance against DC current, the knee law of the core */
export class LiCurve {
  constructor(public l0: number, public ls: number, public i0: number, public n: number, public rmsPct = 0) {}
  lOf(i: number) { const x = Math.abs(i / this.i0); return this.ls + (this.l0 - this.ls) * Math.pow(1 + Math.pow(x, this.n), -(this.n + 1) / this.n); }
  /** flux linkage of a current i and the incremental inductance */
  lambda(i: number): [number, number] {
    const x = i / this.i0, q = 1 + Math.pow(Math.abs(x), this.n);
    const q1n = Math.pow(q, 1 / this.n), qdl = Math.pow(q, -(this.n + 1) / this.n);
    return [this.ls * i + (this.l0 - this.ls) * this.i0 * x / q1n, this.ls + (this.l0 - this.ls) * qdl];
  }
  clone() { return new LiCurve(this.l0, this.ls, this.i0, this.n, this.rmsPct); }
}
/** the curve as the common-mode branch sees it (both windings' current: the current scale doubles) */
const perBranch = (l: LiCurve) => new LiCurve(l.l0, l.ls, 2 * l.i0, l.n, l.rmsPct);
export function fitLi(rows: unknown): LiCurve | string {
  if (!Array.isArray(rows)) return 'lidc must be a list of rows [current A, inductance H]';
  if (rows.length < 4) return `lidc has ${rows.length} points. At least 4 are needed`;
  const pts: [number, number][] = [];
  for (let k = 0; k < rows.length; k++) {
    const c = rows[k];
    if (!Array.isArray(c) || c.length !== 2) return `lidc row ${k + 1}: expected [current, inductance]`;
    const i = cnum(c[0]), l = cnum(c[1]);
    if (i === undefined || l === undefined) return `lidc row ${k + 1} holds something that is not a number`;
    if (!(Number.isFinite(i) && i >= 0) || !(Number.isFinite(l) && l > 0)) return `lidc row ${k + 1}: current must be >= 0 and inductance above 0`;
    if (pts.length && i <= pts[pts.length - 1][0]) return `lidc row ${k + 1}: current ${i} A does not rise above the row before`;
    pts.push([i, l]);
  }
  const l0 = pts[0][1], lmin = pts.reduce((a, p) => Math.min(a, p[1]), Infinity), imax = pts[pts.length - 1][0];
  const err = (c: LiCurve) => Math.sqrt(pts.reduce((a, [i, l]) => a + Math.pow(Math.log(c.lOf(i) / l), 2), 0) / pts.length);
  let best = new LiCurve(l0, lmin * 0.5, imax / 2, 4), be = Infinity;
  for (const n of [1.5, 2, 3, 4, 6, 8, 12]) {
    for (let k = 0; k < 60; k++) {
      const b0 = Math.max(Math.max(pts[0][0], imax * 1e-3), 1e-6);
      const i0 = b0 * Math.pow(imax * 20 / b0, k / 59);
      for (const lsf of [0.02, 0.05, 0.1, 0.2, 0.35, 0.5, 0.7, 0.9]) {
        const c = new LiCurve(l0, Math.min(l0 * lsf, lmin * 0.999), i0, n), e = err(c);
        if (e < be) { be = e; best = c; }
      }
    }
  }
  let step = 0.2;
  for (let r = 0; r < 80; r++) {
    let moved = false;
    for (let which = 0; which < 3; which++) for (const dir of [1, -1]) {
      const c = best.clone();
      if (which === 0) c.i0 *= Math.exp(dir * step);
      else if (which === 1) c.n = clamp(c.n * Math.exp(dir * step), 1, 20);
      else c.ls = Math.max(Math.min(c.ls * Math.exp(dir * step), lmin * 0.999), l0 * 1e-3);
      const e = err(c);
      if (e < be) { be = e; best = c; moved = true; }
    }
    if (!moved) { step *= 0.6; if (step < 1e-4) break; }
  }
  best.rmsPct = 100 * Math.sqrt(pts.reduce((a, [i, l]) => a + Math.pow((best.lOf(i) - l) / l, 2), 0) / pts.length);
  return best;
}

export interface CmcModel { rdc: number; zo: Cell[]; llk: number; zm: Cell[]; zd: Cell[]; li: LiCurve | null; cmFit: Fit; dmFit: Fit | null }
/** cmc_curve.rs model_of: everything fitted from the part's parameters (a text: the refusal) */
export function modelOf(p: BscPart): CmcModel | string {
  const rdc = Math.max(num(p, 'dcr', 0.05), 1e-6);
  const cm = parseCurve(p.p?.zcm, 'zcm');
  if (typeof cm === 'string') return cm;
  let dm: Curve | null = null;
  const zdmv = p.p?.zdm;
  if (Array.isArray(zdmv) && zdmv.length) { const d = parseCurve(zdmv, 'zdm'); if (typeof d === 'string') return d; dm = d; }
  let zo: Cell[] = [], llk = 0, dmFit: Fit | null = null, zd: Cell[] = [];
  if (dm) {
    const half: Curve = { f: dm.f.slice(), z: dm.z.map(z => z / 2), r: dm.r.map(r => r / 2), x: dm.x.map(x => x / 2) };
    const clipped: Curve = { f: half.f.slice(), z: half.z.slice(), r: half.r.slice(), x: half.x.slice() };
    for (let i = 0; i < clipped.f.length; i++) {
      const f = clipped.f[i];
      if (f < cm.f[0] || f > cm.f[cm.f.length - 1]) continue;
      let j = 0; while (j < cm.f.length && cm.f[j] < f) j++;
      j = clamp(j, 1, cm.f.length - 1);
      const t = clamp(Math.log(f / cm.f[j - 1]) / Math.log(cm.f[j] / cm.f[j - 1]), 0, 1);
      const zc = Math.exp(Math.log(cm.z[j - 1]) * (1 - t) + Math.log(cm.z[j]) * t), lim = 0.8 * zc;
      if (clipped.z[i] > lim) {
        const s = lim / clipped.z[i];
        clipped.z[i] = lim;
        if (Number.isFinite(clipped.r[i]) && Number.isFinite(clipped.x[i])) { clipped.r[i] *= s; clipped.x[i] *= s; }
      }
    }
    const wasClipped = clipped.z.some((a, i) => a !== half.z[i]);
    const dense = densify(clipped, 8);
    const ph = hasPhase(dense) ? dense.r.map((r, i) => Math.atan2(dense.x[i], r)) : minPhase(dense.f, dense.z);
    const oph = hasPhase(half) ? half.r.map((r, i) => Math.atan2(half.x[i], r)) : minPhase(half.f, half.z);
    const beta = hasPhase(half) ? 1 : 0.3;
    let f = fitCells(dense, ph, () => [rdc, 0], 1, beta, 3, half, oph);
    f.minPhase = !hasPhase(half);
    zo = f.cells.slice();
    if (wasClipped) {
      const full = densify(half, 8);
      const fph = hasPhase(full) ? full.r.map((r, i) => Math.atan2(full.x[i], r)) : minPhase(full.f, full.z);
      const zoC = zo.slice();
      const baseZo = (w: number): Cx => { let z: Cx = [rdc, 0]; for (const c of zoC) z = cadd(z, cellZ(c, w)); return z; };
      const fd = fitCells(full, fph, baseZo, 2, beta, 3, half, oph);
      fd.minPhase = !hasPhase(half);
      if (fd.rmsDb < f.rmsDb) {
        zd = fd.cells.slice();
        f = { ...fd, cells: f.cells.slice() };
        const jp = jointPolish(full, fph, beta, rdc, zo, zd);
        if (jp) {
          const [zo2, zd2] = jp, [rms, max, phRms] = dmStats(half, oph, rdc, zo2, zd2);
          if (rms < f.rmsDb) { zo = zo2.slice(); zd = zd2; f = { ...f, cells: zo2, rmsDb: rms, maxDb: max, phaseRmsDeg: phRms }; }
        }
      }
    }
    dmFit = f;
  } else {
    const k = clamp(num(p, 'k', 0.995), 0, 1);
    llk = (1 - k) / (1 + k) * cm.z[0] / (2 * PI * cm.f[0]);
  }
  const dense = densify(cm, 8);
  const ph = hasPhase(dense) ? dense.r.map((r, i) => Math.atan2(dense.x[i], r)) : minPhase(dense.f, dense.z);
  const oph = hasPhase(cm) ? cm.r.map((r, i) => Math.atan2(cm.x[i], r)) : minPhase(cm.f, cm.z);
  const zo2 = zo.slice();
  const base = (w: number): Cx => { let z: Cx = [rdc, w * llk]; for (const c of zo2) z = cadd(z, cellZ(c, w)); return z; };
  const cmFit = fitCells(dense, ph, base, 2, hasPhase(cm) ? 1 : 0.3, 4, cm, oph);
  cmFit.minPhase = !hasPhase(cm);
  let li: LiCurve | null = null;
  const lv = p.p?.lidc;
  if (Array.isArray(lv) && lv.length) { const l = fitLi(lv); if (typeof l === 'string') return l; li = l; }
  return { rdc, zm: cmFit.cells.slice(), zd, zo, llk, li, cmFit, dmFit };
}

// ---------------------------------------------------------------- device

/** node references: a net number (>= 0) or the device's internal node k as -(k + 1) */
type El =
  | { k: 'g'; a: number; b: number; g: number }
  | { k: 'c'; a: number; b: number; c: number; cap: Cap2 | null }
  | { k: 'l'; a: number; b: number; l: number; br: number; coil: Coil }
  | { k: 'nl'; a: number; b: number; br: number; curve: LiCurve; scale: number; st: State };

/** cmc_curve.rs CmcCurve: the fitted network (Chain, CellDev, NlCoil) with the two windings' ideal 1:1 onto M */
export class CmcCurve extends Dev {
  spec: ParamSpec = {};
  els: El[] = []; ie = [0, 0]; x = [0, 0]; vm = 0; vd = -1; hasZd = false; ok = true;
  setup() {
    const p = this.part;
    const m = modelOf(p);
    if (typeof m === 'string') {
      this.ok = false;
      this.loadDiags = [{ code: 'E_PARAM', message: `${p.id} ${m}.`, fix: `Fix the impedance table of ${p.id}.`, severity: 'error' }];
      this.nInternal = 0; this.nBranch = 0; return;
    }
    let ni = 0, nb = 0;
    const newNode = () => -(++ni);
    const els: El[] = [];
    /** Chain::setup: rdc, llk, cells from node p to q, internal nodes between */
    const chain = (p0: number, q: number, cells: Cell[], rdc: number | null, llk: number, li: LiCurve | null) => {
      const nEl = (rdc !== null ? 1 : 0) + (llk > 0 ? 1 : 0) + cells.length;
      let cur = p0, k = 0;
      const next = () => (k + 1 === nEl ? q : newNode());
      if (rdc !== null) { const nx = next(); els.push({ k: 'g', a: cur, b: nx, g: 1 / rdc }); cur = nx; k++; }
      if (llk > 0) { const nx = next(); els.push({ k: 'l', a: cur, b: nx, l: llk, br: nb++, coil: new Coil(0, 0, 0, llk) }); cur = nx; k++; }
      cells.forEach((c, ci) => {
        const nx = next();
        els.push({ k: 'g', a: cur, b: nx, g: 1 / c.r });
        els.push({ k: 'c', a: cur, b: nx, c: c.c, cap: null });
        if (li && ci === 0) els.push({ k: 'nl', a: cur, b: nx, br: nb++, curve: li, scale: c.l / li.l0, st: new State() });
        else els.push({ k: 'l', a: cur, b: nx, l: c.l, br: nb++, coil: new Coil(0, 0, 0, c.l) });
        cur = nx; k++;
      });
    };
    this.vm = newNode();
    chain(this.vm, 0, m.zm, null, 0, m.li ? perBranch(m.li) : null);
    this.hasZd = m.zd.length > 0;
    if (this.hasZd) { this.vd = newNode(); chain(this.vd, 0, m.zd, null, 0, null); }
    for (let k = 0; k < 2; k++) {
      this.x[k] = newNode();
      chain(this.n[2 * k], this.x[k], m.zo, m.rdc, m.llk, null);
      this.ie[k] = nb++;
    }
    this.els = els; this.nInternal = ni; this.nBranch = nb;
    const nl = !!m.li;
    this.nl = nl; this.iter = nl; this.rust = nl;
  }
  nd(r: number) { return r < 0 ? this.internal[-r - 1] : r; }
  brx(k: number) { return this.br + k; }
  prep() {
    for (const e of this.els) {
      if (e.k === 'c' && !e.cap) e.cap = new Cap2(this.nd(e.a), this.nd(e.b));
      if (e.k === 'l') { e.coil.a = this.nd(e.a); e.coil.b = this.nd(e.b); e.coil.br = this.brx(e.br); }
    }
  }
  stampA(c: Ctx) {
    if (!this.ok) return;
    this.prep();
    for (const e of this.els) {
      if (e.k === 'g') stG(c, this.nd(e.a), this.nd(e.b), e.g);
      else if (e.k === 'c') e.cap!.stampA(c, e.c);
      else if (e.k === 'l') e.coil.stampA(c);
      else {
        const br = this.brx(e.br), a = row(this.nd(e.a)), b = row(this.nd(e.b));
        at(c, a, br, 1); at(c, b, br, -1); at(c, br, a, 1); at(c, br, b, -1);
      }
    }
    const vm = row(this.nd(this.vm)), vd = this.hasZd ? row(this.nd(this.vd)) : -1;
    for (let k = 0; k < 2; k++) {
      const ie = this.brx(this.ie[k]), x = row(this.nd(this.x[k])), b = row(this.n[2 * k + 1]);
      at(c, x, ie, 1); at(c, b, ie, -1); at(c, ie, x, 1); at(c, ie, b, -1);
      at(c, ie, vm, -1); at(c, vm, ie, -1);
      if (this.hasZd) { const sgn = k === 0 ? 1 : -1; at(c, ie, vd, -sgn); at(c, vd, ie, -sgn); }
    }
  }
  stampZ(c: Ctx) {
    if (!this.ok) return;
    this.prep();
    for (const e of this.els) {
      if (e.k === 'c') e.cap!.stampZ(c, e.c);
      else if (e.k === 'l') e.coil.stampZ(c);
    }
  }
  /** NlCoil::load: the saturating cell inductor at the iterate */
  stampNL(c: Ctx) {
    if (!this.ok) return;
    for (const e of this.els) {
      if (e.k !== 'nl') continue;
      const br = this.brx(e.br), i = c.x[br];
      let [lam, dl] = e.curve.lambda(i);
      lam *= e.scale; dl *= e.scale;
      const k = ag0(c), cq = k * lam + e.st.hist(c);
      at(c, br, br, -(1e-6 + k * dl));
      c.z[br] += cq - k * dl * i;
    }
  }
  accept(c: Ctx) {
    if (!this.ok) return;
    this.prep();
    for (const e of this.els) {
      if (e.k === 'c') e.cap!.accept(c, e.c);
      else if (e.k === 'l') e.coil.accept(c);
      else if (e.k === 'nl') e.st.accept(c, e.scale * e.curve.lambda(c.x[this.brx(e.br)])[0]);
    }
    const i1 = c.x[this.brx(this.ie[0])], i2 = c.x[this.brx(this.ie[1])];
    this.pinI = [i1, -i1, i2, -i2];
  }
  lte(c: Ctx, o: LteRec) {
    if (!this.ok) return;
    this.prep();
    for (const e of this.els) {
      if (e.k === 'c') e.cap!.rec(c, o, e.c);
      else if (e.k === 'l') e.coil.rec(c, o);
      else if (e.k === 'nl') e.st.rec(c, o, e.scale * e.curve.lambda(c.x[this.brx(e.br)])[0]);
    }
  }
  extra() { if (!this.ok) return null; const [i1, , i2] = this.pinI; return { i_cm: 0.5 * (i1 + i2), i_dm: 0.5 * (i1 - i2) }; }
  save() { return this.ok ? this.els.map(e => (e.k === 'c' ? [e.cap?.s.v ?? 0, e.cap?.s.i ?? 0, e.cap?.s.q2 ?? 0] : e.k === 'l' ? e.coil.save() : e.k === 'nl' ? e.st.save() : [])) : null; }
  restore(s: any) {
    if (!this.ok || !Array.isArray(s) || s.length !== this.els.length) return;
    this.prep();
    this.els.forEach((e, k) => {
      const v = s[k];
      if (e.k === 'c' && e.cap && v.length === 3) { e.cap.s.v = v[0]; e.cap.s.i = v[1]; e.cap.s.q2 = v[2]; }
      else if (e.k === 'l' && v.length === 3) e.coil.restore(v);
      else if (e.k === 'nl' && v.length === 3) e.st.restore(v);
    });
  }
}
void nv;
