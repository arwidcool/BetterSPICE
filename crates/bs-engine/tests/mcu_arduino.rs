//! The Arduino-flavoured surface of the MCU language (crates/bs-engine/src/devices/ext/mcu_syntax.rs):
//! each program written with `digitalWrite`, `setup()` / `loop()`, `every(...) { }`, `on(...)` and `fn`
//! runs in a circuit next to its line-based equivalent and gives the same waveforms, sample by sample.
mod common;
use bs_engine::analysis;
use bs_engine::*;
use common::*;

fn leak(s: String) -> &'static str {
    Box::leak(s.into_boxed_str())
}

fn prog(code: &str) -> &'static str {
    leak(serde_json::json!({ "code": code }).to_string())
}

fn live(parts: &[(&str, &str, &[&str], &str)], dt: f64) -> Live {
    let mut l = Live::new(&net_var(parts, &[])).unwrap_or_else(|d| panic!("{d:#?}"));
    l.set_dt(dt);
    l
}

fn logs(l: &mut Live, part: &str) -> Vec<String> {
    l.take_logs().into_iter().filter(|x| x.1 == part).map(|x| x.2).collect()
}

fn run(l: &mut Live, t: f64) -> Vec<Diag> {
    let mut d = Vec::new();
    for _ in 0..20 {
        d.extend(l.advance(t / 20.0, 1e9).diags);
    }
    d
}

/// Largest difference between two waveforms of the same name and their range.
fn same(a: &Waves, b: &Waves, name: &str) -> (f64, f64, f64) {
    let (x, y) = (&a.get(name).unwrap_or_else(|| panic!("no {name}")).values, &b.get(name).unwrap_or_else(|| panic!("no {name}")).values);
    assert_eq!(x.len(), y.len(), "{name}: {} vs {} samples", x.len(), y.len());
    let d = x.iter().zip(y).map(|(p, q)| (p - q).abs()).fold(0.0, f64::max);
    let lo = x.iter().cloned().fold(f64::MAX, f64::min);
    let hi = x.iter().cloned().fold(f64::MIN, f64::max);
    (d, lo, hi)
}

// ---- (a) blink

const FLOOR_MCU: usize = 20;
const BLINK_OLD: &str = "pin LED out\nloop\n  LED on\n  wait 5ms\n  LED off\n  wait 5ms\nend\n";
const BLINK_NEW: &str = "const LED = PA5\nsetup { pinMode(LED, OUTPUT) }\nloop {\n  digitalWrite(LED, HIGH); delay(5ms)\n  digitalWrite(LED, LOW);  delay(5)\n}\n";

