//! Headless `.bsc` document ops: the same op format the editor uses (`ui/src/editor/docops.ts`),
//! applied to a `serde_json::Value` document. Used by `bspice mcp` when no app is running.
//!
//! Op format (every op may carry `author`):
//! `{op:'add', part}` · `{op:'wire', a, b, via?}` · `{op:'move', ids, dx, dy}` · `{op:'rotate', ids, dir?}` ·
//! `{op:'mirror', ids}` · `{op:'set', id, key, value}` · `{op:'del', ids}` · `{op:'label', name, at}` ·
//! `{op:'probe', probe}` · `{op:'doc', key, value}`.
//! Element ids: part ids, wires `w:x1,y1,x2,y2`, labels `l:name@x,y`, probes `p:label`.
//!
//! Headless `add` without `pins` places a part as the editor does: its layout in docs/SYMBOLS.md (a two-pin part
//! centred on `at`, a (-2, 0) and b (2, 0); fixed symbols, generic IC boxes, a `subckt` from its `pinout`) at `at`,
//! turned by `rot` and `mirror` (`symbols.rs`). Only a type or variant with no
//! layout there (an IC box whose pins depend on its parameters) needs explicit `pins`.
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, HashMap, HashSet};

pub type Pt = [i64; 2];

#[derive(Debug, Clone)]
pub struct OpOutcome {
    pub summary: String,
    pub part_ids: Vec<String>,
    pub added: Vec<String>,
}

fn e(msg: impl Into<String>) -> String {
    msg.into()
}

pub fn empty_doc(name: &str) -> Value {
    json!({ "bsc": 1, "name": name, "sim": { "dt": 1e-6, "speed": 1e-3, "vRange": 10 }, "parts": [], "wires": [], "labels": [], "probes": [] })
}

/// Fill in missing arrays and check ids/pins/wires. Errors name the element.
pub fn normalize(doc: &mut Value) -> Result<(), String> {
    let Some(o) = doc.as_object_mut() else { return Err(e("The circuit is not a JSON object.")) };
    match o.get("bsc") {
        // any number equal to 1, as the app reads it (`raw.bsc !== 1`): Python's json writes 1.0 (HO8); saved as 1
        Some(v) if v.as_f64() == Some(1.0) => {
            o.insert("bsc".into(), Value::from(1));
        }
        other => return Err(format!("Unsupported .bsc version: \"bsc\" is {}, expected 1.", other.map(|v| v.to_string()).unwrap_or("missing".into()))),
    }
    for k in ["parts", "wires", "labels", "probes"] {
        if !o.get(k).map(|v| v.is_array()).unwrap_or(false) {
            o.insert(k.into(), Value::Array(vec![]));
        }
    }
    let mut ids = HashSet::new();
    for (i, p) in o["parts"].as_array().unwrap().iter().enumerate() {
        let id = p.get("id").and_then(|v| v.as_str()).ok_or_else(|| format!("parts[{i}] has no \"id\"."))?;
        if p.get("type").and_then(|v| v.as_str()).is_none() {
            return Err(format!("Part {id} has no \"type\"."));
        }
        let ok = p.get("pins").and_then(|v| v.as_array()).map(|a| a.iter().all(|q| pt(q).is_some())).unwrap_or(false);
        if !ok {
            return Err(format!("Part {id} has invalid \"pins\": expected an array of [x, y] integer grid points."));
        }
        if !ids.insert(id.to_string()) {
            return Err(format!("Part id {id} is used twice."));
        }
    }
    for (i, w) in o["wires"].as_array().unwrap().iter().enumerate() {
        if wire(w).is_none() {
            return Err(format!("wires[{i}] must be [x1, y1, x2, y2] integers."));
        }
    }
    Ok(())
}

pub fn pt(v: &Value) -> Option<Pt> {
    let a = v.as_array()?;
    if a.len() != 2 {
        return None;
    }
    Some([whole(&a[0])?, whole(&a[1])?])
}

/// Largest grid coordinate or move: far beyond any drawing, and sums of them cannot overflow.
/// A `.bsc` stores coordinates as i32, so this is a quarter of that (OR2 A4: 1e12 was accepted, saved, and the file no longer opened).
pub const MAX_GRID: i64 = (i32::MAX / 4) as i64;

/// The reason to append to a coordinate error when the value is a number that is too large.
fn range_note(v: &Value) -> String {
    let big = |x: &Value| x.as_f64().map(|f| f.abs() > MAX_GRID as f64).unwrap_or(false);
    if big(v) || v.as_array().map(|a| a.iter().any(big)).unwrap_or(false) {
        format!(" E_PARAM: grid coordinates are whole numbers from -{MAX_GRID} to {MAX_GRID} (a .bsc file stores them as 32-bit integers).")
    } else {
        String::new()
    }
}

/// Every pin, wire end, label and sheet position of the document is inside the grid range.
fn check_range(doc: &Value, what: &str) -> Result<(), String> {
    let bad = |q: &Value| q.as_array().map(|a| a.iter().any(|x| x.as_f64().map(|f| f.abs() > MAX_GRID as f64).unwrap_or(false))).unwrap_or(false);
    let mut off = false;
    for key in ["parts", "wires", "labels", "sheets", "probes"] {
        for item in doc.get(key).and_then(|v| v.as_array()).into_iter().flatten() {
            if bad(item) || bad(&item["at"]) || item.get("pins").and_then(|p| p.as_array()).map(|p| p.iter().any(|q| bad(q))).unwrap_or(false) {
                off = true;
            }
        }
    }
    if off {
        return Err(format!("{what} would put a part, wire or label outside the grid range. E_PARAM: grid coordinates are whole numbers from -{MAX_GRID} to {MAX_GRID} (a .bsc file stores them as 32-bit integers)."));
    }
    Ok(())
}

/// An integer, or a float with no fraction (JSON from Python / JS may spell 10 as 10.0).
fn whole(v: &Value) -> Option<i64> {
    v.as_i64().filter(|n| n.abs() <= MAX_GRID).or_else(|| v.as_f64().filter(|f| f.fract() == 0.0 && f.abs() <= MAX_GRID as f64).map(|f| f as i64))
}

fn wire(v: &Value) -> Option<[i64; 4]> {
    let a = v.as_array()?;
    if a.len() != 4 {
        return None;
    }
    Some([whole(&a[0])?, whole(&a[1])?, whole(&a[2])?, whole(&a[3])?])
}

pub fn wire_id(w: [i64; 4]) -> String {
    format!("w:{},{},{},{}", w[0], w[1], w[2], w[3])
}

pub fn label_id(name: &str, at: Pt) -> String {
    format!("l:{name}@{},{}", at[0], at[1])
}

fn pts_json(p: &[Pt]) -> Value {
    Value::Array(p.iter().map(|q| json!([q[0], q[1]])).collect())
}

fn part_pins(p: &Value) -> Vec<Pt> {
    p.get("pins").and_then(|v| v.as_array()).map(|a| a.iter().filter_map(pt).collect()).unwrap_or_default()
}

fn wires_of(doc: &Value) -> Vec<[i64; 4]> {
    doc["wires"].as_array().map(|a| a.iter().filter_map(wire).collect()).unwrap_or_default()
}

fn set_wires(doc: &mut Value, w: Vec<[i64; 4]>) {
    doc["wires"] = Value::Array(w.into_iter().map(|w| json!(w)).collect());
}

fn prefix_for(kind: &str) -> String {
    // the editor's prefix from its catalog (add_defaults.json; docops.ts nextId), the table below for a type it lacks
    if let Some(p) = add_type(kind).and_then(|t| t["prefix"].as_str()).filter(|p| !p.is_empty()) {
        return p.to_string();
    }
    let m: &[(&str, &str)] = &[
        ("res", "R"), ("cap", "C"), ("ind", "L"), ("pot", "RV"), ("xfmr", "T"), ("xfmr_wdg", "T"), ("switch", "S"), ("vswitch", "S"), ("fuse", "F"),
        ("vdc", "V"), ("vsin", "V"), ("vpulse", "V"), ("vpwl", "V"), ("idc", "I"), ("isin", "I"), ("vcvs", "E"), ("vccs", "G"), ("ccvs", "H"), ("cccs", "F"),
        ("gnd", "GND"), ("battery", "BT"), ("diode", "D"), ("led", "LED"), ("npn", "Q"), ("pnp", "Q"), ("nmos", "M"), ("pmos", "M"),
        ("njf", "J"), ("pjf", "J"), ("igbt", "Q"), ("opamp", "U"), ("comparator", "U"), ("vref", "U"), ("timer555", "U"), ("reg", "U"),
    ];
    m.iter().find(|(k, _)| *k == kind).map(|(_, p)| p.to_string()).unwrap_or_else(|| kind.to_uppercase().chars().take(2).collect())
}

pub fn next_id(doc: &Value, kind: &str) -> String {
    let pre = prefix_for(kind);
    let mut max = 0u64;
    // a subcircuit edited as a sheet keeps its id (X1): the next part does not take it again (docops.ts nextId)
    for p in doc["parts"].as_array().into_iter().flatten().chain(doc["sheets"].as_array().into_iter().flatten()) {
        if let Some(id) = p.get("id").and_then(|v| v.as_str()) {
            if let Some(rest) = id.strip_prefix(&pre) {
                if let Ok(n) = rest.parse::<u64>() {
                    max = max.max(n.min(u64::MAX - 1));
                }
            }
        }
    }
    format!("{pre}{}", max + 1)
}

fn on_seg_inside(p: Pt, w: [i64; 4]) -> bool {
    let [x1, y1, x2, y2] = w;
    if x1 == x2 && p[0] == x1 {
        return p[1] > y1.min(y2) && p[1] < y1.max(y2);
    }
    if y1 == y2 && p[1] == y1 {
        return p[0] > x1.min(x2) && p[0] < x1.max(x2);
    }
    false
}

/// Split wires at connection points strictly inside them (T-junctions); drop zero-length and duplicate wires.
pub fn normalize_wires(doc: &mut Value) {
    let wires = wires_of(doc);
    let mut pts: Vec<Pt> = vec![];
    for w in &wires {
        pts.push([w[0], w[1]]);
        pts.push([w[2], w[3]]);
    }
    for p in doc["parts"].as_array().into_iter().flatten() {
        pts.extend(part_pins(p));
    }
    for l in doc["labels"].as_array().into_iter().flatten() {
        if let Some(a) = l.get("at").and_then(pt) {
            pts.push(a);
        }
    }
    // power flags, globals, ports and sheet pins are connection points too, as in the editor (docops.ts connPoints): a
    // wire drawn through a power flag was split there in the app and not headless, so the same file had another netlist
    pts.extend(crate::reroute::conn_points(doc));
    pts.sort();
    pts.dedup();
    let mut out = vec![];
    let mut seen = HashSet::new();
    let mut push = |w: [i64; 4], out: &mut Vec<[i64; 4]>| {
        if w[0] == w[2] && w[1] == w[3] {
            return;
        }
        let k2 = [w[2], w[3], w[0], w[1]];
        if seen.contains(&w) || seen.contains(&k2) {
            return;
        }
        seen.insert(w);
        out.push(w);
    };
    for w in wires {
        let mut inner: Vec<Pt> = pts.iter().copied().filter(|p| on_seg_inside(*p, w)).collect();
        if inner.is_empty() {
            push(w, &mut out);
            continue;
        }
        inner.sort_by_key(|p| (p[0] - w[0]).abs() + (p[1] - w[1]).abs());
        let mut prev = [w[0], w[1]];
        for p in inner {
            push([prev[0], prev[1], p[0], p[1]], &mut out);
            prev = p;
        }
        push([prev[0], prev[1], w[2], w[3]], &mut out);
    }
    let out = merge_collinear(doc, out);
    set_wires(doc, out);
}

