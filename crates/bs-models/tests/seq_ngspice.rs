//! The engine's sequential parts (jkff, tff, dlatch, srlatch) against ngspice on the same pseudo-random stimulus: the
//! XSPICE primitives d_jkff, d_tff and d_dlatch, and the SR latch against two cross-coupled XSPICE d_nor gates (the
//! real gate pair). The outputs are compared between input changes, away from the edges.
//!
//! Left out where XSPICE has no defined answer: set and reset of a flip-flop active together (XSPICE: unknown, the
//! engine: both outputs high like a 74xx) and S and R of the NOR pair released in the same instant (equal-delay gates
//! oscillate in XSPICE, the engine settles reset).

use bs_engine::analysis;

const VDD: f64 = 5.0;
const GRID: f64 = 1e-6; // input changes at k * GRID + GRID / 2, clock edges at k * GRID
const STEPS: usize = 240;

struct Lcg(u64);
impl Lcg {
    fn bit(&mut self, p_one: f64) -> u8 {
        self.0 = self.0.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
        (((self.0 >> 33) as f64 / (1u64 << 31) as f64) < p_one) as u8
    }
}

/// One level per grid step: PWL points with 1 ns edges at k * GRID - GRID / 2 (+ `shift`).
fn pwl_points(levels: &[u8]) -> Vec<(f64, f64)> {
    pwl_shift(levels, 0.0)
}

fn pwl_shift(levels: &[u8], shift: f64) -> Vec<(f64, f64)> {
    let mut p = vec![(0.0, levels[0] as f64 * VDD)];
    for k in 1..levels.len() {
        if levels[k] != levels[k - 1] {
            let t = k as f64 * GRID - GRID / 2.0 + shift;
            p.push((t, levels[k - 1] as f64 * VDD));
            p.push((t + 1e-9, levels[k] as f64 * VDD));
        }
    }
    p
}

/// Clock: high in the first half of every other grid step (rising edges at even k * GRID).
fn clock_points() -> Vec<(f64, f64)> {
    let mut p = vec![(0.0, 0.0)];
    for k in (2..STEPS).step_by(2) {
        let t = k as f64 * GRID;
        p.extend([(t - 1e-9, 0.0), (t, VDD), (t + 0.4 * GRID, VDD), (t + 0.4 * GRID + 1e-9, 0.0)]);
    }
    p
}

fn spice_pwl(p: &[(f64, f64)]) -> String {
    p.iter().map(|(t, v)| format!("{t:e} {v}")).collect::<Vec<_>>().join(" ")
}

