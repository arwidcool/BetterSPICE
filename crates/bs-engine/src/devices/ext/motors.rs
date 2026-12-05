//! Rotating machines solved with the circuit: `dcmotor` (A17), `stepper`
//! (A18) and `bldc` (A20).
//!
//! Electrical parts are exact (R + L branch currents with back-EMF terms);
//! the rotor is a mechanical node pair (omega, theta) as internal unknowns:
//! `J dw/dt + b w + T_load(w) = T_em`, `dtheta/dt = w`. Torque and back-EMF
//! come from the same constants, so electrical power into the EMF equals
//! the mechanical power (energy-consistent coupling). At the DC operating
//! point a dcmotor spins at its steady speed; steppers and BLDCs start at
//! rest (their rotor is held at theta = 0 for the operating point).

use crate::math::CrMath as _;
use super::common::*;
use crate::checks::DcInfo;
use crate::circuit::Part;
use crate::device::{Device, DigitalValue};
use crate::diag::{eng, Diag};
use crate::engine::{AcceptCtx, LoadCtx, Setup, States};
use std::f64::consts::PI;

pub const DC_VARIANTS: &[&str] = &["brushed", "fan", "vibration", "gear"];
pub const STEP_VARIANTS: &[&str] = &["bipolar", "unipolar6", "unipolar5"];
pub const BLDC_VARIANTS: &[&str] = &["sensorless", "hall"];

const P_PM: &[&str] = &["+", "-"];
const P_BIP: &[&str] = &["a+", "a-", "b+", "b-"];
const P_UNI6: &[&str] = &["a1", "acom", "a2", "b1", "bcom", "b2"];
const P_UNI5: &[&str] = &["com", "a1", "b1", "a2", "b2"];
const P_BLDC: &[&str] = &["u", "v", "w"];
const P_BLDC_H: &[&str] = &["u", "v", "w", "ha", "hb", "hc", "hvcc", "hgnd"];

pub fn pin_names(kind: &str, variant: Option<&str>) -> Option<&'static [&'static str]> {
    Some(match (kind, variant) {
        ("dcmotor", _) => P_PM,
        ("stepper", Some("unipolar6")) => P_UNI6,
        ("stepper", Some("unipolar5")) => P_UNI5,
        ("stepper", _) => P_BIP,
        ("bldc", Some("hall")) => P_BLDC_H,
        ("bldc", _) => P_BLDC,
        _ => return None,
    })
}

pub fn pin_counts(kind: &str, variant: Option<&str>) -> Option<&'static [usize]> {
    Some(match pin_names(kind, variant)?.len() {
        2 => &[2],
        3 => &[3],
        4 => &[4],
        5 => &[5],
        6 => &[6],
        _ => &[8],
    })
}

pub fn specs(kind: &str) -> Option<Vec<Spec>> {
    Some(match kind {
        "dcmotor" => vec![
            gt0("v_rated"),
            gt0("rpm_noload"),
            gt0("i_stall"),
            ge0("i_noload"),
            ge0("l"),
            gt0("tau_mech"),
            ge0("t_load"),
            gt0("gear"),
            range("ripple", 0.0, 0.3),
            range("segments", 1.0, 64.0),
            gt0("i_max"),
        ],
        "stepper" => vec![gt0("steps"), gt0("r_phase"), gt0("i_rated"), gt0("t_hold"), ge0("l_phase"), gt0("j"), ge0("t_detent"), ge0("b"), ge0("t_load"), gt0("gear")],
        "bldc" => vec![gt0("kv"), gt0("r_phase"), range("poles", 2.0, 100.0), ge0("l_phase"), gt0("j"), ge0("t_load")],
        _ => return None,
    })
}

