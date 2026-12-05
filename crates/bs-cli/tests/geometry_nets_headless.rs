//! Headless move, rotate and mirror (MCP `move` and `apply`, crates/bs-cli/src/doc.rs) keep every net the circuit had,
//! as the app's editor does (ui/src/editor/docops.ts transformSelection, routeWire, selectionMap). A wire that follows a
//! moved pin (rubber band) never runs along or onto a wire or pin of another net, and a turn or flip never joins nets by
//! where a pin lands. The nets are read by the engine's own netlister (bs_engine::circuit::netlist), the circuit the
//! simulation sees.
use bs_cli::doc::{apply_ops, empty_doc};
use serde_json::{json, Value};

fn nets(d: &Value) -> bs_engine::circuit::Circuit {
    let f = bs_engine::circuit::parse_file(&d.to_string()).unwrap_or_else(|e| panic!("parse: {e:?}"));
    bs_engine::circuit::netlist(f)
}

fn net_of_label(c: &bs_engine::circuit::Circuit, d: &Value, name: &str) -> usize {
    let l = d["labels"].as_array().unwrap().iter().find(|l| l["name"] == name).unwrap_or_else(|| panic!("no label {name}"));
    let at = [l["at"][0].as_i64().unwrap() as i32, l["at"][1].as_i64().unwrap() as i32];
    c.net_at(at).unwrap_or_else(|| panic!("label {name} at {at:?} is on no net"))
}

fn ops(d: &mut Value, list: &[Value]) {
    apply_ops(d, list).unwrap_or_else(|e| panic!("{e}"));
}

/// R1 in a straight wire from A to B: A - R1 - B.
fn series() -> Value {
    let mut d = empty_doc("t");
    ops(&mut d, &[
        json!({"op": "add", "part": {"type": "res", "id": "R1", "pins": [[0, 0], [4, 0]]}}),
        json!({"op": "wire", "a": [-4, 0], "b": [0, 0]}),
        json!({"op": "wire", "a": [4, 0], "b": [8, 0]}),
        json!({"op": "label", "name": "A", "at": [-4, 0]}),
        json!({"op": "label", "name": "B", "at": [8, 0]}),
    ]);
    d
}

/// 3676d478d: both rubber bands of a turned series part took the same corner (the part's centre), which shorted it.
#[test]
fn rotating_a_part_in_a_straight_wire_does_not_short_it() {
    for dir in [1, -1] {
        let mut d = series();
        let c = nets(&d);
        assert_ne!(net_of_label(&c, &d, "A"), net_of_label(&c, &d, "B"), "the circuit starts with two nets");
        ops(&mut d, &[json!({"op": "rotate", "ids": ["R1"], "dir": dir})]);
        let c = nets(&d);
        assert_ne!(net_of_label(&c, &d, "A"), net_of_label(&c, &d, "B"), "rotate dir {dir} shorted R1: {}", d["wires"]);
        // R1 is still between A and B
        let r1 = d["parts"][0]["pins"].as_array().unwrap().iter().map(|q| c.net_at([q[0].as_i64().unwrap() as i32, q[1].as_i64().unwrap() as i32]).unwrap()).collect::<Vec<_>>();
        assert_eq!(r1, vec![net_of_label(&c, &d, "A"), net_of_label(&c, &d, "B")], "R1 stays between A and B: {}", d["wires"]);
    }
}

