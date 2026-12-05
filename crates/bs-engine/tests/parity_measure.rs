//! W3G (audit item 1.6): the measurements of `measure.rs` against the shared vector file tests/fixtures/parity-measure.json,
//! which ui/tests/parity-measure.test.mjs reads for the UI copy (panels/measure/measure.ts). The waveforms have values known
//! in closed form; the file says how each was worked out.
use bs_engine::measure::{eval, Data, MeasureDef};
use bs_engine::types::{AcResult, AcSeries, Series, Waves};
use serde_json::Value;

fn nums(v: &Value) -> Vec<f64> {
    v.as_array().unwrap().iter().map(|x| x.as_f64().unwrap()).collect()
}

/// The verdict the limits give on the expected value (a limit on a value that does not exist fails).
fn verdict_of(v: Option<f64>, d: &MeasureDef) -> Option<bool> {
    if d.min.is_none() && d.max.is_none() {
        return None;
    }
    let Some(v) = v else { return Some(false) };
    Some(d.min.is_none_or(|m| v >= m) && d.max.is_none_or(|m| v <= m))
}

#[test]
fn every_measure_vector_gives_its_value_unit_and_verdict() {
    let path = format!("{}/../../tests/fixtures/parity-measure.json", env!("CARGO_MANIFEST_DIR"));
    let f: Value = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
    let cases = f["cases"].as_array().unwrap();
    assert!(cases.len() >= 8, "the vector file lost cases: {}", cases.len());
    let (mut bad, mut checked) = (vec![], 0);
    for c in cases {
        let name = c["name"].as_str().unwrap();
        let data = &c["data"];
        let waves;
        let ac;
        let d = if data["kind"] == "time" {
            let series = data["series"].as_array().unwrap().iter().map(|s| Series { name: s["name"].as_str().unwrap().into(), unit: s["unit"].as_str().unwrap().into(), values: nums(&s["values"]) }).collect();
            waves = Waves { t: nums(&data["x"]), series, x_name: "time".into(), diags: vec![] };
            Data::Waves(&waves)
        } else {
            let series = data["series"].as_array().unwrap().iter().map(|s| AcSeries { name: s["name"].as_str().unwrap().into(), mag_db: nums(&s["magDb"]), phase_deg: nums(&s["phaseDeg"]) }).collect();
            ac = AcResult { f: nums(&data["f"]), series, diags: vec![] };
            Data::Ac(&ac)
        };
        for e in c["defs"].as_array().unwrap() {
            let def: MeasureDef = serde_json::from_value(e["def"].clone()).unwrap();
            let (want, tol) = (e["value"].as_f64(), e["tol"].as_f64().unwrap());
            let r = eval(&def, &d);
            checked += 1;
            let ok = match (want, r.value) {
                (None, None) => true,
                (Some(w), Some(g)) => (g - w).abs() <= if w == 0.0 { tol } else { tol * w.abs() },
                _ => false,
            };
            if !ok {
                bad.push(format!("{name} / {}: want {want:?}, measure.rs {:?} {}", def.name, r.value, r.note.clone().unwrap_or_default()));
            }
            if let Some(u) = e["unit"].as_str() {
                if r.unit != u {
                    bad.push(format!("{name} / {}: unit {:?}, want {u:?}", def.name, r.unit));
                }
            }
            if r.pass != verdict_of(want, &def) {
                bad.push(format!("{name} / {}: verdict {:?}, want {:?}", def.name, r.pass, verdict_of(want, &def)));
            }
            if r.value.is_none() && r.note.is_none() {
                bad.push(format!("{name} / {}: no value and no note", def.name));
            }
        }
    }
    assert!(checked >= 60, "only {checked} definitions");
    assert!(bad.is_empty(), "{} of {checked} definitions differ:\n{}", bad.len(), bad.join("\n"));
}
