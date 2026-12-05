//! Hierarchy and global names: flattening per docs/SYMBOLS.md
//! "Connectivity rules" (rules 1-6).
//!
//! The flat file has no `power`, `globals`, `ports` or `sheets`: every named
//! point (local label, global label, power flag, child port, sheet pin)
//! becomes a label whose `extra.keys` lists its join keys:
//!
//! - `L|<prefix><name>`: the sheet-local namespace (rule 2),
//! - `G|<name>`: global labels and power flags (rule 4),
//! - `P|<instance>:<name>`: a child port and the parent's sheet pin (rule 4/5),
//! - `GROUND`: ground power flags (rule 3) and the legacy labels `0` / `GND`.
//!
//! Instances are flattened depth-first in file order; the n-th instance is
//! moved to the coordinate block `[n * SHEET_BLOCK, 0]` (same order and
//! offsets as `ui/src/editor/flatten.ts`), so grid keys match the editor's
//! flat document. Ids, local labels and probes get the instance prefix
//! (`S1/R3`, `S1/S2/VOUT`).

use std::collections::BTreeSet;

use serde_json::{Map, Value};

use crate::circuit::{parse_file, BscFile, LabelDef, PartDef};
use crate::diag::{codes, Diag};

/// Grid units between sheet-instance coordinate blocks.
pub const SHEET_BLOCK: i32 = 4000;

/// Join keys of a flat label (`extra.keys`), else the legacy local-name key.
pub fn label_keys(l: &LabelDef) -> Vec<String> {
    if let Some(Value::Array(a)) = l.extra.get("keys") {
        return a.iter().filter_map(|v| v.as_str().map(str::to_string)).collect();
    }
    let nm = l.name.trim();
    if nm.eq_ignore_ascii_case("gnd") || nm == "0" {
        vec!["GROUND".into()]
    } else {
        vec![format!("L|{nm}")]
    }
}

/// A label name as it goes into a sheet-local join key (`L|<prefix><name>`): `\` and `/` are escaped, so a name that
/// holds `/` ("S1/X" in sheet M) can never equal the path of an inner net ("X" in sheet M/S1). Names without those
/// characters are unchanged. The displayed net name keeps the plain text.
pub fn local_key(prefix: &str, name: &str) -> String {
    if !name.contains(['/', '\\']) {
        return format!("L|{prefix}{name}");
    }
    let mut k = format!("L|{prefix}");
    for c in name.chars() {
        if c == '/' || c == '\\' {
            k.push('\\');
        }
        k.push(c);
    }
    k
}

/// Widest bus whose members are listed (`D[0..1000000]` must not allocate a million names).
pub const MAX_BUS_WIDTH: u32 = 1024;

/// (base, low, high) of a vector name `D[0..7]` / `D[7:0]`.
fn bus_range(name: &str) -> Option<(&str, u32, u32)> {
    let n = name.trim();
    let open = n.rfind('[')?;
    let inner = n.strip_suffix(']')?.get(open + 1..)?;
    let (a, b) = inner.split_once("..").or_else(|| inner.split_once(':'))?;
    let (a, b): (u32, u32) = (a.parse().ok()?, b.parse().ok()?);
    Some((&n[..open], a.min(b), a.max(b)))
}

/// Members of a vector (bus) name: `D[0..7]` / `D[7:0]` -> D0..D7 (rule 8). `None` for a plain name
/// and for a bus wider than [`MAX_BUS_WIDTH`].
pub fn bus_members(name: &str) -> Option<Vec<String>> {
    let (base, lo, hi) = bus_range(name)?;
    if hi - lo >= MAX_BUS_WIDTH {
        return None;
    }
    Some((lo..=hi).map(|k| format!("{base}{k}")).collect())
}

/// A vector label names a bus, never a net (rule 8), whatever its width.
pub fn is_bus_name(name: &str) -> bool {
    bus_range(name).is_some()
}

/// Does the file use any hierarchy / global-name feature?
pub fn is_hier(f: &BscFile) -> bool {
    !(f.power.is_empty() && f.globals.is_empty() && f.sheets.is_empty() && f.ports.is_empty())
}

