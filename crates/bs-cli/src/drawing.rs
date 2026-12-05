//! The drawing-quality gate for agents (`bspice mcp`, `bspice app`): a schematic the user sees must be drawn with
//! library symbols, real parts where they fit, wires instead of net-label ties, and no shorts or drawing faults.
//!
//! [`check`] reads a `.bsc` document and lists findings in three grades:
//! * fault: refused on a user-facing edit unless the call gives `justify` (custom symbols, label ties between
//!   neighbouring points, two net names on one net, a part with every pin on one net, a wire through a part body or over
//!   a pin it does not join, overlapping wires, overlapping bodies, pins that fit no orientation of their symbol);
//! * todo: refused at save / open (dangling wire ends, pins left open that DEVICES.md does not allow to be open), noted
//!   on edits so a circuit can be built in steps;
//! * hint: never refused (a generic part where a catalog part fits, layout moves).
//!
//! [`gate`] wraps every tool call of a [`Session`]: scratch runs (a headless document opened with
//! `purpose: "scratch"`, `bspice app --scratch`) pass untouched; everything else is checked before (headless: on a
//! copy, the document is unchanged when refused) and after (the window: what the editor really drew). Only findings
//! the call introduces count, so an existing drawing never blocks an edit. A `justify` reason lets the call through and
//! is recorded in the document (`drawingJustified`), so later checks list it as justified instead of as a finding.
//! Geometry comes from docs/SYMBOLS.md (body extents) and the netlister of bs-engine (nets).
use crate::hub::RpcError;
use crate::mcp::Session;
use regex::Regex;
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::sync::OnceLock;

pub type Pt = [i64; 2];

/// Error code of a refused drawing (`bspice app` exit 1).
pub const E_DRAWING: i64 = -32013;

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum Sev {
    Fault,
    Todo,
    Hint,
}

impl Sev {
    pub fn name(self) -> &'static str {
        match self {
            Sev::Fault => "fault",
            Sev::Todo => "todo",
            Sev::Hint => "hint",
        }
    }
}

#[derive(Clone, Debug)]
pub struct Finding {
    pub rule: &'static str,
    pub sev: Sev,
    /// Stable identity (rule + part ids / net names / points) to tell new findings from old ones.
    pub key: String,
    pub msg: String,
    pub fix: String,
    pub parts: Vec<String>,
    pub at: Vec<Pt>,
}

impl Finding {
    pub fn line(&self) -> String {
        format!("{} {}: {} Fix: {}", self.sev.name(), self.rule, self.msg, self.fix)
    }
    pub fn to_json(&self) -> Value {
        json!({"rule": self.rule, "severity": self.sev.name(), "key": self.key, "message": self.msg, "fix": self.fix, "parts": self.parts, "at": self.at})
    }
}

fn f(rule: &'static str, sev: Sev, key: String, msg: String, fix: String, parts: Vec<String>, at: Vec<Pt>) -> Finding {
    Finding { rule, sev, key, msg, fix, parts, at }
}

// ---------------------------------------------------------------- symbol geometry (docs/SYMBOLS.md)

#[derive(Clone, Debug)]
enum Body {
    /// Two-pin: centred between the pins, `l` along, `w` across.
    Centred(f64, f64),
    /// Rotation-0 box relative to the origin: x0, y0, x1, y1.
    Box([f64; 4]),
}

#[derive(Clone, Debug)]
struct SymRow {
    ty: String,
    variants: Vec<String>,
    /// Fixed layouts (section 1) are matched strictly: pins that fit none of their orientations draw a dashed box.
    fixed: bool,
    pins: Option<Vec<Pt>>,
    body: Option<Body>,
}

fn sym_rows() -> &'static Vec<SymRow> {
    static ROWS: OnceLock<Vec<SymRow>> = OnceLock::new();
    ROWS.get_or_init(|| {
        let doc = include_str!("../../../docs/SYMBOLS.md");
        let num = Regex::new(r"\((-?\d+(?:\.\d+)?), (-?\d+(?:\.\d+)?)\)").unwrap();
        let centred = Regex::new(r"centred, (\d+(?:\.\d+)?) long × (\d+(?:\.\d+)?) wide").unwrap();
        let icbox = Regex::new(r"x ±(\d+(?:\.\d+)?), y ±(\d+(?:\.\d+)?)").unwrap();
        let mut out = vec![];
        let mut section = 0;
        for line in doc.lines() {
            if line.starts_with("## Fixed and two-pin layouts") {
                section = 1;
                continue;
            }
            if line.starts_with("### All IC types") {
                section = 2;
                continue;
            }
            if line.starts_with("## ") && section == 1 {
                section = 0;
            }
            if section == 0 || !line.starts_with("| `") {
                continue;
            }
            let cells: Vec<&str> = line.trim().trim_matches('|').split('|').map(|c| c.trim()).collect();
            let want = if section == 1 { 4 } else { 5 };
            if cells.len() < want {
                continue;
            }
            let ty = cells[0].trim_matches('`').to_string();
            let variants: Vec<String> = cells[1].split(',').map(|v| v.trim().to_string()).filter(|v| !v.is_empty() && v != "–").collect();
            let pin_cell = if section == 1 { cells[2] } else { cells[3] };
            let two_pin = pin_cell.contains("two-pin");
            let mut pins = vec![];
            let mut grid = !two_pin;
            for c in num.captures_iter(pin_cell) {
                let (x, y): (f64, f64) = (c[1].parse().unwrap_or(f64::NAN), c[2].parse().unwrap_or(f64::NAN));
                if x.fract() != 0.0 || y.fract() != 0.0 {
                    grid = false;
                }
                pins.push([x as i64, y as i64]);
            }
            let ext = if section == 1 { cells[3] } else { cells[4] };
            let body = if let Some(c) = centred.captures(ext) {
                Some(Body::Centred(c[1].parse().unwrap_or(1.0), c[2].parse().unwrap_or(1.0)))
            } else if let Some(c) = icbox.captures(ext) {
                let (a, b): (f64, f64) = (c[1].parse().unwrap_or(1.0), c[2].parse().unwrap_or(1.0));
                Some(Body::Box([-a, -b, a, b]))
            } else {
                let v: Vec<f64> = num.captures_iter(ext).flat_map(|c| [c[1].parse().unwrap_or(0.0), c[2].parse().unwrap_or(0.0)]).collect();
                if v.len() == 4 {
                    Some(Body::Box([v[0], v[1], v[2], v[3]]))
                } else {
                    None
                }
            };
            out.push(SymRow { ty, variants, fixed: section == 1, pins: if grid && !pins.is_empty() { Some(pins) } else { None }, body });
        }
        out
    })
}

fn tf(x: f64, y: f64, rot: i64, mirror: bool) -> (f64, f64) {
    let (mut x, mut y) = if mirror { (-x, y) } else { (x, y) };
    for _ in 0..rot.rem_euclid(4) {
        (x, y) = (-y, x);
    }
    (x, y)
}

/// What the part's stored pins say about its symbol.
enum Fit {
    /// The body box in absolute grid coordinates.
    Body([f64; 4]),
    /// A fixed symbol whose layout none of the 8 orientations matches: the editor draws a dashed box.
    NoFit,
    /// Unknown geometry (custom symbol, a box sized by parameters): only the pin box is known.
    Unknown,
}

fn part_fit(ty: &str, variant: Option<&str>, pins: &[Pt]) -> Fit {
    let rows: Vec<&SymRow> = sym_rows().iter().filter(|r| r.ty == ty).collect();
    if rows.is_empty() {
        return Fit::Unknown;
    }
    if pins.len() == 2 && rows.iter().any(|r| matches!(r.body, Some(Body::Centred(..)))) {
        let row = variant.and_then(|v| rows.iter().find(|r| r.variants.iter().any(|x| x == v))).unwrap_or(&rows[0]);
        let (l, w) = match row.body {
            Some(Body::Centred(l, w)) => (l, w),
            _ => (1.6, 1.0),
        };
        let (a, b) = (pins[0], pins[1]);
        let m = [(a[0] + b[0]) as f64 / 2.0, (a[1] + b[1]) as f64 / 2.0];
        if a[1] == b[1] {
            return Fit::Body([m[0] - l / 2.0, m[1] - w / 2.0, m[0] + l / 2.0, m[1] + w / 2.0]);
        }
        if a[0] == b[0] {
            return Fit::Body([m[0] - w / 2.0, m[1] - l / 2.0, m[0] + w / 2.0, m[1] + l / 2.0]);
        }
        return Fit::Unknown;
    }
    // the variant's row first, then every row of the type with as many pins
    let mut order: Vec<&SymRow> = vec![];
    if let Some(v) = variant {
        order.extend(rows.iter().copied().filter(|r| r.variants.iter().any(|x| x == v)));
    }
    order.extend(rows.iter().copied());
    let mut strict = false;
    for r in order {
        let Some(off) = &r.pins else { continue };
        if off.len() != pins.len() {
            continue;
        }
        strict |= r.fixed;
        for mirror in [false, true] {
            for rot in 0..4 {
                let (ox, oy) = tf(off[0][0] as f64, off[0][1] as f64, rot, mirror);
                let at = [pins[0][0] as f64 - ox, pins[0][1] as f64 - oy];
                let ok = off.iter().zip(pins).all(|(o, p)| {
                    let (x, y) = tf(o[0] as f64, o[1] as f64, rot, mirror);
                    (at[0] + x - p[0] as f64).abs() < 1e-9 && (at[1] + y - p[1] as f64).abs() < 1e-9
                });
                if ok {
                    if let Some(Body::Box(b)) = &r.body {
                        let (x0, y0) = tf(b[0], b[1], rot, mirror);
                        let (x1, y1) = tf(b[2], b[3], rot, mirror);
                        return Fit::Body([at[0] + x0.min(x1), at[1] + y0.min(y1), at[0] + x0.max(x1), at[1] + y0.max(y1)]);
                    }
                    return Fit::Unknown;
                }
            }
        }
    }
    if strict && rows.iter().all(|r| r.fixed) {
        Fit::NoFit
    } else {
        Fit::Unknown
    }
}

