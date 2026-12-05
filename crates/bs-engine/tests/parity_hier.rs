//! W3G (audit item 1.6): flattening (`hier.rs`) and the netlister against the shared vector file
//! tests/fixtures/parity-hier.json, which ui/tests/parity-hier.test.mjs reads for the editor's copy (editor/flatten.ts and
//! engine/topology.ts). Each case is a hierarchical document and the nets docs/SYMBOLS.md "Connectivity rules" give it.
use bs_engine::circuit::{netlist, parse_file};
use std::collections::{BTreeMap, BTreeSet};

#[test]
fn every_hier_vector_gives_its_nets() {
    let path = format!("{}/../../tests/fixtures/parity-hier.json", env!("CARGO_MANIFEST_DIR"));
    let f: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
    let cases = f["cases"].as_array().unwrap();
    assert!(cases.len() >= 10, "the vector file lost cases: {}", cases.len());
    let strs = |v: &serde_json::Value| -> Vec<String> { v.as_array().unwrap().iter().map(|x| x.as_str().unwrap().to_string()).collect() };
    let mut bad = vec![];
    for c in cases {
        let name = c["name"].as_str().unwrap();
        let file = parse_file(&c["doc"].to_string()).unwrap_or_else(|d| panic!("{name}: {d:?}"));
        let cir = netlist(file);
        let ids: BTreeSet<String> = cir.parts.iter().filter(|p| p.kind != "gnd").map(|p| p.id.clone()).collect();
        let want_parts: BTreeSet<String> = strs(&c["parts"]).into_iter().collect();
        // parts a copy adds by itself (an isolation barrier, a power flag's source) have ids of their own: only the
        // expected ones must all be there and no other part of the document
        let missing: Vec<_> = want_parts.difference(&ids).collect();
        let doc_like: Vec<_> = ids.difference(&want_parts).filter(|id| !id.starts_with("PWR_") && !id.contains("ISO")).collect();
        if !missing.is_empty() || !doc_like.is_empty() {
            bad.push(format!("{name}: parts missing {missing:?}, not expected {doc_like:?}"));
        }
        let mut want_pins: BTreeSet<String> = strs(&c["ground"]).into_iter().collect();
        let mut want_nets: Vec<Vec<String>> = c["nets"].as_array().unwrap().iter().map(|g| {
            let mut v = strs(g);
            v.sort();
            want_pins.extend(v.iter().cloned());
            v
        }).collect();
        want_nets.sort();
        let (mut by, mut ground) = (BTreeMap::<usize, Vec<String>>::new(), vec![]);
        for net in &cir.nets {
            for pr in &net.pins {
                let key = format!("{}.{}", cir.parts[pr.part].id, pr.pin);
                if !want_pins.contains(&key) {
                    continue;
                }
                if net.id == 0 && cir.has_ground {
                    ground.push(key);
                } else {
                    by.entry(net.id).or_default().push(key);
                }
            }
        }
        // a pin that is on no net (an open pin) is a net of its own
        let seen: BTreeSet<String> = by.values().flatten().chain(ground.iter()).cloned().collect();
        let mut got: Vec<Vec<String>> = by.into_values().map(|mut v| { v.sort(); v }).collect();
        got.extend(want_pins.iter().filter(|k| !seen.contains(*k)).map(|k| vec![k.clone()]));
        got.sort();
        ground.sort();
        if got != want_nets {
            bad.push(format!("{name}: nets {got:?}, want {want_nets:?}"));
        }
        if ground != strs(&c["ground"]) {
            bad.push(format!("{name}: ground {ground:?}, want {:?}", strs(&c["ground"])));
        }
    }
    assert!(bad.is_empty(), "{}", bad.join("\n"));
}