/// Flatten a hierarchical file into one flat file (see module docs).
/// Returns the flat file, diags and the prefix of every coordinate block.
pub fn flatten(root: &BscFile) -> (BscFile, Vec<Diag>, Vec<String>) {
    let mut out = BscFile {
        parts: vec![],
        wires: vec![],
        labels: vec![],
        probes: vec![],
        power: vec![],
        globals: vec![],
        graphics: vec![],
        sheets: vec![],
        ports: vec![],
        ..root.clone()
    };
    let mut diags = Vec::new();
    let mut block = 0;
    let mut blocks = vec![String::new()];
    walk(root, "", [0, 0], &BTreeSet::new(), &mut out, &mut block, &mut blocks, &mut diags, 0);
    (out, diags, blocks)
}

#[allow(clippy::too_many_arguments)]
fn walk(d: &BscFile, prefix: &str, off: [i32; 2], pin_names: &BTreeSet<String>, out: &mut BscFile, block: &mut i32, blocks: &mut Vec<String>, diags: &mut Vec<Diag>, depth: usize) {
    let mv = |q: [i32; 2]| [q[0] + off[0], q[1] + off[1]];
    // custom symbols of child sheets travel with their parts
    if !prefix.is_empty() {
        if let Some(Value::Object(syms)) = d.extra.get("symbols") {
            let dst = out.extra.entry("symbols").or_insert_with(|| Value::Object(Map::new()));
            if let Value::Object(dm) = dst {
                for (k, v) in syms {
                    dm.entry(k.clone()).or_insert_with(|| v.clone());
                }
            }
        }
    }
    for p in &d.parts {
        out.parts.push(PartDef { id: format!("{prefix}{}", p.id), pins: p.pins.iter().map(|&q| mv(q)).collect(), ..p.clone() });
    }
    for w in &d.wires {
        out.wires.push([w[0] + off[0], w[1] + off[1], w[2] + off[0], w[3] + off[1]]);
    }
    // one name namespace per sheet (rule 2); globals and power flags are global (rule 4)
    let global: BTreeSet<&str> = d.globals.iter().map(|g| g.name.trim()).chain(d.power.iter().map(|p| p.net.trim())).collect();
    // a label named like a port, or like a pin of the box this sheet sits in, joins that pin (a module needs no port
    // drawn on the wire: a net label of the pin's name is enough)
    let ports: BTreeSet<&str> = if prefix.is_empty() { BTreeSet::new() } else { d.ports.iter().map(|p| p.name.trim()).chain(pin_names.iter().map(|s| s.as_str())).collect() };
    let inst = prefix.trim_end_matches('/');
    let named = |name: &str, at: [i32; 2], ground: bool, rank: i64, out: &mut BscFile| {
        let nm = name.trim();
        let mut keys = vec![Value::String(local_key(prefix, nm))];
        let is_g = global.contains(nm);
        if is_g {
            keys.push(Value::String(format!("G|{nm}")));
        }
        if ports.contains(nm) {
            keys.push(Value::String(format!("P|{inst}:{nm}")));
        }
        if ground || nm.eq_ignore_ascii_case("gnd") || nm == "0" {
            keys.push(Value::String("GROUND".into()));
        }
        let display = if is_g { nm.to_string() } else { format!("{prefix}{nm}") };
        let mut extra = Map::new();
        extra.insert("keys".into(), Value::Array(keys));
        extra.insert("rank".into(), Value::from(rank));
        out.labels.push(LabelDef { name: display, at: mv(at), extra });
    };
    for l in &d.labels {
        if is_bus_name(&l.name) {
            continue; // bus labels never join nets (rule 8)
        }
        // a label may carry its own rank (-1: joins, never names the net, e.g. the UI's custom-symbol pin ties)
        let rank = l.extra.get("rank").and_then(|v| v.as_i64()).unwrap_or(0);
        named(&l.name, l.at, false, rank, out);
    }
    for g in &d.globals {
        named(&g.name, g.at, false, 1, out);
    }
    for pw in &d.power {
        named(&pw.net, pw.at, pw.is_ground(), 3, out);
        // a flag with a voltage in any sheet drives its (global) net: kept, moved, in the flat file's `power` for
        // `circuit::netlist`, which turns them into sources and then drops them (names are already labels here)
        if crate::circuit::power_flag_voltage(pw).is_some() {
            out.power.push(crate::circuit::PowerDef { at: mv(pw.at), ..pw.clone() });
        }
    }
    if !prefix.is_empty() {
        for po in &d.ports {
            named(&po.name, po.at, false, 2, out);
        }
    }
    for pr in &d.probes {
        let mut q = pr.clone();
        q.label = format!("{prefix}{}", pr.label);
        q.at = pr.at.map(mv);
        q.part = pr.part.as_ref().map(|s| format!("{prefix}{s}"));
        if let Some(Value::Array(r)) = pr.extra.get("ref") {
            if let (Some(x), Some(y)) = (r.first().and_then(|v| v.as_i64()), r.get(1).and_then(|v| v.as_i64())) {
                q.extra.insert("ref".into(), serde_json::json!([x as i32 + off[0], y as i32 + off[1]]));
            }
        }
        out.probes.push(q);
    }
    for sh in &d.sheets {
        let cp = format!("{prefix}{}/", sh.id);
        let cinst = cp.trim_end_matches('/').to_string();
        if sh.id.contains(['/', ':', '\\']) {
            // the id is a path element of every part, net and join key inside: one holding the separators would let two
            // instances share names
            diags.push(
                Diag::error(codes::E_MODEL, format!("Sheet id \"{}\" holds a slash, colon or backslash.", sh.id), "Give the sheet an id of letters and digits (S1).".to_string())
                    .with_at([mv(sh.at)]),
            );
            continue;
        }
        for sp in &sh.pins {
            let mut extra = Map::new();
            extra.insert("keys".into(), serde_json::json!([format!("P|{cinst}:{}", sp.name.trim())]));
            // a sheet pin is a connection point, not a name of the parent's net
            extra.insert("rank".into(), Value::from(-1));
            out.labels.push(LabelDef { name: format!("{cp}{}", sp.name.trim()), at: mv(sh.pin_at(sp)), extra });
        }
        let Some(child) = sh.doc.as_deref() else {
            diags.push(
                Diag::error(
                    codes::E_MODEL,
                    match &sh.file {
                        Some(f) => format!("Sheet {cinst} ({}) refers to {f}, which is not loaded.", sh.name),
                        None => format!("Sheet {cinst} ({}) has no document.", sh.name),
                    },
                    format!("Embed the child document in sheet {cinst} or put its file next to the parent."),
                )
                .with_at([mv(sh.at)]),
            );
            continue;
        };
        if depth >= 16 {
            diags.push(Diag::error(
                codes::E_MODEL,
                format!("Sheet {cinst} is nested more than 16 levels deep (a sheet that contains itself?)."),
                format!("Remove the recursive sheet {cinst}."),
            ));
            continue;
        }
        *block += 1;
        blocks.push(cp.clone());
        let pn: BTreeSet<String> = sh.pins.iter().map(|sp| sp.name.trim().to_string()).collect();
        walk(child, &cp, [*block * SHEET_BLOCK, 0], &pn, out, block, blocks, diags, depth + 1);
    }
}

