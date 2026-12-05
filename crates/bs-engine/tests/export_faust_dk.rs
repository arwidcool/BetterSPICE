//! The Faust export's dk method (`bs_engine::export_faust::dk`): the DK model run in Rust follows the engine's transient
//! analysis on the audio examples (`bspice verify-faust`), the Faust program computes what the Rust model computes
//! (`faustprobe`, when it is on the PATH), and small cases with a known answer. The live controls (pots, resistors with a
//! slider) follow the AC analysis of the circuit with the control moved.

use bs_engine::devices::sources::Wave;
use bs_engine::export_faust::verify::{against_ac_controls, against_tran, verify, Spec};
use bs_engine::export_faust::{to_faust, FaustOpts, Method};

fn example(rel: &str) -> bs_engine::Circuit {
    let p = format!("{}/../../examples/{rel}", env!("CARGO_MANIFEST_DIR"));
    bs_engine::load(&std::fs::read_to_string(p).unwrap()).unwrap()
}

/// The distortion examples, with the length of the comparison (s).
const TARGETS: &[(&str, f64)] = &[
    ("audio/diode-soft-limiter.bsc", 0.004),
    ("audio/overdrive-diode-clipping-stage.bsc", 0.01),
    ("op-amp-circuits/guitar-overdrive-diode-clipper-in-feedback-loop.bsc", 0.01),
    ("audio/jfet-guitar-input-buffer.bsc", 0.01),
    ("audio/audio-envelope-follower.bsc", 0.05),
    ("audio/class-ab-complementary-emitter-follower-diode-bias.bsc", 0.01),
    ("audio/tremolo-lfo-multiplier.bsc", 0.05),
];

fn example_files() -> Vec<std::path::PathBuf> {
    let root = format!("{}/../../examples", env!("CARGO_MANIFEST_DIR"));
    let mut v: Vec<_> = std::fs::read_dir(format!("{root}/audio")).unwrap().map(|e| e.unwrap().path()).filter(|p| p.extension().is_some_and(|x| x == "bsc")).collect();
    v.push(format!("{root}/op-amp-circuits/guitar-overdrive-diode-clipper-in-feedback-loop.bsc").into());
    v.sort();
    v
}

/// `bspice verify-faust` on the audio examples: every export (dk against the transient analysis at 48 kHz, sos against
/// the AC analysis) within its tolerance, with the `.faust.json` sidecars of the examples.
#[test]
fn every_audio_example_passes_verify_faust() {
    let (mut dk_checks, mut skipped) = (0, 0);
    for f in example_files() {
        let name = f.file_name().unwrap().to_string_lossy().into_owned();
        let spec = match std::fs::read_to_string(f.with_extension("faust.json")) {
            Ok(t) => Spec::parse(&t).unwrap_or_else(|e| panic!("{name}: {e}")),
            Err(_) => Spec::default(),
        };
        if spec.skip.is_some() {
            skipped += 1;
            continue;
        }
        let c = bs_engine::load(&std::fs::read_to_string(&f).unwrap()).unwrap();
        for k in verify(&c, &spec).unwrap_or_else(|d| panic!("{name}: {d:?}")) {
            assert!(k.pass, "{name} {} {}: {:.2e} above {:.0e} ({})", k.method, k.what, k.value, k.tol, k.how);
            dk_checks += (k.method == "dk") as usize;
        }
    }
    assert!(dk_checks >= 25, "only {dk_checks} dk checks");
    assert_eq!(skipped, 1);
}

#[test]
fn diodes_both_ways_between_two_nodes_are_one_port() {
    let c = example("audio/diode-soft-limiter.bsc");
    let m = to_faust(&c, &FaustOpts::default()).unwrap().dk.expect("a diode circuit takes the dk method by default");
    assert_eq!((m.nv, m.nq, m.ports.len()), (1, 1, 1));
    assert_eq!(m.ports[0].id, "D1+D2");
}

/// With too few Newton iterations the model is less accurate but stays bounded: the states take the currents of the
/// last linearization, which the linear network can carry.
#[test]
fn too_few_newton_iterations_do_not_blow_up() {
    let c = example("audio/overdrive-diode-clipping-stage.bsc");
    let m = to_faust(&c, &FaustOpts { method: Method::Dk, srs: vec![48_000.0], iters: 2, ..Default::default() }).unwrap().dk.unwrap();
    let r = against_tran(&c, &m, 0, 0.01).unwrap();
    assert!(r[0].1 < 0.1, "{r:?}");
}