/// Join two collinear wires that meet end to end at a point where nothing else connects (no pin, label, power flag,
/// port, probe or third wire), as the editor's normalizeWires does (docops.ts mergeCollinear): a wire drawn over an
/// existing one is one wire in the app, and was cut into pieces at the old ends headless.
fn merge_collinear(doc: &Value, wires: Vec<[i64; 4]>) -> Vec<[i64; 4]> {
    let mut keep: HashSet<Pt> = HashSet::new();
    for p in doc["parts"].as_array().into_iter().flatten() {
        keep.extend(part_pins(p));
    }
    for l in doc["labels"].as_array().into_iter().flatten() {
        if let Some(a) = l.get("at").and_then(pt) {
            keep.insert(a);
        }
    }
    keep.extend(crate::reroute::conn_points(doc));
    for pr in doc["probes"].as_array().into_iter().flatten() {
        for k in ["at", "ref"] {
            if let Some(a) = pr.get(k).and_then(pt) {
                keep.insert(a);
            }
        }
    }
    let mut ws: Vec<Option<[i64; 4]>> = wires.into_iter().map(Some).collect();
    let mut ends: HashMap<Pt, Vec<usize>> = HashMap::new();
    for (i, w) in ws.iter().enumerate() {
        let w = w.unwrap();
        ends.entry([w[0], w[1]]).or_default().push(i);
        ends.entry([w[2], w[3]]).or_default().push(i);
    }
    let mut queue: Vec<Pt> = ends.keys().copied().collect();
    queue.sort();
    while let Some(k) = queue.pop() {
        let Some(l) = ends.get(&k) else { continue };
        if l.len() != 2 || keep.contains(&k) {
            continue;
        }
        let (ia, ib) = (l[0], l[1]);
        let (a, b) = (ws[ia].unwrap(), ws[ib].unwrap());
        let (ha, hb, va, vb) = (a[1] == a[3], b[1] == b[3], a[0] == a[2], b[0] == b[2]);
        if !((ha && hb && a[1] == b[1]) || (va && vb && a[0] == b[0])) {
            continue;
        }
        let far = |w: [i64; 4]| if w[0] == k[0] && w[1] == k[1] { [w[2], w[3]] } else { [w[0], w[1]] };
        let (oa, ob) = (far(a), far(b));
        // the far ends must lie on opposite sides (no overlap)
        if (oa[0] - k[0]) * (ob[0] - k[0]) + (oa[1] - k[1]) * (ob[1] - k[1]) >= 0 {
            continue;
        }
        ws[ia] = None;
        ws[ib] = None;
        ends.remove(&k);
        let drop = |ends: &mut HashMap<Pt, Vec<usize>>, p: Pt, i: usize| {
            if let Some(l) = ends.get_mut(&p) {
                l.retain(|&x| x != i);
            }
        };
        drop(&mut ends, oa, ia);
        drop(&mut ends, ob, ib);
        let j = ws.len();
        ws.push(Some([oa[0], oa[1], ob[0], ob[1]]));
        ends.entry(oa).or_default().push(j);
        ends.entry(ob).or_default().push(j);
        queue.push(oa);
        queue.push(ob);
    }
    ws.into_iter().flatten().collect()
}

fn selection_points(doc: &Value, ids: &HashSet<String>) -> Vec<Pt> {
    let mut v = vec![];
    for p in doc["parts"].as_array().into_iter().flatten() {
        if ids.contains(p["id"].as_str().unwrap_or("")) {
            v.extend(part_pins(p));
        }
    }
    for w in wires_of(doc) {
        if ids.contains(&wire_id(w)) {
            v.push([w[0], w[1]]);
            v.push([w[2], w[3]]);
        }
    }
    for l in doc["labels"].as_array().into_iter().flatten() {
        if let (Some(n), Some(a)) = (l["name"].as_str(), l.get("at").and_then(pt)) {
            if ids.contains(&label_id(n, a)) {
                v.push(a);
            }
        }
    }
    v
}

/// Move/rotate/mirror the selected elements, keeping every net (ui/src/editor/docops.ts transformSelection, see
/// reroute.rs). Wires with a moved end, and pins or labels that touched a moved point, follow by a rubber-band wire that
/// touches nothing of another net (net labels tie the ends when no route is free), and a moved part that lands on a wire
/// goes in series with it. The plain L bend used before shorted nets (a turned series part, a wire run along another
/// net's wire) and left a pin that touched a moved pin behind, open.
fn transform(doc: &mut Value, ids: &HashSet<String>, f: &dyn Fn(Pt) -> Pt) {
    use crate::reroute as rr;
    let topo = rr::topology(doc);
    // original point -> new point, and the order the points were met in (the routes are laid in that order)
    let mut moved: HashMap<Pt, Pt> = HashMap::new();
    let mut order: Vec<Pt> = vec![];
    let mut put_moved = |k: Pt, n: Pt, moved: &mut HashMap<Pt, Pt>| {
        if moved.insert(k, n).is_none() {
            order.push(k);
        }
    };
    let mut sel_parts: HashSet<String> = HashSet::new();
    let mut stay: HashSet<Pt> = HashSet::new();
    if let Some(parts) = doc["parts"].as_array_mut() {
        for p in parts.iter_mut() {
            let id = p["id"].as_str().unwrap_or("").to_string();
            let pins: Vec<Pt> = part_pins(p);
            if ids.contains(&id) {
                let np: Vec<Pt> = pins
                    .iter()
                    .map(|q| {
                        let n = f(*q);
                        put_moved(*q, n, &mut moved);
                        n
                    })
                    .collect();
                p["pins"] = pts_json(&np);
                sel_parts.insert(id);
            } else {
                stay.extend(pins);
            }
        }
    }
    let wires = wires_of(doc);
    for w in &wires {
        if ids.contains(&wire_id(*w)) {
            put_moved([w[0], w[1]], f([w[0], w[1]]), &mut moved);
            put_moved([w[2], w[3]], f([w[2], w[3]]), &mut moved);
        }
    }
    // every label: its place after the edit and the net of its place before
    let mut label_nets: Vec<(Pt, i64)> = vec![];
    if let Some(labels) = doc["labels"].as_array_mut() {
        for l in labels.iter_mut() {
            if let (Some(n), Some(a)) = (l["name"].as_str().map(|s| s.to_string()), l.get("at").and_then(pt)) {
                if ids.contains(&label_id(&n, a)) {
                    let na = f(a);
                    put_moved(a, na, &mut moved);
                    l["at"] = json!(na);
                    label_nets.push((na, topo.net(a)));
                } else {
                    stay.insert(a);
                    label_nets.push((a, topo.net(a)));
                }
            }
        }
    }
    let conn = rr::conn_points(doc);
    stay.extend(conn.iter().copied());
    // the wires that stay (selected ones moved) with their nets, and the rubber bands: (fixed end, moved end, first run
    // horizontal, net)
    let mut kept: Vec<([i64; 4], i64)> = vec![];
    let mut bends: Vec<(Pt, Pt, bool, i64)> = vec![];
    for w in &wires {
        let (a, b) = ([w[0], w[1]], [w[2], w[3]]);
        let net = topo.net(a);
        if ids.contains(&wire_id(*w)) {
            let (fa, fb) = (f(a), f(b));
            kept.push(([fa[0], fa[1], fb[0], fb[1]], net));
            continue;
        }
        let (ma, mb) = (moved.get(&a).copied(), moved.get(&b).copied());
        if ma.is_none() && mb.is_none() {
            kept.push((*w, net));
            continue;
        }
        let (a2, b2) = (ma.unwrap_or(a), mb.unwrap_or(b));
        if a2 == b2 {
            continue;
        }
        // a straight stretch is routed too: it may now run over a pin of another net
        let (fixed, mov) = if ma.is_some() { (b2, a2) } else { (a2, b2) };
        bends.push((fixed, mov, w[1] == w[3], net));
    }
    // a pin or a label that stays on a moved point keeps its connection through a new wire
    for k in &order {
        let np = moved[k];
        if stay.contains(k) && *k != np {
            bends.push((*k, np, k[0] != np[0] || k[1] == np[1], topo.net(*k)));
        }
    }
    let mut routed: Vec<[i64; 4]> = vec![];
    let mut tie: Vec<(i64, [Pt; 2])> = vec![];
    if !bends.is_empty() {
        // every connection point with the net it carries (-1 where points of two nets meet). Pins of moved parts are
        // foreign even to their own net (a route through one would be cut by the splice)
        let mut pts: HashMap<Pt, i64> = HashMap::new();
        let put = |q: Pt, n: i64, pts: &mut HashMap<Pt, i64>| {
            let v = match pts.get(&q) {
                None => n,
                Some(&o) if o == n => n,
                _ => -1,
            };
            pts.insert(q, v);
        };
        let mut bodies: Vec<[i64; 4]> = vec![];
        for p in doc["parts"].as_array().into_iter().flatten() {
            let sel = sel_parts.contains(p["id"].as_str().unwrap_or(""));
            let q = part_pins(p);
            for &x in &q {
                put(x, if sel { -1 } else { topo.net(x) }, &mut pts);
            }
            // the line between the two pins of a moved part: a wire along it would run through the symbol
            if sel && q.len() == 2 && (q[0][0] == q[1][0] || q[0][1] == q[1][1]) {
                bodies.push([q[0][0], q[0][1], q[1][0], q[1][1]]);
            }
        }
        for &(q, n) in &label_nets {
            put(q, n, &mut pts);
        }
        for &q in &conn {
            put(q, topo.net(q), &mut pts);
        }
        for &(fixed, _, _, n) in &bends {
            put(fixed, n, &mut pts); // a route must not run through another wire's fixed end
        }
        let mut nw = kept.clone();
        for &(fixed, mov, hv, net) in &bends {
            match rr::route_wire(fixed, mov, hv, &nw, &pts, &bodies, net) {
                Some(route) => {
                    for s in route.windows(2) {
                        let w = [s[0][0], s[0][1], s[1][0], s[1][1]];
                        routed.push(w);
                        nw.push((w, net));
                    }
                }
                // every route blocked: net labels tie the two ends instead of a wire that would short two nets
                None => tie.push((net, [fixed, mov])),
            }
        }
    }
    let drawn: Vec<[i64; 4]> = kept.iter().map(|k| k.0).chain(routed).collect();
    set_wires(doc, drawn.clone());
    if !tie.is_empty() {
        let labels: Vec<Value> = doc["labels"].as_array().cloned().unwrap_or_default();
        let add = rr::tie_labels(doc, &labels, &tie, &topo);
        doc["labels"].as_array_mut().unwrap().extend(add);
    }
    if let Some(probes) = doc["probes"].as_array_mut() {
        for pr in probes.iter_mut() {
            for k in ["at", "ref"] {
                if let Some(a) = pr.get(k).and_then(pt) {
                    if let Some(n) = moved.get(&a) {
                        pr[k] = json!(n);
                    }
                }
            }
        }
    }
    normalize_wires(doc);
    rr::splice_parts(doc, &sel_parts, &drawn);
}

/// The quarter turn or the mirror of the selection in place (docops.ts turnMap and selectionMap): about the exact
/// centre of the selection when that keeps grid points on the grid, else about its first point, so four turns or two
/// mirrors give the selection back where it was (a rounded centre moved it with every turn). A turn or a flip is not a
/// drop: when it would put a pin on something of another net, the selection steps aside until nothing joins. None when
/// nothing is selected.
fn turn(doc: &Value, ids: &HashSet<String>, rotate: bool, dir: i64) -> Option<Box<dyn Fn(Pt) -> Pt>> {
    let pts = selection_points(doc, ids);
    let first = *pts.first()?;
    let (mut x0, mut y0, mut x1, mut y1) = (i64::MAX, i64::MAX, i64::MIN, i64::MIN);
    for p in &pts {
        x0 = x0.min(p[0]);
        y0 = y0.min(p[1]);
        x1 = x1.max(p[0]);
        y1 = y1.max(p[1]);
    }
    let base: std::rc::Rc<dyn Fn(Pt) -> Pt> = if !rotate {
        let sx = x0 + x1;
        std::rc::Rc::new(move |q: Pt| [sx - q[0], q[1]])
    } else {
        // the centre doubled: a quarter turn keeps the grid when both its coordinates are whole or both half
        let (cx2, cy2) = if (x0 + x1).rem_euclid(2) == (y0 + y1).rem_euclid(2) { (x0 + x1, y0 + y1) } else { (2 * first[0], 2 * first[1]) };
        if dir > 0 {
            std::rc::Rc::new(move |q: Pt| [(cx2 + cy2 - 2 * q[1]) / 2, (cy2 - cx2 + 2 * q[0]) / 2])
        } else {
            std::rc::Rc::new(move |q: Pt| [(cx2 - cy2 + 2 * q[1]) / 2, (cy2 + cx2 - 2 * q[0]) / 2])
        }
    };
    let topo = crate::reroute::topology(doc);
    let sel_label = |l: &Value| match (l["name"].as_str(), l.get("at").and_then(pt)) {
        (Some(n), Some(a)) => ids.contains(&label_id(n, a)),
        _ => false,
    };
    let lands = |g: &dyn Fn(Pt) -> Pt| crate::reroute::lands_on_other_net(doc, &topo, &|id| ids.contains(id), &sel_label, &|w| ids.contains(&wire_id(w)), g);
    let shifted = |sx: i64, sy: i64| {
        let b = base.clone();
        move |q: Pt| {
            let r = b(q);
            [r[0] + sx, r[1] + sy]
        }
    };
    if !lands(&*base) {
        return Some(Box::new(shifted(0, 0)));
    }
    for d in (2..=60).step_by(2) {
        for (sx, sy) in [(0, -d), (0, d), (-d, 0), (d, 0)] {
            let g = shifted(sx, sy);
            if !lands(&g) {
                return Some(Box::new(g));
            }
        }
    }
    Some(Box::new(shifted(0, 0)))
}

