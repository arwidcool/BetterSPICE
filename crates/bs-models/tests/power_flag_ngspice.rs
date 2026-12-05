//! A power flag with a voltage exports as a voltage source to ground and gives the same operating point in ngspice.
use bs_engine::{analysis, export};

#[test]
fn a_5v_flag_exports_a_source_and_matches_ngspice() {
    // D59: without libngspice (a Linux box with no ngspice package) the comparison cannot run: a skip, not NG_DLL_MISSING
    bs_ngspice::require_ngspice!();
    let json = r#"{"bsc":1,"name":"t","power":[{"net":"VCC","at":[0,0],"v":5}],"parts":[
      {"id":"R1","type":"res","pins":[[0,0],[4,0]],"p":{"r":1000}},
      {"id":"R2","type":"res","pins":[[4,0],[8,0]],"p":{"r":1000}},
      {"id":"G1","type":"gnd","pins":[[8,0]]}],"wires":[],"labels":[{"name":"MID","at":[4,0]}]}"#;
    let c = bs_engine::load(json).unwrap();
    let op = analysis::op(&c).unwrap();
    let mid = c.net_at([4, 0]).unwrap();
    let ours = op.node_v[mid];
    assert!((ours - 2.5).abs() < 1e-9, "{ours}");
    let deck = export::to_spice_deck(&c, &[".tran 1u 10u"]);
    assert!(deck.lines().any(|l| l.to_ascii_uppercase().starts_with('V') && l.contains("DC") || l.to_ascii_uppercase().starts_with('V')), "{deck}");
    let name = export::spice_net_name(&c, mid);
    let ng = bs_ngspice::run_netlist(&deck, &["time", &format!("v({name})")]).unwrap_or_else(|e| panic!("{e:?}\n{deck}"));
    let last = *ng[1].1.last().unwrap();
    assert!((last - ours).abs() < 1e-6, "ngspice {last} engine {ours}\n{deck}");
}
