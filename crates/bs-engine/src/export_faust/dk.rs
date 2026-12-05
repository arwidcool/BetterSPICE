//! The nodal DK method of the Faust export (method `dk`, phase 2 of `proposals/faust-export/PROPOSAL.md`): the circuit
//! with its distortion, as a state-space system around a small set of nonlinear ports.
//!
//! The linear part of the circuit is the engine's own: every part that is not a port contributes its G and C at the
//! operating point ([`crate::engine::Engine::linearize_device`]), so resistors, capacitors, inductors, transformers,
//! controlled sources and the op-amp macro model (linearized: its gain-bandwidth stays, its rails go) need no code
//! here. The ports are the parts whose distortion the program keeps:
//!
//! - a diode or LED: one port, its junction current behind RS;
//! - a BJT: two ports (base-emitter and base-collector), the Gummel-Poon currents behind RB, RC and RE;
//! - a JFET: two ports (gate-source and gate-drain), the gate diodes and the drain current behind RS and RD;
//! - an analog multiplier (`mult`): a voltage source driven by the product of its two input voltages.
//!
//! Each port's current is an expression ([`Ex`]) of its junction voltages. The same expression gives the reference
//! simulation here ([`DkModel::run`]), the Faust text, and, differentiated, the Jacobian of the Newton iteration of
//! both, so the Rust model and the program compute the same thing.
//!
//! The trapezoidal rule at sample period T turns `G z + C z' = B u + N q` into, with states `x` of the dimension of
//! the rank of C (volts for a capacitor):
//!
//! ```text
//! p = D x + E u + c0        v = p + F q(v)  (Newton)        q~ = q(v) - q_op
//! x' = A x + B u + C q~     y = G x + H u + K q~
//! ```
//!
//! Everything is a deviation from the operating point except the port voltages, which stay absolute (the exponentials
//! are evaluated where they are): the program starts at the operating point, with no start-up transient, its inputs are
//! the source voltages less their DC value, and its outputs have their DC value removed. The matrices depend on T, so
//! the program holds one set per sample rate and picks the nearest at init.

use crate::analysis::SimOptions;
use crate::circuit::Circuit;
use crate::devices::semi::{Bjt, Diode, Jfet};
use crate::diag::{codes, Diag};
use crate::math::CrMath as _;
use std::collections::HashMap;
use std::fmt::Write as _;
use std::rc::Rc;

/// Sample rates written by default: the program picks the nearest at init.
pub const DEFAULT_SRS: &[f64] = &[44_100.0, 48_000.0, 88_200.0, 96_000.0];
/// Most Newton iterations per sample [`choose_iters`] gives.
pub const MAX_ITERS: usize = 32;
/// The relative RMS difference from the fully converged model that [`choose_iters`] accepts.
pub const ITERS_TOL: f64 = 1e-6;
/// An exponential's argument above which it continues as a straight line (no overflow while Newton overshoots).
const XL: f64 = 80.0;
/// The engine's gmin, in parallel with every junction.
const GMIN: f64 = 1e-12;

// ---------------------------------------------------------------- expressions

/// A port model's expression in the junction voltages `V(i)`.
#[derive(Debug)]
pub enum Ex {
    C(f64),
    V(usize),
    Add(E, E),
    Mul(E, E),
    Div(E, E),
    Exp(E),
    Sqrt(E),
    Max(E, E),
    /// the second where the first is >= 0, else the third
    Sel(E, E, E),
}
pub type E = Rc<Ex>;

fn k(x: f64) -> E {
    Rc::new(Ex::C(x))
}
fn var(i: usize) -> E {
    Rc::new(Ex::V(i))
}
fn cval(e: &E) -> Option<f64> {
    if let Ex::C(x) = **e {
        Some(x)
    } else {
        None
    }
}
fn add(a: E, b: E) -> E {
    match (cval(&a), cval(&b)) {
        (Some(x), Some(y)) => k(x + y),
        (Some(x), _) if x == 0.0 => b,
        (_, Some(y)) if y == 0.0 => a,
        _ => Rc::new(Ex::Add(a, b)),
    }
}
fn mul(a: E, b: E) -> E {
    match (cval(&a), cval(&b)) {
        (Some(x), Some(y)) => k(x * y),
        (Some(x), _) if x == 0.0 => k(0.0),
        (_, Some(y)) if y == 0.0 => k(0.0),
        (Some(x), _) if x == 1.0 => b,
        (_, Some(y)) if y == 1.0 => a,
        _ => Rc::new(Ex::Mul(a, b)),
    }
}
fn neg(a: E) -> E {
    mul(k(-1.0), a)
}
fn sub(a: E, b: E) -> E {
    add(a, neg(b))
}
fn div(a: E, b: E) -> E {
    match (cval(&a), cval(&b)) {
        (Some(x), Some(y)) => k(x / y),
        (Some(x), _) if x == 0.0 => k(0.0),
        (_, Some(y)) if y == 1.0 => a,
        _ => Rc::new(Ex::Div(a, b)),
    }
}
fn exp(a: E) -> E {
    Rc::new(Ex::Exp(a))
}
fn sqrt(a: E) -> E {
    Rc::new(Ex::Sqrt(a))
}
fn max(a: E, b: E) -> E {
    Rc::new(Ex::Max(a, b))
}
fn sel(c: E, a: E, b: E) -> E {
    if let Some(x) = cval(&c) {
        return if x >= 0.0 { a } else { b };
    }
    if let (Some(x), Some(y)) = (cval(&a), cval(&b)) {
        if x == y {
            return a;
        }
    }
    Rc::new(Ex::Sel(c, a, b))
}
/// exp(x), continued as its tangent line above `XL`.
fn exl(x: E) -> E {
    let e = XL.cr_exp();
    sel(sub(k(XL), x.clone()), exp(x.clone()), mul(k(e), add(k(1.0 - XL), x)))
}
/// A junction: is (exp(v / vt) - 1).
fn junction(v: &E, is: f64, vt: f64) -> E {
    if is == 0.0 {
        return k(0.0);
    }
    mul(k(is), sub(exl(div(v.clone(), k(vt))), k(1.0)))
}

/// The value of `e` at the voltages `v`.
pub fn eval(e: &Ex, v: &[f64]) -> f64 {
    match e {
        Ex::C(x) => *x,
        Ex::V(i) => v[*i],
        Ex::Add(a, b) => eval(a, v) + eval(b, v),
        Ex::Mul(a, b) => eval(a, v) * eval(b, v),
        Ex::Div(a, b) => eval(a, v) / eval(b, v),
        Ex::Exp(a) => eval(a, v).cr_exp(),
        Ex::Sqrt(a) => eval(a, v).sqrt(),
        Ex::Max(a, b) => eval(a, v).max(eval(b, v)),
        Ex::Sel(c, a, b) => {
            if eval(c, v) >= 0.0 {
                eval(a, v)
            } else {
                eval(b, v)
            }
        }
    }
}

/// d e / d V(j).
pub fn der(e: &E, j: usize) -> E {
    match &**e {
        Ex::C(_) => k(0.0),
        Ex::V(i) => k(if *i == j { 1.0 } else { 0.0 }),
        Ex::Add(a, b) => add(der(a, j), der(b, j)),
        Ex::Mul(a, b) => add(mul(der(a, j), b.clone()), mul(a.clone(), der(b, j))),
        Ex::Div(a, b) => {
            let (da, db) = (der(a, j), der(b, j));
            if cval(&db) == Some(0.0) {
                div(da, b.clone())
            } else {
                sub(div(da, b.clone()), div(mul(a.clone(), db), mul(b.clone(), b.clone())))
            }
        }
        Ex::Exp(a) => mul(e.clone(), der(a, j)),
        Ex::Sqrt(a) => div(der(a, j), mul(k(2.0), e.clone())),
        Ex::Max(a, b) => sel(sub(a.clone(), b.clone()), der(a, j), der(b, j)),
        Ex::Sel(c, a, b) => sel(c.clone(), der(a, j), der(b, j)),
    }
}