/// Most sheet files read for one circuit (a guard on top of the cycle check: a wide, deep tree of distinct files).
pub const MAX_SHEET_LOADS: usize = 10_000;

/// Largest sheet file read, in bytes (the same 64 MB limit as every circuit file the app and `bspice` open).
pub const MAX_SHEET_BYTES: u64 = 64 * 1024 * 1024;

/// A sheet `file` is a path relative to the parent file's folder: plain names, `.` and `..` (a sibling folder). A path
/// with a root, a drive or a share (`/x`, `\x`, `C:x`, `C:\x`, `\\host\x`) is refused on every system, so a circuit
/// reads the same files wherever it is opened.
pub fn sheet_file_is_relative(file: &str) -> bool {
    let b = file.as_bytes();
    if file.is_empty() || b[0] == b'/' || b[0] == b'\\' || (b.len() >= 2 && b[1] == b':' && b[0].is_ascii_alphabetic()) {
        return false;
    }
    std::path::Path::new(file).components().all(|c| {
        matches!(c, std::path::Component::Normal(_) | std::path::Component::CurDir | std::path::Component::ParentDir)
    })
}

/// Read one sheet file: a regular file of at most [`MAX_SHEET_BYTES`], read with that bound (a size the file system
/// does not report, as for a device or a pipe, cannot make the read run on).
fn read_sheet(path: &std::path::Path) -> Result<String, String> {
    use std::io::Read;
    let meta = std::fs::metadata(path).map_err(|e| e.to_string())?;
    if !meta.is_file() {
        return Err("it is not a file".into());
    }
    let too_big = || format!("it is larger than {} MB", MAX_SHEET_BYTES / 1048576);
    if meta.len() > MAX_SHEET_BYTES {
        return Err(too_big());
    }
    let mut bytes = Vec::new();
    std::fs::File::open(path).and_then(|f| f.take(MAX_SHEET_BYTES + 1).read_to_end(&mut bytes)).map_err(|e| e.to_string())?;
    if bytes.len() as u64 > MAX_SHEET_BYTES {
        return Err(too_big());
    }
    String::from_utf8(bytes).map_err(|_| "it is not UTF-8 text".into())
}

