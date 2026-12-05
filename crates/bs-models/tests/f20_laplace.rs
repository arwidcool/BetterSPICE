//! PSpice LAPLACE sources as the converter writes them for ngspice (beta F20), checked against closed forms:
//! - a first-order low pass G / (1 + s TAU) to a 1 V step: G (1 - exp(-t / TAU));
//! - TI's S_XFER (the averaged regulator models: LM5116, LMR14203X, LMZ13608 ...), H = c0_num / (c2_den s^2 + c1_den s +
//!   c0_den): the step response of a damped pair and |H(j w)| in AC.
//!
//! The coefficients use the subcircuit's own parameters, and instances set other values (`XA1 IL ILS S_XFER PARAMS:
//! c2_den=6.48e-14 c1_den=0.0`, TI LMR14203X; `PARAMS: c1_den = {c1_den}` from the module's VIN and VOUT, LMZ13608). The
//! converter evaluated them once with the header's defaults, so every instance ran the default H(s).
//! ngspice has no LAPLACE source in any form, so the raw text fails and the conversion is the text to run (`required`).

use bs_models::convert::convert;
use bs_models::ng::{self, Mode, Plot};
use bs_models::parse::{DefRef, Library};
use std::path::Path;
use std::time::Duration;

/// Convert subcircuit `name` of `lib_text` (PSpice dialect) and run it with `bench` in ngspice's native mode.
fn run(lib_text: &str, name: &str, bench: &[&str]) -> (Plot, String) {
    let mut lib = Library::new();
    lib.load_text(Path::new("mem/f20.lib"), lib_text);
    let i = lib.find_subckt(name, None).unwrap_or_else(|| panic!("no {name}"));
    let deck = bs_models::deck::closure(&lib, DefRef::Subckt(i));
    let conv = convert(&lib, &deck, "pspice");
    assert!(conv.unsupported().is_none(), "{:?}\n{}", conv.unsupported(), conv.deck.text());
    assert_eq!(conv.required(), Some("LAPLACE->state-space"), "the raw text cannot run in ngspice: the conversion runs from the start");
    let mut lines = vec!["* f20 test".to_string()];
    lines.extend(conv.deck.lines.iter().cloned());
    lines.extend(bench.iter().map(|s| s.to_string()));
    lines.push(".end".into());
    let text = lines.join("\n");
    match ng::run(&lines, Mode::Native, Duration::from_secs(60)) {
        Ok(p) => (p, text),
        Err(e) => panic!("{e:?}\n{text}"),
    }
}

fn y_at(p: &Plot, v: &str, t: f64) -> f64 {
    let y = p.get(v).unwrap_or_else(|| panic!("no {v}: {:?}", p.v.keys()));
    let x = &p.x;
    let k = x.partition_point(|&a| a < t).clamp(1, x.len() - 1);
    let (x0, x1) = (x[k - 1], x[k]);
    if x1 == x0 {
        return y[k];
    }
    y[k - 1] + (y[k] - y[k - 1]) * (t - x0) / (x1 - x0)
}

const LPF: &str = ".SUBCKT LPF 1 2 PARAMS: TAU=1m G=1
E1 2 0 LAPLACE {G*V(1)}={1/(1+s*TAU)}
.ENDS
.SUBCKT TWO 1 2 3
X1 1 2 LPF
X2 1 3 LPF PARAMS: TAU=0.1m G=3
.ENDS
";

#[test]
fn a_first_order_laplace_follows_each_instance_parameters() {
    bs_ngspice::require_ngspice!();
    let (p, text) = run(LPF, "TWO", &["V1 in 0 PULSE(0 1 0 1n 1n 1 2)", "X in o1 o2 TWO", "R1 o1 0 1k", "R2 o2 0 1k", ".tran 1u 5m 0 1u"]);
    let mut worst = (0.0f64, 0.0, "");
    for &t in &[20e-6, 50e-6, 100e-6, 200e-6, 500e-6, 1e-3, 2e-3, 4e-3] {
        let want1 = 1.0 - (-t / 1e-3f64).exp();
        let want2 = 3.0 * (1.0 - (-t / 0.1e-3f64).exp());
        for (v, want) in [("v(o1)", want1), ("v(o2)", want2)] {
            let e = (y_at(&p, v, t) - want).abs();
            if e > worst.0 {
                worst = (e, t, v);
            }
        }
    }
    // 1 us steps on a 100 us time constant: trapezoidal error well under 1e-3 of the 3 V step
    assert!(worst.0 < 2e-3, "worst {:.3e} at {} s on {}\n{text}", worst.0, worst.1, worst.2);
}

