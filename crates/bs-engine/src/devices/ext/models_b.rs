//! The models-b table types (MCU, display, sensors, RF): `mcu`, `display`,
//! `asensor`, `bridge_sensor`, `mic`, `touch`, `pir`, `ultrasonic`, `irrx`,
//! `gas`, `antenna`, `saw`, `balun`, `rfamp`.
//!
//! This module owns their pin tables (`tables.rs`, the editor's ext-pins.ts),
//! variant checks and DC info, and the models that live here:
//! - `mcu` without a program: a powered chip whose GPIOs follow `gpio` (pin
//!   modes: inputs with Schmitt levels and pull-ups, push-pull / open-drain
//!   outputs, PWM), with brown-out and reset; with `code` + `pinmap` the ctrl
//!   engine drives the mapped pins (`mcu.rs`) and this GPIO block the rest;
//! - `display` (`models_b_display.rs`): HD44780 bus decoder, SSD1306,
//!   ILI9341 and e-paper SPI / I2C controllers with their supply currents;
//! - `irrx`: carrier detector (live `carrier`, NEC `code` replay or a linked IR
//!   LED whose carrier frequency must sit within 10 % of f0);
//! - `rfamp`: S21 = gain_db in a 50 ohm system, z_in / z_out, P1dB from the
//!   describing function of the tanh compression, supply gating.
//!
//! The other types keep their models in `analog.rs` (asensor,
//! bridge_sensor) and `modules.rs` (mic, touch, pir, ultrasonic, gas,
//! antenna, saw, balun). None of these types loads as a placeholder.

use crate::math::CrMath as _;
use super::common::*;
use super::{ic, tables};
use crate::checks::DcInfo;
use crate::circuit::Part;
use crate::device::{Cap2, Device, DigitalValue, Edge, FdBlock, G2};
use crate::diag::Diag;
use crate::engine::{AcceptCtx, LoadCtx, Setup, States};
use crate::num::{smax, VT};
use std::f64::consts::PI;

pub const TYPES: &[&str] = &["mcu", "display", "asensor", "bridge_sensor", "mic", "touch", "pir", "ultrasonic", "irrx", "gas", "antenna", "saw", "balun", "rfamp"];

pub fn owns(kind: &str) -> bool {
    TYPES.contains(&kind)
}

fn any_count(kind: &str, variant: Option<&str>) -> bool {
    kind == "mcu" && matches!(variant, None | Some("generic"))
}

pub fn pin_names(kind: &str, variant: Option<&str>) -> Option<&'static [&'static str]> {
    if !owns(kind) {
        return None;
    }
    if any_count(kind, variant) {
        return ic::pin_names("chip", None);
    }
    tables::names(kind, variant)
}

pub fn pin_counts(kind: &str, variant: Option<&str>) -> Option<&'static [usize]> {
    if !owns(kind) {
        return None;
    }
    if any_count(kind, variant) {
        return ic::pin_counts("chip", None);
    }
    let n = tables::names(kind, variant)?.len();
    ic::pin_counts("chip", None).map(|c| &c[n - 1..n])
}

/// Parameter ranges of the types modelled in this module (the others come
/// from `analog::specs` / `modules::specs`).
pub fn specs(kind: &str) -> Option<Vec<Spec>> {
    Some(match kind {
        "mcu" => vec![ge0("idd"), gt0("vdd"), gt0("fs"), gt0("rout"), gt0("tr"), gt0("vbor"), gt0("r_pull"), gt0("tick"), gt0("rdac"), gt0("imax")],
        "display" => vec![ge0("idd"), gt0("vf_bl"), range("addr", 0.0, 127.0), gt0("t_refresh"), ge0("r_pull")],
        "irrx" => vec![gt0("f0"), gt0("i_th"), gt0("n_min"), gt0("t_gap"), ge0("code"), range("carrier", 0.0, 1.0)],
        "rfamp" => vec![any("gain_db"), gt0("f3db"), any("p1db"), ge0("nf_db"), ge0("icc"), gt0("z_in"), gt0("z_out"), gt0("vcc_min")],
        _ => return None,
    })
}

pub fn check_part(p: &Part, out: &mut Vec<Diag>) {
    if let Some(v) = p.variant.as_deref() {
        let vs: Vec<&str> = tables::variants(&p.kind).collect();
        if !vs.is_empty() && !vs.contains(&v) {
            out.push(variant_err(p, &vs));
        }
    }
    if p.kind == "mcu" {
        if let Err(d) = parse_gpio(p, &names_of(p)) {
            out.push(d);
        }
    }
    if p.kind == "gas" {
        if let Err(d) = super::modules::gas_rs_check(p) {
            out.push(d);
        }
    }
}

/// Pin names of a part of one of these types (mcu generic: `pinout`, the 6-pin default or numbers).
pub fn names_of(p: &Part) -> Vec<String> {
    if any_count(&p.kind, p.variant.as_deref()) {
        // a program in the MCU language declares the pins (VDD, GND, then in declaration order)
        if let Some(code) = p.str("code").filter(|c| p.kind == "mcu" && !c.trim().is_empty() && super::mcu_lang::detect(c, p.str("lang")) == super::mcu_lang::Lang::Mcu) {
            let v = super::mcu_lang::pin_names(code);
            if v.len() == p.pins.len() {
                return v;
            }
        }
        if let Some(po) = p.str("pinout") {
            let v: Vec<String> = po.split_whitespace().map(|t| t.rsplit_once(':').map_or(t, |x| x.0).to_string()).collect();
            if v.len() == p.pins.len() {
                return v;
            }
        }
        if p.pins.len() == 6 {
            return tables::names("mcu", None).unwrap().iter().map(|s| s.to_string()).collect();
        }
        return (1..=p.pins.len()).map(|k| k.to_string()).collect();
    }
    let t = tables::names(&p.kind, p.variant.as_deref()).unwrap_or(&[]);
    (0..p.pins.len()).map(|k| t.get(k).map_or_else(|| (k + 1).to_string(), |s| s.to_string())).collect()
}

