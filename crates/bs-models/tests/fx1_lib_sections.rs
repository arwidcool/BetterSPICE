//! HP3 (0.8.0 hunt, fixed by FX1): `.lib "file" SECTION` reads only that section of the file, in ngspice (manual,
//! `.lib`: the statements of each library inside the file are enclosed in `.lib libname` ... `.endl`, and the one named
//! is selected) as in HSPICE. PSpice's `.LIB` takes a file name only (PSpice Reference Guide, `.LIB`), so the sections are
//! the ngspice / HSPICE form. The model deck took the first section's model whatever section was named.
//!
//! Reference: ngspice itself on the raw text (native mode, no compatibility setting) and the diode law: 1 mA into a
//! diode of IS 1e-10 is Vt ln(1 mA / 1e-10 + 1) = 0.41689 V at 27 C, IS 1e-14 gives 0.65512 V.

use bs_models::ng::{self, Mode};
use bs_models::parse::{DefRef, Library};
use std::time::Duration;

fn op(lines: Vec<String>, mode: Mode) -> f64 {
    let text = lines.join("\n");
    let p = ng::run(&lines, mode, Duration::from_secs(60)).unwrap_or_else(|e| panic!("{e:?}\n{text}"));
    p.get("v(out)").and_then(|v| v.first().copied()).unwrap_or_else(|| panic!("no v(out): {:?}\n{text}", p.v.keys()))
}

#[test]
fn the_model_deck_reads_the_lib_section_ngspice_reads() {
    bs_ngspice::require_ngspice!();
    let dir = std::env::temp_dir().join(format!("bs-fx1-libsec-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let sec = dir.join("sec.lib");
    std::fs::write(&sec, "* corners\n.lib TYP\n.model DS D(IS=1e-14)\n.endl TYP\n.lib FAST\n.model DS D(IS=1e-10)\n.endl FAST\n").unwrap();
    let vt = 1.380649e-23 * 300.15 / 1.602176634e-19;
    for (name, want_is) in [("TYP", 1e-14), ("FAST", 1e-10)] {
        let want = vt * (1e-3 / want_is + 1.0f64).ln();
        // ngspice on the raw text
        let raw = vec![
            format!("* raw {name}"),
            format!(".lib \"{}\" {name}", sec.to_string_lossy().replace('\\', "/")),
            "I1 0 out 1m".into(),
            "D1 out 0 DS".into(),
            ".op".into(),
            ".end".into(),
        ];
        // the raw text reads a file: allowed for this deck only (a Simulate deck never reads one, bs_ngspice
        // without_scripts leaves `.lib <file>` out, so the model deck must hold the selected section itself)
        bs_ngspice::allow_deck_scripts(true);
        let ng_raw = op(raw, Mode::Native);
        bs_ngspice::allow_deck_scripts(false);
        assert!((ng_raw - want).abs() < 2e-4, "ngspice on the raw text, {name}: {ng_raw} V, the diode law {want} V");
        // the deck the model pipeline extracts from a library that selects the section
        let user = dir.join(format!("u_{name}.lib"));
        std::fs::write(&user, format!("* uses {name}\n.lib \"sec.lib\" {name}\n.subckt U{name} out\nI1 0 out 1m\nD1 out 0 DS\n.ends\n")).unwrap();
        let mut lib = Library::new();
        lib.load_file(&user);
        let i = lib.find_subckt(&format!("U{name}"), None).unwrap();
        let deck = bs_models::deck::closure_full(&mut lib, DefRef::Subckt(i));
        let mut lines = vec![format!("* deck {name}")];
        lines.extend(deck.lines.iter().cloned());
        lines.extend([format!("X1 out U{name}"), ".op".into(), ".end".into()]);
        let ours = op(lines, Mode::Native);
        assert!((ours - ng_raw).abs() < 1e-9, "{name}: the deck gives {ours} V, ngspice on the raw text {ng_raw} V\n{}", deck.text());
    }
    let _ = std::fs::remove_dir_all(&dir);
}