fn ids_of(op: &Value) -> Result<HashSet<String>, String> {
    op.get("ids")
        .and_then(|v| v.as_array())
        .map(|a| a.iter().filter_map(|x| x.as_str().map(|s| s.to_string())).collect())
        .ok_or_else(|| e("This op needs \"ids\": an array of element ids (part ids, w:x1,y1,x2,y2, l:name@x,y, p:label)."))
}

fn need_pt(op: &Value, k: &str) -> Result<Pt, String> {
    op.get(k).and_then(pt).ok_or_else(|| format!("Op {} needs \"{k}\": an [x, y] integer grid point.{}", op["op"], op.get(k).map(range_note).unwrap_or_default()))
}

/// Which part parameters are numbers (crates/bs-cli/src/param_kinds.json, written by tools/param-kinds/gen.mjs from the
/// editor's part catalog) and which keys hold text in some part.
struct ParamKinds {
    num: HashMap<String, HashSet<String>>,
    text: HashSet<String>,
}
fn param_kinds() -> &'static ParamKinds {
    static K: std::sync::OnceLock<ParamKinds> = std::sync::OnceLock::new();
    K.get_or_init(|| {
        let v: Value = serde_json::from_str(include_str!("param_kinds.json")).expect("param_kinds.json");
        let set = |a: &Value| a.as_array().into_iter().flatten().filter_map(|x| x.as_str().map(|s| s.to_string())).collect::<HashSet<_>>();
        ParamKinds {
            num: v["num"].as_object().into_iter().flatten().map(|(k, a)| (k.clone(), set(a))).collect(),
            text: set(&v["str"]),
        }
    })
}
/// A whole SPICE number: digits, an exponent, a scale and a unit in letters ("10n", "4.7 kOhm", "5V"); not "2N3904".
fn spice_number_text(s: &str) -> bool {
    let b: Vec<char> = s.trim().chars().collect();
    let mut i = 0;
    if i < b.len() && (b[i] == '+' || b[i] == '-') {
        i += 1;
    }
    let d0 = i;
    while i < b.len() && b[i].is_ascii_digit() {
        i += 1;
    }
    let mut digits = i > d0;
    if i < b.len() && b[i] == '.' {
        i += 1;
        let f0 = i;
        while i < b.len() && b[i].is_ascii_digit() {
            i += 1;
        }
        digits |= i > f0;
    }
    if !digits {
        return false;
    }
    if i < b.len() && (b[i] == 'e' || b[i] == 'E') {
        let mut j = i + 1;
        if j < b.len() && (b[j] == '+' || b[j] == '-') {
            j += 1;
        }
        let e0 = j;
        while j < b.len() && b[j].is_ascii_digit() {
            j += 1;
        }
        if j > e0 {
            i = j;
        }
    }
    while i < b.len() && b[i].is_whitespace() {
        i += 1;
    }
    b[i..].iter().all(|c| c.is_alphabetic() || *c == 'µ' || *c == 'Ω')
}
/// The value an op stores for parameter `key` of part `id` (type `ty`): engineering text ("10n", "100k") for a numeric
/// parameter is stored as the number the engine reads (params.rs parse_value, SPICE rules), text that is not a number
/// there is refused. A key the catalog does not know (a vendor model parameter) is read as a number only when the text
/// is one; text keys and "auto" (a gate's tpd, a winding ratio) keep their text. Same rule as the app (ui/src/engine/paramtext.ts).
pub fn param_number(ty: &str, id: &str, key: &str, v: &Value) -> Result<Value, String> {
    let Some(s) = v.as_str() else { return Ok(v.clone()) };
    // (a package name such as "0805" is text: the app keeps it on the part, outside p; the keys that name a model or its
    // file stay text whatever they look like: a catalog id such as "7072060977862815" or "0954232024e4669c" reads as a
    // SPICE number, about 750 catalog ids do; the app's MODEL_TEXT_KEYS, ui/src/engine/paramtext.ts)
    const MODEL_TEXT_KEYS: [&str; 8] = ["model", "modelId", "modelLine", "modelText", "lib", "libSource", "title", "pinout"];
    if s.trim().eq_ignore_ascii_case("auto") || key == "pkg" || MODEL_TEXT_KEYS.contains(&key) {
        return Ok(v.clone());
    }
    let k = param_kinds();
    let text = k.text.contains(key);
    let numeric = !text && k.num.get(ty).map(|n| n.contains(key)).unwrap_or(false);
    if !numeric && (text || !spice_number_text(s)) {
        return Ok(v.clone());
    }
    // the value of a resistor, capacitor or inductor reads RKM text ("4k7" is 4.7 k) as ngspice does (HX4-12)
    match bs_engine::params::part_value(ty, key, s).filter(|x| x.is_finite()) {
        Some(x) => Ok(json!(x)),
        None => Err(format!("{id}.{key} is a number: \"{s}\" is not one. Write it as 10n, 100k, 4.7u, 2.2meg or 1e-9 (SPICE scale letters), or null to clear it.")),
    }
}

/// The part catalog's defaults for a part added without them (crates/bs-cli/src/add_defaults.json, generated by
/// tools/headless-defaults/gen.mjs from the editor's catalog): what the library tile and the app's `add` give.
fn add_defaults() -> &'static Value {
    static D: std::sync::OnceLock<Value> = std::sync::OnceLock::new();
    D.get_or_init(|| serde_json::from_str(include_str!("add_defaults.json")).unwrap_or(Value::Null))
}
fn add_type(ty: &str) -> Option<&'static Value> {
    add_defaults()["types"].get(ty)
}
/// Default pins (rotation 0) of a type and variant from the catalog; a subckt is laid out from its pinout instead.
fn add_layout(ty: &str, variant: Option<&str>, p: &Value) -> Option<Vec<Pt>> {
    if ty != "subckt" {
        if let Some(pins) = add_type(ty).and_then(|t| t["pins"].get(variant.unwrap_or(""))).and_then(|v| v.as_array()) {
            let v: Option<Vec<Pt>> = pins.iter().map(pt).collect();
            if v.as_ref().is_some_and(|v| !v.is_empty()) {
                return v;
            }
        }
    }
    crate::symbols::layout(ty, variant, p)
}
/// `p` of an added part: the type's defaults, the variant's, then the caller's own keys (null clears a default), as the app's
/// `add` op does (ui/src/editor/docops.ts). A MOSFET given with its own level-1 values stays level 1 on a power symbol.
fn with_catalog_defaults(ty: &str, variant: Option<&str>, given: Value) -> Value {
    let Some(info) = add_type(ty) else { return given };
    let mut out = Map::new();
    let mut put = |m: &Value| {
        if let Some(m) = m.as_object() {
            for (k, v) in m {
                out.insert(k.clone(), v.clone());
            }
        }
    };
    put(&info["params"]);
    if let Some(v) = variant {
        put(&info["variantParams"][v]);
    }
    let g = given.as_object().cloned().unwrap_or_default();
    let level1 = |k: &str| g.get(k).is_some_and(|v| !v.is_null());
    let is_level1 = ["cgd", "bodyDiode", "rds_on", "level"].iter().any(|k| level1(k)) && g.get("vdmos").map_or(true, |v| v.is_null() || v.as_f64() == Some(0.0));
    if (ty == "nmos" || ty == "pmos") && is_level1 && matches!(variant, Some("power" | "gan" | "sic")) {
        if let Some(vp) = info["variantParams"].as_object() {
            for k in vp.values().filter_map(|o| o.as_object()).flat_map(|o| o.keys()) {
                if !g.contains_key(k) {
                    out.insert(k.clone(), Value::Null);
                }
            }
        }
        if let Some(l1) = add_defaults()["mosLevel1Power"][ty].as_object() {
            for (k, v) in l1 {
                if !g.contains_key(k) {
                    out.insert(k.clone(), v.clone());
                }
            }
        }
    }
    for (k, v) in g {
        out.insert(k, v);
    }
    out.retain(|_, v| !v.is_null());
    if ty == "reg" {
        if let Some(v) = variant {
            out.insert("kind".into(), json!(v));
        }
    }
    Value::Object(out)
}

/// "No part named R9" with the parts there are, or, in an empty circuit, that there are none (HX4-11: "Existing parts: ."
/// when no circuit was open).
fn no_part(id: &str, parts: &[Value]) -> String {
    let ids: Vec<&str> = parts.iter().filter_map(|p| p["id"].as_str()).collect();
    if ids.is_empty() {
        return format!("No part named {id}: the circuit has no parts. Open one first (open_circuit, or bspice app --file <circuit.bsc>).");
    }
    format!("No part named {id}. Existing parts: {}.", ids.join(", "))
}