/// 0906081d5 / d3a439118: the rubber band of a moved part ran as a plain L along a wire of another net and joined them.
#[test]
fn a_moved_part_s_wire_does_not_run_along_a_wire_of_another_net() {
    let mut d = empty_doc("t");
    ops(&mut d, &[
        // R1 lies at the end of a wire from A, running down from (0, -10)
        json!({"op": "add", "part": {"type": "res", "id": "R1", "pins": [[0, 0], [4, 0]]}}),
        json!({"op": "wire", "a": [0, -10], "b": [0, 0]}),
        json!({"op": "label", "name": "A", "at": [0, -10]}),
        // a short wire of net C on the row R1 is moved to
        json!({"op": "wire", "a": [2, -4], "b": [4, -4]}),
        json!({"op": "label", "name": "C", "at": [2, -4]}),
    ]);
    let c = nets(&d);
    assert_ne!(net_of_label(&c, &d, "A"), net_of_label(&c, &d, "C"));
    // the move puts R1's pins on (6, -4) and (10, -4): nothing of net C lies there, so nothing may join C
    ops(&mut d, &[json!({"op": "move", "ids": ["R1"], "dx": 6, "dy": -4})]);
    let c = nets(&d);
    assert_ne!(net_of_label(&c, &d, "A"), net_of_label(&c, &d, "C"), "the move joined A and C: {}", d["wires"]);
    assert_eq!(c.net_at([6, -4]), Some(net_of_label(&c, &d, "A")), "R1 pin 1 keeps net A: {}", d["wires"]);
}

/// e910f97b6: a turn or a flip is not a drop. Mirroring a diode whose pin abuts the next part put its other pin on that
/// part and shorted the diode.
#[test]
fn mirroring_a_part_whose_pin_abuts_another_part_does_not_join_nets() {
    let mut d = empty_doc("t");
    ops(&mut d, &[
        json!({"op": "add", "part": {"type": "diode", "id": "D1", "pins": [[0, 0], [4, 0]]}}),
        // R2 starts where D1 ends (the two pins share the point (4, 0), net K)
        json!({"op": "add", "part": {"type": "res", "id": "R2", "pins": [[4, 0], [8, 0]]}}),
        json!({"op": "wire", "a": [-4, 0], "b": [0, 0]}),
        json!({"op": "label", "name": "A", "at": [-4, 0]}),
        json!({"op": "wire", "a": [4, 0], "b": [4, 4]}),
        json!({"op": "label", "name": "K", "at": [4, 4]}),
        json!({"op": "wire", "a": [8, 0], "b": [12, 0]}),
        json!({"op": "label", "name": "B", "at": [12, 0]}),
    ]);
    let c = nets(&d);
    let (a, k, b) = (net_of_label(&c, &d, "A"), net_of_label(&c, &d, "K"), net_of_label(&c, &d, "B"));
    assert!(a != k && k != b && a != b);
    ops(&mut d, &[json!({"op": "mirror", "ids": ["D1"]})]);
    let c = nets(&d);
    let (a, k, b) = (net_of_label(&c, &d, "A"), net_of_label(&c, &d, "K"), net_of_label(&c, &d, "B"));
    assert!(a != k && k != b && a != b, "the mirror joined nets: A {a}, K {k}, B {b}; wires {}, D1 {}", d["wires"], d["parts"][0]["pins"]);
    for dir in [1, -1] {
        ops(&mut d, &[json!({"op": "rotate", "ids": ["D1"], "dir": dir})]);
        let c = nets(&d);
        let (a, k, b) = (net_of_label(&c, &d, "A"), net_of_label(&c, &d, "K"), net_of_label(&c, &d, "B"));
        assert!(a != k && k != b && a != b, "the rotate joined nets: A {a}, K {k}, B {b}; wires {}, D1 {}", d["wires"], d["parts"][0]["pins"]);
    }
}

/// 0906081d5: a pin that touched a moved pin directly (two parts end to end, no wire between) was left behind, open. The
/// editor keeps the connection with a new wire from the old point to the new one.
#[test]
fn moving_a_part_keeps_the_part_it_touched_connected() {
    let mut d = empty_doc("t");
    ops(&mut d, &[
        json!({"op": "add", "part": {"type": "res", "id": "R1", "pins": [[0, 0], [4, 0]]}}),
        json!({"op": "add", "part": {"type": "res", "id": "R2", "pins": [[4, 0], [8, 0]]}}),
        json!({"op": "label", "name": "A", "at": [0, 0]}),
        json!({"op": "label", "name": "B", "at": [8, 0]}),
    ]);
    let c = nets(&d);
    assert_ne!(net_of_label(&c, &d, "A"), net_of_label(&c, &d, "B"));
    ops(&mut d, &[json!({"op": "move", "ids": ["R2"], "dx": 0, "dy": 6})]);
    let c = nets(&d);
    let pin = |id: &str, k: usize| {
        let p = d["parts"].as_array().unwrap().iter().find(|p| p["id"] == id).unwrap();
        c.net_at([p["pins"][k][0].as_i64().unwrap() as i32, p["pins"][k][1].as_i64().unwrap() as i32]).unwrap()
    };
    assert_eq!(pin("R1", 1), pin("R2", 0), "R1 and R2 stay joined: {}", d["wires"]);
    assert_ne!(pin("R2", 0), pin("R2", 1), "R2 is not shorted: {}", d["wires"]);
    assert_eq!(pin("R2", 1), net_of_label(&c, &d, "B"));
}

