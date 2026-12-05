//! LTspice OTA and SRFLOP A-devices as the converter writes them for ngspice, checked against the closed forms of the
//! documented device equations (LTwiki "Undocumented LTspice", OTA and SRflop; the LTspice help, A. Special Functions):
//! - OTA: Vdiff = (Ref - V(1,2)) * V(3,4), Iraw = G * Vdiff; no flag: Io = Isat * tanh(Iraw / Isat) + Idc with
//!   Isat = (Isink - Isrc) / 2, Idc = (Isink + Isrc) / 2; output held to Vlow..Vhigh through Rclamp; Io times buf(PowerUp);
//!   Iout defaults to 10 uA.
//! - SRFLOP: the R input takes precedence over S, Q-bar is the inverse of Q.

use bs_models::convert::convert;
use bs_models::ng::{self, Mode, Plot};
use bs_models::parse::{DefRef, Library};
use std::path::Path;
use std::time::Duration;

/// Convert subcircuit `name` of `lib_text` (LTspice dialect) and run it with `bench` in ngspice's native mode.
fn run(lib_text: &str, name: &str, bench: &[&str]) -> (Plot, String) {
    let mut lib = Library::new();
    lib.load_text(Path::new("mem/f12.lib"), lib_text);
    let i = lib.find_subckt(name, None).unwrap_or_else(|| panic!("no {name}"));
    let deck = bs_models::deck::closure(&lib, DefRef::Subckt(i));
    let conv = convert(&lib, &deck, "ltspice");
    assert!(conv.unsupported().is_none(), "{:?}\n{}", conv.unsupported(), conv.deck.text());
    let mut lines = vec!["* f12 test".to_string()];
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

/// The error amplifier of the UC3843 model (bordodynov lib/sub/UC3843.sub, A4) with its output held at 3 V by a source (so
/// the clamps carry nothing) and, in a second copy, loaded by its own Rout = 25k only.
const UC_EA: &str = ".subckt EA in o oc
A1 in 0 0 0 0 0 o 0 OTA Vhigh=6 Vlow=0.7 Isrc=1m Isink=-6m Rclamp=1 g=5
A2 in 0 0 0 0 0 oc 0 OTA Vhigh=6 Vlow=0.7 Isrc=1m Isink=-6m Rclamp=1 g=5 Rout=25k Cout=5p
.ends
";

/// Io of the documented no-flag transfer for G = 5, Isrc = 1 mA, Isink = -6 mA at input V(1,2) = v.
fn uc_io(v: f64) -> f64 {
    let (isrc, isink, g) = (1e-3, -6e-3, 5.0);
    let (isat, idc) = ((isink - isrc) / 2.0, (isink + isrc) / 2.0);
    isat * (g * (0.0 - v) / isat).tanh() + idc
}

#[test]
fn ota_isrc_isink_are_hard_current_limits() {
    bs_ngspice::require_ngspice!();
    let (p, text) = run(UC_EA, "EA", &["VIN in 0 DC 0", "VO o 0 DC 3", "XU in o oc EA", ".dc VIN -2 2 0.005"]);
    assert!(text.contains("tanh"), "{text}");
    let i = p.get("i(vo)").unwrap_or_else(|| panic!("{:?}", p.v.keys()));
    // ngspice's i(vo) is the current from the node into the source: the OTA's Io
    let mut worst = 0.0f64;
    for (k, &v) in p.x.iter().enumerate() {
        worst = worst.max((i[k] - uc_io(v)).abs());
    }
    let wk = p.x.iter().enumerate().map(|(k, &v)| ((i[k] - uc_io(v)).abs(), v)).fold((0.0, 0.0), |a, b| if b.0 > a.0 { b } else { a });
    // ngspice reports a branch current from the last Newton linearisation, good to its reltol (1e-3); the worst point of the
    // sweep (4.4 nA at -5 mV, where tanh bends) is 1e-6 of the 3.5 mA swing
    assert!(worst < 2e-8, "worst |Io - closed form| {worst:e} A at {:?} V", wk.1);
    let at = |v: f64| i[p.x.iter().position(|&x| (x - v).abs() < 1e-9).unwrap()];
    // driven far past both limits the current is Isrc and Isink exactly
    assert!((at(-2.0) - 1e-3).abs() < 1e-12, "source limit {:e}", at(-2.0));
    assert!((at(2.0) + 6e-3).abs() < 1e-12, "sink limit {:e}", at(2.0));
    // at zero input the current is Idc = (Isink + Isrc) / 2 = -2.5 mA (the limits differ, there is no asym flag)
    assert!((at(0.0) + 2.5e-3).abs() < 1e-12, "Idc {:e}", at(0.0));
}

#[test]
fn ota_output_clamps_at_vhigh_and_vlow_through_rclamp() {
    bs_ngspice::require_ngspice!();
    // input -2 V: the OTA sources Isrc = 1 mA, which would be 25 V on 25k; the clamp holds it at Vhigh through 1 ohm
    let (p, _) = run(UC_EA, "EA", &["VIN in 0 DC -2", "VO o 0 DC 3", "XU in o oc EA", ".op"]);
    let v = p.get("v(oc)").unwrap()[0];
    let want = (1e-3 + 6.0 / 1.0) / (1.0 + 1.0 / 25e3);
    assert!((v - want).abs() < 1e-9, "high clamp {v} vs {want}");
    assert!((v - 6.0).abs() < 1.1e-3, "{v}");
    // input +2 V: it sinks Isink = 6 mA, the clamp holds the output at Vlow less 6 mA x 1 ohm
    let (p, _) = run(UC_EA, "EA", &["VIN in 0 DC 2", "VO o 0 DC 3", "XU in o oc EA", ".op"]);
    let v = p.get("v(oc)").unwrap()[0];
    let want = (0.7 - 6e-3) / (1.0 + 1.0 / 25e3);
    assert!((v - want).abs() < 1e-9, "low clamp {v} vs {want}");
}

#[test]
fn ota_powerup_default_iout_and_ioffset() {
    bs_ngspice::require_ngspice!();
    let lib = ".subckt P in en o1 o2 o3 o4
A1 in 0 0 0 0 0 o1 0 OTA Vhigh=6 Vlow=-6 Isrc=1m Isink=-6m g=5 Rout=1k powerup=!V(en,0)
A2 in 0 0 0 0 0 o2 0 OTA G=1m Vhigh=10 Vlow=-10 Rout=1k
A3 in 0 0 0 0 0 o3 0 OTA G=1m Iout=1m linear Ioffset=0.5m Vhigh=10 Vlow=-10 Rout=1k
A4 in 0 0 0 0 0 o4 0 OTA G=1m Iout=1m Vhigh=10 Vlow=-10 Rout=1k
.ends
";
    for (en, want1) in [(0.0, -6.0), (1.0, 0.0)] {
        let (p, _) = run(lib, "P", &["VIN in 0 DC 2", &format!("VEN en 0 DC {en}"), "XP in en o1 o2 o3 o4 P", ".op"]);
        let v = |n: &str| p.get(n).unwrap_or_else(|| panic!("{n}: {:?}", p.v.keys()))[0];
        // PowerUp = !V(en): at en = 0 the output sinks Isink (6 mA into 1k, -6 V); at en = 1 (> 0.5) there is no output current
        assert!((v("v(o1)") - want1).abs() < 2e-3, "powerup at en={en}: {}", v("v(o1)"));
        // no Iout: LTspice's default 10 uA limit, so -10 uA into 1k (the converter had no limit: -2 V)
        assert!((v("v(o2)") + 10e-3).abs() < 1e-6, "default Iout {}", v("v(o2)"));
        // linear plus Ioffset: -1m * 2 + 0.5m into 1k
        assert!((v("v(o3)") + 1.5).abs() < 1e-6, "Ioffset {}", v("v(o3)"));
        // symmetric Iout: unchanged from the earlier measured form, -Iout * tanh(G * 2 / Iout)
        assert!((v("v(o4)") + (2.0f64).tanh()).abs() < 1e-6, "Iout {}", v("v(o4)"));
    }
}

/// The UC3843 output latch (bordodynov lib/sub/UC3843.sub, A3) with both outputs brought out.
const SR: &str = ".subckt SR s r q qb
A1 s r 0 0 0 qb q 0 SRFLOP Vhigh=5 Ref=2.5
.ends
";

#[test]
fn srflop_reset_takes_precedence_and_outputs_stay_defined() {
    bs_ngspice::require_ngspice!();
    // S high 1..3 us and 4..6 us; R high 2..2.5 us (inside the first S pulse) and 3.5..5 us (S rises while R is high)
    let (p, text) = run(
        SR,
        "SR",
        &[
            "VS s 0 PWL(0 0 1u 0 1.001u 5 3u 5 3.001u 0 4u 0 4.001u 5 6u 5 6.001u 0)",
            "VR r 0 PWL(0 0 2u 0 2.001u 5 2.5u 5 2.501u 0 3.5u 0 3.501u 5 5u 5 5.001u 0)",
            "XS s r q qb SR",
            ".tran 2n 7u",
        ],
    );
    assert!(text.to_ascii_lowercase().contains("d_srlatch"), "{text}");
    // expected Q per interval: set, reset wins over a held set, set again when R is released, held, reset, S rising under R
    // is ignored, set when R is released, held after S falls
    let want = [(0.9, false), (1.5, true), (2.25, false), (2.4, false), (3.0, true), (3.3, true), (3.8, false), (4.5, false), (4.9, false), (5.5, true), (6.5, true)];
    for (t, hi) in want {
        let q = y_at(&p, "v(q)", t * 1e-6);
        let qb = y_at(&p, "v(qb)", t * 1e-6);
        if hi {
            assert!(q > 4.9 && qb < 0.1, "t = {t} us: Q {q}, Qb {qb} (want Q high)");
        } else {
            assert!(q < 0.1 && qb > 4.9, "t = {t} us: Q {q}, Qb {qb} (want Q low)");
        }
    }
    // never the undefined half level while S and R are both high
    let (q, qb) = (p.get("v(q)").unwrap(), p.get("v(qb)").unwrap());
    for (k, &t) in p.x.iter().enumerate() {
        let mid = |x: f64| x > 0.5 && x < 4.5;
        // edges (Td 0, 1 ps output transitions) are a few steps at most; a level held over 20 ns would be a state
        if mid(q[k]) || mid(qb[k]) {
            let later = y_at(&p, "v(q)", t + 20e-9);
            assert!(!mid(later), "Q stays at {later} V at t = {t:e}");
        }
    }
}