const RC: &str = r#"{"bsc":1,"name":"RC low-pass","parts":[
    {"id":"V1","type":"vsin","pins":[[0,0],[0,4]],"p":{"amp":1,"freq":1000}},{"id":"G1","type":"gnd","pins":[[0,4]]},
    {"id":"R1","type":"res","pins":[[0,0],[10,0]],"p":{"r":1000}},
    {"id":"C1","type":"cap","pins":[[10,0],[10,4]],"p":{"c":1e-7}},{"id":"G2","type":"gnd","pins":[[10,4]]}],
    "wires":[],"labels":[{"name":"IN","at":[0,0]},{"name":"OUT","at":[10,0]}],
    "probes":[{"label":"IN","kind":"v","at":[0,0]},{"label":"OUT","kind":"v","at":[10,0]}]}"#;

/// A linear circuit in DK form is the trapezoidal rule: an RC low-pass is the bilinear transform of 1 / (1 + sRC).
#[test]
fn an_rc_low_pass_in_dk_form_is_its_bilinear_transform() {
    let c = bs_engine::load(RC).unwrap();
    let sr = 48_000.0;
    let m = to_faust(&c, &FaustOpts { method: Method::Dk, srs: vec![sr], ..Default::default() }).unwrap().dk.unwrap();
    assert_eq!((m.nx, m.nv), (1, 0));
    let f = 1000.0;
    let n = 48_000;
    let u = vec![(0..n).map(|k| (2.0 * std::f64::consts::PI * f * k as f64 / sr).sin()).collect::<Vec<f64>>()];
    let y = m.run(0, &u);
    // H(z) = 1 / (1 + W RC) with W = 2 sr (1 - z^-1) / (1 + z^-1): its gain at f
    let w = 2.0 * sr * (std::f64::consts::PI * f / sr).tan();
    let gain = 1.0 / (1.0 + (w * 1e-4).powi(2)).sqrt();
    // the amplitude over the second half (500 periods), by correlation with the input
    let (mut a, mut b) = (0.0, 0.0);
    for k in n / 2..n {
        let t = 2.0 * std::f64::consts::PI * f * k as f64 / sr;
        a += y[0][k] * t.sin();
        b += y[0][k] * t.cos();
    }
    let amp = 2.0 / (n / 2) as f64 * (a * a + b * b).sqrt();
    assert!((amp - gain).abs() < 1e-9, "amplitude {amp}, bilinear gain {gain}");
    assert!(m.faust("").contains("process = dk ~ si.bus(1)"));
}

/// A WAV file of 32-bit float samples, one channel per input.
fn write_wav(path: &std::path::Path, sr: f64, ch: &[Vec<f64>]) {
    let (nc, n) = (ch.len() as u32, ch[0].len() as u32);
    let data = n * nc * 4;
    let mut b = Vec::new();
    b.extend(b"RIFF");
    b.extend((36 + data).to_le_bytes());
    b.extend(b"WAVEfmt ");
    b.extend(16u32.to_le_bytes());
    b.extend(3u16.to_le_bytes());
    b.extend((nc as u16).to_le_bytes());
    b.extend((sr as u32).to_le_bytes());
    b.extend((sr as u32 * nc * 4).to_le_bytes());
    b.extend((nc as u16 * 4).to_le_bytes());
    b.extend(32u16.to_le_bytes());
    b.extend(b"data");
    b.extend(data.to_le_bytes());
    for k in 0..n as usize {
        for c in ch {
            b.extend((c[k] as f32).to_le_bytes());
        }
    }
    std::fs::write(path, b).unwrap();
}

/// A float64 `.npy` file (frames x outputs, C order) as its rows.
fn read_npy(path: &std::path::Path) -> Vec<Vec<f64>> {
    let b = std::fs::read(path).unwrap();
    assert_eq!(&b[..6], b"\x93NUMPY");
    let hl = u16::from_le_bytes([b[8], b[9]]) as usize;
    let head = String::from_utf8_lossy(&b[10..10 + hl]).to_string();
    assert!(head.contains("<f8"), "{head}");
    let shape = &head[head.find("'shape': (").unwrap() + 10..];
    let dims: Vec<usize> = shape[..shape.find(')').unwrap()].split(',').filter_map(|x| x.trim().parse().ok()).collect();
    let cols = if dims.len() > 1 { dims[1] } else { 1 };
    let vals: Vec<f64> = b[10 + hl..].chunks_exact(8).map(|c| f64::from_le_bytes(c.try_into().unwrap())).collect();
    vals.chunks(cols).map(|r| r.to_vec()).collect()
}

