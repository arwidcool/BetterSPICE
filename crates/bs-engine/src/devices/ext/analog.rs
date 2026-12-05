//! Real models replacing placeholders: `darr` (ULN2003 / ULN2803), `timer556`
//! (two core 555 cores), `pot_dual`, `xfmr_multi`, `bridge_sensor`,
//! `asensor`, `inamp`, `isense_hall`, `mult`, `audioamp`, `digipot`.
//! (`display` stays in ANALOG_TYPES for the capability list; its model, specs and
//! DC info are in models_b.rs / models_b_display.rs, which are asked first.)
//!
//! Amplifier-like blocks share one structure: a target function of the pin
//! voltages (clamped to the rails) drives an internal node through a single
//! pole, and an output stage follows that node through rout, sourcing from
//! the positive supply pin and sinking to the negative one (exact KCL).

use crate::math::CrMath as _;
use crate::num::ClampF;
use super::common::*;
use super::tables;
use crate::checks::DcInfo;
use crate::circuit::Part;
use crate::device::{Cap2, Device, FdBlock, G2};
use crate::diag::Diag;
use crate::engine::{AcceptCtx, LoadCtx, Setup, States};
use crate::num::{sclamp, smax, softplus};
use std::f64::consts::PI;

pub const ANALOG_TYPES: &[&str] = &["darr", "timer556", "pot_dual", "xfmr_multi", "bridge_sensor", "asensor", "inamp", "isense_hall", "mult", "audioamp", "digipot", "display"];

pub fn owns(kind: &str) -> bool {
    ANALOG_TYPES.contains(&kind)
}

fn names(p: &Part) -> &'static [&'static str] {
    tables::names(&p.kind, p.variant.as_deref()).unwrap_or(&[])
}

fn idx(p: &Part, n: &str) -> usize {
    names(p).iter().position(|x| *x == n).unwrap_or_else(|| panic!("{} has no pin {n}", p.kind))
}

pub fn specs(kind: &str) -> Option<Vec<Spec>> {
    Some(match kind {
        "darr" => vec![gt0("rin"), gt0("vce_sat"), gt0("imax")],
        "timer556" => vec![],
        "pot_dual" => vec![gt0("r"), range("pos", 0.0, 1.0), ge0("r_end")],
        "xfmr_multi" => vec![gt0("lp"), gt0("ratio"), gt0("ratio2"), gt0("ratio_aux"), range("k", 0.0, 1.0), ge0("rp"), ge0("rs"), gt0("n")],
        "bridge_sensor" => vec![gt0("r_bridge"), any("sens"), any("x"), any("zero")],
        "asensor" => vec![any("x"), any("sens"), any("offset"), range("ratiometric", 0.0, 1.0), gt0("vcc_ref"), gt0("rout"), ge0("icc"), ge0("tau")],
        "inamp" => vec![gt0("rf"), any("gain"), gt0("gbw"), gt0("slew"), any("vos"), any("cmrr_db"), ge0("rail"), ge0("iq")],
        "isense_hall" => vec![any("sens"), gt0("r_ip"), gt0("bw")],
        "mult" => vec![gt0("scale"), gt0("bw")],
        "audioamp" => vec![any("gain"), gt0("pout"), ge0("iq"), range("eff", 0.05, 1.0), ge0("rail"), ge0("fsw")],
        "digipot" => vec![gt0("r"), range("steps", 2.0, 1024.0), ge0("code"), ge0("r_w"), range("addr", 0.0, 127.0)],
        _ => return None,
    })
}

pub fn dc_info(p: &Part) -> Option<DcInfo> {
    if !owns(&p.kind) {
        return None;
    }
    let n = p.pins.len();
    let all: Vec<usize> = (0..n).collect();
    let d = |groups: Vec<Vec<usize>>, optional: Vec<usize>| Some(DcInfo { groups, vbranches: vec![], ibranches: vec![], optional });
    match p.kind.as_str() {
        "xfmr_multi" => {
            let w = windings(p);
            d(w.iter().map(|x| vec![x.0, x.1]).collect(), vec![])
        }
        "audioamp" if p.variant.as_deref() == Some("lm386") => d(vec![all], vec![idx(p, "BYP")]),
        _ => d(vec![all], vec![]),
    }
}

// ------------------------------------------------------------ shared amp

/// Output stage: nodes OUT, VP, VN, Y; out follows Y through r.
fn out_stage(r: f64, v: &[f64], i: &mut [f64]) {
    let io = (v[0] - v[3]) / r;
    let w = 1e-7;
    i[0] = io;
    i[1] = smax(-io, 0.0, w);
    i[2] = -smax(io, 0.0, w);
    i[3] = 0.0;
}

/// Smallest linear range (V) of the inamp's slew tanh. The output leaves its linear range at sv = slew tau =
/// slew gain / (2 pi gbw). A real amplifier's input stage stays linear to slew / (2 pi gbw) >= 2 VT = 52 mV (a bipolar
/// pair, more for CMOS or emitter degeneration), so sv is at least 52 mV x gain. A gbw of 1 PHz beside the default
/// 1.2 V/us gave sv = 1.9 nV: in every step longer than the 1.6 fs pole the trapezoidal rule then flipped the slew
/// current between +sv and -sv, the output chattered 1 mV around its target and the step fell to 1 ns (1.5 ms took
/// minutes). Below this floor the part slews faster than its slew spec (`slew_floor_warning` says so).
pub const INAMP_SV_MIN: f64 = 1e-3;

/// The gain the inamp's pole is set from (rg: 10, fixed and diff: |gain|, at least 1).
fn inamp_g(p: &Part) -> f64 {
    if p.variant.as_deref().unwrap_or("rg") == "rg" { 10.0 } else { p.num("gain", 1.0).abs().max(1.0) }
}

/// The inamp's slew range sv = slew tau, at least `INAMP_SV_MIN`.
fn inamp_sv(p: &Part) -> f64 {
    (inamp_g(p) / (2.0 * PI * p.num("gbw", 1e6)) * p.num("slew", 1.2e6)).max(INAMP_SV_MIN)
}

/// `W_PARAM` when the inamp's gbw and slew give a slew range below `INAMP_SV_MIN` (the model then holds the range there,
/// so the part slews faster than its slew spec), as the op-amp's swing warning does.
pub fn slew_floor_warning(p: &Part) -> Option<Diag> {
    let (gbw, slew) = (p.num("gbw", 1e6), p.num("slew", 1.2e6));
    if !(gbw > 0.0 && slew > 0.0) {
        return None;
    }
    let g = inamp_g(p);
    let sv = g / (2.0 * PI * gbw) * slew;
    if sv >= INAMP_SV_MIN {
        return None;
    }
    let gbw_max = g * slew / (2.0 * PI * INAMP_SV_MIN);
    Some(
        Diag::warning(
            "W_PARAM",
            format!(
                "{}: with gbw {} and slew {} the output would leave its linear range at {}. A real amplifier stays linear to at least 52 mV there, so the engine holds the range at {} and this part slews faster than its {} spec.",
                p.id,
                crate::diag::eng(gbw, "Hz"),
                crate::diag::eng(slew, "V/s"),
                crate::diag::eng(sv, "V"),
                crate::diag::eng(INAMP_SV_MIN, "V"),
                crate::diag::eng(slew, "V/s")
            ),
            format!("Lower {} gbw to at most {}, or raise its slew.", p.id, crate::diag::eng(gbw_max, "Hz")),
        )
        .with_parts([p.id.clone()])
        .with_at(p.pins.first().copied()),
    )
}

/// Pole node: tau dY/dt + Y = target (target computed by the caller's FdBlock row).
struct Pole {
    y: usize,
    c: Cap2,
    tau: f64,
}

impl Pole {
    fn setup(s: &mut Setup, tau: f64, what: &str) -> Pole {
        let y = s.internal(what);
        Pole { y, c: Cap2::new(s, y, 0), tau }
    }
    fn load(&self, cx: &mut LoadCtx) {
        self.c.load(cx, self.tau);
    }
}

// -------------------------------------------------------------------- darr

/// VCE(sat) of the bare Darlington pair (no collector resistance) at 200 mA, 5 V input.
const DARL_VSAT_200MA: f64 = 0.771;

pub struct Darr {
    nets: Vec<usize>,
    ch: Vec<(usize, usize, usize, usize)>, // (in pin, out pin, b1 node, b2 node)
    gnd: usize,
    com: usize,
    q: Vec<(Npn, Npn)>,
    res: Vec<(G2, f64, usize, usize)>,
    clamp: Vec<Led>,
    /// input capacitance (b1), stored base charge of the output transistor (b2, lumped 35 nF)
    /// and Miller capacitance (out - b1): datasheet
    /// switching times (ULN2003A: t_on ~ 0.25 us, t_off ~ 1 us)
    caps: Vec<(Cap2, f64)>,
    /// output (collector) resistance per channel, from `vce_sat` at 200 mA, and its stamps
    rc: f64,
    rcg: Vec<G2>,
    rin: f64,
    imax: f64,
    warned: bool,
    diags: Vec<Diag>,
    id: String,
}

