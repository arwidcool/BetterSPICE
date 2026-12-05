//! W3G (audit item 1.6): the source time functions of `devices/sources.rs` (`Wave::from_part`, `Wave::value`) against the
//! shared vector file tests/fixtures/parity-sources.json, which ui/tests/parity-sources.test.mjs reads for the UI copy
//! (engine/sourcewave.ts and the JS engine's sources). The expected values in the file are written from the ngspice
//! manual formulas and the defaults of docs/DEVICES.md, not by either copy.
use bs_engine::circuit::Part;
use bs_engine::devices::sources::Wave;

#[test]
fn every_source_vector_gives_its_value() {
    let path = format!("{}/../../tests/fixtures/parity-sources.json", env!("CARGO_MANIFEST_DIR"));
    let f: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
    let cases = f["cases"].as_array().unwrap();
    assert!(cases.len() >= 30, "the vector file lost cases: {}", cases.len());
    let (mut bad, mut checked) = (vec![], 0);
    for c in cases {
        let name = c["name"].as_str().unwrap();
        let part = Part {
            id: "V1".into(),
            kind: c["type"].as_str().unwrap().into(),
            variant: c["variant"].as_str().map(str::to_string),
            pins: vec![[0, 0], [0, 4]],
            nets: vec![1, 0],
            p: c["p"].as_object().unwrap().clone(),
        };
        let w = Wave::from_part(&part);
        let s = c["samples"].as_array().unwrap();
        let scale = s.iter().map(|q| q[1].as_f64().unwrap().abs()).fold(0.0, f64::max);
        for q in s {
            let (t, want) = (q[0].as_f64().unwrap(), q[1].as_f64().unwrap());
            let got = w.value(t);
            checked += 1;
            if !((got - want).abs() <= 1e-9 * scale + 1e-15) {
                bad.push(format!("{name}: t = {t:e}: want {want}, sources.rs {got}"));
            }
        }
    }
    assert!(checked >= 400, "only {checked} samples");
    assert!(bad.is_empty(), "{} of {checked} samples differ:\n{}", bad.len(), bad.join("\n"));
}