/// Examples with live controls and the control values the program is rendered at, with the length (s).
const LIVE: &[(&str, &[(&str, f64)], f64)] = &[
    ("audio/baxandall-bass-treble-tone-control-op-amp.bsc", &[("P1", 0.2), ("P2", 0.9)], 0.01),
    ("audio/pot-dual-log-stereo-volume-control.bsc", &[("P1", 0.3)], 0.01),
    ("audio/guitar-pickup-volume-tone-controls-resonance-sweep.bsc", &[("RT", 0.35), ("VR", 0.8)], 0.01),
];

/// The Faust program of each example, rendered by `faustprobe --double` with the controls `set`, against the DK model
/// run in Rust on the same input: the relative RMS difference of each output.
fn faust_against_rust(dir: &std::path::Path, f: &str, set: &[(&str, f64)], stop: f64) -> Vec<(String, f64)> {
    let sr = 48000.0;
    let c = example(f);
    let x = to_faust(&c, &FaustOpts { method: Method::Dk, ..Default::default() }).unwrap();
    let m = x.dk.unwrap();
    let si = m.sets.iter().position(|s| s.sr == sr).unwrap();
    let n = (stop * sr) as usize;
    // the input as the WAV file carries it (32-bit float)
    let u: Vec<Vec<f64>> = m
        .inputs
        .iter()
        .enumerate()
        .map(|(j, id)| {
            let w = Wave::from_part(c.part(id).unwrap());
            (0..n).map(|k| ((w.value(k as f64 / sr) - m.u_op[j]) as f32) as f64).collect()
        })
        .collect();
    let theta: Vec<f64> = m.controls.iter().map(|k| set.iter().find(|s| s.0 == k.part).map_or(k.value, |s| s.1)).collect();
    assert_eq!(theta.len(), m.controls.len());
    let y = m.run_at(si, &theta, &u);
    let name = f.rsplit('/').next().unwrap().replace(".bsc", "");
    let dsp = dir.join(format!("{name}.dsp"));
    std::fs::write(&dsp, &x.text).unwrap();
    let wav = dir.join(format!("{name}.wav"));
    write_wav(&wav, sr, &u);
    let npy = dir.join(format!("{name}.npy"));
    let mut cmd = std::process::Command::new("faustprobe");
    cmd.args(["--double", "--sr", "48000", "-n", &n.to_string(), "--in"]).arg(format!("file:{}", wav.display())).arg("--out").arg(&npy);
    for (p, v) in set {
        cmd.arg("--set").arg(format!("{p}={v}"));
    }
    let out = cmd.arg(&dsp).output().unwrap();
    assert!(out.status.success(), "{name}: {}\n{}", String::from_utf8_lossy(&out.stderr), x.text);
    let rows = read_npy(&npy);
    assert_eq!(rows.len(), n, "{name}");
    (0..m.outputs.len())
        .map(|o| {
            let r2: f64 = y[o].iter().map(|v| v * v).sum::<f64>() / n as f64;
            let e2: f64 = (0..n).map(|k| (rows[k][o] - y[o][k]).powi(2)).sum::<f64>() / n as f64;
            (format!("{name} V({})", m.outputs[o]), e2.sqrt() / r2.sqrt().max(1e-12))
        })
        .collect()
}