/// The pin box shrunk by one unit (the leads): a safe inner estimate of a body whose drawing is not known.
fn inner_box(pins: &[Pt]) -> Option<[f64; 4]> {
    if pins.len() < 3 {
        return None;
    }
    let x0 = pins.iter().map(|p| p[0]).min()? as f64 + 1.0;
    let x1 = pins.iter().map(|p| p[0]).max()? as f64 - 1.0;
    let y0 = pins.iter().map(|p| p[1]).min()? as f64 + 1.0;
    let y1 = pins.iter().map(|p| p[1]).max()? as f64 - 1.0;
    (x1 - x0 >= 1.0 && y1 - y0 >= 1.0).then_some([x0, y0, x1, y1])
}

/// The body box with its own pins on or outside it: a symbol's box is its bounding box (an op-amp's supply pins sit
/// inside the triangle's box, a ground flag's pin 0.1 below its top), and a wire leaving such a pin is not a fault.
fn clip_to_pins(mut b: [f64; 4], pins: &[Pt]) -> [f64; 4] {
    for p in pins {
        if !inside(*p, b) {
            continue;
        }
        let (x, y) = (p[0] as f64, p[1] as f64);
        let d = [x - b[0], y - b[1], b[2] - x, b[3] - y];
        let k = (0..4).min_by(|&i, &j| d[i].total_cmp(&d[j])).unwrap_or(0);
        b[k] = if k % 2 == 0 { x } else { y };
    }
    b
}

fn shrink(b: [f64; 4], d: f64) -> [f64; 4] {
    [b[0] + d, b[1] + d, b[2] - d, b[3] - d]
}

fn inside(p: Pt, b: [f64; 4]) -> bool {
    let (x, y) = (p[0] as f64, p[1] as f64);
    x > b[0] && x < b[2] && y > b[1] && y < b[3]
}

/// Does the segment cross the open box? (Liang-Barsky clip.)
fn seg_hits(w: [i64; 4], b: [f64; 4]) -> bool {
    let (x0, y0, x1, y1) = (w[0] as f64, w[1] as f64, w[2] as f64, w[3] as f64);
    let (dx, dy) = (x1 - x0, y1 - y0);
    let (mut t0, mut t1) = (0.0f64, 1.0f64);
    for (p, q) in [(-dx, x0 - b[0]), (dx, b[2] - x0), (-dy, y0 - b[1]), (dy, b[3] - y0)] {
        if p == 0.0 {
            if q <= 0.0 {
                return false;
            }
        } else {
            let r = q / p;
            if p < 0.0 {
                t0 = t0.max(r);
            } else {
                t1 = t1.min(r);
            }
        }
    }
    t1 - t0 > 1e-9
}

// ---------------------------------------------------------------- document reading

struct DPart {
    id: String,
    ty: String,
    variant: Option<String>,
    pins: Vec<Pt>,
    v: Value,
}

struct Lab {
    name: String,
    at: Pt,
    /// labels, globals, ports, power
    kind: &'static str,
}

fn ipt(v: &Value) -> Option<(Pt, bool)> {
    let a = v.as_array()?;
    if a.len() != 2 {
        return None;
    }
    let x = a[0].as_f64()?;
    let y = a[1].as_f64()?;
    Some(([x.round() as i64, y.round() as i64], x.fract() == 0.0 && y.fract() == 0.0))
}

struct Dsu(Vec<usize>);
impl Dsu {
    fn find(&mut self, mut k: usize) -> usize {
        while self.0[k] != k {
            self.0[k] = self.0[self.0[k]];
            k = self.0[k];
        }
        k
    }
    fn union(&mut self, a: usize, b: usize) {
        let (ra, rb) = (self.find(a), self.find(b));
        if ra != rb {
            self.0[ra.max(rb)] = ra.min(rb);
        }
    }
}

fn is_bus_name(n: &str) -> bool {
    n.contains('[') && n.contains(']')
}

fn ground_name(n: &str) -> bool {
    matches!(n.to_ascii_uppercase().as_str(), "GND" | "0")
}

/// Supply rails and grounds: normal to tie by flags and labels across a sheet.
fn rail_name(n: &str) -> bool {
    static R: OnceLock<Regex> = OnceLock::new();
    R.get_or_init(|| {
        Regex::new(r"(?i)^(GND|[ADPS]GND|GNDA|GNDD|0|COM|VCC\w*|VDD\w*|VEE\w*|VSS\w*|AVDD|DVDD|AVCC|VBAT\w*|VBUS|VSYS|VIN|VREF\w*|VPP|VNN|VS|VP|VN|V\+|V-|VPOS|VNEG|[+-]?\d+(\.\d+)?V\d*|[+-]?\d+V\d+|\+?\d+V[A-Z]*|-\d+V[A-Z]*|RAIL\w*|SUPPLY\w*|PWR\w*)$").unwrap()
    })
    .is_match(n.trim())
}

/// Symbol ids that ship in parts/library (the repo's library symbols, not agent-made ones).
fn library_symbols() -> &'static HashSet<String> {
    static S: OnceLock<HashSet<String>> = OnceLock::new();
    S.get_or_init(|| crate::mcp::library_items("all", None, Some("library"), false).iter().filter_map(|it| it["symbol"].as_str().map(String::from)).collect())
}

/// Real catalog parts that fit a generic part: (part number, catalog id).
fn real_parts(ty: &str, variant: Option<&str>) -> Vec<(String, Option<String>)> {
    let (kind, mpns): (&str, &[&str]) = match (ty, variant.unwrap_or("")) {
        ("npn", _) => ("npn", &["2N3904", "BC547B", "2N2222A"]),
        ("pnp", _) => ("pnp", &["2N3906", "BC557B"]),
        ("nmos", "power") => ("nmos", &["IRLZ44N", "IRF540N"]),
        ("nmos", _) => ("nmos", &["2N7002", "BSS138"]),
        ("pmos", "power") => ("pmos", &["IRF9540N", "IRF4905"]),
        ("pmos", _) => ("pmos", &["BSS84", "AO3401"]),
        ("njf", _) => ("jfet", &["2N5457", "J310"]),
        ("pjf", _) => ("jfet", &["2N5460", "J175"]),
        ("diode", "zener") => ("zener", &["BZX84C5V1", "1N4733A"]),
        ("diode", "schottky") => ("schottky", &["BAT54", "1N5819"]),
        ("diode", _) => ("diode", &["1N4148", "1N4007"]),
        ("opamp", _) => ("opamp", &["LM358", "TL072", "NE5532"]),
        ("comparator", _) => ("comparator", &["LM393", "LM311"]),
        ("timer555", _) => ("timer", &["NE555"]),
        _ => return vec![],
    };
    static CACHE: OnceLock<std::sync::Mutex<HashMap<String, Vec<(String, String)>>>> = OnceLock::new();
    let cache = CACHE.get_or_init(Default::default);
    let mut g = cache.lock().unwrap_or_else(|e| e.into_inner());
    let list = g
        .entry(kind.to_string())
        .or_insert_with(|| {
            let Some(cat) = bs_models::catalog::Catalog::find_default().and_then(|d| bs_models::catalog::Catalog::open(&d).ok()) else { return vec![] };
            cat.entries(kind).map(|es| es.into_iter().map(|e| (e.mpn, e.id)).collect()).unwrap_or_default()
        })
        .clone();
    drop(g);
    mpns.iter()
        .map(|m| {
            let hit = list.iter().find(|(mpn, _)| mpn.eq_ignore_ascii_case(m)).or_else(|| list.iter().find(|(mpn, _)| mpn.to_ascii_uppercase().starts_with(&m.to_ascii_uppercase())));
            match hit {
                Some((mpn, id)) => (mpn.clone(), Some(id.clone())),
                None => (m.to_string(), None),
            }
        })
        .filter(|(_, id)| id.is_some() || list.is_empty())
        .collect()
}

// ---------------------------------------------------------------- the check