/// Faust text of several expressions sharing one scope: the subexpressions used more than once get a name
/// (`t0`, `t1`, ...) in the returned definitions, the rest is written inline.
fn faust_scope(exprs: &[E], names: &[String]) -> (Vec<String>, Vec<String>) {
    fn count(e: &E, seen: &mut HashMap<*const Ex, usize>) {
        let p = Rc::as_ptr(e);
        let n = seen.entry(p).or_insert(0);
        *n += 1;
        if *n > 1 {
            return;
        }
        match &**e {
            Ex::C(_) | Ex::V(_) => {}
            Ex::Add(a, b) | Ex::Mul(a, b) | Ex::Div(a, b) | Ex::Max(a, b) => {
                count(a, seen);
                count(b, seen);
            }
            Ex::Exp(a) | Ex::Sqrt(a) => count(a, seen),
            Ex::Sel(c, a, b) => {
                count(c, seen);
                count(a, seen);
                count(b, seen);
            }
        }
    }
    struct P<'a> {
        uses: HashMap<*const Ex, usize>,
        named: HashMap<*const Ex, String>,
        defs: Vec<String>,
        names: &'a [String],
    }
    impl P<'_> {
        fn text(&mut self, e: &E) -> String {
            let p = Rc::as_ptr(e);
            if let Some(n) = self.named.get(&p) {
                return n.clone();
            }
            let s = match &**e {
                Ex::C(x) => return if *x < 0.0 { format!("({})", super::fnum(*x)) } else { super::fnum(*x) },
                Ex::V(i) => return self.names[*i].clone(),
                Ex::Add(a, b) => {
                    // a + (-1 * b) reads better as a - b
                    if let Ex::Mul(m, bb) = &**b {
                        if cval(m) == Some(-1.0) {
                            let (x, y) = (self.text(a), self.text(bb));
                            return self.share(p, format!("({x} - {y})"));
                        }
                    }
                    format!("({} + {})", self.text(a), self.text(b))
                }
                Ex::Mul(a, b) => {
                    if cval(a) == Some(-1.0) {
                        format!("(0.0 - {})", self.text(b))
                    } else {
                        format!("({}*{})", self.text(a), self.text(b))
                    }
                }
                Ex::Div(a, b) => format!("({}/{})", self.text(a), self.text(b)),
                Ex::Exp(a) => format!("exp({})", self.text(a)),
                Ex::Sqrt(a) => format!("sqrt({})", self.text(a)),
                Ex::Max(a, b) => format!("max({}, {})", self.text(a), self.text(b)),
                Ex::Sel(c, a, b) => {
                    let (c, a, b) = (self.text(c), self.text(a), self.text(b));
                    format!("select2({c} >= 0.0, {b}, {a})")
                }
            };
            self.share(p, s)
        }
        fn share(&mut self, p: *const Ex, s: String) -> String {
            if self.uses.get(&p).copied().unwrap_or(0) > 1 {
                let n = format!("t{}", self.defs.len());
                self.defs.push(format!("{n} = {s};"));
                self.named.insert(p, n.clone());
                n
            } else {
                s
            }
        }
    }
    let mut uses = HashMap::new();
    for e in exprs {
        count(e, &mut uses);
    }
    let mut pr = P { uses, named: HashMap::new(), defs: Vec::new(), names };
    let outs = exprs.iter().map(|e| pr.text(e)).collect();
    (pr.defs, outs)
}

// ---------------------------------------------------------------- ports

/// How a Newton step on one port voltage is limited: as SPICE limits a junction voltage (ngspice DEVpnjlim, its
/// breakdown form for a diode with BV), or not at all (a multiplier input, which is smooth).
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Lim {
    None,
    Pn { vt: f64, vcrit: f64 },
    PnBv { vt: f64, vcrit: f64, bv: f64, vtb: f64 },
    /// diodes both ways between the same nodes: the forward limiting of DEVpnjlim on either side of 0
    Sym { vt: f64, vcrit: f64 },
}

/// The forward part of DEVpnjlim.
fn pn_fwd(vn: f64, vo: f64, vt: f64, vcrit: f64) -> f64 {
    if vn > vcrit && (vn - vo).abs() > vt + vt {
        if vo > 0.0 {
            let arg = 1.0 + (vn - vo) / vt;
            if arg > 0.0 {
                vo + vt * arg.cr_ln()
            } else {
                vcrit
            }
        } else {
            vt * (vn / vt).cr_ln()
        }
    } else {
        vn
    }
}

impl Lim {
    fn pn(vt: f64, is: f64) -> Lim {
        if is > 0.0 {
            Lim::Pn { vt, vcrit: vt * (vt / (std::f64::consts::SQRT_2 * is)).cr_ln() }
        } else {
            Lim::None
        }
    }
    /// The limited new value of a port voltage that was `vo`.
    pub fn apply(self, vo: f64, vn: f64) -> f64 {
        use crate::num::pnjlim;
        match self {
            Lim::None => vn,
            Lim::Pn { vt, vcrit } => pnjlim(vn, vo, vt, vcrit).0,
            Lim::PnBv { vt, vcrit, bv, vtb } => {
                if vn < (0.0f64).min(-bv + 10.0 * vtb) {
                    -(pnjlim(-(vn + bv), -(vo + bv), vtb, vcrit).0 + bv)
                } else {
                    pnjlim(vn, vo, vt, vcrit).0
                }
            }
            Lim::Sym { vt, vcrit } => {
                if vn >= 0.0 {
                    pn_fwd(vn, vo, vt, vcrit)
                } else {
                    -pn_fwd(-vn, -vo, vt, vcrit)
                }
            }
        }
    }
}

enum Src {
    Diode(Box<Diode>),
    Bjt(Box<Bjt>),
    Jfet(Box<Jfet>),
    Mult,
}

/// One nonlinear part of the circuit and its ports.
struct PDev {
    id: String,
    kind: &'static str,
    /// the parts behind it (several diodes merged into one port), with their orientation
    srcs: Vec<(Src, f64)>,
    /// the local voltages: v = sign (z[p] - z[n])
    vpairs: Vec<(usize, usize, f64)>,
    /// the local currents, expressions of the local voltages
    q: Vec<E>,
    /// where each local current enters the MNA right-hand side: (unknown, coefficient)
    qto: Vec<Vec<(usize, f64)>>,
    /// junction voltages = terminal voltages - rs q (series resistances), nv x nq
    rs: Vec<Vec<f64>>,
    /// the Newton step limit of each local voltage
    lims: Vec<Lim>,
    ignored: Vec<String>,
}

/// A port part's kind, or None.
fn port_kind(p: &crate::circuit::Part) -> Option<&'static str> {
    match p.kind.as_str() {
        "diode" | "led" => Some("diode"),
        "npn" | "pnp" if p.variant.as_deref() != Some("prebias") => Some("bjt"),
        "njf" | "pjf" => Some("jfet"),
        "mult" => Some("mult"),
        _ => None,
    }
}

/// Current along the pair (p, n) with polarity s: leaves p, enters n.
fn along(p: usize, n: usize, s: f64) -> Vec<(usize, f64)> {
    vec![(p, -s), (n, s)]
}