impl Darr {
    pub fn build(p: &Part) -> Result<Box<dyn Device>, Diag> {
        let nch = if p.variant.as_deref() == Some("uln2803") { 8 } else { 7 };
        let ch = (1..=nch).map(|k| (idx(p, &format!("in{k}")), idx(p, &format!("out{k}")), 0, 0)).collect();
        Ok(Box::new(Darr {
            nets: p.nets.clone(),
            ch,
            gnd: idx(p, "gnd"),
            com: idx(p, "com"),
            q: Vec::new(),
            res: Vec::new(),
            clamp: Vec::new(),
            caps: Vec::new(),
            // the Darlington pair alone saturates at 0.771 V at 200 mA (bf 150, is 1e-14 / 5e-14);
            // the bulk collector resistance adds the rest of the datasheet VCE(sat): 0.9 V at
            // 200 mA -> 0.65 ohm (ULN2003A: 0.9 / 1.0 / 1.2 V typ at 100 / 200 / 350 mA)
            rc: ((p.num("vce_sat", 0.9) - DARL_VSAT_200MA) / 0.2).max(1e-3),
            rcg: Vec::new(),
            rin: p.num("rin", 2.7e3),
            imax: p.num("imax", 0.5),
            warned: false,
            diags: Vec::new(),
            id: p.id.clone(),
        }))
    }
}