/// Our circuit: sources by name, parts as (id, type, nets). Each net is a label at the pin.
fn ours(srcs: &[(&str, Vec<(f64, f64)>)], parts: &[(&str, &str, &[&str])]) -> bs_engine::Circuit {
    let (mut ps, mut labels, mut x) = (vec![], vec![], 0);
    let mut pin = |net: &str, labels: &mut Vec<String>| {
        x += 2;
        if net != "0" {
            labels.push(format!(r#"{{"name":"{net}","at":[{x},0]}}"#));
        }
        (format!("[{x},0]"), net == "0", x)
    };
    for (net, p) in srcs {
        let a = pin(net, &mut labels);
        let b = pin("0", &mut labels);
        let pts: Vec<String> = p.iter().map(|(t, v)| format!("[{t:e},{v}]")).collect();
        ps.push(format!(r#"{{"id":"V{net}","type":"vpwl","pins":[{},{}],"p":{{"points":[{}]}}}}"#, a.0, b.0, pts.join(",")));
        ps.push(format!(r#"{{"id":"G{net}","type":"gnd","pins":[[{},0]]}}"#, b.2));
    }
    for (id, ty, nets) in parts {
        let pins: Vec<String> = nets.iter().map(|n| pin(n, &mut labels).0).collect();
        ps.push(format!(r#"{{"id":"{id}","type":"{ty}","pins":[{}]}}"#, pins.join(",")));
    }
    let json = format!(r#"{{"bsc":1,"name":"t","parts":[{}],"wires":[],"labels":[{}]}}"#, ps.join(","), labels.join(","));
    bs_engine::load(&json).unwrap_or_else(|d| panic!("{d:#?}"))
}

fn at(t: &[f64], y: &[f64], x: f64) -> f64 {
    let k = t.partition_point(|&s| s < x).clamp(1, t.len() - 1);
    y[k - 1] + (y[k] - y[k - 1]) * (x - t[k - 1]) / (t[k] - t[k - 1])
}

fn compare(srcs: Vec<(&str, Vec<(f64, f64)>)>, parts: &[(&str, &str, &[&str])], deck_parts: &str, outs: &[&str]) -> usize {
    let stop = STEPS as f64 * GRID;
    let c = ours(&srcs, parts);
    let w = analysis::tran(&c, stop, 2e-8).unwrap();
    let mut deck = String::from("* seq logic vs XSPICE\n");
    for (net, p) in &srcs {
        deck += &format!("V{net} {net} 0 PWL({})\n", spice_pwl(p));
    }
    deck += deck_parts;
    deck += ".model adc adc_bridge(in_low=2.5 in_high=2.5)\n.model dac dac_bridge(out_low=0 out_high=5)\n";
    deck += &format!(".tran 10n {stop:e} 0 20n\n.end\n");
    let mut vecs = vec!["time".to_string()];
    vecs.extend(outs.iter().map(|o| format!("v({o})")));
    let vr: Vec<&str> = vecs.iter().map(|s| s.as_str()).collect();
    let ng = bs_ngspice::run_netlist(&deck, &vr).unwrap_or_else(|e| panic!("{e:?}\n{deck}"));
    let nt = &ng[0].1;
    let mut checked = 0;
    for (j, o) in outs.iter().enumerate() {
        let ny = &ng[j + 1].1;
        let s = w.get(&format!("V({o})")).unwrap_or_else(|| panic!("no V({o})"));
        let mut changes = 0;
        for k in 2..STEPS {
            // just before the next input change, a quarter grid after the clock edge or input change
            let x = k as f64 * GRID + 0.45 * GRID;
            let (a, b) = (at(&w.t, &s.values, x) > VDD / 2.0, at(nt, ny, x) > VDD / 2.0);
            assert_eq!(a, b, "{o} at {x:e}: engine {a}, ngspice {b}");
            changes += (a != (at(&w.t, &s.values, x - GRID) > VDD / 2.0)) as usize;
            checked += 1;
        }
        assert!(changes > 10, "{o} changed only {changes} times: the stimulus does not exercise it");
    }
    checked
}

#[test]
fn flip_flops_and_latches_match_xspice() {
    bs_ngspice::require_ngspice!();
    let mut r = Lcg(0x5eed_1234);
    let lv = |r: &mut Lcg, p: f64| (0..STEPS).map(|_| r.bit(p)).collect::<Vec<u8>>();
    let (j, k, t, d, en) = (lv(&mut r, 0.5), lv(&mut r, 0.5), lv(&mut r, 0.5), lv(&mut r, 0.5), lv(&mut r, 0.4));
    // sparse asynchronous pulses, never set and reset together
    let mut set = lv(&mut r, 0.06);
    let mut rst = lv(&mut r, 0.06);
    for i in 0..STEPS {
        if set[i] == 1 && rst[i] == 1 {
            rst[i] = 0;
        }
        if i > 0 && (set[i] == 1 && rst[i - 1] == 1 || rst[i] == 1 && set[i - 1] == 1) {
            // one of them is released first: keep a gap step between the two
            set[i] = 0;
            rst[i] = 0;
        }
    }
    // SR latch: S = R = 1 allowed, but never both released in the same step
    let (mut s, mut rr) = (lv(&mut r, 0.35), lv(&mut r, 0.35));
    // start reset (the NOR pair has no defined power-up state)
    (s[0], rr[0]) = (0, 1);
    for i in 1..STEPS {
        if s[i - 1] == 1 && rr[i - 1] == 1 && s[i] == 0 && rr[i] == 0 {
            s[i] = 1;
        }
    }
    let n_forbidden = (0..STEPS).filter(|&i| s[i] == 1 && rr[i] == 1).count();
    assert!(n_forbidden > 10, "{n_forbidden}");
    let srcs = vec![
        ("clk", clock_points()),
        ("j", pwl_points(&j)),
        ("k", pwl_points(&k)),
        ("t", pwl_points(&t)),
        ("d", pwl_points(&d)),
        // the enable changes a quarter step after the data: no simultaneous D and EN edges
        ("en", pwl_shift(&en, 0.25 * GRID)),
        ("set", pwl_points(&set)),
        ("rst", pwl_points(&rst)),
        ("s", pwl_points(&s)),
        ("r", pwl_points(&rr)),
        ("lo", vec![(0.0, 0.0)]),
    ];
    let parts: &[(&str, &str, &[&str])] = &[
        ("U1", "jkff", &["j", "clk", "k", "set", "rst", "q1", "qn1"]),
        ("U2", "tff", &["t", "clk", "set", "rst", "q2", "qn2"]),
        ("U3", "dlatch", &["d", "en", "q3", "qn3"]),
        ("U4", "srlatch", &["s", "r", "q4", "qn4"]),
    ];
    let deck = "\
abr [clk j k t d en set rst s r lo] [dclk dj dk dt dd den dset drst ds dr dlo] adc
a1 dj dk dclk dset drst dq1 dqn1 jk
.model jk d_jkff(clk_delay=1e-8 set_delay=1e-8 reset_delay=1e-8 rise_delay=1e-12 fall_delay=1e-12)
a2 dt dclk dset drst dq2 dqn2 tf
.model tf d_tff(clk_delay=1e-8 set_delay=1e-8 reset_delay=1e-8 rise_delay=1e-12 fall_delay=1e-12)
a3 dd den dlo dlo dq3 dqn3 dl
.model dl d_dlatch(data_delay=1e-8 enable_delay=1e-8 set_delay=1e-8 reset_delay=1e-8 rise_delay=1e-12 fall_delay=1e-12)
a4 [dr dqn4] dq4 nr
a5 [ds dq4] dqn4 nr
.model nr d_nor(rise_delay=1e-8 fall_delay=1e-8)
adac [dq1 dqn1 dq2 dqn2 dq3 dqn3 dq4 dqn4] [q1 qn1 q2 qn2 q3 qn3 q4 qn4] dac
";
    let n = compare(srcs, parts, deck, &["q1", "qn1", "q2", "qn2", "q3", "qn3", "q4", "qn4"]);
    eprintln!("{n} samples agree");
}