/// Every finding of the document (justified ones included; see [`justified_keys`]). Only the top sheet is drawn here;
/// modules are checked when they are opened.
pub fn check(doc: &Value) -> Vec<Finding> {
    let mut out = vec![];
    let mut parts: Vec<DPart> = vec![];
    for p in doc["parts"].as_array().into_iter().flatten() {
        let id = p["id"].as_str().unwrap_or("?").to_string();
        let mut pins = vec![];
        for q in p["pins"].as_array().into_iter().flatten() {
            if let Some((pt, whole)) = ipt(q) {
                if !whole {
                    out.push(f("OFF_GRID", Sev::Fault, format!("grid:{id}"), format!("{id} has a pin off the grid at {q}."), format!("Place {id} with whole grid units (add it with `at`, or set its pins to integers)."), vec![id.clone()], vec![pt]));
                }
                pins.push(pt);
            }
        }
        parts.push(DPart { id, ty: p["type"].as_str().unwrap_or("").to_string(), variant: p["variant"].as_str().map(String::from), pins, v: p.clone() });
    }
    let wires: Vec<[i64; 4]> = doc["wires"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|w| {
            let a = w.as_array()?;
            (a.len() == 4).then(|| [0, 1, 2, 3].map(|k| a[k].as_f64().unwrap_or(0.0).round() as i64))
        })
        .collect();
    let mut labs: Vec<Lab> = vec![];
    for (key, kind) in [("labels", "labels"), ("globals", "globals"), ("ports", "ports")] {
        for l in doc[key].as_array().into_iter().flatten() {
            if let (Some(n), Some((at, _))) = (l["name"].as_str(), l.get("at").and_then(ipt)) {
                labs.push(Lab { name: n.to_string(), at, kind });
            }
        }
    }
    for l in doc["power"].as_array().into_iter().flatten() {
        if let (Some(n), Some((at, _))) = (l["net"].as_str(), l.get("at").and_then(ipt)) {
            let n = if l["style"].as_str() == Some("gnd") { "GND" } else { n };
            labs.push(Lab { name: n.to_string(), at, kind: "power" });
        }
    }
    // the netlist the engine solves (names, ground, labels, sheets)
    let circ = bs_engine::circuit::parse_file(&doc.to_string()).ok().map(bs_engine::circuit::netlist);
    let pin_name = |id: &str, k: usize| -> String {
        circ.as_ref().and_then(|c| c.part(id)).map(|p| p.pin_label(k)).unwrap_or_else(|| format!("{id} pin {}", k + 1))
    };
    let net_of = |p: Pt| circ.as_ref().and_then(|c| c.net_at([p[0] as i32, p[1] as i32]));

    // geometric islands: wires and points only (no labels), to see what the labels tie together
    let mut idx: HashMap<Pt, usize> = HashMap::new();
    let mut id_of = |p: Pt| {
        let n = idx.len();
        *idx.entry(p).or_insert(n)
    };
    let wire_ends: Vec<(usize, usize)> = wires.iter().map(|w| (id_of([w[0], w[1]]), id_of([w[2], w[3]]))).collect();
    for p in &parts {
        for q in &p.pins {
            id_of(*q);
        }
    }
    for l in &labs {
        id_of(l.at);
    }
    let mut dsu = Dsu((0..idx.len()).collect());
    for (a, b) in &wire_ends {
        dsu.union(*a, *b);
    }
    let island = |p: Pt, dsu: &mut Dsu| idx.get(&p).map(|&k| dsu.find(k)).unwrap_or(usize::MAX);
    // what sits on each island
    let mut island_pins: HashMap<usize, Vec<(String, usize)>> = HashMap::new();
    for p in &parts {
        for (k, q) in p.pins.iter().enumerate() {
            island_pins.entry(island(*q, &mut dsu)).or_default().push((p.id.clone(), k));
        }
    }
    let mut island_wired: HashSet<usize> = HashSet::new();
    for w in &wires {
        island_wired.insert(island([w[0], w[1]], &mut dsu));
    }
    let gnd_islands: HashSet<usize> = parts.iter().filter(|p| p.ty == "gnd" && p.v.pointer("/p/net").and_then(|v| v.as_str()).map(|s| s.is_empty() || ground_name(s)).unwrap_or(true)).filter_map(|p| p.pins.first().map(|q| island(*q, &mut dsu))).collect();
    let describe_island = |isl: usize, at: Pt| -> String {
        let ps: Vec<String> = island_pins.get(&isl).map(|v| v.iter().filter(|(id, _)| parts.iter().find(|p| &p.id == id).map(|p| p.ty != "gnd").unwrap_or(true)).take(3).map(|(id, k)| pin_name(id, *k)).collect()).unwrap_or_default();
        if ps.is_empty() {
            format!("({}, {})", at[0], at[1])
        } else {
            format!("{} at ({}, {})", ps.join(" / "), at[0], at[1])
        }
    };

    // ---- custom symbols and symbols that fit no orientation
    let libsym = library_symbols();
    let mut bodies: Vec<(usize, [f64; 4])> = vec![];
    for (i, p) in parts.iter().enumerate() {
        if let Some(sym) = p.v["symbol"].as_str() {
            if !libsym.contains(sym) {
                out.push(f("CUSTOM_SYMBOL", Sev::Fault, format!("custom:{}", p.id), format!("{} is drawn with the custom symbol \"{sym}\" instead of the library symbol for type {}.", p.id, p.ty), format!("Use the built-in symbol (add_part type {} without `symbol`) or a library part (place_part from parts_list). Keep the custom symbol only with justify saying why no library symbol fits.", p.ty), vec![p.id.clone()], p.pins.first().copied().into_iter().collect()));
            }
            if let Some(b) = inner_box(&p.pins) {
                bodies.push((i, b));
            }
            continue;
        }
        match part_fit(&p.ty, p.variant.as_deref(), &p.pins) {
            Fit::Body(b) => bodies.push((i, clip_to_pins(b, &p.pins))),
            Fit::NoFit => {
                out.push(f("NO_SYMBOL_FIT", Sev::Fault, format!("nofit:{}", p.id), format!("The pins of {} ({}) fit no orientation of its symbol, so the editor draws it as a dashed box.", p.id, p.ty), format!("Delete {} and add it again with `at` and `rot` so the library symbol places its pins.", p.id), vec![p.id.clone()], p.pins.clone()));
                if let Some(b) = inner_box(&p.pins) {
                    bodies.push((i, b));
                }
            }
            Fit::Unknown => {
                if p.pins.len() == 2 && p.pins[0][0] != p.pins[1][0] && p.pins[0][1] != p.pins[1][1] {
                    out.push(f("DIAGONAL_PART", Sev::Fault, format!("diag:{}", p.id), format!("{} is drawn diagonally from ({}, {}) to ({}, {}).", p.id, p.pins[0][0], p.pins[0][1], p.pins[1][0], p.pins[1][1]), format!("Give {} two pins on one grid line (same x or same y), 4 units apart.", p.id), vec![p.id.clone()], p.pins.clone()));
                } else if let Some(b) = inner_box(&p.pins) {
                    bodies.push((i, b));
                }
            }
        }
    }

    // ---- wires through bodies, pins inside other bodies, overlapping bodies
    for &(i, b) in &bodies {
        let p = &parts[i];
        if p.ty == "gnd" {
            continue; // a ground flag sits on its wire; its drawing reaches 0.1 above the pin
        }
        let sb = shrink(b, 0.05);
        let hits: Vec<&[i64; 4]> = wires.iter().filter(|w| seg_hits(**w, sb)).collect();
        if let Some(w) = hits.first() {
            out.push(f("WIRE_THROUGH_PART", Sev::Fault, format!("through:{}", p.id), format!("The wire from ({}, {}) to ({}, {}) runs through the body of {}{}.", w[0], w[1], w[2], w[3], p.id, if hits.len() > 1 { format!(" ({} wires do)", hits.len()) } else { String::new() }), format!("Route the wire around {} (a wire touches a part only at its pin ends), or move {} off the wire.", p.id, p.id), vec![p.id.clone()], vec![[w[0], w[1]], [w[2], w[3]]]));
        }
        for q in &parts {
            if q.id == p.id || q.ty == "gnd" {
                continue;
            }
            for (k, pin) in q.pins.iter().enumerate() {
                if inside(*pin, sb) {
                    out.push(f("PIN_IN_BODY", Sev::Fault, format!("pinin:{}:{}", q.id, p.id), format!("{} at ({}, {}) lies inside the body of {}.", pin_name(&q.id, k), pin[0], pin[1], p.id), format!("Move {} or {} so the bodies stand apart, with a wire between the pins.", q.id, p.id), vec![q.id.clone(), p.id.clone()], vec![*pin]));
                    break;
                }
            }
        }
    }
    for (a, &(i, ba)) in bodies.iter().enumerate() {
        for &(j, bb) in &bodies[a + 1..] {
            let (x0, y0, x1, y1) = (ba[0].max(bb[0]), ba[1].max(bb[1]), ba[2].min(bb[2]), ba[3].min(bb[3]));
            let (pi, pj) = (&parts[i], &parts[j]);
            // a ground flag on a pin of the part grounds that pin: its corner near the body is how it is drawn
            let flag_on_pin = (pi.ty == "gnd" && pi.pins.first().is_some_and(|g| pj.pins.contains(g))) || (pj.ty == "gnd" && pj.pins.first().is_some_and(|g| pi.pins.contains(g)));
            if x1 - x0 > 0.25 && y1 - y0 > 0.25 && !flag_on_pin {
                let (u, v) = if pi.id < pj.id { (&pi.id, &pj.id) } else { (&pj.id, &pi.id) };
                out.push(f("BODY_OVERLAP", Sev::Fault, format!("overlap:{u}|{v}"), format!("The bodies of {u} and {v} overlap around ({:.0}, {:.0}).", (x0 + x1) / 2.0, (y0 + y1) / 2.0), format!("Move {v} at least 2 grid units away from {u} and wire them."), vec![u.clone(), v.clone()], vec![]));
            } else if pi.ty != "gnd" && pj.ty != "gnd" {
                let gap = (x0 - x1).max(y0 - y1);
                let touching_pins = pi.pins.iter().any(|q| pj.pins.contains(q));
                if gap < 0.4 && !touching_pins {
                    let (u, v) = if pi.id < pj.id { (&pi.id, &pj.id) } else { (&pj.id, &pi.id) };
                    out.push(f("LAYOUT_CRAMPED", Sev::Hint, format!("cramped:{u}|{v}"), format!("{u} and {v} nearly touch (gap {:.1} grid units).", gap.max(0.0)), format!("Leave at least 1 grid unit between part bodies: move {v} 2 units away."), vec![u.clone(), v.clone()], vec![]));
                }
            }
        }
    }

    // ---- wires: overlaps, T-ends that do not join, pins on a wire's middle, dangling ends, crossings
    let mut lines: BTreeMap<(bool, i64), Vec<(i64, i64, usize)>> = BTreeMap::new();
    for (k, w) in wires.iter().enumerate() {
        if w[1] == w[3] && w[0] != w[2] {
            lines.entry((true, w[1])).or_default().push((w[0].min(w[2]), w[0].max(w[2]), k));
        } else if w[0] == w[2] && w[1] != w[3] {
            lines.entry((false, w[0])).or_default().push((w[1].min(w[3]), w[1].max(w[3]), k));
        }
    }
    for ((horiz, c), segs) in &mut lines {
        segs.sort();
        let mut reach: Option<(i64, usize)> = None;
        for &(a, b, k) in segs.iter() {
            if let Some((r, rk)) = reach {
                if a < r {
                    let (s, e) = (a, b.min(r));
                    let p0 = if *horiz { [s, *c] } else { [*c, s] };
                    let p1 = if *horiz { [e, *c] } else { [*c, e] };
                    let w1 = wires[rk];
                    let w2 = wires[k];
                    out.push(f("WIRE_OVERLAP", Sev::Fault, format!("wover:{},{}-{},{}", p0[0], p0[1], p1[0], p1[1]), format!("Wires w:{},{},{},{} and w:{},{},{},{} lie on top of each other from ({}, {}) to ({}, {}): it looks like one wire but the engine joins wires only at their ends.", w1[0], w1[1], w1[2], w1[3], w2[0], w2[1], w2[2], w2[3], p0[0], p0[1], p1[0], p1[1]), "Delete one of them and draw a single wire, ending each wire at a pin, a wire end or a junction.".into(), vec![], vec![p0, p1]));
                }
            }
            if reach.map(|(r, _)| b > r).unwrap_or(true) {
                reach = Some((b, k));
            }
        }
    }
    let mut ends: HashMap<Pt, usize> = HashMap::new();
    for w in &wires {
        *ends.entry([w[0], w[1]]).or_default() += 1;
        *ends.entry([w[2], w[3]]).or_default() += 1;
    }
    let mut pin_pts: HashMap<Pt, Vec<(String, usize)>> = HashMap::new();
    for p in &parts {
        for (k, q) in p.pins.iter().enumerate() {
            pin_pts.entry(*q).or_default().push((p.id.clone(), k));
        }
    }
    let lab_pts: HashSet<Pt> = labs.iter().map(|l| l.at).collect();
    let mut sheet_pins: HashSet<Pt> = HashSet::new();
    for sh in doc["sheets"].as_array().into_iter().flatten() {
        let at = sh.get("at").and_then(ipt).map(|x| x.0).unwrap_or([0, 0]);
        let size = sh.get("size").and_then(ipt).map(|x| x.0).unwrap_or([0, 0]);
        for p in sh["pins"].as_array().into_iter().flatten() {
            let off = p["offset"].as_i64().unwrap_or(0);
            sheet_pins.insert(match p["side"].as_str().unwrap_or("l") {
                "r" => [at[0] + size[0], at[1] + off],
                "t" => [at[0] + off, at[1]],
                "b" => [at[0] + off, at[1] + size[1]],
                _ => [at[0], at[1] + off],
            });
        }
    }
    // the middle of which wire a point lies on
    let mid_of = |p: Pt| -> Option<[i64; 4]> {
        lines.get(&(true, p[1])).into_iter().flatten().find(|s| p[0] > s.0 && p[0] < s.1).map(|s| wires[s.2]).or_else(|| lines.get(&(false, p[0])).into_iter().flatten().find(|s| p[1] > s.0 && p[1] < s.1).map(|s| wires[s.2]))
    };
    let mut seen_end: HashSet<Pt> = HashSet::new();
    for w in &wires {
        for e in [[w[0], w[1]], [w[2], w[3]]] {
            if !seen_end.insert(e) {
                continue;
            }
            let joined = ends[&e] > 1 || pin_pts.contains_key(&e) || lab_pts.contains(&e) || sheet_pins.contains(&e);
            if let Some(m) = mid_of(e) {
                {
                    out.push(f("WIRE_END_ON_WIRE", Sev::Fault, format!("tmid:{},{}", e[0], e[1]), format!("A wire ends at ({}, {}) on the middle of wire w:{},{},{},{}: it looks joined, but wires join only at their ends, so the engine leaves it open.", e[0], e[1], m[0], m[1], m[2], m[3]), format!("Split w:{},{},{},{} at ({}, {}) (delete it and draw two wires that end there), or end the wire elsewhere.", m[0], m[1], m[2], m[3], e[0], e[1]), vec![], vec![e]));
                }
                continue;
            }
            if !joined {
                out.push(f("DANGLING_WIRE", Sev::Todo, format!("dangle:{},{}", e[0], e[1]), format!("The wire end at ({}, {}) is connected to nothing.", e[0], e[1]), format!("Extend the wire to a pin or another wire end, or delete the stub ending at ({}, {}).", e[0], e[1]), vec![], vec![e]));
            }
        }
    }
    for (q, owners) in &pin_pts {
        if let Some(m) = mid_of(*q) {
            if ends.get(q).copied().unwrap_or(0) == 0 {
                let (id, k) = &owners[0];
                if bodies.iter().any(|(i, b)| &parts[*i].id == id && seg_hits(m, shrink(*b, 0.05))) {
                    continue; // already a wire through the part
                }
                out.push(f("PIN_ON_WIRE", Sev::Fault, format!("pinmid:{id}.{k}"), format!("Wire w:{},{},{},{} runs over {} at ({}, {}) without ending there, so the pin is not connected although it looks it.", m[0], m[1], m[2], m[3], pin_name(id, *k), q[0], q[1]), format!("End the wire at the pin (split it at ({}, {})) if they belong together, else route the wire around the pin.", q[0], q[1]), vec![id.clone()], vec![*q]));
            }
        }
    }
    // crossings of wires of different islands (an X, no junction)
    let mut crossings: Vec<Pt> = vec![];
    'outer: for ((h, y), hs) in lines.range((true, i64::MIN)..) {
        if !*h {
            continue;
        }
        for (x0, x1, hk) in hs {
            for ((_, x), vs) in lines.range((false, x0 + 1)..(false, *x1)) {
                for (y0, y1, vk) in vs {
                    if y > y0 && y < y1 {
                        let a = island([wires[*hk][0], wires[*hk][1]], &mut dsu);
                        let b = island([wires[*vk][0], wires[*vk][1]], &mut dsu);
                        if a != b {
                            crossings.push([*x, *y]);
                            if crossings.len() > 200 {
                                break 'outer;
                            }
                        }
                    }
                }
            }
        }
    }
    for c in crossings.iter().take(20) {
        out.push(f("LAYOUT_CROSSING", Sev::Hint, format!("cross:{},{}", c[0], c[1]), format!("Two wires of different nets cross at ({}, {}).", c[0], c[1]), "Move a part or reroute one wire so the nets do not cross (inputs left, outputs right, supply on top, ground at the bottom).".into(), vec![], vec![*c]));
    }

    // ---- names: two names on one island, labels tying neighbours instead of a wire
    let mut names_on: BTreeMap<usize, BTreeSet<String>> = BTreeMap::new();
    for l in &labs {
        if is_bus_name(&l.name) {
            continue;
        }
        let isl = island(l.at, &mut dsu);
        let n = if ground_name(&l.name) { "GND".to_string() } else { l.name.clone() };
        names_on.entry(isl).or_default().insert(n);
    }
    for isl in &gnd_islands {
        names_on.entry(*isl).or_default().insert("GND".into());
    }
    for (isl, names) in &names_on {
        if names.len() > 1 {
            let at = labs.iter().find(|l| island(l.at, &mut dsu) == *isl).map(|l| l.at).unwrap_or([0, 0]);
            let list: Vec<&String> = names.iter().collect();
            out.push(f("NET_SHORT", Sev::Fault, format!("short:{}", list.iter().map(|s| s.as_str()).collect::<Vec<_>>().join("|")), format!("Nets {} are joined by wires at {}: a short between two named nets.", list.iter().map(|s| s.as_str()).collect::<Vec<_>>().join(" and "), describe_island(*isl, at)), "Remove the wire or label that joins them, or rename the labels to one name if they are meant to be one net.".into(), vec![], vec![at]));
        }
    }
    let rail_net = |p: Pt| -> bool {
        let (Some(c), Some(n)) = (circ.as_ref(), net_of(p)) else { return false };
        if n == 0 {
            return true;
        }
        c.parts.iter().any(|q| matches!(q.kind.as_str(), "vdc" | "battery" | "vref") && q.nets.len() == 2 && q.nets.contains(&n) && q.nets.contains(&0))
    };
    let buses = doc["buses"].as_array().is_some_and(|b| !b.is_empty());
    let mut by_name: BTreeMap<String, Vec<(Pt, usize)>> = BTreeMap::new();
    for l in &labs {
        if !matches!(l.kind, "labels" | "globals") || is_bus_name(&l.name) || rail_name(&l.name) || (buses && l.name.chars().last().is_some_and(|c| c.is_ascii_digit())) {
            continue;
        }
        by_name.entry(l.name.clone()).or_default().push((l.at, island(l.at, &mut dsu)));
    }
    for (name, pts) in &by_name {
        let mut best: Option<(i64, Pt, Pt, usize, usize)> = None;
        for (a, (pa, ia)) in pts.iter().enumerate() {
            for (pb, ib) in &pts[a + 1..] {
                if ia == ib {
                    continue;
                }
                let d = (pa[0] - pb[0]).abs() + (pa[1] - pb[1]).abs();
                // a label-only connection (a label straight on a pin, no wire) between neighbours reaches further
                let lim = if island_wired.contains(ia) && island_wired.contains(ib) { 12 } else { 16 };
                if d <= lim && best.map(|b| d < b.0).unwrap_or(true) {
                    best = Some((d, *pa, *pb, *ia, *ib));
                }
            }
        }
        if let Some((d, pa, pb, ia, ib)) = best {
            if rail_net(pa) {
                continue;
            }
            out.push(f("LABEL_TIE", Sev::Fault, format!("tie:{name}"), format!("Net label {name} ties {} to {} ({d} grid units apart) instead of a wire.", describe_island(ia, pa), describe_island(ib, pb)), format!("Draw a wire from ({}, {}) to ({}, {}) and keep at most one {name} label (labels are for long runs across the sheet, buses and supply rails).", pa[0], pa[1], pb[0], pb[1]), vec![], vec![pa, pb]));
        }
    }

    // ---- a circuit routed by labels (V3, owner 28 Nov): the parts are joined by same-name labels, not drawn wires, even
    // when no two labels are neighbours (LABEL_TIE). Counted: each extra wire island a signal label joins (supply rails,
    // ground and buses left out), against the wired islands that join two or more pins. Labels doing at least as much of
    // the joining as wires is a quick simulation sketch, not a schematic for the user.
    {
        let mut joins = 0usize;
        let mut names: Vec<String> = vec![];
        for (name, pts) in &by_name {
            let isl: BTreeSet<usize> = pts.iter().filter(|(p, _)| !rail_net(*p)).map(|(_, i)| *i).collect();
            if isl.len() >= 2 {
                joins += isl.len() - 1;
                names.push(name.clone());
            }
        }
        let wired = island_wired.iter().filter(|i| island_pins.get(i).map(|v| v.len() >= 2).unwrap_or(false)).count();
        if joins >= 2 && joins >= wired {
            let at: Vec<Pt> = names.iter().filter_map(|n| by_name.get(n)).flat_map(|v| v.iter().map(|(p, _)| *p)).take(8).collect();
            out.push(f("LABEL_ROUTED", Sev::Fault, "routed".into(), format!("The circuit is routed by net labels: {joins} connections are made by the labels {} and {wired} by drawn wires.", names.join(", ")), "Place the parts next to each other and draw wires between their pins (signal flow left to right, supplies up, ground down). Keep labels for long runs across the sheet, buses and supply rails. A quick run nobody sees: open the circuit with purpose: \"scratch\". If the user asked for a label drawing, pass justify with that request.".into(), vec![], at));
        }
    }

    // ---- nets of the engine: shorted parts, open pins
    if let Some(c) = &circ {
        for (pi, p) in c.parts.iter().enumerate() {
            if p.id.contains('/') || p.kind == "gnd" || p.pins.len() < 2 || matches!(p.kind.as_str(), "net_tie" | "jumper" | "conn" | "probe" | "label" | "testpoint" | "antenna" | "shield") {
                continue;
            }
            if p.nets.iter().all(|n| *n == p.nets[0]) {
                let what = if p.pins.len() == 2 { "both pins" } else { "every pin" };
                out.push(f("PART_SHORTED", Sev::Fault, format!("shorted:{}", p.id), format!("{} has {what} on one net ({}): it is shorted and does nothing.", p.id, c.net_desc(p.nets[0])), format!("Connect the pins of {} to different nets (check for a wire or label that joins them).", p.id), vec![p.id.clone()], p.pins.iter().map(|q| [q[0] as i64, q[1] as i64]).collect()));
                continue;
            }
            let info = bs_engine::checks::dc_info(p);
            for (k, &n) in p.nets.iter().enumerate() {
                if n == 0 || info.optional.contains(&k) {
                    continue;
                }
                let net = &c.nets[n];
                if net.pins.len() == 1 && net.pins[0].part == pi {
                    let q = [p.pins[k][0] as i64, p.pins[k][1] as i64];
                    let lab = labs.iter().find(|l| l.at == q).map(|l| format!(" (only label {}, which nothing else carries)", l.name)).unwrap_or_default();
                    out.push(f("OPEN_PIN", Sev::Todo, format!("open:{}.{k}", p.id), format!("{} at ({}, {}) is not connected{lab}.", p.pin_label(k), q[0], q[1]), format!("Wire {} into the circuit, or delete {} if it is not needed.", p.pin_label(k), p.id), vec![p.id.clone()], vec![q]));
                }
            }
        }
    }

    // ---- real parts and layout hints
    for p in &parts {
        let pp = &p.v["p"];
        let named = pp.get("modelId").is_some_and(|v| v.as_str().is_some_and(|s| !s.is_empty())) || pp.get("model").is_some_and(|v| v.as_str().is_some_and(|s| !s.is_empty())) || p.v.get("mpn").is_some() || p.v.get("partRef").is_some() || p.v.get("symbol").is_some();
        if !named {
            let real = real_parts(&p.ty, p.variant.as_deref());
            if !real.is_empty() {
                let list: Vec<String> = real.iter().map(|(m, id)| match id {
                    Some(id) => format!("{m} (modelId {id})"),
                    None => m.clone(),
                }).collect();
                out.push(f("GENERIC_PART", Sev::Hint, format!("generic:{}", p.id), format!("{} is a generic {} with no part number.", p.id, p.ty), format!("Use a real part: {}. set_param {} modelId <id>, or add it with p.modelId (the library gives its fitted values).", list.join(", "), p.id), vec![p.id.clone()], vec![]));
            }
        }
        if p.ty == "gnd" {
            if let Some(g) = p.pins.first() {
                // the parts this ground symbol sits on: their bodies should be above it
                if let Some(owner) = pin_pts.get(g).into_iter().flatten().find(|(id, _)| id != &p.id) {
                    if let Some((_, b)) = bodies.iter().find(|(i, _)| parts[*i].id == owner.0) {
                        if (b[1] + b[3]) / 2.0 > g[1] as f64 + 0.5 && parts.iter().find(|q| q.id == owner.0).is_some_and(|q| q.pins.len() == 2 && q.pins[0][0] == q.pins[1][0]) {
                            out.push(f("LAYOUT_GROUND_ON_TOP", Sev::Hint, format!("gndtop:{}", p.id), format!("{} sits at the top of {} at ({}, {}): ground is drawn above the part it grounds.", p.id, owner.0, g[0], g[1]), format!("Turn {} so its grounded pin is at the bottom (rotate it twice) and put {} below it.", owner.0, p.id), vec![p.id.clone(), owner.0.clone()], vec![*g]));
                        }
                    }
                }
            }
        }
        if matches!(p.ty.as_str(), "vdc" | "battery" | "vsin" | "vpulse" | "vpwl" | "vsquare") && p.pins.len() == 2 && p.pins[0][0] == p.pins[1][0] && p.pins[0][1] > p.pins[1][1] {
            if let Some(c) = &circ {
                if c.part(&p.id).is_some_and(|q| q.nets.get(1) == Some(&0) || q.nets.first() != Some(&0)) {
                    out.push(f("LAYOUT_SOURCE_UPSIDE_DOWN", Sev::Hint, format!("upside:{}", p.id), format!("{} has its + pin below its - pin.", p.id), format!("Rotate {} twice: + at the top, - towards ground at the bottom.", p.id), vec![p.id.clone()], p.pins.clone()));
                }
            }
        }
    }
    out
}

