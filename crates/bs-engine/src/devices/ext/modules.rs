//! Sensor modules, RF parts and the rest (DEVICES_EXT B4, B6, B7, B13, B1):
//! `pir`, `ultrasonic`, `touch`, `mic`, `antenna`, `attenuator`, `balun`,
//! `saw`, `peltier`, `gas`, `ota`. (`irrx` and `rfamp` stay in TYPES for the
//! capability list; their models are in models_b.rs, which is asked first.)

use crate::math::CrMath as _;
use super::common::*;
use super::tables;
use crate::checks::DcInfo;
use crate::circuit::Part;
use crate::device::{Cap2, Device, DigitalValue, Edge, FdBlock, G2};
use crate::diag::Diag;
use crate::engine::{AcceptCtx, LoadCtx, Setup, States};
use crate::num::{smax, softplus};
use std::f64::consts::PI;

pub const TYPES: &[&str] = &["pir", "ultrasonic", "touch", "mic", "irrx", "antenna", "attenuator", "balun", "saw", "rfamp", "peltier", "gas", "ota"];

pub fn owns(kind: &str) -> bool {
    TYPES.contains(&kind)
}

fn idx(p: &Part, n: &str) -> usize {
    tables::names(&p.kind, p.variant.as_deref()).and_then(|t| t.iter().position(|x| *x == n)).unwrap_or_else(|| panic!("{} has no pin {n}", p.kind))
}

pub fn specs(kind: &str) -> Option<Vec<Spec>> {
    Some(match kind {
        "pir" => vec![range("motion", 0.0, 1.0), ge0("t_hold"), ge0("icc")],
        "ultrasonic" => vec![ge0("dist"), ge0("icc")],
        "touch" => vec![range("touch", 0.0, 1.0), ge0("t_resp")],
        "mic" => vec![any("sens"), any("spl"), gt0("tone_f"), ge0("i_d"), any("vbias"), any("sens_dbfs")],
        "antenna" => vec![gt0("r_rad"), any("x"), gt0("f0")],
        "attenuator" => vec![gt0("atten_db"), gt0("z0")],
        "balun" => vec![gt0("ratio"), gt0("lp"), range("k", 0.0, 1.0)],
        "saw" => vec![gt0("f0"), gt0("bw"), ge0("il_db"), gt0("z0")],
        "peltier" => vec![gt0("r"), any("seebeck"), gt0("rth")],
        "gas" => vec![gt0("r_h"), gt0("ppm"), gt0("r0"), gt0("ppm0"), any("k"), gt0("tau_heat")],
        "ota" => vec![gt0("rout")],
        _ => return None,
    })
}

pub fn dc_info(p: &Part) -> Option<DcInfo> {
    if !owns(&p.kind) {
        return None;
    }
    let n = p.pins.len();
    let groups = match p.kind.as_str() {
        "gas" => vec![vec![0, 1], vec![2, 3]],
        "balun" => vec![vec![0, 1], vec![2, 3]],
        "saw" => vec![vec![0, 2], vec![1, 2]],
        "antenna" if n == 1 => vec![vec![0, crate::checks::GND]],
        _ => vec![(0..n).collect()],
    };
    Some(DcInfo { groups, vbranches: vec![], ibranches: vec![], optional: vec![] })
}

fn supply(g: &G2, cx: &mut LoadCtx, i0: f64) {
    let v = g.v(cx.x);
    let th = (v / 0.3).cr_tanh();
    let gg = i0 * (1.0 - th * th) / 0.3;
    g.conductance(cx, gg);
    g.current(cx, i0 * th - gg * v);
}
fn supply_i(g: &G2, x: &[f64], i0: f64) -> f64 {
    i0 * (g.v(x) / 0.3).cr_tanh()
}

// ------------------------------------------------------- digital modules

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum ModKind {
    Pir,
    Sonar,
    Touch,
}

/// The PIR module's regulated output high level and its regulator's dropout (V).
const PIR_VREG: f64 = 3.3;
const PIR_DROPOUT: f64 = 0.2;

/// A module with one push-pull (or open collector) output and timed behaviour.
pub struct Module {
    kind: ModKind,
    nets: Vec<usize>,
    out: Drive,
    out_pin: usize,
    vcc: usize,
    gnd: usize,
    sup: G2,
    pull: G2,
    lvl: Edge,
    icc: f64,
    // pir
    motion: bool,
    t_hold: f64,
    t_off: f64,
    // sonar
    trig: Option<usize>,
    trig_hi: bool,
    t_trig: f64,
    dist: f64,
    echo: (f64, f64),
    // touch
    touch: bool,
    t_resp: f64,
    toggled: bool,
    pend: Option<(f64, bool)>,
    io: [Option<usize>; 2], // AHLB, TOG
    t_acc: f64,
}

