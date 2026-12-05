//! models-b types at datasheet level: mcu (GPIO), display (HD44780, SSD1306, ILI9341, e-paper),
//! asensor, bridge_sensor, mic, touch, pir, ultrasonic, irrx, gas, antenna, saw, balun, rfamp.
//! Every one loads without W_NO_MODEL.
mod common;
use bs_engine::analysis;
use bs_engine::*;
use common::*;

type P<'a> = (&'a str, &'a str, &'a [&'a str], &'a str);

fn op_of(parts: &[P], var: &[(&str, &str)]) -> OpResult {
    let op = analysis::op(&net_var(parts, var)).unwrap_or_else(|d| panic!("{d:#?}"));
    assert!(!op.diags.iter().any(|d| d.code == "W_NO_MODEL"), "{:?}", op.diags);
    op
}

fn node(l: &Live, n: &str) -> f64 {
    let f = l.frame();
    f.node_v[f.net_names.iter().position(|x| x == n).unwrap_or_else(|| panic!("no net {n}"))]
}

fn ro(l: &Live, part: &str, name: &str) -> f64 {
    let k = l.circuit().part_index(part).unwrap();
    let f = l.frame();
    let j = f.extra_names[k].iter().position(|x| x == name).unwrap_or_else(|| panic!("{part} has no readout {name}: {:?}", f.extra_names[k]));
    f.extra[k][j]
}

fn pin_i(op: &OpResult, part: &str, pin: usize) -> f64 {
    let k = op.part_ids.iter().position(|p| p == part).unwrap();
    op.pin_i[k][pin]
}

/// PWL "points" JSON for a logic line from (time, level) changes (10 ns edges), starting at `init`.
fn pwl(init: bool, changes: &[(f64, bool)], v: f64) -> String {
    let lv = |b: bool| b as u8 as f64 * v;
    let mut pts = vec![(0.0, lv(init))];
    let mut cur = init;
    for &(t, l) in changes {
        if l == cur {
            continue;
        }
        pts.push((t, lv(cur)));
        pts.push((t + 10e-9, lv(l)));
        cur = l;
    }
    let s: Vec<String> = pts.iter().map(|(t, v)| format!("[{t:e},{v}]")).collect();
    format!(r#"{{"points":[{}]}}"#, s.join(","))
}

fn leak(s: String) -> &'static str {
    Box::leak(s.into_boxed_str())
}

fn leak_pins(p: &[&str]) -> &'static [&'static str] {
    let v: Vec<&'static str> = p.iter().map(|s| leak(s.to_string())).collect();
    Box::leak(v.into_boxed_slice())
}

/// SPI mode 0 frames (dc, byte), CS low around all of them: change lists (sck, mosi, dc, cs); 1 us clock.
fn spi(frames: &[(bool, u8)], t0: f64) -> [Vec<(f64, bool)>; 4] {
    let (mut sck, mut mosi, mut dc, mut cs) = (vec![], vec![], vec![], vec![(t0, false)]);
    let mut t = t0 + 1e-6;
    for &(d, b) in frames {
        dc.push((t, d));
        for k in (0..8).rev() {
            mosi.push((t, b >> k & 1 == 1));
            sck.push((t + 0.5e-6, true));
            sck.push((t + 1e-6, false));
            t += 1e-6;
        }
        t += 1e-6;
    }
    cs.push((t, true));
    [sck, mosi, dc, cs]
}

/// I2C write transaction (address byte included), 10 us bit time: (scl, sda) change lists and the
/// times in the middle of each ACK clock.
fn i2c(bytes: &[u8], t0: f64) -> (Vec<(f64, bool)>, Vec<(f64, bool)>, Vec<f64>) {
    let (mut scl, mut sda, mut acks) = (vec![], vec![(t0, false)], vec![]);
    let mut t = t0 + 5e-6;
    scl.push((t, false));
    for &b in bytes {
        for k in (0..9).rev() {
            // bits 7..0, then released for the ACK
            let bit = if k == 0 { true } else { b >> (k - 1) & 1 == 1 };
            sda.push((t + 1e-6, bit));
            scl.push((t + 3e-6, true));
            if k == 0 {
                acks.push(t + 5e-6);
            }
            scl.push((t + 8e-6, false));
            t += 10e-6;
        }
    }
    // STOP: SDA low while SCL low, SCL high, SDA high
    sda.push((t + 1e-6, false));
    scl.push((t + 3e-6, true));
    sda.push((t + 6e-6, true));
    (scl, sda, acks)
}

// ------------------------------------------------------------------ sensors

