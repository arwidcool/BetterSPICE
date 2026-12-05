//! W3G (audit item 1.6): the headless document ops (`doc.rs`) against the shared vector file
//! tests/fixtures/parity-docops.json, which ui/tests/parity-docops.test.mjs reads for the editor's copy
//! (editor/docops.ts). Each case is a document, a batch of ops and the document they must give (or a refusal), by the op
//! table of docs/AGENT_API.md and the symbol layouts of docs/SYMBOLS.md.
use bs_cli::doc::{apply_ops, normalize};
use serde_json::{json, Value};

/// A number as JSON gives it to the editor: 10000.0 and 10000 are one value there (serde keeps the float's kind).
fn canon(v: &Value) -> Value {
    match v {
        Value::Number(n) => match n.as_f64() {
            Some(x) if x.fract() == 0.0 && x.abs() < 9.0e15 => json!(x as i64),
            _ => v.clone(),
        },
        Value::Array(a) => Value::Array(a.iter().map(canon).collect()),
        Value::Object(o) => Value::Object(o.iter().map(|(k, x)| (k.clone(), canon(x))).collect()),
        _ => v.clone(),
    }
}

/// The compared part of a document: parts, undirected wires, labels and probes (a pair id only as "paired").
fn project(d: &Value) -> Value {
    let parts: Vec<Value> = d["parts"].as_array().unwrap().iter().map(|p| {
        let mut o = json!({"id": p["id"], "type": p["type"], "pins": p["pins"], "p": p.get("p").cloned().unwrap_or(json!({}))});
        for k in ["variant", "bypass"] {
            if let Some(v) = p.get(k).filter(|v| !v.is_null()) {
                o[k] = v.clone();
            }
        }
        o
    }).collect();
    let mut wires: Vec<String> = d["wires"].as_array().unwrap().iter().map(|w| {
        let w: Vec<i64> = w.as_array().unwrap().iter().map(|x| x.as_i64().unwrap()).collect();
        let (a, b) = ((w[0], w[1]), (w[2], w[3]));
        let (a, b) = if a <= b { (a, b) } else { (b, a) };
        format!("{},{},{},{}", a.0, a.1, b.0, b.1)
    }).collect();
    wires.sort();
    let mut labels: Vec<String> = d["labels"].as_array().unwrap().iter().map(|l| format!("{}@{},{}", l["name"].as_str().unwrap(), l["at"][0], l["at"][1])).collect();
    labels.sort();
    let probes: Vec<Value> = d["probes"].as_array().unwrap().iter().map(|p| {
        let mut o = json!({"label": p["label"], "kind": p["kind"]});
        for k in ["at", "part", "pin"] {
            if let Some(v) = p.get(k).filter(|v| !v.is_null()) {
                o[k] = v.clone();
            }
        }
        if p.get("pair").is_some_and(|v| !v.is_null()) {
            o["paired"] = json!(true);
        }
        o
    }).collect();
    json!({"parts": parts, "wires": wires, "labels": labels, "probes": probes})
}

#[test]
fn every_docops_vector_gives_its_document() {
    let path = format!("{}/../../tests/fixtures/parity-docops.json", env!("CARGO_MANIFEST_DIR"));
    let f: Value = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
    let cases = f["cases"].as_array().unwrap();
    assert!(cases.len() >= 25, "the vector file lost cases: {}", cases.len());
    let mut bad = vec![];
    for c in cases {
        let name = c["name"].as_str().unwrap();
        let mut d = c["doc"].clone();
        normalize(&mut d).unwrap();
        let ops: Vec<Value> = c["ops"].as_array().unwrap().clone();
        let r = apply_ops(&mut d, &ops);
        let want = &c["expect"];
        match (r, want.get("error").and_then(|v| v.as_bool()) == Some(true)) {
            (Err(_), true) => {}
            (Err(m), false) => bad.push(format!("{name}: refused ({m}), want a document")),
            (Ok(_), true) => bad.push(format!("{name}: applied, want a refusal")),
            (Ok(_), false) => {
                let (got, want) = (canon(&project(&d)), canon(want));
                for k in ["parts", "wires", "labels", "probes"] {
                    if got[k] != want[k] {
                        bad.push(format!("{name}: {k} {}, want {}", got[k], want[k]));
                    }
                }
            }
        }
    }
    assert!(bad.is_empty(), "{} differences:\n{}", bad.len(), bad.join("\n"));
}
