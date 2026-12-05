//! Frequency parts: `xtal` (A14, exact BVD), `resonator` (A15, exact BVD
//! with optional built-in load caps) and `xo` (A16, oscillator modules).
//!
//! BVD: c0 between the pins in parallel with esr + Lm + cm (motional
//! branch: R + L as a branch current, cm on an internal node).
//! fs = freq (1 + ppm 1e-6) / (1 + cm / (2 (c0 + cl))) so the part
//! oscillates at `freq` with its load capacitance; Lm = 1 / ((2 pi fs)^2 cm).
//! The step is limited to 1/(40 fs). A start-up kick (half-sine EMF in the
//! motional branch over the first half period) gives the motional current
//! `i0` (A; 0 = 1 uA "noise" start). Readouts: measured oscillation
//! frequency (zero crossings of the motional current) and drive power.

use crate::math::CrMath as _;
use super::common::*;
use crate::checks::DcInfo;
use crate::circuit::Part;
use crate::device::{Cap2, Device, DigitalValue, Edge, G2};
use crate::diag::Diag;
use crate::engine::{AcceptCtx, LoadCtx, Setup, States};
use std::f64::consts::PI;

pub const XTAL_VARIANTS: &[&str] = &["2pin", "4pin"];
pub const RES_VARIANTS: &[&str] = &["2pin", "3pin"];
pub const XO_VARIANTS: &[&str] = &["xo", "tcxo", "vcxo", "mems"];

const P_X2: &[&str] = &["x1", "x2"];
const P_X4: &[&str] = &["x1", "x2", "case1", "case2"];
const P_R2: &[&str] = &["a", "b"];
const P_R3: &[&str] = &["in", "gnd", "out"];
const P_XO: &[&str] = &["EN", "GND", "OUT", "VDD"];
const P_VCXO: &[&str] = &["VC", "GND", "OUT", "VDD"];

pub fn pin_names(kind: &str, variant: Option<&str>) -> Option<&'static [&'static str]> {
    Some(match (kind, variant) {
        ("xtal", Some("4pin")) => P_X4,
        ("xtal", _) => P_X2,
        ("resonator", Some("2pin")) => P_R2,
        ("resonator", _) => P_R3,
        ("xo", Some("vcxo")) => P_VCXO,
        ("xo", _) => P_XO,
        _ => return None,
    })
}

pub fn pin_counts(kind: &str, variant: Option<&str>) -> Option<&'static [usize]> {
    Some(match pin_names(kind, variant)?.len() {
        2 => &[2],
        3 => &[3],
        _ => &[4],
    })
}

pub fn specs(kind: &str) -> Option<Vec<Spec>> {
    Some(match kind {
        "xtal" => vec![gt0("freq"), ge0("cl"), gt0("esr"), ge0("c0"), gt0("cm"), any("ppm"), gt0("drive_max"), ge0("i0"), ge0("ccase")],
        "resonator" => vec![gt0("freq"), gt0("rm"), ge0("c0"), gt0("cm"), ge0("cl_int"), ge0("tol"), ge0("i0")],
        "xo" => vec![
            gt0("freq"),
            ge0("vdd_min"),
            ge0("idd"),
            any("ppm"),
            range("duty", 0.01, 0.99),
            gt0("tr"),
            gt0("rout"),
            ge0("startup"),
            range("en_mode", 0.0, 1.0),
            ge0("vpp"),
            ge0("pull"),
            ge0("jitter"),
        ],
        _ => return None,
    })
}

pub fn check_part(p: &Part, out: &mut Vec<Diag>) {
    let allowed = match p.kind.as_str() {
        "xtal" => XTAL_VARIANTS,
        "resonator" => RES_VARIANTS,
        _ => XO_VARIANTS,
    };
    if let Some(v) = p.variant.as_deref() {
        if !allowed.contains(&v) {
            out.push(variant_err(p, allowed));
        }
    }
    if p.kind != "xo" {
        if let Err(d) = cm_check(p) {
            out.push(d);
        }
    }
}