pub fn check_part(p: &Part, out: &mut Vec<Diag>) {
    let allowed = match p.kind.as_str() {
        "dcmotor" => DC_VARIANTS,
        "stepper" => STEP_VARIANTS,
        _ => BLDC_VARIANTS,
    };
    if let Some(v) = p.variant.as_deref() {
        if !allowed.contains(&v) {
            out.push(variant_err(p, allowed));
            return;
        }
    }
    if p.kind == "dcmotor" {
        let v = p.num("v_rated", 12.0);
        let r = v / p.num("i_stall", 1.0);
        let inl = p.num("i_noload", 0.05);
        if inl * r >= v {
            out.push(param_err(
                p,
                "i_noload",
                format!("{} (dcmotor) parameter i_noload = {} must be below i_stall = {}.", p.id, fmt(inl), fmt(p.num("i_stall", 1.0))),
                format!("Set {} i_noload below i_stall.", p.id),
            ));
        }
    }
    if p.kind == "bldc" {
        if let Some(e) = p.str("emf") {
            if e != "trap" && e != "sine" {
                out.push(param_err(
                    p,
                    "emf",
                    format!("{} (bldc) parameter emf = {} is unknown. Allowed values: trap, sine.", p.id, e),
                    format!("Set {} emf to trap or sine.", p.id),
                ));
            }
        }
    }
}

pub fn dc_info(p: &Part) -> Option<DcInfo> {
    let n = p.pins.len();
    let groups = match (p.kind.as_str(), p.variant.as_deref()) {
        ("dcmotor", _) => vec![vec![0, 1]],
        ("stepper", Some("unipolar6")) => vec![vec![0, 1, 2], vec![3, 4, 5]],
        ("stepper", Some("unipolar5")) => vec![vec![0, 1, 2, 3, 4]],
        ("stepper", _) => vec![vec![0, 1], vec![2, 3]],
        ("bldc", _) if n == 8 => vec![vec![0, 1, 2], vec![3, 4, 5, 6, 7]],
        ("bldc", _) => vec![vec![0, 1, 2]],
        _ => return None,
    };
    Some(DcInfo { groups, vbranches: vec![], ibranches: vec![], optional: vec![] })
}

// ------------------------------------------------------------ rotor nodes

/// Rotor: omega (rad/s) and theta (rad) internal unknowns.
#[derive(Clone, Debug, Default)]
struct Rotor {
    w: usize,
    th: usize,
    j: f64,
    b: f64,
    with_theta: bool,
    /// Hold w = 0, theta = 0 at the DC operating point.
    lock_dc: bool,
    st_w: usize,
    st_th: usize,
    hww: usize,
    htt: usize,
    htw: usize,
}

impl Rotor {
    fn setup(&mut self, s: &mut Setup) {
        self.w = s.internal("omega");
        self.hww = s.entry(self.w, self.w);
        self.st_w = s.state_charge();
        if self.with_theta {
            self.th = s.internal("theta");
            self.htt = s.entry(self.th, self.th);
            self.htw = s.entry(self.th, self.w);
            self.st_th = s.state_charge();
        }
    }
    /// True when the torque rows must not be stamped (DC lock).
    fn locked(&self, cx: &LoadCtx) -> bool {
        self.lock_dc && cx.dc()
    }
    fn load(&self, cx: &mut LoadCtx) {
        let w = cx.x[self.w];
        if self.locked(cx) {
            cx.m[self.hww] += 1.0;
        } else {
            cx.m[self.hww] += self.b;
            let q = self.j * w;
            let (cq, ag0) = cx.integrate(self.st_w, q);
            if ag0 != 0.0 {
                cx.m[self.hww] += ag0 * self.j;
                cx.rhs[self.w] -= cq - ag0 * self.j * w;
            }
        }
        if self.with_theta {
            let th = cx.x[self.th];
            if cx.dc() {
                cx.m[self.htt] += 1.0;
                cx.integrate(self.st_th, th);
            } else {
                let (cq, ag0) = cx.integrate(self.st_th, th);
                cx.m[self.htt] += ag0;
                cx.m[self.htw] -= 1.0;
                cx.rhs[self.th] -= cq - ag0 * th;
            }
        }
    }
}

/// Smooth Coulomb load torque t * tanh(w / ws) and its derivative.
fn coulomb(t: f64, w: f64, ws: f64) -> (f64, f64) {
    if t == 0.0 {
        return (0.0, 0.0);
    }
    let th = (w / ws).cr_tanh();
    (t * th, t * (1.0 - th * th) / ws)
}

