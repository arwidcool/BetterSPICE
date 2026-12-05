//! Nets kept through a headless move, rotate or mirror (doc.rs `transform`), as the editor keeps them
//! (ui/src/editor/docops.ts and ui/src/engine/topology.ts, ported here, the two are kept in step):
//!
//! - `topology`: the net of every connection point, by the rules of docs/ARCHITECTURE.md (buildTopology)
//! - `route_wire`: a rubber-band wire from its fixed end to its moved end that touches nothing of another net
//!   (routeWire and routeClash: the plain L, the other L, then Z and U routes through a free row or column)
//! - `tie_labels`: net labels that join the two ends when every route is blocked (tieLabels)
//! - `lands_on_other_net`: a turn or flip that would put a pin on something of another net (landsOnOtherNet, the
//!   selection then steps aside, see doc.rs)
//! - `splice_parts`: a two-pin part dropped onto a wire goes in series with it (spliceParts).
//!
//! The plain L bend headless used before shorted nets: both rubber bands of a turned series part met at its centre, and
//! a moved part's wire ran along a wire of another net.
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};

pub type Pt = [i64; 2];
type W = [i64; 4];

fn pt(v: &Value) -> Option<Pt> {
    let a = v.as_array()?;
    if a.len() != 2 {
        return None;
    }
    Some([a[0].as_i64()?, a[1].as_i64()?])
}

fn arr<'a>(doc: &'a Value, k: &str) -> impl Iterator<Item = &'a Value> {
    doc.get(k).and_then(|v| v.as_array()).into_iter().flatten()
}

/// The point of a sheet's pin (ui/src/engine/types.ts sheetPinAt).
pub fn sheet_pin_at(sh: &Value, p: &Value) -> Pt {
    let at = sh.get("at").and_then(pt).unwrap_or([0, 0]);
    let size = sh.get("size").and_then(pt).unwrap_or([0, 0]);
    let off = p["offset"].as_i64().unwrap_or(0);
    match p["side"].as_str().unwrap_or("l") {
        "r" => [at[0] + size[0], at[1] + off],
        "t" => [at[0] + off, at[1]],
        "b" => [at[0] + off, at[1] + size[1]],
        _ => [at[0], at[1] + off],
    }
}

/// Connection points other than pins, wire ends and local labels: power flags, globals, ports and sheet pins (the
/// editor's connPoints). A wire through one is split there, so it connects.
pub fn conn_points(doc: &Value) -> Vec<Pt> {
    let mut out = vec![];
    for k in ["power", "globals", "ports"] {
        out.extend(arr(doc, k).filter_map(|o| o.get("at").and_then(pt)));
    }
    for sh in arr(doc, "sheets") {
        out.extend(arr(sh, "pins").map(|p| sheet_pin_at(sh, p)));
    }
    out
}

fn is_ground_name(n: &str) -> bool {
    let t = n.trim();
    t == "0" || t.eq_ignore_ascii_case("gnd")
}

/// Isolated ground domain of a gnd part (its `net` parameter), "" for the main ground (types.ts gndDomain).
fn gnd_domain(p: &Value) -> String {
    let n = p.pointer("/p/net").and_then(|v| v.as_str()).unwrap_or("").trim();
    if n.is_empty() || is_ground_name(n) {
        String::new()
    } else {
        n.to_string()
    }
}

/// Net of every connection point of one sheet, and a name for the nets that carry one.
pub struct Topo {
    pub net_of: HashMap<Pt, i64>,
    pub names: HashMap<i64, String>,
}

impl Topo {
    pub fn net(&self, q: Pt) -> i64 {
        self.net_of.get(&q).copied().unwrap_or(-1)
    }
}