impl Module {
    pub fn build(p: &Part) -> Result<Box<dyn Device>, Diag> {
        let i = |n: &str| idx(p, n);
        let n = &p.nets;
        let (kind, out_pin, vcc, gnd, icc) = match p.kind.as_str() {
            "pir" => (ModKind::Pir, i("OUT"), i("VCC"), i("GND"), p.num("icc", 65e-6)),
            "ultrasonic" => (ModKind::Sonar, i("ECHO"), i("VCC"), i("GND"), p.num("icc", 2e-3)),
            _ => (ModKind::Touch, i("Q"), i("VDD"), i("VSS"), 2e-6),
        };
        let motion = p.num("motion", 0.0) >= 0.5;
        Ok(Box::new(Module {
            kind,
            nets: n.clone(),
            out: Drive::new(n[out_pin], n[vcc], n[gnd]),
            out_pin,
            vcc,
            gnd,
            sup: G2::default(),
            pull: G2::default(),
            lvl: Edge::new(0.0, 1e-6),
            icc,
            motion,
            t_hold: p.num("t_hold", 2.0),
            t_off: if motion { f64::INFINITY } else { -1.0 },
            trig: (kind == ModKind::Sonar).then(|| i("TRIG")),
            trig_hi: false,
            t_trig: 0.0,
            dist: p.num("dist", 0.5),
            echo: (f64::INFINITY, f64::INFINITY),
            touch: p.num("touch", 0.0) >= 0.5,
            t_resp: p.num("t_resp", 60e-3),
            toggled: false,
            pend: None,
            io: if kind == ModKind::Touch { [Some(i("AHLB")), Some(i("TOG"))] } else { [None, None] },
            t_acc: 0.0,
        }))
    }
    fn v(&self, x: &[f64], pin: usize) -> f64 {
        x[self.nets[pin]] - x[self.nets[self.gnd]]
    }
    /// (g, w, c) of the output drive at time t and solution x.
    fn drive(&self, t: f64, x: &[f64]) -> (f64, f64, f64) {
        let s = self.lvl.value(t);
        match self.kind {
            // PIR modules have a 3.3 V regulator (HC-SR501: an HT7133 from VCC 4.5 to 20 V): output high = 3.3 V. The
            // regulator's output follows VCC less its dropout below that and is 0 with no supply: the output was 3.3 V
            // with VCC unconnected or at 0 V. Piecewise linear in VCC, the same arithmetic as before at VCC >= 3.5 V.
            ModKind::Pir => {
                let vs = self.v(x, self.vcc);
                if vs >= PIR_VREG + PIR_DROPOUT {
                    (1.0 / 100.0, 0.0, PIR_VREG * s)
                } else if vs > PIR_DROPOUT {
                    (1.0 / 100.0, s, -PIR_DROPOUT * s)
                } else {
                    (1.0 / 100.0, 0.0, 0.0)
                }
            }
            _ => (1.0 / 50.0, s, 0.0),
        }
    }
    fn level_now(&self, t: f64, x: &[f64]) -> bool {
        match self.kind {
            ModKind::Pir => self.motion || t < self.t_off,
            ModKind::Sonar => t >= self.echo.0 && t < self.echo.1,
            ModKind::Touch => {
                let active_low = self.io[0].is_some_and(|p| self.v(x, p) > 0.5 * self.v(x, self.vcc));
                let tog = self.io[1].is_some_and(|p| self.v(x, p) > 0.5 * self.v(x, self.vcc));
                let on = if tog { self.toggled } else { self.touch };
                on != active_low
            }
        }
    }
}