// ---------------------------------------------------------------- dcmotor

pub struct DcMotor {
    id: String,
    coil: Coil,
    rotor: Rotor,
    ke: f64,
    t_load: f64,
    fan_k: f64,
    w0: f64,
    gear: f64,
    ripple: f64,
    seg: f64,
    i_stall: f64,
    i_max: f64,
    h: [usize; 3],
    stall_t: f64,
    warned: bool,
    diags: Vec<Diag>,
    /// Motor shaft angle (rad) from the accepted points, for the `angle` readout when the rotor has no theta unknown
    /// (no commutation ripple): the trapezoidal integral of the speed. Bookkeeping only, never stamped.
    theta: f64,
}

impl DcMotor {
    pub fn build(p: &Part) -> Result<Box<dyn Device>, Diag> {
        let var = p.variant.as_deref();
        if var.is_some_and(|v| !DC_VARIANTS.contains(&v)) {
            return Err(variant_err(p, DC_VARIANTS));
        }
        let v = p.num("v_rated", 12.0);
        let i_stall = p.num("i_stall", 1.0);
        let r = v / i_stall;
        let w0 = p.num("rpm_noload", 3000.0) * 2.0 * PI / 60.0;
        let inl = p.num("i_noload", 0.05);
        let ke = (v - inl * r) / w0;
        // a fan's no-load current is its rated current with the blades on: the whole torque kt i_noload at w0 is the
        // air load (kt i_noload) (w / w0)^2, no viscous friction on top, so at v_rated it runs rpm_noload at i_noload
        let fan = var == Some("fan");
        let b = if fan { 0.0 } else { ke * inl / w0 };
        let j = p.num("tau_mech", 0.05) * (b + ke * ke / r);
        let gear = if var == Some("gear") || p.has("gear") { p.num("gear", 1.0) } else { 1.0 };
        let ripple = p.num("ripple", 0.0);
        let fan_k = if fan { ke * inl / (w0 * w0) } else { 0.0 };
        Ok(Box::new(DcMotor {
            id: p.id.clone(),
            coil: Coil::new(p.nets[0], p.nets[1], r, p.num("l", 1e-3)),
            rotor: Rotor { j, b, with_theta: ripple > 0.0, lock_dc: false, ..Rotor::default() },
            ke,
            t_load: p.num("t_load", 0.0) / gear,
            fan_k,
            w0,
            gear,
            ripple,
            seg: p.num("segments", 3.0),
            i_stall,
            i_max: p.num("i_max", 2.0 * i_stall),
            h: [0; 3],
            stall_t: 0.0,
            warned: false,
            diags: Vec::new(),
            theta: 0.0,
        }))
    }
    /// Output shaft speed (rpm) at solution x.
    fn rpm(&self, x: &[f64]) -> f64 {
        x[self.rotor.w] * 60.0 / (2.0 * PI) / self.gear
    }
    /// Motor shaft angle (rad): the theta unknown when the rotor has one, else the integral of the speed.
    fn theta(&self, x: &[f64]) -> f64 {
        if self.rotor.with_theta {
            x[self.rotor.th]
        } else {
            self.theta
        }
    }
}