struct Dsu {
    parent: HashMap<Pt, Pt>,
}
impl Dsu {
    fn add(&mut self, k: Pt) {
        self.parent.entry(k).or_insert(k);
    }
    fn find(&mut self, k: Pt) -> Pt {
        self.add(k);
        let mut r = k;
        while self.parent[&r] != r {
            r = self.parent[&r];
        }
        let mut c = k;
        while self.parent[&c] != r {
            let n = self.parent[&c];
            self.parent.insert(c, r);
            c = n;
        }
        r
    }
    fn union(&mut self, a: Pt, b: Pt) {
        let (ra, rb) = (self.find(a), self.find(b));
        if ra != rb {
            self.parent.insert(ra, rb);
        }
    }
}

/// The nets of a document (ui/src/engine/topology.ts buildTopology): wires join at their ends, names join (labels,
/// globals, ports and power flags share one namespace), gnd parts and ground flags are one net, a part bypassed as a
/// short joins its two pins, sheet pins are points. Bus labels name no net.
pub fn topology(doc: &Value) -> Topo {
    let mut d = Dsu { parent: HashMap::new() };
    for w in arr(doc, "wires") {
        if let Some(w) = wire(w) {
            d.union([w[0], w[1]], [w[2], w[3]]);
        }
    }
    let mut gk: Option<Pt> = None;
    fn ground(d: &mut Dsu, k: Pt, gk: &mut Option<Pt>) {
        match *gk {
            Some(g) => d.union(g, k),
            None => *gk = Some(k),
        }
    }
    for p in arr(doc, "parts") {
        let pins: Vec<Pt> = arr(p, "pins").filter_map(pt).collect();
        for q in &pins {
            d.add(*q);
        }
        if p["type"] == "gnd" && !pins.is_empty() && gnd_domain(p).is_empty() {
            ground(&mut d, pins[0], &mut gk);
        }
        if p["bypass"] == "short" && pins.len() == 2 && p["type"] != "gnd" {
            d.union(pins[0], pins[1]);
        }
    }
    let mut by_name: HashMap<String, Pt> = HashMap::new();
    let mut named = |d: &mut Dsu, name: &str, at: Pt| {
        d.add(at);
        match by_name.get(name) {
            Some(&prev) => d.union(prev, at),
            None => {
                by_name.insert(name.to_string(), at);
            }
        }
    };
    for l in arr(doc, "labels") {
        if let (Some(n), Some(a)) = (l["name"].as_str(), l.get("at").and_then(pt)) {
            if !bs_engine::hier::is_bus_name(n) {
                named(&mut d, n, a);
            }
        }
    }
    for (k, nk) in [("globals", "name"), ("ports", "name")] {
        for g in arr(doc, k) {
            if let (Some(n), Some(a)) = (g[nk].as_str(), g.get("at").and_then(pt)) {
                named(&mut d, n, a);
            }
        }
    }
    for pw in arr(doc, "power") {
        if let (Some(n), Some(a)) = (pw["net"].as_str(), pw.get("at").and_then(pt)) {
            named(&mut d, n, a);
            if pw["style"] == "gnd" || is_ground_name(n) {
                ground(&mut d, a, &mut gk);
            }
        }
    }
    for p in arr(doc, "parts") {
        let dm = if p["type"] == "gnd" { gnd_domain(p) } else { String::new() };
        if let (false, Some(q)) = (dm.is_empty(), arr(p, "pins").find_map(pt)) {
            named(&mut d, &dm, q);
        }
    }
    for q in conn_points(doc) {
        d.add(q);
    }
    let keys: Vec<Pt> = d.parent.keys().copied().collect();
    let mut id: HashMap<Pt, i64> = HashMap::new();
    let mut net_of = HashMap::new();
    if let Some(g) = gk {
        let r = d.find(g);
        id.insert(r, 0);
    }
    let mut keys_sorted = keys;
    keys_sorted.sort();
    for k in keys_sorted {
        let r = d.find(k);
        let n = id.len() as i64;
        let v = *id.entry(r).or_insert(n);
        net_of.insert(k, v);
    }
    let mut names = HashMap::new();
    for l in arr(doc, "labels") {
        if let (Some(n), Some(a)) = (l["name"].as_str(), l.get("at").and_then(pt)) {
            if !bs_engine::hier::is_bus_name(n) {
                names.insert(net_of[&a], n.to_string());
            }
        }
    }
    Topo { net_of, names }
}

