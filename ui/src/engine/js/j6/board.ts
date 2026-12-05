// The board parts of crates/bs-engine/src/devices/ext/board.rs, line for line: conn, tp, mhole, fiducial and net_tie as
// pass-through parts (no element, their pins no DC path), rnet and strain as fixed resistors between pin pairs, the
// solder jumper (common.rs Contact, r closed and 1 TOhm open over T_EDGE, 3way joins c to a or b), the ferrite bead (dcr,
// then L || Rp || Cp to b, L and Rp derated by the DC bias current), the feed-through capacitor cap3 (rdc + l_thru in two
// halves, c from the midpoint to gnd), the common-mode choke without curves (two windings with dcr, coupled by k) and the
// supercapacitor (cap variant supercap: esr into c, a slow r2 + c2 branch, rleak). A cmc with a zcm curve runs as the
// fitted network of cmc.ts.
// Two things board.rs leaves to the netlister are the topology's: net_tie merges its pins into one net and mated connectors
// (conn `mate`) join pin by pin (circuit.rs). This engine's topology does neither yet: a net_tie here is the micro-ohm link
// board.rs Resistors gives one (its pins 1 uOhm apart instead of one net), and a mated conn's pins stay apart.
import type { BscPart } from '../../types';
import { Dev, nv, stG, at, ag0, recState, type Ctx, type LteRec, type ParamSpec } from '../devices';
import type { DevCtor } from './index';
import { num, Contact, Cap2 } from '../j1/common';
import { Coil, State, variantErr } from './common-f';
import { CmcCurve, hasCurve } from './cmc';

export const CONN_VARIANTS = ['1xN', '2xN', 'usb_c', 'usb_micro', 'usb_a', 'barrel', 'trs', 'trs_sw', 'rj45', 'sma', 'microsd', 'bat_holder', 'banana'];
export const JUMPER_VARIANTS = ['open', 'closed', '3way', 'link0'];
export const RNET_VARIANTS = ['iso2', 'iso4', 'iso8', 'bus4', 'bus8'];
/** common.rs T_EDGE: the contact's move */
const T_EDGE = 1e-6;

/** board.rs PassThrough: conn, tp, mhole, fiducial, net_tie (no element) */
class PassThrough extends Dev {
  spec: ParamSpec = {};
  setup() {
    const p = this.part;
    if (p.type === 'conn' && p.variant !== undefined && !CONN_VARIANTS.includes(p.variant)) this.loadDiags = [variantErr(p, CONN_VARIANTS)];
  }
  accept() { for (let k = 0; k < this.pinI.length; k++) this.pinI[k] = 0; }
}

/** board.rs Resistors: rnet (iso pairs or a bussed common), strain (r0 (1 + gf strain 1e-6)) */
class Resistors extends Dev {
  spec: ParamSpec = {};
  pairs: [number, number, number][] = [];
  setup() {
    const p = this.part, n = this.n.length;
    this.pairs = [];
    if (p.type === 'rnet') {
      if (p.variant !== undefined && !RNET_VARIANTS.includes(p.variant)) { this.loadDiags = [variantErr(p, RNET_VARIANTS)]; return; }
      const r = num(p, 'r', 10e3);
      if (p.variant !== undefined && p.variant.startsWith('bus')) for (let k = 1; k < n; k++) this.pairs.push([0, k, r]);
      else for (let k = 0; k < Math.floor(n / 2); k++) this.pairs.push([2 * k, 2 * k + 1, r]);
    } else {
      // strain: a value set while running moves r0 (Resistors::update)
      if (p.type === 'strain') this.pairs.push([0, 1, num(p, 'r0', 350) * (1 + num(p, 'gf', 2) * num(p, 'strain', 0) * 1e-6)]);
      // net_tie: merged nets, a micro-ohm link
      else for (let k = 1; k < n; k++) this.pairs.push([0, k, 1e-6]);
    }
  }
  stampA(c: Ctx) { for (const [a, b, r] of this.pairs) stG(c, this.n[a], this.n[b], 1 / r); }
  accept(c: Ctx) {
    const out = this.n.map(() => 0);
    for (const [a, b, r] of this.pairs) { const i = (nv(c, this.n[a]) - nv(c, this.n[b])) / r; out[a] += i; out[b] -= i; }
    this.pinI = out;
  }
}

/** board.rs Jumper: contact(r, 1e12); 3way joins c to a (state 0) or b (1); a state set while running moves at the next
 *  accepted point (at once at the DC point) */