fn build_port(c: &Circuit, idx: usize, branch: &mut usize, lin: &mut Vec<(usize, usize, f64)>) -> PDev {
    let p = &c.parts[idx];
    let v0 = var(0);
    let v1 = var(1);
    match port_kind(p).unwrap() {
        "diode" => {
            let d = Diode::new(p, p.kind == "led");
            let m = d.dk();
            let mut q = add(junction(&v0, m.is, m.vte), mul(k(GMIN), v0.clone()));
            if let Some(bv) = m.bv {
                q = sub(q, mul(k(m.is), exl(div(neg(add(k(bv), v0.clone())), k(m.vtebrk)))));
            }
            PDev {
                id: p.id.clone(),
                kind: "diode",
                vpairs: vec![(m.a, m.k, 1.0)],
                q: vec![q],
                qto: vec![along(m.a, m.k, 1.0)],
                rs: vec![vec![m.rs]],
                lims: vec![match (Lim::pn(m.vte, m.is), m.bv) {
                    (Lim::Pn { vt, vcrit }, Some(bv)) => Lim::PnBv { vt, vcrit, bv, vtb: m.vtebrk },
                    (l, _) => l,
                }],
                ignored: m.ignored.iter().map(|s| s.to_string()).collect(),
                srcs: vec![(Src::Diode(Box::new(d)), 1.0)],
            }
        }
        "bjt" => {
            let t = Bjt::new(p);
            let m = t.dk();
            let s = if m.pnp { -1.0 } else { 1.0 };
            let ibe = junction(&v0, m.is_be, m.vtf);
            let ibc = junction(&v1, m.is_bc, m.vtr);
            let ben = add(junction(&v0, m.ise, m.vte), mul(k(GMIN), v0.clone()));
            let bcn = add(junction(&v1, m.isc, m.vtc), mul(k(GMIN), v1.clone()));
            let q1 = div(k(1.0), sub(sub(k(1.0), mul(k(m.inv_vaf), v1.clone())), mul(k(m.inv_var), v0.clone())));
            let qb = if m.inv_ikf == 0.0 && m.inv_ikr == 0.0 {
                q1
            } else {
                let q2 = add(mul(k(m.inv_ikf), ibe.clone()), mul(k(m.inv_ikr), ibc.clone()));
                let arg = max(add(k(1.0), mul(k(4.0), q2)), k(0.0));
                mul(div(q1, k(2.0)), add(k(1.0), sqrt(arg)))
            };
            let ic = sub(sub(div(sub(ibe.clone(), ibc.clone()), qb), div(ibc.clone(), k(m.br))), bcn.clone());
            let ib = add(add(add(div(ibe, k(m.bf)), ben), div(ibc, k(m.br))), bcn);
            PDev {
                id: p.id.clone(),
                kind: "bjt",
                vpairs: vec![(m.b, m.e, s), (m.b, m.c, s)],
                q: vec![add(ib, ic.clone()), neg(ic)],
                qto: vec![along(m.b, m.e, s), along(m.b, m.c, s)],
                rs: vec![vec![m.rb + m.re, m.rb], vec![m.rb, m.rb + m.rc]],
                lims: vec![Lim::pn(m.vtf, m.is_be), Lim::pn(m.vtr, m.is_bc)],
                ignored: m.ignored.iter().map(|s| s.to_string()).collect(),
                srcs: vec![(Src::Bjt(Box::new(t)), 1.0)],
            }
        }
        "jfet" => {
            let t = Jfet::new(p);
            let m = t.dk();
            let s = if m.pjf { -1.0 } else { 1.0 };
            let igs = add(junction(&v0, m.is, m.vtn), mul(k(GMIN), v0.clone()));
            let igd = add(junction(&v1, m.is, m.vtn), mul(k(GMIN), v1.clone()));
            let id = jfet_id(&v0, &v1, &m);
            PDev {
                id: p.id.clone(),
                kind: "jfet",
                vpairs: vec![(m.g, m.s, s), (m.g, m.d, s)],
                q: vec![add(igs, id.clone()), sub(igd, id)],
                qto: vec![along(m.g, m.s, s), along(m.g, m.d, s)],
                rs: vec![vec![m.rs, 0.0], vec![0.0, m.rd]],
                lims: vec![Lim::pn(m.vtn, m.is), Lim::pn(m.vtn, m.is)],
                ignored: Vec::new(),
                srcs: vec![(Src::Jfet(Box::new(t)), 1.0)],
            }
        }
        _ => {
            // W = (X1 - X2)(Y1 - Y2) / scale + Z: a voltage source from W to ground behind 1 ohm (the engine's)
            let pin = |name: &str| (0..p.nets.len()).find(|&i| crate::params::pin_name_of(p, i) == name).map(|i| p.nets[i]).unwrap_or(0);
            let (x1, x2, y1, y2, z, w) = (pin("x1"), pin("x2"), pin("y1"), pin("y2"), pin("z"), pin("w"));
            let br = *branch;
            *branch += 1;
            lin.push((w, br, 1.0));
            lin.push((br, w, 1.0));
            lin.push((br, z, -1.0));
            lin.push((br, br, -1.0));
            PDev {
                id: p.id.clone(),
                kind: "mult",
                vpairs: vec![(x1, x2, 1.0), (y1, y2, 1.0)],
                q: vec![div(mul(v0, v1), k(p.num("scale", 10.0)))],
                qto: vec![vec![(br, 1.0)]],
                rs: vec![vec![0.0], vec![0.0]],
                lims: vec![Lim::None, Lim::None],
                ignored: vec!["its output swing and bandwidth".into()],
                srcs: vec![(Src::Mult, 1.0)],
            }
        }
    }
}

/// Diodes without series resistance between the same two nodes, either way round, become one port: its current is
/// the sum of theirs, and the Newton iteration has one unknown where it had several dependent ones.
fn merge_diodes(devs: Vec<PDev>) -> Vec<PDev> {
    let mut out: Vec<PDev> = Vec::new();
    for d in devs {
        let mergeable = |x: &PDev| x.kind == "diode" && x.rs[0][0] == 0.0;
        if mergeable(&d) {
            let (a, b, _) = d.vpairs[0];
            if let Some(m) = out.iter_mut().find(|x| mergeable(x) && (x.vpairs[0].0, x.vpairs[0].1) == (a, b) || mergeable(x) && (x.vpairs[0].0, x.vpairs[0].1) == (b, a)) {
                let o = if m.vpairs[0].0 == a { 1.0 } else { -1.0 };
                // q(v) = q_m(v) + o q_d(o v)
                let mut memo = HashMap::new();
                let qd = scale_var(&d.q[0], o, &mut memo);
                m.q[0] = add(m.q[0].clone(), mul(k(o), qd));
                m.id = format!("{}+{}", m.id, d.id);
                m.ignored.extend(d.ignored);
                let lim = |l: Lim| match l {
                    Lim::Pn { vt, vcrit } | Lim::PnBv { vt, vcrit, .. } | Lim::Sym { vt, vcrit } => Some((vt, vcrit)),
                    Lim::None => None,
                };
                let both = m.srcs.iter().any(|x| x.1 != o) || o < 0.0;
                m.lims[0] = match (lim(m.lims[0]), lim(d.lims[0])) {
                    (Some((v1, c1)), Some((v2, c2))) => {
                        let (vt, vcrit) = (v1.min(v2), c1.min(c2));
                        if both {
                            Lim::Sym { vt, vcrit }
                        } else {
                            Lim::Pn { vt, vcrit }
                        }
                    }
                    (Some((vt, vcrit)), None) | (None, Some((vt, vcrit))) => Lim::Sym { vt, vcrit },
                    (None, None) => Lim::None,
                };
                m.srcs.extend(d.srcs.into_iter().map(|(s, _)| (s, o)));
                continue;
            }
        }
        out.push(d);
    }
    out
}

/// `e` with V(0) replaced by s V(0), keeping the sharing.
fn scale_var(e: &E, sc: f64, memo: &mut HashMap<*const Ex, E>) -> E {
    if sc == 1.0 {
        return e.clone();
    }
    let key = Rc::as_ptr(e);
    if let Some(x) = memo.get(&key) {
        return x.clone();
    }
    let mut s = |x: &E| scale_var(x, sc, memo);
    let r = match &**e {
        Ex::C(_) => e.clone(),
        Ex::V(_) => mul(k(sc), e.clone()),
        Ex::Add(a, b) => add(s(a), s(b)),
        Ex::Mul(a, b) => mul(s(a), s(b)),
        Ex::Div(a, b) => div(s(a), s(b)),
        Ex::Exp(a) => exp(s(a)),
        Ex::Sqrt(a) => sqrt(s(a)),
        Ex::Max(a, b) => max(s(a), s(b)),
        Ex::Sel(c, a, b) => sel(s(c), s(a), s(b)),
    };
    memo.insert(key, r.clone());
    r
}

/// The drain current of jfetload.c (Sydney University form) in vgs = v0, vgd = v1.
fn jfet_id(v0: &E, v1: &E, m: &crate::devices::semi::JfetDk) -> E {
    let (b, bf, l, beta) = (k(m.b), m.bfac, m.lambda, m.beta);
    let vds = sub(v0.clone(), v1.clone());
    // normal mode, vds >= 0
    let vgst = sub(v0.clone(), k(m.vto));
    let betap = mul(k(beta), add(k(1.0), mul(k(l), vds.clone())));
    let apart = add(mul(k(2.0), b.clone()), mul(k(3.0 * bf), sub(vgst.clone(), vds.clone())));
    let lin = mul(betap.clone(), mul(vds.clone(), add(mul(vds.clone(), sub(mul(k(bf), vds.clone()), b.clone())), mul(vgst.clone(), apart))));
    let sat = mul(betap, mul(mul(vgst.clone(), vgst.clone()), add(b.clone(), mul(k(bf), vgst.clone()))));
    let normal = sel(neg(vgst.clone()), k(0.0), sel(sub(vgst.clone(), vds.clone()), lin, sat));
    // inverse mode, vds < 0
    let vgdt = sub(v1.clone(), k(m.vto));
    let betap = mul(k(beta), sub(k(1.0), mul(k(l), vds.clone())));
    let apart = add(mul(k(2.0), b.clone()), mul(k(3.0 * bf), add(vgdt.clone(), vds.clone())));
    let lin = mul(betap.clone(), mul(vds.clone(), add(mul(neg(vds.clone()), sub(mul(k(-bf), vds.clone()), b.clone())), mul(vgdt.clone(), apart))));
    let sat = neg(mul(betap, mul(mul(vgdt.clone(), vgdt.clone()), add(b, mul(k(bf), vgdt.clone())))));
    let inverse = sel(neg(vgdt.clone()), k(0.0), sel(add(vgdt, vds.clone()), lin, sat));
    sel(vds, normal, inverse)
}