/// Keys the document marks as justified (`drawingJustified: [{key, rule, reason}]`).
pub fn justified_keys(doc: &Value) -> HashMap<String, String> {
    doc["drawingJustified"].as_array().into_iter().flatten().filter_map(|j| Some((j["key"].as_str()?.to_string(), j["reason"].as_str().unwrap_or("").to_string()))).collect()
}

/// The `check_drawing` result: findings by grade (justified ones apart) and one plain line each.
pub fn report(doc: &Value) -> Value {
    let all = check(doc);
    let just = justified_keys(doc);
    let (j, open): (Vec<&Finding>, Vec<&Finding>) = all.iter().partition(|x| just.contains_key(&x.key));
    let count = |s: Sev| open.iter().filter(|x| x.sev == s).count();
    let mut lines: Vec<String> = open.iter().map(|x| x.line()).collect();
    lines.sort_by_key(|l| if l.starts_with("fault") { 0 } else if l.starts_with("todo") { 1 } else { 2 });
    json!({
        "ok": count(Sev::Fault) == 0 && count(Sev::Todo) == 0,
        "faults": count(Sev::Fault),
        "todo": count(Sev::Todo),
        "hints": count(Sev::Hint),
        "lines": lines,
        "findings": open.iter().map(|x| x.to_json()).collect::<Vec<_>>(),
        "justified": j.iter().map(|x| json!({"key": x.key, "rule": x.rule, "reason": just.get(&x.key)})).collect::<Vec<_>>(),
        "rules": "Draw for the user with library symbols, real parts, wires (net labels only for long runs, buses and supply rails), no shorts, no wire through a part, no dangling ends, no open pins. A fault or todo is refused on user-facing edits and saves unless the call gives `justify`.",
    })
}