class Jumper extends Dev {
  spec: ParamSpec = {};
  perStep = true;
  contacts: [Contact, number, number, number][] = []; state = 0; want = 0; built = false; ok = true;
  setup() {
    const p = this.part;
    if (this.built) { if (this.ok) this.want = Math.round(num(p, 'state', this.state)); return; }
    const v = p.variant ?? 'open';
    if (!JUMPER_VARIANTS.includes(v)) { this.ok = false; this.loadDiags = [variantErr(p, JUMPER_VARIANTS)]; return; }
    const r = num(p, 'r', 1e-3), st = Math.round(num(p, 'state', v === 'closed' || v === 'link0' ? 1 : 0)), n = this.n;
    this.contacts = v === '3way'
      ? [[new Contact(n[2], n[0], r, 1e12, T_EDGE, st === 0), 2, 0, 0], [new Contact(n[2], n[1], r, 1e12, T_EDGE, st === 1), 2, 1, 1]]
      : [[new Contact(n[0], n[1], r, 1e12, T_EDGE, st === 1), 0, 1, 1]];
    this.state = st; this.want = st; this.built = true;
  }
  stampA(c: Ctx) { for (const [k] of this.contacts) k.stamp(c); }
  accept(c: Ctx) {
    let ch = false;
    if (this.want !== this.state) {
      this.state = this.want;
      for (const [k, , , s] of this.contacts) { const on = s === this.state; if (c.dc) k.setNow(on); else k.go(c.t, on, 0); }
      ch = true;
    }
    for (const [k] of this.contacts) if (k.accept(c.t)) ch = true;
    if (ch) this.changed = true;
    const out = this.n.map(() => 0);
    for (const [k, a, b] of this.contacts) { const i = k.current(c); out[a] += i; out[b] -= i; }
    this.pinI = out;
  }
  nextBreakpoint(t: number) { let b = Infinity; for (const [k] of this.contacts) b = Math.min(b, k.nextBreakpoint(t)); return b; }
  extra() { return this.ok ? { state: this.state } : null; }
  snap() { return [this.contacts.map(([k]) => k.snap()), this.state, this.want]; }
  unsnap(s: any) { this.contacts.forEach(([k], j) => k.unsnap(s[0][j])); this.state = s[1]; this.want = s[2]; }
}

/** board.rs Ferrite: dcr + (L || Rp || Cp), L and Rp derate with the DC bias current (1 / (1 + (i / irated)^2)), which
 *  follows the bead current at an accepted point when it moved by 5 % of irated (a new DC point when that happens there) */
class Ferrite extends Dev {
  spec: ParamSpec = {};
  perStep = true;
  nInternal = 1; nBranch = 1;
  l = 0; rp = 0; cpv = 0; dcr = 0.15; irated = 0.5; iAcc = 0;
  coil = new Coil(0, 0, 0, 0); cp!: Cap2;
  setup() {
    const p = this.part, z = num(p, 'z100', 600), fsrf = num(p, 'f_srf', 1e9);
    this.l = z / (2 * Math.PI * 100e6);
    this.dcr = Math.max(num(p, 'dcr', 0.15), 1e-6);
    this.rp = 1.5 * z;
    this.cpv = 1 / ((2 * Math.PI * fsrf) ** 2 * this.l);
    this.irated = num(p, 'irated', 0.5);
  }
  m() { return this.internal[0]; }
  derate() { return 1 / (1 + (this.iAcc / this.irated) ** 2); }
  prep() { this.coil.a = this.m(); this.coil.b = this.n[1]; this.coil.br = this.br; if (!this.cp) this.cp = new Cap2(this.m(), this.n[1]); }
  stampA(c: Ctx) {
    this.prep();
    const d = this.derate();
    stG(c, this.n[0], this.m(), 1 / this.dcr);
    this.coil.stampA(c, this.l * d);
    stG(c, this.m(), this.n[1], 1 / (this.rp * d));
    this.cp.stampA(c, this.cpv);
  }
  stampZ(c: Ctx) { this.prep(); this.coil.stampZ(c); this.cp.stampZ(c, this.cpv); }
  accept(c: Ctx) {
    this.prep();
    this.coil.accept(c, this.l * this.derate());
    this.cp.accept(c, this.cpv);
    const i = (nv(c, this.n[0]) - nv(c, this.m())) / this.dcr;
    const ch = Math.abs(Math.abs(i) - this.iAcc) > 0.05 * this.irated;
    if (ch) this.iAcc = Math.abs(i);
    if (ch && c.dc) this.changed = true;
    this.pinI = [i, -i];
  }
  lte(c: Ctx, o: LteRec) { this.prep(); this.coil.rec(c, o, this.l * this.derate()); this.cp.rec(c, o, this.cpv); }
  extra() { const i = this.pinI[0]; return { i, load: Math.abs(i) / this.irated }; }
  save() { return [this.iAcc, ...this.coil.save()]; }
  restore(s: any) { if (Array.isArray(s) && s.length === 4) { this.iAcc = s[0]; this.coil.restore(s.slice(1)); } }
}

