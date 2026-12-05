//! The Faust export's dk method (`bs_engine::export_faust::dk`): the DK model run in Rust follows the engine's transient
//! analysis on the audio examples (`bspice verify-faust`), the Faust program computes what the Rust model computes
//! (`faustprobe`, when it is on the PATH), and small cases with a known answer.

use bs_engine::devices::sources::Wave;
use bs_engine::export_faust::verify::{against_tran, verify, Spec};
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
    assert!(dk_checks >= 13, "only {dk_checks} dk outputs compared");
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

/// The Faust program of each example, rendered by `faustprobe --double`, against the DK model run in Rust on the same
/// input (skipped when `faustprobe` is not on the PATH).
#[test]
fn the_faust_program_computes_what_the_model_computes() {
    if std::process::Command::new("faustprobe").arg("--version").output().is_err() {
        eprintln!("faustprobe is not on the PATH: skipped");
        return;
    }
    let dir = std::env::temp_dir().join(format!("bs-faust-dk-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let sr = 48000.0;
    for &(f, stop) in TARGETS {
        let c = example(f);
        let x = to_faust(&c, &FaustOpts { method: Method::Dk, ..Default::default() }).unwrap();
        let m = x.dk.unwrap();
        let set = m.sets.iter().position(|s| s.sr == sr).unwrap();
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
        let y = m.run(set, &u);
        let name = f.rsplit('/').next().unwrap().replace(".bsc", "");
        let dsp = dir.join(format!("{name}.dsp"));
        std::fs::write(&dsp, &x.text).unwrap();
        let wav = dir.join(format!("{name}.wav"));
        write_wav(&wav, sr, &u);
        let npy = dir.join(format!("{name}.npy"));
        let out = std::process::Command::new("faustprobe")
            .args(["--double", "--sr", "48000", "-n", &n.to_string(), "--in"])
            .arg(format!("file:{}", wav.display()))
            .arg("--out")
            .arg(&npy)
            .arg(&dsp)
            .output()
            .unwrap();
        assert!(out.status.success(), "{name}: {}\n{}", String::from_utf8_lossy(&out.stderr), x.text);
        let rows = read_npy(&npy);
        assert_eq!(rows.len(), n, "{name}");
        for o in 0..m.outputs.len() {
            let r2: f64 = y[o].iter().map(|v| v * v).sum::<f64>() / n as f64;
            let e2: f64 = (0..n).map(|k| (rows[k][o] - y[o][k]).powi(2)).sum::<f64>() / n as f64;
            let rel = e2.sqrt() / r2.sqrt().max(1e-12);
            eprintln!("{name} V({}): faust vs rust {rel:.2e}", m.outputs[o]);
            assert!(rel < 1e-9, "{name} V({}): the program differs from the model by {rel:.2e}", m.outputs[o]);
        }
    }
    let _ = std::fs::remove_dir_all(&dir);
}