/// The BVD values (freq, esr, c0, cm, cl) of a crystal or resonator. The resonator's cl is half its cl_int (the two load
/// caps in series).
fn bvd_values(p: &Part) -> (f64, f64, f64, f64, f64) {
    if p.kind == "xtal" {
        (p.num("freq", 16e6), p.num("esr", 40.0), p.num("c0", 3e-12), p.num("cm", 7e-15), p.num("cl", 18e-12))
    } else {
        let cl_int = p.num("cl_int", 15e-12);
        (p.num("freq", 8e6), p.num("rm", 10.0), p.num("c0", 20e-12), p.num("cm", 2e-12), 0.5 * cl_int)
    }
}

/// `E_PARAM` unless cm < c0 + cl. A piezo part's motional capacitance is a small part of its shunt capacitance (quartz
/// C0 / C1 about 200 to 400, ceramic resonators about 5 to 15), and fs = freq / (1 + cm / (2 (c0 + cl))) is a load
/// pulling of some 100 ppm (crystal) to a few % (resonator) that holds only then. At cm = 1 MF the series resonance fell
/// to 1 nHz and Lm rose to 5.6e10 H, and 1 MF beside 1 kOhm pin resistors took the node equations past double
/// precision: the pin voltages grew to 1e294 V and the drive level to infinity. c0 = cl = 0 gave fs = 0.
fn cm_check(p: &Part) -> Result<(), Diag> {
    let (_, _, c0, cm, cl) = bvd_values(p);
    if cm < c0 + cl {
        return Ok(());
    }
    let (ck, both) = if p.kind == "xtal" { ("cl", "c0 + cl") } else { ("cl_int", "c0 + cl_int / 2") };
    Err(param_err(
        p,
        "cm",
        format!("{} ({}) parameter cm = {} must be below {} = {}: the motional capacitance is a small part of the shunt capacitance.", p.id, p.kind, fmt(cm), both, fmt(c0 + cl)),
        format!("Set {} cm below {} (crystals have a few fF, ceramic resonators a few pF), or raise c0 or {}.", p.id, fmt(c0 + cl), ck),
    ))
}

pub fn dc_info(p: &Part) -> Option<DcInfo> {
    let d = match p.kind.as_str() {
        // capacitive at DC: no internal DC path
        "xtal" | "resonator" => DcInfo { groups: vec![], vbranches: vec![], ibranches: vec![], optional: if p.pins.len() == 4 { vec![2, 3] } else { vec![] } },
        "xo" => DcInfo { groups: vec![vec![0, 1, 2, 3]], vbranches: vec![], ibranches: vec![], optional: vec![0] },
        _ => return None,
    };
    Some(d)
}

// --------------------------------------------------------------------- BVD

pub struct Bvd {
    id: String,
    a: usize,
    b: usize,
    /// esr + Lm from a to the internal node m.
    lm: Coil,
    cm: Cap2,
    c0: Cap2,
    cmv: f64,
    c0v: f64,
    /// Extra caps: (cap, value, pin, other pin) for case / built-in load caps.
    extra: Vec<(Cap2, f64, usize, usize)>,
    extra_def: Vec<(usize, usize, f64)>,
    nets: Vec<usize>,
    fs: f64,
    kick: f64,
    esr: f64,
    drive_max: f64,
    // measurement
    last_cross: f64,
    period: f64,
    acc_i2: f64,
    p_drive: f64,
    i_prev: f64,
    warned: bool,
    diags: Vec<Diag>,
}

impl Bvd {
    pub fn build(p: &Part) -> Result<Box<dyn Device>, Diag> {
        let allowed = if p.kind == "xtal" { XTAL_VARIANTS } else { RES_VARIANTS };
        if p.variant.as_deref().is_some_and(|v| !allowed.contains(&v)) {
            return Err(variant_err(p, allowed));
        }
        Ok(Box::new(Bvd::build_raw(p)?))
    }
    /// Series resonance frequency fs (Hz).
    pub fn fs(&self) -> f64 {
        self.fs
    }
}

