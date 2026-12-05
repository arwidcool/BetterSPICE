//! The Faust export (`bs_engine::export_faust`, method sos) against the AC analysis, on the audio examples and on small
//! circuits with a known answer. When the `faust` compiler is on the PATH, every program written (sos or dk, the
//! default method of each circuit) must also compile. The dk method has its own tests in `export_faust_dk.rs`.

use bs_engine::analysis;
use bs_engine::export_faust::{fnum, to_faust, FaustOpts, Method, Sos};
use bs_engine::num::C64;

fn example_files() -> Vec<std::path::PathBuf> {
    let root = format!("{}/../../examples", env!("CARGO_MANIFEST_DIR"));
    let mut v: Vec<_> = std::fs::read_dir(format!("{root}/audio")).unwrap().map(|e| e.unwrap().path()).filter(|p| p.extension().is_some_and(|x| x == "bsc")).collect();
    v.push(format!("{root}/op-amp-circuits/guitar-overdrive-diode-clipper-in-feedback-loop.bsc").into());
    v.sort();
    v
}

fn load(p: &std::path::Path) -> bs_engine::Circuit {
    bs_engine::load(&std::fs::read_to_string(p).unwrap()).unwrap()
}

/// The AC analysis' response from `s.input` to `s.output`, as complex values, with its frequencies.
fn ac_response(c: &bs_engine::Circuit, s: &Sos) -> Vec<(f64, C64)> {
    let r = analysis::ac(c, &s.input, 20.0, 20_000.0, 10).unwrap();
    let name = format!("V({})", s.output);
    let ser = r.series.iter().find(|x| x.name == name).unwrap_or_else(|| panic!("no AC series {name}"));
    r.f.iter()
        .zip(ser.mag_db.iter().zip(&ser.phase_deg))
        .map(|(&f, (&m, &ph))| {
            let a = 10f64.powf(m / 20.0);
            let t = ph.to_radians();
            (f, C64::new(a * t.cos(), a * t.sin()))
        })
        .collect()
}

fn at(f: f64) -> C64 {
    C64::new(0.0, 2.0 * std::f64::consts::PI * f)
}

/// The circuit has no input source an export can take (a beeper driven by a pulse source).
const NO_AUDIO_INPUT: &[&str] = &["active-buzzer-driver.bsc"];

#[test]
fn every_cascade_rebuilds_the_ac_response_when_no_root_is_dropped() {
    let mut paths = 0;
    for f in example_files() {
        let name = f.file_name().unwrap().to_string_lossy().into_owned();
        let c = load(&f);
        let o = FaustOpts { fmax: 1e15, method: Method::Sos, ..Default::default() };
        let x = match to_faust(&c, &o) {
            Ok(x) => x,
            Err(d) if NO_AUDIO_INPUT.contains(&name.as_str()) => {
                assert!(d[0].message.contains("no input voltage source"), "{name}: {:?}", d);
                continue;
            }
            Err(d) => panic!("{name}: {d:?}"),
        };
        for s in &x.sos {
            assert_eq!(s.dropped_poles + s.dropped_zeros, 0, "{name} {}", s.transfer);
            let ac = ac_response(&c, s);
            let peak = ac.iter().map(|(_, h)| h.norm()).fold(0.0, f64::max);
            for (fq, h) in &ac {
                let e = s.eval(at(*fq));
                let d = (e - *h).norm() / h.norm().max(1e-6 * peak);
                assert!(d < 1e-5, "{name} {} at {fq} Hz: cascade {e:?}, AC {h:?}, relative difference {d:.2e}", s.transfer);
            }
            paths += 1;
        }
    }
    assert!(paths >= 30, "only {paths} transfers compared");
}

#[test]
fn the_default_cut_changes_the_response_by_at_most_its_error_at_fmax() {
    for f in example_files() {
        let name = f.file_name().unwrap().to_string_lossy().into_owned();
        if NO_AUDIO_INPUT.contains(&name.as_str()) {
            continue;
        }
        let c = load(&f);
        let x = to_faust(&c, &FaustOpts { method: Method::Sos, ..Default::default() }).unwrap();
        for s in &x.sos {
            let tol = s.drop_error_db.abs() + 1e-3;
            for (fq, h) in ac_response(&c, s) {
                if h.norm() < 1e-9 {
                    continue;
                }
                let d = 20.0 * (s.eval(at(fq)).norm() / h.norm()).log10();
                assert!(d.abs() <= tol, "{name} {} at {fq} Hz: {d:.4} dB off, the export reports {:.4} dB at fmax", s.transfer, s.drop_error_db);
            }
        }
    }
}