impl PDev {
    fn nv(&self) -> usize {
        self.vpairs.len()
    }
    fn nq(&self) -> usize {
        self.q.len()
    }
    /// The junction voltages at the terminal voltages `vt`: vj + rs q(vj) = vt, by Newton.
    fn junction_op(&self, vt: &[f64]) -> Vec<f64> {
        let (nv, nq) = (self.nv(), self.nq());
        let jac: Vec<Vec<E>> = self.q.iter().map(|q| (0..nv).map(|j| der(q, j)).collect()).collect();
        let mut v = vt.to_vec();
        for _ in 0..200 {
            let q: Vec<f64> = self.q.iter().map(|e| eval(e, &v)).collect();
            let mut g = vec![0.0; nv];
            let mut jm = vec![vec![0.0; nv]; nv];
            for i in 0..nv {
                g[i] = v[i] - vt[i];
                jm[i][i] = 1.0;
                for a in 0..nq {
                    g[i] += self.rs[i][a] * q[a];
                    for j in 0..nv {
                        jm[i][j] += self.rs[i][a] * eval(&jac[a][j], &v);
                    }
                }
            }
            let d = solve(jm, g);
            let m = d.iter().fold(0.0f64, |a, x| a.max(x.abs()));
            let s = if m > 0.05 { 0.05 / m } else { 1.0 };
            for i in 0..nv {
                v[i] -= s * d[i];
            }
            if m < 1e-13 {
                break;
            }
        }
        v
    }
    /// Capacitances to add across the terminals at the junction voltages `vj`: (p, n, C).
    fn caps(&self, vj: &[f64]) -> Vec<(usize, usize, f64)> {
        if self.srcs.len() > 1 || matches!(self.srcs[0].0, Src::Diode(_)) {
            let (a, b, _) = self.vpairs[0];
            return self
                .srcs
                .iter()
                .map(|(src, o)| match src {
                    Src::Diode(d) => (a, b, d.dk_cap(o * vj[0])),
                    _ => (a, b, 0.0),
                })
                .collect();
        }
        match &self.srcs[0].0 {
            Src::Diode(_) => unreachable!(),
            Src::Bjt(t) => {
                let (cbe, cbc) = t.dk_caps(vj[0], vj[1]);
                vec![(self.vpairs[0].0, self.vpairs[0].1, cbe), (self.vpairs[1].0, self.vpairs[1].1, cbc)]
            }
            Src::Jfet(t) => {
                let (cgs, cgd) = t.dk_caps(vj[0], vj[1]);
                vec![(self.vpairs[0].0, self.vpairs[0].1, cgs), (self.vpairs[1].0, self.vpairs[1].1, cgd)]
            }
            Src::Mult => Vec::new(),
        }
    }
}

// ---------------------------------------------------------------- dense linear algebra

type Mat = Vec<Vec<f64>>;

fn zeros(r: usize, c: usize) -> Mat {
    vec![vec![0.0; c]; r]
}

/// LU with partial pivoting of a square matrix (in place): the row order, or None when singular.
fn lu(a: &mut Mat) -> Option<Vec<usize>> {
    let n = a.len();
    let mut perm: Vec<usize> = (0..n).collect();
    let scale = a.iter().flatten().fold(0.0f64, |m, x| m.max(x.abs()));
    for c in 0..n {
        let p = (c..n).max_by(|&i, &j| a[i][c].abs().total_cmp(&a[j][c].abs()))?;
        if a[p][c].abs() <= 1e-300_f64.max(scale * 1e-18) {
            return None;
        }
        a.swap(c, p);
        perm.swap(c, p);
        for r in c + 1..n {
            let f = a[r][c] / a[c][c];
            if f != 0.0 {
                a[r][c] = f;
                for j in c + 1..n {
                    a[r][j] -= f * a[c][j];
                }
            } else {
                a[r][c] = 0.0;
            }
        }
    }
    Some(perm)
}

fn lu_solve(a: &Mat, perm: &[usize], b: &[f64]) -> Vec<f64> {
    let n = a.len();
    let mut x: Vec<f64> = perm.iter().map(|&p| b[p]).collect();
    for r in 0..n {
        for c in 0..r {
            x[r] -= a[r][c] * x[c];
        }
    }
    for r in (0..n).rev() {
        for c in r + 1..n {
            x[r] -= a[r][c] * x[c];
        }
        x[r] /= a[r][r];
    }
    x
}

/// Solve a small system by Gaussian elimination without pivoting: the same operations as the Faust program's.
fn solve(mut a: Mat, mut b: Vec<f64>) -> Vec<f64> {
    let n = b.len();
    for c in 0..n {
        for r in c + 1..n {
            let f = a[r][c] / a[c][c];
            for j in c + 1..n {
                a[r][j] -= f * a[c][j];
            }
            b[r] -= f * b[c];
        }
    }
    let mut x = vec![0.0; n];
    for r in (0..n).rev() {
        let mut s = b[r];
        for c in r + 1..n {
            s -= a[r][c] * x[c];
        }
        x[r] = s / a[r][r];
    }
    x
}

/// C = L R with R a set of independent rows of C, each scaled to a largest entry of 1, and L of full column rank.
fn rank_factor(cm: &Mat) -> (Mat, Mat) {
    let n = cm.len();
    let norm = |r: &[f64]| r.iter().map(|x| x * x).sum::<f64>().sqrt();
    let mut order: Vec<usize> = (0..n).filter(|&i| norm(&cm[i]) > 0.0).collect();
    order.sort_by(|&a, &b| norm(&cm[b]).total_cmp(&norm(&cm[a])).then(a.cmp(&b)));
    let mut basis: Vec<Vec<f64>> = Vec::new();
    let mut rows = Vec::new();
    for i in order {
        let mut r = cm[i].clone();
        let n0 = norm(&r);
        for _ in 0..2 {
            for b in &basis {
                let d: f64 = r.iter().zip(b).map(|(x, y)| x * y).sum();
                for (x, y) in r.iter_mut().zip(b) {
                    *x -= d * y;
                }
            }
        }
        let nr = norm(&r);
        if nr > 1e-9 * n0 {
            basis.push(r.iter().map(|x| x / nr).collect());
            rows.push(i);
        }
    }
    let rk = rows.len();
    let rm: Mat = rows
        .iter()
        .map(|&i| {
            let m = cm[i].iter().fold(0.0f64, |a, x| a.max(x.abs()));
            cm[i].iter().map(|x| x / m).collect()
        })
        .collect();
    // L = C R^T (R R^T)^-1
    let mut rrt = zeros(rk, rk);
    for a in 0..rk {
        for b in 0..rk {
            rrt[a][b] = (0..n).map(|j| rm[a][j] * rm[b][j]).sum();
        }
    }
    let mut l = zeros(n, rk);
    if rk > 0 {
        let perm = lu(&mut rrt).expect("independent rows");
        for i in 0..n {
            let crt: Vec<f64> = (0..rk).map(|a| (0..n).map(|j| cm[i][j] * rm[a][j]).sum()).collect();
            l[i] = lu_solve(&rrt, &perm, &crt);
        }
    }
    (l, rm)
}

fn matmul(a: &Mat, b: &Mat) -> Mat {
    let (n, m) = (a.len(), b.first().map_or(0, |r| r.len()));
    let mut c = zeros(n, m);
    for i in 0..n {
        for (kk, x) in a[i].iter().enumerate() {
            if *x != 0.0 {
                for j in 0..m {
                    c[i][j] += x * b[kk][j];
                }
            }
        }
    }
    c
}

fn matvec(a: &Mat, x: &[f64]) -> Vec<f64> {
    a.iter().map(|r| r.iter().zip(x).map(|(p, q)| p * q).sum()).collect()
}

// ---------------------------------------------------------------- the model

/// The DK matrices at one sample rate.
#[derive(Clone, Debug)]
pub struct DkMats {
    pub sr: f64,
    pub a: Mat,
    pub b: Mat,
    pub c: Mat,
    pub d: Mat,
    pub e: Mat,
    pub f: Mat,
    pub g: Mat,
    pub h: Mat,
    pub k: Mat,
    /// v = D x + E u + c0 + F q
    pub c0: Vec<f64>,
}

/// One port part as the model lists it.
#[derive(Clone, Debug)]
pub struct DkPort {
    pub id: String,
    pub kind: &'static str,
    pub nv: usize,
    pub nq: usize,
}

/// A circuit in DK form: matrices per sample rate, port currents and their Jacobian, operating point.
#[derive(Clone, Debug)]
pub struct DkModel {
    pub inputs: Vec<String>,
    pub outputs: Vec<String>,
    pub nx: usize,
    pub nv: usize,
    pub nq: usize,
    pub sets: Vec<DkMats>,
    /// port currents, expressions of the port voltages
    pub q: Vec<E>,
    /// d q / d v, nq x nv
    pub jq: Vec<Vec<E>>,
    /// the Newton step limit of each port voltage
    pub lims: Vec<Lim>,
    pub v_op: Vec<f64>,
    pub q_op: Vec<f64>,
    /// DC value of each output, removed from the program's output
    pub y_op: Vec<f64>,
    /// DC value of each input source, removed from the program's input
    pub u_op: Vec<f64>,
    /// Newton iterations per sample
    pub iters: usize,
    /// how `iters` was chosen, for the header
    pub iters_why: String,
    pub ports: Vec<DkPort>,
    /// parts in the linear network that are nonlinear (linearized at the operating point)
    pub linearized: Vec<String>,
    /// model features the ports leave out, "D1: ISR"
    pub ignored: Vec<String>,
    /// port parts whose junction capacitances are fixed at their operating-point value
    pub fixed_caps: Vec<String>,
    /// nodes only ports touch, held by gmin to ground
    pub gmin_nodes: Vec<String>,
}

