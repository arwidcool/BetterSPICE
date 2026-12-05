//! PSpice `E/G ... TABLE {expr} (x1,y1) (x2,y2)` must read exactly in Simulate. ngspice rounds the corners of a native
//! TABLE over about 10 % of the adjacent segment, ends included: `{V(a)*2}` over (0,0) (10,10) at V(a) = 10 mV gave
//! 0.2601 instead of 0.02 (CNY17 optocouplers: CTR 33,900 % instead of 59 %; 518 catalog entries have a two-point
//! table). ngcompat rewrites the table as a clamped `pwl()` in a VALUE expression, which ngspice evaluates exactly, for
//! the raw run as well as the converted one (model audit 2026-10-31, agent E).

fn v_out(lib: &str, model: &str, vin: f64) -> (f64, String) {
    let dir = std::env::temp_dir().join(format!("bs-tbl-{}-{}", model, std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("t.lib"), lib).unwrap();
    let json = format!(
        r#"{{"bsc":1,"name":"tbl","parts":[
      {{"id":"V1","type":"vdc","pins":[[0,0],[0,4]],"p":{{"v":{vin}}}}},
      {{"id":"U1","type":"subckt","pins":[[0,0],[4,0]],"p":{{"model":"{model}","lib":"t.lib","pinout":"a:l o:r"}}}},
      {{"id":"R1","type":"res","pins":[[4,0],[4,4]],"p":{{"r":1}}}},
      {{"id":"G","type":"gnd","pins":[[0,4]]}},
      {{"id":"G2","type":"gnd","pins":[[4,4]]}}],"wires":[],"labels":[{{"name":"OUT","at":[4,0]}}]}}"#
    );
    let r = bs_models::accurate::simulate_accurate(&json, "op", &serde_json::json!({}), &dir).unwrap_or_else(|e| panic!("{model}: {e:?}"));
    let w: bs_ngspice::NgWaves = serde_json::from_value(r["waves"].clone()).unwrap();
    let v = w.get("V(OUT)").unwrap_or_else(|| panic!("no V(OUT): {r}")).values[0];
    let _ = std::fs::remove_dir_all(&dir);
    (v, r["diags"].to_string())
}

#[test]
fn two_point_table_is_exact() {
    bs_ngspice::require_ngspice!();
    // G drives 1 A per volt of table output into the 1 ohm load: V(OUT) = table(2 * V(a)), with a subcircuit parameter
    let lib = ".subckt TBL2 a o params: k=2\nG1 0 o TABLE {V(a)*k} (0,0) (10,10)\n.ends\n";
    let (v, diags) = v_out(lib, "TBL2", 0.01);
    assert!((v - 0.02).abs() < 1e-6, "two-point table: {v} (ngspice's own TABLE gives 0.2601)");
    assert!(!diags.contains("conversion"), "the raw run should read the table exactly: {diags}");
    // clamped at the ends like PSpice
    let (v, _) = v_out(lib, "TBL2", 7.0);
    assert!((v - 10.0).abs() < 1e-6, "clamp: {v}");
}

#[test]
fn three_point_table_is_exact() {
    bs_ngspice::require_ngspice!();
    // three collinear points are smoothed the same way (0.1352 instead of 0.02) and are rewritten; a curved table
    // ((-1,0) (0,0) (10,10): 0.036 instead of 0.02) keeps ngspice's rounding, which curved vendor tables need to converge
    let lib = ".subckt TBL3 a o\nE1 o 0 TABLE {V(a)*2} = ((0,0) (5,5) (10,10))\n.ends\n.subckt TBLK a o\nE1 o 0 TABLE {V(a)*2} (-1,0) (0,0) (10,10)\n.ends\n";
    let (v, _) = v_out(lib, "TBL3", 0.01);
    assert!((v - 0.02).abs() < 1e-6, "three-point table: {v}");
    let (v, _) = v_out(lib, "TBLK", 0.01);
    assert!(v > 0.025 && v < 0.05, "a curved table is left to ngspice: {v}");
}