/// The Faust program of each example, rendered by `faustprobe --double`, against the DK model run in Rust on the same
/// input, the live controls at their value in the file or moved (skipped when `faustprobe` is not on the PATH).
#[test]
fn the_faust_program_computes_what_the_model_computes() {
    if std::process::Command::new("faustprobe").arg("--version").output().is_err() {
        eprintln!("faustprobe is not on the PATH: skipped");
        return;
    }
    let dir = std::env::temp_dir().join(format!("bs-faust-dk-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let runs = TARGETS.iter().map(|&(f, stop)| (f, &[][..], stop)).chain(LIVE.iter().copied());
    for (f, set, stop) in runs {
        for (what, rel) in faust_against_rust(&dir, f, set, stop) {
            eprintln!("{what} {set:?}: faust vs rust {rel:.2e}");
            assert!(rel < 1e-9, "{what} {set:?}: the program differs from the model by {rel:.2e}");
        }
    }
    let _ = std::fs::remove_dir_all(&dir);
}

/// The acceptance test of phase 3: the Baxandall tone control with both pots live follows the AC analysis of the
/// circuit at 5 positions of each pot, the 25 pairs, from 20 Hz to 20 kHz.
#[test]
fn the_baxandall_with_both_pots_live_follows_ac_at_every_pair_of_positions() {
    use bs_engine::num::C64;
    let c = example("audio/baxandall-bass-treble-tone-control-op-amp.bsc");
    let x = to_faust(&c, &FaustOpts { srs: vec![48_000.0], ..Default::default() }).unwrap();
    assert_eq!(x.method, "dk", "pots make the default method dk");
    assert!(x.text.contains("hslider(\"P1\", 5.0e-1, 0.0, 1.0, 1.0e-3)"), "{}", x.text);
    assert!(!x.notes.iter().any(|n| n.message.contains("frozen")), "{:?}", x.notes);
    let m = x.dk.unwrap();
    assert_eq!(m.controls.len(), 2);
    assert_eq!(m.vres.len(), 4);
    let pos = [0.0, 0.25, 0.5, 0.75, 1.0];
    let mut worst = 0.0f64;
    for &p1 in &pos {
        for &p2 in &pos {
            let mats = m.mats_at(0, &[p1, p2]);
            let mut c2 = c.clone();
            for (id, v) in [("P1", p1), ("P2", p2)] {
                let i = c2.part_index(id).unwrap();
                c2.parts[i].p.insert("pos".into(), serde_json::json!(v));
            }
            let r = bs_engine::analysis::ac(&c2, "V1", 20.0, 20_000.0, 10).unwrap();
            let s = r.series.iter().find(|x| x.name == "V(VOUT)").unwrap();
            for (k, &f) in r.f.iter().enumerate() {
                let a = 10f64.powf(s.mag_db[k] / 20.0);
                let t = s.phase_deg[k].to_radians();
                let h = C64::new(a * t.cos(), a * t.sin());
                let e = m.response(&mats, f).unwrap()[0][0];
                worst = worst.max((e - h).norm() / h.norm());
            }
        }
    }
    assert!(worst < 1e-9, "largest relative difference {worst:.2e}");
    // and verify-faust checks each pot at 5 positions
    let checks = against_ac_controls(&c, &m, 0).unwrap();
    assert_eq!(checks.len(), 2);
    assert!(checks.iter().all(|k| k.1 < 1e-9), "{checks:?}");
}

const RC_SLIDER: &str = r#"{"bsc":1,"name":"RC low-pass with a variable resistor","parts":[
    {"id":"V1","type":"vsin","pins":[[0,0],[0,4]],"p":{"amp":1,"freq":1000}},{"id":"G1","type":"gnd","pins":[[0,4]]},
    {"id":"R1","type":"res","pins":[[0,0],[10,0]],"p":{"r":1000},"sliders":{"r":{"min":100,"max":100000,"log":true}}},
    {"id":"C1","type":"cap","pins":[[10,0],[10,4]],"p":{"c":1e-7},"sliders":{"c":{"min":1e-9,"max":1e-6,"log":true}}},
    {"id":"G2","type":"gnd","pins":[[10,4]]}],
    "wires":[],"labels":[{"name":"OUT","at":[10,0]}],"probes":[{"label":"OUT","kind":"v","at":[10,0]}]}"#;

/// A resistor with a slider range is a live control with a log slider; a capacitor's slider stays frozen.
#[test]
fn a_resistor_slider_is_live_and_a_capacitor_slider_is_frozen() {
    let c = bs_engine::load(RC_SLIDER).unwrap();
    let x = to_faust(&c, &FaustOpts { srs: vec![48_000.0], ..Default::default() }).unwrap();
    assert_eq!(x.method, "dk");
    assert!(x.text.contains("hslider(\"R1 [unit:ohm] [scale:log]\", 1.0e3, 1.0e2, 1.0e5,"), "{}", x.text);
    assert!(x.notes.iter().any(|n| n.message.contains("C1.c is frozen")), "{:?}", x.notes);
    let m = x.dk.unwrap();
    let checks = against_ac_controls(&c, &m, 0).unwrap();
    assert_eq!(checks.len(), 1);
    assert!(checks[0].1 < 1e-9, "{checks:?}");
    assert!(checks[0].2.contains("100, 562.34, 3162.3, 17783, 100000"), "{}", checks[0].2);
}