// ---------------------------------------------------------------- the gate

/// The line every drawing tool's description starts with.
pub const TOOL_RULE: &str = "Drawing for the user: library symbols, real parts (p.modelId), wires between neighbouring parts (net labels only for long runs, buses and supply rails), no shorts, no wire through a part. A call that breaks this is refused with the parts, points and fix. Pass `justify` only when it must be drawn that way.";

/// The tool table with the gate's arguments: `justify` on every tool that draws, `purpose` on open_circuit, and the
/// `check_drawing` tool.
pub fn with_gate(mut tools: Vec<Value>) -> Vec<Value> {
    let justify = json!({"type": "string", "description": "Why this must be drawn the way the drawing check refuses (a custom symbol, a label tie, a short that is meant). Recorded in the circuit."});
    for t in tools.iter_mut() {
        let name = t["name"].as_str().unwrap_or("").to_string();
        if EDITS.contains(&name.as_str()) || name == "open_circuit" || name == "save_circuit" {
            t["inputSchema"]["properties"]["justify"] = justify.clone();
            let d = t["description"].as_str().unwrap_or("").to_string();
            t["description"] = json!(format!("{d} {TOOL_RULE}"));
        }
        if name == "open_circuit" {
            t["inputSchema"]["properties"]["purpose"] = json!({"type": "string", "enum": ["user", "scratch"], "description": "scratch: a headless quick run nobody sees (no drawing check). Default user. The window is always user-facing."});
        }
        if name == "create_symbol" || name == "create_part" {
            let d = t["description"].as_str().unwrap_or("").to_string();
            t["description"] = json!(format!("Last resort: use a library symbol or part (symbols_list, parts_list, add_part with the built-in type) first. A custom symbol is refused without `justify`. {d}"));
        }
    }
    let at = tools.iter().position(|t| t["name"] == "get_diags").map(|i| i + 1).unwrap_or(tools.len());
    tools.insert(
        at,
        json!({"name": "check_drawing", "description": "Check a schematic the way the user will see it, before you show or save it: custom symbols, net-label ties that should be wires, shorts (two net names on one net, a part with every pin on one net), wires through parts or over pins, overlapping wires and bodies, dangling wire ends, open pins, plus hints (real catalog parts for generic ones, layout moves). Checks `path` (a .bsc file), `json` (a document) or the open circuit. Returns ok, counts, one plain line per finding with the fix, and the findings.", "inputSchema": {"type": "object", "properties": {"path": {"type": "string"}, "json": {"type": ["object", "string"]}}, "required": []}}),
    );
    tools
}

/// The tools whose result the user sees as a drawing.
const EDITS: &[&str] = &["apply", "add_part", "add_wire", "set_param", "delete", "move", "place_part", "create_symbol", "create_part"];

/// The ops a headless call of `name` applies (as `Headless::call` builds them), to check a copy before the change.
fn ops_for(name: &str, a: &Value) -> Option<Vec<Value>> {
    Some(match name {
        "apply" => a.get("ops")?.as_array()?.clone(),
        "add_part" => {
            let mut part = a.clone();
            if let Some(o) = part.as_object_mut() {
                o.remove("author");
            }
            if part.pointer("/p/modelId").is_some() {
                if let Some(cat) = bs_models::catalog::Catalog::find_default().and_then(|d| bs_models::catalog::Catalog::open(&d).ok()) {
                    crate::placement::complete_part(&mut part, &cat);
                }
            }
            vec![json!({"op": "add", "part": part})]
        }
        "add_wire" => vec![json!({"op": "wire", "a": a.get("a"), "b": a.get("b"), "via": a.get("via")})],
        "set_param" => vec![json!({"op": "set", "id": a.get("id"), "key": a.get("key"), "value": a.get("value")})],
        "delete" => vec![json!({"op": "del", "ids": a.get("ids")})],
        "move" => vec![json!({"op": "move", "ids": a.get("ids"), "dx": a.get("dx"), "dy": a.get("dy")})],
        _ => return None,
    })
}

