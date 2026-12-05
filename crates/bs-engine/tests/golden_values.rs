//! IC2 (audit item 1.5): one golden file of value texts (tests/fixtures/values.json) read by this test and by
//! ui/tests/golden-values.test.mjs, so the engine's reader (params.rs parse_value, parse_rkm, part_value) and the UI's
//! (format.ts engineValue) read every text to the same number. The expected numbers are literals worked out by hand from
//! the ngspice manual, not computed by either parser. A text the engine refuses, or reads as inf or nan, is `null`.
use bs_engine::params::{parse_rkm, parse_value, part_value};

fn close(a: f64, b: f64, rel: f64) -> bool {
    a == b || (a - b).abs() <= rel * a.abs().max(b.abs())
}

#[test]
fn every_golden_value_text_reads_to_its_number() {
    let path = format!("{}/../../tests/fixtures/values.json", env!("CARGO_MANIFEST_DIR"));
    let t: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
    let rel = t["rel_tol"].as_f64().unwrap();
    let cases = t["cases"].as_array().unwrap();
    assert!(cases.len() >= 60, "the golden file lost cases: {}", cases.len());
    let mut bad = vec![];
    let mut checked = 0;
    for c in cases {
        let text = c["text"].as_str().unwrap();
        for (col, kind, key) in [("general", "vdc", "v"), ("res", "res", "r"), ("cap", "cap", "c"), ("ind", "ind", "l")] {
            let want = c[col].as_f64(); // null stays None
            assert!(want.is_some() || c[col].is_null(), "{text:?}: column {col} is neither a number nor null");
            let got = part_value(kind, key, text).filter(|v| v.is_finite());
            checked += 1;
            let ok = match (want, got) {
                (Some(w), Some(g)) => close(w, g, rel),
                (None, None) => true,
                _ => false,
            };
            if !ok {
                bad.push(format!("{text:?} as {col}: golden {want:?}, engine {got:?}"));
            }
        }
        // the two readers behind part_value, called directly
        let g = parse_value(text).filter(|v| v.is_finite());
        if g.is_some() != c["general"].is_number() || g.zip(c["general"].as_f64()).is_some_and(|(g, w)| !close(g, w, rel)) {
            bad.push(format!("{text:?} parse_value: golden {:?}, engine {g:?}", c["general"]));
        }
        for (col, resistor) in [("res", true), ("cap", false)] {
            let g = parse_rkm(text, resistor).filter(|v| v.is_finite());
            if g.is_some() != c[col].is_number() || g.zip(c[col].as_f64()).is_some_and(|(g, w)| !close(g, w, rel)) {
                bad.push(format!("{text:?} parse_rkm as {col}: golden {:?}, engine {g:?}", c[col]));
            }
        }
    }
    assert_eq!(checked, cases.len() * 4);
    assert!(bad.is_empty(), "{} differences:\n{}", bad.len(), bad.join("\n"));
}