/// Apply one op in place. Errors are full sentences naming the element.
pub fn apply_op(doc: &mut Value, op: &Value) -> Result<OpOutcome, String> {
    let kind = op.get("op").and_then(|v| v.as_str()).ok_or_else(|| e("Op has no \"op\" field (add, wire, move, rotate, mirror, set, del, bypass, label, probe, doc)."))?;
    let out = |summary: String, ids: Vec<String>| OpOutcome { summary, part_ids: ids, added: vec![] };
    match kind {
        "add" => {
            let src = op.get("part").and_then(|v| v.as_object()).ok_or_else(|| e("Op add needs \"part\": {type, id?, pins? | at?, rot?, variant?, p?}."))?;
            let ty = src.get("type").and_then(|v| v.as_str()).ok_or_else(|| e("Op add: part has no \"type\" (see docs/DEVICES.md)."))?.to_string();
            let taken: HashSet<String> = doc["parts"].as_array().into_iter().flatten().filter_map(|p| p["id"].as_str().map(|s| s.to_string())).collect();
            if let Some(s) = src.get("id").and_then(|v| v.as_str()).filter(|s| bad_part_id(s)) {
                return Err(format!("Part id \"{s}\": a part id cannot hold spaces, \":\" or \"/\"."));
            }
            let id = match src.get("id").and_then(|v| v.as_str()) {
                Some(s) if !s.is_empty() && !taken.contains(s) => s.to_string(),
                _ => next_id(doc, &ty),
            };
            // the variant the library tile gives: the one named, else the type's default (docs/DEVICES.md, tools/headless-defaults)
            let variant: Option<String> = src.get("variant").and_then(|v| v.as_str()).map(|s| s.to_string()).or_else(|| add_type(&ty).and_then(|t| t["defaultVariant"].as_str()).map(|s| s.to_string()));
            let pins: Vec<Pt> = if let Some(p) = src.get("pins").and_then(|v| v.as_array()) {
                p.iter().map(|q| pt(q).ok_or_else(|| format!("Op add {id}: pins must be [x, y] integer grid points.{}", range_note(&Value::Array(p.clone()))))).collect::<Result<_, _>>()?
            } else {
                // a missing `at` means the origin; a malformed one used to be taken for the origin too (part silently misplaced)
                let at = match src.get("at") {
                    None | Some(Value::Null) => [0, 0],
                    Some(v) => pt(v).ok_or_else(|| format!("Op add {id}: `at` must be an [x, y] pair of whole grid units, got {v}.{}", range_note(v)))?,
                };
                if ty == "gnd" {
                    vec![at]
                } else if let Some(off) = add_layout(&ty, variant.as_deref(), src.get("p").unwrap_or(&Value::Null))
                    .or_else(|| (two_pin(&ty) || crate::symbols::is_two_pin(&ty)).then(|| vec![[-2, 0], [2, 0]]))
                {
                    // the symbol catalog's layout (docs/SYMBOLS.md; a two-pin part centred on `at`, a subckt box from its
                    // pinout), turned like the editor does: headless and app give the same circuit (AGENT_API.md)
                    let rot = src.get("rot").and_then(|v| v.as_i64()).unwrap_or(0);
                    let mirror = src.get("mirror").and_then(|v| v.as_bool()).unwrap_or(false);
                    crate::symbols::place(&off, at, rot, mirror)
                } else {
                    return Err(format!(
                        "Op add {id}: type {ty} (variant {}) has no default pin layout in docs/SYMBOLS.md, so headless mode needs explicit \"pins\" in DEVICES.md order (or run the BetterSPICE app, which places symbols).",
                        src.get("variant").and_then(|v| v.as_str()).unwrap_or("default")
                    ));
                }
            };
            let mut part = Map::new();
            part.insert("id".into(), json!(id));
            part.insert("type".into(), json!(ty));
            if let Some(v) = &variant {
                part.insert("variant".into(), json!(v));
            }
            part.insert("pins".into(), pts_json(&pins));
            let mut p = src.get("p").cloned().unwrap_or_else(|| json!({}));
            if let Some(m) = p.as_object_mut() {
                for (k, v) in m.iter_mut() {
                    *v = param_number(&ty, &id, k, v)?;
                }
            }
            let p = with_catalog_defaults(&ty, variant.as_deref(), p);
            part.insert("p".into(), p);
            for (k, v) in src {
                if !["id", "type", "variant", "pins", "p", "at", "rot", "mirror"].contains(&k.as_str()) {
                    part.insert(k.clone(), v.clone());
                }
            }
            let drawn = wires_of(doc);
            doc["parts"].as_array_mut().unwrap().push(Value::Object(part));
            normalize_wires(doc);
            // a two-pin part added onto a wire goes in series with it, as the app's add op puts it, and `splice: false` (a
            // copy) leaves the wire (docops.ts applyOp add)
            if op.get("splice").and_then(|v| v.as_bool()) != Some(false) {
                crate::reroute::splice_parts(doc, &HashSet::from([id.clone()]), &drawn);
            }
            Ok(OpOutcome { summary: format!("Added {id}"), part_ids: vec![id.clone()], added: vec![id] })
        }
        "wire" => {
            let a = need_pt(op, "a")?;
            let b = need_pt(op, "b")?;
            let mut w = wires_of(doc);
            if a[0] == b[0] || a[1] == b[1] {
                w.push([a[0], a[1], b[0], b[1]]);
            } else {
                let c = if op.get("via").and_then(|v| v.as_str()) == Some("vh") { [a[0], b[1]] } else { [b[0], a[1]] };
                w.push([a[0], a[1], c[0], c[1]]);
                w.push([c[0], c[1], b[0], b[1]]);
            }
            set_wires(doc, w);
            normalize_wires(doc);
            Ok(out(format!("Wired ({}, {}) to ({}, {})", a[0], a[1], b[0], b[1]), vec![]))
        }
        "move" => {
            let ids = ids_of(op)?;
            let delta = |k: &str| match op.get(k) {
                None | Some(Value::Null) => Ok(0),
                Some(v) => whole(v).ok_or_else(|| format!("Op move: \"{k}\" must be a whole number of grid units, got {v}.{}", range_note(v))),
            };
            let (dx, dy) = (delta("dx")?, delta("dy")?);
            check_ids(doc, &ids)?;
            transform(doc, &ids, &|q| [q[0] + dx, q[1] + dy]);
            check_range(doc, "This move")?;
            Ok(out(format!("Moved {}", describe(&ids)), ids.into_iter().filter(|i| !i.contains(':')).collect()))
        }
        "rotate" | "mirror" => {
            let ids = ids_of(op)?;
            check_ids(doc, &ids)?;
            let dir = op.get("dir").and_then(|v| v.as_i64()).unwrap_or(1);
            let Some(g) = turn(doc, &ids, kind == "rotate", dir) else {
                return Ok(out(format!("Nothing to {kind}"), vec![]));
            };
            transform(doc, &ids, &*g);
            check_range(doc, &format!("This {kind}"))?;
            let verb = if kind == "rotate" { "Rotated" } else { "Mirrored" };
            Ok(out(format!("{verb} {}", describe(&ids)), ids.into_iter().filter(|i| !i.contains(':')).collect()))
        }
        "set" => {
            let id = op.get("id").and_then(|v| v.as_str()).ok_or_else(|| e("Op set needs \"id\" (a part id, or \"$doc\")."))?.to_string();
            let key = op.get("key").and_then(|v| v.as_str()).ok_or_else(|| format!("Op set on {id} needs \"key\"."))?.to_string();
            let mut value = op.get("value").cloned().unwrap_or(Value::Null);
            if id == "$doc" || id.is_empty() {
                return apply_op(doc, &json!({"op": "doc", "key": key, "value": value}));
            }
            let parts = doc["parts"].as_array_mut().unwrap();
            let idx = parts.iter().position(|p| p["id"].as_str() == Some(&id)).ok_or_else(|| {
                no_part(&id, parts)
            })?;
            match key.as_str() {
                "id" => {
                    let nid = value.as_str().unwrap_or("").to_string();
                    if bad_part_id(&nid) {
                        return Err(format!("Cannot rename {id} to \"{nid}\": a part id cannot hold spaces, \":\" or \"/\"."));
                    }
                    if nid.is_empty() || parts.iter().any(|p| p["id"].as_str() == Some(&nid)) {
                        return Err(format!("Cannot rename {id} to \"{nid}\": the id is empty or already used."));
                    }
                    parts[idx]["id"] = json!(nid);
                    for pr in doc["probes"].as_array_mut().unwrap() {
                        if pr.get("part").and_then(|v| v.as_str()) == Some(&id) {
                            pr["part"] = json!(nid);
                        }
                    }
                    return Ok(out(format!("Renamed {id} to {nid}"), vec![nid]));
                }
                "type" => {
                    // switch a source in place, values carried over (ui/src/editor/retype.ts retypePart)
                    let to = value.as_str().map(|t| t.to_string()).unwrap_or_else(|| value.to_string());
                    let from = parts[idx]["type"].as_str().unwrap_or("").to_string();
                    if from == to {
                        return Ok(out(format!("{id} is already {to}"), vec![id]));
                    }
                    let p_old = parts[idx].get("p").cloned().unwrap_or_else(|| json!({}));
                    let np = retype_params(&from, &to, &p_old).ok_or_else(|| {
                        if matches!(from.as_str(), "vfunc" | "ifunc" | "vsquare") || matches!(to.as_str(), "vfunc" | "ifunc" | "vsquare") {
                            format!("Cannot change {id} from {from} to {to} headless: the function generator and square sources switch in the BetterSPICE app. Headless: DC, sine, pulse, PWL, battery, DC current and sine current sources.")
                        } else {
                            format!("Cannot change {id} from {from} to {to}: only sources can switch type in place (DC, sine, pulse, PWL, battery, DC/sine current).")
                        }
                    })?;
                    parts[idx]["type"] = json!(to);
                    parts[idx]["p"] = np;
                    if to == "battery" {
                        parts[idx]["variant"] = json!("liion");
                    } else if let Some(o) = parts[idx].as_object_mut() {
                        o.remove("variant");
                    }
                    return Ok(out(format!("Changed {id} from {from} to {to}"), vec![id]));
                }
                "variant" => parts[idx]["variant"] = value.clone(),
                // the part's bypass is not a parameter: the bypass op checks it (open, short on two pins, null)
                "bypass" => return apply_op(doc, &json!({"op": "bypass", "ids": [id], "mode": value})),
                "pins" => {
                    let ok = value.as_array().map(|a| a.iter().all(|q| pt(q).is_some())).unwrap_or(false);
                    if !ok {
                        return Err(format!("Op set {id}.pins: value must be an array of [x, y] integer grid points."));
                    }
                    parts[idx]["pins"] = value.clone();
                    normalize_wires(doc);
                }
                _ => {
                    let ty = parts[idx]["type"].as_str().unwrap_or("").to_string();
                    value = param_number(&ty, &id, &key, &value)?;
                    let p = &mut parts[idx];
                    if !p.get("p").map(|v| v.is_object()).unwrap_or(false) {
                        p["p"] = json!({});
                    }
                    if value.is_null() {
                        p["p"].as_object_mut().unwrap().remove(&key);
                    } else {
                        p["p"][&key] = value.clone();
                    }
                }
            }
            Ok(out(format!("Set {id}.{key} = {value}"), vec![id]))
        }
        "bypass" => {
            // leave parts out of the simulation without deleting them (ui/src/editor/docops.ts bypassOp, the same rules)
            let mut ids: Vec<String> = match op.get("id").and_then(|v| v.as_str()) {
                Some(id) => vec![id.to_string()],
                None => ids_of(op).map_err(|_| e("Op bypass needs \"ids\": the part ids, and \"mode\": \"open\", \"short\" or null (back in the circuit)."))?.into_iter().collect(),
            };
            ids.sort();
            let mode = match op.get("mode") {
                None | Some(Value::Null) => None,
                Some(Value::String(m)) if m == "open" || m == "short" => Some(m.clone()),
                Some(other) => return Err(format!("Op bypass \"mode\" is \"open\", \"short\" or null (back in the circuit), not {other}.")),
            };
            let parts = doc["parts"].as_array_mut().unwrap();
            let mut idx = Vec::new();
            for id in &ids {
                let k = parts.iter().position(|p| p["id"].as_str() == Some(id)).ok_or_else(|| no_part(id, parts))?;
                let n = parts[k]["pins"].as_array().map(|a| a.len()).unwrap_or(0);
                if mode.is_some() && parts[k]["type"] == "gnd" {
                    return Err(format!("{id} is a ground symbol, which cannot be bypassed."));
                }
                if mode.as_deref() == Some("short") && n != 2 {
                    return Err(format!("{id} has {n} pins, so it cannot be bypassed as a short: only a two-pin part can be. Bypass it as open."));
                }
                idx.push(k);
            }
            for &k in &idx {
                let o = parts[k].as_object_mut().unwrap();
                match &mode {
                    Some(m) => {
                        o.insert("bypass".into(), json!(m));
                    }
                    None => {
                        o.remove("bypass");
                    }
                }
            }
            let list = ids.join(", ");
            let summary = match &mode {
                Some(m) => format!("Bypassed {list} ({m})"),
                None => format!("Put {list} back in the circuit"),
            };
            Ok(out(summary, ids))
        }
        "del" => {
            let ids = ids_of(op)?;
            check_ids(doc, &ids)?;
            doc["parts"].as_array_mut().unwrap().retain(|p| !ids.contains(p["id"].as_str().unwrap_or("")));
            let w: Vec<[i64; 4]> = wires_of(doc).into_iter().filter(|w| !ids.contains(&wire_id(*w))).collect();
            set_wires(doc, w);
            doc["labels"].as_array_mut().unwrap().retain(|l| {
                let (Some(n), Some(a)) = (l["name"].as_str(), l.get("at").and_then(pt)) else { return true };
                !ids.contains(&label_id(n, a))
            });
            // a probe without its own colour shows the colour of its place: removing one keeps the others' colours (keepColours)
            let before: Vec<Value> = doc["probes"].as_array().cloned().unwrap_or_default();
            doc["probes"].as_array_mut().unwrap().retain(|p| {
                let lab = format!("p:{}", p["label"].as_str().unwrap_or(""));
                let part = p.get("part").and_then(|v| v.as_str()).unwrap_or("");
                !ids.contains(&lab) && !ids.contains(part)
            });
            let was: std::collections::HashMap<String, String> = before.iter().enumerate().filter(|(_, p)| probe_own_colour(p).is_none()).map(|(j, p)| (p["label"].as_str().unwrap_or("").to_string(), probe_colour(p, j))).collect();
            for (j, p) in doc["probes"].as_array_mut().unwrap().iter_mut().enumerate() {
                if let Some(c) = was.get(p["label"].as_str().unwrap_or("")) {
                    if *c != probe_colour(p, j) {
                        p["color"] = json!(c);
                    }
                }
            }
            Ok(out(format!("Deleted {}", describe(&ids)), ids.into_iter().filter(|i| !i.contains(':')).collect()))
        }
        "label" => {
            let name = op.get("name").and_then(|v| v.as_str()).ok_or_else(|| e("Op label needs \"name\"."))?.to_string();
            let at = need_pt(op, "at")?;
            let mut lab = json!({"name": name, "at": at});
            // a hand-set direction (r, l, u, d), as the editor's label op keeps it
            if let Some(dir) = op.get("dir").and_then(|v| v.as_str()).filter(|d| matches!(*d, "r" | "l" | "u" | "d")) {
                lab["dir"] = json!(dir);
                lab["dirHand"] = json!(true);
            }
            doc["labels"].as_array_mut().unwrap().push(lab);
            normalize_wires(doc);
            Ok(out(format!("Label {name} at ({}, {})", at[0], at[1]), vec![]))
        }
        "probe" => {
            let mut pr = op.get("probe").cloned().filter(|v| v.is_object()).ok_or_else(|| e("Op probe needs \"probe\": {label, kind: v|i|vd, at? | part?}."))?;
            // the editor's checks (docops.ts): a point is an integer grid point; an empty label is "probe"; a probe without a
            // valid kind gets one as a file's does (without it the probe read null for good)
            for k in ["at", "ref"] {
                if let Some(v) = pr.get(k) {
                    if pt(v).is_none() {
                        return Err(format!("probe.{k} must be an [x, y] integer grid point, got {v}."));
                    }
                }
            }
            if !matches!(pr.get("kind").and_then(|k| k.as_str()), Some("v" | "vd" | "i")) {
                let (has_at, has_ref, has_part) = (pr.get("at").is_some_and(|v| !v.is_null()), pr.get("ref").is_some_and(|v| !v.is_null()), pr.get("part").is_some_and(|v| !v.is_null() && v != ""));
                pr["kind"] = json!(if has_part && !has_at { "i" } else if has_at && has_ref { "vd" } else { "v" });
            }
            let mut label = pr.get("label").and_then(|v| v.as_str()).filter(|s| !s.is_empty()).unwrap_or("probe").to_string();
            let used: HashSet<String> = doc["probes"].as_array().into_iter().flatten().filter_map(|p| p["label"].as_str().map(|s| s.to_string())).collect();
            if used.contains(&label) {
                let mut k = 2;
                while used.contains(&format!("{label} {k}")) {
                    k += 1;
                }
                label = format!("{label} {k}");
            }
            pr["label"] = json!(label);
            // quantity: v | i | vi. One probe that measures a voltage, a current or both. Both are stored as two ordinary
            // probes (a voltage and a current probe) that share a "pair" id, so older readers see the same two probes
            let qty = pr.get("quantity").and_then(|v| v.as_str()).unwrap_or("").to_string();
            if let Some(o) = pr.as_object_mut() {
                o.remove("quantity");
            }
            if !qty.is_empty() && !matches!(qty.as_str(), "v" | "i" | "vi") {
                return Err(e("Probe quantity must be \"v\", \"i\" or \"vi\" (voltage, current, both)."));
            }
            if !qty.is_empty() {
                let two_pin = |p: &Value| p["pins"].as_array().map(|a| a.len() == 2).unwrap_or(false) && p["type"].as_str() != Some("gnd");
                let mut part = pr.get("part").and_then(|v| v.as_str()).map(|s| s.to_string());
                let mut at = pr.get("at").cloned().filter(|v| v.is_array());
                if part.is_none() && qty != "v" {
                    if let Some(a) = &at {
                        part = doc["parts"].as_array().into_iter().flatten().find(|p| two_pin(p) && p["pins"].as_array().map(|ps| ps.iter().any(|q| q == a)).unwrap_or(false)).and_then(|p| p["id"].as_str().map(|s| s.to_string()));
                    }
                }
                if at.is_none() {
                    if let Some(pid) = &part {
                        // the pin whose current the probe reads (0 when left out): a pair's voltage is that same pin's
                        let k = pr.get("pin").and_then(|k| k.as_u64()).unwrap_or(0) as usize;
                        at = doc["parts"].as_array().into_iter().flatten().find(|p| p["id"].as_str() == Some(pid.as_str())).and_then(|p| p["pins"].get(k).or_else(|| p["pins"].get(0)).cloned());
                    }
                }
                if qty != "v" && part.is_none() {
                    return Err(e("A probe with quantity i or vi needs \"part\" (the two-pin part whose current it shows), or \"at\" on a pin of one."));
                }
                if qty != "i" && at.is_none() {
                    return Err(e("A probe with quantity v or vi needs \"at\" (the point whose voltage it shows)."));
                }
                let scope = pr.get("scope").cloned();
                let mut list: Vec<Value> = vec![];
                let pair = format!("pr{}", doc["probes"].as_array().map(|a| a.len()).unwrap_or(0) + 1);
                let mut v = json!({"label": label, "kind": "v", "at": at});
                let mut c = json!({"label": format!("I {}", part.clone().unwrap_or_default()), "kind": "i", "part": part});
                for extra in ["value", "tag", "color"] {
                    if let Some(x) = pr.get(extra) {
                        v[extra] = x.clone();
                        c[extra] = x.clone();
                    }
                }
                if let Some(s) = &scope {
                    v["scope"] = s.clone();
                    c["scope"] = s.clone();
                }
                // the pin of a multi-pin part whose current the probe reads (docs/ARCHITECTURE.md, 0 when left out)
                if let Some(k) = pr.get("pin").filter(|k| k.is_u64()) {
                    c["pin"] = k.clone();
                }
                if qty == "vi" {
                    v["pair"] = json!(pair);
                    c["pair"] = json!(pair);
                }
                if qty != "i" {
                    list.push(v);
                }
                if qty != "v" {
                    if qty == "i" {
                        c["label"] = json!(label);
                    }
                    list.push(c);
                }
                let mut made = vec![];
                for mut p in list {
                    let base = p["label"].as_str().unwrap_or("probe").to_string();
                    let used: HashSet<String> = doc["probes"].as_array().into_iter().flatten().filter_map(|q| q["label"].as_str().map(|s| s.to_string())).collect();
                    let mut l = base.clone();
                    let mut k = 2;
                    while used.contains(&l) {
                        l = format!("{base} {k}");
                        k += 1;
                    }
                    p["label"] = json!(l);
                    made.push(l);
                    push_probe(doc, p);
                }
                let ids = part.into_iter().collect();
                return Ok(out(format!("Probe {}", made.join(" and ")), ids));
            }
            let ids = pr.get("part").and_then(|v| v.as_str()).map(|s| vec![s.to_string()]).unwrap_or_default();
            push_probe(doc, pr);
            Ok(out(format!("Probe {label}"), ids))
        }
        "doc" => {
            let key = op.get("key").and_then(|v| v.as_str()).ok_or_else(|| e("Op doc needs \"key\" (name, description, category, sim.<key>)."))?.to_string();
            let value = op.get("value").cloned().unwrap_or(Value::Null);
            // the document's own lists and version have ops of their own: overwriting one left the next op of the batch
            // without its list (a panic) and the next call with an empty circuit
            if matches!(key.as_str(), "bsc" | "parts" | "wires" | "labels" | "probes") {
                return Err(format!("Op doc cannot set \"{key}\": it is the document's own structure. Use the add, wire, label, probe, move and del ops."));
            }
            if let Some(k) = key.strip_prefix("sim.") {
                if !doc.get("sim").map(|v| v.is_object()).unwrap_or(false) {
                    doc["sim"] = json!({});
                }
                doc["sim"][k] = value.clone();
            } else {
                doc[&key] = value.clone();
            }
            Ok(out(format!("Set {key} = {value}"), vec![]))
        }
        "pindir" => {
            // a module pin's direction is a label (drawing, sorting, monitoring): it never changes the solved circuit
            let path = op.get("sheet").and_then(|v| v.as_str()).ok_or_else(|| e("Op pindir needs \"sheet\": the id of a module (\"S1\", or \"S1/S2\" for one inside another) as get_circuit lists them."))?;
            let pin = op.get("pin").and_then(|v| v.as_str()).ok_or_else(|| e("Op pindir needs \"pin\": the name of a pin of that module."))?;
            let dir = match op.get("dir") {
                Some(Value::String(d)) if matches!(d.as_str(), "in" | "out" | "io") => Some(d.clone()),
                Some(Value::Null) => None,
                _ => return Err(e("Op pindir needs \"dir\": \"in\", \"out\", \"io\" (both), or null to clear it.")),
            };
            let sh = sheet_at(doc, path).ok_or_else(|| format!("There is no module \"{path}\" (get_circuit lists the sheets)."))?;
            let pins = sh.get_mut("pins").and_then(|v| v.as_array_mut());
            let p = pins.and_then(|ps| ps.iter_mut().find(|p| p["name"].as_str() == Some(pin))).ok_or_else(|| format!("Module {path} has no pin \"{pin}\"."))?;
            match &dir {
                Some(d) => p["dir"] = json!(d),
                None => {
                    if let Some(o) = p.as_object_mut() {
                        o.remove("dir");
                    }
                }
            }
            Ok(out(format!("Pin {pin} of {path}: {}", dir.as_deref().unwrap_or("no direction")), vec![]))
        }
        "modpins" | "subcircuit" => Err(format!("Op {kind} needs the BetterSPICE app open: it edits the box, its wiring and the circuit inside together. Headless mode can set a pin's direction ({{op:'pindir', sheet:'S1', pin:'IN1', dir:'in'|'out'|'io'|null}}) and edit the parts of the circuit.")),
        other => Err(format!("Unknown op \"{other}\". Use add, wire, move, rotate, mirror, set, del, bypass, label, probe, doc or pindir.")),
    }
}