/// DC info of the types modelled here (None: the type's own module answers).
pub fn dc_info(p: &Part) -> Option<DcInfo> {
    match p.kind.as_str() {
        "mcu" | "display" => Some(ic::placeholder_dc(p, &names_of(p))),
        "irrx" | "rfamp" => {
            let n = p.pins.len().min(tables::names(&p.kind, None).map_or(0, |t| t.len()));
            Some(DcInfo { groups: vec![(0..n).collect()], vbranches: vec![], ibranches: vec![], optional: vec![] })
        }
        _ => None,
    }
}

/// Builds the types modelled in this module (None: built elsewhere).
pub fn build(p: &Part) -> Option<Result<Box<dyn Device>, Diag>> {
    Some(match p.kind.as_str() {
        "display" => super::models_b_display::build(p),
        "irrx" => Irrx::build(p),
        "rfamp" => RfAmp::build(p),
        _ => return None,
    })
}

// ----------------------------------------------------------- pin classes

fn base(n: &str) -> String {
    let u = n.to_ascii_uppercase();
    match u.rsplit_once('_') {
        Some((b, d)) if d.chars().all(|c| c.is_ascii_digit()) => b.to_string(),
        _ => u,
    }
}

/// Main digital supply (VDD / VCC and numbered copies).
fn is_main_supply(n: &str) -> bool {
    matches!(base(n).as_str(), "VDD" | "VCC" | "DVDD" | "VDDIO" | "VCCIO" | "V3" | "3V3" | "5V" | "VIN" | "V+")
}

/// Any supply pin (main, analog, backup).
pub(crate) fn is_supply(n: &str) -> bool {
    is_main_supply(n) || matches!(base(n).as_str(), "AVCC" | "AVDD" | "VDDA" | "VCCA" | "VBAT")
}

pub(crate) fn is_ground(n: &str) -> bool {
    let u = base(n);
    matches!(u.as_str(), "GND" | "VSS" | "AGND" | "DGND" | "VSSA" | "PGND" | "V-" | "EP" | "PAD") || u.starts_with("GND") || u.starts_with("VSS")
}

fn is_reset(n: &str) -> bool {
    matches!(base(n).as_str(), "NRST" | "RESET" | "NRESET" | "RST" | "RST_N")
}

/// Supply current exp-free: i0 tanh(v / 0.3) (zero at 0 V, i0 above a volt), into the supply pin.
fn sup_load(g: &G2, cx: &mut LoadCtx, i0: f64) {
    let v = g.v(cx.x);
    let th = (v / 0.3).cr_tanh();
    let gg = i0 * (1.0 - th * th) / 0.3;
    g.conductance(cx, gg + 1e-12);
    g.current(cx, i0 * th - gg * v);
}
fn sup_i(g: &G2, x: &[f64], i0: f64) -> f64 {
    i0 * (g.v(x) / 0.3).cr_tanh() + 1e-12 * g.v(x)
}

/// Supply, ESD clamps, 1 GOhm leaks and pull resistors of an IC whose pins are
/// otherwise driven by the model (shared by the GPIO block and the displays).
pub(crate) struct Base {
    nets: Vec<usize>,
    /// (stamp, supply pin, ground pin, share of the supply current)
    sup: Vec<(G2, usize, usize, f64)>,
    leak: Vec<(G2, usize)>,
    pulls: Vec<(G2, usize, usize, f64)>,
    clamps: Vec<(Led, Led, usize, usize, usize)>,
    pub gnd: Option<usize>,
    pub vdd: Option<usize>,
}