impl Device for DcMotor {
    fn setup(&mut self, s: &mut Setup) {
        self.coil.setup(s, "armature");
        self.rotor.setup(s);
        let (br, w) = (self.coil.br, self.rotor.w);
        self.h = [s.entry(br, w), s.entry(w, br), if self.rotor.with_theta { s.entry(br, self.rotor.th) } else { 0 }];
    }
    fn load(&mut self, cx: &mut LoadCtx) {
        self.coil.load(cx);
        self.rotor.load(cx);
        let (br, w) = (self.coil.br, self.rotor.w);
        let (i, om) = (cx.x[br], cx.x[w]);
        // back-EMF ke w in the armature row, torque kt i in the rotor row (kt = ke)
        cx.m[self.h[0]] -= self.ke;
        cx.m[self.h[1]] -= self.ke;
        // load torques
        let (tl, dtl) = coulomb(self.t_load, om, 0.01 * self.w0);
        let tf = self.fan_k * om * om.abs();
        let dtf = 2.0 * self.fan_k * om.abs();
        cx.m[self.rotor.hww] += dtl + dtf;
        cx.rhs[w] -= tl + tf - (dtl + dtf) * om;
        if self.rotor.with_theta {
            // commutation ripple: e_r = i ripple sin(2 seg theta)
            let th = cx.x[self.rotor.th];
            let k = 2.0 * self.seg;
            let (sn, cs) = (k * th).cr_sin_cos();
            let e0 = i * self.ripple * sn;
            let de_di = self.ripple * sn;
            let de_dt = i * self.ripple * k * cs;
            cx.m[self.coil.h_br_br()] -= de_di;
            cx.m[self.h[2]] -= de_dt;
            cx.rhs[br] += e0 - de_di * i - de_dt * th;
        }
    }
    fn accept(&mut self, a: &AcceptCtx) -> bool {
        let i = self.coil.i(a.x).abs();
        let dt = a.t - a.t_prev;
        if !a.dc && !self.rotor.with_theta && dt > 0.0 {
            self.theta += 0.5 * (a.x[self.rotor.w] + a.x_prev[self.rotor.w]) * dt;
        }
        if !a.dc && i > 0.8 * self.i_stall && self.rpm(a.x).abs() < 0.05 * self.w0 * 60.0 / (2.0 * PI) / self.gear {
            self.stall_t += dt;
        } else {
            self.stall_t = 0.0;
        }
        if !self.warned && (self.stall_t > 2.0 || i > self.i_max) {
            self.warned = true;
            let d = if i > self.i_max {
                rating(&self.id, "current", i, "A", "i_max", self.i_max, a.t)
            } else {
                Diag::warning(
                    wcodes::W_RATING,
                    format!("{} is stalled for more than 2 s at {} (> 0.8 x i_stall = {}).", self.id, eng(i, "A"), eng(0.8 * self.i_stall, "A")),
                    format!("Reduce the load torque of {} or limit its current.", self.id),
                )
                .with_parts([self.id.clone()])
                .at_time(a.t)
            };
            self.diags.push(d);
        }
        false
    }
    fn pin_currents(&self, x: &[f64], _st: &States, out: &mut [f64]) {
        let i = self.coil.i(x);
        out[0] = i;
        out[1] = -i;
    }
    fn readouts(&self, x: &[f64], out: &mut Vec<(&'static str, f64)>) {
        let w = x[self.rotor.w];
        let i = self.coil.i(x);
        let torque = (self.ke * i - self.rotor.b * w) * self.gear;
        let p_mech = torque * w / self.gear;
        let p_el = (x[self.coil.a] - x[self.coil.b]) * i;
        out.push(("rpm", self.rpm(x)));
        out.push(("torque", torque));
        out.push(("p_mech", p_mech));
        out.push(("eff", if p_el > 1e-12 { (p_mech / p_el).clamp(0.0, 1.0) } else { 0.0 }));
        // output shaft angle (degrees, counted on: 720 after two turns) and the back-EMF ke w across the terminals
        out.push(("angle", self.theta(x).to_degrees() / self.gear));
        out.push(("back_emf", self.ke * w));
    }
    fn ui_state(&self, x: &[f64]) -> f64 {
        self.rpm(x)
    }
    fn take_diags(&mut self) -> Vec<Diag> {
        std::mem::take(&mut self.diags)
    }
    fn update(&mut self, p: &Part) -> Result<bool, Diag> {
        // live load torque slider
        self.t_load = p.num("t_load", 0.0) / self.gear;
        Ok(true)
    }
    fn save(&self) -> Vec<f64> {
        vec![self.stall_t, self.warned as u8 as f64, self.theta]
    }
    fn restore(&mut self, s: &[f64]) {
        if let [st, w, ..] = *s {
            self.stall_t = st;
            self.warned = w != 0.0;
        }
        if let Some(&th) = s.get(2) {
            self.theta = th;
        }
    }
}

// ---------------------------------------------------------------- stepper

struct Winding {
    coil: Coil,
    /// Phase 0 = A, 1 = B; sign of this winding's current in the phase current.
    phase: usize,
    sign: f64,
    hw: usize,
    ht: usize,
    hwi: usize,
    pa: usize,
    pb: usize,
}

pub struct Stepper {
    windings: Vec<Winding>,
    rotor: Rotor,
    kt: f64,
    nr: f64,
    t_detent: f64,
    t_load: f64,
    gear: f64,
    hwt: usize,
}

impl Stepper {
    pub fn build(p: &Part) -> Result<Box<dyn Device>, Diag> {
        let var = p.variant.as_deref();
        if var.is_some_and(|v| !STEP_VARIANTS.contains(&v)) {
            return Err(variant_err(p, STEP_VARIANTS));
        }
        let n = &p.nets;
        let (r, l) = (p.num("r_phase", 2.8), p.num("l_phase", 3e-3));
        let kt = p.num("t_hold", 0.4) / (2f64.sqrt() * p.num("i_rated", 1.0));
        // (pin a, pin b, phase, sign)
        let defs: Vec<(usize, usize, usize, f64)> = match var {
            Some("unipolar6") => vec![(0, 1, 0, 1.0), (1, 2, 0, 1.0), (3, 4, 1, 1.0), (4, 5, 1, 1.0)],
            // com, a1, b1, a2, b2: halves a1 -> com and com -> a2
            Some("unipolar5") => vec![(1, 0, 0, 1.0), (0, 3, 0, 1.0), (2, 0, 1, 1.0), (0, 4, 1, 1.0)],
            _ => vec![(0, 1, 0, 1.0), (2, 3, 1, 1.0)],
        };
        let windings = defs
            .into_iter()
            .map(|(a, b, phase, sign)| Winding { coil: Coil::new(n[a], n[b], r, l), phase, sign, hw: 0, ht: 0, hwi: 0, pa: a, pb: b })
            .collect();
        let gear = p.num("gear", 1.0);
        Ok(Box::new(Stepper {
            windings,
            rotor: Rotor { j: p.num("j", 5.4e-6), b: p.num("b", 1e-4), with_theta: true, lock_dc: true, ..Rotor::default() },
            kt,
            nr: p.num("steps", 200.0) / 4.0,
            t_detent: p.num("t_detent", 0.02),
            t_load: p.num("t_load", 0.0) / gear,
            gear,
            hwt: 0,
        }))
    }
    fn phase_i(&self, x: &[f64]) -> [f64; 2] {
        let mut ip = [0.0; 2];
        for w in &self.windings {
            ip[w.phase] += w.sign * w.coil.i(x);
        }
        ip
    }
    /// Output shaft angle in degrees.
    pub fn angle_deg(&self, x: &[f64]) -> f64 {
        x[self.rotor.th].to_degrees() / self.gear
    }
}

impl Device for Stepper {
    fn setup(&mut self, s: &mut Setup) {
        self.rotor.setup(s);
        let (w, th) = (self.rotor.w, self.rotor.th);
        for k in 0..self.windings.len() {
            let wd = &mut self.windings[k];
            wd.coil.setup(s, if wd.phase == 0 { "phase A" } else { "phase B" });
            wd.hw = s.entry(wd.coil.br, w);
            wd.ht = s.entry(wd.coil.br, th);
            wd.hwi = s.entry(w, wd.coil.br);
        }
        self.hwt = s.entry(w, th);
    }
    fn load(&mut self, cx: &mut LoadCtx) {
        self.rotor.load(cx);
        let (om, th) = (cx.x[self.rotor.w], cx.x[self.rotor.th]);
        let te = self.nr * th;
        let (sn, cs) = te.cr_sin_cos();
        let ip = self.phase_i(cx.x);
        let locked = self.rotor.locked(cx);
        for wd in &self.windings {
            wd.coil.load(cx);
            if locked {
                continue;
            }
            // e = sign * phase EMF: eA = -kt w sin(te), eB = kt w cos(te)
            let (e0, dew, det) = if wd.phase == 0 {
                (-self.kt * om * sn, -self.kt * sn, -self.kt * om * cs * self.nr)
            } else {
                (self.kt * om * cs, self.kt * cs, -self.kt * om * sn * self.nr)
            };
            let (e0, dew, det) = (wd.sign * e0, wd.sign * dew, wd.sign * det);
            cx.m[wd.hw] -= dew;
            cx.m[wd.ht] -= det;
            cx.rhs[wd.coil.br] += e0 - dew * om - det * th;
            // torque per winding current
            let dti = wd.sign * if wd.phase == 0 { -self.kt * sn } else { self.kt * cs };
            cx.m[wd.hwi] -= dti;
        }
        if locked {
            return;
        }
        // T = kt (-iA sin + iB cos) - td sin(4 te): the current part is in the matrix,
        // the theta part linearized here
        let dtt = self.nr * (self.kt * (-ip[0] * cs - ip[1] * sn) - 4.0 * self.t_detent * (4.0 * te).cr_cos());
        cx.m[self.hwt] -= dtt;
        cx.rhs[self.rotor.w] += -self.t_detent * (4.0 * te).cr_sin() - dtt * th;
        let (tl, dtl) = coulomb(self.t_load, om, 0.05);
        cx.m[self.rotor.hww] += dtl;
        cx.rhs[self.rotor.w] -= tl - dtl * om;
    }
    fn pin_currents(&self, x: &[f64], _st: &States, out: &mut [f64]) {
        for v in out.iter_mut() {
            *v = 0.0;
        }
        for wd in &self.windings {
            let i = wd.coil.i(x);
            out[wd.pa] += i;
            out[wd.pb] -= i;
        }
    }
    fn readouts(&self, x: &[f64], out: &mut Vec<(&'static str, f64)>) {
        out.push(("angle", self.angle_deg(x)));
        out.push(("rpm", x[self.rotor.w] * 60.0 / (2.0 * PI) / self.gear));
        out.push(("step", (x[self.rotor.th] * self.nr / (PI / 2.0)).round()));
        // the torque the windings and the detent put on the rotor, kt (-iA sin te + iB cos te) - t_detent sin 4 te, at
        // the output shaft (times the gear ratio)
        let te = self.nr * x[self.rotor.th];
        let ip = self.phase_i(x);
        out.push(("torque", (self.kt * (-ip[0] * te.cr_sin() + ip[1] * te.cr_cos()) - self.t_detent * (4.0 * te).cr_sin()) * self.gear));
    }
    fn ui_state(&self, x: &[f64]) -> f64 {
        self.angle_deg(x)
    }
    fn digital(&self, _out: &mut Vec<DigitalValue>) {}
    fn update(&mut self, p: &Part) -> Result<bool, Diag> {
        self.t_load = p.num("t_load", 0.0) / self.gear;
        Ok(true)
    }
}

// ------------------------------------------------------------------- bldc

pub struct Bldc {
    phases: Vec<Winding>,
    rotor: Rotor,
    ke: f64,
    pp: f64,
    trap: bool,
    t_load: f64,
    hwt: usize,
    halls: Vec<(Contact, usize)>,
    hall_bits: u8,
    hall_sup: Option<crate::device::G2>,
    hall_nets: [usize; 2],
}

/// Back-EMF shape and its derivative: smooth trapezoid or sine.
fn shape(trap: bool, x: f64) -> (f64, f64) {
    if trap {
        let k = 3.0;
        let s = x.cr_sin();
        let t = (k * s).cr_tanh();
        let n = k.cr_tanh();
        (t / n, k * (1.0 - t * t) * x.cr_cos() / n)
    } else {
        (x.cr_sin(), x.cr_cos())
    }
}

/// Peak of shape(x) - shape(x - 120 deg) for the smooth trapezoid: at x = 60 deg, 2 tanh(3 sqrt(3) / 2) / tanh(3) (the
/// literal, so the JS engine uses the same number).
pub const TRAP_LL_PEAK: f64 = 1.9878008365912798;

/// Per-phase back-EMF constant (V s/rad, the amplitude of the phase shape) from the datasheet kv: kv is the no-load
/// speed per volt of line-to-line back-EMF (peak), so 60 / (2 pi kv) is the line-to-line constant and the phase one is
/// that over the line-to-line peak of the shape: sqrt 3 for a sine, TRAP_LL_PEAK for the trapezoid. A 1000 kv motor
/// driven six-step from a 10 V bus runs about 10 000 rpm with no load.
pub fn bldc_ke(kv: f64, trap: bool) -> f64 {
    60.0 / (2.0 * PI * kv) / if trap { TRAP_LL_PEAK } else { 3f64.sqrt() }
}

impl Bldc {
    pub fn build(p: &Part) -> Result<Box<dyn Device>, Diag> {
        let var = p.variant.as_deref();
        if var.is_some_and(|v| !BLDC_VARIANTS.contains(&v)) {
            return Err(variant_err(p, BLDC_VARIANTS));
        }
        let n = &p.nets;
        let (r, l) = (p.num("r_phase", 0.1), p.num("l_phase", 20e-6));
        let phases = (0..3).map(|k| Winding { coil: Coil::new(n[k], 0, r, l), phase: k, sign: 1.0, hw: 0, ht: 0, hwi: 0, pa: k, pb: 99 }).collect();
        let hall = var == Some("hall");
        let halls = if hall { (0..3).map(|k| (Contact::new(n[3 + k], n[7], 50.0, 1e9, T_EDGE, false), 3 + k)).collect() } else { Vec::new() };
        Ok(Box::new(Bldc {
            phases,
            rotor: Rotor { j: p.num("j", 2e-6), b: 1e-6, with_theta: true, lock_dc: true, ..Rotor::default() },
            ke: bldc_ke(p.num("kv", 1000.0), p.str("emf").unwrap_or("trap") == "trap"),
            pp: p.num("poles", 14.0) / 2.0,
            trap: p.str("emf").unwrap_or("trap") == "trap",
            t_load: p.num("t_load", 0.0),
            hwt: 0,
            halls,
            hall_bits: 0,
            hall_sup: hall.then(crate::device::G2::default),
            hall_nets: if hall { [n[6], n[7]] } else { [0, 0] },
        }))
    }
    fn bits(&self, x: &[f64]) -> u8 {
        let te = self.pp * x[self.rotor.th];
        let mut b = 0;
        for k in 0..3 {
            if (te - k as f64 * 2.0 * PI / 3.0).cr_sin() > 0.0 {
                b |= 1 << k;
            }
        }
        b
    }
}

impl Device for Bldc {
    fn setup(&mut self, s: &mut Setup) {
        self.rotor.setup(s);
        let neutral = s.internal("star point");
        let (w, th) = (self.rotor.w, self.rotor.th);
        for wd in self.phases.iter_mut() {
            wd.coil.b = neutral;
            wd.coil.setup(s, "phase");
            wd.hw = s.entry(wd.coil.br, w);
            wd.ht = s.entry(wd.coil.br, th);
            wd.hwi = s.entry(w, wd.coil.br);
        }
        self.hwt = s.entry(w, th);
        for (c, _) in self.halls.iter_mut() {
            c.setup(s);
        }
        if let Some(g) = self.hall_sup.as_mut() {
            *g = crate::device::G2::new(s, self.hall_nets[0], self.hall_nets[1]);
        }
    }
    fn load(&mut self, cx: &mut LoadCtx) {
        self.rotor.load(cx);
        let (om, th) = (cx.x[self.rotor.w], cx.x[self.rotor.th]);
        let locked = self.rotor.locked(cx);
        let mut t_th = 0.0;
        let mut t0 = 0.0;
        for (k, wd) in self.phases.iter().enumerate() {
            wd.coil.load(cx);
            if locked {
                continue;
            }
            let x = self.pp * th - k as f64 * 2.0 * PI / 3.0;
            let (f, df) = shape(self.trap, x);
            let i = wd.coil.i(cx.x);
            // e = ke w f(x)
            let e0 = self.ke * om * f;
            let dew = self.ke * f;
            let det = self.ke * om * df * self.pp;
            cx.m[wd.hw] -= dew;
            cx.m[wd.ht] -= det;
            cx.rhs[wd.coil.br] += e0 - dew * om - det * th;
            // torque ke f i
            cx.m[wd.hwi] -= self.ke * f;
            t0 += self.ke * f * i;
            t_th += self.ke * df * self.pp * i;
        }
        if !locked {
            // theta dependence of the torque (current part is in the matrix)
            cx.m[self.hwt] -= t_th;
            cx.rhs[self.rotor.w] += t0 - t_th * th - t0;
            let (tl, dtl) = coulomb(self.t_load, om, 0.5);
            cx.m[self.rotor.hww] += dtl;
            cx.rhs[self.rotor.w] -= tl - dtl * om;
        }
        // The Hall sensors and their supply are electrical: they load the DC point too (only the rotor is held there).
        // Left out of it, the operating point had no supply current on hvcc (5 mA from a 1 kOhm feed is a 5 V drop) and
        // open-drain outputs that were off whatever the angle, and the first transient step jumped there and failed.
        for (c, _) in &self.halls {
            c.load(cx);
        }
        if let Some(g) = &self.hall_sup {
            let v = g.v(cx.x);
            let tt = (v / 0.2).cr_tanh();
            let gg = 5e-3 * (1.0 - tt * tt) / 0.2;
            g.conductance(cx, gg);
            g.current(cx, 5e-3 * tt - gg * v);
        }
    }
    fn event(&self, a: &AcceptCtx) -> bool {
        !a.dc && !self.halls.is_empty() && self.bits(a.x) != self.hall_bits
    }
    fn accept(&mut self, a: &AcceptCtx) -> bool {
        let mut ch = false;
        if !self.halls.is_empty() {
            let b = self.bits(a.x);
            if b != self.hall_bits || a.dc {
                self.hall_bits = b;
                for (k, (c, _)) in self.halls.iter_mut().enumerate() {
                    // open drain: low (closed) when the sensor reads 0
                    let closed = b >> k & 1 == 0;
                    if a.dc {
                        c.set_now(closed);
                    } else if c.closed() != closed {
                        c.go(a.t, closed, 0.0);
                    }
                }
                ch = true;
            }
            for (c, _) in self.halls.iter_mut() {
                ch |= c.accept(a.t);
            }
        }
        ch
    }
    fn has_breakpoints(&self) -> bool {
        !self.halls.is_empty()
    }
    fn next_breakpoint(&self, t: f64) -> f64 {
        self.halls.iter().map(|h| h.0.next_breakpoint(t)).fold(f64::INFINITY, f64::min)
    }
    fn pin_currents(&self, x: &[f64], _st: &States, out: &mut [f64]) {
        for v in out.iter_mut() {
            *v = 0.0;
        }
        for wd in &self.phases {
            out[wd.pa] = wd.coil.i(x);
        }
        for (c, pin) in &self.halls {
            let i = c.current(x);
            out[*pin] += i;
            out[7] -= i;
        }
        if let Some(g) = &self.hall_sup {
            let i = 5e-3 * (g.v(x) / 0.2).cr_tanh();
            out[6] += i;
            out[7] -= i;
        }
    }
    fn readouts(&self, x: &[f64], out: &mut Vec<(&'static str, f64)>) {
        let th = x[self.rotor.th];
        let mut t = 0.0;
        for (k, wd) in self.phases.iter().enumerate() {
            t += self.ke * shape(self.trap, self.pp * th - k as f64 * 2.0 * PI / 3.0).0 * wd.coil.i(x);
        }
        out.push(("rpm", self.ui_state(x)));
        out.push(("torque", t));
        // shaft angle (degrees, counted on)
        out.push(("angle", th.to_degrees()));
    }
    fn ui_state(&self, x: &[f64]) -> f64 {
        x[self.rotor.w] * 60.0 / (2.0 * PI)
    }
    fn digital(&self, out: &mut Vec<DigitalValue>) {
        if !self.halls.is_empty() {
            out.push(DigitalValue::bus("hall", 3, self.hall_bits as u64));
        }
    }
    fn update(&mut self, p: &Part) -> Result<bool, Diag> {
        self.t_load = p.num("t_load", 0.0);
        Ok(true)
    }
}
