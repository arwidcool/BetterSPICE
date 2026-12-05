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
fn faust_against_rust(dir: &std::path::Path, f: &str, set: &[(&str, f64)], stop: f64, os: usize) -> Vec<(String, f64)> {
    let name = format!("{}-os{os}", f.rsplit('/').next().unwrap().replace(".bsc", ""));
    faust_against_rust_of(dir, &name, &example(f), &FaustOpts { method: Method::Dk, oversample: os, ..Default::default() }, set, stop)
}

/// [`faust_against_rust`] on a circuit given as it is, exported with `opts`.
fn faust_against_rust_of(dir: &std::path::Path, name: &str, c: &bs_engine::Circuit, opts: &FaustOpts, set: &[(&str, f64)], stop: f64) -> Vec<(String, f64)> {
    let sr = 48000.0;
    let x = to_faust(c, opts).unwrap();
    let m = x.dk.unwrap();
    let si = (0..m.sets.len()).position(|i| m.out_sr(i) == sr).unwrap();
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
        for (what, rel) in faust_against_rust(&dir, f, set, stop, 1) {
            eprintln!("{what} {set:?}: faust vs rust {rel:.2e}");
            assert!(rel < 1e-9, "{what} {set:?}: the program differs from the model by {rel:.2e}");
        }
    }
    let _ = std::fs::remove_dir_all(&dir);
}