fn bad(m: impl Into<String>, fix: impl Into<String>) -> Vec<Diag> {
    vec![Diag::error(codes::E_PARAM, m.into(), fix.into())]
}

/// Build the DK model of `c` from inputs to outputs (already checked by the caller), at the sample rates `srs`.
pub fn build(c: &Circuit, inputs: &[String], outputs: &[String], srs: &[f64], iters: usize) -> Result<DkModel, Vec<Diag>> {
    let so = SimOptions::for_circuit(c);
    let mut eng = crate::analysis::engine_for(c, &so)?;
    eng.op().map_err(|d| vec![d])?;
    let n = eng.n_unknowns();
    let x_eng = eng.x.clone();
    let pat = eng.pattern().clone();

    // ports
    let mut branch = n + 1;
    let mut extra = Vec::new();
    let mut devs = Vec::new();
    let mut is_port = vec![false; c.parts.len()];
    for (i, p) in c.parts.iter().enumerate() {
        if port_kind(p).is_some() {
            is_port[i] = true;
            devs.push(build_port(c, i, &mut branch, &mut extra));
        }
    }
    let devs = merge_diodes(devs);
    let nt = branch - 1;
    let mut x_op = x_eng.clone();
    x_op.resize(nt + 1, 0.0);

    // operating point of each port, from the engine's node voltages
    let mut v_op = Vec::new();
    let mut q_op = Vec::new();
    let mut caps = Vec::new();
    let mut has_caps = Vec::new();
    for d in &devs {
        let vt: Vec<f64> = d.vpairs.iter().map(|&(a, b, s)| s * (x_op[a] - x_op[b])).collect();
        let vj = d.junction_op(&vt);
        q_op.extend(d.q.iter().map(|e| eval(e, &vj)));
        let cs = d.caps(&vj);
        has_caps.push(cs.iter().any(|x| x.2 != 0.0));
        caps.extend(cs);
        v_op.extend(vj);
    }

    // linear network
    let mut gm = zeros(nt + 1, nt + 1);
    let mut cm = zeros(nt + 1, nt + 1);
    let mut linearized = Vec::new();
    for (i, p) in c.parts.iter().enumerate() {
        if is_port[i] {
            continue;
        }
        if !crate::devices::part_is_linear(p) && !matches!(p.kind.as_str(), "probe" | "label") && !super::LINEAR_EXT.contains(&p.kind.as_str()) {
            linearized.push(p.id.clone());
        }
        let (g, cc) = eng.linearize_device(i);
        for h in 1..pat.pos.len().min(g.len()) {
            let (r, col) = pat.pos[h];
            gm[r][col] += g[h];
            cm[r][col] += cc[h];
        }
    }
    for &(r, col, v) in &extra {
        if r != 0 && col != 0 {
            gm[r][col] += v;
        }
    }
    for &(a, b, cv) in &caps {
        if cv != 0.0 {
            for (r, col, s) in [(a, a, 1.0), (b, b, 1.0), (a, b, -1.0), (b, a, -1.0)] {
                if r != 0 && col != 0 {
                    cm[r][col] += s * cv;
                }
            }
        }
    }
    // unknowns nothing touches any more (a port part's internal nodes) are pinned to 0; a node only ports touch gets gmin
    let mut touched = vec![false; nt + 1];
    for d in &devs {
        for &(a, b, _) in &d.vpairs {
            touched[a] = true;
            touched[b] = true;
        }
        for col in &d.qto {
            for &(u, _) in col {
                touched[u] = true;
            }
        }
    }
    let mut gmin_nodes: Vec<String> = Vec::new();
    for i in 1..=nt {
        let empty = (1..=nt).all(|j| gm[i][j] == 0.0 && cm[i][j] == 0.0 && gm[j][i] == 0.0 && cm[j][i] == 0.0);
        if empty {
            if touched[i] {
                gm[i][i] = GMIN;
                gmin_nodes.push(eng.unk[i].name.clone());
            } else {
                gm[i][i] = 1.0;
            }
        }
    }

    // inputs, port currents, port voltages, outputs (unknown i is column i - 1)
    let nu = inputs.len();
    let mut bu = zeros(nt, nu);
    let mut u_op = Vec::new();
    for (j, id) in inputs.iter().enumerate() {
        let si = c.part_index(id).ok_or_else(|| bad(format!("There is no source {id} in the circuit."), "Name the input source by its id."))?;
        let Some(br) = eng.devs[si].branch() else {
            return Err(bad(format!("{id} has an internal resistance: the dk method takes ideal voltage sources as inputs."), "Set its internal resistance to 0, or drive the input with a vsin."));
        };
        bu[br - 1][j] = 1.0;
        let (pa, pb) = (c.parts[si].nets[0], c.parts[si].nets[1]);
        u_op.push(x_op[pa] - x_op[pb]);
    }
    let nv: usize = devs.iter().map(|d| d.nv()).sum();
    let nq: usize = devs.iter().map(|d| d.nq()).sum();
    let mut nmat = zeros(nt, nq);
    let mut pv = zeros(nv, nt);
    let mut rs = zeros(nv, nq);
    let mut q = Vec::new();
    let mut lims = Vec::new();
    let mut ports = Vec::new();
    let mut ignored = Vec::new();
    let mut fixed_caps = Vec::new();
    let (mut ov, mut oq) = (0, 0);
    for (di, d) in devs.iter().enumerate() {
        for (a, col) in d.qto.iter().enumerate() {
            for &(u, s) in col {
                if u != 0 {
                    nmat[u - 1][oq + a] += s;
                }
            }
        }
        for (i, &(a, b, s)) in d.vpairs.iter().enumerate() {
            if a != 0 {
                pv[ov + i][a - 1] += s;
            }
            if b != 0 {
                pv[ov + i][b - 1] -= s;
            }
            for a2 in 0..d.nq() {
                rs[ov + i][oq + a2] = d.rs[i][a2];
            }
        }
        // shift the local voltage indices to the global ones
        lims.extend(d.lims.iter().copied());
        let mut memo = HashMap::new();
        q.extend(d.q.iter().map(|e| shift(e, ov, &mut memo)));
        ports.push(DkPort { id: d.id.clone(), kind: d.kind, nv: d.nv(), nq: d.nq() });
        ignored.extend(d.ignored.iter().map(|s| format!("{}: {s}", d.id)));
        if has_caps[di] {
            fixed_caps.push(d.id.clone());
        }
        ov += d.nv();
        oq += d.nq();
    }
    let ny = outputs.len();
    let mut po = zeros(ny, nt);
    let mut y_op = Vec::new();
    for (o, out) in outputs.iter().enumerate() {
        let (on, oref) = crate::noise::split_output_in(c, out);
        let a = crate::noise::net_index(c, &on).ok_or_else(|| bad(format!("There is no net {on} in the circuit."), "Name a labelled net or a probe."))?;
        let b = match &oref {
            Some(r) => crate::noise::net_index(c, r).ok_or_else(|| bad(format!("There is no net {r} in the circuit."), "Name a labelled net, or leave the reference out."))?,
            None => 0,
        };
        if a != 0 {
            po[o][a - 1] += 1.0;
        }
        if b != 0 {
            po[o][b - 1] -= 1.0;
        }
        y_op.push(x_op[a] - x_op[b]);
    }
    let jq: Vec<Vec<E>> = q.iter().map(|e| (0..nv).map(|j| der(e, j)).collect()).collect();

    // drop the ground row and column
    let g0: Mat = (1..=nt).map(|i| gm[i][1..].to_vec()).collect();
    let c0m: Mat = (1..=nt).map(|i| cm[i][1..].to_vec()).collect();
    let (l, r) = rank_factor(&c0m);
    let nx = r.len();
    let mut sets = Vec::new();
    for &sr in srs {
        let t = 1.0 / sr;
        let mut m: Mat = g0.clone();
        for i in 0..nt {
            for j in 0..nt {
                m[i][j] += 2.0 / t * c0m[i][j];
            }
        }
        let Some(perm) = lu(&mut m) else {
            return Err(bad(
                "The circuit's matrix is singular at the sample rate: a node nothing sets, or a loop of voltage sources.".to_string(),
                "Check the circuit with Simulate first.",
            ));
        };
        // Z = M^-1 [4/T L | Bu | N]
        let ncol = nx + nu + nq;
        let mut rhs = zeros(nt, ncol);
        for i in 0..nt {
            for a in 0..nx {
                rhs[i][a] = 4.0 / t * l[i][a];
            }
            for j in 0..nu {
                rhs[i][nx + j] = bu[i][j];
            }
            for a in 0..nq {
                rhs[i][nx + nu + a] = nmat[i][a];
            }
        }
        let mut z = zeros(nt, ncol);
        for col in 0..ncol {
            let b: Vec<f64> = (0..nt).map(|i| rhs[i][col]).collect();
            let s = lu_solve(&m, &perm, &b);
            for i in 0..nt {
                z[i][col] = s[i];
            }
        }
        let split = |mm: &Mat| -> (Mat, Mat, Mat) {
            let xs = mm.iter().map(|row| row[..nx].to_vec()).collect();
            let us = mm.iter().map(|row| row[nx..nx + nu].to_vec()).collect();
            let qs = mm.iter().map(|row| row[nx + nu..].to_vec()).collect();
            (xs, us, qs)
        };
        let (a, b, cq) = split(&matmul(&r, &z));
        let mut a = a;
        for (i, row) in a.iter_mut().enumerate() {
            row[i] -= 1.0;
        }
        let (d, e, f) = split(&matmul(&pv, &z));
        let mut f = f;
        for i in 0..nv {
            for j in 0..nq {
                f[i][j] -= rs[i][j];
            }
        }
        let (g, h, kk) = split(&matmul(&po, &z));
        let fq = matvec(&f, &q_op);
        let c0 = (0..nv).map(|i| v_op[i] - fq[i]).collect();
        sets.push(DkMats { sr, a, b, c: cq, d, e, f, g, h, k: kk, c0 });
    }
    Ok(DkModel {
        gmin_nodes,
        inputs: inputs.to_vec(),
        outputs: outputs.to_vec(),
        nx,
        nv,
        nq,
        sets,
        q,
        jq,
        lims,
        v_op,
        q_op,
        y_op,
        u_op,
        iters,
        iters_why: String::new(),
        ports,
        linearized,
        ignored,
        fixed_caps,
    })
}