impl Device for Module {
    fn setup(&mut self, s: &mut Setup) {
        self.out.setup(s);
        let n = &self.nets;
        self.sup = G2::new(s, n[self.vcc], n[self.gnd]);
        self.pull = match self.trig {
            Some(tg) => G2::new(s, n[tg], n[self.gnd]),
            None => G2::new(s, n[self.gnd], n[self.gnd]),
        };
    }
    fn load(&mut self, cx: &mut LoadCtx) {
        let (g, w, c) = self.drive(cx.t, cx.x);
        self.out.load(cx, g, w, c);
        supply(&self.sup, cx, self.icc);
        self.pull.conductance(cx, 1e-6);
    }
    fn event(&self, a: &AcceptCtx) -> bool {
        match (self.kind, self.trig) {
            (ModKind::Sonar, Some(tg)) => !a.dc && (self.v(a.x, tg) > 1.5) != self.trig_hi,
            _ => false,
        }
    }
    fn accept(&mut self, a: &AcceptCtx) -> bool {
        let t = a.t;
        self.t_acc = t;
        let mut ch = false;
        if let Some(tg) = self.trig {
            let hi = self.v(a.x, tg) > 1.5;
            if hi != self.trig_hi {
                self.trig_hi = hi;
                if hi {
                    self.t_trig = t;
                } else if t - self.t_trig >= 10e-6 - 1e-9 && !a.dc {
                    let start = t + 0.25e-3;
                    self.echo = (start, start + 2.0 * self.dist / 343.0);
                    ch = true;
                }
            }
        }
        if let Some((tp, v)) = self.pend {
            if t >= tp - 1e-12 {
                self.pend = None;
                self.touch = v;
                if v {
                    self.toggled = !self.toggled;
                }
                ch = true;
            }
        }
        let want = self.level_now(t + 1e-12, a.x) as u8 as f64;
        if want != self.lvl.target {
            if a.dc {
                self.lvl = Edge { from: want, target: want, t0: -1.0, tr: self.lvl.tr };
            } else {
                self.lvl.go(t, want);
            }
            ch = true;
        }
        ch
    }
    fn has_breakpoints(&self) -> bool {
        true
    }
    fn next_breakpoint(&self, t: f64) -> f64 {
        let mut b = self.lvl.next_breakpoint(t);
        let tp = self.pend.map_or(f64::INFINITY, |p| p.0);
        for c in [self.t_off, self.echo.0, self.echo.1, tp] {
            if c > t && c < b {
                b = c;
            }
        }
        b
    }
    fn pin_currents(&self, x: &[f64], _st: &States, out: &mut [f64]) {
        for v in out.iter_mut() {
            *v = 0.0;
        }
        let (g, w, c) = self.drive(self.t_acc, x);
        let (i, ih, il) = self.out.currents(x, g, w, c);
        out[self.out_pin] += i;
        out[self.vcc] += ih;
        out[self.gnd] += il;
        let is = supply_i(&self.sup, x, self.icc);
        out[self.vcc] += is;
        out[self.gnd] -= is;
        if let Some(tg) = self.trig {
            let ip = self.pull.v(x) * 1e-6;
            out[tg] += ip;
            out[self.gnd] -= ip;
        }
    }
    fn readouts(&self, _x: &[f64], out: &mut Vec<(&'static str, f64)>) {
        out.push(("out", self.lvl.target));
    }
    fn digital(&self, out: &mut Vec<DigitalValue>) {
        out.push(DigitalValue::bit("out", self.lvl.target > 0.5));
    }
    fn update(&mut self, p: &Part) -> Result<bool, Diag> {
        match self.kind {
            ModKind::Pir => {
                let m = p.num("motion", 0.0) >= 0.5;
                if m != self.motion {
                    self.motion = m;
                    self.t_off = if m { f64::INFINITY } else { self.t_acc + self.t_hold };
                }
            }
            ModKind::Sonar => self.dist = p.num("dist", self.dist),
            ModKind::Touch => {
                let t = p.num("touch", 0.0) >= 0.5;
                if t != self.touch {
                    self.pend = Some((self.t_acc + self.t_resp, t));
                }
            }
        }
        Ok(true)
    }
}

// --------------------------------------------------------------------- mic

pub struct Mic {
    nets: Vec<usize>,
    mems: bool,
    out: usize,
    gnd: usize,
    vdd: Option<usize>,
    g2: G2,
    drv: Drive,
    sup: G2,
    amp: f64,
    f: f64,
    i_d: f64,
    vbias: f64,
}

impl Mic {
    pub fn build(p: &Part) -> Result<Box<dyn Device>, Diag> {
        let var = p.variant.as_deref().unwrap_or("electret");
        if var == "mems_pdm" {
            return PdmMic::build(p);
        }
        let mems = var == "mems_analog";
        let n = &p.nets;
        let (out, gnd, vdd) = if mems { (idx(p, "OUT"), idx(p, "GND"), Some(idx(p, "VDD"))) } else { (idx(p, "out"), idx(p, "gnd"), None) };
        let v1pa = 10f64.cr_powf(p.num("sens", -42.0) / 20.0);
        let amp = v1pa * 10f64.cr_powf((p.num("spl", 94.0) - 94.0) / 20.0) * 2f64.sqrt();
        Ok(Box::new(Mic {
            nets: n.clone(),
            mems,
            out,
            gnd,
            vdd,
            g2: G2::default(),
            drv: Drive::new(n[out], vdd.map_or(n[gnd], |v| n[v]), n[gnd]),
            sup: G2::default(),
            amp,
            f: p.num("tone_f", 1e3),
            i_d: p.num("i_d", 0.5e-3),
            vbias: p.num("vbias", 0.9),
        }))
    }
    fn vs(&self, t: f64) -> f64 {
        self.amp * (2.0 * PI * self.f * t).cr_sin()
    }
    /// electret: JFET drain current i_d + v_sound / 2.2 k (the datasheet sensitivity is the output
    /// voltage into the standard 2.2 k load), saturating near 0 V.
    fn ie(&self, v: f64, t: f64) -> (f64, f64) {
        let th = (v / 0.3).cr_tanh();
        let i0 = (self.i_d + self.vs(t) / 2.2e3).max(0.0);
        (i0 * th, i0 * (1.0 - th * th) / 0.3)
    }
}

impl Device for Mic {
    fn setup(&mut self, s: &mut Setup) {
        let n = &self.nets;
        self.g2 = G2::new(s, n[self.out], n[self.gnd]);
        self.drv.setup(s);
        if let Some(v) = self.vdd {
            self.sup = G2::new(s, n[v], n[self.gnd]);
        }
    }
    fn load(&mut self, cx: &mut LoadCtx) {
        if self.mems {
            self.drv.load(cx, 1.0 / 200.0, 0.0, self.vbias + self.vs(cx.t));
            supply(&self.sup, cx, 150e-6);
        } else {
            let v = self.g2.v(cx.x);
            let (i, g) = self.ie(v, cx.t);
            self.g2.conductance(cx, g + 1e-9);
            self.g2.current(cx, i - g * v);
        }
    }
    fn max_step(&self) -> f64 {
        1.0 / (20.0 * self.f)
    }
    fn pin_currents(&self, x: &[f64], _st: &States, out: &mut [f64]) {
        for v in out.iter_mut() {
            *v = 0.0;
        }
        // pin currents at the last solution (the tone phase is not stored: use the DC part)
        if self.mems {
            let (i, ih, il) = self.drv.currents(x, 1.0 / 200.0, 0.0, self.vbias);
            out[self.out] += i;
            if let Some(v) = self.vdd {
                out[v] += ih + supply_i(&self.sup, x, 150e-6);
            }
            out[self.gnd] += il - supply_i(&self.sup, x, 150e-6) * self.vdd.is_some() as u8 as f64;
        } else {
            let i = self.ie(self.g2.v(x), 0.0).0;
            out[self.out] += i;
            out[self.gnd] -= i;
        }
    }
}

// ------------------------------------------------------------- rf passives

/// Linear RLC network between pins: elements (kind, a, b, value): kind 0 = R, 1 = L (branch), 2 = C.
pub struct Rlc {
    nets: Vec<usize>,
    el: Vec<(u8, usize, usize, f64)>,
    g: Vec<G2>,
    coils: Vec<Coil>,
    caps: Vec<Cap2>,
    mutual: Option<(f64, usize, usize, [usize; 2], [usize; 2])>,
    internal_nodes: usize,
    inodes: Vec<usize>,
}

impl Rlc {
    pub fn build(p: &Part) -> Result<Box<dyn Device>, Diag> {
        let n = p.pins.len();
        let mut el: Vec<(u8, usize, usize, f64)> = Vec::new();
        let mut internal = 0;
        let mut mutual = None;
        // internal nodes are numbered n, n+1, ...
        match p.kind.as_str() {
            "antenna" => {
                let (r, x, f0) = (p.num("r_rad", 50.0), p.num("x", 0.0), p.num("f0", 2.45e9));
                let (a, b) = if n == 1 { (0, usize::MAX) } else { (0, 1) };
                if x == 0.0 {
                    el.push((0, a, b, r));
                } else {
                    internal = 1;
                    el.push((0, a, n, r));
                    if x > 0.0 {
                        el.push((1, n, b, x / (2.0 * PI * f0)));
                    } else {
                        el.push((2, n, b, 1.0 / (2.0 * PI * f0 * -x)));
                    }
                }
            }
            "attenuator" => {
                let k = 10f64.cr_powf(p.num("atten_db", 10.0) / 20.0);
                let z0 = p.num("z0", 50.0);
                let rsh = z0 * (k + 1.0) / (k - 1.0);
                let rse = z0 * (k * k - 1.0) / (2.0 * k);
                el.push((0, 0, 2, rsh));
                el.push((0, 0, 1, rse));
                el.push((0, 1, 2, rsh));
            }
            "saw" => {
                let (f0, bw, il, z0) = (p.num("f0", 433.92e6), p.num("bw", 1e6), p.num("il_db", 2.5), p.num("z0", 50.0));
                let r = 2.0 * z0 * (10f64.cr_powf(il / 20.0) - 1.0);
                let l = (f0 / bw) * (2.0 * z0 + r) / (2.0 * PI * f0);
                let c = 1.0 / ((2.0 * PI * f0).cr_powi(2) * l);
                internal = 2;
                // IN - R - C - L - OUT: the tiny motional C sits between internal nodes so the
                // AC linearization (G + jwC from two loads) keeps its precision
                el.push((0, 0, n, r.max(1e-3)));
                el.push((2, n, n + 1, c));
                el.push((1, n + 1, 1, l));
            }
            _ => {
                // balun: primary UNBAL-GND, secondary BAL+ - BAL-, turns ratio from the variant
                let ratio = match p.variant.as_deref() {
                    Some("1:2") => 2f64.sqrt(),
                    Some("1:4") => 2.0,
                    _ => p.num("ratio", 1.0),
                };
                let lp = p.num("lp", 200e-9);
                let k = p.num("k", 0.9999);
                el.push((1, 0, 1, lp));
                el.push((1, 2, 3, lp * ratio * ratio));
                mutual = Some((k * (lp * lp * ratio * ratio).sqrt(), 0, 1, [0; 2], [0; 2]));
            }
        }
        Ok(Box::new(Rlc { nets: p.nets.clone(), el, g: Vec::new(), coils: Vec::new(), caps: Vec::new(), mutual, internal_nodes: internal, inodes: Vec::new() }))
    }
    fn node(&self, k: usize) -> usize {
        if k == usize::MAX {
            0
        } else if k < self.nets.len() {
            self.nets[k]
        } else {
            self.inodes[k - self.nets.len()]
        }
    }
}

impl Device for Rlc {
    fn setup(&mut self, s: &mut Setup) {
        for _ in 0..self.internal_nodes {
            let n = s.internal("rf");
            self.inodes.push(n);
        }
        let els = self.el.clone();
        for (kind, a, b, _) in els {
            let (na, nb) = (self.node(a), self.node(b));
            match kind {
                0 => self.g.push(G2::new(s, na, nb)),
                1 => {
                    let mut c = Coil::new(na, nb, 0.0, 0.0);
                    c.setup(s, "rf");
                    self.coils.push(c);
                }
                _ => self.caps.push(Cap2::new(s, na, nb)),
            }
        }
        if let Some((_, i, j, h, st)) = self.mutual.as_mut() {
            let (bi, bj) = (self.coils[*i].br, self.coils[*j].br);
            *h = [s.entry(bi, bj), s.entry(bj, bi)];
            *st = [s.state_flux(), s.state_flux()];
        }
    }
    fn load(&mut self, cx: &mut LoadCtx) {
        let (mut gi, mut li, mut ci) = (0, 0, 0);
        for e in &self.el {
            match e.0 {
                0 => {
                    self.g[gi].conductance(cx, 1.0 / e.3);
                    gi += 1;
                }
                1 => {
                    if self.mutual.is_none() {
                        self.coils[li].load_l(cx, e.3);
                    } else {
                        self.coils[li].load_l(cx, 0.0);
                    }
                    li += 1;
                }
                _ => {
                    self.caps[ci].load(cx, e.3);
                    ci += 1;
                }
            }
        }
        if let Some((m, i, j, h, st)) = self.mutual {
            // balun: the two inductances are elements 0 and 1
            let ls = [self.el[0].3, self.el[1].3];
            let (bi, bj) = (self.coils[i].br, self.coils[j].br);
            let (ii, ij) = (cx.x[bi], cx.x[bj]);
            let f1 = ls[i] * ii + m * ij;
            let f2 = m * ii + ls[j] * ij;
            let (c1, ag0) = cx.integrate(st[0], f1);
            let (c2, _) = cx.integrate(st[1], f2);
            cx.m[self.coils[i].h_br_br()] -= ag0 * ls[i];
            cx.m[self.coils[j].h_br_br()] -= ag0 * ls[j];
            cx.m[h[0]] -= ag0 * m;
            cx.m[h[1]] -= ag0 * m;
            cx.rhs[bi] += c1 - ag0 * f1;
            cx.rhs[bj] += c2 - ag0 * f2;
        }
    }
    fn pin_currents(&self, x: &[f64], st: &States, out: &mut [f64]) {
        for v in out.iter_mut() {
            *v = 0.0;
        }
        let n = self.nets.len();
        let (mut gi, mut li, mut ci) = (0, 0, 0);
        for e in &self.el {
            let i = match e.0 {
                0 => {
                    gi += 1;
                    self.g[gi - 1].v(x) / e.3
                }
                1 => {
                    li += 1;
                    self.coils[li - 1].i(x)
                }
                _ => {
                    ci += 1;
                    self.caps[ci - 1].current(st)
                }
            };
            if e.1 < n {
                out[e.1] += i;
            }
            if e.2 < n {
                out[e.2] -= i;
            }
        }
    }
}

// ----------------------------------------------------------------- peltier

pub struct Peltier {
    coil: Coil,
    th: usize,
    st: usize,
    h: [usize; 3],
    r: f64,
    s: f64,
    rth: f64,
    cth: f64,
}

impl Peltier {
    pub fn build(p: &Part) -> Result<Box<dyn Device>, Diag> {
        let r = p.num("r", 2.0);
        Ok(Box::new(Peltier { coil: Coil::new(p.nets[0], p.nets[1], r, 0.0), th: 0, st: 0, h: [0; 3], r, s: p.num("seebeck", 0.05), rth: p.num("rth", 1.0), cth: 5.0 }))
    }
}

impl Device for Peltier {
    fn setup(&mut self, s: &mut Setup) {
        self.coil.setup(s, "module");
        self.th = s.internal("dT");
        self.st = s.state_charge();
        let br = self.coil.br;
        self.h = [s.entry(self.th, self.th), s.entry(br, self.th), s.entry(self.th, br)];
    }
    fn load(&mut self, cx: &mut LoadCtx) {
        // v = r i + S dT ; cth d(dT)/dt + dT / rth = S T i - i^2 r / 2 (T = 300 K)
        self.coil.load(cx);
        cx.m[self.h[1]] -= self.s;
        let i = cx.x[self.coil.br];
        let dt = cx.x[self.th];
        let q = self.s * 300.0 * i - 0.5 * i * i * self.r;
        let dq = self.s * 300.0 - i * self.r;
        cx.m[self.h[0]] += 1.0 / self.rth;
        cx.m[self.h[2]] -= dq;
        cx.rhs[self.th] += q - dq * i;
        let (cq, ag0) = cx.integrate(self.st, self.cth * dt);
        if ag0 != 0.0 {
            cx.m[self.h[0]] += ag0 * self.cth;
            cx.rhs[self.th] -= cq - ag0 * self.cth * dt;
        }
    }
    fn pin_currents(&self, x: &[f64], _st: &States, out: &mut [f64]) {
        let i = self.coil.i(x);
        out[0] = i;
        out[1] = -i;
    }
    fn readouts(&self, x: &[f64], out: &mut Vec<(&'static str, f64)>) {
        out.push(("dT", x[self.th]));
    }
}

// --------------------------------------------------------------------- gas

pub struct Gas {
    nets: Vec<usize>,
    gh: G2,
    gs: G2,
    rh: f64,
    rs_clean: f64,
    tau: f64,
    warm: f64,
    p_ref: f64,
}

/// Datasheet sensitivity curve per variant as Rs = r0 (ppm / ppm0)^-k: (r0, ppm0, k). Fits of the log-log curves
/// of the MQ datasheets (Rs / R0 = (ppm / a)^(1 / b), the widely used MQUnifiedsensor fits): MQ-2 LPG
/// (a 574.25, b -2.222, R0 ~ 10 k), MQ-135 CO2 (a 116.6, b -2.769, R0 ~ 76.6 k), MQ-7 CO (a 99.04, b -1.518,
/// R0 ~ 10 k). A part's own r0 / ppm0 / k win.
pub fn gas_curve(variant: Option<&str>) -> (f64, f64, f64) {
    match variant {
        Some("mq135") => (76.6e3, 116.6, 1.0 / 2.769),
        Some("mq7") => (10e3, 99.04, 1.0 / 1.518),
        _ => (10e3, 574.25, 1.0 / 2.222),
    }
}

/// The warm sensor's resistance from its curve, Rs = r0 (ppm / ppm0)^-k, with the variant's curve for the keys the part
/// does not set.
pub fn gas_rs(p: &Part) -> f64 {
    let (r0, ppm0, k) = gas_curve(p.variant.as_deref());
    p.num("r0", r0) * (p.num("ppm", 100.0) / p.num("ppm0", ppm0)).cr_powf(-p.num("k", k))
}

/// `E_PARAM` when the curve gives no finite resistance above 0 (a k of 1e6 puts (ppm / ppm0)^-k at infinity or 0). A real
/// sensing layer is a finite resistor (the MQ data sheets: a few kOhm to a few MOhm over the rated range), and an Rs of
/// infinity or 0 put a non-finite value on the rs readout or an infinite conductance in the matrix.
pub fn gas_rs_check(p: &Part) -> Result<f64, Diag> {
    let rs = gas_rs(p);
    if rs.is_finite() && rs > 0.0 {
        return Ok(rs);
    }
    let (_, ppm0, k) = gas_curve(p.variant.as_deref());
    Err(param_err(
        p,
        "k",
        format!(
            "{} (gas) sensor curve r0 (ppm / ppm0)^-k gives Rs = {} with k = {}, ppm = {} and ppm0 = {}: no finite resistance above 0.",
            p.id,
            fmt(rs),
            fmt(p.num("k", k)),
            fmt(p.num("ppm", 100.0)),
            fmt(p.num("ppm0", ppm0))
        ),
        format!("Set {} k to the slope of its data sheet curve (about 0.3 to 0.7 for the MQ sensors), or bring ppm closer to ppm0.", p.id),
    ))
}

impl Gas {
    pub fn build(p: &Part) -> Result<Box<dyn Device>, Diag> {
        let rh = p.num("r_h", 33.0);
        let rs = gas_rs_check(p)?;
        Ok(Box::new(Gas { nets: p.nets.clone(), gh: G2::default(), gs: G2::default(), rh, rs_clean: rs, tau: p.num("tau_heat", 30.0), warm: 0.0, p_ref: 25.0 / rh }))
    }
    fn rs(&self) -> f64 {
        // a cold sensor reads 10x high
        self.rs_clean * (1.0 + 9.0 * (1.0 - self.warm.clamp(0.0, 1.0)))
    }
}

impl Device for Gas {
    fn setup(&mut self, s: &mut Setup) {
        let n = &self.nets;
        self.gh = G2::new(s, n[0], n[1]);
        self.gs = G2::new(s, n[2], n[3]);
    }
    fn load(&mut self, cx: &mut LoadCtx) {
        self.gh.conductance(cx, 1.0 / self.rh);
        self.gs.conductance(cx, 1.0 / self.rs());
    }
    fn accept(&mut self, a: &AcceptCtx) -> bool {
        let v = self.gh.v(a.x);
        let p = v * v / self.rh;
        let target = (p / self.p_ref).min(1.5);
        let h = (a.t - a.t_prev).max(0.0);
        let old = self.warm;
        self.warm = if a.dc { target } else { target + (self.warm - target) * (-h / self.tau).cr_exp() };
        (self.warm - old).abs() > 1e-3
    }
    fn pin_currents(&self, x: &[f64], _st: &States, out: &mut [f64]) {
        let ih = self.gh.v(x) / self.rh;
        let is = self.gs.v(x) / self.rs();
        out[0] = ih;
        out[1] = -ih;
        out[2] = is;
        out[3] = -is;
    }
    fn readouts(&self, _x: &[f64], out: &mut Vec<(&'static str, f64)>) {
        out.push(("rs", self.rs()));
        out.push(("warm", self.warm));
    }
    fn save(&self) -> Vec<f64> {
        vec![self.warm]
    }
    fn restore(&mut self, s: &[f64]) {
        if let Some(&w) = s.first() {
            self.warm = w;
        }
    }
    fn update(&mut self, p: &Part) -> Result<bool, Diag> {
        // the same curve as `build`, the variant's for the keys the part does not set (it read 10 kOhm, 1000 ppm and
        // 0.4 here, so a live ppm edit on an MQ-135 or MQ-7 left the variant's curve and the live view no longer matched
        // Simulate)
        self.rs_clean = gas_rs_check(p)?;
        Ok(true)
    }
}

// --------------------------------------------------------------------- ota

/// Nodes: in+, in-, iabc, out, v+, v-. Iabc = current into the iabc pin
/// (pin at V(v-) + 1.2 V behind 100 ohm); Iout = Iabc tanh(vd / 2VT) out of OUT.
/// `rout` is the output resistance at Iabc = `OTA_ROUT_IABC` (500 uA, the CA3080 data sheet condition): the output
/// mirrors' Early effect makes it scale as 1 / Iabc, and it returns to mid-supply (the mirror from v+ and the one from v-
/// each carry Iabc / 2 at balance), so with Iabc = 0 the output leaks nothing (LM13700: 0.2 nA typ, 100 nA max; beta W1-12).
pub const OTA_ROUT_IABC: f64 = 500e-6;
fn ota_i(rout: f64, v: &[f64], i: &mut [f64]) {
    let vd = v[0] - v[1];
    // bias current into IABC: the pin sits at V(v-) + 1.2 V behind 100 ohm (smooth turn-on)
    let iabc = 0.05 * softplus((v[2] - v[5] - 1.2) / 0.05) / 100.0;
    // output current delivered out of OUT; positive is sourced from v+, negative sunk into v-
    let io = iabc * (vd / (2.0 * crate::num::VT)).cr_tanh();
    // output compliance: the current mirrors saturate within 0.8 V of either rail
    // (LM13700 VOM +-14.2 V on +-15 V), so OUT never passes the supplies
    let room = |h: f64| 0.5 * (1.0 + ((h - 0.8) / 0.05).cr_tanh());
    let src = smax(io, 0.0, 1e-12);
    let src_c = src * room(v[4] - v[3]);
    let io = src_c + (io - src) * room(v[3] - v[5]);
    i[0] = 0.0;
    i[1] = 0.0;
    // output conductance iabc / (OTA_ROUT_IABC rout) to mid-supply, half of its current from each rail
    let ir = (v[3] - 0.5 * (v[4] + v[5])) * iabc / (OTA_ROUT_IABC * rout);
    i[2] = iabc;
    i[3] = -io + ir;
    i[4] = src_c - 0.5 * ir;
    i[5] = -(i[2] + i[3] + i[4]);
}

pub struct Ota {
    nets: Vec<usize>,
    fd: FdBlock,
    rout: f64,
}

impl Ota {
    pub fn build(p: &Part) -> Result<Box<dyn Device>, Diag> {
        Ok(Box::new(Ota { nets: p.nets.clone(), fd: FdBlock::default(), rout: p.num("rout", 1e7) }))
    }
}

impl Device for Ota {
    fn setup(&mut self, s: &mut Setup) {
        self.fd = FdBlock::new(s, &self.nets.clone());
    }
    fn load(&mut self, cx: &mut LoadCtx) {
        let r = self.rout;
        self.fd.load(cx, |v, i| ota_i(r, v, i));
    }
    fn pin_currents(&self, x: &[f64], _st: &States, out: &mut [f64]) {
        let mut v = [0.0; 6];
        for (k, &n) in self.nets.iter().enumerate().take(6) {
            v[k] = x[n];
        }
        ota_i(self.rout, &v, out);
    }
    fn readouts(&self, x: &[f64], out: &mut Vec<(&'static str, f64)>) {
        let mut v = [0.0; 6];
        for (k, &n) in self.nets.iter().enumerate().take(6) {
            v[k] = x[n];
        }
        let mut i = vec![0.0; self.nets.len().max(6)];
        ota_i(self.rout, &v, &mut i);
        // output current sourced out of OUT (pin 3) and the bias current into IABC (pin 2)
        out.push(("i_out", -i[3]));
        out.push(("i_abc", i[2]));
    }
}

pub fn build(p: &Part) -> Result<Box<dyn Device>, Diag> {
    match p.kind.as_str() {
        "pir" | "ultrasonic" | "touch" => Module::build(p),
        "mic" => Mic::build(p),
        "antenna" | "attenuator" | "saw" | "balun" => Rlc::build(p),
        "peltier" => Peltier::build(p),
        "gas" => Gas::build(p),
        _ => Ota::build(p),
    }
}

// ------------------------------------------------------------- PDM microphone

/// MEMS microphone with PDM output (`mic` variant `mems_pdm`, pins VDD, GND, CLK, DATA, LR):
/// a first-order sigma-delta modulator samples the tone (spl dB SPL at tone_f; sensitivity
/// `sens_dbfs`, default -26 dBFS at 94 dB SPL) on every CLK edge of its channel. LR low: the
/// mic drives DATA while CLK is high (bit taken at the rising edge) and releases it (high-Z)
/// while CLK is low; LR high: the opposite half, so two mics share one DATA line.
pub struct PdmMic {
    nets: Vec<usize>,
    drv: Drive,
    sup: G2,
    pulls: [G2; 2],
    amp: f64,
    f: f64,
    acc: f64,
    bit: bool,
    clk: bool,
    lr: bool,
    drive: Edge,
    en: Edge,
    ones: u64,
    bits: u64,
    t_acc: f64,
}

const PDM_VDD: usize = 0;
const PDM_GND: usize = 1;
const PDM_CLK: usize = 2;
const PDM_DATA: usize = 3;
const PDM_LR: usize = 4;

impl PdmMic {
    pub fn build(p: &Part) -> Result<Box<dyn Device>, Diag> {
        let n = &p.nets;
        let amp = 10f64.cr_powf((p.num("spl", 94.0) - 94.0 + p.num("sens_dbfs", -26.0)) / 20.0).min(1.0);
        Ok(Box::new(PdmMic {
            nets: n.clone(),
            drv: Drive::new(n[PDM_DATA], n[PDM_VDD], n[PDM_GND]),
            sup: G2::default(),
            pulls: [G2::default(), G2::default()],
            amp,
            f: p.num("tone_f", 1e3),
            acc: 0.0,
            bit: false,
            clk: false,
            lr: false,
            drive: Edge::new(0.0, 2e-9),
            en: Edge::new(0.0, 2e-9),
            ones: 0,
            bits: 0,
            t_acc: 0.0,
        }))
    }
    fn levels(&self, x: &[f64]) -> (bool, bool) {
        let n = &self.nets;
        let vdd = (x[n[PDM_VDD]] - x[n[PDM_GND]]).max(0.5);
        let c = x[n[PDM_CLK]] - x[n[PDM_GND]];
        let clk = if self.clk { c > 0.4 * vdd } else { c > 0.6 * vdd };
        (clk, x[n[PDM_LR]] - x[n[PDM_GND]] > 0.5 * vdd)
    }
    fn g(&self, t: f64) -> f64 {
        self.en.value(t) / 100.0 + 1e-9
    }
}

impl Device for PdmMic {
    fn setup(&mut self, s: &mut Setup) {
        let n = &self.nets;
        self.drv.setup(s);
        self.sup = G2::new(s, n[PDM_VDD], n[PDM_GND]);
        self.pulls = [G2::new(s, n[PDM_CLK], n[PDM_GND]), G2::new(s, n[PDM_LR], n[PDM_GND])];
    }
    fn load(&mut self, cx: &mut LoadCtx) {
        self.drv.load(cx, self.g(cx.t), self.drive.value(cx.t), 0.0);
        supply(&self.sup, cx, 0.6e-3);
        for g in &self.pulls {
            g.conductance(cx, 1e-6);
        }
    }
    fn event(&self, a: &AcceptCtx) -> bool {
        !a.dc && self.levels(a.x) != (self.clk, self.lr)
    }
    fn accept(&mut self, a: &AcceptCtx) -> bool {
        self.t_acc = a.t;
        let (clk, lr) = self.levels(a.x);
        let edge = clk != self.clk;
        self.clk = clk;
        self.lr = lr;
        if a.dc {
            return false;
        }
        if !edge {
            return false;
        }
        // our half: CLK high for LR low, CLK low for LR high
        let ours = clk != lr;
        if ours {
            let xin = self.amp * (2.0 * PI * self.f * a.t).cr_sin();
            let y = if self.bit { 1.0 } else { -1.0 };
            self.acc += xin - y;
            self.bit = self.acc >= 0.0;
            self.bits += 1;
            self.ones += self.bit as u64;
            self.drive.go_delayed(a.t, 15e-9, self.bit as u8 as f64);
            self.en.go_delayed(a.t, 15e-9, 1.0);
        } else {
            self.en.go_delayed(a.t, 5e-9, 0.0);
        }
        true
    }
    fn has_breakpoints(&self) -> bool {
        true
    }
    fn next_breakpoint(&self, t: f64) -> f64 {
        self.drive.next_breakpoint(t).min(self.en.next_breakpoint(t))
    }
    fn pin_currents(&self, x: &[f64], _st: &States, out: &mut [f64]) {
        for v in out.iter_mut() {
            *v = 0.0;
        }
        let (i, ih, il) = self.drv.currents(x, self.g(self.t_acc), self.drive.value(self.t_acc), 0.0);
        out[PDM_DATA] += i;
        out[PDM_VDD] += ih;
        out[PDM_GND] += il;
        let iq = supply_i(&self.sup, x, 0.6e-3);
        out[PDM_VDD] += iq;
        out[PDM_GND] -= iq;
        for (g, k) in self.pulls.iter().zip([PDM_CLK, PDM_LR]) {
            let i = g.v(x) * 1e-6;
            out[k] += i;
            out[PDM_GND] -= i;
        }
    }
    fn readouts(&self, _x: &[f64], out: &mut Vec<(&'static str, f64)>) {
        out.push(("density", if self.bits > 0 { self.ones as f64 / self.bits as f64 } else { 0.5 }));
    }
    fn digital(&self, out: &mut Vec<DigitalValue>) {
        out.push(DigitalValue::bit("data", self.bit));
    }
}