/// Load every sheet `file` (relative to `base`) into its `doc`, recursively. A sheet file that is already open
/// further up (a sheet naming its own file, or two files naming each other) gets one clear error and is not read again;
/// the depth is limited to 16 levels and the whole tree to `MAX_SHEET_LOADS` file reads. A `file` that is not relative
/// ([`sheet_file_is_relative`]) or is larger than [`MAX_SHEET_BYTES`] gets an error and is not read.
pub fn resolve_sheet_files(f: &mut BscFile, base: &std::path::Path, depth: usize) -> Vec<Diag> {
    let mut stack = Vec::new();
    let mut loads = 0usize;
    resolve_sheets(f, base, depth, &mut stack, &mut loads)
}

fn resolve_sheets(f: &mut BscFile, base: &std::path::Path, depth: usize, stack: &mut Vec<std::path::PathBuf>, loads: &mut usize) -> Vec<Diag> {
    let mut diags = Vec::new();
    for sh in f.sheets.iter_mut() {
        let mut child_base = base.to_path_buf();
        let mut canon = None;
        // a path that is not relative is never read, and never the folder its embedded sheet's own sheets are read from
        if let Some(file) = sh.file.clone().filter(|f| sheet_file_is_relative(f) || sh.doc.is_none()) {
            if !sheet_file_is_relative(&file) {
                diags.push(Diag::error(
                    codes::E_MODEL,
                    format!("Sheet {} ({}) refers to {file}, a path with a drive, share or root. A sheet file is named relative to the parent file's folder, and this one is not read.", sh.id, sh.name),
                    format!("Put the file next to the parent file (or in a folder beside it) and give sheet {} a relative path such as stage.bsc or ../blocks/stage.bsc.", sh.id),
                ));
                continue;
            }
            let path = base.join(&file);
            if let Some(p) = path.parent() {
                child_base = p.to_path_buf();
            }
            if sh.doc.is_none() {
                let key = std::fs::canonicalize(&path).unwrap_or_else(|_| path.clone());
                if stack.contains(&key) {
                    diags.push(Diag::error(
                        codes::E_MODEL,
                        format!("Sheet {} ({}) refers to {}, which is already open further up: a sheet file cannot contain itself, directly or through other sheets.", sh.id, sh.name, path.display()),
                        format!("Remove the recursive sheet {} or point it at a different file.", sh.id),
                    ));
                    continue;
                }
                if *loads >= MAX_SHEET_LOADS {
                    diags.push(Diag::error(
                        codes::E_MODEL,
                        format!("Sheet {} ({}) was not loaded: this circuit's sheets read more than {MAX_SHEET_LOADS} files.", sh.id, sh.name),
                        "Reduce the number of sheet instances, or check for sheets that refer to each other.".to_string(),
                    ));
                    continue;
                }
                *loads += 1;
                match read_sheet(&path) {
                    Ok(txt) => match parse_file(&txt) {
                        Ok(child) => {
                            sh.doc = Some(Box::new(child));
                            canon = Some(key);
                        }
                        Err(mut d) => diags.append(&mut d),
                    },
                    Err(e) => diags.push(Diag::error(
                        codes::E_MODEL,
                        format!("Sheet {} ({}) refers to {}, which cannot be read: {e}.", sh.id, sh.name, path.display()),
                        format!("Put {file} next to the parent file or fix the path of sheet {}.", sh.id),
                    )),
                }
            }
        }
        if depth < 16 {
            if let Some(doc) = sh.doc.as_deref_mut() {
                let pushed = canon.is_some();
                if let Some(k) = canon {
                    stack.push(k);
                }
                diags.extend(resolve_sheets(doc, &child_base, depth + 1, stack, loads));
                if pushed {
                    stack.pop();
                }
            }
        }
    }
    diags
}