/// The test input [`choose_iters`] runs: each input source's own waveform over the circuit's simulation time (at
/// least 10 ms, at most 50 ms), less its DC value; a source that does not move gets a 1 V sine at 1 kHz.
pub fn test_input(c: &Circuit, m: &DkModel, sr: f64) -> Vec<Vec<f64>> {
    let stop = c.file.sim.simulate.as_ref().and_then(|s| s.stop).unwrap_or(0.01).clamp(0.01, 0.05);
    let n = (stop * sr) as usize;
    m.inputs
        .iter()
        .enumerate()
        .map(|(j, id)| {
            let w = crate::devices::sources::Wave::from_part(c.part(id).unwrap());
            let u: Vec<f64> = (0..n).map(|k| w.value(k as f64 / sr) - m.u_op[j]).collect();
            if u.iter().all(|x| x.abs() < 1e-9) {
                (0..n).map(|k| (2.0 * std::f64::consts::PI * 1000.0 * k as f64 / sr).cr_sin()).collect()
            } else {
                u
            }
        })
        .collect()
}

/// The fewest Newton iterations per sample (at most [`MAX_ITERS`]) with which the program, run on [`test_input`] at
/// every sample rate it holds, stays within [`ITERS_TOL`] (relative RMS) of the fully converged model. Returns the
/// count and a sentence for the header.
pub fn choose_iters(c: &Circuit, m: &DkModel) -> (usize, String) {
    if m.nv == 0 {
        return (1, "no nonlinear port: one pass".into());
    }
    let mut need = 1;
    let mut worst = 0.0f64;
    for (set, s) in m.sets.iter().enumerate() {
        let u = test_input(c, m, s.sr);
        let (yref, _) = m.run_converged(set, &u, 1e-12, 200);
        let rms = |y: &[Vec<f64>]| y.iter().flatten().map(|x| x * x).sum::<f64>().sqrt();
        let scale = rms(&yref).max(1e-12);
        let mut mm = m.clone();
        let mut found = false;
        for ni in need..=MAX_ITERS {
            mm.iters = ni;
            let y = mm.run(set, &u);
            let e = y.iter().flatten().zip(yref.iter().flatten()).map(|(a, b)| (a - b) * (a - b)).sum::<f64>().sqrt() / scale;
            if e <= ITERS_TOL || !e.is_finite() && ni == MAX_ITERS {
                need = ni;
                found = true;
                break;
            }
            if ni == MAX_ITERS {
                worst = worst.max(e);
            }
        }
        if !found {
            need = MAX_ITERS;
        }
    }
    if worst > 0.0 {
        (need, format!("{need} iterations (the most), {worst:.1e} from the converged model on the circuit's own input"))
    } else {
        (need, format!("the fewest that stay within {ITERS_TOL:.0e} of the converged model on the circuit's own input"))
    }
}

/// `e` with every V(i) renamed V(i + off), keeping the sharing of its subexpressions.
fn shift(e: &E, off: usize, memo: &mut HashMap<*const Ex, E>) -> E {
    if off == 0 {
        return e.clone();
    }
    let key = Rc::as_ptr(e);
    if let Some(x) = memo.get(&key) {
        return x.clone();
    }
    let mut s = |x: &E| shift(x, off, memo);
    let r = match &**e {
        Ex::C(_) => e.clone(),
        Ex::V(i) => var(i + off),
        Ex::Add(a, b) => Rc::new(Ex::Add(s(a), s(b))),
        Ex::Mul(a, b) => Rc::new(Ex::Mul(s(a), s(b))),
        Ex::Div(a, b) => Rc::new(Ex::Div(s(a), s(b))),
        Ex::Exp(a) => Rc::new(Ex::Exp(s(a))),
        Ex::Sqrt(a) => Rc::new(Ex::Sqrt(s(a))),
        Ex::Max(a, b) => Rc::new(Ex::Max(s(a), s(b))),
        Ex::Sel(c, a, b) => Rc::new(Ex::Sel(s(c), s(a), s(b))),
    };
    memo.insert(key, r.clone());
    r
}

impl DkModel {
    /// The program run in Rust on the matrices of `set`: `u[j][n]` the input deviations, returns `y[o][n]` the output
    /// deviations. Same iterations, same step limit, same elimination as the Faust program.
    pub fn run(&self, set: usize, u: &[Vec<f64>]) -> Vec<Vec<f64>> {
        let m = &self.sets[set];
        let len = u.first().map_or(0, |x| x.len());
        let (nx, nv, nq) = (self.nx, self.nv, self.nq);
        let mut x = vec![0.0; nx];
        let mut v = self.v_op.clone();
        let mut y = vec![vec![0.0; len]; self.outputs.len()];
        let mut un = vec![0.0; u.len()];
        for n in 0..len {
            for (j, s) in u.iter().enumerate() {
                un[j] = s[n];
            }
            let dx = matvec(&m.d, &x);
            let eu = matvec(&m.e, &un);
            let p: Vec<f64> = (0..nv).map(|i| dx[i] + eu[i] + m.c0[i]).collect();
            let mut ql = Vec::new();
            for _ in 0..self.iters {
                ql = self.newton(m, &p, &mut v);
            }
            let qt: Vec<f64> = (0..nq).map(|a| ql.get(a).copied().unwrap_or(0.0) - self.q_op[a]).collect();
            for o in 0..y.len() {
                y[o][n] = dot(&m.g[o], &x) + dot(&m.h[o], &un) + dot(&m.k[o], &qt);
            }
            let xn: Vec<f64> = (0..nx).map(|i| dot(&m.a[i], &x) + dot(&m.b[i], &un) + dot(&m.c[i], &qt)).collect();
            x = xn;
        }
        y
    }

    /// Like [`DkModel::run`], but each sample iterates until the Newton step is below `tol` (V), at most `max` times:
    /// returns the outputs and the number of iterations each sample took.
    pub fn run_converged(&self, set: usize, u: &[Vec<f64>], tol: f64, max: usize) -> (Vec<Vec<f64>>, Vec<usize>) {
        let m = &self.sets[set];
        let len = u.first().map_or(0, |x| x.len());
        let (nx, nv, nq) = (self.nx, self.nv, self.nq);
        let mut x = vec![0.0; nx];
        let mut v = self.v_op.clone();
        let mut y = vec![vec![0.0; len]; self.outputs.len()];
        let mut its = vec![0; len];
        let mut un = vec![0.0; u.len()];
        for n in 0..len {
            for (j, s) in u.iter().enumerate() {
                un[j] = s[n];
            }
            let dx = matvec(&m.d, &x);
            let eu = matvec(&m.e, &un);
            let p: Vec<f64> = (0..nv).map(|i| dx[i] + eu[i] + m.c0[i]).collect();
            let mut ql = Vec::new();
            for it in 1..=max {
                let before = v.clone();
                ql = self.newton(m, &p, &mut v);
                its[n] = it;
                if v.iter().zip(&before).all(|(a, b)| (a - b).abs() <= tol) {
                    break;
                }
            }
            let qt: Vec<f64> = (0..nq).map(|a| ql.get(a).copied().unwrap_or(0.0) - self.q_op[a]).collect();
            for o in 0..y.len() {
                y[o][n] = dot(&m.g[o], &x) + dot(&m.h[o], &un) + dot(&m.k[o], &qt);
            }
            x = (0..nx).map(|i| dot(&m.a[i], &x) + dot(&m.b[i], &un) + dot(&m.c[i], &qt)).collect();
        }
        (y, its)
    }