/// Custom symbols the call itself creates or uses (decidable from its arguments).
fn custom_in_args(name: &str, a: &Value) -> Vec<Finding> {
    let mut out = vec![];
    let mk = |what: String, key: String| f("CUSTOM_SYMBOL", Sev::Fault, key, what, "Use a library symbol: add_part with the built-in type (docs/DEVICES.md), or place_part with a part from parts_list. A custom symbol needs justify saying why no library symbol fits.".into(), vec![], vec![]);
    match name {
        "create_symbol" => {
            let id = a.pointer("/symbol/id").and_then(|v| v.as_str()).unwrap_or("?");
            out.push(mk(format!("create_symbol makes the custom symbol \"{id}\"."), format!("symdef:{id}")));
        }
        "create_part" => {
            if let Some(id) = a.pointer("/bspart/symbol/id").and_then(|v| v.as_str()) {
                out.push(mk(format!("create_part makes a part with its own custom symbol \"{id}\"."), format!("symdef:{id}")));
            }
        }
        "add_part" => {
            if let Some(s) = a.get("symbol").and_then(|v| v.as_str()) {
                if !library_symbols().contains(s) {
                    out.push(mk(format!("add_part draws {} with the custom symbol \"{s}\".", a["type"].as_str().unwrap_or("the part")), format!("symuse:{s}")));
                }
            }
        }
        "apply" => {
            for op in a["ops"].as_array().into_iter().flatten() {
                match op["op"].as_str() {
                    Some("create_symbol") => {
                        let id = op.pointer("/symbol/id").and_then(|v| v.as_str()).unwrap_or("?");
                        out.push(mk(format!("The create_symbol op makes the custom symbol \"{id}\"."), format!("symdef:{id}")));
                    }
                    Some("create_part") => {
                        if let Some(id) = op.pointer("/bspart/symbol/id").and_then(|v| v.as_str()) {
                            out.push(mk(format!("The create_part op makes a part with its own custom symbol \"{id}\"."), format!("symdef:{id}")));
                        }
                    }
                    Some("add") => {
                        if let Some(s) = op.pointer("/part/symbol").and_then(|v| v.as_str()) {
                            if !library_symbols().contains(s) {
                                out.push(mk(format!("The add op draws {} with the custom symbol \"{s}\".", op.pointer("/part/type").and_then(|v| v.as_str()).unwrap_or("a part")), format!("symuse:{s}")));
                            }
                        }
                    }
                    _ => {}
                }
            }
        }
        _ => {}
    }
    out
}

fn new_findings(before: &[Finding], after: Vec<Finding>, just: &HashMap<String, String>) -> Vec<Finding> {
    let old: HashSet<&str> = before.iter().map(|x| x.key.as_str()).collect();
    after.into_iter().filter(|x| !old.contains(x.key.as_str()) && !just.contains_key(&x.key)).collect()
}

fn refusal(head: &str, bad: &[&Finding], tail: &str) -> RpcError {
    let mut lines = vec![head.to_string()];
    lines.extend(bad.iter().map(|x| x.line()));
    lines.push(tail.to_string());
    RpcError { code: E_DRAWING, message: lines.join("\n"), data: None }
}

const TAIL: &str = "Draw it for the user: library symbols, real parts, wires between neighbouring parts, no shorts. If it really must be drawn this way, call again with justify: \"<why>\" (it is recorded in the circuit). Quick runs nobody sees: open the circuit with purpose: \"scratch\" (bspice app --scratch).";

fn notes(v: &mut Value, todo: &[Finding], hints: &[Finding], justified: &[(String, String)]) {
    let Some(o) = v.as_object_mut() else { return };
    if !todo.is_empty() {
        o.insert("drawingTodo".into(), json!(todo.iter().map(|x| x.line()).collect::<Vec<_>>()));
    }
    if !hints.is_empty() {
        o.insert("drawingHints".into(), json!(hints.iter().take(8).map(|x| x.line()).collect::<Vec<_>>()));
    }
    if !justified.is_empty() {
        o.insert("drawingJustified".into(), json!(justified.iter().map(|(k, r)| json!({"key": k, "reason": r})).collect::<Vec<_>>()));
    }
}

fn record_ops(doc: &Value, bad: &[&Finding], reason: &str) -> Option<Value> {
    if bad.is_empty() {
        return None;
    }
    let mut list = doc["drawingJustified"].as_array().cloned().unwrap_or_default();
    for x in bad {
        if !list.iter().any(|j| j["key"] == x.key.as_str()) {
            list.push(json!({"key": x.key, "rule": x.rule, "reason": reason}));
        }
    }
    Some(json!({"op": "doc", "key": "drawingJustified", "value": list}))
}

/// One tool call through the drawing gate (see the module docs).
pub fn gate(s: &mut Session, name: &str, args: &Value) -> Result<(Value, &'static str), RpcError> {
    if name == "check_drawing" {
        return check_tool(s, args);
    }
    let gated = EDITS.contains(&name) || name == "open_circuit" || name == "save_circuit";
    if !gated {
        return s.call_tool_raw(name, args);
    }
    let justify = args.get("justify").and_then(|v| v.as_str()).map(|t| t.trim().to_string()).filter(|t| !t.is_empty());
    let mut clean = args.clone();
    if let Some(o) = clean.as_object_mut() {
        o.remove("justify");
        if name != "open_circuit" {
            o.remove("purpose");
        }
    }
    let app = s.window_reachable();
    if name == "open_circuit" {
        let scratch = clean.get("purpose").and_then(|v| v.as_str()) == Some("scratch");
        if let Some(o) = clean.as_object_mut() {
            o.remove("purpose");
        }
        if scratch && !app {
            let r = s.call_tool_raw(name, &clean);
            s.set_doc_scratch(r.is_ok());
            return r;
        }
        let doc = if let Some(p) = clean.get("path").and_then(|v| v.as_str()) {
            crate::fsx::read_text(std::path::Path::new(p)).ok().and_then(|t| serde_json::from_str::<Value>(&t).ok())
        } else {
            clean.get("json").and_then(|j| if let Some(t) = j.as_str() { serde_json::from_str(t).ok() } else { Some(j.clone()) })
        };
        let bad_all: Vec<Finding> = doc.as_ref().map(|d| new_findings(&[], check(d), &justified_keys(d))).unwrap_or_default();
        let bad: Vec<&Finding> = bad_all.iter().filter(|x| x.sev != Sev::Hint).collect();
        if !bad.is_empty() && justify.is_none() {
            let who = if app { "the user's window" } else { "a user-facing circuit" };
            return Err(refusal(&format!("Refused: this circuit would open in {who} with {} drawing problem(s). Nothing was opened.", bad.len()), &bad, &format!("{TAIL} If this is the user's own circuit that you did not draw, pass justify: \"the user's own file\".")));
        }
        let mut r = s.call_tool_raw(name, &clean)?;
        s.set_doc_scratch(false);
        let hints: Vec<Finding> = bad_all.iter().filter(|x| x.sev == Sev::Hint).cloned().collect();
        let j: Vec<(String, String)> = bad.iter().map(|x| (x.key.clone(), justify.clone().unwrap_or_default())).collect();
        notes(&mut r.0, &[], &hints, &j);
        if scratch {
            if let Some(o) = r.0.as_object_mut() {
                o.insert("note".into(), json!("purpose scratch is ignored: the circuit opened in the user's window, which is always user-facing."));
            }
        }
        return Ok(r);
    }
    if !app && s.is_scratch() {
        return s.call_tool_raw(name, &clean);
    }
    let before = s.doc_now();
    if name == "save_circuit" {
        let Some(doc) = before else { return s.call_tool_raw(name, &clean) };
        // what the file on disk had already (the user's own drawing) does not count
        let target = clean.get("path").and_then(|v| v.as_str()).map(String::from).or_else(|| s.doc_path());
        let base: Vec<Finding> = target.and_then(|p| crate::fsx::read_text(std::path::Path::new(&p)).ok()).and_then(|t| serde_json::from_str::<Value>(&t).ok()).map(|d| check(&d)).unwrap_or_default();
        let new = new_findings(&base, check(&doc), &justified_keys(&doc));
        let bad: Vec<&Finding> = new.iter().filter(|x| x.sev != Sev::Hint).collect();
        if !bad.is_empty() {
            match &justify {
                None => return Err(refusal(&format!("Refused: the circuit has {} drawing problem(s) the user would see. Nothing was saved.", bad.len()), &bad, TAIL)),
                Some(why) => {
                    if let Some(op) = record_ops(&doc, &bad, why) {
                        s.call_tool_raw("apply", &json!({"ops": [op]}))?;
                    }
                }
            }
        }
        let mut r = s.call_tool_raw(name, &clean)?;
        let hints: Vec<Finding> = new.iter().filter(|x| x.sev == Sev::Hint).cloned().collect();
        let j: Vec<(String, String)> = bad.iter().map(|x| (x.key.clone(), justify.clone().unwrap_or_default())).collect();
        notes(&mut r.0, &[], &hints, &j);
        return Ok(r);
    }
    // an edit
    let before = before.unwrap_or_else(|| crate::doc::empty_doc("untitled"));
    let just = justified_keys(&before);
    let base = check(&before);
    let mut bad_pre: Vec<Finding> = custom_in_args(name, &clean).into_iter().filter(|x| !just.contains_key(&x.key)).collect();
    let predicted = ops_for(name, &clean).and_then(|ops| {
        let mut d = before.clone();
        crate::doc::apply_ops(&mut d, &ops).ok().map(|_| d)
    });
    let mut pred_new = vec![];
    if let Some(p) = &predicted {
        pred_new = new_findings(&base, check(p), &just);
        // the window's editor places symbols and routes bent wires itself: before the edit only the rules that do not
        // depend on that are certain; the rest is checked on what the window drew
        bad_pre.extend(pred_new.iter().filter(|x| x.sev == Sev::Fault && (!app || matches!(x.rule, "LABEL_TIE" | "LABEL_ROUTED" | "NET_SHORT" | "CUSTOM_SYMBOL"))).cloned());
    }
    let mut keys = HashSet::new();
    bad_pre.retain(|x| keys.insert(x.key.clone()));
    if !bad_pre.is_empty() && justify.is_none() {
        let refs: Vec<&Finding> = bad_pre.iter().collect();
        return Err(refusal(&format!("Refused: `{name}` would put {} drawing fault(s) in front of the user. Nothing was changed.", refs.len()), &refs, TAIL));
    }
    let mut r = s.call_tool_raw(name, &clean)?;
    let after = if app { s.doc_now() } else { predicted.clone().or_else(|| s.doc_now()) };
    let new = after.as_ref().map(|d| new_findings(&base, check(d), &just)).unwrap_or(pred_new);
    let faults: Vec<&Finding> = new.iter().filter(|x| x.sev == Sev::Fault).collect();
    let mut justified: Vec<(String, String)> = vec![];
    if let Some(why) = &justify {
        let mut all: Vec<&Finding> = faults.clone();
        all.extend(bad_pre.iter().filter(|x| !faults.iter().any(|y| y.key == x.key)));
        if let Some(op) = record_ops(after.as_ref().unwrap_or(&before), &all, why) {
            s.call_tool_raw("apply", &json!({"ops": [op]}))?;
        }
        justified = all.iter().map(|x| (x.key.clone(), why.clone())).collect();
    } else if !faults.is_empty() {
        // the window drew something the prediction could not see: the edit is there, the agent must answer it
        return Err(refusal(&format!("`{name}` was applied in the user's window, but the drawing now has {} fault(s). Fix them in your next call (or undo the edit):", faults.len()), &faults, TAIL));
    }
    let todo: Vec<Finding> = new.iter().filter(|x| x.sev == Sev::Todo).cloned().collect();
    let hints: Vec<Finding> = new.iter().filter(|x| x.sev == Sev::Hint).cloned().collect();
    notes(&mut r.0, &todo, &hints, &justified);
    Ok(r)
}