/// Oversampled programs (the sub-steps, the interpolator and the decimator) against the model run in Rust through
/// the same filters, on the circuits with diodes, a transistor and live pots.
#[test]
fn the_oversampled_program_computes_what_the_model_computes() {
    if std::process::Command::new("faustprobe").arg("--version").output().is_err() {
        eprintln!("faustprobe is not on the PATH: skipped");
        return;
    }
    let dir = std::env::temp_dir().join(format!("bs-faust-os-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let runs: [(&str, &[(&str, f64)], f64, usize); 4] = [
        ("audio/overdrive-diode-clipping-stage.bsc", &[], 0.01, 4),
        ("audio/diode-soft-limiter.bsc", &[], 0.004, 2),
        ("audio/jfet-guitar-input-buffer.bsc", &[], 0.01, 3),
        ("audio/baxandall-bass-treble-tone-control-op-amp.bsc", &[("P1", 0.2), ("P2", 0.9)], 0.01, 2),
    ];
    for (f, set, stop, os) in runs {
        for (what, rel) in faust_against_rust(&dir, f, set, stop, os) {
            eprintln!("{what} {set:?}: faust vs rust {rel:.2e}");
            assert!(rel < 1e-9, "{what} {set:?}: the program differs from the model by {rel:.2e}");
        }
    }
    let _ = std::fs::remove_dir_all(&dir);
}

/// The oversampling filter: symmetric, `OS_TAPS * K + 1` taps, each polyphase branch summing to 1/K, flat to 0.41 of
/// the output rate (within 0.005 dB) and at least 65 dB down from 0.59 of it to the high rate's Nyquist frequency.
#[test]
fn the_oversampling_filter_is_flat_then_65_db_down() {
    use bs_engine::export_faust::dk::{os_filter, OS_TAPS};
    for k in [2usize, 3, 4, 8] {
        let h = os_filter(k);
        assert_eq!(h.len(), OS_TAPS * k + 1);
        for i in 0..h.len() {
            assert!((h[i] - h[h.len() - 1 - i]).abs() < 1e-17, "K {k}: not symmetric at {i}");
        }
        for r in 0..k {
            let s: f64 = h.iter().skip(r).step_by(k).sum();
            assert!((s - 1.0 / k as f64).abs() < 1e-15, "K {k}: branch {r} sums to {s}");
        }
        // |H| at f, as a fraction of the output rate
        let mag = |f: f64| {
            let w = 2.0 * std::f64::consts::PI * f / k as f64;
            let (re, im) = h.iter().enumerate().fold((0.0, 0.0), |(a, b), (i, v)| (a + v * (w * i as f64).cos(), b - v * (w * i as f64).sin()));
            (re * re + im * im).sqrt()
        };
        let ripple = (0..=400).map(|i| (20.0 * mag(0.41 * i as f64 / 400.0).log10()).abs()).fold(0.0, f64::max);
        let stop = (0..=2000).map(|i| 20.0 * mag(0.59 + (k as f64 / 2.0 - 0.59) * i as f64 / 2000.0).log10()).fold(f64::MIN, f64::max);
        eprintln!("K {k}: passband ripple {ripple:.4} dB, stopband {stop:.1} dB");
        assert!(ripple < 5e-3, "K {k}: {ripple:.4} dB of ripple below 0.41 of the rate");
        assert!(stop < -65.0, "K {k}: {stop:.1} dB above 0.59 of the rate");
    }
}

/// Oversampling removes the aliases of a clipper. The overdrive stage driven hard by a 7.01 kHz tone at 48 kHz: the
/// output is periodic over 4800 samples, so a rectangular DFT splits it exactly into the harmonics below Nyquist and
/// the rest, the aliases of the harmonics above it. They fall by about 10 dB for each doubling of the oversampling
/// (measured: -16.4, -25.9, -35.2, -39.5 and -51.4 dB at 1, 2, 4, 8 and 16; -39.0, -50.2 and -70.6 dB at 4, 8 and 16
/// with 30 Newton iterations, as a hard clipper's harmonics fall slowly).
#[test]
fn oversampling_removes_the_aliases_of_a_clipper() {
    let c = example("audio/overdrive-diode-clipping-stage.bsc");
    let (sr, n, f) = (48_000.0, 4800usize, 7010.0);
    let alias = |os: usize| -> f64 {
        let m = to_faust(&c, &FaustOpts { method: Method::Dk, srs: vec![sr], oversample: os, ..Default::default() }).unwrap().dk.unwrap();
        let u = vec![(0..3 * n).map(|k| 0.6 * (2.0 * std::f64::consts::PI * f * k as f64 / sr).sin()).collect::<Vec<f64>>()];
        let y = &m.run(0, &u)[0][2 * n..];
        let mean = y.iter().sum::<f64>() / n as f64;
        let total: f64 = y.iter().map(|v| (v - mean) * (v - mean)).sum::<f64>();
        // the harmonics below Nyquist: bins 701, 1402 and 2103 of 4800
        let harm: f64 = (1..=3)
            .map(|h| {
                let bin = 701.0 * h as f64;
                let (mut a, mut b) = (0.0, 0.0);
                for (k, v) in y.iter().enumerate() {
                    let t = 2.0 * std::f64::consts::PI * bin * k as f64 / n as f64;
                    a += (v - mean) * t.cos();
                    b += (v - mean) * t.sin();
                }
                2.0 * (a * a + b * b) / n as f64
            })
            .sum();
        10.0 * ((total - harm).max(1e-300) / total).log10()
    };
    let (a1, a2, a4) = (alias(1), alias(2), alias(4));
    eprintln!("aliases: {a1:.1} dB without oversampling, {a2:.1} dB by 2, {a4:.1} dB by 4");
    assert!(a1 > -30.0, "the test tone must clip hard: {a1:.1} dB");
    assert!(a2 < a1 - 6.0 && a4 < a2 - 6.0, "{a1:.1} dB, {a2:.1} dB, {a4:.1} dB");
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

/// The op-amp examples driven at 3 V peak, into clipping: a gain of 11 asks for 33 V, the rails stop the output
/// just below ±13.5 V (±15 V less 1.5 V of headroom, less the drop in the output resistance and the soft knee) or ±9.8 V (real ±12 V supplies, 100 Ω into 2 kΩ).
fn clipping_opamps() -> [(&'static str, bs_engine::Circuit, f64); 2] {
    let at3 = |rel: &str, from: &str| {
        let p = format!("{}/../../examples/{rel}", env!("CARGO_MANIFEST_DIR"));
        let t = std::fs::read_to_string(p).unwrap();
        assert!(t.contains(from), "{rel}");
        bs_engine::load(&t.replace(from, "\"amp\":3")).unwrap()
    };
    [
        ("non-inverting-amplifier", at3("op-amp-circuits/non-inverting-amplifier.bsc", "\"amp\":0.4"), 13.5),
        ("opamp-with-real-supplies", at3("op-amp-circuits/opamp-with-real-supplies.bsc", "\"amp\":1.2"), 9.8),
    ]
}

/// With `opamps: rails` the op-amp keeps its rail clipping: the model follows the transient analysis of a clipping
/// amplifier and its peak is the rail. Linearized, the same export misses the clipping by the whole signal.
#[test]
fn rail_clipping_op_amps_follow_the_transient_and_linearized_ones_do_not() {
    for (name, c, rail) in clipping_opamps() {
        let opts = |rails| FaustOpts { method: Method::Dk, srs: vec![48_000.0], opamp_rails: rails, ..Default::default() };
        let m = to_faust(&c, &opts(true)).unwrap().dk.unwrap();
        assert_eq!(m.ports.len(), 1, "{name}");
        let r = against_tran(&c, &m, 0, 0.01).unwrap();
        assert!(r[0].1 < 1e-2, "{name} rails: {r:?}");
        let w = Wave::from_part(c.part(&m.inputs[0]).unwrap());
        let u = vec![(0..480).map(|k| w.value(k as f64 / 48_000.0) - m.u_op[0]).collect::<Vec<f64>>()];
        let peak = m.run(0, &u)[0].iter().fold(0.0f64, |a, v| a.max(v.abs()));
        eprintln!("{name}: peak {peak:.3} V");
        assert!(peak < rail && peak > rail - 0.5, "{name}: peak {peak} V, rail {rail} V");
        let lin = to_faust(&c, &opts(false)).unwrap().dk.unwrap();
        let r = against_tran(&c, &lin, 0, 0.01).unwrap();
        assert!(r[0].1 > 0.5, "{name} linearized: {r:?}");
    }
}

/// The program with rail-clipping op-amps against the model run in Rust, at 1× and oversampled 2×.
#[test]
fn the_rail_clipping_program_computes_what_the_model_computes() {
    if std::process::Command::new("faustprobe").arg("--version").output().is_err() {
        eprintln!("faustprobe is not on the PATH: skipped");
        return;
    }
    let dir = std::env::temp_dir().join(format!("bs-faust-rails-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    for (name, c, _) in clipping_opamps() {
        for os in [1, 2] {
            let opts = FaustOpts { method: Method::Dk, oversample: os, opamp_rails: true, ..Default::default() };
            for (what, rel) in faust_against_rust_of(&dir, &format!("{name}-rails-os{os}"), &c, &opts, &[], 0.01) {
                eprintln!("{what}: faust vs rust {rel:.2e}");
                assert!(rel < 1e-9, "{what}: the program differs from the model by {rel:.2e}");
            }
        }
    }
    let _ = std::fs::remove_dir_all(&dir);
}

/// The Wright omega function of the `omega` solver: w + ln w = x to rounding, from deep below 0 (where w = e^x) to
/// far above (where w is about x - ln x).
#[test]
fn omega_solves_w_plus_log_w_equals_x() {
    use bs_engine::export_faust::dk::omega;
    for i in 0..=2000 {
        let x = -60.0 + 0.4 * i as f64;
        let w = omega(x);
        if x < -37.0 {
            assert!((w / x.exp() - 1.0).abs() < 1e-15, "x {x}: {w} against e^x {}", x.exp());
        } else {
            assert!((w + w.ln() - x).abs() <= 4e-15 * x.abs().max(1.0), "x {x}: w {w}, w + ln w - x = {:.1e}", w + w.ln() - x);
        }
    }
}

/// The `table` and `omega` solvers on the diode circuits: as close to the transient as Newton, with fewer Newton steps
/// (none for omega on one diode or a pair, one after the table).
#[test]
fn the_table_and_omega_solvers_follow_the_transient_like_newton() {
    use bs_engine::export_faust::PortSolver;
    for (f, stop) in [("audio/diode-soft-limiter.bsc", 0.004), ("audio/overdrive-diode-clipping-stage.bsc", 0.01)] {
        let c = example(f);
        let opts = |solver| FaustOpts { method: Method::Dk, srs: vec![48_000.0], solver, ..Default::default() };
        let newton = to_faust(&c, &opts(PortSolver::Newton)).unwrap().dk.unwrap();
        let rn = against_tran(&c, &newton, 0, stop).unwrap()[0].1;
        for (solver, iters) in [(PortSolver::Omega, 0), (PortSolver::Table, 1)] {
            let m = to_faust(&c, &opts(solver)).unwrap().dk.unwrap();
            assert_eq!(m.iters, iters, "{f} {solver:?}");
            assert!(m.iters < newton.iters);
            let r = against_tran(&c, &m, 0, stop).unwrap()[0].1;
            assert!((r - rn).abs() < 1e-4 * rn.max(1e-3), "{f} {solver:?}: {r:.3e} against Newton's {rn:.3e}");
        }
    }
}

/// What each solver takes: the table one port voltage that the live controls leave alone, omega one diode port (its
/// resistance may follow a slider). Elsewhere the export says why and names the solvers that apply.
#[test]
fn the_table_and_omega_solvers_take_one_port_and_say_why_not() {
    use bs_engine::export_faust::PortSolver;
    let opts = |solver| FaustOpts { method: Method::Dk, srs: vec![48_000.0], solver, ..Default::default() };
    let msg = |c: &bs_engine::Circuit, s| to_faust(c, &opts(s)).err().map(|d| d[0].message.clone()).unwrap_or_default();
    let two = example("op-amp-circuits/guitar-overdrive-diode-clipper-in-feedback-loop.bsc");
    assert!(msg(&two, PortSolver::Table).contains("one port voltage, and this circuit has 2"), "{}", msg(&two, PortSolver::Table));
    assert!(msg(&two, PortSolver::Omega).contains("D1 (diode), D2 (diode)"), "{}", msg(&two, PortSolver::Omega));
    let jfet = example("audio/jfet-guitar-input-buffer.bsc");
    assert!(msg(&jfet, PortSolver::Omega).contains("Q1 (jfet)"));
    // the pot moves the diode's bias and the resistance it sees: no table, but omega follows the slider
    let c = bs_engine::load(BIASED_DIODE).unwrap();
    assert!(msg(&c, PortSolver::Table).contains("a slider here changes the resistance the port sees"), "{}", msg(&c, PortSolver::Table));
    let m = to_faust(&c, &opts(PortSolver::Omega)).unwrap().dk.unwrap();
    let mut c2 = c.clone();
    let i = c2.part_index("P1").unwrap();
    c2.parts[i].p.insert("pos".into(), serde_json::json!(0.25));
    let m2 = to_faust(&c2, &FaustOpts { controls: Some(Vec::new()), iters: 30, ..opts(PortSolver::Newton) }).unwrap().dk.unwrap();
    let n = 960;
    let u = vec![(0..n).map(|k| 0.2 * (2.0 * std::f64::consts::PI * 1000.0 * k as f64 / 48_000.0).sin()).collect::<Vec<f64>>()];
    let (y1, y2) = (m.run_at(0, &[0.25], &u), m2.run(0, &u));
    let e2: f64 = (0..n).map(|k| (y1[0][k] + m.y_op[0] - y2[0][k] - m2.y_op[0]).powi(2)).sum();
    let r2: f64 = (0..n).map(|k| (y2[0][k] + m2.y_op[0]).powi(2)).sum();
    assert!((e2 / r2).sqrt() < 1e-6, "omega at the pot's other position: {:.2e}", (e2 / r2).sqrt());
}

/// The programs of the table and omega solvers against the model run in Rust: the table read and the omega function
/// compute the same numbers in Faust (with an oversampled one and rail-clipping op-amps through the table).
#[test]
fn the_table_and_omega_programs_compute_what_the_model_computes() {
    use bs_engine::export_faust::PortSolver;
    if std::process::Command::new("faustprobe").arg("--version").output().is_err() {
        eprintln!("faustprobe is not on the PATH: skipped");
        return;
    }
    let dir = std::env::temp_dir().join(format!("bs-faust-solvers-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let mut runs: Vec<(String, bs_engine::Circuit, FaustOpts, f64)> = Vec::new();
    for (f, stop) in [("audio/diode-soft-limiter.bsc", 0.004), ("audio/overdrive-diode-clipping-stage.bsc", 0.01)] {
        for (solver, os) in [(PortSolver::Omega, 1), (PortSolver::Table, 1), (PortSolver::Omega, 2)] {
            let name = format!("{}-{solver:?}-os{os}", f.rsplit('/').next().unwrap().replace(".bsc", ""));
            runs.push((name, example(f), FaustOpts { method: Method::Dk, solver, oversample: os, ..Default::default() }, stop));
        }
    }
    let (name, c, _) = clipping_opamps().into_iter().next().unwrap();
    runs.push((format!("{name}-rails-table"), c, FaustOpts { method: Method::Dk, opamp_rails: true, solver: PortSolver::Table, ..Default::default() }, 0.01));
    for (name, c, opts, stop) in runs {
        for (what, rel) in faust_against_rust_of(&dir, &name, &c, &opts, &[], stop) {
            eprintln!("{what}: faust vs rust {rel:.2e}");
            assert!(rel < 1e-9, "{what}: the program differs from the model by {rel:.2e}");
        }
    }
    let _ = std::fs::remove_dir_all(&dir);
}

/// The `wdf` program rendered by `faustprobe --double` against [`bs_engine::export_faust::wdf::WdfModel::run_at`].
fn faust_against_rust_wdf(dir: &std::path::Path, name: &str, c: &bs_engine::Circuit, set: &[(&str, f64)], stop: f64) -> Vec<(String, f64)> {
    let sr = 48000.0;
    let x = to_faust(c, &FaustOpts { method: Method::Wdf, ..Default::default() }).unwrap();
    let m = x.wdf.unwrap();
    let n = (stop * sr) as usize;
    let w = Wave::from_part(c.part(&m.inputs[0]).unwrap());
    let u = vec![(0..n).map(|k| (w.value(k as f64 / sr) as f32) as f64).collect::<Vec<f64>>()];
    let theta: Vec<f64> = m.controls.iter().map(|k| set.iter().find(|s| s.0 == k.part).map_or(k.value, |s| s.1)).collect();
    let y = m.run_at(sr, &theta, &u);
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
    (0..m.outputs.len())
        .map(|o| {
            let r2: f64 = y[o].iter().map(|v| v * v).sum::<f64>() / n as f64;
            let e2: f64 = (0..n).map(|k| (rows[k][o] - y[o][k]).powi(2)).sum::<f64>() / n as f64;
            (format!("{name} V({})", m.outputs[o]), e2.sqrt() / r2.sqrt().max(1e-12))
        })
        .collect()
}

/// Relative RMS difference of two sets of outputs.
fn rel_rms(a: &[Vec<f64>], b: &[Vec<f64>]) -> f64 {
    let e2: f64 = a.iter().flatten().zip(b.iter().flatten()).map(|(x, y)| (x - y) * (x - y)).sum();
    let r2: f64 = b.iter().flatten().map(|y| y * y).sum();
    (e2 / r2.max(1e-300)).sqrt()
}

/// A linear wave digital filter is the trapezoidal rule, like the dk model: the two agree to rounding and the 1e-12 S
/// of a probe, on RC, LC, pot and probe circuits, with the live controls at their file values and moved.
#[test]
fn the_wdf_of_a_linear_circuit_is_the_dk_model() {
    let runs: [(&str, &[(&str, f64)]); 6] = [
        ("filters/rc-high-pass.bsc", &[]),
        ("filters/rc-phase-shift-network-three-section-180-degrees-at-650hz.bsc", &[]),
        ("audio/speaker-crossover-lc-2way.bsc", &[]),
        ("audio/zobel-network-flattens-loudspeaker-impedance.bsc", &[]),
        ("audio/pot-dual-pan-control-mono-to-stereo.bsc", &[("P1", 0.2)]),
        ("audio/guitar-pickup-volume-tone-controls-resonance-sweep.bsc", &[("RT", 0.3), ("VR", 0.8)]),
    ];
    let sr = 48_000.0;
    for (f, set) in runs {
        let c = example(f);
        let w = to_faust(&c, &FaustOpts { method: Method::Wdf, ..Default::default() }).unwrap().wdf.unwrap();
        let d = to_faust(&c, &FaustOpts { method: Method::Dk, srs: vec![sr], ..Default::default() }).unwrap().dk.unwrap();
        assert_eq!(w.controls.len(), d.controls.len(), "{f}");
        let src = Wave::from_part(c.part(&w.inputs[0]).unwrap());
        let u = vec![(0..2400).map(|k| src.value(k as f64 / sr)).collect::<Vec<f64>>()];
        let e = rel_rms(&w.run(sr, &u), &d.run(0, &u));
        assert!(e < 1e-6, "{f}: wdf against dk {e:.2e}");
        if !set.is_empty() {
            let theta: Vec<f64> = w.controls.iter().map(|k| set.iter().find(|s| s.0 == k.part).map_or(k.value, |s| s.1)).collect();
            let e = rel_rms(&w.run_at(sr, &theta, &u), &d.run_at(0, &theta, &u));
            assert!(e < 1e-6, "{f} {set:?}: wdf against dk {e:.2e}");
        }
    }
}

/// The diode root solves the same equation as the dk model: the limiter (two diodes both ways, no state) and the
/// filtered half-wave rectifier (one diode, a capacitor) agree with the dk model run to convergence.
#[test]
fn the_wdf_diode_root_is_the_converged_dk_model() {
    let sr = 48_000.0;
    for (f, tol) in [("audio/diode-soft-limiter.bsc", 1e-6), ("diode-circuits/half-wave-rectifier-filtered.bsc", 1e-6)] {
        let c = example(f);
        let w = to_faust(&c, &FaustOpts { method: Method::Wdf, ..Default::default() }).unwrap().wdf.unwrap();
        let d = to_faust(&c, &FaustOpts { method: Method::Dk, srs: vec![sr], iters: 40, ..Default::default() }).unwrap().dk.unwrap();
        let src = Wave::from_part(c.part(&w.inputs[0]).unwrap());
        let u = vec![(0..4800).map(|k| src.value(k as f64 / sr)).collect::<Vec<f64>>()];
        let e = rel_rms(&w.run(sr, &u), &d.run(0, &u));
        assert!(e < tol, "{f}: wdf against the converged dk model {e:.2e}");
    }
}

const BRIDGE: &str = r#"{"bsc":1,"name":"Wheatstone bridge","parts":[
    {"id":"V1","type":"vsin","pins":[[0,0],[0,20]],"p":{"amp":1,"freq":1000}},{"id":"G1","type":"gnd","pins":[[0,20]]},
    {"id":"R1","type":"res","pins":[[0,0],[10,0]],"p":{"r":1000}},{"id":"R2","type":"res","pins":[[0,0],[10,10]],"p":{"r":2000}},
    {"id":"R3","type":"res","pins":[[10,0],[20,0]],"p":{"r":3000}},{"id":"G2","type":"gnd","pins":[[20,0]]},
    {"id":"R4","type":"res","pins":[[10,10],[20,10]],"p":{"r":4000}},{"id":"G3","type":"gnd","pins":[[20,10]]},
    {"id":"C1","type":"cap","pins":[[10,0],[10,10]],"p":{"c":1e-7}}],
    "wires":[],"labels":[{"name":"OUT","at":[10,0]}],"probes":[{"label":"OUT","kind":"v","at":[10,0]}]}"#;

/// The wdf method takes series-parallel circuits at rest with one input source and at most one diode port, and says why
/// it refuses the others.
#[test]
fn the_wdf_method_says_why_not() {
    let msg = |f: &str| to_faust(&example(f), &FaustOpts { method: Method::Wdf, ..Default::default() }).err().map(|d| d[0].message.clone()).unwrap_or_default();
    assert!(msg("audio/overdrive-diode-clipping-stage.bsc").contains("U1 (opamp)"), "{}", msg("audio/overdrive-diode-clipping-stage.bsc"));
    assert!(msg("audio/class-ab-complementary-emitter-follower-diode-bias.bsc").contains("Q1 (npn)"), "{}", msg("audio/class-ab-complementary-emitter-follower-diode-bias.bsc"));
    // a bridge is not series-parallel
    let c = bs_engine::load(BRIDGE).unwrap();
    let m = to_faust(&c, &FaustOpts { method: Method::Wdf, ..Default::default() }).err().map(|d| d[0].message.clone()).unwrap_or_default();
    assert!(m.contains("not series-parallel"), "{m}");
    assert!(to_faust(&c, &FaustOpts { method: Method::Dk, ..Default::default() }).is_ok());
    // a DC operating point
    let biased = bs_engine::load(BIASED_DIODE).unwrap();
    let m = to_faust(&biased, &FaustOpts { method: Method::Wdf, ..Default::default() }).err().map(|d| d[0].message.clone()).unwrap_or_default();
    assert!(m.contains("V2") || m.contains("DC operating point"), "{m}");
}

/// The wdf programs against their model run in Rust: the tree of wdmodels.lib, the diode root, the probes, the output
/// routing and the sliders compute the same numbers.
#[test]
fn the_wdf_program_computes_what_the_model_computes() {
    if std::process::Command::new("faustprobe").arg("--version").output().is_err() {
        eprintln!("faustprobe is not on the PATH: skipped");
        return;
    }
    let dir = std::env::temp_dir().join(format!("bs-faust-wdf-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let runs: [(&str, &[(&str, f64)], f64); 6] = [
        ("audio/diode-soft-limiter.bsc", &[], 0.004),
        ("diode-circuits/half-wave-rectifier-filtered.bsc", &[], 0.02),
        ("filters/rc-phase-shift-network-three-section-180-degrees-at-650hz.bsc", &[], 0.01),
        ("audio/speaker-crossover-lc-2way.bsc", &[], 0.01),
        ("audio/pot-dual-pan-control-mono-to-stereo.bsc", &[("P1", 0.2)], 0.01),
        ("audio/guitar-pickup-volume-tone-controls-resonance-sweep.bsc", &[("RT", 0.3), ("VR", 0.8)], 0.01),
    ];
    for (f, set, stop) in runs {
        let name = format!("wdf-{}", f.rsplit('/').next().unwrap().replace(".bsc", ""));
        for (what, rel) in faust_against_rust_wdf(&dir, &name, &example(f), set, stop) {
            eprintln!("{what} {set:?}: faust vs rust {rel:.2e}");
            assert!(rel < 1e-9, "{what} {set:?}: the program differs from the model by {rel:.2e}");
        }
    }
    let _ = std::fs::remove_dir_all(&dir);
}