/// TI's S_XFER, verbatim (SNVM943 LMR14203X), with a module that sets c1_den from its VIN and VOUT as LMZ13608 does.
const XFER: &str = ".SUBCKT S_XFER 1 2 PARAMS: IN_OFFSET=0 GAIN=1 c0_num=1 c2_den=1.583143494411528E-13
+ c1_den=-2.5781249999999997E-7 c0_den=1 out_ic=0 denorm_freq=1
ES_XFER 2 0 LAPLACE {IN_OFFSET+GAIN*V(1)}={(c0_num/(c2_den*s*s+c1_den*s+c0_den))}
.ENDS
.SUBCKT MOD 1 2 PARAMS: VIN=16 VOUT=3.3
.PARAM c1_den = {-1*{VOUT}/({VIN}*350000)}
XAHS 1 2 S_XFER PARAMS: c1_den = {c1_den}
.ENDS
.SUBCKT ALL in d lmr mz damped
X1 in d S_XFER
X2 in lmr S_XFER PARAMS: IN_OFFSET=0 GAIN=1 c0_num=1
+ c2_den=6.484555753109617E-14 c1_den=0.0 c0_den=1.0 OUT_IC=0 DENORM_FREQ=1
X3 in mz MOD PARAMS: VIN=48 VOUT=5
X4 in damped S_XFER PARAMS: c2_den=1e-12 c1_den=1e-6
.ENDS
";

/// |H(j w)| of c0 / (c2 s^2 + c1 s + 1) at f (Hz).
fn mag(c2: f64, c1: f64, f: f64) -> f64 {
    let w = 2.0 * std::f64::consts::PI * f;
    1.0 / ((1.0 - c2 * w * w).powi(2) + (c1 * w).powi(2)).sqrt()
}

#[test]
fn ti_s_xfer_runs_the_coefficients_each_instance_sets() {
    bs_ngspice::require_ngspice!();
    let (p, text) = run(XFER, "ALL", &["V1 in 0 DC 0 AC 1", "X in d lmr mz damped ALL", ".ac dec 20 10k 10meg"]);
    assert!(text.contains(".param es_xfer_lxw0="), "{text}");
    let (dc2, dc1) = (1.583143494411528e-13, -2.5781249999999997e-7);
    let cases = [("v(d)", dc2, dc1), ("v(lmr)", 6.484555753109617e-14, 0.0), ("v(mz)", dc2, -5.0 / (48.0 * 350000.0)), ("v(damped)", 1e-12, 1e-6)];
    for (v, c2, c1) in cases {
        let y = p.cget(v).unwrap_or_else(|| panic!("no {v}: {:?}", p.c.keys()));
        let mut worst = (0.0f64, 0.0);
        for (k, &f) in p.x.iter().enumerate() {
            // away from the undamped resonance of the LMR14203X values (3.93 MHz / 2 pi = 625 kHz)
            if c1 == 0.0 && (f / 625e3 - 1.0).abs() < 0.2 {
                continue;
            }
            let got = (y[k].0.powi(2) + y[k].1.powi(2)).sqrt();
            let want = mag(c2, c1, f);
            let e = (got / want - 1.0).abs();
            if e > worst.0 {
                worst = (e, f);
            }
        }
        assert!(worst.0 < 1e-6, "{v}: |H| off by {:.2e} at {:.0} Hz\n{text}", worst.0, worst.1);
    }
}