/// `controls` picks the live controls: none gives back the sos method, a name that is not a control is refused.
#[test]
fn the_controls_option_chooses_the_live_controls() {
    let c = example("audio/baxandall-bass-treble-tone-control-op-amp.bsc");
    let x = to_faust(&c, &FaustOpts { controls: Some(Vec::new()), ..Default::default() }).unwrap();
    assert_eq!(x.method, "sos");
    let x = to_faust(&c, &FaustOpts { controls: Some(vec!["P2".into()]), ..Default::default() }).unwrap();
    assert_eq!(x.method, "dk");
    assert_eq!(x.dk.as_ref().unwrap().controls.len(), 1);
    assert!(x.notes.iter().any(|n| n.message.contains("P1.pos is frozen")), "{:?}", x.notes);
    let e = to_faust(&c, &FaustOpts { controls: Some(vec!["C1".into()]), ..Default::default() }).unwrap_err();
    assert!(e[0].message.contains("not a control"), "{e:?}");
    let e = to_faust(&bs_engine::load(RC_SLIDER).unwrap(), &FaustOpts { controls: Some(vec!["C1".into()]), ..Default::default() }).unwrap_err();
    assert!(e[0].message.contains("cannot be a live control"), "{e:?}");
}


const BIASED_DIODE: &str = r#"{"bsc":1,"name":"Diode biased through a pot","parts":[
    {"id":"V1","type":"vsin","pins":[[0,0],[0,4]],"p":{"amp":0.2,"freq":1000}},{"id":"G1","type":"gnd","pins":[[0,4]]},
    {"id":"R3","type":"res","pins":[[0,0],[10,0]],"p":{"r":10000}},
    {"id":"D1","type":"diode","pins":[[10,0],[10,4]]},{"id":"G2","type":"gnd","pins":[[10,4]]},
    {"id":"V2","type":"vdc","pins":[[30,0],[30,4]],"p":{"v":5}},{"id":"G3","type":"gnd","pins":[[30,4]]},
    {"id":"P1","type":"pot","pins":[[30,0],[30,10],[25,5]],"p":{"r":100000,"pos":0.5}},{"id":"G4","type":"gnd","pins":[[30,10]]},
    {"id":"R2","type":"res","pins":[[25,5],[10,0]],"p":{"r":10000}}],
    "wires":[],"labels":[{"name":"OUT","at":[10,0]}],"probes":[{"label":"OUT","kind":"v","at":[10,0]}]}"#;

/// With nonlinear ports, a live pot that moves the bias: the model at the new position, plus the DC of the file's
/// position, is the model exported at the new position plus its own DC (the constant terms follow the pot).
#[test]
fn a_live_pot_that_moves_a_diode_bias_matches_the_circuit_exported_at_that_position() {
    let c = bs_engine::load(BIASED_DIODE).unwrap();
    let o = FaustOpts { method: Method::Dk, srs: vec![48_000.0], iters: 30, ..Default::default() };
    let x = to_faust(&c, &o).unwrap();
    assert!(x.notes.iter().any(|n| n.message.contains("shift the outputs' DC")), "{:?}", x.notes);
    let m = x.dk.unwrap();
    assert_eq!((m.controls.len(), m.nq), (1, 1));
    let mut c2 = c.clone();
    let i = c2.part_index("P1").unwrap();
    c2.parts[i].p.insert("pos".into(), serde_json::json!(0.25));
    let m2 = to_faust(&c2, &FaustOpts { controls: Some(Vec::new()), ..o }).unwrap().dk.unwrap();
    assert!((m.y_op[0] - m2.y_op[0]).abs() > 1e-3, "the pot moves the bias: {} and {}", m.y_op[0], m2.y_op[0]);
    let n = 960;
    let u = vec![(0..n).map(|k| 0.2 * (2.0 * std::f64::consts::PI * 1000.0 * k as f64 / 48_000.0).sin()).collect::<Vec<f64>>()];
    let y1 = m.run_at(0, &[0.25], &u);
    let y2 = m2.run(0, &u);
    let e2: f64 = (0..n).map(|k| (y1[0][k] + m.y_op[0] - y2[0][k] - m2.y_op[0]).powi(2)).sum();
    let r2: f64 = (0..n).map(|k| (y2[0][k] + m2.y_op[0]).powi(2)).sum();
    // two models solved separately: they agree to the Newton iteration's rounding
    assert!((e2 / r2).sqrt() < 1e-7, "relative RMS difference {:.2e}", (e2 / r2).sqrt());
}