/// The module `path` ("S1", or "S1/S2" for one inside another) of a document.
fn sheet_at<'a>(doc: &'a mut Value, path: &str) -> Option<&'a mut Value> {
    let ids: Vec<&str> = path.split('/').collect();
    let mut cur = doc;
    for (k, id) in ids.iter().enumerate() {
        let sh = cur.get_mut("sheets")?.as_array_mut()?.iter_mut().find(|s| s["id"].as_str() == Some(*id))?;
        if k + 1 == ids.len() {
            return Some(sh);
        }
        cur = sh.get_mut("doc")?;
    }
    None
}

/// A part id with a space, ':' or '/' is refused (docops.ts): '/' joins sheet paths and ':' starts element ids.
fn bad_part_id(s: &str) -> bool {
    s.chars().any(|c| c.is_whitespace() || c == ':' || c == '/')
}

fn two_pin(ty: &str) -> bool {
    matches!(ty, "res" | "cap" | "ind" | "switch" | "fuse" | "vdc" | "vsin" | "vpulse" | "vpwl" | "idc" | "isin" | "battery" | "diode" | "led")
}

fn check_ids(doc: &Value, ids: &HashSet<String>) -> Result<(), String> {
    let mut known: HashSet<String> = HashSet::new();
    for p in doc["parts"].as_array().into_iter().flatten() {
        if let Some(s) = p["id"].as_str() {
            known.insert(s.to_string());
        }
    }
    for w in wires_of(doc) {
        known.insert(wire_id(w));
    }
    for l in doc["labels"].as_array().into_iter().flatten() {
        if let (Some(n), Some(a)) = (l["name"].as_str(), l.get("at").and_then(pt)) {
            known.insert(label_id(n, a));
        }
    }
    for p in doc["probes"].as_array().into_iter().flatten() {
        known.insert(format!("p:{}", p["label"].as_str().unwrap_or("")));
    }
    let missing: Vec<&String> = ids.iter().filter(|i| !known.contains(*i)).collect();
    if !missing.is_empty() {
        let mut m: Vec<String> = missing.into_iter().cloned().collect();
        m.sort();
        return Err(format!(
            "Unknown element id(s): {}. Use part ids, w:x1,y1,x2,y2 for wires, l:name@x,y for labels, p:label for probes (get_circuit lists them).",
            m.join(", ")
        ));
    }
    Ok(())
}

/// The probes with a read-only "quantity" ("v", "i" or "vi" when a voltage and a current probe share a pair).
fn probes_with_quantity(doc: &Value) -> Value {
    let list: Vec<Value> = doc["probes"].as_array().into_iter().flatten().cloned().collect();
    let out: Vec<Value> = list
        .iter()
        .map(|p| {
            let pair = p.get("pair").and_then(|v| v.as_str()).unwrap_or("");
            let is_i = p["kind"].as_str() == Some("i");
            let both = !pair.is_empty() && list.iter().any(|q| !std::ptr::eq(q, p) && q.get("pair").and_then(|v| v.as_str()) == Some(pair) && (q["kind"].as_str() == Some("i")) != is_i);
            let mut x = p.clone();
            x["quantity"] = json!(if both { "vi" } else if is_i { "i" } else { "v" });
            x
        })
        .collect();
    Value::Array(out)
}

fn describe(ids: &HashSet<String>) -> String {
    let mut v: Vec<&String> = ids.iter().collect();
    v.sort();
    let names: Vec<String> = v.iter().map(|s| s.to_string()).collect();
    if names.len() > 5 {
        format!("{} and {} more", names[..4].join(", "), names.len() - 4)
    } else {
        names.join(", ")
    }
}