impl Device for Darr {
    fn setup(&mut self, s: &mut Setup) {
        let n = self.nets.clone();
        let g = n[self.gnd];
        for c in self.ch.iter_mut() {
            c.2 = s.internal("darlington base");
            c.3 = s.internal("darlington emitter");
            let (inp, out, b1, b2) = (n[c.0], n[c.1], c.2, c.3);
            let col = s.internal("darlington collector");
            self.rcg.push(G2::new(s, out, col));
            let mut q1 = Npn::new(col, b1, b2, 1e-14, 150.0, 1.0);
            let mut q2 = Npn::new(col, b2, g, 5e-14, 150.0, 1.0);
            q1.setup(s);
            q2.setup(s);
            self.q.push((q1, q2));
            self.res.push((G2::new(s, inp, b1), self.rin, c.0, usize::MAX));
            self.res.push((G2::new(s, b1, b2), 7.2e3, usize::MAX, usize::MAX));
            self.res.push((G2::new(s, b2, g), 3e3, usize::MAX, self.gnd));
            let mut d = Led::new(out, n[self.com], 0.8, 0.1, 1.8);
            d.setup(s);
            self.clamp.push(d);
            self.caps.push((Cap2::new(s, b1, g), 200e-12));
            self.caps.push((Cap2::new(s, b2, g), 3.5e-8));
            self.caps.push((Cap2::new(s, out, b1), 3e-12));
        }
    }
    fn load(&mut self, cx: &mut LoadCtx) {
        for (a, b) in self.q.iter_mut() {
            a.load(cx);
            b.load(cx);
        }
        for (g, r, _, _) in &self.res {
            g.conductance(cx, 1.0 / r);
        }
        for g in &self.rcg {
            g.conductance(cx, 1.0 / self.rc);
        }
        for d in self.clamp.iter_mut() {
            d.load(cx);
        }
        for (c, v) in &self.caps {
            c.load(cx, *v);
        }
    }
    fn converged(&self, x: &[f64]) -> bool {
        self.q.iter().all(|(a, b)| a.converged(x) && b.converged(x)) && self.clamp.iter().all(|d| d.converged(x))
    }
    fn accept(&mut self, a: &AcceptCtx) -> bool {
        if !self.warned {
            for (k, (q1, q2)) in self.q.iter().enumerate() {
                let i = q1.currents(a.x).0 + q2.currents(a.x).0;
                if i > self.imax {
                    self.warned = true;
                    let _ = k;
                    self.diags.push(rating(&self.id, "output current", i, "A", "imax", self.imax, a.t));
                    break;
                }
            }
        }
        false
    }
    fn pin_currents(&self, x: &[f64], _st: &States, out: &mut [f64]) {
        for v in out.iter_mut() {
            *v = 0.0;
        }
        for (k, c) in self.ch.iter().enumerate() {
            let (q1, q2) = &self.q[k];
            let (ic1, _) = q1.currents(x);
            let (ic2, ib2) = q2.currents(x);
            let iin = self.res[3 * k].0.v(x) / self.rin;
            let i3k = self.res[3 * k + 2].0.v(x) / 3e3;
            let id = self.clamp[k].current(x);
            out[c.0] += iin;
            // collector current through the output resistance (= ic1 + ic2 at the internal node)
            let irc = self.rcg[k].v(x) / self.rc;
            out[c.1] += irc + id;
            out[self.com] -= id;
            // emitter of Q2 and the 3 k return to gnd
            out[self.gnd] -= ic2 + ib2 + i3k;
            let _ = ic1;
        }
        // remaining imbalance (Q1 emitter current goes into Q2's base) is internal: fix up exactly
        let s: f64 = out.iter().sum();
        out[self.gnd] -= s;
    }
    fn take_diags(&mut self) -> Vec<Diag> {
        std::mem::take(&mut self.diags)
    }
    fn readouts(&self, x: &[f64], out: &mut Vec<(&'static str, f64)>) {
        // total sink current of all channels
        let i: f64 = self.q.iter().map(|(a, b)| a.currents(x).0 + b.currents(x).0).sum();
        out.push(("i_out", i));
    }
}

// ---------------------------------------------------------------- timer556

pub struct Timer556 {
    a: crate::devices::ics::Timer555,
    b: crate::devices::ics::Timer555,
    map: [[usize; 8]; 2],
}

impl Timer556 {
    pub fn build(p: &Part) -> Result<Box<dyn Device>, Diag> {
        // core 555 pin order: gnd, trig, out, reset, ctrl, thr, dis, vcc
        let side = |k: &str| [idx(p, "GND"), idx(p, &format!("TRIG{k}")), idx(p, &format!("OUT{k}")), idx(p, &format!("RST{k}")), idx(p, &format!("CTRL{k}")), idx(p, &format!("THR{k}")), idx(p, &format!("DIS{k}")), idx(p, "VCC")];
        let map = [side("1"), side("2")];
        let mk = |m: &[usize; 8]| {
            let mut q = p.clone();
            q.kind = "timer555".into();
            q.variant = None;
            q.nets = m.iter().map(|&k| p.nets[k]).collect();
            q.pins = m.iter().map(|&k| p.pins[k]).collect();
            crate::devices::ics::Timer555::new(&q)
        };
        Ok(Box::new(Timer556 { a: mk(&map[0]), b: mk(&map[1]), map }))
    }
}

impl Device for Timer556 {
    fn setup(&mut self, s: &mut Setup) {
        self.a.setup(s);
        self.b.setup(s);
    }
    fn load(&mut self, cx: &mut LoadCtx) {
        self.a.load(cx);
        self.b.load(cx);
    }
    fn converged(&self, x: &[f64]) -> bool {
        self.a.converged(x) && self.b.converged(x)
    }
    fn event(&self, a: &AcceptCtx) -> bool {
        self.a.event(a) || self.b.event(a)
    }
    fn accept(&mut self, a: &AcceptCtx) -> bool {
        let x = self.a.accept(a);
        self.b.accept(a) | x
    }
    fn has_breakpoints(&self) -> bool {
        self.a.has_breakpoints() || self.b.has_breakpoints()
    }
    fn next_breakpoint(&self, t: f64) -> f64 {
        self.a.next_breakpoint(t).min(self.b.next_breakpoint(t))
    }
    fn max_step(&self) -> f64 {
        self.a.max_step().min(self.b.max_step())
    }
    fn pin_currents(&self, x: &[f64], st: &States, out: &mut [f64]) {
        for v in out.iter_mut() {
            *v = 0.0;
        }
        let mut buf = [0.0; 8];
        for (t, m) in [(&self.a, &self.map[0]), (&self.b, &self.map[1])] {
            t.pin_currents(x, st, &mut buf);
            for k in 0..8 {
                out[m[k]] += buf[k];
            }
        }
    }
    fn digital(&self, out: &mut Vec<crate::device::DigitalValue>) {
        self.a.digital(out);
        self.b.digital(out);
    }
}

// ------------------------------------------------------- pot_dual, bridge

pub struct Resistors {
    nets: Vec<usize>,
    r: Vec<(G2, f64, usize, usize)>,
    kind: u8,
    rr: f64,
    r_end: f64,
    log: bool,
}

fn taper(pos: f64, log: bool) -> f64 {
    let pos = pos.clamp(0.0, 1.0);
    if log {
        (10f64.cr_powf(2.0 * pos) - 1.0) / 99.0
    } else {
        pos
    }
}

impl Resistors {
    pub fn build(p: &Part) -> Result<Box<dyn Device>, Diag> {
        let mut d = Resistors { nets: p.nets.clone(), r: Vec::new(), kind: 0, rr: 0.0, r_end: 0.0, log: false };
        if p.kind == "pot_dual" {
            d.kind = 1;
            d.rr = p.num("r", 10e3);
            d.r_end = p.num("r_end", 0.005 * d.rr);
            d.log = p.variant.as_deref() == Some("log");
            for g in 0..2 {
                d.r.push((G2::default(), 0.0, 3 * g, 3 * g + 2));
                d.r.push((G2::default(), 0.0, 3 * g + 2, 3 * g + 1));
            }
            d.set_pos(p.num("pos", 0.5));
        } else {
            // bridge_sensor: exc+, exc-, out+, out-
            d.kind = 2;
            let r = p.num("r_bridge", 350.0);
            let delta = (p.num("sens", 2.0) * p.num("x", 0.0) + p.num("zero", 0.0)) * 1e-3;
            d.r.push((G2::default(), r * (1.0 - delta), 0, 2));
            d.r.push((G2::default(), r * (1.0 + delta), 2, 1));
            d.r.push((G2::default(), r * (1.0 + delta), 0, 3));
            d.r.push((G2::default(), r * (1.0 - delta), 3, 1));
        }
        Ok(Box::new(d))
    }
    fn set_pos(&mut self, pos: f64) {
        let f = taper(pos, self.log);
        for g in 0..2 {
            self.r[2 * g].1 = self.rr * f + self.r_end;
            self.r[2 * g + 1].1 = self.rr * (1.0 - f) + self.r_end;
        }
    }
}

impl Device for Resistors {
    fn setup(&mut self, s: &mut Setup) {
        for (g, _, a, b) in self.r.iter_mut() {
            *g = G2::new(s, self.nets[*a], self.nets[*b]);
        }
    }
    fn load(&mut self, cx: &mut LoadCtx) {
        for (g, r, _, _) in &self.r {
            g.conductance(cx, 1.0 / r);
        }
    }
    fn pin_currents(&self, x: &[f64], _st: &States, out: &mut [f64]) {
        for v in out.iter_mut() {
            *v = 0.0;
        }
        for (g, r, a, b) in &self.r {
            let i = g.v(x) / r;
            out[*a] += i;
            out[*b] -= i;
        }
    }
    fn update(&mut self, p: &Part) -> Result<bool, Diag> {
        if self.kind == 1 {
            self.set_pos(p.num("pos", 0.5));
        } else {
            let r = p.num("r_bridge", 350.0);
            let delta = (p.num("sens", 2.0) * p.num("x", 0.0) + p.num("zero", 0.0)) * 1e-3;
            let v = [r * (1.0 - delta), r * (1.0 + delta), r * (1.0 + delta), r * (1.0 - delta)];
            for (k, e) in self.r.iter_mut().enumerate() {
                e.1 = v[k];
            }
        }
        Ok(true)
    }
}

// --------------------------------------------------------------- xfmr_multi

/// (a pin, b pin, turns relative to the primary)
fn windings(p: &Part) -> Vec<(usize, usize, f64)> {
    let r = p.num("ratio", 1.0);
    match p.variant.as_deref() {
        Some("ct_pri") => vec![(0, 1, 0.5), (1, 2, 0.5), (3, 4, r)],
        Some("dual") => vec![(0, 1, 1.0), (2, 3, r), (4, 5, p.num("ratio2", r))],
        Some("flyback") => vec![(0, 1, 1.0), (2, 3, p.num("ratio_aux", 0.2)), (4, 5, r)],
        Some("current") => vec![(0, 1, 1.0), (2, 3, p.num("n", 100.0))],
        _ => vec![(0, 1, 1.0), (2, 3, 0.5 * r), (3, 4, 0.5 * r)],
    }
}

pub struct XfmrMulti {
    w: Vec<(Coil, usize, usize)>,
    l: Vec<f64>,
    m: Vec<Vec<f64>>,
    h: Vec<Vec<usize>>,
    st: Vec<usize>,
}

impl XfmrMulti {
    pub fn build(p: &Part) -> Result<Box<dyn Device>, Diag> {
        let lp = p.num("lp", 1e-3);
        let k = p.num("k", if p.variant.as_deref() == Some("flyback") { 0.98 } else { 0.999 });
        let ws = windings(p);
        let l: Vec<f64> = ws.iter().map(|w| lp * w.2 * w.2).collect();
        let n = ws.len();
        let mut m = vec![vec![0.0; n]; n];
        for i in 0..n {
            for j in 0..n {
                m[i][j] = if i == j { l[i] } else { k * (l[i] * l[j]).sqrt() };
            }
        }
        let (rp, rs) = (p.num("rp", 0.0), p.num("rs", 0.0));
        let w = ws.iter().enumerate().map(|(i, x)| (Coil::new(p.nets[x.0], p.nets[x.1], if i == 0 { rp } else { rs }, 0.0), x.0, x.1)).collect();
        Ok(Box::new(XfmrMulti { w, l, m, h: Vec::new(), st: Vec::new() }))
    }
}

impl Device for XfmrMulti {
    fn setup(&mut self, s: &mut Setup) {
        for (c, _, _) in self.w.iter_mut() {
            c.setup(s, "winding");
        }
        let n = self.w.len();
        self.h = (0..n).map(|i| (0..n).map(|j| s.entry(self.w[i].0.br, self.w[j].0.br)).collect()).collect();
        self.st = (0..n).map(|_| s.state_flux()).collect();
    }
    fn load(&mut self, cx: &mut LoadCtx) {
        let n = self.w.len();
        for (c, _, _) in &self.w {
            c.load(cx);
        }
        let _ = &self.l;
        for i in 0..n {
            let f: f64 = (0..n).map(|j| self.m[i][j] * cx.x[self.w[j].0.br]).sum();
            let (cq, ag0) = cx.integrate(self.st[i], f);
            for j in 0..n {
                cx.m[self.h[i][j]] -= ag0 * self.m[i][j];
            }
            cx.rhs[self.w[i].0.br] += cq - ag0 * f;
        }
    }
    fn pin_currents(&self, x: &[f64], _st: &States, out: &mut [f64]) {
        for v in out.iter_mut() {
            *v = 0.0;
        }
        for (c, a, b) in &self.w {
            let i = c.i(x);
            out[*a] += i;
            out[*b] -= i;
        }
    }
}

// ------------------------------------------------------- amplifier blocks

#[derive(Clone, Copy, Debug, PartialEq)]
enum AmpKind {
    /// inamp rg: target = ref + (v(rg1) - v(rg2)) + rf (i1 - i2)
    InampRg { rf: f64, rbuf: f64 },
    /// out = ref + gain (in+ - in- + vos), the input-referred offset with the sign the rg variant and the op-amp use
    Diff { gain: f64 },
    /// AD633: (x1 - x2)(y1 - y2)/scale + z
    Mult { scale: f64 },
    /// ACS712: vq + sens i (vcc / 5)
    Hall { sens: f64, rip: f64 },
    /// asensor: offset + sens x (ratiometric optional)
    Sensor { x: f64, sens: f64, offset: f64, ratio: bool, vref: f64 },
    /// audio: VDD/2 +- gain/2 vin (btl), VDD/2 + gain vin (se)
    Audio { gain: f64, sign: f64 },
    /// LM386: VS/2 + 30 k i(gain network)
    Lm386,
}

/// Target function. Node order: Y, then the pins listed in `tnodes`.
#[derive(Clone, Copy, Debug)]
struct AmpP {
    kind: AmpKind,
    rail: f64,
    vos: f64,
    /// slew limit of the pole node, as tau * slew (V): the pole current saturates at it,
    /// so dY/dt never exceeds `slew` (INFINITY = no limit)
    sv: f64,
    /// common-mode gain over differential gain (1 / CMRR), input referred
    cm: f64,
}

/// v: [Y, n1 .. n7]; nodes per kind:
/// InampRg: in+, in-, rg1, rg2, ref, v+, v-
/// Diff:    in+, in-, ref, v+, v-, -, -
/// Mult:    x1, x2, y1, y2, z, v+, v-
/// Hall:    ip+, ip-, vcc, gnd, -, -, -
/// Sensor:  vcc, gnd, -, ...
/// Audio:   in+, in-, vdd, gnd, -, -, -
/// Lm386:   g1, g8, vs, gnd, -, -, -
fn amp_target(p: &AmpP, v: &[f64], i: &mut [f64]) {
    for x in i.iter_mut() {
        *x = 0.0;
    }
    let (t, lo, hi) = amp_raw(p, v);
    let rail = p.rail.min(0.25 * (hi - lo).abs().max(1e-3));
    let tc = sclamp(t, lo + rail, hi - rail, 0.02);
    let e = v[0] - tc;
    i[0] = if p.sv.is_finite() { p.sv * (e / p.sv).cr_tanh() } else { e };
}

/// The target before its clamp, and the rails it is clamped to: (t, lo, hi), v as `amp_target`.
fn amp_raw(p: &AmpP, v: &[f64]) -> (f64, f64, f64) {
    match p.kind {
        AmpKind::InampRg { rf, rbuf } => {
            let (ip, im, r1, r2, rf_, vp, vn) = (v[1], v[2], v[3], v[4], v[5], v[6], v[7]);
            // buffer currents through rbuf, their targets carrying the input-referred error (buf_i)
            let d = 0.5 * (p.vos + p.cm * (0.5 * (ip + im) - 0.5 * (vp + vn)));
            let i1 = (ip + d - r1) / rbuf;
            let i2 = (im - d - r2) / rbuf;
            // the offset and common-mode error are input referred, in the input buffers
            (rf_ + (r1 - r2) + rf * (i1 - i2), vn, vp)
        }
        AmpKind::Diff { gain } => {
            let vcm = 0.5 * (v[1] + v[2]) - 0.5 * (v[4] + v[5]);
            (v[3] + gain * (v[1] - v[2] + p.vos + p.cm * vcm), v[5], v[4])
        }
        AmpKind::Mult { scale } => ((v[1] - v[2]) * (v[3] - v[4]) / scale + v[5], v[7], v[6]),
        AmpKind::Hall { sens, rip } => {
            let i_ip = (v[1] - v[2]) / rip;
            let vcc = v[3] - v[4];
            (v[4] + 0.5 * vcc + sens * i_ip * vcc / 5.0, v[4], v[3])
        }
        AmpKind::Sensor { x, sens, offset, ratio, vref } => {
            let vcc = v[1] - v[2];
            let o = offset + sens * x;
            (v[2] + if ratio { o * vcc / vref } else { o }, v[2], v[1])
        }
        AmpKind::Audio { gain, sign } => {
            let vdd = v[3] - v[4];
            (v[4] + 0.5 * vdd + sign * gain * (v[1] - v[2]), v[4], v[3])
        }
        AmpKind::Lm386 => {
            // current through the internal 150 ohm emitter resistor of the gain network
            let ig = ((v[5] - v[6]) - (v[1] - v[2])) / 150.0;
            let vs = v[3] - v[4];
            (v[4] + 0.5 * vs + 30e3 * ig, v[4], v[3])
        }
    }
}

/// d t / d v of `amp_raw` (each kind's target is linear or bilinear in the pin voltages, so this is exact) and the
/// places of lo and hi in v.
fn amp_raw_grad(p: &AmpP, v: &[f64], g: &mut [f64]) -> (usize, usize) {
    match p.kind {
        AmpKind::InampRg { rf, rbuf } => {
            // t = ref + (r1 - r2) + rf / rbuf (ip - im + 2 d - r1 + r2), 2 d = vos + cm ((ip + im) / 2 - (vp + vn) / 2)
            let k = rf / rbuf;
            let (gc, hc) = (0.5 * p.cm, -0.5 * p.cm * k);
            g[1] = k * (1.0 + gc);
            g[2] = k * (gc - 1.0);
            g[3] = 1.0 - k;
            g[4] = k - 1.0;
            g[5] = 1.0;
            g[6] = hc;
            g[7] = hc;
            (7, 6)
        }
        AmpKind::Diff { gain } => {
            g[1] = gain * (1.0 + 0.5 * p.cm);
            g[2] = gain * (0.5 * p.cm - 1.0);
            g[3] = 1.0;
            g[4] = -0.5 * gain * p.cm;
            g[5] = -0.5 * gain * p.cm;
            (5, 4)
        }
        AmpKind::Mult { scale } => {
            g[1] = (v[3] - v[4]) / scale;
            g[2] = -g[1];
            g[3] = (v[1] - v[2]) / scale;
            g[4] = -g[3];
            g[5] = 1.0;
            (7, 6)
        }
        AmpKind::Hall { sens, rip } => {
            g[1] = sens * (v[3] - v[4]) / (5.0 * rip);
            g[2] = -g[1];
            let k = sens * (v[1] - v[2]) / rip / 5.0;
            g[3] = 0.5 + k;
            g[4] = 0.5 - k;
            (4, 3)
        }
        AmpKind::Sensor { x, sens, offset, ratio, vref } => {
            let r = if ratio { (offset + sens * x) / vref } else { 0.0 };
            g[1] = r;
            g[2] = 1.0 - r;
            (2, 1)
        }
        AmpKind::Audio { gain, sign } => {
            g[1] = sign * gain;
            g[2] = -sign * gain;
            g[3] = 0.5;
            g[4] = 0.5;
            (4, 3)
        }
        AmpKind::Lm386 => {
            g[1] = -30e3 / 150.0;
            g[2] = 30e3 / 150.0;
            g[3] = 0.5;
            g[4] = 0.5;
            g[5] = 30e3 / 150.0;
            g[6] = -30e3 / 150.0;
            (4, 3)
        }
    }
}

/// num.rs `sclamp(x, lo, hi, w)` and its partial derivatives over x, lo and hi.
fn sclamp_d(x: f64, lo: f64, hi: f64, w: f64) -> (f64, f64, f64, f64) {
    if hi <= lo {
        return (0.5 * (lo + hi), 0.0, 0.5, 0.5);
    }
    // w' = min(w, (hi - lo) / 4)
    let (w2, dwl, dwh) = if 0.25 * (hi - lo) < w { (0.25 * (hi - lo), -0.25, 0.25) } else { (w, 0.0, 0.0) };
    // s = smax(x, lo, w'), m = smin(s, hi, w')
    let (d1, r1) = (x - lo, ((x - lo) * (x - lo) + w2 * w2).sqrt());
    let s = 0.5 * (x + lo + r1);
    let (sx, sl, sw) = (0.5 * (1.0 + d1 / r1), 0.5 * (1.0 - d1 / r1), 0.5 * w2 / r1);
    let (d2, r2) = (s - hi, ((s - hi) * (s - hi) + w2 * w2).sqrt());
    let m = 0.5 * (s + hi - r2);
    let (ms, mh, mw) = (0.5 * (1.0 - d2 / r2), 0.5 * (1.0 + d2 / r2), -0.5 * w2 / r2);
    let dw = ms * sw + mw;
    (m, ms * sx, ms * sl + dw * dwl, mh + dw * dwh)
}

/// The exact Jacobian of `amp_target` (row 0 of the n x n block `j`, the only row it drives): the clamp, the rails'
/// headroom and the slew tanh by the chain rule on `amp_raw_grad`.
fn amp_target_jac(p: &AmpP, v: &[f64], j: &mut [f64]) {
    let mut g = [0.0; 8];
    let (il, ih) = amp_raw_grad(p, v, &mut g);
    let (t, lo, hi) = amp_raw(p, v);
    // rail = min(p.rail, max(|hi - lo|, 1e-3) / 4)
    let q = 0.25 * (hi - lo).abs().max(1e-3);
    let (rail, drh) = if p.rail <= q { (p.rail, 0.0) } else { (q, if (hi - lo).abs() > 1e-3 { 0.25 * (hi - lo).signum() } else { 0.0 }) };
    let (tc, dx, da, db) = sclamp_d(t, lo + rail, hi - rail, 0.02);
    let e = v[0] - tc;
    let ge = if p.sv.is_finite() {
        let th = (e / p.sv).cr_tanh();
        1.0 - th * th
    } else {
        1.0
    };
    // a = lo + rail, b = hi - rail: d a / d lo = 1 - drh, d a / d hi = drh, d b / d lo = drh, d b / d hi = 1 - drh
    let mut dtc = [0.0; 8];
    for k in 1..8 {
        dtc[k] = dx * g[k];
    }
    dtc[il] += da * (1.0 - drh) + db * drh;
    dtc[ih] += da * drh + db * (1.0 - drh);
    j[0] = ge;
    for k in 1..8.min(j.len()) {
        j[k] = -ge * dtc[k];
    }
}

/// Input buffer of the rg inamp with its input-referred error: nodes [rg, v+, v-, in, other in];
/// `off` = (sign, vos, 1 / CMRR): rg follows in + sign (vos + vcm / CMRR) / 2.
fn buf_i(r: f64, off: (f64, f64, f64), v: &[f64], i: &mut [f64]) {
    let vcm = 0.5 * (v[3] + v[4]) - 0.5 * (v[1] + v[2]);
    let w = [v[0], v[1], v[2], v[3] + off.0 * 0.5 * (off.1 + off.2 * vcm)];
    out_stage(r, &w, i);
    i[4] = 0.0;
}

struct OutDef {
    pin: usize,
    vp: usize,
    vn: usize,
    r: f64,
    fd: FdBlock,
    pole: Option<Pole>,
    tgt: FdBlock,
    p: AmpP,
    tnodes: [usize; 7],
    /// switching (class D) output: the supply delivers the output power / eff instead of the
    /// output current (None = linear stage)
    eff: Option<f64>,
}

/// Class D output stage: nodes OUT, VP, VN, Y as `out_stage`, but the half bridge returns its
/// current to VN and the supply VP -> VN carries the delivered power / eff (signed per output,
/// so the two halves of a BTL pair add up to the load power).
fn out_stage_d(r: f64, eff: f64, v: &[f64], i: &mut [f64]) {
    let io = (v[0] - v[3]) / r;
    let p = -io * (v[0] - v[2]);
    let isup = p / (eff * smax(v[1] - v[2], 0.5, 0.05));
    i[0] = io;
    i[1] = isup;
    i[2] = -io - isup;
    i[3] = 0.0;
}

/// An audio amplifier's output in shutdown, pins [out, VDD, GND, pole]: the output stage is off (a 1 GOhm leak to the
/// pole), and the output transistors' body diodes clamp the pin to VDD + 0.6 V and GND - 0.6 V (0.2 Ohm once on, a
/// 25 mV knee). Nothing is converted: a class D stage draws no output power from VDD (its `out_stage_d` turned the
/// leak's current at a huge voltage into an absurd supply current). A speaker's voice coil carrying 0.1 A when SD
/// fell had nowhere to go but the leak: the outputs kicked to kV and the matrix went singular (E_SINGULAR at the SD
/// edge of a BTL amplifier with a speaker load); the diodes return that current to the supply, as the H-bridge does.
fn out_stage_off(v: &[f64], i: &mut [f64]) {
    const LEAK: f64 = 1e-9;
    const GON: f64 = 1.0 / 0.2;
    const VF: f64 = 0.6;
    const KNEE: f64 = 0.025;
    let io = (v[0] - v[3]) * LEAK;
    let hi = GON * KNEE * softplus((v[0] - v[1] - VF) / KNEE);
    let lo = GON * KNEE * softplus((v[2] - v[0] - VF) / KNEE);
    i[0] = io + hi - lo;
    i[1] = smax(-io, 0.0, 1e-7) - hi;
    i[2] = -smax(io, 0.0, 1e-7) + lo;
    i[3] = 0.0;
}

pub struct Amp {
    nets: Vec<usize>,
    outs: Vec<OutDef>,
    taus: Vec<f64>,
    /// Extra linear elements: (G2, conductance, pin a, pin b) with pin usize::MAX = internal/none.
    lin: Vec<(G2, f64, usize, usize)>,
    /// Bias / supply currents: (G2, current, pin a, pin b) a -> b, smooth at low voltage.
    isrc: Vec<(G2, f64, usize, usize)>,
    /// Input buffers of the rg inamp: nodes [rg pin, in pin, v+, v-] through rbuf.
    bufs: Vec<(FdBlock, usize, usize, f64)>,
    /// rg inamp: per buffer (other input pin, sign, vos, 1 / CMRR) of the input-referred error
    buf_off: Vec<Option<(usize, f64, f64, f64)>>,
    /// audioamp shutdown: (SD pin, GND pin) and the enabled state (SD high or open)
    sd: Option<(usize, usize)>,
    on: bool,
    /// LM386: in+/in- drive a Norton into the gain pins (VCCS): handles and pins.
    vccs: Option<([usize; 4], [usize; 4])>,
    readout: &'static str,
}

impl Amp {
    pub fn build(p: &Part) -> Result<Box<dyn Device>, Diag> {
        let i = |n: &str| idx(p, n);
        let mut a = Amp { nets: p.nets.clone(), outs: Vec::new(), taus: Vec::new(), lin: Vec::new(), isrc: Vec::new(), bufs: Vec::new(), buf_off: Vec::new(), sd: None, on: true, vccs: None, readout: "out" };
        let none = usize::MAX;
        let mk = |pin: usize, vp: usize, vn: usize, r: f64, kind: AmpKind, tn: [usize; 7], rail: f64, vos: f64| OutDef {
            pin,
            vp,
            vn,
            r,
            fd: FdBlock::default(),
            pole: None,
            tgt: FdBlock::default(),
            eff: None,
            p: AmpP { kind, rail, vos, sv: f64::INFINITY, cm: 0.0 },
            tnodes: tn,
        };
        match p.kind.as_str() {
            "inamp" => {
                let var = p.variant.as_deref().unwrap_or("rg");
                let (vp, vn) = (i("v+"), i("v-"));
                let (vos, cm) = (p.num("vos", 50e-6), 10f64.cr_powf(-p.num("cmrr_db", 100.0) / 20.0));
                if var == "rg" {
                    let rf = p.num("rf", 24.7e3);
                    let rbuf = 0.01;
                    let tn = [i("in+"), i("in-"), i("rg1"), i("rg2"), i("ref"), vp, vn];
                    let mut o = mk(i("out"), vp, vn, 1.0, AmpKind::InampRg { rf, rbuf }, tn, p.num("rail", 1.2), vos);
                    o.p.cm = cm;
                    a.outs.push(o);
                    a.bufs.push((FdBlock::default(), i("rg1"), i("in+"), rbuf));
                    a.bufs.push((FdBlock::default(), i("rg2"), i("in-"), rbuf));
                    a.buf_off.push(Some((i("in-"), 1.0, vos, cm)));
                    a.buf_off.push(Some((i("in+"), -1.0, vos, cm)));
                } else {
                    let tn = [i("in+"), i("in-"), i("ref"), vp, vn, none, none];
                    let mut o = mk(i("out"), vp, vn, 1.0, AmpKind::Diff { gain: p.num("gain", 1.0) }, tn, p.num("rail", 1.2), vos);
                    o.p.cm = cm;
                    a.outs.push(o);
                }
                // pole at gbw / gain (closed loop), slew-limited at `slew`, the slew tanh's range at least INAMP_SV_MIN
                let g = if var == "rg" { 10.0 } else { p.num("gain", 1.0).abs().max(1.0) };
                let tau = g / (2.0 * PI * p.num("gbw", 1e6));
                a.taus.push(tau);
                a.outs[0].p.sv = inamp_sv(p);
                a.isrc.push((G2::default(), p.num("iq", 1.3e-3), vp, vn));
            }
            "mult" => {
                let (vp, vn) = (i("v+"), i("v-"));
                let tn = [i("x1"), i("x2"), i("y1"), i("y2"), i("z"), vp, vn];
                a.outs.push(mk(i("w"), vp, vn, 1.0, AmpKind::Mult { scale: p.num("scale", 10.0) }, tn, 1.0, 0.0));
                a.taus.push(1.0 / (2.0 * PI * p.num("bw", 1e6)));
                a.isrc.push((G2::default(), 4e-3, vp, vn));
            }
            "isense_hall" => {
                let rip = p.num("r_ip", 1.2e-3);
                let (vcc, gnd) = (i("vcc"), i("gnd"));
                let tn = [i("ip+"), i("ip-"), vcc, gnd, none, none, none];
                // the internal signal (Y) drives FILT through 1.7 k; OUT buffers FILT
                let mut o = mk(i("out"), vcc, gnd, 10.0, AmpKind::Hall { sens: p.num("sens", 0.185), rip }, tn, 0.03, 0.0);
                o.pin = i("filt");
                o.r = 1.7e3;
                a.outs.push(o);
                a.taus.push(1.0 / (2.0 * PI * p.num("bw", 80e3)));
                a.lin.push((G2::default(), 1.0 / rip, i("ip+"), i("ip-")));
                a.bufs.push((FdBlock::default(), i("out"), i("filt"), 10.0));
                a.buf_off.push(None);
                a.isrc.push((G2::default(), 10e-3, vcc, gnd));
                a.readout = "out";
            }
            "asensor" => {
                let (vcc, gnd) = (i("VCC"), i("GND"));
                let tn = [vcc, gnd, none, none, none, none, none];
                let kind = AmpKind::Sensor {
                    x: p.num("x", 25.0),
                    sens: p.num("sens", 0.01),
                    offset: p.num("offset", if p.variant.as_deref() == Some("temp") || p.variant.is_none() { 0.0 } else { 0.0 }),
                    ratio: p.num("ratiometric", 0.0) >= 0.5,
                    vref: p.num("vcc_ref", 5.0),
                };
                a.outs.push(mk(i("OUT"), vcc, gnd, p.num("rout", 100.0), kind, tn, 0.02, 0.0));
                a.taus.push(p.num("tau", 0.0).max(1e-6));
                a.isrc.push((G2::default(), p.num("icc", 60e-6), vcc, gnd));
            }
            _ => {
                // audioamp
                let var = p.variant.as_deref().unwrap_or("btl");
                let gain = p.num("gain", 20.0);
                match var {
                    "lm386" => {
                        let (vs, gnd) = (i("VS"), i("GND"));
                        let tn = [i("GAIN1"), i("GAIN8"), vs, gnd, i("IN+"), i("IN-"), none];
                        a.outs.push(mk(i("OUT"), vs, gnd, 0.5, AmpKind::Lm386, tn, p.num("rail", 0.3), 0.0));
                        a.lin.push((G2::default(), 1.0 / 1.35e3, i("GAIN1"), i("GAIN8")));
                        a.lin.push((G2::default(), 1.0 / 150.0, i("GAIN1"), i("GAIN8")));
                        a.lin.push((G2::default(), 1.0 / 50e3, i("IN+"), gnd));
                        a.lin.push((G2::default(), 1.0 / 50e3, i("IN-"), gnd));
                        a.vccs = Some(([0; 4], [i("GAIN1"), i("GAIN8"), i("IN+"), i("IN-")]));
                        // BYP: bias divider tap, 15 k to ground (open BYP is defined)
                        a.lin.push((G2::default(), 1.0 / 15e3, i("BYP"), gnd));
                        // the gain pins sit on the emitters of the input stage: bias them weakly
                        a.lin.push((G2::default(), 1e-6, i("GAIN1"), gnd));
                        a.lin.push((G2::default(), 1e-6, i("GAIN8"), gnd));
                        a.isrc.push((G2::default(), p.num("iq", 4e-3), vs, gnd));
                    }
                    "se" => {
                        let (vdd, gnd) = (i("VDD"), i("GND"));
                        let tn = [i("IN"), gnd, vdd, gnd, none, none, none];
                        a.outs.push(mk(i("OUT"), vdd, gnd, 0.2, AmpKind::Audio { gain, sign: 1.0 }, tn, p.num("rail", 0.3), 0.0));
                        a.lin.push((G2::default(), 1.0 / 20e3, i("IN"), gnd));
                        // SD: active low, 300 k internal pull-up (open = on)
                        a.lin.push((G2::default(), 1.0 / 300e3, i("SD"), vdd));
                        a.sd = Some((i("SD"), gnd));
                        a.isrc.push((G2::default(), p.num("iq", 4e-3), vdd, gnd));
                    }
                    _ => {
                        let (vdd, gnd) = (i("VDD"), i("GND"));
                        let tn = [i("IN+"), i("IN-"), vdd, gnd, none, none, none];
                        // class D (PAM8302 / TPA2005): the supply draws the load power / eff
                        let eff = p.num("eff", 0.85);
                        for (pin, sign) in [("OUT+", 1.0), ("OUT-", -1.0)] {
                            let mut o = mk(i(pin), vdd, gnd, 0.2, AmpKind::Audio { gain: 0.5 * gain, sign }, tn, p.num("rail", 0.3), 0.0);
                            o.eff = Some(eff);
                            a.outs.push(o);
                        }
                        a.lin.push((G2::default(), 1.0 / 20e3, i("IN+"), gnd));
                        a.lin.push((G2::default(), 1.0 / 20e3, i("IN-"), gnd));
                        a.lin.push((G2::default(), 1.0 / 300e3, i("SD"), vdd));
                        a.sd = Some((i("SD"), gnd));
                        a.isrc.push((G2::default(), p.num("iq", 4e-3), vdd, gnd));
                    }
                }
                let tau = 1.0 / (2.0 * PI * 100e3);
                while a.taus.len() < a.outs.len() {
                    a.taus.push(tau);
                }
            }
        }
        while a.taus.len() < a.outs.len() {
            let t = a.taus[0];
            a.taus.push(t);
        }
        Ok(Box::new(a))
    }
    /// SD level with hysteresis (VIL 0.7 V / VIH 1.1 V above GND): Some(enabled) for audio amps with SD.
    fn sd_level(&self, x: &[f64]) -> Option<bool> {
        let (sd, gnd) = self.sd?;
        let v = x[self.nets[sd]] - x[self.nets[gnd]];
        Some(if self.on { v > 0.7 } else { v > 1.1 })
    }
    fn node(&self, pin: usize) -> usize {
        if pin == usize::MAX {
            0
        } else {
            self.nets[pin]
        }
    }
}

impl Device for Amp {
    fn setup(&mut self, s: &mut Setup) {
        for k in 0..self.outs.len() {
            let pole = Pole::setup(s, self.taus[k], "amplifier pole");
            let o = &self.outs[k];
            let tn: Vec<usize> = std::iter::once(pole.y).chain(o.tnodes.iter().map(|&p| self.node(p))).collect();
            let fd_t = FdBlock::new(s, &tn);
            let fd_o = FdBlock::new(s, &[self.node(o.pin), self.node(o.vp), self.node(o.vn), pole.y]);
            let o = &mut self.outs[k];
            o.tgt = fd_t;
            o.fd = fd_o;
            o.pole = Some(pole);
        }
        let nets = self.nets.clone();
        for (g, _, a, b) in self.lin.iter_mut().chain(self.isrc.iter_mut()) {
            *g = G2::new(s, nets[*a], nets[*b]);
        }
        let n = |p: usize| nets[p];
        for (k, (fd, rg, inp, _)) in self.bufs.iter_mut().enumerate() {
            // buffer: nodes [rg, v+, v-, in] (+ the other input for the input-referred error)
            let (vp, vn) = (self.outs[0].vp, self.outs[0].vn);
            *fd = match self.buf_off[k] {
                Some((other, ..)) => FdBlock::new(s, &[n(*rg), n(vp), n(vn), n(*inp), n(other)]),
                None => FdBlock::new(s, &[n(*rg), n(vp), n(vn), n(*inp)]),
            };
        }
        if let Some((h, pins)) = self.vccs.as_mut() {
            // current (v(in+) - v(in-)) / 150 into GAIN1, out of GAIN8
            *h = [s.entry(n(pins[0]), n(pins[2])), s.entry(n(pins[0]), n(pins[3])), s.entry(n(pins[1]), n(pins[2])), s.entry(n(pins[1]), n(pins[3]))];
        }
    }
    fn load(&mut self, cx: &mut LoadCtx) {
        let on = self.on;
        for o in self.outs.iter_mut() {
            // the slew limit is a rate: none in a DC solve
            let p = if cx.ag0 == 0.0 { AmpP { sv: f64::INFINITY, ..o.p } } else { o.p };
            // exact where the difference quotient crosses the clamp or the slew tanh (beta hunt HM1-2)
            o.tgt.load_exact(cx, |v, i| amp_target(&p, v, i), |v, j| amp_target_jac(&p, v, j));
            if let Some(pl) = &o.pole {
                pl.load(cx);
            }
            // shutdown: outputs high impedance, clamped by the body diodes (out_stage_off)
            match o.eff {
                _ if !on => o.fd.load(cx, out_stage_off),
                Some(eff) => o.fd.load(cx, |v, i| out_stage_d(o.r, eff, v, i)),
                None => o.fd.load(cx, |v, i| out_stage(o.r, v, i)),
            }
        }
        for (g, c, _, _) in &self.lin {
            g.conductance(cx, *c);
        }
        let kq = if on { 1.0 } else { 1e-3 };
        for (g, i0, _, _) in &self.isrc {
            let i0 = i0 * kq;
            let v = g.v(cx.x);
            let th = (v / 0.3).cr_tanh();
            let gg = i0 * (1.0 - th * th) / 0.3;
            g.conductance(cx, gg);
            g.current(cx, i0 * th - gg * v);
        }
        for (k, (fd, _, _, r)) in self.bufs.iter_mut().enumerate() {
            let r = *r;
            match self.buf_off[k] {
                Some((_, sg, vos, cm)) => fd.load(cx, |v, i| buf_i(r, (sg, vos, cm), v, i)),
                None => fd.load(cx, |v, i| out_stage(r, v, i)),
            }
        }
        if let Some((h, _)) = &self.vccs {
            let g = 1.0 / 150.0;
            // current leaving the part at GAIN1 = -g vd: stamp as source into GAIN1
            cx.m[h[0]] -= g;
            cx.m[h[1]] += g;
            cx.m[h[2]] += g;
            cx.m[h[3]] -= g;
        }
    }
    fn pin_currents(&self, x: &[f64], _st: &States, out: &mut [f64]) {
        for v in out.iter_mut() {
            *v = 0.0;
        }
        let nn = |p: usize| if p == usize::MAX { 0 } else { self.nets[p] };
        let mut i4 = [0.0; 5];
        let kq = if self.on { 1.0 } else { 1e-3 };
        for o in &self.outs {
            let y = o.pole.as_ref().map_or(0, |p| p.y);
            let w = [x[nn(o.pin)], x[nn(o.vp)], x[nn(o.vn)], x[y]];
            match o.eff {
                _ if !self.on => out_stage_off(&w, &mut i4),
                Some(eff) => out_stage_d(o.r, eff, &w, &mut i4),
                None => out_stage(o.r, &w, &mut i4),
            }
            out[o.pin] += i4[0];
            out[o.vp] += i4[1];
            out[o.vn] += i4[2];
        }
        for (g, c, a, b) in &self.lin {
            let i = g.v(x) * c;
            out[*a] += i;
            out[*b] -= i;
        }
        for (g, i0, a, b) in &self.isrc {
            let i = kq * i0 * (g.v(x) / 0.3).cr_tanh();
            out[*a] += i;
            out[*b] -= i;
        }
        for (k, (_, rg, inp, r)) in self.bufs.iter().enumerate() {
            let (vp, vn) = (self.outs[0].vp, self.outs[0].vn);
            match self.buf_off[k] {
                Some((other, sg, vos, cm)) => buf_i(*r, (sg, vos, cm), &[x[nn(*rg)], x[nn(vp)], x[nn(vn)], x[nn(*inp)], x[nn(other)]], &mut i4),
                None => out_stage(*r, &[x[nn(*rg)], x[nn(vp)], x[nn(vn)], x[nn(*inp)]], &mut i4),
            }
            out[*rg] += i4[0];
            out[vp] += i4[1];
            out[vn] += i4[2];
        }
        if let Some((_, pins)) = &self.vccs {
            let i = (x[nn(pins[2])] - x[nn(pins[3])]) / 150.0;
            out[pins[0]] -= i;
            out[pins[1]] += i;
        }
    }
    fn event(&self, a: &AcceptCtx) -> bool {
        !a.dc && self.sd_level(a.x).is_some_and(|on| on != self.on)
    }
    fn accept(&mut self, a: &AcceptCtx) -> bool {
        match self.sd_level(a.x) {
            Some(on) if on != self.on => {
                self.on = on;
                true
            }
            _ => false,
        }
    }
    fn save(&self) -> Vec<f64> {
        if self.sd.is_some() {
            vec![self.on as u8 as f64]
        } else {
            Vec::new()
        }
    }
    fn restore(&mut self, s: &[f64]) {
        if let (Some(_), Some(&on)) = (self.sd, s.first()) {
            self.on = on != 0.0;
        }
    }
    fn readouts(&self, x: &[f64], out: &mut Vec<(&'static str, f64)>) {
        if let Some(p) = self.outs.first().and_then(|o| o.pole.as_ref()) {
            out.push((self.readout, x[p.y]));
        }
        if self.sd.is_some() {
            out.push(("on", self.on as u8 as f64));
        }
    }
    fn update(&mut self, p: &Part) -> Result<bool, Diag> {
        // asensor: live measurand
        for o in self.outs.iter_mut() {
            if let AmpKind::Sensor { x, .. } = &mut o.p.kind {
                *x = p.num("x", *x);
                return Ok(true);
            }
        }
        Ok(false)
    }
}

// ----------------------------------------------------------------- digipot

pub struct Digipot {
    nets: Vec<usize>,
    pins: [usize; 3], // H (A), W, L (B)
    ctl: Vec<usize>,
    vss: usize,
    vdd: usize,
    gh: G2,
    gl: G2,
    r: f64,
    rw: f64,
    steps: f64,
    code: f64,
    /// `code` as last given in the part (live slider), and every other parameter as built
    code_param: f64,
    rest: (Option<String>, serde_json::Map<String, serde_json::Value>),
    mode: u8,
    lv: u8,
    shift: u32,
    nbits: u32,
    /// i2c: bit-level target (MCP4017, address `addr`) and its open-drain SDA pull-down
    i2c: Option<(super::models_a::I2cTarget, Contact)>,
}

impl Digipot {
    pub fn build(p: &Part) -> Result<Box<dyn Device>, Diag> {
        let var = p.variant.as_deref().unwrap_or("updown");
        let i = |n: &str| idx(p, n);
        let (pins, ctl, vss, vdd, mode) = match var {
            "spi" => ([i("P0A"), i("P0W"), i("P0B")], vec![i("nCS"), i("SCK"), i("SDI_SDO")], i("VSS"), i("VDD"), 1),
            "i2c" => ([i("W"), i("W"), i("B")], vec![i("SCL"), i("SDA")], i("VSS"), i("VDD"), 2),
            _ => ([i("VH"), i("VW"), i("VL")], vec![i("nINC"), i("U_nD"), i("nCS")], i("VSS"), i("VCC"), 0),
        };
        let steps = p.num("steps", match var {
            "spi" => 129.0,
            "i2c" => 128.0,
            _ => 100.0,
        });
        // MCP4017: fixed address 0101111; SDA pulls low through about 100 ohm (VOL 0.4 V at 3 mA)
        let i2c = (var == "i2c").then(|| (super::models_a::I2cTarget::new(p.num("addr", 47.0).round().clamp(0.0, 127.0) as u8), Contact::new(p.nets[i("SDA")], p.nets[i("VSS")], 100.0, 1e9, 20e-9, false)));
        Ok(Box::new(Digipot {
            nets: p.nets.clone(),
            pins,
            ctl,
            vss,
            vdd,
            gh: G2::default(),
            gl: G2::default(),
            r: p.num("r", 10e3),
            rw: p.num("r_w", 75.0),
            steps,
            code: p.num("code", 50.0).clampf(0.0, steps - 1.0),
            code_param: p.num("code", 50.0),
            rest: Self::rest(p),
            mode,
            lv: 0,
            shift: 0,
            nbits: 0,
            i2c,
        }))
    }
    fn rest(p: &Part) -> (Option<String>, serde_json::Map<String, serde_json::Value>) {
        let mut m = p.p.clone();
        m.remove("code");
        (p.variant.clone(), m)
    }
    fn f(&self) -> f64 {
        self.code / (self.steps - 1.0)
    }
    fn read(&self, x: &[f64]) -> u8 {
        let g = x[self.nets[self.vss]];
        let th = 0.5 * (x[self.nets[self.vdd]] - g);
        let mut b = 0;
        for (k, &pin) in self.ctl.iter().enumerate() {
            if x[self.nets[pin]] - g > th {
                b |= 1 << k;
            }
        }
        b
    }
    fn rs(&self) -> (f64, f64) {
        // (H - W, W - L); the wiper resistance is in series with W
        let f = self.f();
        (self.r * (1.0 - f) + self.rw, self.r * f + self.rw)
    }
}

impl Device for Digipot {
    fn setup(&mut self, s: &mut Setup) {
        let n = &self.nets;
        self.gh = G2::new(s, n[self.pins[0]], n[self.pins[1]]);
        self.gl = G2::new(s, n[self.pins[1]], n[self.pins[2]]);
        if let Some((_, sw)) = self.i2c.as_mut() {
            sw.setup(s);
        }
    }
    fn load(&mut self, cx: &mut LoadCtx) {
        let (rh, rl) = self.rs();
        if self.mode != 2 {
            self.gh.conductance(cx, 1.0 / rh);
        }
        self.gl.conductance(cx, 1.0 / rl);
        if let Some((_, sw)) = &self.i2c {
            sw.load(cx);
        }
    }
    fn has_breakpoints(&self) -> bool {
        self.i2c.is_some()
    }
    fn next_breakpoint(&self, t: f64) -> f64 {
        self.i2c.as_ref().map_or(f64::INFINITY, |(_, sw)| sw.next_breakpoint(t))
    }
    fn event(&self, a: &AcceptCtx) -> bool {
        !a.dc && !self.ctl.is_empty() && self.read(a.x) != self.lv
    }
    fn accept(&mut self, a: &AcceptCtx) -> bool {
        if self.ctl.is_empty() {
            return false;
        }
        let b = self.read(a.x);
        let prev = self.lv;
        self.lv = b;
        if let Some((tg, sw)) = self.i2c.as_mut() {
            // I2C: SCL bit 0, SDA bit 1; a write sets the wiper (7 bits, MCP4017), a read returns it
            let (scl, sda) = (b & 1 == 1, b >> 1 & 1 == 1);
            if a.dc {
                tg.set_levels(scl, sda);
                return sw.accept(a.t);
            }
            let old = self.code;
            let mask = if self.steps > 128.0 { 0xff } else { 0x7f };
            if let Some(w) = tg.step(scl, sda, (self.code.round() as u8) & mask) {
                self.code = ((w & mask) as f64).clampf(0.0, self.steps - 1.0);
            }
            let mut ch = self.code != old;
            if tg.low() != sw.closed() {
                sw.go(a.t, tg.low(), 0.0);
                ch = true;
            }
            return sw.accept(a.t) | ch;
        }
        if a.dc || b == prev {
            return false;
        }
        let fell = |k: u8| prev >> k & 1 == 1 && b >> k & 1 == 0;
        let rose = |k: u8| prev >> k & 1 == 0 && b >> k & 1 == 1;
        let old = self.code;
        if self.mode == 0 {
            // X9C: nINC falling while nCS low moves the wiper (U/nD high = up)
            if fell(0) && b >> 2 & 1 == 0 {
                let up = b >> 1 & 1 == 1;
                self.code = (self.code + if up { 1.0 } else { -1.0 }).clampf(0.0, self.steps - 1.0);
            }
        } else {
            // MCP41x1: 16-bit command on SCK rising while nCS low; 0000 00 dddddddddd = write wiper 0
            if rose(0) {
                self.shift = 0;
                self.nbits = 0;
            }
            if fell(0) {
                self.shift = 0;
                self.nbits = 0;
            }
            if b & 1 == 0 && rose(1) {
                self.shift = (self.shift << 1) | ((b >> 2) & 1) as u32;
                self.nbits += 1;
                if self.nbits == 16 {
                    let cmd = self.shift >> 10;
                    if cmd == 0 {
                        self.code = ((self.shift & 0x3ff) as f64).clampf(0.0, self.steps - 1.0);
                    }
                    self.nbits = 0;
                    self.shift = 0;
                }
            }
        }
        self.code != old
    }
    fn pin_currents(&self, x: &[f64], _st: &States, out: &mut [f64]) {
        for v in out.iter_mut() {
            *v = 0.0;
        }
        let (rh, rl) = self.rs();
        let ih = if self.mode != 2 { self.gh.v(x) / rh } else { 0.0 };
        let il = self.gl.v(x) / rl;
        out[self.pins[0]] += ih;
        out[self.pins[1]] += il - ih;
        out[self.pins[2]] -= il;
        if let Some((_, sw)) = &self.i2c {
            let i = sw.current(x);
            out[self.ctl[1]] += i;
            out[self.vss] -= i;
        }
    }
    fn readouts(&self, _x: &[f64], out: &mut Vec<(&'static str, f64)>) {
        out.push(("code", self.code));
    }
    fn update(&mut self, p: &Part) -> Result<bool, Diag> {
        // the code slider moves the wiper; editing another key must not undo what the
        // up/down or SPI interface did (r, steps, r_w: rebuild, wiper kept)
        let code = p.num("code", 50.0);
        if code != self.code_param {
            self.code_param = code;
            self.code = code.clampf(0.0, self.steps - 1.0);
        }
        Ok(Self::rest(p) == self.rest)
    }
    fn save(&self) -> Vec<f64> {
        let mut v = vec![self.code, self.lv as f64, self.shift as f64, self.nbits as f64];
        if let Some((tg, sw)) = &self.i2c {
            v.extend_from_slice(&tg.save());
            v.push(sw.closed() as u8 as f64);
        }
        v
    }
    fn restore(&mut self, s: &[f64]) {
        if let [code, lv, shift, nbits, ..] = *s {
            self.code = code.clampf(0.0, self.steps - 1.0);
            (self.lv, self.shift, self.nbits) = (lv as u8, shift as u32, nbits as u32);
        }
        if let (Some((tg, sw)), Some(r)) = (self.i2c.as_mut(), s.get(4..11)) {
            tg.restore(r);
            sw.set_now(r[6] != 0.0);
        }
    }
}

pub fn build(p: &Part) -> Result<Box<dyn Device>, Diag> {
    match p.kind.as_str() {
        "darr" => Darr::build(p),
        "timer556" => Timer556::build(p),
        "pot_dual" | "bridge_sensor" => Resistors::build(p),
        "xfmr_multi" => XfmrMulti::build(p),
        "digipot" => Digipot::build(p),
        _ => Amp::build(p),
    }
}

#[cfg(test)]
mod fx2_tests {
    use super::*;