#[test]
fn asensor_and_bridge() {
    // LM35 (temp default): 10 mV / degC, 25 degC -> 250 mV; TMP36: 0.5 V offset -> 750 mV
    let op = op_of(&[("V1", "vdc", &["vcc", "0"], r#"{"v":5}"#), ("U1", "asensor", &["vcc", "0", "o"], "{}"), ("R1", "res", &["o", "0"], r#"{"r":1e6}"#)], &[("U1", "temp")]);
    assert!(close(v(&op, "o"), 0.25, 1e-3), "{}", v(&op, "o"));
    let op = op_of(&[("V1", "vdc", &["vcc", "0"], r#"{"v":3.3}"#), ("U1", "asensor", &["vcc", "0", "o"], r#"{"offset":0.5}"#), ("R1", "res", &["o", "0"], r#"{"r":1e6}"#)], &[("U1", "temp")]);
    assert!(close(v(&op, "o"), 0.75, 1e-3), "{}", v(&op, "o"));
    // load cell 2 mV/V full scale at 5 V excitation, x = 1: 10 mV differential, 350 ohm input resistance
    let op = op_of(&[("V1", "vdc", &["e", "0"], r#"{"v":5}"#), ("U1", "bridge_sensor", &["e", "0", "p", "m"], r#"{"x":1}"#)], &[("U1", "loadcell")]);
    assert!(close(v(&op, "p") - v(&op, "m"), 10e-3, 1e-3), "{}", v(&op, "p") - v(&op, "m"));
    assert!(close(-pin_i(&op, "V1", 0).abs(), -5.0 / 350.0, 1e-3), "{}", pin_i(&op, "V1", 0));
}

#[test]
fn gas_sensor_rs_curve_and_heater() {
    // MQ-2: heater 33 ohm at 5 V (151 mA); Rs = r0 (ppm / ppm0)^-k = 10 k * 0.1^-0.4 = 25.1 k into RL 10 k
    let op = op_of(
        &[("VH", "vdc", &["h", "0"], r#"{"v":5}"#), ("VC", "vdc", &["c", "0"], r#"{"v":5}"#), ("U1", "gas", &["h", "0", "c", "s"], r#"{"ppm":100,"r0":1e4,"ppm0":1000,"k":0.4}"#), ("RL", "res", &["s", "0"], r#"{"r":10000}"#)],
        &[("U1", "mq2")],
    );
    let rs = 1e4 * 0.1f64.powf(-0.4);
    assert!(close(v(&op, "s"), 5.0 * 1e4 / (1e4 + rs), 2e-3), "{}", v(&op, "s"));
    assert!(close(pin_i(&op, "U1", 0), 5.0 / 33.0, 1e-3), "{}", pin_i(&op, "U1", 0));
    // per-variant datasheet curves when r0 / ppm0 / k are not set: MQ-2 LPG, MQ-135 CO2, MQ-7 CO
    for (var, ppm, r0, ppm0, k) in [("mq2", 1000.0f64, 10e3, 574.25, 1.0 / 2.222), ("mq135", 400.0, 76.6e3, 116.6, 1.0 / 2.769), ("mq7", 50.0, 10e3, 99.04, 1.0 / 1.518)] {
        let pp = format!(r#"{{"ppm":{ppm}}}"#);
        let op = op_of(
            &[("VH", "vdc", &["h", "0"], r#"{"v":5}"#), ("VC", "vdc", &["c", "0"], r#"{"v":5}"#), ("U1", "gas", &["h", "0", "c", "s"], &pp), ("RL", "res", &["s", "0"], r#"{"r":10000}"#)],
            &[("U1", var)],
        );
        let rs: f64 = r0 * (ppm as f64 / ppm0).powf(-k);
        assert!(close(v(&op, "s"), 5.0 * 1e4 / (1e4 + rs), 2e-3), "{var}: {} vs Rs {rs}", v(&op, "s"));
    }
    // MQ-135 in 400 ppm CO2 reads about 49 k (Rs / R0 = 0.64)
    assert!(close(76.6e3 * (400.0f64 / 116.6).powf(-1.0 / 2.769), 49.1e3, 1e-2));
}

#[test]
fn electret_mic_sensitivity() {
    // -42 dBV/Pa at 94 dB SPL into the datasheet's 2.2 k load: 7.94 mV rms (22.5 mV p-p); DC: 5 V - 0.5 mA * 2.2 k
    let c = net(&[("V1", "vdc", &["v", "0"], r#"{"v":5}"#), ("RL", "res", &["v", "o"], r#"{"r":2200}"#), ("M1", "mic", &["o", "0"], "{}")]);
    let w = analysis::tran(&c, 3e-3, 1e-6).unwrap();
    let s = wave(&w, "V(o)");
    let k0 = s.len() / 3;
    let (mx, mn) = s[k0..].iter().fold((f64::MIN, f64::MAX), |a, &x| (a.0.max(x), a.1.min(x)));
    let want = 2.0 * 2f64.sqrt() * 10f64.powf(-42.0 / 20.0);
    assert!(close(mx - mn, want, 2e-2), "{} {want}", mx - mn);
    assert!(close(0.5 * (mx + mn), 5.0 - 0.5e-3 * 2200.0, 1e-3), "{}", 0.5 * (mx + mn));
    // MEMS analog: bias 0.9 V
    let op = op_of(&[("V1", "vdc", &["v", "0"], r#"{"v":1.8}"#), ("M1", "mic", &["v", "0", "o"], "{}"), ("R1", "res", &["o", "0"], r#"{"r":1e6}"#)], &[("M1", "mems_analog")]);
    assert!(close(v(&op, "o"), 0.9, 1e-3), "{}", v(&op, "o"));
}

#[test]
fn pir_touch_ultrasonic_timing() {
    // HC-SR501: 3.3 V out while motion and t_hold after
    let c = net(&[("V1", "vdc", &["v", "0"], r#"{"v":5}"#), ("U1", "pir", &["v", "o", "0"], r#"{"t_hold":0.02}"#), ("R1", "res", &["o", "0"], r#"{"r":1e5}"#)]);
    let mut l = Live::new(&c).unwrap();
    l.set_param("U1", "motion", 1.0).unwrap();
    l.advance(1e-3, 1e9);
    assert!(node(&l, "o") > 3.2, "{}", node(&l, "o"));
    l.set_param("U1", "motion", 0.0).unwrap();
    l.advance(15e-3, 1e9);
    assert!(node(&l, "o") > 3.2);
    l.advance(10e-3, 1e9);
    assert!(node(&l, "o") < 0.05);
    // TTP223, AHLB high: active-low output; responds after t_resp (60 ms default)
    let c = net(&[("V1", "vdc", &["v", "0"], r#"{"v":3.3}"#), ("U1", "touch", &["q", "0", "pad", "v", "v", "0"], "{}"), ("R1", "res", &["q", "0"], r#"{"r":1e5}"#), ("R2", "res", &["pad", "0"], r#"{"r":1e6}"#)]);
    let mut l = Live::new(&c).unwrap();
    assert!(node(&l, "q") > 3.2, "{}", node(&l, "q"));
    l.set_param("U1", "touch", 1.0).unwrap();
    l.advance(50e-3, 1e9);
    assert!(node(&l, "q") > 3.2);
    l.advance(20e-3, 1e9);
    assert!(node(&l, "q") < 0.1, "{}", node(&l, "q"));
    // HC-SR04: 1 m -> echo 2 m / 343 m/s = 5.83 ms, starting 0.25 ms after the trigger ends
    let c = net(&[
        ("V1", "vdc", &["v", "0"], r#"{"v":5}"#),
        ("VT", "vpulse", &["trig", "0"], r#"{"v1":0,"v2":5,"delay":1e-4,"rise":1e-7,"fall":1e-7,"width":12e-6,"period":1}"#),
        ("U1", "ultrasonic", &["v", "trig", "echo", "0"], r#"{"dist":1}"#),
        ("R1", "res", &["echo", "0"], r#"{"r":1e5}"#),
    ]);
    let w = analysis::tran(&c, 8e-3, 1e-5).unwrap();
    let up = rising_crossings(&w, "V(echo)", 2.5)[0];
    let s = wave(&w, "V(echo)");
    let kd = (1..s.len()).find(|&k| s[k - 1] > 2.5 && s[k] <= 2.5).unwrap();
    assert!((w.t[kd] - up - 2.0 / 343.0).abs() < 5e-6, "{}", w.t[kd] - up);
}

#[test]
fn irrx_live_carrier_and_linked_led() {
    // carrier switch: OUT low n_min / f0 = 263 us after the carrier starts, released t_gap = 300 us after it stops
    let c = net(&[("V1", "vdc", &["v", "0"], r#"{"v":5}"#), ("U1", "irrx", &["o", "0", "v"], "{}")]);
    let op = analysis::op(&c).unwrap();
    assert!(!op.diags.iter().any(|d| d.code == "W_NO_MODEL"));
    assert!(v(&op, "o") > 4.9, "30 k pull-up: {}", v(&op, "o"));
    let mut l = Live::new(&c).unwrap();
    l.set_dt(2e-6);
    l.advance(1e-4, 1e9);
    l.set_param("U1", "carrier", 1.0).unwrap();
    l.advance(0.2e-3, 1e9);
    assert!(node(&l, "o") > 4.9, "{}", node(&l, "o"));
    l.advance(0.1e-3, 1e9);
    assert!(node(&l, "o") < 0.1, "{}", node(&l, "o"));
    l.set_param("U1", "carrier", 0.0).unwrap();
    l.advance(0.25e-3, 1e9);
    assert!(node(&l, "o") < 0.1);
    l.advance(0.1e-3, 1e9);
    assert!(node(&l, "o") > 4.9, "{}", node(&l, "o"));
    // linked IR LED keyed at 38 kHz for 1 ms (from 0.5 ms): detected; at 56 kHz: ignored (outside +-10 %)
    for (f, seen) in [(38e3, true), (56e3, false)] {
        // carrier keyed from 0.5 ms to 1.5 ms (PWL square, 0.2 us edges)
        let per = 1.0 / f;
        let mut pts = vec![(0.0, 0.0), (0.5e-3, 0.0)];
        let mut t = 0.5e-3;
        while t + per <= 1.5e-3 + 1e-12 {
            pts.extend([(t + 2e-7, 5.0), (t + 0.5 * per, 5.0), (t + 0.5 * per + 2e-7, 0.0), (t + per, 0.0)]);
            t += per;
        }
        let src = format!(r#"{{"points":[{}]}}"#, pts.iter().map(|(t, v)| format!("[{t:e},{v}]")).collect::<Vec<_>>().join(","));
        let c = net(&[
            ("V1", "vdc", &["v", "0"], r#"{"v":5}"#),
            ("VD", "vpwl", &["d", "0"], &src),
            ("RD", "res", &["d", "a"], r#"{"r":100}"#),
            ("D1", "led", &["a", "0"], "{}"),
            ("U1", "irrx", &["o", "0", "v"], r#"{"link":"D1"}"#),
        ]);
        let w = analysis::tran(&c, 2.2e-3, 2e-6).unwrap();
        let lo = wave(&w, "V(o)").iter().cloned().fold(f64::MAX, f64::min);
        assert_eq!(lo < 0.5, seen, "{f}: min {lo}");
        if seen {
            assert!(wave_at(&w, "V(o)", 0.5e-3 + 0.2e-3) > 4.9);
            assert!(wave_at(&w, "V(o)", 0.5e-3 + 0.35e-3) < 0.1);
            assert!(wave_at(&w, "V(o)", 1.5e-3 + 0.2e-3) < 0.1);
            assert!(wave_at(&w, "V(o)", 1.5e-3 + 0.4e-3) > 4.9);
        }
    }
}

// ------------------------------------------------------------------- RF

#[test]
fn rf_passives() {
    let ac1 = |parts: &[P], var: &[(&str, &str)], f: f64, probe: &str| {
        let r = analysis::ac(&net_var(parts, var), "V1", f, f, 1).unwrap();
        10f64.powf(r.get(probe).unwrap().mag_db[0] / 20.0)
    };
    // half-wave dipole: 73 + j42.5 ohm at f0
    let z = ac1(&[("V1", "idc", &["f", "0"], r#"{"i":0}"#), ("A1", "antenna", &["f", "0"], r#"{"r_rad":73,"x":42.5,"f0":868e6}"#)], &[("A1", "dipole")], 868e6, "V(f)");
    assert!(close(z, (73.0f64 * 73.0 + 42.5 * 42.5).sqrt(), 1e-3), "{z}");
    // SAW 315 MHz, 2.5 dB insertion loss, -3 dB at f0 +- bw/2 (50 ohm system: vout = S21 / 2)
    let saw = |f: f64| 2.0 * ac1(&[("V1", "vsin", &["s", "0"], r#"{"amp":1,"freq":1}"#), ("RS", "res", &["s", "in"], r#"{"r":50}"#), ("U1", "saw", &["in", "out", "0"], r#"{"f0":315e6,"bw":0.6e6}"#), ("RL", "res", &["out", "0"], r#"{"r":50}"#)], &[], f, "V(out)");
    let s0 = saw(315e6);
    assert!(close(s0, 10f64.powf(-2.5 / 20.0), 2e-3), "{s0}");
    assert!(close(saw(315.3e6) / s0, 0.5f64.sqrt(), 2e-2));
    assert!(saw(320e6) / s0 < 0.1);
    // 1:4 balun at 1 GHz: 200 ohm balanced load looks like 50 ohm, V(bal) = 2 V(unbal)
    let parts: &[P] = &[("V1", "vsin", &["s", "0"], r#"{"amp":1,"freq":1}"#), ("RS", "res", &["s", "u"], r#"{"r":50}"#), ("B1", "balun", &["u", "0", "bp", "bm"], "{}"), ("RL", "res", &["bp", "bm"], r#"{"r":200}"#), ("RG", "res", &["bm", "0"], r#"{"r":1e6}"#)];
    let vu = ac1(parts, &[("B1", "1:4")], 1e9, "V(u)");
    assert!(close(vu, 0.5, 5e-2), "{vu}");
    let c = net_var(parts, &[("B1", "1:4")]);
    let r = analysis::ac(&c, "V1", 1e9, 1e9, 1).unwrap();
    let (rp, rm) = (r.get("V(bp)").unwrap(), r.get("V(bm)").unwrap());
    let ph = |a: &AcSeries| {
        let (m, p) = (10f64.powf(a.mag_db[0] / 20.0), a.phase_deg[0].to_radians());
        (m * p.cos(), m * p.sin())
    };
    let (p, m) = (ph(rp), ph(rm));
    let vb = ((p.0 - m.0).powi(2) + (p.1 - m.1).powi(2)).sqrt();
    assert!(close(vb / vu, 2.0, 5e-2), "{}", vb / vu);
}

#[test]
fn rfamp_s21_p1db_and_supply() {
    // 50 ohm system: |S21| = 2 V(out) / V(s) = 10^(15/20)
    let parts = |amp: f64, vcc: f64| -> Circuit {
        let s = format!(r#"{{"amp":{amp},"freq":1e7}}"#);
        let vc = format!(r#"{{"v":{vcc}}}"#);
        let sv: &'static str = Box::leak(s.into_boxed_str());
        let vcv: &'static str = Box::leak(vc.into_boxed_str());
        net(&[("V5", "vdc", &["v", "0"], vcv), ("V1", "vsin", &["s", "0"], sv), ("RS", "res", &["s", "in"], r#"{"r":50}"#), ("U1", "rfamp", &["in", "out", "v", "0"], "{}"), ("RL", "res", &["out", "0"], r#"{"r":50}"#)])
    };
    let r = analysis::ac(&parts(1e-3, 5.0), "V1", 1e8, 1e8, 1).unwrap();
    let s21 = 2.0 * 10f64.powf(r.get("V(out)").unwrap().mag_db[0] / 20.0);
    assert!(close(s21, 10f64.powf(0.75), 1e-2), "{s21}");
    let op = analysis::op(&parts(1e-3, 5.0)).unwrap();
    assert!(close_rel(pin_i(&op, "U1", 2), 30e-3, 1e-2), "icc {}", pin_i(&op, "U1", 2));
    // P1dB 15 dBm: drive so the output would be 15 dBm + 1 dB uncompressed; the fundamental is 1 dB low
    let fund = |c: &Circuit, a: f64| {
        let w = analysis::tran(c, 1e-6, 1e-9).unwrap();
        let (mut re, mut im, mut n) = (0.0, 0.0, 0.0);
        for (k, &t) in w.t.iter().enumerate() {
            if t < 0.5e-6 || k == 0 {
                continue;
            }
            let dt = t - w.t[k - 1];
            let y = wave(&w, "V(out)")[k];
            re += y * (2.0 * std::f64::consts::PI * 1e7 * t).sin() * dt;
            im += y * (2.0 * std::f64::consts::PI * 1e7 * t).cos() * dt;
            n += dt;
        }
        2.0 * (re * re + im * im).sqrt() / n / a
    };
    let g0 = fund(&parts(1e-3, 5.0), 1e-3);
    let vl = (2.0 * 50.0 * 10f64.powf(-1.5)).sqrt();
    let a1 = 2.0 * vl / (10f64.powf(0.75) * 10f64.powf(-0.05));
    let g1 = fund(&parts(a1, 5.0), a1);
    let comp_db = 20.0 * (g1 / g0).log10();
    assert!((comp_db + 1.0).abs() < 0.05, "{comp_db} dB at {a1} V");
    // unpowered: no gain
    let r = analysis::ac(&parts(1e-3, 0.0), "V1", 1e8, 1e8, 1).unwrap();
    assert!(2.0 * 10f64.powf(r.get("V(out)").unwrap().mag_db[0] / 20.0) < 0.01);
}

// --------------------------------------------------------------------- mcu

#[test]
fn mcu_gpio_modes_brownout_and_reset() {
    // generic 6-pin MCU at 3.3 V: PA0 push-pull high (25 ohm) into 1 k, PA1 PWM 1 kHz 25 %, PB0 input with pull-up,
    // PB1 open drain low against 10 k
    let gp = r#"{"gpio":"PA0=out1 PA1=pwm:1000:0.25 PB0=in_pu PB1=od0"}"#;
    let parts = |vdd: f64| -> Circuit {
        net(&[
            ("V1", "vdc", &["v", "0"], leak(format!(r#"{{"v":{vdd}}}"#))),
            ("U1", "mcu", &["v", "0", "a0", "a1", "b0", "b1"], gp),
            ("R1", "res", &["a0", "0"], r#"{"r":1000}"#),
            ("R2", "res", &["a1", "0"], r#"{"r":1e6}"#),
            ("R3", "res", &["v", "b1"], r#"{"r":10000}"#),
        ])
    };
    let op = analysis::op(&parts(3.3)).unwrap();
    assert!(!op.diags.iter().any(|d| d.code == "W_NO_MODEL"), "{:?}", op.diags);
    assert!(close(v(&op, "a0"), 3.3 * 1000.0 / 1025.0, 1e-3), "{}", v(&op, "a0"));
    assert!(v(&op, "b0") > 3.29, "{}", v(&op, "b0"));
    assert!(close_rel(v(&op, "b1"), 3.3 * 25.0 / 10025.0, 2e-2), "{}", v(&op, "b1"));
    // the VDD pin carries idd (10 mA) plus the current PA0 sources
    let ivdd = pin_i(&op, "U1", 0);
    assert!(close_rel(ivdd, 10e-3 + v(&op, "a0") / 1000.0, 1e-2), "{ivdd}");
    // PWM: average of PA1 over 10 periods = 25 % of 3.3 V
    let w = analysis::tran(&parts(3.3), 10e-3, 2e-6).unwrap();
    let avg = avg_between(&w, "V(a1)", 0.0, 10e-3);
    assert!(close(avg, 0.25 * 3.3, 1e-2), "{avg}");
    // brown-out (1.5 V < vbor 1.8 V): outputs released
    let op = analysis::op(&parts(1.5)).unwrap();
    assert!(v(&op, "a0") < 0.01, "{}", v(&op, "a0"));
    // NRST low holds the chip in reset (outputs released); open, its 40 k pull-up lets it run
    for (rst, hi) in [("0", false), ("", true)] {
        let c = net(&[("V1", "vdc", &["v", "0"], r#"{"v":3.3}"#), ("U1", "mcu", leak_pins(&["v", "0", rst, "o"]), r#"{"pinout":"VDD:l GND:l NRST:l PA0:r","gpio":{"PA0":"out1"}}"#), ("R1", "res", &["o", "0"], r#"{"r":1000}"#)]);
        let op = analysis::op(&c).unwrap();
        assert_eq!(v(&op, "o") > 3.0, hi, "{rst:?}: {}", v(&op, "o"));
    }
    // a program on mapped pins plus a gpio mode on an unmapped one (ATtiny85: PB0 = out0, PB1 = out1 by gpio)
    let p = r#"{"vdd":5,"pinmap":{"PB0":"out0"},"code":"fn step(s, t, ain) { dout(0, true); }","gpio":"PB1=out1"}"#;
    let c = net_var(&[("V5", "vdc", &["v5", "0"], r#"{"v":5}"#), ("U1", "mcu", &["", "", "", "0", "o0", "o1", "", "v5"], p), ("R0", "res", &["o0", "0"], r#"{"r":1e5}"#), ("R1", "res", &["o1", "0"], r#"{"r":1e5}"#)], &[("U1", "attiny85_dip8")]);
    let w = analysis::tran(&c, 1e-3, 1e-5).unwrap();
    assert!(wave_at(&w, "V(o0)", 0.9e-3) > 4.9);
    assert!(wave_at(&w, "V(o1)", 0.9e-3) > 4.9);
    // a bad mode is an error naming the pin
    let bad = match net_unchecked(&[("V1", "vdc", &["v", "0"], r#"{"v":3.3}"#), ("U1", "mcu", &["v", "0", "a", "b", "c", "d"], r#"{"gpio":"PA0=fast"}"#)]) {
        Err(d) => d,
        Ok(c) => analysis::op(&c).unwrap_err(),
    };
    assert!(bad.iter().any(|d| d.message.contains("gpio mode \"fast\" for PA0")), "{bad:#?}");
}

// ----------------------------------------------------------------- display

/// HD44780 in 4-bit mode: 8-bit-mode init nibbles, then (rs, byte, wait) writes. Change lists for
/// RS, E, D4..D7 and the end time.
fn lcd_writes(init: &[(u8, f64)], bytes: &[(bool, u8, f64)], t0: f64) -> ([Vec<(f64, bool)>; 6], f64) {
    let mut ch: [Vec<(f64, bool)>; 6] = Default::default();
    let mut t = t0;
    let nib = |t: &mut f64, rs: bool, n: u8, ch: &mut [Vec<(f64, bool)>; 6]| {
        ch[0].push((*t, rs));
        for k in 0..4 {
            ch[2 + k].push((*t, n >> k & 1 == 1));
        }
        ch[1].push((*t + 0.5e-6, true));
        ch[1].push((*t + 1.5e-6, false));
        *t += 3e-6;
    };
    for &(n, wait) in init {
        nib(&mut t, false, n, &mut ch);
        t += wait;
    }
    for &(rs, b, wait) in bytes {
        nib(&mut t, rs, b >> 4, &mut ch);
        nib(&mut t, rs, b & 15, &mut ch);
        t += wait;
    }
    (ch, t)
}

#[test]
fn hd44780_shows_text_written_over_a_4_bit_bus() {
    let init = [(3, 5e-3), (3, 200e-6), (3, 200e-6), (2, 200e-6)];
    let mut bytes = vec![(false, 0x28, 60e-6), (false, 0x0C, 60e-6), (false, 0x06, 60e-6), (false, 0x01, 2e-3)];
    bytes.extend([(true, b'H', 60e-6), (true, b'i', 60e-6), (false, 0xC0, 60e-6), (true, b'!', 60e-6), (false, 0x80 | 5, 60e-6), (true, b'Z', 3e-3)]);
    let (ch, t_text) = lcd_writes(&init, &bytes, 1e-3);
    // then a clear and a data byte 50 us later (the clear takes 1.52 ms): the byte is lost
    let (ch2, end) = lcd_writes(&[], &[(false, 0x01, 50e-6), (true, b'X', 2e-3)], t_text);
    let src: Vec<&'static str> = (0..6).map(|k| leak(pwl(false, &[ch[k].clone(), ch2[k].clone()].concat(), 5.0))).collect();
    let mut parts: Vec<P> = vec![("V1", "vdc", &["v", "0"], r#"{"v":5}"#)];
    let names = ["rs", "e", "d4", "d5", "d6", "d7"];
    let ids = ["VRS", "VE", "V4", "V5", "V6", "V7"];
    for k in 0..6 {
        parts.push((ids[k], "vpwl", leak_pins(&[names[k], "0"]), src[k]));
    }
    // VSS VDD V0 RS RW E D0..D7 A K: RW to GND, D0-D3 open (pulled up), V0 to GND, backlight 5 V through 150 ohm
    parts.push(("U1", "display", &["0", "v", "0", "rs", "0", "e", "", "", "", "", "d4", "d5", "d6", "d7", "a", "0"], "{}"));
    parts.push(("RB", "res", &["v", "a"], r#"{"r":150}"#));
    let c = net_var(&parts, &[("U1", "hd44780")]);
    let op = analysis::op(&c).unwrap();
    assert!(!op.diags.iter().any(|d| d.code == "W_NO_MODEL"), "{:?}", op.diags);
    // supply: idd 1.5 mA, the 10 k V0 load (V0 at GND) and the pull-up MOS of the six inputs held low at t = 0 (RS, R/W,
    // DB4-DB7). HD44780U datasheet, DC characteristics at VCC = 5 V: pull-up MOS current -Ip 125 uA typ on DB0-DB7, RS
    // and R/W, E without one; ICC excludes input and output current. DB0-DB3 are open, so their pull-ups carry nothing.
    assert!(close_rel(pin_i(&op, "U1", 1).abs(), 1.5e-3 + 5.0 / 10e3 + 6.0 * 125e-6, 3e-2), "{}", pin_i(&op, "U1", 1));
    let mut l = Live::new(&c).unwrap();
    l.set_dt(1e-6);
    let mut diags = l.advance(t_text - 1e-3, 1e9).diags;
    assert_eq!(ro(&l, "U1", "on"), 1.0);
    let text: String = (0..32).map(|k| ro(&l, "U1", &format!("c{k}")) as u8 as char).collect();
    assert_eq!(&text[..16], "Hi   Z          ", "{text:?}");
    assert_eq!(&text[16..], "!               ", "{text:?}");
    assert!(ro(&l, "U1", "contrast") > 0.99);
    assert!(ro(&l, "U1", "backlight") > 0.5);
    diags.extend(l.advance(end - t_text + 1e-3, 1e9).diags);
    let text: String = (0..32).map(|k| ro(&l, "U1", &format!("c{k}")) as u8 as char).collect();
    assert_eq!(text.trim(), "", "the X written while busy is lost: {text:?}");
    assert!(diags.iter().any(|d| d.code == "W_TIMING"), "{diags:?}");
}

#[test]
fn ssd1306_i2c_acks_and_lights_pixels() {
    // START 0x78 (0x3C write), control 0x00 + charge pump on, display on; then 0x40 + 8 bytes of 0xFF
    let (scl1, sda1, acks) = i2c(&[0x78, 0x00, 0x8D, 0x14, 0xAF], 1e-4);
    let t1 = scl1.last().unwrap().0 + 20e-6;
    let mut d = vec![0x78, 0x40];
    d.extend([0xFF; 8]);
    let (scl2, sda2, _) = i2c(&d, t1);
    let scl: Vec<(f64, bool)> = scl1.into_iter().chain(scl2).collect();
    let sda: Vec<(f64, bool)> = sda1.into_iter().chain(sda2).collect();
    let end = scl.last().unwrap().0 + 20e-6;
    let c = net_var(
        &[
            ("V1", "vdc", &["v", "0"], r#"{"v":3.3}"#),
            ("VC", "vpwl", &["mc", "0"], leak(pwl(true, &scl, 3.3))),
            ("VD", "vpwl", &["md", "0"], leak(pwl(true, &sda, 3.3))),
            ("RC", "res", &["mc", "scl"], r#"{"r":1000}"#),
            ("RD", "res", &["md", "sda"], r#"{"r":1000}"#),
            ("U1", "display", &["0", "v", "scl", "sda"], "{}"),
        ],
        &[("U1", "oled_i2c")],
    );
    let w = analysis::tran(&c, end, 1e-6).unwrap();
    // the target pulls SDA low through every ACK clock of the first transaction
    for &t in &acks {
        assert!(wave_at(&w, "V(sda)", t) < 0.4, "ack at {t}: {}", wave_at(&w, "V(sda)", t));
    }
    let mut l = Live::new(&c).unwrap();
    l.set_dt(1e-6);
    l.advance(end, 1e9);
    assert_eq!(ro(&l, "U1", "on"), 1.0);
    assert!(close(ro(&l, "U1", "lit"), 64.0 / 8192.0, 1e-9), "{}", ro(&l, "U1", "lit"));
    assert_eq!(ro(&l, "U1", "bytes"), 8.0);
    // supply: 0.4 mA logic + 0.5 mA panel + 22 mA * lit * 127/255
    let want = 0.4e-3 + 0.5e-3 + 22e-3 * 64.0 / 8192.0 * 127.0 / 255.0;
    assert!(close(ro(&l, "U1", "idd"), want, 1e-2), "{} {want}", ro(&l, "U1", "idd"));
}

#[test]
fn ili9341_and_epaper_over_spi() {
    // TFT: sleep out, display on, a 2-pixel window, two red RGB565 pixels
    let fr = [(false, 0x11), (false, 0x29), (false, 0x2A), (true, 0), (true, 0), (true, 0), (true, 1), (false, 0x2B), (true, 0), (true, 0), (true, 0), (true, 0), (false, 0x2C), (true, 0xF8), (true, 0), (true, 0xF8), (true, 0)];
    let [sck, mosi, dc, cs] = spi(&fr, 1e-5);
    let end = cs.last().unwrap().0 + 5e-6;
    let c = net_var(
        &[
            ("V1", "vdc", &["v", "0"], r#"{"v":3.3}"#),
            ("VS", "vpwl", &["sck", "0"], leak(pwl(false, &sck, 3.3))),
            ("VM", "vpwl", &["mosi", "0"], leak(pwl(false, &mosi, 3.3))),
            ("VD", "vpwl", &["dc", "0"], leak(pwl(false, &dc, 3.3))),
            ("VC", "vpwl", &["cs", "0"], leak(pwl(true, &cs, 3.3))),
            // VCC GND CS RESET DC SDI SCK LED SDO
            ("U1", "display", &["v", "0", "cs", "v", "dc", "mosi", "sck", "v", ""], "{}"),
        ],
        &[("U1", "tft_spi")],
    );
    let mut l = Live::new(&c).unwrap();
    l.set_dt(0.5e-6);
    l.advance(end, 1e9);
    assert_eq!(ro(&l, "U1", "on"), 1.0);
    assert_eq!(ro(&l, "U1", "pixels"), 2.0);
    assert!(close(ro(&l, "U1", "r"), 2.0 / 76800.0, 1e-6), "{}", ro(&l, "U1", "r"));
    assert_eq!(ro(&l, "U1", "g"), 0.0);
    // backlight LEDs behind 10 ohm at 3.3 V: about 15 mA
    let op = analysis::op(&c).unwrap();
    let ibl = pin_i(&op, "U1", 7);
    assert!(ibl > 8e-3 && ibl < 25e-3, "{ibl}");
    // e-paper: software reset (BUSY 10 ms), 10 black bytes into RAM, refresh (t_refresh 5 ms)
    let [sck1, mosi1, dc1, cs1] = spi(&[(false, 0x12)], 1e-4);
    let mut f2 = vec![(false, 0x24)];
    f2.extend([(true, 0u8); 10]);
    f2.push((false, 0x20));
    let [sck2, mosi2, dc2, cs2] = spi(&f2, 12e-3);
    let j = |a: &[(f64, bool)], b: &[(f64, bool)]| [a, b].concat();
    let t_ref = cs2.last().unwrap().0;
    let c = net_var(
        &[
            ("V1", "vdc", &["v", "0"], r#"{"v":3.3}"#),
            ("VS", "vpwl", &["sck", "0"], leak(pwl(false, &j(&sck1, &sck2), 3.3))),
            ("VM", "vpwl", &["mosi", "0"], leak(pwl(false, &j(&mosi1, &mosi2), 3.3))),
            ("VD", "vpwl", &["dc", "0"], leak(pwl(false, &j(&dc1, &dc2), 3.3))),
            ("VC", "vpwl", &["cs", "0"], leak(pwl(true, &j(&cs1, &cs2), 3.3))),
            // VCC GND DIN CLK CS DC RST BUSY
            ("U1", "display", &["v", "0", "mosi", "sck", "cs", "dc", "v", "busy"], r#"{"t_refresh":5e-3}"#),
            ("RB", "res", &["busy", "0"], r#"{"r":1e5}"#),
        ],
        &[("U1", "epaper")],
    );
    let w = analysis::tran(&c, t_ref + 8e-3, 5e-6).unwrap();
    assert!(wave_at(&w, "V(busy)", 50e-6) < 0.1);
    assert!(wave_at(&w, "V(busy)", 5e-3) > 3.2, "{}", wave_at(&w, "V(busy)", 5e-3));
    assert!(wave_at(&w, "V(busy)", 11.5e-3) < 0.1);
    assert!(wave_at(&w, "V(busy)", t_ref + 2e-3) > 3.2);
    assert!(wave_at(&w, "V(busy)", t_ref + 6e-3) < 0.1);
    let mut l = Live::new(&c).unwrap();
    l.set_dt(1e-6);
    l.advance(t_ref + 1e-3, 1e9);
    assert_eq!(ro(&l, "U1", "refreshes"), 1.0);
    assert!(close(ro(&l, "U1", "black"), 80.0 / 32000.0, 1e-9), "{}", ro(&l, "U1", "black"));
    assert_eq!(ro(&l, "U1", "busy"), 1.0);
}

/// End to end: an MCU program (ctrl engine on mapped pins) runs the HD44780 4-bit init and writes "OK".
#[test]
fn mcu_program_drives_an_hd44780() {
    let code = r#"
fn init(s) {
    s.k = 0; s.ph = 0; s.wait = 0;
    // [rs, nibble, steps to wait after it] (10 us steps)
    s.q = [[0,3,500],[0,3,20],[0,3,20],[0,2,20],
           [0,2,0],[0,8,10],[0,0,0],[0,12,10],[0,0,0],[0,6,10],[0,0,0],[0,1,200],
           [1,4,0],[1,15,10],[1,4,0],[1,11,10]];
}
fn step(s, t, ain) {
    if s.wait > 0 { s.wait -= 1; return; }
    if s.k >= s.q.len() { return; }
    let w = s.q[s.k];
    if s.ph == 0 {
        dout(0, w[0] == 1);
        for b in 0..4 { dout(2 + b, ((w[1] >> b) & 1) == 1); }
        s.ph = 1;
    } else if s.ph == 1 {
        dout(1, true);
        s.ph = 2;
    } else {
        dout(1, false);
        s.ph = 0;
        s.wait = w[2];
        s.k += 1;
    }
}"#;
    let p = serde_json::json!({
        "vdd": 5, "fs": 1e5, "code": code,
        "pinout": "VDD:l GND:l RS:r E:r D4:r D5:r D6:r D7:r",
        "pinmap": {"RS": "out0", "E": "out1", "D4": "out2", "D5": "out3", "D6": "out4", "D7": "out5"},
    })
    .to_string();
    let c = net_var(
        &[
            ("V1", "vdc", &["v", "0"], r#"{"v":5}"#),
            ("U1", "mcu", &["v", "0", "rs", "e", "d4", "d5", "d6", "d7"], leak(p)),
            ("U2", "display", &["0", "v", "0", "rs", "0", "e", "", "", "", "", "d4", "d5", "d6", "d7", "", ""], "{}"),
        ],
        &[("U1", "generic"), ("U2", "hd44780")],
    );
    let mut l = Live::new(&c).unwrap();
    l.set_dt(2e-6);
    let rep = l.advance(12e-3, 1e9);
    assert!(rep.diags.is_empty(), "{:?}", rep.diags);
    let text: String = (0..16).map(|k| ro(&l, "U2", &format!("c{k}")) as u8 as char).collect();
    assert_eq!(ro(&l, "U2", "on"), 1.0, "{text:?} {:?} {:?}", rep.diags, l.take_logs());
    assert_eq!(text, "OK              ");
}