pub fn wire(v: &Value) -> Option<W> {
    let a = v.as_array()?;
    if a.len() != 4 {
        return None;
    }
    Some([a[0].as_i64()?, a[1].as_i64()?, a[2].as_i64()?, a[3].as_i64()?])
}

/// True when the polyline touches anything it must not: a connection point of another net other than its two ends, or
/// a wire of another net except where it crosses one square (interior to interior). Touching would join nets.
fn route_clash(poly: &[Pt], f: Pt, m: Pt, wires: &[(W, i64)], pts: &HashMap<Pt, i64>, net: i64) -> bool {
    let own = |x: i64, y: i64| (x == f[0] && y == f[1]) || (x == m[0] && y == m[1]);
    let foreign = |x: i64, y: i64| !own(x, y) && pts.get(&[x, y]).is_some_and(|&n| n < 0 || n != net);
    for s in poly.windows(2) {
        let ([ax, ay], [bx, by]) = (s[0], s[1]);
        if ax == bx && ay == by {
            continue;
        }
        let (x0, x1, y0, y1) = (ax.min(bx), ax.max(bx), ay.min(by), ay.max(by));
        if x0 == x1 {
            if (y0..=y1).any(|y| foreign(x0, y)) {
                return true;
            }
        } else if (x0..=x1).any(|x| foreign(x, y0)) {
            return true;
        }
        for &(w, n) in wires {
            if w[0] != w[2] && w[1] != w[3] {
                continue; // diagonal drawing wires never join
            }
            if n >= 0 && n == net {
                continue; // its own net: touching changes nothing
            }
            let (ix0, ix1) = (x0.max(w[0].min(w[2])), x1.min(w[0].max(w[2])));
            let (iy0, iy1) = (y0.max(w[1].min(w[3])), y1.min(w[1].max(w[3])));
            if ix0 > ix1 || iy0 > iy1 {
                continue;
            }
            if ix0 != ix1 || iy0 != iy1 {
                return true; // runs along the wire
            }
            if own(ix0, iy0) {
                continue;
            }
            let end_of_route = (ix0 == ax && iy0 == ay) || (ix0 == bx && iy0 == by);
            let end_of_wire = (ix0 == w[0] && iy0 == w[1]) || (ix0 == w[2] && iy0 == w[3]);
            if end_of_route || end_of_wire {
                return true;
            }
        }
    }
    false
}

/// A wire of net `net` from the fixed end `f` to the moved end `m` (docops.ts routeWire): the L whose first run goes
/// along the wire's own direction (`hv`: horizontal first), the other L, then Z and U routes with the middle run in the
/// columns and rows nearest the middle, 8 past the ends. The first that touches nothing of another net wins, None when
/// all are blocked. `bodies`: segments no route may touch (the line between the two pins of a moved part).
pub fn route_wire(f: Pt, m: Pt, hv: bool, wires: &[(W, i64)], pts: &HashMap<Pt, i64>, bodies: &[W], net: i64) -> Option<Vec<Pt>> {
    let first = vec![f, if hv { [m[0], f[1]] } else { [f[0], m[1]] }, m];
    let c2 = if hv { [f[0], m[1]] } else { [m[0], f[1]] };
    // only wires near the two ends can be in the way, and the margin reaches every candidate (8 past the ends, d3a439118)
    let g = 9;
    let (bx0, bx1, by0, by1) = (f[0].min(m[0]) - g, f[0].max(m[0]) + g, f[1].min(m[1]) - g, f[1].max(m[1]) + g);
    let mut near: Vec<(W, i64)> = wires.iter().copied().filter(|(w, _)| w[0].max(w[2]) >= bx0 && w[0].min(w[2]) <= bx1 && w[1].max(w[3]) >= by0 && w[1].min(w[3]) <= by1).collect();
    near.extend(bodies.iter().map(|b| (*b, -1)));
    if !route_clash(&first, f, m, &near, pts, net) {
        return Some(first);
    }
    let second = vec![f, c2, m];
    if !route_clash(&second, f, m, &near, pts, net) {
        return Some(second);
    }
    let span = |a: i64, b: i64| -> Vec<i64> {
        let (lo, hi) = (a.min(b), a.max(b));
        let mut out: Vec<i64> = (lo - 8..=hi + 8).filter(|&v| v != a && v != b).collect();
        // nearest the middle first (2v - (a + b) compares without halves), ties in order as the editor's stable sort
        out.sort_by_key(|&v| (2 * v - (a + b)).abs());
        out.truncate(32);
        out
    };
    let mut cand: Vec<Vec<Pt>> = vec![];
    for x in span(f[0], m[0]) {
        cand.push(vec![f, [x, f[1]], [x, m[1]], m]);
    }
    for y in span(f[1], m[1]) {
        cand.push(vec![f, [f[0], y], [m[0], y], m]);
    }
    cand.into_iter().find(|c| !route_clash(c, f, m, &near, pts, net))
}