/// Parameters of source type `to` that reproduce what `from` did (ui/src/editor/retype.ts retypeParams), for the
/// types a headless run can switch; `None` for any other pair.
fn retype_params(from: &str, to: &str, p: &Value) -> Option<Value> {
    const T: [&str; 7] = ["vdc", "vsin", "vpulse", "vpwl", "battery", "idc", "isin"];
    if !T.contains(&from) || !T.contains(&to) {
        return None;
    }
    let num = |k: &str, d: f64| -> f64 {
        match p.get(k) {
            Some(Value::Number(n)) => n.as_f64().filter(|x| x.is_finite()).unwrap_or(d),
            Some(Value::String(s)) => {
                let t = s.trim();
                if t.is_empty() { 0.0 } else { t.parse::<f64>().ok().filter(|x| x.is_finite()).unwrap_or(d) }
            }
            _ => d,
        }
    };
    let (lo, hi, dc, freq) = match from {
        "vdc" | "battery" => { let v = num("v", if from == "battery" { 3.7 } else { 5.0 }); (v, v, v, num("freq", f64::NAN)) }
        "idc" => { let i = num("i", 1e-3); (i, i, i, f64::NAN) }
        "vsin" | "isin" => { let a = num("amp", if from == "vsin" { 5.0 } else { 1e-3 }); let o = num("offset", 0.0); (o - a, o + a, a, num("freq", 50.0)) }
        "vpulse" => { let v1 = num("v1", 0.0); let v2 = num("v2", 5.0); let per = num("period", 1e-5); (v1, v2, v2, if per > 0.0 { 1.0 / per } else { f64::NAN }) }
        _ => {
            let vs: Vec<f64> = p.get("points").and_then(|v| v.as_array()).map(|a| a.iter().map(|q| match q.get(1) {
                Some(Value::Number(n)) => n.as_f64().filter(|x| x.is_finite()).unwrap_or(0.0),
                Some(Value::String(s)) => s.trim().parse::<f64>().ok().filter(|x| x.is_finite()).unwrap_or(0.0),
                _ => 0.0,
            }).collect()).unwrap_or_default();
            let hi = if vs.is_empty() { 5.0 } else { vs.iter().cloned().fold(f64::NEG_INFINITY, f64::max) };
            let lo = if vs.is_empty() { 0.0 } else { vs.iter().cloned().fold(f64::INFINITY, f64::min) };
            (lo, hi, hi, f64::NAN)
        }
    };
    let cur = |t: &str| matches!(t, "idc" | "isin");
    let same = cur(to) == cur(from);
    let f = if freq.is_finite() && freq > 0.0 { freq } else { 50.0 };
    let prec6 = |x: f64| format!("{:.5e}", x).parse::<f64>().unwrap_or(x);
    let mut out = serde_json::Map::new();
    for k in ["ac", "acmag", "acphase", "label", "note"] {
        if let Some(v) = p.get(k) {
            out.insert(k.into(), v.clone());
        }
    }
    match to {
        "vdc" => { out.insert("v".into(), json!(if same { dc } else { 5.0 })); }
        "battery" => {
            if same { out.insert("v".into(), json!(dc)); }
            out.insert("r".into(), json!(num("r", 0.05)));
            if let Some(c) = p.get("capacity_ah") { out.insert("capacity_ah".into(), c.clone()); }
        }
        "idc" => { out.insert("i".into(), json!(if same { dc } else { 1e-3 })); }
        "vsin" | "isin" => {
            let swing = if same { (hi - lo) / 2.0 } else { 0.0 };
            let amp = if same { if swing > 0.0 { swing } else { dc.abs() } } else if to == "vsin" { 5.0 } else { 1e-3 };
            out.insert("amp".into(), json!(amp));
            out.insert("freq".into(), json!(if matches!(from, "vsin" | "isin" | "vpulse") { f } else { num("freq", 50.0) }));
            out.insert("offset".into(), json!(if same && swing > 0.0 { (hi + lo) / 2.0 } else { 0.0 }));
            if let Some(ph) = p.get("phase") {
                if matches!(from, "vsin" | "isin") { out.insert("phase".into(), ph.clone()); }
            }
        }
        "vpulse" => {
            let per = 1.0 / f;
            out.insert("v1".into(), json!(if same && hi != lo { lo } else { 0.0 }));
            out.insert("v2".into(), json!(if same { hi } else { 5.0 }));
            out.insert("period".into(), json!(prec6(per)));
            out.insert("width".into(), json!(prec6(per / 2.0)));
            for k in ["delay", "rise", "fall"] {
                if let Some(v) = p.get(k) { out.insert(k.into(), v.clone()); }
            }
        }
        _ => {
            if from == "vpwl" {
                out.insert("points".into(), p.get("points").cloned().unwrap_or(Value::Null));
            } else {
                let (l, h) = if same { (lo, hi) } else { (0.0, 5.0) };
                let per = 1.0 / f;
                out.insert("points".into(), if l == h { json!([[0, h]]) } else { json!([[0, l], [per / 4.0, h], [per / 2.0, h], [3.0 * per / 4.0, l]]) });
            }
        }
    }
    Some(Value::Object(out))
}

/// Apply a batch atomically: on any error the document is unchanged and the error names the op index.
/// The trace colours, in the order new probes take them (ui/src/engine/probeName.ts PROBE_COLOURS).
const PROBE_COLOURS: [&str; 6] = ["var(--tr1)", "var(--tr2)", "var(--tr3)", "var(--tr4)", "var(--tr5)", "var(--tr6)"];

fn probe_own_colour(p: &Value) -> Option<String> {
    p["color"].as_str().map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
}

/// A probe's colour: its own, else the one of its place `j` in the list (probeColour).
fn probe_colour(p: &Value, j: usize) -> String {
    probe_own_colour(p).unwrap_or_else(|| PROBE_COLOURS[j % PROBE_COLOURS.len()].to_string())
}

/// The colour a new probe takes: that of its place at the end of the list unless another probe shows it, then the first
/// trace colour nobody shows (nextProbeColour).
fn next_probe_colour(probes: &[Value]) -> String {
    let used: HashSet<String> = probes.iter().enumerate().map(|(j, p)| probe_colour(p, j)).collect();
    let by_place = PROBE_COLOURS[probes.len() % PROBE_COLOURS.len()];
    if !used.contains(by_place) {
        return by_place.to_string();
    }
    PROBE_COLOURS.iter().find(|c| !used.contains(**c)).unwrap_or(&by_place).to_string()
}

/// Add a probe with its colour stored once, as the app does (withColours).
fn push_probe(doc: &mut Value, mut p: Value) {
    if probe_own_colour(&p).is_none() {
        let c = next_probe_colour(doc["probes"].as_array().map(|a| a.as_slice()).unwrap_or(&[]));
        p["color"] = json!(c);
    }
    doc["probes"].as_array_mut().unwrap().push(p);
}

pub fn apply_ops(doc: &mut Value, ops: &[Value]) -> Result<Vec<OpOutcome>, String> {
    let mut work = doc.clone();
    normalize(&mut work)?;
    let mut outs = vec![];
    for (i, op) in ops.iter().enumerate() {
        match apply_op(&mut work, op) {
            Ok(o) => outs.push(o),
            Err(m) => return Err(format!("ops[{i}] ({}) rejected, nothing was changed: {m}", op.get("op").and_then(|v| v.as_str()).unwrap_or("?"))),
        }
    }
    *doc = work;
    Ok(outs)
}

/// A compact listing of the document for agents: parts with pins, wires and labels with ids.
pub fn summary(doc: &Value) -> Value {
    let parts: Vec<Value> = doc["parts"].as_array().into_iter().flatten().cloned().collect();
    let wires: Vec<Value> = wires_of(doc).into_iter().map(|w| json!({"id": wire_id(w), "a": [w[0], w[1]], "b": [w[2], w[3]]})).collect();
    let labels: Vec<Value> = doc["labels"].as_array().into_iter().flatten().filter_map(|l| {
        let n = l["name"].as_str()?;
        let a = l.get("at").and_then(pt)?;
        Some(json!({"id": label_id(n, a), "name": n, "at": a}))
    }).collect();
    let mut by_type: BTreeMap<String, usize> = BTreeMap::new();
    for p in &parts {
        *by_type.entry(p["type"].as_str().unwrap_or("?").to_string()).or_default() += 1;
    }
    let sheets = sheets_summary(doc, "");
    // parts left out of the simulation ("bypass": "open" / "short"); each part's own entry carries its "bypass"
    let bypassed = parts.iter().filter(|p| p.get("bypass").is_some_and(|b| !b.is_null())).count();
    let mut v = json!({ "name": doc["name"], "counts": { "parts": parts.len(), "wires": wires.len(), "labels": labels.len(), "sheets": sheets.len(), "bypassed": bypassed, "byType": by_type }, "parts": parts, "wires": wires, "labels": labels, "probes": probes_with_quantity(doc), "sim": doc["sim"] });
    if !sheets.is_empty() {
        v["sheets"] = Value::Array(sheets);
    }
    v
}