impl Base {
    /// Supply pins draw shares of the supply current (main pins share 1, analog
    /// supplies 5 %, VBAT 1e-4); every other pin gets clamps to `vdd` / GND and a leak.
    pub fn new(p: &Part, names: &[String]) -> Base {
        Base::new_ex(p, names, &[])
    }
    /// As `new`, without clamps on the pins in `noclamp` (backlight, contrast pins: leak only).
    pub fn new_ex(p: &Part, names: &[String], noclamp: &[usize]) -> Base {
        let gnds: Vec<usize> = (0..names.len()).filter(|&k| is_ground(&names[k])).collect();
        let sups: Vec<usize> = (0..names.len()).filter(|&k| is_supply(&names[k]) && !gnds.contains(&k)).collect();
        let mains: Vec<usize> = sups.iter().copied().filter(|&k| is_main_supply(&names[k])).collect();
        let vdd = mains.first().or(sups.first()).copied();
        let gnd = gnds.first().copied();
        let mut b = Base { nets: p.nets.clone(), sup: Vec::new(), leak: Vec::new(), pulls: Vec::new(), clamps: Vec::new(), gnd, vdd };
        if let Some(g) = gnd {
            let nm = mains.len().max(1) as f64;
            for &s in &sups {
                let w = if mains.contains(&s) || mains.is_empty() { 1.0 / nm } else if base(&names[s]) == "VBAT" { 1e-4 } else { 0.05 };
                b.sup.push((G2::default(), s, g, w));
            }
        }
        for k in 0..names.len() {
            if sups.contains(&k) || gnds.contains(&k) {
                continue;
            }
            b.leak.push((G2::default(), k));
            if noclamp.contains(&k) {
                continue;
            }
            if let (Some(s), Some(g)) = (vdd, gnd) {
                b.clamps.push((Led::with_is(p.nets[k], p.nets[s], 1e-14, 1.0), Led::with_is(p.nets[g], p.nets[k], 1e-14, 1.0), k, s, g));
            }
        }
        b
    }
    pub fn nets(&self) -> &[usize] {
        &self.nets
    }
    /// Pull resistor r from pin a to pin b.
    pub fn pull(&mut self, a: usize, b: usize, r: f64) {
        if r > 0.0 && a != b {
            self.pulls.push((G2::default(), a, b, r));
        }
    }
    pub fn setup(&mut self, s: &mut Setup) {
        let n = &self.nets;
        for (g, a, b, _) in self.sup.iter_mut() {
            *g = G2::new(s, n[*a], n[*b]);
        }
        let gnet = self.gnd.map_or(0, |g| n[g]);
        for (g, k) in self.leak.iter_mut() {
            *g = G2::new(s, n[*k], gnet);
        }
        for (g, a, b, _) in self.pulls.iter_mut() {
            *g = G2::new(s, n[*a], n[*b]);
        }
        for (u, d, _, _, _) in self.clamps.iter_mut() {
            u.setup(s);
            d.setup(s);
        }
    }
    /// Stamp with total supply current `isup`.
    pub fn load(&mut self, cx: &mut LoadCtx, isup: f64) {
        for (g, _, _, w) in &self.sup {
            sup_load(g, cx, isup * w);
        }
        for (g, _) in &self.leak {
            g.conductance(cx, 1e-9);
        }
        for (g, _, _, r) in &self.pulls {
            g.conductance(cx, 1.0 / r);
        }
        for (u, d, _, _, _) in self.clamps.iter_mut() {
            u.load(cx);
            d.load(cx);
        }
    }
    pub fn converged(&self, x: &[f64]) -> bool {
        self.clamps.iter().all(|(u, d, _, _, _)| u.converged(x) && d.converged(x))
    }
    /// Adds this block's pin currents to `out` (does not clear it).
    pub fn pin_currents(&self, x: &[f64], isup: f64, out: &mut [f64]) {
        for (g, a, b, w) in &self.sup {
            let i = sup_i(g, x, isup * w);
            out[*a] += i;
            out[*b] -= i;
        }
        for (g, k) in &self.leak {
            let i = g.v(x) * 1e-9;
            out[*k] += i;
            if let Some(gp) = self.gnd {
                out[gp] -= i;
            }
        }
        for (g, a, b, r) in &self.pulls {
            let i = g.v(x) / r;
            out[*a] += i;
            out[*b] -= i;
        }
        for (u, d, k, s, g) in &self.clamps {
            let (iu, id) = (u.current(x), d.current(x));
            out[*k] += iu - id;
            out[*s] -= iu;
            out[*g] += id;
        }
    }
    /// Supply current actually drawn (sum over the supply pins).
    pub fn isup(&self, x: &[f64], isup: f64) -> f64 {
        self.sup.iter().map(|(g, _, _, w)| sup_i(g, x, isup * w)).sum()
    }
    /// Voltage between the main supply and ground pins.
    pub fn vdd(&self, x: &[f64]) -> f64 {
        match (self.vdd, self.gnd) {
            (Some(s), Some(g)) => x[self.nets[s]] - x[self.nets[g]],
            _ => 0.0,
        }
    }
    /// Voltage of pin k against ground.
    pub fn v(&self, x: &[f64], k: usize) -> f64 {
        x[self.nets[k]] - self.gnd.map_or(0.0, |g| x[self.nets[g]])
    }
}

/// Static name for a readout key (interned once per distinct name).
pub(crate) fn intern(s: &str) -> &'static str {
    use std::collections::HashSet;
    use std::sync::{Mutex, OnceLock};
    static SET: OnceLock<Mutex<HashSet<&'static str>>> = OnceLock::new();
    let m = SET.get_or_init(|| Mutex::new(HashSet::new()));
    let mut g = m.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(&k) = g.get(s) {
        return k;
    }
    let k: &'static str = Box::leak(s.to_string().into_boxed_str());
    g.insert(k);
    k
}

// --------------------------------------------------------------- mcu GPIO

#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) enum Mode {
    /// CMOS input (Schmitt levels), optional pull: 0 none, 1 up, -1 down.
    In(i8),
    /// Push-pull output at a fixed level.
    Out(bool),
    /// Open-drain output: true = released.
    Od(bool),
    /// Push-pull PWM: frequency, duty.
    Pwm(f64, f64),
}

fn parse_mode(s: &str) -> Option<Mode> {
    let l = s.trim().to_ascii_lowercase();
    let mut it = l.split([':', ' ', ',', '/', '@']).filter(|t| !t.is_empty());
    let head = it.next()?;
    Some(match head {
        "in" | "input" | "hiz" | "analog" | "ain" => Mode::In(0),
        "in_pu" | "pu" | "pullup" | "input_pullup" => Mode::In(1),
        "in_pd" | "pd" | "pulldown" | "input_pulldown" => Mode::In(-1),
        "out0" | "low" | "0" => Mode::Out(false),
        "out1" | "high" | "1" => Mode::Out(true),
        "out" => Mode::Out(it.next().is_some_and(|v| v == "1" || v == "high")),
        "od" | "od0" => Mode::Od(false),
        "od1" => Mode::Od(true),
        "pwm" => {
            let f: f64 = it.next().and_then(|v| v.parse().ok()).unwrap_or(1e3);
            let d: f64 = it.next().and_then(|v| v.parse().ok()).unwrap_or(0.5);
            if !(f.is_finite() && f > 0.0 && d.is_finite()) {
                return None;
            }
            Mode::Pwm(f, d.clamp(0.0, 1.0))
        }
        _ => return None,
    })
}