/// Net labels that tie the ends of rubber bands no route could reach (docops.ts tieLabels): the net's own label name
/// when it has one, else the next NET<n> no name of this sheet or the sheets inside it uses.
pub fn tie_labels(doc: &Value, labels: &[Value], tie: &[(i64, [Pt; 2])], topo: &Topo) -> Vec<Value> {
    let mut taken: HashSet<String> = HashSet::new();
    fn names(d: &Value, depth: usize, taken: &mut HashSet<String>) {
        for (k, nk) in [("labels", "name"), ("power", "net"), ("globals", "name"), ("ports", "name")] {
            for o in arr(d, k) {
                if let Some(n) = o[nk].as_str() {
                    taken.insert(n.to_string());
                }
            }
        }
        if depth < 16 {
            for sh in arr(d, "sheets") {
                if let Some(c) = sh.get("doc").filter(|c| c.is_object()) {
                    names(c, depth + 1, taken);
                }
            }
        }
    }
    names(doc, 0, &mut taken);
    let has_label = |nm: &str| arr(doc, "labels").any(|l| l["name"] == nm);
    let mut named: HashMap<i64, String> = HashMap::new();
    let mut out: Vec<Value> = vec![];
    let mut k = 1;
    for (net, at) in tie {
        let name = match named.get(net) {
            Some(n) => n.clone(),
            None => {
                let own = if *net >= 0 { topo.names.get(net).filter(|n| has_label(n)).cloned() } else { None };
                let n = own.unwrap_or_else(|| {
                    while taken.contains(&format!("NET{k}")) {
                        k += 1;
                    }
                    let n = format!("NET{k}");
                    taken.insert(n.clone());
                    n
                });
                if *net >= 0 {
                    named.insert(*net, n.clone());
                }
                n
            }
        };
        for q in at {
            let same = |l: &Value| l["name"] == name.as_str() && l.get("at").and_then(pt) == Some(*q);
            if !labels.iter().chain(out.iter()).any(same) {
                out.push(json!({"name": name, "at": q}));
            }
        }
    }
    out
}

fn on_wire(q: Pt, w: W) -> bool {
    if w[0] == w[2] {
        q[0] == w[0] && q[1] >= w[1].min(w[3]) && q[1] <= w[1].max(w[3])
    } else {
        w[1] == w[3] && q[1] == w[1] && q[0] >= w[0].min(w[2]) && q[0] <= w[0].max(w[2])
    }
}

