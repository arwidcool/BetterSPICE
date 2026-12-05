//! The models-a types (darr, timer556, digipot, inamp, mult, ota, audioamp, pot_dual, xfmr_multi,
//! attenuator, boostic, charger, batprot, psu_module, offline, hbridge2, stepdrv, isense_hall,
//! peltier): none is a placeholder, every variant loads and solves without W_NO_MODEL, and the
//! behaviour the earlier ext tests do not cover meets its datasheet numbers.
mod common;
use bs_engine::analysis;
use bs_engine::devices::ext::{models_a, placeholder, tables};
use bs_engine::Waves;
use common::*;

type P<'a> = (&'a str, &'a str, &'a [&'a str], &'a str);

/// Each pin on its own net: ground pins grounded, supply pins at 5 V, every other pin 1 M to ground.
fn bench(kind: &str, variant: Option<&str>) -> String {
    let nm = tables::names(kind, variant).unwrap();
    let gnd = |s: &str| {
        let u = s.to_ascii_uppercase();
        u.starts_with("GND") || u.starts_with("VSS") || u == "V-" || u == "V−" || u == "S" && kind == "offline"
    };
    let sup = |s: &str| {
        let u = s.to_ascii_uppercase();
        u.starts_with("VCC") || u.starts_with("VDD") || matches!(u.as_str(), "VS" | "VM" | "VMOT" | "V+" | "VIN" | "VIN+")
    };
    let mut parts = vec![r#"{"id":"G","type":"gnd","pins":[[0,0]]}"#.to_string(), r#"{"id":"VS","type":"vdc","pins":[[0,-10],[0,0]],"p":{"v":5}}"#.to_string()];
    let (mut pins, mut wires) = (Vec::new(), Vec::new());
    for (k, name) in nm.iter().enumerate() {
        let x = 10 + 4 * k as i32;
        pins.push(format!("[{x},10]"));
        if gnd(name) {
            wires.push(format!("[{x},10,{x},0]"));
        } else if sup(name) {
            wires.push(format!("[{x},10,{x},-10]"));
        } else {
            parts.push(format!(r#"{{"id":"R{k}","type":"res","pins":[[{x},10],[{x},0]],"p":{{"r":1e6}}}}"#));
        }
        wires.push(format!("[{x},0,0,0]"));
        wires.push(format!("[{x},-10,0,-10]"));
    }
    let var = variant.map_or(String::new(), |v| format!(r#","variant":"{v}""#));
    parts.push(format!(r#"{{"id":"U1","type":"{kind}"{var},"pins":[{}],"p":{{}}}}"#, pins.join(",")));
    format!(r#"{{"bsc":1,"name":"t","parts":[{}],"wires":[{}],"labels":[]}}"#, parts.join(","), wires.join(","))
}

#[test]
fn no_models_a_type_is_a_placeholder() {
    assert_eq!(models_a::TYPES.len(), 19);
    let caps = bs_engine::devices::ext::capabilities();
    let mut bad = Vec::new();
    for &t in models_a::TYPES {
        assert!(!placeholder::owns(t), "{t} is still in PLACEHOLDER_TYPES");
        assert!(caps.iter().any(|(k, _)| *k == t), "{t} missing from capabilities()");
        let vs: Vec<Option<&str>> = std::iter::once(None).chain(tables::variants(t).map(Some)).collect();
        for v in vs {
            let json = bench(t, v);
            let c = match bs_engine::load(&json) {
                Ok(c) => c,
                Err(d) => {
                    bad.push(format!("{t} {v:?}: load {d:?}"));
                    continue;
                }
            };
            if c.diags.iter().any(|d| d.code == "W_NO_MODEL") {
                bad.push(format!("{t} {v:?}: W_NO_MODEL at load"));
            }
            match analysis::op(&c) {
                Ok(op) if op.diags.iter().any(|d| d.code == "W_NO_MODEL") => bad.push(format!("{t} {v:?}: W_NO_MODEL")),
                Ok(_) => {}
                Err(d) => bad.push(format!("{t} {v:?}: op {d:?}")),
            }
        }
    }
    assert!(bad.is_empty(), "{}", bad.join("\n"));
}

/// Variants the editor offers are accepted, unknown ones are rejected.
#[test]
fn models_a_variant_checks() {
    let parts: Vec<P> = vec![("V1", "vdc", &["a", "0"], r#"{"v":10}"#), ("P1", "pot_dual", &["a", "0", "w1", "a", "0", "w2"], "{}")];
    let lin = net_var(&parts, &[("P1", "lin")]);
    let _ = net_var(&parts, &[("P1", "log")]);
    let mut f = lin.file.clone();
    for p in f.parts.iter_mut().filter(|p| p.id == "P1") {
        p.variant = Some("cubic".into());
    }
    assert!(bs_engine::from_file(f).is_err());
    let parts: Vec<P> = vec![("V1", "vdc", &["vcc", "0"], r#"{"v":5}"#), ("U1", "darr", &["vcc", "0", "0", "0", "0", "0", "0", "0", "vcc", "", "", "", "", "", "", "o"], "{}")];
    let c = net_var(&parts, &[("U1", "uln2003")]);
    let mut f = c.file.clone();
    for p in f.parts.iter_mut().filter(|p| p.id == "U1") {
        p.variant = Some("uln9999".into());
    }
    assert!(bs_engine::from_file(f).is_err());
}

/// PWL points for a list of (time, level) steps with 50 ns edges, starting at `v0`.
fn pwl(steps: &[(f64, f64)], v0: f64) -> String {
    let mut pts = vec![format!("[0,{v0}]")];
    let mut last = v0;
    for &(t, v) in steps {
        if v != last {
            pts.push(format!("[{t},{last}]"));
            pts.push(format!("[{},{v}]", t + 50e-9));
            last = v;
        }
    }
    format!(r#"{{"points":[{}]}}"#, pts.join(","))
}

/// I2C master waveforms (5 V, 100 kHz): START, the bytes (each followed by a released ACK
/// clock), STOP. Returns (SCL steps, SDA steps, mid-ACK-clock times).
fn i2c_wave(bytes: &[u8]) -> (Vec<(f64, f64)>, Vec<(f64, f64)>, Vec<f64>) {
    let (mut scl, mut sda, mut acks) = (Vec::new(), Vec::new(), Vec::new());
    let mut t = 5e-6;
    sda.push((t, 0.0));
    t += 2.5e-6;
    scl.push((t, 0.0));
    t += 1e-6;
    for &b in bytes {
        for k in 0..9 {
            let bit = if k < 8 { b >> (7 - k) & 1 } else { 1 };
            sda.push((t, 5.0 * bit as f64));
            t += 2e-6;
            scl.push((t, 5.0));
            if k == 8 {
                acks.push(t + 2.5e-6);
            }
            t += 5e-6;
            scl.push((t, 0.0));
            t += 3e-6;
        }
    }
    sda.push((t, 0.0));
    t += 2e-6;
    scl.push((t, 5.0));
    t += 3e-6;
    sda.push((t, 5.0));
    (scl, sda, acks)
}

fn i2c_bench(bytes: &[u8]) -> (Waves, Vec<f64>) {
    let (scl, sda, acks) = i2c_wave(bytes);
    let (ps, pd) = (pwl(&scl, 5.0), pwl(&sda, 5.0));
    let c = net_var(
        &[
            ("V1", "vdc", &["vdd", "0"], r#"{"v":5}"#),
            ("VC", "vpwl", &["scl", "0"], &ps),
            ("VD", "vpwl", &["sdam", "0"], &pd),
            ("RD", "res", &["sdam", "sda"], r#"{"r":2200}"#),
            ("I1", "idc", &["w", "0"], r#"{"i":1e-4}"#),
            ("U1", "digipot", &["vdd", "0", "scl", "sda", "w", "0"], "{}"),
        ],
        &[("U1", "i2c")],
    );
    (analysis::tran(&c, 2.5e-4, 1e-7).unwrap(), acks)
}

/// MCP4017 (digipot i2c): address 0101111 + W, data 0x20 sets the rheostat to 32/127 of r
/// (plus r_w); the target ACKs both bytes by pulling SDA low. Another address: no ACK.
#[test]
fn digipot_i2c_write_sets_the_wiper() {
    let (w, acks) = i2c_bench(&[0x2f << 1, 0x20]);
    // before the write: power-on code 50
    let r0 = wave_at(&w, "V(w)", 2e-6) / 1e-4;
    assert!(close(r0, 50.0 / 127.0 * 1e4 + 75.0, 1e-3), "{r0}");
    for &t in &acks {
        assert!(wave_at(&w, "V(sda)", t) < 0.4, "no ACK at {t}: {}", wave_at(&w, "V(sda)", t));
    }
    let r1 = wave_at(&w, "V(w)", 2.4e-4) / 1e-4;
    assert!(close(r1, 32.0 / 127.0 * 1e4 + 75.0, 1e-3), "{r1}");
    let (w, acks) = i2c_bench(&[0x2c << 1, 0x10]);
    assert!(wave_at(&w, "V(sda)", acks[0]) > 4.5);
    assert!(close(wave_at(&w, "V(w)", 2.4e-4) / 1e-4, 50.0 / 127.0 * 1e4 + 75.0, 1e-3));
}

/// MCP4131 (digipot spi): the 16-bit "write wiper 0" command 0000 00 0001100100 sets code 100
/// of 129 steps (wiper at 100/128 of r from P0B).
#[test]
fn digipot_spi_write_sets_the_wiper() {
    let word: u16 = 100;
    let (mut cs, mut sck, mut sdi) = (vec![(2e-6, 0.0)], Vec::new(), Vec::new());
    let mut t = 4e-6;
    for k in 0..16 {
        sdi.push((t, 5.0 * (word >> (15 - k) & 1) as f64));
        t += 2e-6;
        sck.push((t, 5.0));
        t += 3e-6;
        sck.push((t, 0.0));
        t += 2e-6;
    }
    cs.push((t + 2e-6, 5.0));
    let (pc, pk, pd) = (pwl(&cs, 5.0), pwl(&sck, 0.0), pwl(&sdi, 0.0));
    let c = net_var(
        &[
            ("V1", "vdc", &["vdd", "0"], r#"{"v":5}"#),
            ("VC", "vpwl", &["cs", "0"], &pc),
            ("VK", "vpwl", &["sck", "0"], &pk),
            ("VI", "vpwl", &["sdi", "0"], &pd),
            ("U1", "digipot", &["cs", "sck", "sdi", "0", "vdd", "w", "0", "vdd"], "{}"),
            ("RW", "res", &["w", "0"], r#"{"r":1e9}"#),
        ],
        &[("U1", "spi")],
    );
    let w = analysis::tran(&c, 1.4e-4, 1e-7).unwrap();
    let vw = wave_at(&w, "V(w)", 1.35e-4);
    let want = 5.0 * (100.0 / 128.0 * 1e4 + 75.0) / (1e4 + 150.0);
    assert!(close(vw, want, 1e-3), "{vw} {want}");
}

/// INA105-style difference amp (diff variant, gain 1): the common-mode error is vcm / CMRR
/// (60 dB, 10 V common mode -> 10 mV); a 1 V step on the fixed gain 10 variant slews at
/// `slew` (1.2 V/us).
#[test]
fn inamp_cmrr_and_slew() {
    let out = |cmrr: f64| {
        let pp = format!(r#"{{"vos":0,"cmrr_db":{cmrr}}}"#);
        let op = analysis::op(&net_var(
            &[
                ("V1", "vdc", &["vp", "0"], r#"{"v":15}"#),
                ("V2", "vdc", &["vn", "0"], r#"{"v":-15}"#),
                ("VC", "vdc", &["im", "0"], r#"{"v":10}"#),
                ("VD", "vdc", &["ip", "im"], r#"{"v":0.1}"#),
                ("U1", "inamp", &["ip", "im", "0", "o", "vp", "vn"], &pp),
                ("RL", "res", &["o", "0"], r#"{"r":1e4}"#),
            ],
            &[("U1", "diff")],
        ))
        .unwrap();
        v(&op, "o")
    };
    let e = out(60.0) - out(200.0);
    assert!(close(e, 10.05e-3, 2e-3), "{e}");
    assert!(close(out(200.0), 0.1, 1e-4), "{}", out(200.0));
    // rg variant (INA128, Rg 1 k: G = 50.4): vos and vcm / CMRR are input referred, so both
    // reach the output times G
    let rg = |pp: &str| {
        let op = analysis::op(&net_var(
            &[
                ("V1", "vdc", &["vp", "0"], r#"{"v":15}"#),
                ("V2", "vdc", &["vn", "0"], r#"{"v":-15}"#),
                ("VC", "vdc", &["im", "0"], r#"{"v":10}"#),
                ("VD", "vdc", &["ip", "im"], r#"{"v":0.01}"#),
                ("U1", "inamp", &["ip", "im", "rg1", "rg2", "0", "o", "vp", "vn"], pp),
                ("RG", "res", &["rg1", "rg2"], r#"{"r":1000}"#),
                ("RL", "res", &["o", "0"], r#"{"r":1e4}"#),
            ],
            &[("U1", "rg")],
        ))
        .unwrap();
        v(&op, "o")
    };
    let g = 1.0 + 2.0 * 24.7e3 / 1e3;
    let base = rg(r#"{"vos":0,"cmrr_db":300}"#);
    assert!(close(base, 0.01 * g, 1e-4), "{base}");
    assert!(close(rg(r#"{"vos":1e-3,"cmrr_db":300}"#) - base, 1e-3 * g, 1e-4));
    assert!(close(rg(r#"{"vos":0,"cmrr_db":80}"#) - base, 10.005 * 1e-4 * g, 1e-3), "{}", rg(r#"{"vos":0,"cmrr_db":80}"#) - base);
    let c = net_var(
        &[
            ("V1", "vdc", &["vp", "0"], r#"{"v":15}"#),
            ("V2", "vdc", &["vn", "0"], r#"{"v":-15}"#),
            ("VI", "vpulse", &["ip", "0"], r#"{"v1":0,"v2":1,"delay":1e-6,"rise":1e-9,"fall":1e-9,"width":5e-5,"period":1e-4}"#),
            ("U1", "inamp", &["ip", "0", "0", "o", "vp", "vn"], r#"{"gain":10,"vos":0}"#),
            ("RL", "res", &["o", "0"], r#"{"r":1e4}"#),
        ],
        &[("U1", "fixed")],
    );
    let w = analysis::tran(&c, 2.5e-5, 2e-8).unwrap();
    let t = |lvl: f64| rising_crossings(&w, "V(o)", lvl)[0];
    let rate = 6.0 / (t(8.0) - t(2.0));
    assert!(rate > 0.85 * 1.2e6 && rate < 1.15 * 1.2e6, "{rate}");
    assert!(close(wave_at(&w, "V(o)", 2.4e-5), 10.0, 2e-3));
}

/// PAM8302-style BTL class D amp: supply current = iq + Pout / (eff VDD); SD low shuts it down (outputs high impedance; supply current = the
/// 300 k SD pull-up, 16.7 uA, plus 4 uA); SD open (internal pull-up) or high: gain 20 across 8 ohm.
#[test]
fn audioamp_shutdown_pin() {
    let run = |sd: Option<f64>| {
        let s = sd.map(|v| format!(r#"{{"v":{v}}}"#)).unwrap_or_default();
        let mut parts: Vec<P> = vec![
            ("V1", "vdc", &["vdd", "0"], r#"{"v":5}"#),
            ("VI", "vdc", &["inp", "0"], r#"{"v":0.05}"#),
            ("U1", "audioamp", &["inp", "0", "op", "om", "vdd", "0", "sd"], "{}"),
            ("RL", "res", &["op", "om"], r#"{"r":8}"#),
            ("RB", "res", &["om", "0"], r#"{"r":1e5}"#),
        ];
        if sd.is_some() {
            parts.push(("VS", "vdc", &["sd", "0"], &s));
        }
        let op = analysis::op(&net_var(&parts, &[("U1", "btl")])).unwrap();
        let k = op.part_ids.iter().position(|p| p == "U1").unwrap();
        (v(&op, "op") - v(&op, "om"), op.pin_i[k][4])
    };
    let (vd, idd) = run(None);
    assert!(close(vd, 8.0 / 8.4, 2e-2), "{vd}");
    // class D: VDD supplies iq + the load power / eff (0.85), not the load current
    let want = 4e-3 + vd * vd / 8.0 / (0.85 * 5.0);
    assert!(close_rel(idd, want, 2e-2), "{idd} {want}");
    let (vd, _) = run(Some(3.3));
    assert!(close(vd, 8.0 / 8.4, 2e-2), "{vd}");
    let (vd, idd) = run(Some(0.0));
    assert!(vd.abs() < 1e-3, "{vd}");
    assert!(idd > 15e-6 && idd < 25e-6, "{idd}");
}

/// LM13700 OTA: with 1 mA Iabc and a 1 M load the output current would ask for 1 kV; the
/// output stays inside the rails (VOM +-14.2 V on +-15 V).
#[test]
fn ota_output_stays_inside_the_rails() {
    for (vin, sgn) in [(0.2, 1.0), (-0.2, -1.0)] {
        let s = format!(r#"{{"v":{vin}}}"#);
        let op = analysis::op(&net(&[
            ("VP", "vdc", &["vp", "0"], r#"{"v":15}"#),
            ("VN", "vdc", &["vn", "0"], r#"{"v":-15}"#),
            ("VI", "vdc", &["ip", "0"], &s),
            ("RB", "res", &["vp", "iabc"], r#"{"r":28800}"#),
            ("U1", "ota", &["ip", "0", "iabc", "o", "vp", "vn"], "{}"),
            ("RL", "res", &["o", "0"], r#"{"r":1e6}"#),
        ]))
        .unwrap();
        let vo = v(&op, "o") * sgn;
        assert!(vo > 13.5 && vo < 14.5, "{vin}: {}", v(&op, "o"));
    }
}

/// DRV8833 (hbridge2 in_in): a 1 ohm short across bridge A (7 A) trips the 2 A overcurrent
/// protection: the bridge turns off with W_RATING and retries after 1.6 ms.
#[test]
fn hbridge2_overcurrent_shutdown_and_retry() {
    let c = net_var(
        &[
            ("VM", "vdc", &["vm", "0"], r#"{"v":10}"#),
            ("V1", "vdc", &["ain1", "0"], r#"{"v":3.3}"#),
            ("U1", "hbridge2", &["ain1", "0", "0", "0", "o1", "o2", "", "", "vm", "0", "vm"], "{}"),
            ("RL", "res", &["o1", "o2"], r#"{"r":1}"#),
        ],
        &[("U1", "in_in")],
    );
    let w = analysis::tran(&c, 2.5e-3, 1e-6).unwrap();
    assert!(w.diags.iter().any(|d| d.code == "W_RATING" && d.message.contains("U1")), "{:?}", w.diags);
    let i = |t: f64| wave_at(&w, "V(o1)", t) - wave_at(&w, "V(o2)", t);
    assert!(i(0.5e-3).abs() < 0.05, "off after the trip: {}", i(0.5e-3));
    // the retry at 1.6 ms trips again: the bridge conducts only for a moment per retry
    let on: Vec<f64> = w.t.iter().copied().filter(|&t| t > 1e-4 && i(t).abs() > 1.0).collect();
    assert!(!on.is_empty() && on.iter().all(|&t| (t - 1.6e-3).abs() < 2e-5), "{on:?}");
}

/// TP4056 thermal regulation: 1.2 k on PROG asks for 1 A; from 5 V into a 3.0 V cell the pass
/// element would dissipate 2 W, so the current folds back to (t_reg - t_amb) / (rth (VCC - BAT))
/// = 95 / (60 * 2) = 0.79 A. At 3.7 V (1.3 W, 103 degC) the full 1 A flows.
#[test]
fn charger_thermal_regulation() {
    let ib = |vbat: f64| {
        let sb = format!(r#"{{"v":{vbat}}}"#);
        let op = analysis::op(&net_var(
            &[
                ("V1", "vdc", &["vcc", "0"], r#"{"v":5}"#),
                ("VB", "vdc", &["bat", "0"], &sb),
                ("RP", "res", &["prog", "0"], r#"{"r":1200}"#),
                ("U1", "charger", &["0", "prog", "0", "vcc", "bat", "", "", "vcc"], "{}"),
            ],
            &[("U1", "tp4056")],
        ))
        .unwrap();
        let k = op.part_ids.iter().position(|p| p == "U1").unwrap();
        -op.pin_i[k][4]
    };
    assert!(close(ib(3.0), 95.0 / 120.0, 2e-2), "{}", ib(3.0));
    assert!(close(ib(3.7), 1.0, 2e-2), "{}", ib(3.7));
}

/// ULN2003A VCE(sat): 0.9 V at 200 mA by default (datasheet typ 0.9 / 1.0 / 1.2 V at 100 / 200 /
/// 350 mA, max 1.1 / 1.3 / 1.6 V); `vce_sat` moves the 200 mA point.
#[test]
fn darr_vce_sat_follows_the_param() {
    let vce = |i: f64, extra: &str| {
        let (s, pp) = (format!(r#"{{"i":{i}}}"#), format!("{{{extra}}}"));
        let op = analysis::op(&net_var(
            &[
                ("V1", "vdc", &["v12", "0"], r#"{"v":12}"#),
                ("VI", "vdc", &["in1", "0"], r#"{"v":5}"#),
                ("U1", "darr", &["in1", "0", "0", "0", "0", "0", "0", "0", "v12", "", "", "", "", "", "", "out1"], &pp),
                ("I1", "idc", &["out1", "0"], &s),
            ],
            &[("U1", "uln2003")],
        ))
        .unwrap();
        v(&op, "out1")
    };
    assert!(close(vce(0.2, ""), 0.9, 5e-3), "{}", vce(0.2, ""));
    let (a, b) = (vce(0.1, ""), vce(0.35, ""));
    assert!(a > 0.75 && a < 0.9 && b > 0.95 && b < 1.3, "{a} {b}");
    assert!(close(vce(0.2, r#""vce_sat":1.1"#), 1.1, 5e-3), "{}", vce(0.2, r#""vce_sat":1.1"#));
}
