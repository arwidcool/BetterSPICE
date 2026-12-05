//! Pin currents of every core device type obey KCL at the nets they sit on (display currents match the solve).
mod common;
use bs_engine::*;

fn build(kind: &str, var: Option<&str>, n: usize, seed: usize, prm: &str) -> Result<Circuit, Vec<Diag>> {
    let mut labels = Vec::new();
    let mut ps = Vec::new();
    let mut x = 0;
    let add = |id: &str, ty: &str, pins: &[String], p: &str, variant: Option<&str>, labels: &mut Vec<String>, ps: &mut Vec<String>, x: &mut i32| {
        let mut pp = Vec::new();
        for pn in pins.iter() {
            *x += 1;
            let pt = [*x * 2, 0];
            pp.push(format!("[{},{}]", pt[0], pt[1]));
            labels.push(format!("{{\"name\":\"{}\",\"at\":[{},{}]}}", pn, pt[0], pt[1]));
            if pn == "0" {
                ps.push(format!("{{\"id\":\"G{}\",\"type\":\"gnd\",\"pins\":[[{},{}]]}}", *x, pt[0], pt[1]));
            }
        }
        let v = variant.map(|v| format!(",\"variant\":\"{v}\"")).unwrap_or_default();
        ps.push(format!("{{\"id\":\"{}\",\"type\":\"{}\",\"pins\":[{}],\"p\":{}{}}}", id, ty, pp.join(","), p, v));
    };
    let dev_pins: Vec<String> = (0..n).map(|k| format!("p{k}")).collect();
    add("U1", kind, &dev_pins, prm, var, &mut labels, &mut ps, &mut x);
    for k in 0..n {
        let hi = [5.0, 0.0, 2.5, 3.3][(k + seed) % 4];
        let lo = [0.0, 5.0, -1.0, 0.5][(k + seed) % 4];
        let per = 1e-4 * (1.0 + (k % 3) as f64);
        let p = format!("{{\"v1\":{lo},\"v2\":{hi},\"delay\":{},\"rise\":2e-5,\"fall\":2e-5,\"width\":{},\"period\":{}}}", 1e-5 * k as f64, per * 0.5, per * 1.3);
        add(&format!("V{k}"), "vpulse", &[format!("s{k}"), "0".into()], &p, None, &mut labels, &mut ps, &mut x);
        add(&format!("R{k}"), "res", &[format!("s{k}"), format!("p{k}")], "{\"r\":200}", None, &mut labels, &mut ps, &mut x);
    }
    let json = format!("{{\"bsc\":1,\"name\":\"t\",\"parts\":[{}],\"wires\":[],\"labels\":[{}]}}", ps.join(","), labels.join(","));
    load(&json)
}

fn kcl_worst(l: &Live) -> (f64, String) {
    let c = l.circuit();
    let f = l.frame();
    let mut worst = (0.0, String::new());
    for (n, net) in c.nets.iter().enumerate().skip(1) {
        let mut s = 0.0;
        let mut m = 0.0f64;
        for r in &net.pins {
            let i = f.pin_i[r.part][r.pin];
            s += i;
            m = m.max(i.abs());
        }
        let rel = s.abs() / (m + 1e-6);
        if s.abs() > 1e-7 && rel > worst.0 {
            worst = (rel, format!("net {} sum {:e} max {:e}", c.nets[n].name, s, m));
        }
    }
    worst
}

const FLOOR_KCL_RUNS: usize = 110;

#[test]
fn kcl_all_types() {
    let caps = devices::capabilities();
    let ext_kinds: Vec<&str> = devices::ext::capabilities().into_iter().map(|c| c.0).collect();
    let mut bad: Vec<String> = Vec::new();
    let mut runs = 0usize;
    for (kind, variants) in caps {
        if ext_kinds.contains(&kind) || ["ctrl", "fsm", "subckt", "probe", "label", "gnd"].contains(&kind) {
            continue;
        }
        let mut vs: Vec<Option<&str>> = vec![None];
        vs.extend(variants.iter().map(|v| Some(*v)));
        for var in vs {
            let (prm, forced) = match kind {
                "adc" => ("{\"bits\":4,\"fs\":1e5}", Some(7)),
                "dac" => ("{\"bits\":4}", Some(6)),
                _ => ("{}", None),
            };
            let n = if let Some(n) = forced {
                n
            } else {
                let Some(names) = params::pin_names(kind, var) else { continue };
                let counts = params::pin_counts(kind, var);
                counts.first().copied().unwrap_or(names.len())
            };
            if n == 0 {
                continue;
            }
            for seed in 0..2 {
                let Ok(c) = build(kind, var, n, seed, prm) else { continue };
                let Ok(mut l) = Live::new(&c) else { continue };
                runs += 1;
                let mut worst = (0.0, String::new());
                for _ in 0..60 {
                    let r = l.advance(1e-5, 1e5);
                    if r.stopped {
                        break;
                    }
                    let w = kcl_worst(&l);
                    if w.0 > worst.0 {
                        worst = (w.0, format!("{} at t={:e}", w.1, l.frame().t));
                    }
                }
                if worst.0 > 1e-2 {
                    bad.push(format!("{kind} {var:?} seed {seed}: {}", worst.1));
                    println!("KCL {kind} {var:?} seed {seed}: rel {:.3e}: {}", worst.0, worst.1);
                }
            }
        }
    }
    println!("{runs} live runs checked for KCL");
    // floor: devices that fail to build are skipped above; if most of them do, nothing was checked
    assert!(runs >= FLOOR_KCL_RUNS, "only {runs} live runs were checked");
    assert!(bad.is_empty(), "pin currents violate KCL at the pins: {bad:#?}");
}