/// True when the map puts a selected connection point on something of another net that stays where it is, or a selected
/// wire across such a point (docops.ts landsOnOtherNet). Wires with an end on a moved point do not count: they are
/// routed afterwards. The three `is_sel_*` tests say what is selected.
pub fn lands_on_other_net(doc: &Value, topo: &Topo, is_sel_part: &dyn Fn(&str) -> bool, is_sel_label: &dyn Fn(&Value) -> bool, is_sel_wire: &dyn Fn(W) -> bool, f: &dyn Fn(Pt) -> Pt) -> bool {
    let net = |q: Pt| topo.net(q);
    let mut stay: HashMap<Pt, i64> = HashMap::new();
    let mut from: Vec<Pt> = vec![];
    for p in arr(doc, "parts") {
        let sel = is_sel_part(p["id"].as_str().unwrap_or(""));
        for q in arr(p, "pins").filter_map(pt) {
            if sel {
                from.push(q);
            } else {
                stay.insert(q, net(q));
            }
        }
    }
    for l in arr(doc, "labels") {
        if let Some(a) = l.get("at").and_then(pt) {
            if is_sel_label(l) {
                from.push(a);
            } else {
                stay.insert(a, net(a));
            }
        }
    }
    for q in conn_points(doc) {
        stay.insert(q, net(q));
    }
    let mut moved: HashSet<Pt> = from.iter().copied().collect();
    let wires: Vec<W> = arr(doc, "wires").filter_map(wire).collect();
    let mut sel_wires: Vec<(Pt, Pt, i64)> = vec![];
    for w in &wires {
        if is_sel_wire(*w) {
            sel_wires.push((f([w[0], w[1]]), f([w[2], w[3]]), net([w[0], w[1]])));
            moved.insert([w[0], w[1]]);
            moved.insert([w[2], w[3]]);
        }
    }
    let mut fixed: Vec<(W, i64)> = vec![];
    for w in &wires {
        if is_sel_wire(*w) {
            continue;
        }
        let (a, b) = ([w[0], w[1]], [w[2], w[3]]);
        let (ma, mb) = (moved.contains(&a), moved.contains(&b));
        if !ma && !mb {
            fixed.push((*w, net(a)));
        } else if ma != mb {
            // routed anew, but from this end, which stays
            stay.insert(if ma { b } else { a }, net(a));
        }
    }
    let clash = |q: Pt, n: i64| stay.get(&q).is_some_and(|&s| s != n) || fixed.iter().any(|&(w, wn)| wn != n && on_wire(q, w));
    if from.iter().any(|&q| clash(f(q), net(q))) {
        return true;
    }
    for &(a, b, n) in &sel_wires {
        if clash(a, n) || clash(b, n) {
            return true;
        }
        if sel_wires.len() > 64 {
            continue;
        }
        let seg = [a[0], a[1], b[0], b[1]];
        if stay.iter().any(|(&q, &s)| s != n && on_wire(q, seg)) {
            return true;
        }
        // running along a wire that stays (crossing one square does not join)
        if fixed.iter().any(|&(w, wn)| wn != n && (on_wire([w[0], w[1]], seg) || on_wire([w[2], w[3]], seg))) {
            return true;
        }
    }
    false
}

/// A part dropped onto a wire goes in series with it (docops.ts spliceParts): after the split, a wire piece running
/// straight from one pin of a moved part to another pin of it would short the part, so it goes. A wire drawn pin to pin
/// before the split (`drawn`) stays.
pub fn splice_parts(doc: &mut Value, ids: &HashSet<String>, drawn: &[W]) {
    let mut pin_of: HashMap<Pt, String> = HashMap::new();
    for p in arr(doc, "parts") {
        let id = p["id"].as_str().unwrap_or("");
        let pins: Vec<Pt> = arr(p, "pins").filter_map(pt).collect();
        if ids.contains(id) && pins.len() > 1 {
            for q in pins {
                pin_of.insert(q, id.to_string());
            }
        }
    }
    if pin_of.is_empty() {
        return;
    }
    let had: HashSet<W> = drawn.iter().flat_map(|w| [*w, [w[2], w[3], w[0], w[1]]]).collect();
    if let Some(ws) = doc.get_mut("wires").and_then(|v| v.as_array_mut()) {
        ws.retain(|v| {
            let Some(w) = wire(v) else { return true };
            match (pin_of.get(&[w[0], w[1]]), pin_of.get(&[w[2], w[3]])) {
                (Some(a), Some(b)) if a == b => had.contains(&w),
                _ => true,
            }
        });
    }
}