impl Device for Bvd {
    fn setup(&mut self, s: &mut Setup) {
        let m = s.internal("motional");
        self.lm.b = m;
        self.lm.setup(s, "motional");
        self.cm = Cap2::new(s, m, self.b);
        self.c0 = Cap2::new(s, self.a, self.b);
        for &(p, q, c) in &self.extra_def {
            let cap = Cap2::new(s, self.nets[p], self.nets[q]);
            self.extra.push((cap, c, p, q));
        }
    }
    fn load(&mut self, cx: &mut LoadCtx) {
        self.lm.load(cx);
        // start-up kick: EMF in the motional branch during the first half period
        let th = 0.5 / self.fs;
        if !cx.dc() && cx.t > 0.0 && cx.t < th {
            cx.rhs[self.lm.br] += self.kick * (PI * cx.t / th).cr_sin();
        }
        self.cm.load(cx, self.cmv);
        self.c0.load(cx, self.c0v);
        for (c, v, _, _) in &self.extra {
            c.load(cx, *v);
            // case pins: 1 nS leakage to the crystal pins, so an unconnected case pin is defined
            c.g.conductance(cx, 1e-9);
        }
    }
    fn max_step(&self) -> f64 {
        1.0 / (40.0 * self.fs)
    }
    fn has_breakpoints(&self) -> bool {
        true
    }
    fn next_breakpoint(&self, t: f64) -> f64 {
        let th = 0.5 / self.fs;
        if t < th {
            th
        } else {
            f64::INFINITY
        }
    }
    fn accept(&mut self, a: &AcceptCtx) -> bool {
        if a.dc {
            return false;
        }
        let i = self.lm.i(a.x);
        let t = a.t;
        let h = t - a.t_prev;
        self.acc_i2 += 0.5 * (i * i + self.i_prev * self.i_prev) * h;
        if self.i_prev < 0.0 && i >= 0.0 && h > 0.0 {
            let tc = a.t_prev + h * (-self.i_prev) / (i - self.i_prev);
            if self.last_cross > 0.0 {
                self.period = tc - self.last_cross;
                self.p_drive = self.esr * self.acc_i2 / self.period;
                if !self.warned && self.p_drive > self.drive_max {
                    self.warned = true;
                    self.diags.push(rating(&self.id, "drive level", self.p_drive, "W", "drive_max", self.drive_max, t));
                }
            }
            self.last_cross = tc;
            self.acc_i2 = 0.0;
        }
        self.i_prev = i;
        false
    }
    fn pin_currents(&self, x: &[f64], st: &States, out: &mut [f64]) {
        for v in out.iter_mut() {
            *v = 0.0;
        }
        let im = self.lm.i(x);
        let i0 = self.c0.current(st);
        // the "a" and "b" pins are pins 0 and 1 (2pin, 4pin xtal, 2pin resonator) or 0 and 2 (3pin)
        let bpin = if out.len() == 3 { 2 } else { 1 };
        out[0] += im + i0;
        out[bpin] -= im + i0;
        for (c, _, p, q) in &self.extra {
            let i = c.current(st) + 1e-9 * c.g.v(x);
            out[*p] += i;
            out[*q] -= i;
        }
    }
    fn readouts(&self, x: &[f64], out: &mut Vec<(&'static str, f64)>) {
        out.push(("f_osc", self.ui_state(x)));
        out.push(("p_drive", self.p_drive));
    }
    fn ui_state(&self, _x: &[f64]) -> f64 {
        if self.period > 0.0 {
            1.0 / self.period
        } else {
            0.0
        }
    }
    fn take_diags(&mut self) -> Vec<Diag> {
        std::mem::take(&mut self.diags)
    }
    fn save(&self) -> Vec<f64> {
        vec![self.last_cross, self.period, self.acc_i2, self.p_drive, self.i_prev, self.warned as u8 as f64]
    }
    fn restore(&mut self, s: &[f64]) {
        if let [lc, per, acc, p, i, w, ..] = *s {
            (self.last_cross, self.period, self.acc_i2, self.p_drive, self.i_prev, self.warned) = (lc, per, acc, p, i, w != 0.0);
        }
    }
}

impl Bvd {
    fn build_raw(p: &Part) -> Result<Bvd, Diag> {
        let n = &p.nets;
        let xtal = p.kind == "xtal";
        let var = p.variant.as_deref();
        cm_check(p)?;
        let (freq, esr, c0, cm, cl) = bvd_values(p);
        let ppm = if xtal { p.num("ppm", 0.0) } else { 0.0 };
        let fs = freq * (1.0 + ppm * 1e-6) / (1.0 + cm / (2.0 * (c0 + cl)));
        let lm = 1.0 / ((2.0 * PI * fs).cr_powi(2) * cm);
        let (a, b) = if !xtal && var != Some("2pin") { (n[0], n[2]) } else { (n[0], n[1]) };
        let mut extra_def = Vec::new();
        if xtal && var == Some("4pin") {
            let cc = p.num("ccase", 0.5e-12);
            extra_def.push((0, 2, cc));
            extra_def.push((1, 3, cc));
        }
        if !xtal && var != Some("2pin") {
            let cl_int = p.num("cl_int", 15e-12);
            extra_def.push((0, 1, cl_int));
            extra_def.push((2, 1, cl_int));
        }
        let i0 = p.num("i0", 0.0);
        let i0 = if i0 > 0.0 { i0 } else { 1e-6 };
        let kick = i0 * lm * PI * fs;
        Ok(Bvd {
            id: p.id.clone(),
            a,
            b,
            lm: Coil::new(a, 0, esr, lm),
            cm: Cap2::default(),
            c0: Cap2::default(),
            cmv: cm,
            c0v: c0,
            extra: Vec::new(),
            extra_def,
            nets: n.clone(),
            fs,
            kick,
            esr,
            drive_max: p.num("drive_max", 100e-6),
            last_cross: -1.0,
            period: 0.0,
            acc_i2: 0.0,
            p_drive: 0.0,
            i_prev: 0.0,
            warned: false,
            diags: Vec::new(),
        })
    }
}

// ----------------------------------------------------------------------- xo

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum XoKind {
    Square,
    Tcxo,
    Vcxo,
}

pub struct Xo {
    id: String,
    kind: XoKind,
    n: [usize; 4],
    freq: f64,
    vdd_min: f64,
    idd: f64,
    duty: f64,
    rout: f64,
    startup: f64,
    en_mode: bool,
    vpp: f64,
    pull: f64,
    /// period jitter (s rms) and its generator state (deterministic per part id)
    jitter: f64,
    rng: u64,
    edge: Edge,
    h: [usize; 9],
    sup: G2,
    pin_g: G2,
    /// Enabled (supply and EN ok) and the time it became so.
    on: bool,
    t_on: f64,
    running: bool,
    /// Next toggle time and the present period.
    t_next: f64,
    period: f64,
    phase0: f64,
    t_acc: f64,
    warned: bool,
    diags: Vec<Diag>,
}

impl Xo {
    pub fn build(p: &Part) -> Result<Box<dyn Device>, Diag> {
        let kind = match p.variant.as_deref() {
            None | Some("xo") | Some("mems") => XoKind::Square,
            Some("tcxo") => XoKind::Tcxo,
            Some("vcxo") => XoKind::Vcxo,
            Some(_) => return Err(variant_err(p, XO_VARIANTS)),
        };
        let n = [p.nets[0], p.nets[1], p.nets[2], p.nets[3]];
        let freq = p.num("freq", 25e6) * (1.0 + p.num("ppm", 0.0) * 1e-6);
        Ok(Box::new(Xo {
            id: p.id.clone(),
            kind,
            n,
            freq,
            vdd_min: p.num("vdd_min", 1.6),
            idd: p.num("idd", 5e-3),
            duty: p.num("duty", 0.5),
            rout: p.num("rout", 30.0),
            startup: p.num("startup", 2e-3),
            en_mode: p.num("en_mode", 1.0) >= 0.5,
            vpp: p.num("vpp", 0.8),
            pull: p.num("pull", 100.0),
            jitter: p.num("jitter", 0.0).max(0.0),
            rng: p.id.bytes().fold(0x9E37_79B9_7F4A_7C15u64, |h, b| (h ^ b as u64).wrapping_mul(0x0100_0000_01B3)),
            edge: Edge::new(0.0, p.num("tr", 2e-9)),
            h: [0; 9],
            sup: G2::default(),
            pin_g: G2::default(),
            on: false,
            t_on: 0.0,
            running: false,
            t_next: f64::INFINITY,
            period: 1.0 / freq,
            phase0: 0.0,
            t_acc: 0.0,
            warned: false,
            diags: Vec::new(),
        }))
    }
    fn vdd(&self, x: &[f64]) -> f64 {
        x[self.n[3]] - x[self.n[1]]
    }
    fn enabled(&self, x: &[f64]) -> bool {
        let vdd = self.vdd(x);
        let en = self.kind == XoKind::Vcxo || !self.en_mode || x[self.n[0]] - x[self.n[1]] > 0.5 * vdd;
        vdd >= self.vdd_min && en
    }
    /// Output level 0..1 of the source at time t.
    fn s(&self, t: f64) -> f64 {
        if !self.running {
            return 0.5;
        }
        match self.kind {
            XoKind::Tcxo => 0.5, // amplitude handled in load (clipped sine around VDD/2)
            _ => self.edge.value(t),
        }
    }
    /// Standard normal sample (Box-Muller on a 64-bit LCG).
    fn gauss(&mut self) -> f64 {
        let mut u = || {
            self.rng = self.rng.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
            ((self.rng >> 11) as f64 + 0.5) / (1u64 << 53) as f64
        };
        let (a, b) = (u(), u());
        (-2.0 * a.cr_ln()).sqrt() * (2.0 * PI * b).cr_cos()
    }
    /// Period of the cycle starting now: 1/f plus the rms period jitter.
    fn next_period(&mut self, x: &[f64]) -> f64 {
        let t0 = 1.0 / self.freq_now(x);
        if self.jitter > 0.0 {
            (t0 + self.jitter * self.gauss()).max(0.5 * t0)
        } else {
            t0
        }
    }
    fn freq_now(&self, x: &[f64]) -> f64 {
        if self.kind == XoKind::Vcxo {
            let vdd = self.vdd(x).max(1e-3);
            let vc = x[self.n[0]] - x[self.n[1]];
            self.freq * (1.0 + self.pull * 1e-6 * (vc - 0.5 * vdd) / (0.5 * vdd))
        } else {
            self.freq
        }
    }
}

impl Device for Xo {
    fn setup(&mut self, s: &mut Setup) {
        let [_en, g, o, v] = self.n;
        let rows = [o, v, g];
        let cols = [o, v, g];
        let mut k = 0;
        for &r in &rows {
            for &c in &cols {
                self.h[k] = s.entry(r, c);
                k += 1;
            }
        }
        self.sup = G2::new(s, v, g);
        // EN internal pull-up (100 k) / VC input (1 M to GND)
        self.pin_g = if self.kind == XoKind::Vcxo { G2::new(s, self.n[0], g) } else { G2::new(s, self.n[0], v) };
    }
    fn load(&mut self, cx: &mut LoadCtx) {
        let [_en, g, o, v] = self.n;
        // output: i(out -> device) = gout (v_out - (v_g + s (v_vdd - v_g)) - offset)
        let (gout, s, off) = if self.on && self.running {
            let (s, off) = if self.kind == XoKind::Tcxo {
                let ph = 2.0 * PI * self.freq * (cx.t - self.phase0);
                (0.5, 0.5 * self.vpp * ph.cr_sin())
            } else {
                (self.s(cx.t), 0.0)
            };
            (1.0 / self.rout, s, off)
        } else {
            (1e-9, 0.5, 0.0)
        };
        // the source current comes from VDD (fraction s) and GND (1 - s): KCL holds
        // i = gout (vo - s vv - (1-s) vg - off); rows: out +i, vdd -s i, gnd -(1-s) i
        let jrow = [gout, -gout * s, -gout * (1.0 - s)];
        let w = [1.0, -s, -(1.0 - s)];
        for r in 0..3 {
            for c in 0..3 {
                cx.m[self.h[3 * r + c]] += w[r] * jrow[c];
            }
        }
        let _ = (o, v, g);
        // constant part: -gout off
        let i0 = -gout * off;
        let nodes = [self.n[2], self.n[3], self.n[1]];
        for r in 0..3 {
            cx.rhs[nodes[r]] -= w[r] * i0;
        }
        // supply current, smooth at low voltage
        let vs = self.sup.v(cx.x);
        let idd = if self.on { self.idd } else { self.idd * 0.01 };
        let th = (vs / 0.2).cr_tanh();
        let gs = idd * (1.0 - th * th) / 0.2;
        self.sup.conductance(cx, gs);
        self.sup.current(cx, idd * th - gs * vs);
        self.pin_g.conductance(cx, if self.kind == XoKind::Vcxo { 1e-6 } else { 1e-5 });
    }
    fn event(&self, a: &AcceptCtx) -> bool {
        !a.dc && self.enabled(a.x) != self.on
    }
    fn accept(&mut self, a: &AcceptCtx) -> bool {
        let t = a.t;
        self.t_acc = t;
        let mut ch = false;
        let en = self.enabled(a.x);
        if en != self.on {
            self.on = en;
            self.t_on = t;
            self.running = false;
            self.t_next = if en { t + if a.dc { 0.0 } else { self.startup } } else { f64::INFINITY };
            ch = true;
            if !en && !self.warned && self.vdd(a.x) < self.vdd_min && self.vdd(a.x) > 0.2 {
                self.warned = true;
                self.diags.push(supply_warn(&self.id, self.vdd(a.x), self.vdd_min, f64::INFINITY, t));
            }
        }
        if a.dc {
            return ch;
        }
        let eps = 1e-15 + t * 1e-13;
        if self.on && t >= self.t_next - eps {
            if !self.running {
                self.running = true;
                self.phase0 = t;
                self.period = 1.0 / self.freq_now(a.x);
                self.edge = Edge { from: 0.0, target: 0.0, t0: -1.0, tr: self.edge.tr };
            }
            if self.kind == XoKind::Tcxo {
                self.t_next = f64::INFINITY;
            } else {
                // toggle: high for duty * T, low for the rest; re-sample the period each rising edge
                let high = self.edge.target < 0.5;
                if high {
                    self.period = self.next_period(a.x);
                }
                self.edge.go(t, if high { 1.0 } else { 0.0 });
                self.t_next = t + if high { self.duty } else { 1.0 - self.duty } * self.period;
            }
            ch = true;
        }
        ch
    }
    fn has_breakpoints(&self) -> bool {
        true
    }
    fn next_breakpoint(&self, t: f64) -> f64 {
        let b = if self.t_next > t { self.t_next } else { f64::INFINITY };
        b.min(self.edge.next_breakpoint(t))
    }
    fn max_step(&self) -> f64 {
        if self.kind == XoKind::Tcxo {
            1.0 / (40.0 * self.freq)
        } else {
            f64::INFINITY
        }
    }
    fn pin_currents(&self, x: &[f64], _st: &States, out: &mut [f64]) {
        let [_, g, o, v] = self.n;
        let (gout, s, off) = if self.on && self.running {
            if self.kind == XoKind::Tcxo {
                (1.0 / self.rout, 0.5, 0.5 * self.vpp * (2.0 * PI * self.freq * (self.t_acc - self.phase0)).cr_sin())
            } else {
                (1.0 / self.rout, self.edge.value(self.t_acc), 0.0)
            }
        } else {
            (1e-9, 0.5, 0.0)
        };
        let i = gout * (x[o] - s * x[v] - (1.0 - s) * x[g] - off);
        let idd = if self.on { self.idd } else { self.idd * 0.01 } * (self.sup.v(x) / 0.2).cr_tanh();
        let ip = self.pin_g.v(x) * if self.kind == XoKind::Vcxo { 1e-6 } else { 1e-5 };
        out[2] = i;
        out[3] = -s * i + idd;
        out[1] = -(1.0 - s) * i - idd;
        out[0] = ip;
        if self.kind == XoKind::Vcxo {
            out[1] -= ip;
        } else {
            out[3] -= ip;
        }
    }
    fn readouts(&self, x: &[f64], out: &mut Vec<(&'static str, f64)>) {
        out.push(("f", self.ui_state(x)));
    }
    fn ui_state(&self, _x: &[f64]) -> f64 {
        if self.running {
            1.0 / self.period
        } else {
            0.0
        }
    }
    fn digital(&self, out: &mut Vec<DigitalValue>) {
        out.push(DigitalValue::bit("out", self.running && self.edge.target > 0.5));
    }
    fn take_diags(&mut self) -> Vec<Diag> {
        std::mem::take(&mut self.diags)
    }
    fn save(&self) -> Vec<f64> {
        // a topology edit must not restart the oscillator (start-up time, phase)
        let e = &self.edge;
        vec![self.on as u8 as f64, self.t_on, self.running as u8 as f64, self.t_next, self.period, self.phase0, e.from, e.target, e.t0, self.warned as u8 as f64]
    }
    fn restore(&mut self, s: &[f64]) {
        if let [on, t_on, run, t_next, per, ph, from, target, t0, w, ..] = *s {
            self.on = on != 0.0;
            self.t_on = t_on;
            self.running = run != 0.0;
            self.t_next = t_next;
            self.period = per;
            self.phase0 = ph;
            self.edge = Edge { from, target, t0, tr: self.edge.tr };
            self.warned = w != 0.0;
        }
    }
}