    /// One Newton step on the port voltages `v`, limited: returns the currents of the model linearized at the old `v`
    /// and taken at the unlimited new one, q(v) - dq/dv d. They satisfy the linear network's equations exactly, so a
    /// sample whose iteration has not converged still feeds the states currents the circuit can carry.
    fn newton(&self, m: &DkMats, p: &[f64], v: &mut [f64]) -> Vec<f64> {
        let (nv, nq) = (self.nv, self.nq);
        let q: Vec<f64> = self.q.iter().map(|e| eval(e, v)).collect();
        let jq: Vec<Vec<f64>> = self.jq.iter().map(|r| r.iter().map(|e| eval(e, v)).collect()).collect();
        let mut g = vec![0.0; nv];
        let mut jm = zeros(nv, nv);
        for i in 0..nv {
            g[i] = v[i] - p[i] - dot(&m.f[i], &q);
            for j in 0..nv {
                jm[i][j] = if i == j { 1.0 } else { 0.0 } - (0..nq).map(|a| m.f[i][a] * jq[a][j]).sum::<f64>();
            }
        }
        let d = solve(jm, g);
        for i in 0..nv {
            v[i] = self.lims[i].apply(v[i], v[i] - d[i]);
        }
        (0..nq).map(|a| q[a] - (0..nv).map(|j| jq[a][j] * d[j]).sum::<f64>()).collect()
    }