fn blink_circuit(code: &str) -> Circuit {
    net(&[("V1", "vdc", &["v", "0"], r#"{"v":3.3}"#), ("U1", "mcu", &["v", "0", "led"], prog(code)), ("R1", "res", &["led", "0"], r#"{"r":1000}"#)])
}

#[test]
fn blink_matches_its_old_style_twin() {
    let a = analysis::tran(&blink_circuit(BLINK_OLD), 30e-3, 1e-4).unwrap();
    let b = analysis::tran(&blink_circuit(BLINK_NEW), 30e-3, 1e-4).unwrap();
    let (d, lo, hi) = same(&a, &b, "V(led)");
    assert!(d < 1e-12, "max difference {d}");
    assert!(lo < 0.01 && hi > 3.2, "the LED pin did not blink: {lo}..{hi}");
}

// ---- (b) digital PI loop for a buck stage: sample the output, run the integrator, set the duty

const BUCK_OLD: &str = "pin VSENSE analog bits 12\npin GATE pwm 100kHz\ntarget = 2\nkp = 0.005\nki = 150\ninteg = 0.35\nevery 50us\n  vout = VSENSE * 2\n  err = target - vout\n  integ = clamp(integ + ki * err * 50us, 0, 0.9)\n  GATE = clamp(integ + kp * err, 0, 0.9)\nend\nevery 100us\n  print \"Vout\" vout \"duty\" GATE\nend\n";
const BUCK_NEW: &str = "const DIVIDER = 2.0\npin VSENSE = PA0 analog 12bit\npin GATE = PA8 pwm 100kHz\nlet target = 2, kp = 0.005, ki = 150, integ = 0.35\n\nevery(50us) {\n  let vout = volts(VSENSE) * DIVIDER\n  let err = target - vout\n  integ = constrain(integ + ki * err * dt, 0, 0.9)\n  duty(GATE, constrain(integ + kp * err, 0, 0.9))\n}\nevery(100us) { Serial.println(\"Vout\", vout, \"duty\", duty(GATE)) }\n";

fn buck_parts(code: &str) -> Vec<(&'static str, &'static str, Vec<&'static str>, &'static str)> {
    vec![
        ("V1", "vdc", vec!["v", "0"], r#"{"v":3.3}"#),
        ("U1", "mcu", vec!["v", "0", "vs", "gate"], prog(code)),
        ("R1", "res", vec!["gate", "x"], r#"{"r":0.1}"#),
        ("L1", "ind", vec!["x", "out"], r#"{"l":100e-6}"#),
        ("C1", "cap", vec!["out", "0"], r#"{"c":100e-6}"#),
        ("RL", "res", vec!["out", "0"], r#"{"r":10}"#),
        ("RA", "res", vec!["out", "vs"], r#"{"r":10000}"#),
        ("RB", "res", vec!["vs", "0"], r#"{"r":10000}"#),
    ]
}

fn buck(code: &str) -> Circuit {
    let p = buck_parts(code);
    let q: Vec<(&str, &str, &[&str], &str)> = p.iter().map(|(a, b, c, d)| (*a, *b, c.as_slice(), *d)).collect();
    net(&q)
}

#[test]
fn digital_pi_loop_matches_its_old_style_twin() {
    let a = analysis::tran(&buck(BUCK_OLD), 2e-3, 2e-7).unwrap();
    let b = analysis::tran(&buck(BUCK_NEW), 2e-3, 2e-7).unwrap();
    for n in ["V(out)", "V(gate)", "V(vs)"] {
        let (d, lo, hi) = same(&a, &b, n);
        assert!(d < 1e-12, "{n}: max difference {d} over {lo}..{hi}");
    }
    // the loop really moves the output toward the target (2 V) from the start
    let v_end = wave_at(&b, "V(out)", 1.9e-3);
    assert!(v_end > 0.3 && v_end < 2.6, "{v_end}");
}

#[test]
fn print_and_serial_println_give_the_same_console_lines() {
    let mut l1 = live(&buck_parts_slice(BUCK_OLD), 1e-6);
    let mut l2 = live(&buck_parts_slice(BUCK_NEW), 1e-6);
    run(&mut l1, 1e-3);
    run(&mut l2, 1e-3);
    let (a, b) = (logs(&mut l1, "U1"), logs(&mut l2, "U1"));
    assert!(a.len() >= 9, "{a:?}");
    assert_eq!(a, b);
}

fn buck_parts_slice(code: &str) -> Vec<(&'static str, &'static str, &'static [&'static str], &'static str)> {
    buck_parts(code).into_iter().map(|(a, b, c, d)| (a, b, &*Box::leak(c.into_boxed_slice()), d)).collect()
}

// ---- (c) debounced button driving a PWM fan

const FAN_OLD: &str = "pin BTN in pullup\npin FAN pwm 25kHz\nlevel = 0\nlast = -1000\nwhen BTN falls\n  if time - last >= 20ms\n    last = time\n    level = (level + 1) % 4\n    FAN = level / 3\n  end\nend\n";
const FAN_NEW: &str = "pin BTN = PB0 in pullup\npin FAN = PA8 pwm 25kHz\nlet level = 0\non(BTN, FALLING, debounce: 20ms) {\n  level = (level + 1) % 4\n  duty(FAN, level / 3)\n}\n";
const FAN_POLL_OLD: &str = "pin BTN in pullup\npin FAN pwm 25kHz\nlevel = 0\nlast = 0\nFAN = 0\nloop\n  if BTN == 0 and floor(time * 1000) - last > 20\n    level = (level + 1) % 4\n    FAN = level / 3\n    last = floor(time * 1000)\n    while BTN == 0\n      wait 5ms\n    end\n  end\nend\n";
const FAN_POLL_NEW: &str = "const BTN = PB0\nconst FAN = PA8\nlet level = 0, last = 0\nsetup { pinMode(BTN, INPUT_PULLUP); pwm(FAN, 25kHz, 0) }\nloop {\n  if (digitalRead(BTN) == LOW && millis() - last > 20) {\n    level = (level + 1) % 4\n    duty(FAN, level / 3)\n    last = millis()\n    while (digitalRead(BTN) == LOW) delay(5ms)\n  }\n}\n";

fn fan(code: &str) -> Circuit {
    // two presses with contact bounce on the first: a 4 ms burst of falling edges, then a clean press
    let pts = r#"{"points":[[0,3.3],[5e-3,3.3],[5.0001e-3,0],[5.5e-3,0],[5.5001e-3,3.3],[6e-3,3.3],[6.0001e-3,0],[7e-3,0],[7.0001e-3,3.3],[7.4e-3,3.3],[7.4001e-3,0],[15e-3,0],[15.0001e-3,3.3],[40e-3,3.3],[40.0001e-3,0],[60e-3,0],[60.0001e-3,3.3]]}"#;
    net(&[
        ("V1", "vdc", &["v", "0"], r#"{"v":3.3}"#),
        ("VB", "vpwl", &["b0", "0"], pts),
        ("RB", "res", &["b0", "btn"], r#"{"r":100}"#),
        ("U1", "mcu", &["v", "0", "btn", "fan"], prog(code)),
        ("RF", "res", &["fan", "avg"], r#"{"r":1000}"#),
        ("CF", "cap", &["avg", "0"], r#"{"c":1e-6}"#),
    ])
}

#[test]
fn debounced_button_matches_its_old_style_twin() {
    // (program pair, duty after the first burst of bounces, duty after the press at 40 ms); the polling loop starts its 20 ms
    // lockout at power-up, so it ignores the early press at 5 ms
    for (old, new, d1, d2) in [(FAN_OLD, FAN_NEW, 1.0 / 3.0, 2.0 / 3.0), (FAN_POLL_OLD, FAN_POLL_NEW, 0.0, 1.0 / 3.0)] {
        let a = analysis::tran(&fan(old), 80e-3, 2e-6).unwrap();
        let b = analysis::tran(&fan(new), 80e-3, 2e-6).unwrap();
        for n in ["V(avg)", "V(fan)"] {
            let (d, lo, hi) = same(&a, &b, n);
            assert!(d < 1e-12, "{n}: max difference {d} over {lo}..{hi}");
        }
        // the bounce counted at most once
        let v = wave_at(&b, "V(avg)", 39e-3);
        assert!((v - 3.3 * d1).abs() < 0.1, "after the first burst the average is {v}");
        let v = wave_at(&b, "V(avg)", 59e-3);
        assert!((v - 3.3 * d2).abs() < 0.1, "after the press at 40 ms the average is {v}");
    }
}

// ---- statements and expressions

fn out_of(code: &str, pins: &[&str], t: f64) -> (f64, Vec<String>, Vec<Diag>) {
    let c = net(&[("V1", "vdc", &["v", "0"], r#"{"v":3.3}"#), ("U1", "mcu", pins, prog(code)), ("R1", "res", &["o", "0"], r#"{"r":100000}"#)]);
    let mut l = Live::new(&c).unwrap_or_else(|d| panic!("{d:#?}"));
    l.set_dt(1e-5);
    let d = run(&mut l, t);
    let f = l.frame();
    let v = f.node_v[f.net_names.iter().position(|x| x == "o").unwrap()];
    (v, logs(&mut l, "U1"), d)
}

#[test]
fn functions_c_operators_and_compound_assignment() {
    let code = "pin O out\nfn twice(x) {\n  let y = x * 2\n  return y\n}\nfn big(x) { if (x > 5) { return 1 } else { return 0 } }\nlet n = 0\nsetup { n += 3; n++ }\nloop {\n  digitalWrite(O, big(twice(n)) && !(n == 0))\n  Serial.println(\"n\", n, twice(n))\n  delay(1)\n}\n";
    let (v, lg, d) = out_of(code, &["v", "0", "o"], 3e-3);
    assert!(d.is_empty(), "{d:?}");
    assert!(close(v, 3.3, 0.05), "{v}");
    assert_eq!(lg[0], "n 4 8", "{lg:?}");
}

#[test]
fn analog_read_counts_volts_and_millis() {
    // A reads 3.3 V * 100k / 100k... the divider is the source: the pin sits at VDD / 2 through R2 and its keeper
    let code = "pin A analog 10bit\npin O out\nloop {\n  Serial.println(analogRead(A), volts(A), millis())\n  delay(10)\n}\n";
    let (_, lg, d) = out_of(code, &["v", "0", "a", "o"], 12e-3);
    assert!(d.is_empty(), "{d:?}");
    let first: Vec<&str> = lg[0].split(' ').collect();
    assert_eq!(first.len(), 3, "{lg:?}");
    assert!(first[0].parse::<f64>().unwrap() <= 1023.0);
    assert_eq!(first[2], "0");
    assert_eq!(lg[1].split(' ').nth(2).unwrap(), "10", "{lg:?}");
}

#[test]
fn attach_interrupt_calls_a_function() {
    let code = "pin B in pullup\npin O out\nlet n = 0\nfn count() { n++; digitalWrite(O, n % 2) }\nsetup { attachInterrupt(B, count, FALLING) }\nloop { delay(1) }\n";
    let c = net(&[
        ("V1", "vdc", &["v", "0"], r#"{"v":3.3}"#),
        ("VB", "vpwl", &["b0", "0"], r#"{"points":[[0,3.3],[2e-3,3.3],[2.0001e-3,0],[3e-3,0],[3.0001e-3,3.3],[5e-3,3.3],[5.0001e-3,0]]}"#),
        ("RB", "res", &["b0", "b"], r#"{"r":100}"#),
        ("U1", "mcu", &["v", "0", "b", "o"], prog(code)),
        ("R1", "res", &["o", "0"], r#"{"r":100000}"#),
    ]);
    let w = analysis::tran(&c, 6e-3, 1e-5).unwrap();
    assert!(wave_at(&w, "V(o)", 1e-3) < 0.1);
    assert!(wave_at(&w, "V(o)", 4e-3) > 3.0);
    assert!(wave_at(&w, "V(o)", 5.9e-3) < 0.1);
}

#[test]
fn pwm_and_analog_write_set_the_duty() {
    let code = "pin P pwm 10kHz\nsetup { analogWrite(P, 64) }\nloop { delay(1) }\n";
    let c = net(&[("V1", "vdc", &["v", "0"], r#"{"v":3.3}"#), ("U1", "mcu", &["v", "0", "p"], prog(code)), ("R1", "res", &["p", "a"], r#"{"r":1000}"#), ("C1", "cap", &["a", "0"], r#"{"c":1e-6}"#)]);
    let w = analysis::tran(&c, 20e-3, 2e-6).unwrap();
    let v = wave_at(&w, "V(a)", 19.9e-3);
    assert!(close(v, 3.3 * 64.0 / 255.0, 0.05), "{v}");
}

#[test]
fn errors_name_the_line_and_the_source_column() {
    let bad = |code: &str| -> String {
        let c = net_unchecked(&[("V1", "vdc", &["v", "0"], r#"{"v":3.3}"#), ("U1", "mcu", &["v", "0", "a"], prog(code))]).unwrap();
        let e = analysis::op(&c).unwrap_err();
        e.iter().map(|d| d.message.clone()).collect::<Vec<_>>().join(" | ")
    };
    let m = bad("loop {\n  digitalWrit(PA1, HIGH)\n}\n");
    assert!(m.contains("line 2") && m.contains("Did you mean digitalWrite"), "{m}");
    let m = bad("pin A analog\nloop {\n  digitalWrite(A, HIGH)\n}\n");
    assert!(m.contains("line 3") && m.contains("A is an analog input"), "{m}");
}


// ---- language detection

/// The rule before the explicit tag: any `fn name(` anywhere in the text, comments and strings included.
fn old_is_rhai(code: &str) -> bool {
    let b = code.as_bytes();
    let mut i = 0;
    while let Some(k) = code[i..].find("fn ") {
        let s = i + k;
        let before_ok = s == 0 || !(b[s - 1].is_ascii_alphanumeric() || b[s - 1] == b'_');
        let rest = code[s + 3..].trim_start();
        let name: String = rest.chars().take_while(|c| c.is_ascii_alphanumeric() || *c == '_').collect();
        if before_ok && !name.is_empty() && rest[name.len()..].trim_start().starts_with('(') {
            return true;
        }
        i = s + 3;
    }
    false
}

fn bsc_files(dir: &std::path::Path, out: &mut Vec<std::path::PathBuf>) {
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    for e in rd.flatten() {
        let p = e.path();
        if p.is_dir() {
            if !p.ends_with("target") && !p.ends_with("node_modules") {
                bsc_files(&p, out);
            }
        } else if p.extension().is_some_and(|x| x == "bsc") {
            out.push(p);
        }
    }
}

/// Every program of an `mcu` part in the repository's examples and projects keeps the language it runs in today.
#[test]
fn every_shipped_program_keeps_its_language() {
    use bs_engine::devices::ext::mcu_lang::{detect, Lang};
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    let mut files = Vec::new();
    for d in ["examples", "projects", "library/examples"] {
        bsc_files(&root.join(d), &mut files);
    }
    let (mut seen, mut rhai) = (0, 0);
    for f in files {
        let Ok(txt) = std::fs::read_to_string(&f) else { continue };
        let Ok(v) = serde_json::from_str::<serde_json::Value>(&txt) else { continue };
        let Some(parts) = v.get("parts").and_then(|p| p.as_array()) else { continue };
        for p in parts {
            if p.get("type").and_then(|t| t.as_str()) != Some("mcu") {
                continue;
            }
            let Some(code) = p.get("p").and_then(|q| q.get("code")).and_then(|c| c.as_str()) else { continue };
            if code.trim().is_empty() {
                continue;
            }
            seen += 1;
            let now = detect(code, None) == Lang::Rhai;
            rhai += now as usize;
            assert_eq!(old_is_rhai(code), now, "{} part {}: the language changed", f.display(), p.get("id").and_then(|i| i.as_str()).unwrap_or("?"));
        }
    }
    println!("{seen} mcu programs checked, {rhai} in Rhai");
    // floor: with no examples folder the loop checked nothing and passed
    assert!(seen >= FLOOR_MCU, "only {seen} mcu programs found under examples, projects and library/examples");
}

#[test]
fn detection_ignores_comments_and_strings_and_honours_the_tag() {
    use bs_engine::devices::ext::mcu_lang::{detect, Lang};
    // a comment or a string with `fn foo(` no longer turns the MCU language into Rhai
    assert_eq!(detect("// fn foo(x) is not used\npin LED out\nloop\n  LED toggle\n  wait 1ms\nend\n", None), Lang::Mcu);
    assert_eq!(detect("pin LED out\nprint \"fn foo(\"\nloop\n  wait 1ms\nend\n", None), Lang::Mcu);
    assert_eq!(detect("/* fn step(s, t, ain) */\npin LED out\n", None), Lang::Mcu);
    // the legacy Rhai programs stay Rhai
    assert_eq!(detect("fn init(s) { }\nfn step(s, t, ain) {\n  dout(0, true);\n}\n", None), Lang::Rhai);
    assert_eq!(detect("fn helper(x) { x * 2 }\nfn step(s, t, ain) { pwm(0, 1e5, helper(0.2)); }\n", None), Lang::Rhai);
    assert_eq!(detect("fn go(x) { x }\n", None), Lang::Rhai);
    // a user function in the MCU language is not Rhai, whatever it is called
    assert_eq!(detect("pin LED out\nfn blinkOnce() {\n  toggle(LED)\n}\nloop { blinkOnce(); delay(5ms) }\n", None), Lang::Mcu);
    assert_eq!(detect("fn clamp01(x) { return clamp(x, 0, 1) }\nloop { digitalWrite(PA1, clamp01(0.3)) }\n", None), Lang::Mcu);
    // the explicit tag wins
    assert_eq!(detect("pin LED out\nloop\nend\n", Some("rhai")), Lang::Rhai);
    assert_eq!(detect("fn init(s) { }\nfn step(s, t, ain) { }\n", Some("mcu")), Lang::Mcu);
    assert_eq!(detect("fn init(s) { }\nfn step(s, t, ain) { }\n", Some("auto")), Lang::Rhai);
}

// ---- pins, aliases, board names

#[test]
fn aliases_name_the_chip_pin_and_board_names_work_on_presets() {
    // Uno-style names on the ATmega328P: D13 is PB5 (pin 17 of the package), A0 is PC0 (pin 23)
    let code = "pin LED = D13 out\npin POT = A0 analog\nloop {\n  digitalWrite(LED, analogRead(POT) > 2048)\n  delay(1)\n}\n";
    let names = 32;
    let mut pins: Vec<&str> = vec![""; names];
    pins[3] = "v"; // VCC_4
    pins[2] = "0"; // GND_3
    pins[4] = "0"; // GND_5
    pins[16] = "led"; // PB5
    pins[22] = "pot"; // PC0
    let c = net_var(
        &[("V1", "vdc", &["v", "0"], r#"{"v":3.3}"#), ("U1", "mcu", &pins, prog(code)), ("R1", "res", &["led", "0"], r#"{"r":100000}"#), ("R2", "res", &["v", "pot"], r#"{"r":10000}"#), ("R3", "res", &["pot", "0"], r#"{"r":4000}"#)],
        &[("U1", "atmega328p_tqfp32")],
    );
    let w = analysis::tran(&c, 5e-3, 1e-5).unwrap();
    // pot at 3.3 * 4 / 14 = 0.94 V is below half scale: LED low; swap the divider to see it high
    assert!(wave_at(&w, "V(led)", 4e-3) < 0.1);
    let c = net_var(
        &[("V1", "vdc", &["v", "0"], r#"{"v":3.3}"#), ("U1", "mcu", &pins, prog(code)), ("R1", "res", &["led", "0"], r#"{"r":100000}"#), ("R2", "res", &["v", "pot"], r#"{"r":4000}"#), ("R3", "res", &["pot", "0"], r#"{"r":10000}"#)],
        &[("U1", "atmega328p_tqfp32")],
    );
    let w = analysis::tran(&c, 5e-3, 1e-5).unwrap();
    assert!(wave_at(&w, "V(led)", 4e-3) > 3.0);
}

#[test]
fn a_pin_that_is_not_on_the_chip_names_what_is_near() {
    let mut pins: Vec<&str> = vec![""; 8];
    pins[3] = "0";
    pins[7] = "v";
    let c = net_var(&[("V1", "vdc", &["v", "0"], r#"{"v":3.3}"#), ("U1", "mcu", &pins[..], prog("pin LED = PB9 out\nLED on\n"))], &[("U1", "attiny85_dip8")]);
    let e = analysis::op(&c).unwrap_err();
    assert!(e.iter().any(|d| d.message.contains("PB9 is not a pin of this chip")), "{e:#?}");
}

/// Every template of the Code tab (ui/src/panels/inspector/mculang.ts) compiles.
#[test]
fn every_code_tab_template_compiles() {
    use bs_engine::devices::ext::mcu_lang::compile;
    let src = std::fs::read_to_string(std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../ui/src/panels/inspector/mculang.ts")).unwrap().replace("\r\n", "\n");
    let mut n = 0;
    for chunk in src.split("{ name: '").skip(1) {
        let Some((name, rest)) = chunk.split_once("', code: `") else { continue };
        let Some((code, _)) = rest.split_once("` }") else { continue };
        // `${RECEIVER_UART}` is a block of comments in the TS source
        let code: String = code.lines().filter(|l| !l.trim_start().starts_with("${")).collect::<Vec<_>>().join("\n");
        n += 1;
        if let Err(e) = compile(&code) {
            panic!("template {name} line {} col {}: {}", e.line, e.col, e.msg);
        }
    }
    assert!(n >= 14, "{n} templates found");
}

/// Random token soup never panics the compiler, the pin scan or the language detection (a panic would take the editor down).
#[test]
fn garbage_programs_give_errors_not_panics() {
    use bs_engine::devices::ext::mcu_lang::{compile, detect, pin_names};
    let words = [
        "pin", "bus", "loop", "setup", "every", "on", "if", "else", "while", "repeat", "fn", "let", "const", "return", "void", "int", "uart", "i2c", "analog", "out", "in", "pwm", "pullup",
        "digitalWrite", "digitalRead", "analogRead", "pinMode", "pwm", "duty", "delay", "attachInterrupt", "Serial", ".", "println", "OUTPUT", "FALLING", "debounce", ":", "LED", "BTN", "A0", "PA5", "x", "dt", "HIGH", "LOW",
        "(", ")", "{", "}", ";", ",", "=", "==", "&&", "||", "!", "+", "-", "*", "/", "%", "++", "+=", "<", ">", "10ms", "25kHz", "3.3V", "0x3C", "1e-3", "12bit", "\"text\"", "\"open", "//c", "#c", "/*", "*/", "[", "]", "?", "@", "\n", "\n", "\n",
    ];
    let mut seed = 0x1234_5678_9ABC_DEF0u64;
    let mut next = || {
        seed ^= seed << 13;
        seed ^= seed >> 7;
        seed ^= seed << 17;
        seed
    };
    let (mut ok, mut bad) = (0, 0);
    for _ in 0..30000 {
        let n = 1 + (next() % 24) as usize;
        let mut code = String::new();
        for _ in 0..n {
            code.push_str(words[(next() % words.len() as u64) as usize]);
            code.push(' ');
        }
        let _ = detect(&code, None);
        let _ = pin_names(&code);
        match compile(&code) {
            Ok(_) => ok += 1,
            Err(e) => {
                bad += 1;
                assert!(e.line >= 1 && e.col >= 1, "{code:?}: {e:?}");
            }
        }
    }
    println!("{ok} compiled, {bad} refused");
}

/// The `lang` parameter is accepted, and `rhai` makes the part run its program as the old ctrl API.
#[test]
fn the_lang_parameter_picks_the_engine() {
    // line-style code with a tag that says mcu: runs as the MCU language
    let code = "pin LED out\nloop\n  LED toggle\n  wait 5ms\nend\n";
    let p = leak(serde_json::json!({ "code": code, "lang": "mcu" }).to_string());
    let c = net(&[("V1", "vdc", &["v", "0"], r#"{"v":3.3}"#), ("U1", "mcu", &["v", "0", "led"], p), ("R1", "res", &["led", "0"], r#"{"r":1000}"#)]);
    let w = analysis::tran(&c, 26e-3, 1e-4).unwrap();
    assert_eq!(rises(&w, "V(led)", 1.6).len(), 3);
    // the same code tagged rhai is a Rhai program: it does not compile there
    let p = leak(serde_json::json!({ "code": code, "lang": "rhai", "pinmap": {"PB0": "out0"} }).to_string());
    let c = net_unchecked(&[("V1", "vdc", &["v", "0"], r#"{"v":3.3}"#), ("U1", "mcu", &["v", "0", "led"], p), ("R1", "res", &["led", "0"], r#"{"r":1000}"#)]);
    if let Ok(c) = c {
        assert!(analysis::tran(&c, 1e-3, 1e-4).is_err());
    }
}

fn rises(w: &Waves, name: &str, th: f64) -> Vec<f64> {
    let s = &w.get(name).unwrap_or_else(|| panic!("no {name}")).values;
    (1..s.len()).filter(|&k| s[k - 1] < th && s[k] >= th).map(|k| w.t[k]).collect()
}