/** board.rs Cap3: in - out through rdc + l_thru (split in halves), c from the midpoint to gnd */
class Cap3 extends Dev {
  spec: ParamSpec = {};
  nInternal = 1; nBranch = 2;
  l1 = new Coil(0, 0, 0, 0); l2 = new Coil(0, 0, 0, 0); cap!: Cap2; cv = 100e-9;
  setup() {
    const p = this.part, r = num(p, 'rdc', 0.01), l = num(p, 'l_thru', 2e-9);
    this.l1.r = 0.5 * r; this.l1.l = 0.5 * l; this.l2.r = 0.5 * r; this.l2.l = 0.5 * l;
    this.cv = num(p, 'c', 100e-9);
  }
  prep() {
    const m = this.internal[0];
    this.l1.a = this.n[0]; this.l1.b = m; this.l1.br = this.br;
    this.l2.a = m; this.l2.b = this.n[1]; this.l2.br = this.br + 1;
    if (!this.cap) this.cap = new Cap2(m, this.n[2]);
  }
  stampA(c: Ctx) { this.prep(); this.l1.stampA(c); this.l2.stampA(c); this.cap.stampA(c, this.cv); }
  stampZ(c: Ctx) { this.prep(); this.l1.stampZ(c); this.l2.stampZ(c); this.cap.stampZ(c, this.cv); }
  accept(c: Ctx) {
    this.prep();
    this.l1.accept(c); this.l2.accept(c); this.cap.accept(c, this.cv);
    this.pinI = [this.l1.i(c), -this.l2.i(c), -this.cap.current()];
  }
  lte(c: Ctx, o: LteRec) { this.prep(); this.l1.rec(c, o); this.l2.rec(c, o); this.cap.rec(c, o, this.cv); }
  save() { return [...this.l1.save(), ...this.l2.save()]; }
  restore(s: any) { if (Array.isArray(s) && s.length === 6) { this.l1.restore(s.slice(0, 3)); this.l2.restore(s.slice(3)); } }
}

/** board.rs Cmc (no curve): two windings a1 -> b1, a2 -> b2 (dots at ak) of dcr and l, coupled by m = k l */
class Cmc extends Dev {
  spec: ParamSpec = {};
  nBranch = 2;
  l = 1e-3; m = 0; dcr = 0.05; f1 = new State(); f2 = new State();
  setup() { const p = this.part; this.l = num(p, 'l', 1e-3); this.dcr = num(p, 'dcr', 0.05); this.m = num(p, 'k', 0.995) * this.l; }
  stampA(c: Ctx) {
    const [a1, b1, a2, b2] = this.n, r1 = this.br, r2 = this.br + 1, k = ag0(c);
    // the windings as Coils with zero self-L (their r at least 1 uOhm); the coupled flux stamped here
    for (const [a, b, br] of [[a1, b1, r1], [a2, b2, r2]]) {
      at(c, a - 1, br, 1); at(c, b - 1, br, -1); at(c, br, a - 1, 1); at(c, br, b - 1, -1);
      at(c, br, br, -(Math.max(this.dcr, 1e-6) + k * 0));
      at(c, br, br, -k * this.l);
    }
    at(c, r1, r2, -k * this.m); at(c, r2, r1, -k * this.m);
  }
  stampZ(c: Ctx) { c.z[this.br] += this.f1.hist(c); c.z[this.br + 1] += this.f2.hist(c); }
  fl(c: Ctx): [number, number] { const i1 = c.x[this.br], i2 = c.x[this.br + 1]; return [this.l * i1 + this.m * i2, this.m * i1 + this.l * i2]; }
  accept(c: Ctx) {
    const [f1, f2] = this.fl(c);
    // Coil's zero-L flux states come first in the Rust order, then the coupled ones: the zero ones carry nothing
    this.f1.accept(c, f1); this.f2.accept(c, f2);
    const i1 = c.x[this.br], i2 = c.x[this.br + 1];
    this.pinI = [i1, -i1, i2, -i2];
  }
  lte(c: Ctx, o: LteRec) {
    const [f1, f2] = this.fl(c);
    recState(c, o, 0, 0, true); recState(c, o, 0, 0, true);
    this.f1.rec(c, o, f1); this.f2.rec(c, o, f2);
  }
  extra() { const [i1, , i2] = this.pinI; return { i_cm: 0.5 * (i1 + i2), i_dm: 0.5 * (i1 - i2) }; }
  save() { return [...this.f1.save(), ...this.f2.save()]; }
  restore(s: any) { if (Array.isArray(s) && s.length === 6) { this.f1.restore(s.slice(0, 3)); this.f2.restore(s.slice(3)); } }
}