/// Extra package pins of custom symbols (docs/SYMBOL_FORMAT.md §6): for a
/// part with `"symbol"` and a `symPins` list whose entry k lists several
/// package numbers, every extra number is a connection point of device pin
/// k. Returns (grid point, device pin index) pairs; empty when the symbol is
/// not embedded under `symbols` or the pins do not fit the symbol.
pub fn aux_pin_points(file: &BscFile, p: &PartDef) -> Vec<([i32; 2], usize)> {
    let mut out = Vec::new();
    let (Some(Value::String(sid)), Some(Value::Array(sp))) = (p.extra.get("symbol"), p.extra.get("symPins")) else { return out };
    if !sp.iter().any(|e| matches!(e, Value::Array(a) if a.len() > 1)) || sp.len() != p.pins.len() {
        return out;
    }
    let Some(sym) = file.extra.get("symbols").and_then(|s| s.get(sid.as_str())) else { return out };
    let pins_of = |s: &Value| -> Option<Vec<(String, [i32; 2])>> {
        s.get("pins")?
            .as_array()?
            .iter()
            .map(|q| {
                let num = match q.get("number")? {
                    Value::String(x) => x.clone(),
                    Value::Number(n) => n.to_string(),
                    _ => return None,
                };
                let at = q.get("at")?.as_array()?;
                Some((num, [at.first()?.as_f64()? as i32, at.get(1)?.as_f64()? as i32]))
            })
            .collect()
    };
    let variant = p.extra.get("symVariant").and_then(|v| v.as_str()).and_then(|v| sym.get("variants")?.get(v));
    let Some(spins) = variant.and_then(|v| pins_of(v)).or_else(|| pins_of(sym)) else { return out };
    let at_of = |num: &str| spins.iter().find(|(n, _)| n == num).map(|(_, a)| *a);
    let num_of = |v: &Value| match v {
        Value::String(x) => Some(x.clone()),
        Value::Number(n) => Some(n.to_string()),
        _ => None,
    };
    let mut main = Vec::new();
    let mut aux = Vec::new();
    for (k, e) in sp.iter().enumerate() {
        let list: Vec<String> = match e {
            Value::Array(a) => a.iter().filter_map(num_of).collect(),
            v => num_of(v).into_iter().collect(),
        };
        let Some(first) = list.first().and_then(|n| at_of(n)) else { return out };
        main.push(first);
        for n in &list[1..] {
            if let Some(a) = at_of(n) {
                aux.push((a, k));
            }
        }
    }
    // orientation: rotation r (90 degrees, like the editor's xform) and mirror that maps local pins onto the part pins
    let xf = |m: bool, r: u32, q: [i32; 2]| {
        let (mut x, mut y) = (if m { -q[0] } else { q[0] }, q[1]);
        for _ in 0..r {
            let t = x;
            x = -y;
            y = t;
        }
        [x, y]
    };
    for m in [false, true] {
        for r in 0..4 {
            let t0 = xf(m, r, main[0]);
            let off = [p.pins[0][0] - t0[0], p.pins[0][1] - t0[1]];
            if main.iter().zip(&p.pins).all(|(&l, &g)| {
                let t = xf(m, r, l);
                [t[0] + off[0], t[1] + off[1]] == g
            }) {
                for (a, k) in aux {
                    let t = xf(m, r, a);
                    out.push(([t[0] + off[0], t[1] + off[1]], k));
                }
                return out;
            }
        }
    }
    out
}