/// A wire drawn through a power flag joins the flag's net, as in the app (docops.ts normalizeWires splits a wire at
/// power flags, globals, ports and sheet pins). Headless left the wire whole, so the file simulated with the flag open.
#[test]
fn a_wire_through_a_power_flag_joins_its_net() {
    let mut d = empty_doc("t");
    d["power"] = json!([{"net": "VCC", "at": [4, 0], "v": 5}]);
    ops(&mut d, &[
        json!({"op": "add", "part": {"type": "res", "id": "R1", "pins": [[0, 0], [0, 4]]}}),
        json!({"op": "wire", "a": [0, 0], "b": [8, 0]}),
    ]);
    let c = nets(&d);
    assert_eq!(c.net_at([4, 0]), c.net_at([0, 0]), "the flag at (4, 0) is on the wire from (0, 0) to (8, 0): {}", d["wires"]);
}

/// 0906081d5: four quarter turns give the selection back where it was. A turn about a rounded centre moved it with every
/// turn when the selection is an odd number of grid units wide and an even number high.
#[test]
fn four_quarter_turns_are_the_identity() {
    for pins in [json!([[0, 0], [4, 0], [2, 3]]), json!([[1, 1], [6, 1], [6, 3]])] {
        let mut d = empty_doc("t");
        ops(&mut d, &[json!({"op": "add", "part": {"type": "npn", "id": "Q1", "pins": pins.clone()}})]);
        for dir in [1, -1] {
            for _ in 0..4 {
                ops(&mut d, &[json!({"op": "rotate", "ids": ["Q1"], "dir": dir})]);
            }
            assert_eq!(d["parts"][0]["pins"], pins, "four turns (dir {dir}) moved Q1");
        }
        ops(&mut d, &[json!({"op": "mirror", "ids": ["Q1"]}), json!({"op": "mirror", "ids": ["Q1"]})]);
        assert_eq!(d["parts"][0]["pins"], pins, "two mirrors moved Q1");
    }
}

/// A two-pin part added with both pins on a wire goes in series with it, as the app's add op puts it (docops.ts applyOp
/// add, spliceParts). Headless the wire stayed under the part and shorted it, so the same `apply` gave another circuit
/// in the window and headless. `splice: false` (a copy, as paste and duplicate send it) leaves the wire as it is.
#[test]
fn a_part_added_onto_a_wire_goes_in_series_with_it() {
    for splice in [None, Some(false)] {
        let mut d = empty_doc("t");
        ops(&mut d, &[
            json!({"op": "wire", "a": [0, 0], "b": [12, 0]}),
            json!({"op": "label", "name": "A", "at": [0, 0]}),
            json!({"op": "label", "name": "B", "at": [12, 0]}),
        ]);
        let mut add = json!({"op": "add", "part": {"type": "res", "id": "R1", "pins": [[4, 0], [8, 0]]}});
        if let Some(s) = splice {
            add["splice"] = json!(s);
        }
        ops(&mut d, &[add]);
        let c = nets(&d);
        let (a, b) = (net_of_label(&c, &d, "A"), net_of_label(&c, &d, "B"));
        if splice.is_none() {
            assert_ne!(a, b, "R1 is in series between A and B: {}", d["wires"]);
            assert_eq!((c.net_at([4, 0]), c.net_at([8, 0])), (Some(a), Some(b)));
        } else {
            assert_eq!(a, b, "splice: false leaves the wire under R1: {}", d["wires"]);
        }
    }
}