    /// amp_target_jac against a central difference of amp_target, every kind, with the target swept from below the low
    /// rail through the clamp's corners to above the high one, in DC (no slew limit) and transient (beta FX2, HM1-2).
    #[test]
    fn amp_target_jacobian_is_exact() {
        let kinds = [
            AmpKind::InampRg { rf: 24.7e3, rbuf: 0.01 },
            AmpKind::Diff { gain: 100.0 },
            AmpKind::Mult { scale: 10.0 },
            AmpKind::Hall { sens: 0.185, rip: 1.2e-3 },
            AmpKind::Sensor { x: 25.0, sens: 0.01, offset: 0.1, ratio: true, vref: 5.0 },
            AmpKind::Audio { gain: 10.0, sign: -1.0 },
            AmpKind::Lm386,
        ];
        let mut worst = 0.0f64;
        for kind in kinds {
            for sv in [f64::INFINITY, 1.9] {
                // rail 1.2 V, 0.3 V, and one past a quarter of the supply (the headroom then follows the supply)
                for rail in [1.2, 0.3, 40.0] {
                    let p = AmpP { kind, rail, vos: 50e-6, sv, cm: 1e-5 };
                    let mut base = [0.0, 2.5, 2.5, 2.5, 2.5, 0.2, 5.0, -5.0];
                    match kind {
                        AmpKind::Hall { .. } | AmpKind::Audio { .. } | AmpKind::Lm386 => base[3..7].copy_from_slice(&[5.0, 0.0, 1.0, 1.0]),
                        AmpKind::Sensor { .. } => base[1..3].copy_from_slice(&[5.0, 0.0]),
                        AmpKind::Diff { .. } => base[4..6].copy_from_slice(&[5.0, -5.0]),
                        _ => {}
                    }
                    let mut g = [0.0; 8];
                    let (il, ih) = amp_raw_grad(&p, &base, &mut g);
                    let (lo, hi) = (base[il], base[ih]);
                    for step in 0..=400 {
                        let s = step as f64 / 400.0;
                        // the target from 30 % of the supply below lo to 30 % above hi, through the input in1
                        let want = lo + (hi - lo) * (1.6 * s - 0.3);
                        let mut v = base;
                        if g[1] != 0.0 {
                            v[1] += (want - amp_raw(&p, &base).0) / g[1];
                        }
                        for y in [want + 0.5, want - 3.0] {
                            v[0] = y;
                            let mut j = [0.0; 64];
                            amp_target_jac(&p, &v, &mut j);
                            let mut gv = [0.0; 8];
                            amp_raw_grad(&p, &v, &mut gv);
                            for c in 0..8 {
                                let f = |x: f64| {
                                    let mut w = v;
                                    w[c] = x;
                                    let mut i = [0.0; 8];
                                    amp_target(&p, &w, &mut i);
                                    i[0]
                                };
                                // the target moves 0.2 mV: a hundredth of the clamp's 20 mV corner (the difference's
                                // truncation error about 2e-5), and 2e5 times the round-off a gain of 2.47e6 gives an
                                // input at 2.5 V (1.1e-9 V)
                                let h = 2e-4 / gv[c].abs().max(1.0);
                                let fd = (f(v[c] + h) - f(v[c] - h)) / (2.0 * h);
                                let err = (fd - j[c]).abs() / (1.0 + fd.abs().max(j[c].abs()));
                                worst = worst.max(err);
                                assert!(err < 1e-4, "{kind:?} sv {sv} rail {rail} v {v:?} column {c}: exact {} difference {fd}", j[c]);
                            }
                        }
                    }
                }
            }
        }
        eprintln!("worst relative error of the exact Jacobian against a central difference: {worst:.2e}");
    }
}