const RC: &str = r#"{"bsc":1,"name":"RC low-pass","parts":[
    {"id":"V1","type":"vsin","pins":[[0,0],[0,4]],"p":{"amp":1,"freq":1000}},{"id":"G1","type":"gnd","pins":[[0,4]]},
    {"id":"R1","type":"res","pins":[[0,0],[10,0]],"p":{"r":1000}},
    {"id":"C1","type":"cap","pins":[[10,0],[10,4]],"p":{"c":1e-7}},{"id":"G2","type":"gnd","pins":[[10,4]]}],
    "wires":[],"labels":[{"name":"IN","at":[0,0]},{"name":"OUT","at":[10,0]}],
    "probes":[{"label":"IN","kind":"v","at":[0,0]},{"label":"OUT","kind":"v","at":[10,0]}]}"#;

#[test]
fn an_rc_low_pass_is_one_first_order_section_at_its_corner() {
    let c = bs_engine::load(RC).unwrap();
    let x = to_faust(&c, &FaustOpts::default()).unwrap();
    // IN sits on the source, so the only default output is OUT
    assert_eq!(x.sos.len(), 1, "{:?}", x.sos);
    let s = &x.sos[0];
    assert_eq!((s.input.as_str(), s.output.as_str()), ("V1", "OUT"));
    assert_eq!(s.sections.len(), 1);
    let sec = &s.sections[0];
    assert_eq!(sec.order, 1);
    // pole at 1 / RC = 1e4 rad/s: the prewarp frequency, and a0 / wn = 1 in the file
    assert!((sec.wn - 1e4).abs() < 1e-6, "{}", sec.wn);
    assert!((s.eval(at(0.0)).re - 1.0).abs() < 1e-9);
    assert!(x.text.contains("process = h_V1_OUT;"), "{}", x.text);
    assert!(x.text.contains("fi.tf1s("), "{}", x.text);
    assert!(x.notes.is_empty(), "{:?}", x.notes);
}

#[test]
fn a_mixer_has_one_faust_input_per_source() {
    let f = format!("{}/../../examples/audio/audio-mixer-three-inputs.bsc", env!("CARGO_MANIFEST_DIR"));
    let x = to_faust(&load(std::path::Path::new(&f)), &FaustOpts::default()).unwrap();
    assert!(x.text.contains("process(x_V1, x_V2, x_V3) = "), "{}", x.text);
}

#[test]
fn a_named_input_must_be_a_voltage_source() {
    let c = bs_engine::load(RC).unwrap();
    let e = to_faust(&c, &FaustOpts { inputs: vec!["R1".into()], ..Default::default() }).unwrap_err();
    assert!(e[0].message.contains("not a voltage source"), "{e:?}");
    let e = to_faust(&c, &FaustOpts { inputs: vec!["V9".into()], ..Default::default() }).unwrap_err();
    assert!(e[0].message.contains("no source V9"), "{e:?}");
}

#[test]
fn numbers_are_written_with_a_point_and_read_back_exactly() {
    for x in [1.0, -2.5, 1e5, 1.2345678901234567e-12, 3.0e300, -7.0e-300, 0.1 + 0.2] {
        let s = fnum(x);
        assert!(s.contains('.'), "{s}");
        assert_eq!(s.parse::<f64>().unwrap(), x, "{s}");
    }
    assert_eq!(fnum(0.0), "0.0");
}

/// Every program written compiles with `faust -double` (skipped when `faust` is not on the PATH).
#[test]
fn every_program_compiles_with_faust() {
    if std::process::Command::new("faust").arg("--version").output().is_err() {
        eprintln!("faust is not on the PATH: skipped");
        return;
    }
    let dir = std::env::temp_dir().join(format!("bs-faust-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    for f in example_files() {
        let name = f.file_name().unwrap().to_string_lossy().into_owned();
        let Ok(x) = to_faust(&load(&f), &FaustOpts::default()) else { continue };
        let dsp = dir.join(name.replace(".bsc", ".dsp"));
        std::fs::write(&dsp, &x.text).unwrap();
        let out = std::process::Command::new("faust").arg("-double").arg(&dsp).arg("-o").arg(dir.join("out.cpp")).output().unwrap();
        assert!(out.status.success(), "{name}: {}\n{}", String::from_utf8_lossy(&out.stderr), x.text);
    }
    let _ = std::fs::remove_dir_all(&dir);
}