/// The modules (sheet boxes) of a document: id, name, place, size, and every pin with its side, its point and its
/// direction ("in", "out", "io"; a pin with none stored is "io", `dirSet` false), and what is inside (nested modules
/// are listed with the path of their id, "S1/S2").
fn sheets_summary(doc: &Value, prefix: &str) -> Vec<Value> {
    let mut out = vec![];
    for sh in doc["sheets"].as_array().into_iter().flatten() {
        let id = sh["id"].as_str().unwrap_or("?");
        let path = format!("{prefix}{id}");
        let at = sh.get("at").and_then(pt).unwrap_or([0, 0]);
        let size = sh.get("size").and_then(pt).unwrap_or([0, 0]);
        let pins: Vec<Value> = sh["pins"].as_array().into_iter().flatten().map(|p| {
            let off = p["offset"].as_i64().unwrap_or(0);
            let at_pin = match p["side"].as_str().unwrap_or("l") {
                "r" => [at[0] + size[0], at[1] + off],
                "t" => [at[0] + off, at[1]],
                "b" => [at[0] + off, at[1] + size[1]],
                _ => [at[0], at[1] + off],
            };
            let stored = p["dir"].as_str().filter(|d| matches!(*d, "in" | "out" | "io"));
            json!({"name": p["name"], "side": p["side"], "offset": p["offset"], "at": at_pin, "dir": stored.unwrap_or("io"), "dirSet": stored.is_some()})
        }).collect();
        let child = sh.get("doc").filter(|d| d.is_object());
        let mut e = json!({"id": path, "name": sh["name"], "at": at, "size": size, "pins": pins});
        if let Some(f) = sh.get("file") {
            e["file"] = f.clone();
        }
        match child {
            Some(c) => {
                e["inside"] = json!({"parts": c["parts"].as_array().map(|a| a.len()).unwrap_or(0), "wires": c["wires"].as_array().map(|a| a.len()).unwrap_or(0), "ports": c["ports"].as_array().map(|a| a.len()).unwrap_or(0), "sheets": c["sheets"].as_array().map(|a| a.len()).unwrap_or(0)});
                let nested = sheets_summary(c, &format!("{path}/"));
                out.push(e);
                out.extend(nested);
            }
            None => {
                e["inside"] = Value::Null; // a sheet file that is not loaded
                out.push(e);
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    /// HO8: `"bsc": 1.0` opens as in the app (a JSON number equal to 1) and is written back as 1; 1.5 and 2 are refused.
    #[test]
    fn a_format_version_written_as_a_float_one_is_version_one() {
        let mut d = json!({"bsc": 1.0, "parts": []});
        normalize(&mut d).unwrap();
        assert_eq!(d["bsc"].to_string(), "1");
        for bad in [json!(1.5), json!(2), json!("1"), json!(null)] {
            let e = normalize(&mut json!({"bsc": bad.clone(), "parts": []})).unwrap_err();
            assert_eq!(e, format!("Unsupported .bsc version: \"bsc\" is {bad}, expected 1."));
        }
    }

    #[test]
    fn engineering_text_for_a_numeric_parameter_is_stored_as_its_number() {
        let mut d = json!({"bsc": 1, "parts": [], "wires": [], "labels": [], "probes": []});
        apply_op(&mut d, &json!({"op": "add", "part": {"type": "cap", "id": "C1", "at": [0, 0], "p": {"c": "10n"}}})).unwrap();
        assert_eq!(d["parts"][0]["p"]["c"], json!(1e-8));
        apply_op(&mut d, &json!({"op": "add", "part": {"type": "res", "id": "R1", "at": [4, 0]}})).unwrap();
        apply_op(&mut d, &json!({"op": "set", "id": "R1", "key": "r", "value": "100k"})).unwrap();
        assert_eq!(d["parts"][1]["p"]["r"], json!(1e5));
        apply_op(&mut d, &json!({"op": "set", "id": "R1", "key": "r", "value": "2.2meg"})).unwrap();
        assert_eq!(d["parts"][1]["p"]["r"], json!(2.2e6));
        // text that is not a number is refused, and the part keeps its value
        let e = apply_op(&mut d, &json!({"op": "set", "id": "R1", "key": "r", "value": "abc"})).unwrap_err();
        assert!(e.contains("R1.r is a number") && e.contains("10n, 100k"), "{e}");
        assert_eq!(d["parts"][1]["p"]["r"], json!(2.2e6));
        // text keys, model names, "auto" and package names stay text; an unknown key takes a number only when it is one
        apply_op(&mut d, &json!({"op": "add", "part": {"type": "npn", "id": "Q1", "pins": [[10, 0], [8, 2], [10, 4]], "p": {"model": "2N3904", "cje": "10p"}}})).unwrap();
        assert_eq!(d["parts"][2]["p"]["model"], json!("2N3904"));
        assert_eq!(d["parts"][2]["p"]["cje"], json!(1e-11));
        apply_op(&mut d, &json!({"op": "set", "id": "Q1", "key": "pkg", "value": "0805"})).unwrap();
        assert_eq!(d["parts"][2]["p"]["pkg"], json!("0805"));
        apply_op(&mut d, &json!({"op": "set", "id": "Q1", "key": "tpd", "value": "auto"})).unwrap();
        assert_eq!(d["parts"][2]["p"]["tpd"], json!("auto"));
        assert!(spice_number_text("4.7 kOhm") && spice_number_text("-1e-3") && !spice_number_text("2N3904") && !spice_number_text("abc") && !spice_number_text(""));
    }

    /// Catalog ids that read as SPICE numbers ("7072060977862815", "0954232024e4669c") stay text: stored as a number the
    /// model was lost, and an exponent past the f64 range refused the whole op.
    #[test]
    fn a_model_reference_keeps_its_text() {
        let mut d = json!({"bsc": 1, "parts": [], "wires": [], "labels": [], "probes": []});
        apply_op(&mut d, &json!({"op": "add", "part": {"type": "diode", "id": "D1", "pins": [[0, 0], [0, 4]], "p": {"modelId": "7072060977862815", "lib": "123", "cjo": "10p"}}})).unwrap();
        assert_eq!(d["parts"][0]["p"]["modelId"], json!("7072060977862815"));
        assert_eq!(d["parts"][0]["p"]["lib"], json!("123"));
        assert_eq!(d["parts"][0]["p"]["cjo"], json!(1e-11));
        apply_op(&mut d, &json!({"op": "set", "id": "D1", "key": "modelId", "value": "0954232024e4669c"})).unwrap();
        assert_eq!(d["parts"][0]["p"]["modelId"], json!("0954232024e4669c"));
    }

    #[test]
    fn add_wire_move_delete() {
        let mut d = empty_doc("t");
        apply_ops(&mut d, &[
            // centred on `at` and turned a quarter, as the editor places them: pins (0, 0)-(0, 4) and (4, 0)-(4, 4)
            json!({"op": "add", "part": {"type": "res", "at": [0, 2], "rot": 1}}),
            json!({"op": "add", "part": {"type": "res", "at": [4, 2], "rot": 1}}),
            json!({"op": "wire", "a": [0, 4], "b": [4, 4]}),
        ]).unwrap();
        assert_eq!(d["parts"][1]["id"], "R2");
        apply_ops(&mut d, &[json!({"op": "move", "ids": ["R2"], "dx": 2, "dy": 0})]).unwrap();
        // the wire followed R2's lower pin to (6, 4)
        assert!(wires_of(&d).iter().any(|w| (w[2], w[3]) == (6, 4) || (w[0], w[1]) == (6, 4)), "{:?}", wires_of(&d));
        let err = apply_ops(&mut d, &[json!({"op": "del", "ids": ["R9"]})]).unwrap_err();
        assert!(err.contains("R9"), "{err}");
        apply_ops(&mut d, &[json!({"op": "set", "id": "R1", "key": "r", "value": 2200})]).unwrap();
        assert_eq!(d["parts"][0]["p"]["r"], 2200);
    }

    #[test]
    fn a_malformed_at_is_an_error_not_the_origin() {
        let mut d = empty_doc("t");
        for bad in [json!([1.5, 2]), json!(["4", "5"]), json!([1]), json!("4,5"), json!({"x": 1})] {
            let e = apply_ops(&mut d, &[json!({"op": "add", "part": {"type": "res", "at": bad}})]).unwrap_err();
            assert!(e.contains("`at` must be an [x, y] pair"), "{bad}: {e}");
        }
        assert!(d["parts"].as_array().unwrap().is_empty(), "nothing was added");
        // whole numbers spelled as floats (Python's 10.0) are fine, and a missing `at` is still the origin
        apply_ops(&mut d, &[json!({"op": "add", "part": {"type": "res", "at": [10.0, 4.0]}}), json!({"op": "add", "part": {"type": "res"}})]).unwrap();
        assert_eq!(d["parts"][0]["pins"], json!([[8, 4], [12, 4]]));
        assert_eq!(d["parts"][1]["pins"], json!([[-2, 0], [2, 0]]));
    }

    /// Each of these panicked (`unwrap` on a list a doc op had replaced, `attempt to add with overflow`), which ended the
    /// MCP server.
    #[test]
    fn structural_doc_keys_and_huge_numbers_are_errors() {
        let mut d = empty_doc("t");
        apply_ops(&mut d, &[json!({"op": "add", "part": {"type": "res", "at": [0, 2], "rot": 1}})]).unwrap();
        let keep = d.clone();
        for key in ["parts", "wires", "labels", "probes", "bsc"] {
            let e = apply_ops(&mut d, &[json!({"op": "doc", "key": key, "value": 5}), json!({"op": "add", "part": {"type": "res"}})]).unwrap_err();
            assert!(e.contains(key) && e.contains("rejected"), "{e}");
            let e = apply_ops(&mut d, &[json!({"op": "set", "id": "$doc", "key": key, "value": null})]).unwrap_err();
            assert!(e.contains(key), "{e}");
        }
        assert_eq!(d, keep, "nothing changed");
        apply_ops(&mut d, &[json!({"op": "doc", "key": "name", "value": "x"}), json!({"op": "doc", "key": "sim.dt", "value": 1e-6})]).unwrap();
        assert_eq!(d["name"], "x");
        let big = i64::MAX;
        for op in [
            json!({"op": "move", "ids": ["R1"], "dx": big, "dy": 0}),
            json!({"op": "move", "ids": ["R1"], "dx": 1.5}),
            json!({"op": "move", "ids": ["R1"], "dx": 2147483648i64}),
            json!({"op": "move", "ids": ["R1"], "dx": 536870912i64}),
            json!({"op": "wire", "a": [0, 0], "b": [3000000000i64, 0]}),
            json!({"op": "add", "part": {"type": "res", "at": [3000000000i64, 0]}}),
            json!({"op": "add", "part": {"type": "res", "at": [big, 0]}}),
            json!({"op": "add", "part": {"type": "res", "pins": [[big, big], [0, 0]]}}),
            json!({"op": "wire", "a": [big, 0], "b": [0, 0]}),
            json!({"op": "label", "name": "A", "at": [big, big]}),
        ] {
            assert!(apply_ops(&mut d, &[op.clone()]).is_err(), "{op}");
        }
        let e = apply_ops(&mut d, &[json!({"op": "wire", "a": [0, 0], "b": [3000000000i64, 0]})]).unwrap_err();
        assert!(e.contains("E_PARAM") && e.contains("536870911"), "{e}");
        // two moves that each fit but add up past the range are refused on the second, and the file stays loadable
        apply_ops(&mut d, &[json!({"op": "move", "ids": ["R1"], "dx": 536870911i64})]).unwrap();
        let e = apply_ops(&mut d, &[json!({"op": "move", "ids": ["R1"], "dx": 536870911i64})]).unwrap_err();
        assert!(e.contains("E_PARAM"), "{e}");
        apply_ops(&mut d, &[json!({"op": "move", "ids": ["R1"], "dx": -536870911i64})]).unwrap();
        apply_ops(&mut d, &[json!({"op": "add", "part": {"type": "res", "id": format!("R{}", u64::MAX), "at": [8, 0]}})]).unwrap();
        apply_ops(&mut d, &[json!({"op": "add", "part": {"type": "res", "at": [12, 0]}})]).unwrap();
    }

    /// HD-2: `set` with key `type` switches a source in place like the editor's retypePart (docs/AGENT_API.md), not a
    /// stray `p.type` parameter.
    #[test]
    fn set_type_switches_a_source_like_the_editor() {
        let mut d = empty_doc("t");
        apply_ops(&mut d, &[json!({"op": "add", "part": {"type": "vsin", "id": "V1", "pins": [[0, 0], [0, 4]], "p": {"amp": 2, "offset": 1, "freq": 1000, "ac": 1}}}), json!({"op": "add", "part": {"type": "res", "id": "R1", "pins": [[4, 0], [4, 4]]}})]).unwrap();
        apply_ops(&mut d, &[json!({"op": "set", "id": "V1", "key": "type", "value": "vpulse"})]).unwrap();
        let v = &d["parts"][0];
        assert_eq!(v["type"], "vpulse");
        assert!(v["p"].get("type").is_none());
        assert_eq!((v["p"]["v1"].as_f64(), v["p"]["v2"].as_f64(), v["p"]["period"].as_f64(), v["p"]["width"].as_f64()), (Some(-1.0), Some(3.0), Some(0.001), Some(0.0005)));
        assert_eq!(v["p"]["ac"], 1);
        apply_ops(&mut d, &[json!({"op": "set", "id": "V1", "key": "type", "value": "vdc"})]).unwrap();
        assert_eq!((d["parts"][0]["type"].as_str(), d["parts"][0]["p"]["v"].as_f64()), (Some("vdc"), Some(3.0)));
        apply_ops(&mut d, &[json!({"op": "set", "id": "V1", "key": "type", "value": "idc"})]).unwrap();
        assert_eq!(d["parts"][0]["p"]["i"].as_f64(), Some(1e-3));
        let e = apply_ops(&mut d, &[json!({"op": "set", "id": "R1", "key": "type", "value": "vdc"})]).unwrap_err();
        assert!(e.contains("only sources can switch"), "{e}");
    }

    /// HD-6: the probe op checks what the editor's does (docops.ts): an integer `at`, a kind and a label always set.
    #[test]
    fn probe_op_checks_like_the_editor() {
        let mut d = empty_doc("t");
        apply_ops(&mut d, &[json!({"op": "add", "part": {"type": "res", "id": "R1", "pins": [[0, 0], [8, 0]]}})]).unwrap();
        let e = apply_ops(&mut d, &[json!({"op": "probe", "probe": {"label": "A", "kind": "v", "at": [8.5, 0]}})]).unwrap_err();
        assert!(e.contains("probe.at must be an [x, y] integer grid point"), "{e}");
        assert!(d["probes"].as_array().unwrap().is_empty());
        apply_ops(&mut d, &[
            json!({"op": "probe", "probe": {"label": "A", "kind": "x", "at": [8, 0]}}),
            json!({"op": "probe", "probe": {"label": "B", "part": "R1"}}),
            json!({"op": "probe", "probe": {"label": "C", "at": [0, 0], "ref": [8, 0]}}),
            json!({"op": "probe", "probe": {"label": "", "at": [8, 0], "kind": "v"}}),
            json!({"op": "probe", "probe": {"at": [0, 0]}}),
        ]).unwrap();
        let p = d["probes"].as_array().unwrap();
        let got: Vec<(&str, &str)> = p.iter().map(|q| (q["label"].as_str().unwrap(), q["kind"].as_str().unwrap())).collect();
        assert_eq!(got, vec![("A", "v"), ("B", "i"), ("C", "vd"), ("probe", "v"), ("probe 2", "v")]);
    }

    /// BF-08: a label op keeps a hand-set direction like the editor's, and ignores a direction that is not one.
    #[test]
    fn label_op_keeps_a_hand_set_direction() {
        let mut d = empty_doc("t");
        apply_ops(&mut d, &[json!({"op": "label", "name": "A", "at": [0, 0], "dir": "u"}), json!({"op": "label", "name": "B", "at": [4, 0], "dir": "x"}), json!({"op": "label", "name": "C", "at": [8, 0]})]).unwrap();
        let l = d["labels"].as_array().unwrap();
        assert_eq!((l[0]["dir"].as_str(), l[0]["dirHand"].as_bool()), (Some("u"), Some(true)));
        assert!(l[1].get("dir").is_none() && l[2].get("dir").is_none());
    }

    /// Headless mode lists the modules with their pins and directions, and can set a direction.
    #[test]
    fn modules_are_listed_with_directions_and_a_direction_can_be_set() {
        let mut d = json!({"bsc": 1, "name": "m", "parts": [], "wires": [], "labels": [], "probes": [], "sim": {},
            "sheets": [{"id": "S1", "name": "Filter", "at": [10, 2], "size": [8, 6],
                "pins": [{"name": "IN", "side": "l", "offset": 2, "dir": "in"}, {"name": "OUT", "side": "r", "offset": 4}, {"name": "G", "side": "b", "offset": 2, "extra": 7}],
                "doc": {"bsc": 1, "parts": [{"id": "R1", "type": "res", "pins": [[0, 0], [4, 0]], "p": {"r": 1000}}], "wires": [], "labels": [],
                    "sheets": [{"id": "S1", "name": "Inner", "at": [0, 0], "size": [8, 6], "pins": [{"name": "A", "side": "t", "offset": 2}], "doc": {"bsc": 1, "parts": [], "wires": [], "labels": []}}]}}]});
        let v = summary(&d);
        assert_eq!(v["counts"]["sheets"], 2);
        let s = v["sheets"].as_array().unwrap();
        assert_eq!((s[0]["id"].as_str(), s[1]["id"].as_str()), (Some("S1"), Some("S1/S1")));
        assert_eq!(s[0]["pins"][0]["dir"], "in");
        assert_eq!(s[0]["pins"][0]["dirSet"], true);
        assert_eq!((s[0]["pins"][1]["dir"].as_str(), s[0]["pins"][1]["dirSet"].as_bool()), (Some("io"), Some(false)), "no direction stored: both");
        assert_eq!(s[0]["pins"][1]["at"], json!([18, 6]));
        assert_eq!(s[0]["pins"][2]["at"], json!([12, 8]));
        assert_eq!(s[0]["inside"]["parts"], 1);
        // set, clear, nested, errors; unknown keys of the pin survive
        apply_ops(&mut d, &[json!({"op": "pindir", "sheet": "S1", "pin": "OUT", "dir": "out"}), json!({"op": "pindir", "sheet": "S1/S1", "pin": "A", "dir": "in"}), json!({"op": "pindir", "sheet": "S1", "pin": "G", "dir": "io"})]).unwrap();
        assert_eq!(d["sheets"][0]["pins"][1]["dir"], "out");
        assert_eq!(d["sheets"][0]["doc"]["sheets"][0]["pins"][0]["dir"], "in");
        assert_eq!(d["sheets"][0]["pins"][2]["extra"], 7);
        apply_ops(&mut d, &[json!({"op": "pindir", "sheet": "S1", "pin": "IN", "dir": null})]).unwrap();
        assert!(d["sheets"][0]["pins"][0].get("dir").is_none());
        for (op, want) in [
            (json!({"op": "pindir", "sheet": "S9", "pin": "IN", "dir": "in"}), "no module"),
            (json!({"op": "pindir", "sheet": "S1", "pin": "NOPE", "dir": "in"}), "no pin"),
            (json!({"op": "pindir", "sheet": "S1", "pin": "IN", "dir": "sideways"}), "\"dir\""),
            (json!({"op": "modpins", "sheet": "S1", "pins": []}), "app open"),
            (json!({"op": "subcircuit", "ids": ["R1"]}), "app open"),
        ] {
            let e = apply_ops(&mut d, &[op.clone()]).unwrap_err();
            assert!(e.contains(want), "{op}: {e}");
        }
        // a circuit without modules lists none
        assert!(summary(&empty_doc("t")).get("sheets").is_none());
    }

    #[test]
    fn bypass_op_sets_checks_and_clears() {
        let mut d = empty_doc("t");
        apply_ops(&mut d, &[
            json!({"op": "add", "part": {"type": "res", "id": "R1", "pins": [[0, 0], [0, 4]]}}),
            json!({"op": "add", "part": {"type": "npn", "id": "Q1", "pins": [[10, 0], [8, 2], [10, 4]]}}),
            json!({"op": "add", "part": {"type": "gnd", "id": "G1", "pins": [[0, 8]]}}),
        ]).unwrap();
        let r = apply_ops(&mut d, &[json!({"op": "bypass", "ids": ["R1", "Q1"], "mode": "open"})]).unwrap();
        assert_eq!(r[0].summary, "Bypassed Q1, R1 (open)");
        assert_eq!(d["parts"][0]["bypass"], "open");
        assert_eq!(d["parts"][1]["bypass"], "open");
        apply_ops(&mut d, &[json!({"op": "set", "id": "R1", "key": "bypass", "value": "short"})]).unwrap();
        assert_eq!(d["parts"][0]["bypass"], "short");
        assert!(d["parts"][0]["p"].get("bypass").is_none(), "not a parameter");
        for (op, want) in [
            (json!({"op": "bypass", "ids": ["Q1"], "mode": "short"}), "3 pins"),
            (json!({"op": "bypass", "ids": ["G1"], "mode": "open"}), "ground"),
            (json!({"op": "bypass", "ids": ["R9"], "mode": "open"}), "No part named R9"),
            (json!({"op": "bypass", "ids": ["R1"], "mode": "half"}), "\"mode\""),
        ] {
            let e = apply_ops(&mut d, &[op.clone()]).unwrap_err();
            assert!(e.contains(want), "{op}: {e}");
        }
        // a refused op changes nothing: R1 is still short
        assert_eq!(d["parts"][0]["bypass"], "short");
        let r = apply_ops(&mut d, &[json!({"op": "bypass", "id": "R1", "mode": null}), json!({"op": "bypass", "ids": ["Q1"]})]).unwrap();
        assert_eq!(r[0].summary, "Put R1 back in the circuit");
        assert!(d["parts"][0].get("bypass").is_none() && d["parts"][1].get("bypass").is_none());
        assert_eq!(summary(&d)["counts"]["bypassed"], 0);
    }

    #[test]
    fn t_junction_split() {
        let mut d = empty_doc("t");
        apply_ops(&mut d, &[json!({"op": "wire", "a": [0, 0], "b": [10, 0]}), json!({"op": "wire", "a": [5, 0], "b": [5, 5]})]).unwrap();
        assert_eq!(wires_of(&d).len(), 3);
    }

    #[test]
    fn probe_quantity_voltage_current_or_both() {
        let mut d = empty_doc("t");
        apply_ops(&mut d, &[json!({"op": "add", "part": {"type": "res", "at": [0, 0]}})]).unwrap();
        let pin = d["parts"][0]["pins"][0].clone();
        // both, found from the pin: a voltage probe and a current probe that share a pair
        apply_ops(&mut d, &[json!({"op": "probe", "probe": {"label": "OUT", "at": pin, "quantity": "vi"}})]).unwrap();
        let p = d["probes"].as_array().unwrap();
        assert_eq!(p.len(), 2);
        assert_eq!((p[0]["kind"].as_str(), p[1]["kind"].as_str()), (Some("v"), Some("i")));
        assert_eq!(p[0]["pair"], p[1]["pair"]);
        assert_eq!(p[1]["part"], "R1");
        assert!(p[0].get("quantity").is_none());
        let q = probes_with_quantity(&d);
        assert_eq!((q[0]["quantity"].as_str(), q[1]["quantity"].as_str()), (Some("vi"), Some("vi")));
        // single quantities and old-style probes
        apply_ops(&mut d, &[json!({"op": "probe", "probe": {"label": "I only", "part": "R1", "quantity": "i"}}), json!({"op": "probe", "probe": {"label": "V old", "kind": "v", "at": pin}})]).unwrap();
        let q = probes_with_quantity(&d);
        assert_eq!((q[2]["quantity"].as_str(), q[2]["kind"].as_str()), (Some("i"), Some("i")));
        assert_eq!(q[3]["quantity"], "v");
        assert!(q[3].get("pair").is_none());
        // no single current path: the reason
        let err = apply_ops(&mut d, &[json!({"op": "probe", "probe": {"label": "X", "at": [50, 50], "quantity": "vi"}})]).unwrap_err();
        assert!(err.contains("needs"), "{err}");
        assert!(apply_ops(&mut d, &[json!({"op": "probe", "probe": {"label": "Y", "at": pin, "quantity": "x"}})]).is_err());
    }

    #[test]
    fn probe_pair_on_a_later_pin_keeps_the_pin() {
        // a probe of both on the base of a transistor: the voltage is that pin's, as the current into it is
        let mut d = empty_doc("t");
        apply_ops(&mut d, &[json!({"op": "add", "part": {"type": "npn", "at": [0, 0]}})]).unwrap();
        let base = d["parts"][0]["pins"][1].clone();
        let id = d["parts"][0]["id"].as_str().unwrap().to_string();
        apply_ops(&mut d, &[json!({"op": "probe", "probe": {"label": "B", "part": id, "pin": 1, "quantity": "vi"}})]).unwrap();
        let p = d["probes"].as_array().unwrap();
        assert_eq!(p[0]["at"], base);
        assert_eq!(p[1]["pin"], 1);
    }

    // D08, D09, D10: a part added headless gets what the library tile gives it (variant, pins, catalog defaults)
    #[test]
    fn headless_add_gives_the_library_part() {
        let mut d = json!({"bsc": 1, "parts": [], "wires": [], "labels": [], "probes": []});
        let mut add = |part: Value| {
            apply_op(&mut d, &json!({"op": "add", "part": part})).unwrap();
            d["parts"].as_array().unwrap().last().unwrap().clone()
        };
        // the POLY sources, the adjustable five-pin LDO and the TRS jack have more or fewer pins than the first variant
        assert_eq!(add(json!({"type": "vcvs", "variant": "poly2", "at": [0, 0]}))["pins"].as_array().unwrap().len(), 6);
        assert_eq!(add(json!({"type": "cccs", "variant": "poly4", "at": [0, 0]}))["pins"].as_array().unwrap().len(), 10);
        assert_eq!(add(json!({"type": "ldo", "variant": "adj5", "at": [0, 0]}))["pins"].as_array().unwrap().len(), 5);
        assert_eq!(add(json!({"type": "conn", "variant": "trs", "at": [0, 0]}))["pins"].as_array().unwrap().len(), 3);
        // types the symbol table did not list
        for (ty, var, n) in [("vsquare", None, 2), ("vfunc", Some("sine"), 2), ("ifunc", Some("square"), 2), ("wireseg", None, 2), ("jkff", None, 7), ("tff", None, 5), ("dlatch", None, 4), ("srlatch", None, 4), ("xfmr_wdg", Some("flyback"), 6)] {
            let mut part = json!({"type": ty, "at": [0, 0]});
            if let Some(v) = var {
                part["variant"] = json!(v);
            }
            let p = add(part);
            assert!(p["pins"].as_array().unwrap().len() >= n, "{ty} {var:?}: {}", p["pins"]);
        }
        // the catalog defaults: a zener with its breakdown, MOSFETs with gate capacitances, the default variant, reg kind
        let z = add(json!({"type": "diode", "variant": "zener", "at": [0, 0]}));
        assert!(z["p"]["bv"].as_f64().unwrap() > 0.0);
        let m = add(json!({"type": "nmos", "at": [0, 0]}));
        assert_eq!(m["variant"], json!("enh"));
        assert_eq!(m["p"]["cgs"].as_f64(), Some(2e-11));
        assert_eq!(m["p"]["cgd"].as_f64(), Some(6e-12));
        let m = add(json!({"type": "nmos", "variant": "power", "at": [0, 0]}));
        assert_eq!(m["p"]["vdmos"].as_f64(), Some(1.0));
        // the caller's own values win, and a level-1 power MOSFET stays level 1
        assert_eq!(add(json!({"type": "nmos", "at": [0, 0], "p": {"cgs": 1e-9}}))["p"]["cgs"], json!(1e-9));
        let m = add(json!({"type": "nmos", "variant": "power", "at": [0, 0], "p": {"cgd": 1e-10}}));
        assert!(m["p"].get("vdmos").is_none() && m["p"]["kp"].as_f64() == Some(11.4), "{}", m["p"]);
        assert_eq!(add(json!({"type": "reg", "variant": "buck", "at": [0, 0]}))["p"]["kind"], json!("buck"));
        // a part without catalog entry keeps the old behaviour
        assert_eq!(add(json!({"type": "res", "at": [0, 0]}))["p"]["r"].as_f64(), Some(1000.0));
    }

    /// HX4-11: a set or bypass in an empty circuit (no circuit open) said "Existing parts: ." with an empty list.
    #[test]
    fn unknown_part_in_an_empty_circuit_says_there_are_no_parts() {
        let mut d = json!({"bsc": 1, "parts": [], "wires": [], "labels": [], "probes": []});
        let e = apply_op(&mut d, &json!({"op": "set", "id": "R1", "key": "r", "value": 1})).unwrap_err();
        assert!(e.contains("the circuit has no parts") && !e.contains("Existing parts: ."), "{e}");
        let e = apply_op(&mut d, &json!({"op": "bypass", "ids": ["R1"], "mode": "open"})).unwrap_err();
        assert!(e.contains("the circuit has no parts"), "{e}");
        let mut d = json!({"bsc": 1, "parts": [{"id": "R2", "type": "res", "pins": [[0, 0], [4, 0]], "p": {"r": 1}}], "wires": [], "labels": [], "probes": []});
        let e = apply_op(&mut d, &json!({"op": "set", "id": "R1", "key": "r", "value": 1})).unwrap_err();
        assert_eq!(e, "No part named R1. Existing parts: R2.");
    }
}