    /// The Faust program.
    pub fn faust(&self, head: &str) -> String {
        let (nx, nv, nq) = (self.nx, self.nv, self.nq);
        let (nu, ny) = (self.inputs.len(), self.outputs.len());
        let multi = self.sets.len() > 1;
        let mut t = String::from(head);
        let _ = writeln!(t, "import(\"stdfaust.lib\");");
        let _ = writeln!(t);
        if multi {
            let srs: Vec<f64> = self.sets.iter().map(|s| s.sr).collect();
            let cuts: Vec<String> = srs.windows(2).map(|w| format!("(ma.SR > {})", super::fnum((w[0] + w[1]) / 2.0))).collect();
            let _ = writeln!(t, "// one set of matrices per sample rate ({}): the nearest is taken at init", srs.iter().map(|s| format!("{s}")).collect::<Vec<_>>().join(", "));
            let _ = writeln!(t, "sri = {};", cuts.join(" + "));
            let args: Vec<String> = (0..srs.len()).map(|i| format!("c{i}")).collect();
            let _ = writeln!(t, "rate({}) = ba.selectn({}, sri, {});", args.join(", "), srs.len(), args.join(", "));
            let _ = writeln!(t);
        }
        // a coefficient across the sets as (negative, text of its magnitude, is 1), or None when it is 0 in every set
        let coef = |get: &dyn Fn(&DkMats) -> f64, thr: f64| -> Option<(bool, String, bool)> {
            let vals: Vec<f64> = self.sets.iter().map(get).collect();
            if vals.iter().all(|v| v.abs() <= thr) {
                return None;
            }
            if multi && vals.windows(2).any(|w| w[0] != w[1]) {
                Some((false, format!("rate({})", vals.iter().map(|v| super::fnum(*v)).collect::<Vec<_>>().join(", ")), false))
            } else {
                Some((vals[0] < 0.0, super::fnum(vals[0].abs()), vals[0].abs() == 1.0))
            }
        };
        // a sum of terms (negative, coefficient, is 1, factor), as Faust text
        let sum = |terms: Vec<(bool, String, bool, String)>| -> String {
            let mut out = String::new();
            for (i, (neg, cf, one, f)) in terms.iter().enumerate() {
                let body = if f.is_empty() { cf.clone() } else if *one { f.clone() } else { format!("{cf}*{f}") };
                match (i, neg) {
                    (0, false) => out += &body,
                    (0, true) => out += &format!("0.0 - {body}"),
                    (_, false) => out += &format!(" + {body}"),
                    (_, true) => out += &format!(" - {body}"),
                }
            }
            if out.is_empty() {
                "0.0".into()
            } else {
                out
            }
        };
        // one row: blocks of (matrix getter, variable names)
        type Get<'a> = Box<dyn Fn(&DkMats, usize, usize) -> f64 + 'a>;
        let row = |blocks: &[(&Get, &[String])], i: usize, constant: Option<&dyn Fn(&DkMats) -> f64>| -> String {
            let mut rowmax = 0.0f64;
            for s in &self.sets {
                for (g, names) in blocks {
                    for j in 0..names.len() {
                        rowmax = rowmax.max(g(s, i, j).abs());
                    }
                }
            }
            let thr = rowmax * 1e-14;
            let mut terms = Vec::new();
            for (g, names) in blocks {
                for (j, nm) in names.iter().enumerate() {
                    if let Some((neg, cf, one)) = coef(&|s: &DkMats| g(s, i, j), thr) {
                        terms.push((neg, cf, one, nm.clone()));
                    }
                }
            }
            if let Some((neg, cf, one)) = constant.and_then(|f| coef(f, 0.0)) {
                terms.push((neg, cf, one, String::new()));
            }
            sum(terms)
        };
        let xs: Vec<String> = (0..nx).map(|i| format!("x{i}")).collect();
        let ws: Vec<String> = (0..nv).map(|i| format!("w{i}")).collect();
        let us: Vec<String> = (0..nu).map(|i| format!("u{i}")).collect();
        let vs: Vec<String> = (0..nv).map(|i| format!("v{i}")).collect();
        let qs: Vec<String> = (0..nq).map(|i| format!("q{i}")).collect();
        let ga: Get = Box::new(|s: &DkMats, i, j| s.a[i][j]);
        let gb: Get = Box::new(|s: &DkMats, i, j| s.b[i][j]);
        let gc: Get = Box::new(|s: &DkMats, i, j| s.c[i][j]);
        let gd: Get = Box::new(|s: &DkMats, i, j| s.d[i][j]);
        let ge: Get = Box::new(|s: &DkMats, i, j| s.e[i][j]);
        let gg: Get = Box::new(|s: &DkMats, i, j| s.g[i][j]);
        let gh: Get = Box::new(|s: &DkMats, i, j| s.h[i][j]);
        let gk: Get = Box::new(|s: &DkMats, i, j| s.k[i][j]);

        if nv > 0 {
            let _ = writeln!(t, "// port currents q(v) and their Jacobian dq/dv");
            let (defs, outs) = faust_scope(&self.q, &vs);
            write_fn(&mut t, &format!("fq({})", vs.join(", ")), &defs, &outs);
            let flat: Vec<E> = self.jq.iter().flatten().cloned().collect();
            let (defs, outs) = faust_scope(&flat, &vs);
            write_fn(&mut t, &format!("fj({})", vs.join(", ")), &defs, &outs);
            let _ = writeln!(t);
            let _ = writeln!(t, "NI = {}; // Newton iterations per sample", self.iters);
            let _ = writeln!(t);
            if self.lims.iter().any(|l| *l != Lim::None) {
                let _ = writeln!(t, "// junction voltage limiting of a Newton step from vo to vn (ngspice DEVpnjlim)");
                let _ = writeln!(t, "pnj(vt, vc, vo, vn) = select2(fwd, select2(vn < 0.0, vn, select2(vn < ar, vn, ar)), lim)");
                let _ = writeln!(t, "with {{");
                let _ = writeln!(t, "    fwd = (vn > vc) & (abs(vn - vo) > 2.0*vt);");
                let _ = writeln!(t, "    arg = 1.0 + (vn - vo)/vt;");
                let _ = writeln!(t, "    lim = select2(vo > 0.0, vt*log(vn/vt), select2(arg > 0.0, vc, vo + vt*log(arg)));");
                let _ = writeln!(t, "    ar = select2(vo > 0.0, 2.0*vo - 1.0, 0.0 - vo - 1.0);");
                let _ = writeln!(t, "}};");
            }
            if self.lims.iter().any(|l| matches!(l, Lim::Sym { .. })) {
                let _ = writeln!(t, "// forward limiting on either side of 0 (diodes both ways between the same nodes)");
                let _ = writeln!(t, "pnf(vt, vc, vo, vn) = select2((vn > vc) & (abs(vn - vo) > 2.0*vt), vn, select2(vo > 0.0, vt*log(vn/vt), select2(arg > 0.0, vc, vo + vt*log(arg))))");
                let _ = writeln!(t, "with {{");
                let _ = writeln!(t, "    arg = 1.0 + (vn - vo)/vt;");
                let _ = writeln!(t, "}};");
                let _ = writeln!(t, "pnjs(vt, vc, vo, vn) = select2(vn >= 0.0, 0.0 - pnf(vt, vc, 0.0 - vo, 0.0 - vn), pnf(vt, vc, vo, vn));");
            }
            if self.lims.iter().any(|l| matches!(l, Lim::PnBv { .. })) {
                let _ = writeln!(t, "// the same, in breakdown (reverse voltage beyond bv)");
                let _ = writeln!(t, "pnjbv(vt, vc, bv, vtb, vo, vn) = select2(vn < min(0.0, 10.0*vtb - bv), pnj(vt, vc, vo, vn), 0.0 - (pnj(vtb, vc, 0.0 - (vo + bv), 0.0 - (vn + bv)) + bv));");
            }
            let _ = writeln!(t);
        }
        let mut args = xs.clone();
        args.extend(ws.iter().cloned());
        args.extend(us.iter().cloned());
        let mut outs = Vec::new();
        outs.extend((0..nx).map(|i| format!("xn{i}")));
        outs.extend((0..nv).map(|i| format!("wn{i}")));
        outs.extend((0..ny).map(|i| format!("y{i}")));
        let _ = writeln!(t, "// one sample: states x, port voltages w (less their operating point) and inputs u in;");
        let _ = writeln!(t, "// the next states, port voltages and the outputs out");
        let _ = writeln!(t, "dk({}) = {}", args.join(", "), outs.join(", "));
        let _ = writeln!(t, "with {{");
        if nv > 0 {
            for i in 0..nv {
                let c0 = |s: &DkMats| s.c0[i];
                let _ = writeln!(t, "    p{i} = {};", row(&[(&gd, &xs), (&ge, &us)], i, Some(&c0)));
            }
            // Newton on the absolute port voltages
            let upd: Vec<String> = (0..nv)
                .map(|i| match self.lims[i] {
                    Lim::None => format!("v{i} - d{i}"),
                    Lim::Pn { vt, vcrit } => format!("pnj({}, {}, v{i}, v{i} - d{i})", lit(vt), lit(vcrit)),
                    Lim::PnBv { vt, vcrit, bv, vtb } => format!("pnjbv({}, {}, {}, {}, v{i}, v{i} - d{i})", lit(vt), lit(vcrit), lit(bv), lit(vtb)),
                    Lim::Sym { vt, vcrit } => format!("pnjs({}, {}, v{i}, v{i} - d{i})", lit(vt), lit(vcrit)),
                })
                .collect();
            // nwt takes and gives the port voltages and the linearized currents (it ignores the currents it takes)
            let lin: Vec<String> = (0..nq)
                .map(|a| {
                    let terms: Vec<String> = (0..nv).map(|j| format!(" - j{a}_{j}*d{j}")).collect();
                    format!("f{a}{}", terms.join(""))
                })
                .collect();
            let qin: Vec<String> = (0..nq).map(|a| format!("_q{a}")).collect();
            let mut nargs = vs.clone();
            nargs.extend(qin);
            let mut nouts = upd.clone();
            nouts.extend(lin);
            let _ = writeln!(t, "    nwt({}) = {}", nargs.join(", "), nouts.join(", "));
            let _ = writeln!(t, "    with {{");
            let _ = writeln!(t, "        qv = fq({});", vs.join(", "));
            let _ = writeln!(t, "        jv = fj({});", vs.join(", "));
            for a in 0..nq {
                let _ = writeln!(t, "        f{a} = qv : ba.selector({a}, {nq});");
            }
            for a in 0..nq {
                for j in 0..nv {
                    let _ = writeln!(t, "        j{a}_{j} = jv : ba.selector({}, {});", a * nv + j, nq * nv);
                }
            }
            for i in 0..nv {
                // g = v - p - F q(v), J = 1 - F dq/dv
                let fterms = |f: &dyn Fn(usize) -> String| -> Vec<(bool, String, bool, String)> {
                    (0..nq).filter_map(|a| coef(&|s: &DkMats| s.f[i][a], 0.0).map(|(neg, c, one)| (!neg, c, one, f(a)))).collect()
                };
                let mut g = vec![(false, String::new(), true, format!("v{i}")), (true, String::new(), true, format!("p{i}"))];
                g.extend(fterms(&|a| format!("f{a}")));
                let _ = writeln!(t, "        b0_{i} = {};", sum(g));
                for j in 0..nv {
                    let mut a = if i == j { vec![(false, "1.0".to_string(), false, String::new())] } else { Vec::new() };
                    a.extend(fterms(&|a| format!("j{a}_{j}")));
                    let _ = writeln!(t, "        a0_{i}_{j} = {};", sum(a));
                }
            }
            // elimination without pivoting, then back substitution
            for c in 0..nv {
                for r in c + 1..nv {
                    let _ = writeln!(t, "        m{c}_{r} = a{c}_{r}_{c} / a{c}_{c}_{c};");
                    for j in c + 1..nv {
                        let _ = writeln!(t, "        a{}_{r}_{j} = a{c}_{r}_{j} - m{c}_{r}*a{c}_{c}_{j};", c + 1);
                    }
                    let _ = writeln!(t, "        b{}_{r} = b{c}_{r} - m{c}_{r}*b{c}_{c};", c + 1);
                }
            }
            for r in (0..nv).rev() {
                let mut s = format!("b{r}_{r}");
                for c in r + 1..nv {
                    s = format!("{s} - a{r}_{r}_{c}*d{c}");
                }
                let _ = writeln!(t, "        d{r} = ({s}) / a{r}_{r}_{r};");
            }
            let _ = writeln!(t, "    }};");
            let mut start: Vec<String> = (0..nv).map(|i| plus(&format!("w{i}"), self.v_op[i])).collect();
            start.extend((0..nq).map(|_| "0.0".to_string()));
            let _ = writeln!(t, "    vs = ({}) : seq(i, NI, nwt);", start.join(", "));
            for i in 0..nv {
                let _ = writeln!(t, "    v{i} = vs : ba.selector({i}, {});", nv + nq);
            }
            // the states take the currents of the last linearization: exact once converged, bounded when not
            for a in 0..nq {
                let _ = writeln!(t, "    q{a} = {};", plus(&format!("(vs : ba.selector({}, {}))", nv + a, nv + nq), -self.q_op[a]));
            }
            for i in 0..nv {
                let _ = writeln!(t, "    wn{i} = {};", plus(&format!("v{i}"), -self.v_op[i]));
            }
        }
        for i in 0..nx {
            let _ = writeln!(t, "    xn{i} = {};", row(&[(&ga, &xs), (&gb, &us), (&gc, &qs)], i, None));
        }
        for o in 0..ny {
            let _ = writeln!(t, "    y{o} = {};", row(&[(&gg, &xs), (&gh, &us), (&gk, &qs)], o, None));
        }
        let _ = writeln!(t, "}};");
        let _ = writeln!(t);
        let nfb = nx + nv;
        if nfb == 0 {
            let _ = writeln!(t, "process = dk;");
        } else {
            let _ = writeln!(t, "process = dk ~ si.bus({nfb}) : si.block({nfb}), si.bus({ny});");
        }
        t
    }
}

fn lit(v: f64) -> String {
    if v < 0.0 {
        format!("({})", super::fnum(v))
    } else {
        super::fnum(v)
    }
}

/// `name + v`, or `name - |v|`, or `name` alone when v is 0.
fn plus(name: &str, v: f64) -> String {
    if v == 0.0 {
        name.to_string()
    } else if v < 0.0 {
        format!("{name} - {}", super::fnum(-v))
    } else {
        format!("{name} + {}", super::fnum(v))
    }
}

fn dot(a: &[f64], b: &[f64]) -> f64 {
    a.iter().zip(b).map(|(x, y)| x * y).sum()
}

fn write_fn(t: &mut String, head: &str, defs: &[String], outs: &[String]) {
    if defs.is_empty() {
        let _ = writeln!(t, "{head} = {};", outs.join(", "));
        return;
    }
    let _ = writeln!(t, "{head} = {}", outs.join(",\n    "));
    let _ = writeln!(t, "with {{");
    for d in defs {
        let _ = writeln!(t, "    {d}");
    }
    let _ = writeln!(t, "}};");
}