/// (pin index, mode) from `gpio`: an object {"PB0": "out1", "PB1": "pwm 1000 0.25"}
/// or a string "PB0=out1 PB1=pwm:1000:0.25 PA0:in_pu".
pub(crate) fn parse_gpio(p: &Part, names: &[String]) -> Result<Vec<(usize, Mode)>, Diag> {
    let mut items: Vec<(String, String)> = Vec::new();
    match p.p.get("gpio") {
        None => {}
        Some(v) if v.is_object() => {
            for (k, m) in v.as_object().unwrap() {
                items.push((k.clone(), m.as_str().map_or_else(|| m.to_string(), |s| s.to_string())));
            }
        }
        Some(v) => {
            for tok in v.as_str().unwrap_or("").split_whitespace() {
                let (a, b) = tok.split_once('=').or_else(|| tok.split_once(':')).unwrap_or((tok, ""));
                items.push((a.to_string(), b.to_string()));
            }
        }
    }
    let mut out = Vec::new();
    for (pin, m) in items {
        let Some(k) = names.iter().position(|n| n.eq_ignore_ascii_case(&pin)) else {
            return Err(param_err(p, "gpio", format!("{} (mcu) gpio names pin {pin}, which the part does not have.", p.id), format!("Use pin names of {} (e.g. {}).", p.id, names.iter().take(4).cloned().collect::<Vec<_>>().join(", "))));
        };
        if is_supply(&names[k]) || is_ground(&names[k]) {
            return Err(param_err(p, "gpio", format!("{} (mcu) gpio sets a mode on the supply pin {pin}.", p.id), format!("Give modes to I/O pins of {} only.", p.id)));
        }
        let Some(md) = parse_mode(&m) else {
            return Err(param_err(
                p,
                "gpio",
                format!("{} (mcu) gpio mode \"{m}\" for {pin} is not one of in, in_pu, in_pd, out0, out1, od0, od1, pwm:<Hz>:<duty>.", p.id),
                format!("Set {pin} of {} to a mode like \"out1\" or \"pwm:1000:0.5\".", p.id),
            ));
        };
        out.push((k, md));
    }
    Ok(out)
}

struct Io {
    pin: usize,
    mode: Mode,
    drv: Drive,
    edge: Edge,
    /// input level (Schmitt), last accepted
    lv: bool,
}