/** board.rs Supercap (cap variant supercap): esr into c (internal node), a slow branch r2 + c2, rleak across */
export class Supercap extends Dev {
  spec: ParamSpec = {};
  nInternal = 2;
  c = 1; esr = 0.1; r2 = 1; c2v = 0.1; rleak = Infinity; c1!: Cap2; c2!: Cap2; vLast = 0;
  setup() {
    const p = this.part;
    this.c = num(p, 'c', 1); this.esr = Math.max(num(p, 'esr', 0.1), 1e-6);
    this.r2 = num(p, 'r2', 10 * this.esr); this.c2v = num(p, 'c2', 0.1 * this.c); this.rleak = num(p, 'rleak', Infinity);
  }
  prep() { if (!this.c1) { this.c1 = new Cap2(this.internal[0], this.n[1]); this.c2 = new Cap2(this.internal[1], this.n[1]); } }
  stampA(c: Ctx) {
    this.prep();
    stG(c, this.n[0], this.internal[0], 1 / this.esr); this.c1.stampA(c, this.c);
    stG(c, this.n[0], this.internal[1], 1 / this.r2); this.c2.stampA(c, this.c2v);
    if (Number.isFinite(this.rleak)) stG(c, this.n[0], this.n[1], 1 / this.rleak);
  }
  stampZ(c: Ctx) { this.prep(); this.c1.stampZ(c, this.c); this.c2.stampZ(c, this.c2v); }
  accept(c: Ctx) {
    this.prep();
    this.c1.accept(c, this.c); this.c2.accept(c, this.c2v);
    const va = nv(c, this.n[0]);
    let i = (va - nv(c, this.internal[0])) / this.esr + (va - nv(c, this.internal[1])) / this.r2;
    if (Number.isFinite(this.rleak)) i += (va - nv(c, this.n[1])) / this.rleak;
    this.pinI = [i, -i];
    this.vLast = va - nv(c, this.n[1]);
  }
  lte(c: Ctx, o: LteRec) { this.prep(); this.c1.rec(c, o, this.c); this.c2.rec(c, o, this.c2v); }
  extra(): Record<string, number> { const v = this.vLast; return { v, energy: 0.5 * this.c * v * v }; }
}

/** board.rs build: a cmc with a zcm curve is the fitted network */
const CmcAny = function (part: BscPart, n: number[]) { return hasCurve(part) ? new CmcCurve(part, n) : new Cmc(part, n); } as unknown as DevCtor;

export const DEVICES: Record<string, DevCtor> = {
  conn: PassThrough, tp: PassThrough, mhole: PassThrough, fiducial: PassThrough, net_tie: Resistors,
  rnet: Resistors, strain: Resistors, jumper: Jumper, ferrite: Ferrite, cap3: Cap3, cmc: CmcAny,
};
export const DISCRETE: string[] = ['jumper', 'ferrite'];
/** board.rs dc_info */
export function dcGroups(part: BscPart): number[][] | null {
  const n = part.pins.length, all = Array.from({ length: n }, (_, i) => i);
  switch (part.type) {
    case 'conn': case 'tp': case 'mhole': case 'fiducial': return [];
    case 'net_tie': case 'jumper': case 'strain': case 'ferrite': return [all];
    case 'cap3': return [[0, 1]];
    case 'cmc': return [[0, 1], [2, 3]];
    case 'rnet': return part.variant !== undefined && part.variant.startsWith('bus') ? [all] : Array.from({ length: Math.floor(n / 2) }, (_, k) => [2 * k, 2 * k + 1]);
    default: return null;
  }
}