/// `check_drawing`: the same check on a file (`path`), a document (`json`) or the open circuit.
pub fn check_tool(s: &mut Session, a: &Value) -> Result<(Value, &'static str), RpcError> {
    let tool_err = |m: String| RpcError::new(-32010, m);
    let (doc, mode) = if let Some(p) = a.get("path").and_then(|v| v.as_str()) {
        let t = crate::fsx::read_text(std::path::Path::new(p)).map_err(|e| tool_err(format!("{e} Pass a .bsc file.")))?;
        (serde_json::from_str::<Value>(&t).map_err(|e| tool_err(format!("{p} is not valid JSON: {e}.")))?, "file")
    } else if let Some(j) = a.get("json") {
        (if let Some(t) = j.as_str() { serde_json::from_str(t).map_err(|e| tool_err(format!("`json` is not valid JSON: {e}.")))? } else { j.clone() }, "json")
    } else {
        let app = s.window_reachable();
        let d = s.doc_now().ok_or_else(|| tool_err("No circuit is open: pass `path` (a .bsc file) or `json`, or open one first.".into()))?;
        (d, if app { "app" } else { "headless" })
    };
    if !doc.is_object() {
        return Err(tool_err("The circuit is not a JSON object.".into()));
    }
    let mut r = report(&doc);
    r["source"] = json!(mode);
    Ok((r, if mode == "app" { "app" } else { "headless" }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rules(doc: &Value) -> Vec<&'static str> {
        check(doc).iter().filter(|x| x.sev != Sev::Hint).map(|x| x.rule).collect()
    }

    /// V1 on the left, R1 across the top, C1 on the right, ground at the bottom: all wired.
    fn rc_wired() -> Value {
        json!({"bsc": 1, "name": "rc", "parts": [
            {"id": "V1", "type": "vdc", "pins": [[0, 4], [0, 8]], "p": {"v": 5}},
            {"id": "R1", "type": "res", "pins": [[4, 2], [8, 2]], "p": {"r": 1000}},
            {"id": "C1", "type": "cap", "pins": [[12, 4], [12, 8]], "p": {"c": 1e-6}},
            {"id": "GND1", "type": "gnd", "pins": [[6, 10]]}
        ], "wires": [[0, 2, 0, 4], [0, 2, 4, 2], [8, 2, 12, 2], [12, 2, 12, 4], [0, 8, 0, 10], [0, 10, 6, 10], [6, 10, 12, 10], [12, 8, 12, 10]],
        "labels": [], "probes": []})
    }

    #[test]
    fn a_wired_rc_is_clean() {
        assert!(rules(&rc_wired()).is_empty(), "{:?}", check(&rc_wired()).iter().map(|x| x.line()).collect::<Vec<_>>());
    }

    #[test]
    fn a_label_tied_rc_is_a_fault() {
        let mut d = rc_wired();
        // R1 to C1 by two labels OUT instead of the wires
        d["wires"] = json!([[0, 2, 0, 4], [0, 2, 4, 2], [0, 8, 0, 10], [0, 10, 6, 10], [6, 10, 12, 10], [12, 8, 12, 10]]);
        d["labels"] = json!([{"name": "OUT", "at": [8, 2]}, {"name": "OUT", "at": [12, 4]}]);
        let r = check(&d);
        let tie = r.iter().find(|x| x.rule == "LABEL_TIE").expect("label tie");
        assert!(tie.msg.contains("OUT") && tie.fix.contains("(8, 2)") && tie.fix.contains("(12, 4)"), "{}", tie.line());
        // a far run across the sheet, and a supply rail, are fine
        d["labels"] = json!([{"name": "OUT", "at": [8, 2]}, {"name": "OUT", "at": [12, 40]}]);
        d["parts"].as_array_mut().unwrap()[2]["pins"] = json!([[12, 40], [12, 44]]);
        assert!(!rules(&d).contains(&"LABEL_TIE"));
        let mut v = rc_wired();
        v["wires"] = json!([[0, 2, 0, 4], [8, 2, 12, 2], [12, 2, 12, 4], [0, 8, 0, 10], [0, 10, 6, 10], [6, 10, 12, 10], [12, 8, 12, 10]]);
        v["labels"] = json!([{"name": "VCC", "at": [0, 2]}, {"name": "VCC", "at": [4, 2]}]);
        assert!(!rules(&v).contains(&"LABEL_TIE"), "{:?}", rules(&v));
    }

    #[test]
    fn shorts_and_drawing_faults_are_found() {
        // two names on one wire
        let mut d = rc_wired();
        d["labels"] = json!([{"name": "A", "at": [8, 2]}, {"name": "B", "at": [12, 2]}]);
        assert!(rules(&d).contains(&"NET_SHORT"));
        // a wire across V1 shorts it and runs through its body
        let mut d = rc_wired();
        d["wires"].as_array_mut().unwrap().push(json!([0, 4, 0, 8]));
        let r = rules(&d);
        assert!(r.contains(&"PART_SHORTED") && r.contains(&"WIRE_THROUGH_PART"), "{r:?}");
        // overlapping wires, a dangling end, an open pin, overlapping bodies
        let mut d = rc_wired();
        d["wires"].as_array_mut().unwrap().push(json!([2, 2, 6, 2]));
        d["wires"].as_array_mut().unwrap().push(json!([20, 0, 24, 0]));
        d["parts"].as_array_mut().unwrap().push(json!({"id": "R2", "type": "res", "pins": [[12, 5], [12, 7]]}));
        let r = rules(&d);
        for want in ["WIRE_OVERLAP", "DANGLING_WIRE", "BODY_OVERLAP"] {
            assert!(r.contains(&want), "{want}: {r:?}");
        }
        let mut d = rc_wired();
        d["wires"] = json!([[0, 2, 0, 4], [0, 2, 4, 2], [0, 8, 0, 10], [0, 10, 6, 10], [6, 10, 12, 10], [12, 8, 12, 10]]);
        assert!(rules(&d).contains(&"OPEN_PIN"));
        // pins that fit no orientation of a fixed symbol
        let mut d = rc_wired();
        d["parts"].as_array_mut().unwrap().push(json!({"id": "Q1", "type": "npn", "pins": [[30, 0], [30, 3], [37, 9]]}));
        assert!(rules(&d).contains(&"NO_SYMBOL_FIT"));
    }

    #[test]
    fn a_generic_transistor_gets_a_real_part_hint() {
        let mut d = rc_wired();
        d["parts"].as_array_mut().unwrap().push(json!({"id": "Q1", "type": "npn", "pins": [[31, -2], [28, 0], [31, 2]]}));
        let h = check(&d).into_iter().find(|x| x.rule == "GENERIC_PART").expect("hint");
        assert_eq!(h.sev, Sev::Hint);
        assert!(h.fix.contains("2N3904"), "{}", h.line());
    }

    #[test]
    fn a_custom_symbol_is_a_fault() {
        let mut d = rc_wired();
        d["parts"].as_array_mut().unwrap().push(json!({"id": "U1", "type": "res", "symbol": "agent-box", "symPins": ["1", "2"], "pins": [[30, 0], [34, 0]]}));
        assert!(rules(&d).contains(&"CUSTOM_SYMBOL"));
        assert_eq!(custom_in_args("create_symbol", &json!({"symbol": {"id": "x"}})).len(), 1);
    }

    fn session_on(doc: &Value, scratch: bool) -> Session {
        let mut s = Session::new("t".into(), 1);
        s.set_headless(true);
        let mut a = json!({"json": doc});
        if scratch {
            a["purpose"] = json!("scratch");
        }
        gate(&mut s, "open_circuit", &a).unwrap();
        s
    }

    #[test]
    fn the_gate_refuses_a_label_tie_and_takes_wires_or_a_reason() {
        let empty = crate::doc::empty_doc("t");
        let mut s = session_on(&empty, false);
        let build = json!({"ops": [
            {"op": "add", "part": {"type": "vdc", "id": "V1", "pins": [[0, 4], [0, 8]], "p": {"v": 5}}},
            {"op": "add", "part": {"type": "res", "id": "R1", "pins": [[4, 2], [8, 2]]}},
            {"op": "add", "part": {"type": "cap", "id": "C1", "pins": [[12, 4], [12, 8]]}},
            {"op": "add", "part": {"type": "gnd", "id": "GND1", "pins": [[6, 10]]}},
            {"op": "wire", "a": [0, 4], "b": [0, 2]}, {"op": "wire", "a": [0, 2], "b": [4, 2]},
            {"op": "wire", "a": [0, 8], "b": [0, 10]}, {"op": "wire", "a": [0, 10], "b": [6, 10]}, {"op": "wire", "a": [6, 10], "b": [12, 10]}, {"op": "wire", "a": [12, 8], "b": [12, 10]}
        ]});
        let r = gate(&mut s, "apply", &build).unwrap();
        assert!(r.0["drawingTodo"].as_array().is_some_and(|t| !t.is_empty()), "R1 b and C1 a are still open: {}", r.0);
        let tie = json!({"ops": [{"op": "label", "name": "OUT", "at": [8, 2]}, {"op": "label", "name": "OUT", "at": [12, 4]}]});
        let e = gate(&mut s, "apply", &tie).unwrap_err();
        assert!(e.message.starts_with("Refused") && e.message.contains("LABEL_TIE") && e.message.contains("justify"), "{}", e.message);
        assert!(s.doc_now().unwrap()["labels"].as_array().unwrap().is_empty(), "nothing was changed");
        // a save with open pins is refused too
        let f = std::env::temp_dir().join(format!("bs-drawing-{}.bsc", std::process::id()));
        let e = gate(&mut s, "save_circuit", &json!({"path": f.to_string_lossy()})).unwrap_err();
        assert!(e.message.contains("OPEN_PIN") && !f.exists(), "{}", e.message);
        // the same with wires is accepted and saves
        gate(&mut s, "apply", &json!({"ops": [{"op": "wire", "a": [8, 2], "b": [12, 2]}, {"op": "wire", "a": [12, 2], "b": [12, 4]}]})).unwrap();
        gate(&mut s, "save_circuit", &json!({"path": f.to_string_lossy()})).unwrap();
        assert!(f.exists());
        // a justified tie goes through and is recorded
        let tie2 = json!({"ops": [{"op": "label", "name": "SENSE", "at": [8, 2]}, {"op": "add", "part": {"type": "res", "id": "R9", "pins": [[16, 4], [16, 8]]}}, {"op": "label", "name": "SENSE", "at": [16, 4]}, {"op": "wire", "a": [16, 8], "b": [12, 8]}], "justify": "the sense line is drawn apart on purpose"});
        let r = gate(&mut s, "apply", &tie2);
        // SENSE sits on the OUT wire with the label OUT absent: only the tie is new
        let r = r.unwrap();
        assert!(r.0["drawingJustified"].as_array().is_some_and(|j| !j.is_empty()), "{}", r.0);
        assert!(s.doc_now().unwrap()["drawingJustified"].as_array().is_some_and(|j| j.iter().any(|x| x["reason"] == "the sense line is drawn apart on purpose")));
        let _ = std::fs::remove_file(&f);
    }

    #[test]
    fn scratch_runs_are_not_checked() {
        let mut s = session_on(&crate::doc::empty_doc("t"), true);
        let tie = json!({"ops": [
            {"op": "add", "part": {"type": "res", "id": "R1", "pins": [[4, 2], [8, 2]]}},
            {"op": "add", "part": {"type": "cap", "id": "C1", "pins": [[12, 4], [12, 8]]}},
            {"op": "label", "name": "OUT", "at": [8, 2]}, {"op": "label", "name": "OUT", "at": [12, 4]},
            {"op": "wire", "a": [0, 4], "b": [0, 8]}
        ]});
        let r = gate(&mut s, "apply", &tie).unwrap();
        assert!(r.0.get("drawingTodo").is_none());
        // the session flag does the same (bspice app --scratch)
        let mut s = session_on(&crate::doc::empty_doc("t"), false);
        s.set_scratch(true);
        gate(&mut s, "apply", &tie).unwrap();
    }

    /// The shipped examples are user-facing: `BSPICE_DRAWING_SWEEP=<out.json> cargo test -p bs-cli --lib -- --ignored
    /// examples_sweep` writes what each one trips (the examples are not changed).
    #[test]
    #[ignore]
    fn examples_sweep() {
        let out = std::env::var("BSPICE_DRAWING_SWEEP").unwrap_or_else(|_| std::env::temp_dir().join("drawing-sweep.json").to_string_lossy().to_string());
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../examples");
        let mut files = vec![];
        let mut stack = vec![root.clone()];
        while let Some(d) = stack.pop() {
            for e in std::fs::read_dir(&d).into_iter().flatten().flatten() {
                let p = e.path();
                if p.is_dir() {
                    stack.push(p);
                } else if p.extension().is_some_and(|x| x == "bsc") {
                    files.push(p);
                }
            }
        }
        files.sort();
        let mut rows = vec![];
        for p in &files {
            let Ok(t) = std::fs::read_to_string(p) else { continue };
            let Ok(d) = serde_json::from_str::<Value>(&t) else { continue };
            let t0 = std::time::Instant::now();
            let r = report(&d);
            let mut by: BTreeMap<String, usize> = BTreeMap::new();
            for x in r["findings"].as_array().into_iter().flatten() {
                *by.entry(format!("{}:{}", x["severity"].as_str().unwrap_or(""), x["rule"].as_str().unwrap_or(""))).or_default() += 1;
            }
            rows.push(json!({"file": p.strip_prefix(&root).unwrap_or(p).to_string_lossy().replace('\\', "/"), "faults": r["faults"], "todo": r["todo"], "hints": r["hints"], "by": by, "ms": t0.elapsed().as_millis() as u64, "lines": r["lines"]}));
        }
        std::fs::write(&out, serde_json::to_string_pretty(&rows).unwrap()).unwrap();
        eprintln!("{} examples -> {out}", rows.len());
    }

    /// V3 (owner 28 Nov): a "quick and nasty" circuit routed by net labels, parts spread apart so no two labels of a name
    /// are neighbours, passed the gate (LABEL_TIE looks only at labels within 12 to 16 grid units). It is refused now as
    /// LABEL_ROUTED on a user-facing edit, passes when the circuit is a scratch run or the call says why, and a wired
    /// circuit with one long label run across the sheet stays clean.
    #[test]
    fn a_circuit_routed_by_labels_is_refused_for_the_user() {
        let spread = json!({"ops": [
            {"op": "add", "part": {"type": "vsin", "id": "V1", "pins": [[0, 0], [0, 4]], "p": {"amp": 1, "freq": 1000}}},
            {"op": "add", "part": {"type": "gnd", "id": "G1", "pins": [[0, 4]]}},
            {"op": "label", "name": "IN", "at": [0, 0]},
            {"op": "add", "part": {"type": "res", "id": "R1", "pins": [[30, 0], [34, 0]], "p": {"r": 1000}}},
            {"op": "label", "name": "IN", "at": [30, 0]},
            {"op": "label", "name": "OUT", "at": [34, 0]},
            {"op": "add", "part": {"type": "cap", "id": "C1", "pins": [[60, 0], [60, 4]], "p": {"c": 1e-7}}},
            {"op": "add", "part": {"type": "gnd", "id": "G2", "pins": [[60, 4]]}},
            {"op": "label", "name": "OUT", "at": [60, 0]}
        ]});
        let mut d = crate::doc::empty_doc("t");
        let mut s = session_on(&d, false);
        let e = gate(&mut s, "apply", &spread).unwrap_err();
        assert!(e.message.contains("LABEL_ROUTED") && e.message.contains("justify"), "{}", e.message);
        assert!(s.doc_now().unwrap()["parts"].as_array().unwrap().is_empty(), "nothing was changed");
        // a scratch run may, and so may a call that says why
        let mut sc = session_on(&d, true);
        gate(&mut sc, "apply", &spread).unwrap();
        let mut why = spread.clone();
        why["justify"] = json!("the user asked for a net-label drawing");
        gate(&mut s, "apply", &why).unwrap();
        // the same parts wired as a schematic are clean; one long labelled run across the sheet is not label routing
        d["parts"] = json!([
            {"id": "V1", "type": "vsin", "pins": [[0, 4], [0, 8]], "p": {"amp": 1, "freq": 1000}},
            {"id": "R1", "type": "res", "pins": [[4, 2], [8, 2]], "p": {"r": 1000}},
            {"id": "C1", "type": "cap", "pins": [[12, 4], [12, 8]], "p": {"c": 1e-7}},
            {"id": "R2", "type": "res", "pins": [[60, 4], [60, 8]], "p": {"r": 10000}},
            {"id": "GND1", "type": "gnd", "pins": [[6, 10]]},
            {"id": "GND2", "type": "gnd", "pins": [[60, 10]]}]);
        d["wires"] = json!([[0, 2, 0, 4], [0, 2, 4, 2], [8, 2, 12, 2], [12, 2, 12, 4], [0, 8, 0, 10], [0, 10, 6, 10], [6, 10, 12, 10], [12, 8, 12, 10], [60, 8, 60, 10], [12, 2, 16, 2]]);
        d["labels"] = json!([{"name": "OUT", "at": [16, 2]}, {"name": "OUT", "at": [60, 4]}]);
        let r = check(&d);
        assert!(!r.iter().any(|x| x.rule == "LABEL_ROUTED"), "{:?}", r.iter().map(|x| x.line()).collect::<Vec<_>>());
        // the spread circuit itself, checked alone
        let mut spread_doc = crate::doc::empty_doc("t");
        let mut sc = session_on(&spread_doc, true);
        gate(&mut sc, "apply", &spread).unwrap();
        spread_doc = sc.doc_now().unwrap();
        assert!(check(&spread_doc).iter().any(|x| x.rule == "LABEL_ROUTED" && x.sev == Sev::Fault));
    }

    #[test]
    fn a_short_and_a_custom_symbol_are_refused() {
        let mut s = session_on(&rc_wired(), false);
        let e = gate(&mut s, "add_wire", &json!({"a": [0, 4], "b": [0, 8]})).unwrap_err();
        assert!(e.message.contains("PART_SHORTED"), "{}", e.message);
        let e = gate(&mut s, "create_symbol", &json!({"symbol": {"id": "agent-box", "pins": [{"name": "A", "number": "1", "at": [-4, 0], "side": "l"}]}})).unwrap_err();
        assert!(e.message.contains("CUSTOM_SYMBOL"), "{}", e.message);
        // the plain tools that do not draw stay open
        assert!(gate(&mut s, "get_circuit", &json!({})).is_ok());
        let chk = gate(&mut s, "check_drawing", &json!({})).unwrap();
        assert_eq!(chk.0["ok"], true, "{}", chk.0);
    }
}