#[test]
fn a_damped_s_xfer_steps_as_the_closed_form() {
    bs_ngspice::require_ngspice!();
    // c2 = 1e-12, c1 = 1e-6: w0 = 1e6 rad/s, zeta = 0.5
    let (p, text) = run(XFER, "S_XFER", &["V1 in 0 PULSE(0 1 0 1p 1p 1 2)", "X4 in damped S_XFER PARAMS: c2_den=1e-12 c1_den=1e-6", ".tran 1n 20u 0 1n"]);
    let (w0, z) = (1e6f64, 0.5f64);
    let wd = w0 * (1.0 - z * z).sqrt();
    let mut worst = (0.0f64, 0.0);
    for k in 1..200 {
        let t = k as f64 * 0.1e-6;
        let want = 1.0 - (-z * w0 * t).exp() * ((wd * t).cos() + z / (1.0 - z * z).sqrt() * (wd * t).sin());
        let e = (y_at(&p, "v(damped)", t) - want).abs();
        if e > worst.0 {
            worst = (e, t);
        }
    }
    assert!(worst.0 < 1e-3, "worst {:.3e} at {} s\n{text}", worst.0, worst.1);
}

/// HP5: a leading denominator coefficient that an instance (or the header's default) makes 0. PSpice then runs the
/// lower-order H(s): S_XFER with c2_den=0 c1_den=1e-6 is the first-order low pass 1 / (1 + 1e-6 s), and c1_den=0 too
/// leaves the constant 1. The per-instance network divided by c2_den: inf / NaN coefficients and no result.
const LP0: &str = ".SUBCKT LPX in out PARAMS: c1=1m c2=0
E1 out 0 LAPLACE {V(in)} = {1/(1+c1*s+c2*s*s)}
.ENDS
.SUBCKT ZERO in a b c d
XA in a S_XFER PARAMS: c2_den=0 c1_den=1e-6
XB in b S_XFER PARAMS: c2_den=0 c1_den=0
XC in c LPX
XD in d S_XFER PARAMS: c2_den=1e-12 c1_den=1e-6
.ENDS
";

#[test]
fn a_zero_leading_denominator_coefficient_runs_the_lower_order_h() {
    bs_ngspice::require_ngspice!();
    let lib = format!("{XFER}{LP0}");
    let (p, text) = run(&lib, "ZERO", &["V1 in 0 DC 0 AC 1", "X in a b c d ZERO", ".ac dec 20 10 10meg"]);
    let cases: [(&str, &dyn Fn(f64) -> f64); 4] = [
        ("v(a)", &|w: f64| 1.0 / (1.0 + (1e-6 * w).powi(2)).sqrt()),
        ("v(b)", &|_| 1.0),
        ("v(c)", &|w: f64| 1.0 / (1.0 + (1e-3 * w).powi(2)).sqrt()),
        // a non-zero leading coefficient keeps the second-order H
        ("v(d)", &|w: f64| mag(1e-12, 1e-6, w / (2.0 * std::f64::consts::PI))),
    ];
    for (v, want) in cases {
        let y = p.cget(v).unwrap_or_else(|| panic!("no {v}: {:?}\n{text}", p.c.keys()));
        let mut worst = (0.0f64, 0.0);
        for (k, &f) in p.x.iter().enumerate() {
            let got = (y[k].0.powi(2) + y[k].1.powi(2)).sqrt();
            let e = (got / want(2.0 * std::f64::consts::PI * f) - 1.0).abs();
            if !(e <= worst.0) {
                worst = (e, f);
            }
        }
        assert!(worst.0 < 1e-6, "{v}: |H| off by {:.2e} at {:.0} Hz\n{text}", worst.0, worst.1);
    }
    // and the step response of the first-order one: 1 - exp(-t / 1 us)
    let (p, text) = run(&lib, "ZERO", &["V1 in 0 PULSE(0 1 0 1p 1p 1 2)", "X in a b c d ZERO", ".tran 1n 10u 0 1n"]);
    let mut worst = (0.0f64, 0.0);
    for k in 1..100 {
        let t = k as f64 * 0.1e-6;
        let e = (y_at(&p, "v(a)", t) - (1.0 - (-t / 1e-6f64).exp())).abs();
        if !(e <= worst.0) {
            worst = (e, t);
        }
    }
    assert!(worst.0 < 1e-3, "worst {:.3e} at {} s\n{text}", worst.0, worst.1);
}