/// Generic powered MCU: GPIO modes from `gpio`; brown-out at `vbor`, reset
/// pin (NRST / RESET) with a 40 k pull-up; outputs are released while the
/// chip is unpowered or held in reset (as after a real reset, every
/// unconfigured pin is an input).
pub struct Gpio {
    names: Vec<String>,
    base: Base,
    io: Vec<Io>,
    rst: Option<usize>,
    idd: f64,
    rout: f64,
    vbor: f64,
    run: bool,
    t_acc: f64,
    pwm_duty: Vec<(&'static str, f64)>,
}

impl Gpio {
    /// GPIO block of an mcu part; `skip` = pins driven by someone else (the ctrl program).
    pub fn new(p: &Part, names: Vec<String>, skip: &[usize]) -> Result<Gpio, Diag> {
        let modes = parse_gpio(p, &names)?;
        let mut base = Base::new(p, &names);
        let rout = p.num("rout", 25.0).max(1e-3);
        let tr = p.num("tr", 10e-9);
        let rp = p.num("r_pull", 40e3);
        let (vdd, gnd) = (base.vdd, base.gnd);
        let mut io = Vec::new();
        let mut rst = None;
        let mut pwm_duty = Vec::new();
        for k in 0..names.len() {
            if is_supply(&names[k]) || is_ground(&names[k]) || skip.contains(&k) {
                continue;
            }
            let mode = modes.iter().find(|m| m.0 == k).map_or(Mode::In(0), |m| m.1);
            if is_reset(&names[k]) {
                rst = Some(io.len());
                if let Some(s) = vdd {
                    base.pull(k, s, rp);
                }
            }
            match mode {
                Mode::In(1) => {
                    if let Some(s) = vdd {
                        base.pull(k, s, rp)
                    }
                }
                Mode::In(-1) => {
                    if let Some(g) = gnd {
                        base.pull(k, g, rp)
                    }
                }
                Mode::Pwm(_, d) => pwm_duty.push((intern(&format!("{}_duty", names[k])), d)),
                _ => {}
            }
            let init = match mode {
                Mode::Out(v) | Mode::Od(v) => v as u8 as f64,
                Mode::Pwm(_, d) => (d > 0.0) as u8 as f64,
                Mode::In(_) => 0.0,
            };
            let n = &p.nets;
            let drv = Drive::new(n[k], vdd.map_or(0, |s| n[s]), gnd.map_or(0, |g| n[g]));
            io.push(Io { pin: k, mode, drv, edge: Edge::new(init, tr), lv: false });
        }
        Ok(Gpio { names, base, io, rst, idd: p.num("idd", 10e-3), rout, vbor: p.num("vbor", 1.8), run: true, t_acc: 0.0, pwm_duty })
    }
    pub fn build(p: &Part) -> Result<Box<dyn Device>, Diag> {
        Ok(Box::new(Gpio::new(p, names_of(p), &[])?))
    }
    fn run_now(&self, x: &[f64]) -> bool {
        let vdd = self.base.vdd(x);
        let rst_ok = self.rst.is_none_or(|r| self.base.v(x, self.io[r].pin) > 0.5 * vdd);
        vdd > self.vbor && rst_ok
    }
    /// Output level wanted at time t.
    fn want(io: &Io, t: f64) -> f64 {
        match io.mode {
            Mode::Out(v) | Mode::Od(v) => v as u8 as f64,
            Mode::Pwm(f, d) => {
                let k = (t * f + 1e-9).floor();
                ((t * f - k) < d - 1e-9) as u8 as f64
            }
            Mode::In(_) => 0.0,
        }
    }
    /// (g, w) of an output's drive at time t.
    fn drive(&self, io: &Io, t: f64) -> (f64, f64) {
        if !self.run {
            return (0.0, 0.0);
        }
        let s = io.edge.value(t);
        match io.mode {
            Mode::Out(_) | Mode::Pwm(..) => (1.0 / self.rout, s),
            Mode::Od(_) => (((1.0 - s) / self.rout).max(0.0), 0.0),
            Mode::In(_) => (0.0, 0.0),
        }
    }
    fn is_out(io: &Io) -> bool {
        !matches!(io.mode, Mode::In(_))
    }
}

impl Device for Gpio {
    fn setup(&mut self, s: &mut Setup) {
        self.base.setup(s);
        for io in self.io.iter_mut().filter(|io| !matches!(io.mode, Mode::In(_))) {
            io.drv.setup(s);
        }
    }
    fn load(&mut self, cx: &mut LoadCtx) {
        self.base.load(cx, self.idd);
        for io in self.io.iter().filter(|io| Self::is_out(io)) {
            let (g, w) = self.drive(io, cx.t);
            if g > 0.0 {
                io.drv.load(cx, g, w, 0.0);
            }
        }
    }
    fn converged(&self, x: &[f64]) -> bool {
        self.base.converged(x)
    }
    fn event(&self, a: &AcceptCtx) -> bool {
        !a.dc && self.run_now(a.x) != self.run
    }
    fn accept(&mut self, a: &AcceptCtx) -> bool {
        let t = a.t;
        self.t_acc = t;
        let mut ch = false;
        let run = self.run_now(a.x);
        if run != self.run {
            self.run = run;
            ch = true;
        }
        let vdd = self.base.vdd(a.x);
        for k in 0..self.io.len() {
            let v = self.base.v(a.x, self.io[k].pin);
            let io = &mut self.io[k];
            io.lv = if io.lv { v > 0.4 * vdd } else { v > 0.6 * vdd };
            if matches!(io.mode, Mode::In(_)) {
                continue;
            }
            let w = Self::want(io, t + 1e-12);
            if w != io.edge.target {
                if a.dc {
                    io.edge = Edge { from: w, target: w, t0: -1.0, tr: io.edge.tr };
                } else {
                    io.edge.go(t, w);
                }
                ch = true;
            }
        }
        ch
    }
    fn has_breakpoints(&self) -> bool {
        true
    }
    fn next_breakpoint(&self, t: f64) -> f64 {
        let mut b = f64::INFINITY;
        for io in &self.io {
            b = b.min(io.edge.next_breakpoint(t));
            if let Mode::Pwm(f, d) = io.mode {
                if d > 0.0 && d < 1.0 {
                    let k = (t * f + 1e-9).floor();
                    for c in [(k + d) / f, (k + 1.0) / f, (k + 1.0 + d) / f] {
                        if c > t * (1.0 + 1e-12) + 1e-15 {
                            b = b.min(c);
                            break;
                        }
                    }
                }
            }
        }
        b
    }
    fn max_step(&self) -> f64 {
        self.io.iter().filter_map(|io| if let Mode::Pwm(f, _) = io.mode { Some(0.25 / f) } else { None }).fold(f64::INFINITY, f64::min)
    }
    fn pin_currents(&self, x: &[f64], _st: &States, out: &mut [f64]) {
        for v in out.iter_mut() {
            *v = 0.0;
        }
        self.base.pin_currents(x, self.idd, out);
        let (s, g) = (self.base.vdd, self.base.gnd);
        for io in self.io.iter().filter(|io| Self::is_out(io)) {
            let (gg, w) = self.drive(io, self.t_acc);
            if gg > 0.0 {
                let (i, ih, il) = io.drv.currents(x, gg, w, 0.0);
                out[io.pin] += i;
                if let Some(s) = s {
                    out[s] += ih;
                }
                if let Some(g) = g {
                    out[g] += il;
                }
            }
        }
    }
    fn readouts(&self, x: &[f64], out: &mut Vec<(&'static str, f64)>) {
        out.push(("idd", self.base.isup(x, self.idd)));
        out.push(("vdd", self.base.vdd(x)));
        out.push(("run", self.run as u8 as f64));
        for &(k, d) in &self.pwm_duty {
            out.push((k, if self.run { d } else { 0.0 }));
        }
    }
    fn digital(&self, out: &mut Vec<DigitalValue>) {
        for io in &self.io {
            let v = if Self::is_out(io) && self.run {
                match io.mode {
                    Mode::Od(_) if io.edge.target > 0.5 => io.lv,
                    _ => io.edge.target > 0.5,
                }
            } else {
                io.lv
            };
            out.push(DigitalValue::bit(&self.names[io.pin], v));
        }
    }
}

// ---------------------------------------------------------------- irrx

/// Linked IR emitter (nets appended by `sensors::with_link`): diode current from its terminal voltage.
#[derive(Clone, Copy, Debug)]
struct Emitter {
    a: usize,
    k: usize,
    is: f64,
    vte: f64,
    rs: f64,
}

impl Emitter {
    fn from(p: &Part) -> Option<Emitter> {
        if p.num("link_nets", 0.0) < 1.5 {
            return None;
        }
        let n = p.nets.len();
        Some(Emitter { a: p.nets[n - 2], k: p.nets[n - 1], is: p.num("link_is", 1e-18), vte: p.num("link_n", 2.0) * VT, rs: p.num("link_rs", 0.0) })
    }
    fn i(&self, x: &[f64]) -> f64 {
        let v = x[self.a] - x[self.k];
        if v <= 0.0 {
            return 0.0;
        }
        let mut vj = v.min(self.vte * (1.0 / self.is).cr_ln());
        for _ in 0..30 {
            let e = (vj / self.vte).min(80.0).cr_exp();
            let i = self.is * (e - 1.0);
            let f = vj + i * self.rs - v;
            let dv = f / (1.0 + self.rs * self.is * e / self.vte);
            vj -= dv;
            if dv.abs() < 1e-12 {
                break;
            }
        }
        (self.is * ((vj / self.vte).min(80.0).cr_exp() - 1.0)).max(0.0)
    }
}

/// IR receiver module (TSOP38238 / VS1838B): OUT is an open collector with a
/// 30 k pull-up to VS, active low. It goes low n_min carrier cycles after a
/// carrier within 10 % of f0 starts and is released t_gap after it stops
/// (output pulse = burst + 37 us at the defaults, inside the datasheet's
/// burst - 5/f0 ... burst + 6/f0). Unmodulated light is ignored.
/// Carrier sources: the live `carrier` switch (an ideal f0 carrier), the NEC
/// frame of `code` (sent at 10 ms) and a `link`ed IR LED whose current
/// crosses i_th.
pub struct Irrx {
    nets: Vec<usize>,
    out: Drive,
    sup: G2,
    pull: G2,
    lvl: Edge,
    f0: f64,
    d_on: f64,
    t_gap: f64,
    i_th: f64,
    bursts: Vec<(f64, f64)>,
    // live switch
    ir: bool,
    ir_on: f64,
    ir_off: f64,
    // linked emitter: light level; current carrier run (start, last rising edge, cycles, 0 = none);
    // last finished run (start, end)
    em: Option<Emitter>,
    light: bool,
    run_on: f64,
    last: f64,
    cycles: u32,
    f_on: f64,
    f_off: f64,
    t_acc: f64,
}

const IR_OUT: usize = 0;
const IR_GND: usize = 1;
const IR_VS: usize = 2;

impl Irrx {
    pub fn build(p: &Part) -> Result<Box<dyn Device>, Diag> {
        let n = &p.nets;
        let f0 = p.num("f0", 38e3);
        let bursts = if p.has("code") { nec(p.num("code", 0.0) as u32, 10e-3) } else { Vec::new() };
        let ir = p.num("carrier", 0.0) >= 0.5;
        Ok(Box::new(Irrx {
            nets: n.clone(),
            out: Drive::new(n[IR_OUT], n[IR_VS], n[IR_GND]),
            sup: G2::default(),
            pull: G2::default(),
            lvl: Edge::new(1.0, 1e-6),
            f0,
            d_on: p.num("n_min", 10.0) / f0,
            t_gap: p.num("t_gap", 300e-6),
            i_th: p.num("i_th", 1e-3),
            bursts,
            ir,
            ir_on: if ir { -1.0 } else { f64::INFINITY },
            ir_off: if ir { f64::INFINITY } else { -1.0 },
            em: Emitter::from(p),
            light: false,
            run_on: f64::INFINITY,
            last: -1.0,
            cycles: 0,
            f_on: f64::INFINITY,
            f_off: -1.0,
            t_acc: 0.0,
        }))
    }
    /// Is a carrier window [on, off) detected at t (low output)?
    fn win(&self, on: f64, off: f64, t: f64) -> bool {
        off - on >= self.d_on && t >= on + self.d_on && t < off + self.t_gap
    }
    fn detected(&self, t: f64) -> bool {
        let live = self.win(self.ir_on, self.ir_off, t) || (self.ir && t >= self.ir_on + self.d_on);
        let link = self.win(self.f_on, self.f_off, t) || (self.cycles > 0 && t >= self.run_on + self.d_on);
        live || link || self.bursts.iter().any(|&(a, b)| self.win(a, b, t))
    }
    fn drive(&self, t: f64) -> f64 {
        ((1.0 - self.lvl.value(t)) / 50.0).max(1e-9)
    }
}

impl Device for Irrx {
    fn setup(&mut self, s: &mut Setup) {
        self.out.setup(s);
        let n = &self.nets;
        self.sup = G2::new(s, n[IR_VS], n[IR_GND]);
        self.pull = G2::new(s, n[IR_OUT], n[IR_VS]);
    }
    fn load(&mut self, cx: &mut LoadCtx) {
        self.out.load(cx, self.drive(cx.t), 0.0, 0.0);
        sup_load(&self.sup, cx, 0.4e-3);
        self.pull.conductance(cx, 1.0 / 30e3);
    }
    fn event(&self, a: &AcceptCtx) -> bool {
        !a.dc && self.em.is_some_and(|e| (e.i(a.x) > self.i_th) != self.light)
    }
    fn accept(&mut self, a: &AcceptCtx) -> bool {
        let t = a.t;
        self.t_acc = t;
        if let Some(e) = self.em {
            let lit = e.i(a.x) > self.i_th;
            if lit != self.light {
                self.light = lit;
                if lit && !a.dc {
                    let ok = ((t - self.last) * self.f0 - 1.0).abs() <= 0.1;
                    if self.cycles > 0 && ok {
                        self.cycles += 1;
                    } else {
                        if self.cycles > 0 {
                            // off-band period: the run so far ends at its last cycle, a new one starts here
                            (self.f_on, self.f_off) = (self.run_on, self.last + 0.5 / self.f0);
                        }
                        self.run_on = t;
                        self.cycles = 1;
                    }
                    self.last = t;
                }
            }
            // carrier gone: no rising edge for 1.5 periods
            if self.cycles > 0 && t >= self.last + 1.5 / self.f0 - 1e-12 {
                (self.f_on, self.f_off) = (self.run_on, self.last + 0.5 / self.f0);
                self.cycles = 0;
            }
        }
        let want = (!self.detected(t + 1e-12)) as u8 as f64;
        if want != self.lvl.target {
            if a.dc {
                self.lvl = Edge { from: want, target: want, t0: -1.0, tr: self.lvl.tr };
            } else {
                self.lvl.go(t, want);
            }
            return true;
        }
        false
    }
    fn has_breakpoints(&self) -> bool {
        true
    }
    fn next_breakpoint(&self, t: f64) -> f64 {
        let mut b = self.lvl.next_breakpoint(t);
        let mut c = |v: f64| {
            if v > t && v < b {
                b = v;
            }
        };
        for &(s, e) in &self.bursts {
            c(s + self.d_on);
            c(e + self.t_gap);
        }
        c(self.ir_on + self.d_on);
        c(self.ir_off + self.t_gap);
        c(self.f_off + self.t_gap);
        if self.cycles > 0 {
            c(self.run_on + self.d_on);
            c(self.last + 1.5 / self.f0);
        }
        b
    }
    fn pin_currents(&self, x: &[f64], _st: &States, out: &mut [f64]) {
        for v in out.iter_mut() {
            *v = 0.0;
        }
        let (i, ih, il) = self.out.currents(x, self.drive(self.t_acc), 0.0, 0.0);
        out[IR_OUT] += i;
        out[IR_VS] += ih;
        out[IR_GND] += il;
        let is = sup_i(&self.sup, x, 0.4e-3);
        out[IR_VS] += is;
        out[IR_GND] -= is;
        let ip = self.pull.v(x) / 30e3;
        out[IR_OUT] += ip;
        out[IR_VS] -= ip;
    }
    fn readouts(&self, _x: &[f64], out: &mut Vec<(&'static str, f64)>) {
        out.push(("out", self.lvl.target));
        out.push(("carrier", (self.ir || self.cycles > 0 || self.bursts.iter().any(|&(a, b)| self.t_acc >= a && self.t_acc < b)) as u8 as f64));
    }
    fn digital(&self, out: &mut Vec<DigitalValue>) {
        out.push(DigitalValue::bit("out", self.lvl.target > 0.5));
    }
    fn update(&mut self, p: &Part) -> Result<bool, Diag> {
        let ir = p.num("carrier", 0.0) >= 0.5;
        if ir != self.ir {
            self.ir = ir;
            if ir {
                self.ir_on = self.t_acc;
                self.ir_off = f64::INFINITY;
            } else {
                self.ir_off = self.t_acc;
            }
        }
        Ok(true)
    }
    fn save(&self) -> Vec<f64> {
        vec![self.ir as u8 as f64, self.ir_on, self.ir_off]
    }
    fn restore(&mut self, s: &[f64]) {
        if s.len() == 3 {
            self.ir = s[0] > 0.5;
            self.ir_on = s[1];
            self.ir_off = s[2];
        }
    }
}

/// NEC frame for a 32-bit code starting at t0: (start, end) of each carrier burst.
fn nec(code: u32, t0: f64) -> Vec<(f64, f64)> {
    let mut v = vec![(t0, t0 + 9e-3)];
    let mut t = t0 + 9e-3 + 4.5e-3;
    for k in 0..32 {
        let bit = code >> k & 1 == 1;
        v.push((t, t + 562.5e-6));
        t += 562.5e-6 + if bit { 1687.5e-6 } else { 562.5e-6 };
    }
    v.push((t, t + 562.5e-6));
    v
}

// ---------------------------------------------------------------- rfamp

/// Fundamental amplitude of tanh(a sin th) (describing function times a).
fn tanh_fund(a: f64) -> f64 {
    let n = 400;
    let mut s = 0.0;
    for k in 0..n {
        let th = PI * (k as f64 + 0.5) / n as f64;
        s += (a * th.cr_sin()).cr_tanh() * th.cr_sin();
    }
    2.0 / PI * s * PI / n as f64
}

/// Drive level a at which tanh compresses its fundamental by 1 dB.
fn a_1db() -> f64 {
    let target = 10f64.cr_powf(-1.0 / 20.0);
    let (mut lo, mut hi) = (0.01, 3.0);
    for _ in 0..60 {
        let m = 0.5 * (lo + hi);
        if tanh_fund(m) / m > target {
            lo = m;
        } else {
            hi = m;
        }
    }
    0.5 * (lo + hi)
}

#[derive(Clone, Copy, Debug)]
struct RfP {
    /// open-circuit voltage gain (2 * 10^(gain_db / 20) * z_out-matched)
    av: f64,
    vsat: f64,
    vcc_on: f64,
}

/// Nodes Y, IN, GND, VCC: Y = vsat tanh(av vin / vsat), gated by the supply.
fn rf_target(p: &RfP, v: &[f64], i: &mut [f64]) {
    let vin = v[1] - v[2];
    let pw = 0.5 * (1.0 + ((v[3] - v[2] - 0.8 * p.vcc_on) / (0.1 * p.vcc_on)).cr_tanh());
    let t = pw * p.vsat * (p.av * vin / p.vsat).cr_tanh();
    i[0] = v[0] - (v[2] + t);
    i[1] = 0.0;
    i[2] = 0.0;
    i[3] = 0.0;
}

/// RF gain block (MMIC, e.g. a 15 dB / P1dB 15 dBm part): input z_in to GND;
/// the output is a Thevenin source 2 G vin behind z_out, so in a 50 ohm
/// system |S21| = G = 10^(gain_db / 20); single pole at f3db; the open-circuit
/// output compresses as vsat tanh(.) with vsat set so the output power into
/// 50 ohm is 1 dB compressed at p1db (dBm); gain fades out below 0.8 vcc_min.
/// Output current comes from VCC / returns to GND (exact KCL); icc quiescent.
pub struct RfAmp {
    nets: Vec<usize>,
    p: RfP,
    y: usize,
    cy: Cap2,
    tau: f64,
    tgt: FdBlock,
    out: FdBlock,
    rin: G2,
    sup: G2,
    icc: f64,
    z_in: f64,
    z_out: f64,
}

/// Output stage: OUT follows Y through z_out; current from VCC / to GND.
fn rf_out(z: f64, v: &[f64], i: &mut [f64]) {
    let io = (v[0] - v[3]) / z;
    i[0] = io;
    i[1] = smax(-io, 0.0, 1e-7);
    i[2] = -smax(io, 0.0, 1e-7);
    i[3] = 0.0;
}

impl RfAmp {
    pub fn build(p: &Part) -> Result<Box<dyn Device>, Diag> {
        let p1 = p.num("p1db", 15.0);
        let z_out = p.num("z_out", 50.0);
        // load amplitude at P1dB into 50 ohm; the open-circuit fundamental is (50 + z_out) / 50 times that
        let vl = (2.0 * 50.0 * 10f64.cr_powf((p1 - 30.0) / 10.0)).sqrt();
        let vsat = vl * (50.0 + z_out) / 50.0 / tanh_fund(a_1db());
        let g = 10f64.cr_powf(p.num("gain_db", 15.0) / 20.0);
        Ok(Box::new(RfAmp {
            nets: p.nets.clone(),
            p: RfP { av: g * (50.0 + z_out) / 50.0, vsat, vcc_on: p.num("vcc_min", 2.7) },
            y: 0,
            cy: Cap2::default(),
            tau: 1.0 / (2.0 * PI * p.num("f3db", 3e9)),
            tgt: FdBlock::default(),
            out: FdBlock::default(),
            rin: G2::default(),
            sup: G2::default(),
            icc: p.num("icc", 30e-3),
            z_in: p.num("z_in", 50.0),
            z_out,
        }))
    }
}

impl Device for RfAmp {
    fn setup(&mut self, s: &mut Setup) {
        // IN, OUT, VCC, GND
        let n = &self.nets;
        self.y = s.internal("rf out");
        self.cy = Cap2::new(s, self.y, 0);
        self.tgt = FdBlock::new(s, &[self.y, n[0], n[3], n[2]]);
        self.out = FdBlock::new(s, &[n[1], n[2], n[3], self.y]);
        self.rin = G2::new(s, n[0], n[3]);
        self.sup = G2::new(s, n[2], n[3]);
    }
    fn load(&mut self, cx: &mut LoadCtx) {
        let p = self.p;
        let z = self.z_out;
        self.tgt.load(cx, |v, i| rf_target(&p, v, i));
        self.cy.load(cx, self.tau);
        self.out.load(cx, |v, i| rf_out(z, v, i));
        self.rin.conductance(cx, 1.0 / self.z_in);
        sup_load(&self.sup, cx, self.icc);
    }
    fn pin_currents(&self, x: &[f64], _st: &States, out: &mut [f64]) {
        let n = &self.nets;
        let mut i = [0.0; 4];
        rf_out(self.z_out, &[x[n[1]], x[n[2]], x[n[3]], x[self.y]], &mut i);
        let ir = self.rin.v(x) / self.z_in;
        let is = sup_i(&self.sup, x, self.icc);
        out[0] = ir;
        out[1] = i[0];
        out[2] = i[1] + is;
        out[3] = i[2] - ir - is;
    }
    fn readouts(&self, x: &[f64], out: &mut Vec<(&'static str, f64)>) {
        out.push(("icc", sup_i(&self.sup, x, self.icc)));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn tanh_1db_point() {
        let a = a_1db();
        assert!((tanh_fund(a) / a - 10f64.cr_powf(-0.05)).abs() < 1e-6);
        // small signal: fundamental of tanh(a sin) ~ a
        assert!((tanh_fund(1e-3) / 1e-3 - 1.0).abs() < 1e-5);
    }
    #[test]
    fn gpio_modes_parse() {
        assert_eq!(parse_mode("pwm:1000:0.25"), Some(Mode::Pwm(1000.0, 0.25)));
        assert_eq!(parse_mode("OUT1"), Some(Mode::Out(true)));
        assert_eq!(parse_mode("in_pu"), Some(Mode::In(1)));
        assert_eq!(parse_mode("od1"), Some(Mode::Od(true)));
        assert_eq!(parse_mode("bogus"), None);
    }
}
