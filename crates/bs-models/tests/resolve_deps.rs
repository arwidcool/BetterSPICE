//! Dependency resolver (`bs_models::resolve`, used by `deck::closure_full`): definitions that use models or
//! subcircuits their own file does not define get them from body includes, the folder, parent folders up to the
//! collection root, the collection, and the generic library, in that order; part-local placeholder names are never
//! borrowed from elsewhere; binned models and glued `NAME{...}` instance parameters resolve.

use bs_models::deck::closure_full;
use bs_models::parse::{DefRef, Library};
use std::path::{Path, PathBuf};

fn write(p: &Path, s: &str) {
    std::fs::create_dir_all(p.parent().unwrap()).unwrap();
    std::fs::write(p, s).unwrap();
}

/// A fake `library/raw/<collection>` tree in the temp folder.
fn tree(tag: &str) -> PathBuf {
    let root = std::env::temp_dir().join(format!("bs-resolve-{tag}-{}", std::process::id())).join("library").join("raw").join("coll");
    let _ = std::fs::remove_dir_all(&root);
    // eSim style: the .include sits inside the subcircuit body
    write(&root.join("sub/TL331/TL331.sub"), ".subckt TL331 1 2 3\n.include PNP.lib\nq1 1 2 3 Q2N2907A\nd1 1 2 1N4148\n.ends TL331\n");
    write(&root.join("sub/TL331/PNP.lib"), ".model Q2N2907A PNP(Is=650.6E-18 Bf=231.7)\n");
    // a model in a sibling file of the same folder, and one in a parent folder
    write(&root.join("sub/K/k.lib"), ".subckt K1 a b\nD1 a b DSIB\nQ1 a b 0 QPAR\n.ends\n");
    write(&root.join("sub/K/models.lib"), ".model DSIB D(Is=1e-15)\n");
    write(&root.join("sub/parent.lib"), ".model QPAR NPN(Bf=99)\n");
    // a placeholder name (DR) defined in a parent folder: another part's local model, never borrowed
    write(&root.join("sub/Z/z.lib"), ".subckt ZEN 1 2\nDZ 1 2 DR\n.ends\n");
    write(&root.join("dr.lib"), ".model DR D(Is=25f)\n");
    // binned models inside the subcircuit, and a glued SIMetrix instance parameter list
    write(&root.join("sub/B/b.lib"), ".subckt BIN d g s b\nm1 d g s b nch__model l=1 w=1\n.model nch__model.0 nmos level=1\n.model nch__model.1 nmos level=1\n.ends\n\
.subckt GLUE 1 2 3 4\nXS1 1 2 3 4 PSW{RON=1 ROFF=1e6}\n.ends\n.subckt PSW 1 2 3 4 PARAMS: RON=1 ROFF=1\nR1 1 2 {RON}\n.ends\n");
    root
}

fn deck_of(path: &Path, name: &str) -> (Library, bs_models::deck::Deck) {
    let mut lib = Library::new();
    let f = lib.load_file(path).unwrap();
    let def = lib.find_subckt(name, Some(f)).map(DefRef::Subckt).unwrap();
    let d = closure_full(&mut lib, def);
    (lib, d)
}

#[test]
fn body_includes_and_generic_models_resolve() {
    let root = tree("esim");
    let (lib, d) = deck_of(&root.join("sub/TL331/TL331.sub"), "TL331");
    assert!(d.missing.is_empty(), "{:?}", d.missing);
    let t = d.text();
    assert!(t.contains(".model Q2N2907A PNP"), "{t}");
    // the body .include is inlined, not passed to ngspice
    assert!(t.contains("* .include PNP.lib (inlined by bspice)"), "{t}");
    let g = d.resolved.iter().find(|r| r.name.eq_ignore_ascii_case("1N4148")).expect("1N4148 from the generic library");
    assert_eq!(g.how, "generic");
    assert!(lib.display(g.file).contains("generic.lib"));
}

#[test]
fn folder_then_parent_folder() {
    let root = tree("folder");
    let (lib, d) = deck_of(&root.join("sub/K/k.lib"), "K1");
    assert!(d.missing.is_empty(), "{:?}", d.missing);
    let by = |n: &str| d.resolved.iter().find(|r| r.name.eq_ignore_ascii_case(n)).map(|r| (lib.display(r.file).to_string(), r.how.clone())).unwrap();
    let (f, how) = by("DSIB");
    assert!(f.ends_with("models.lib") && how == "folder", "{f} {how}");
    let (f, how) = by("QPAR");
    assert!(f.ends_with("parent.lib") && how == "folder", "{f} {how}");
}

#[test]
fn placeholder_names_are_not_borrowed() {
    let root = tree("placeholder");
    let (_, d) = deck_of(&root.join("sub/Z/z.lib"), "ZEN");
    assert_eq!(d.missing.len(), 1, "{:?}", d.resolved);
    assert_eq!(d.missing[0].0, "DR");
}

#[test]
fn binned_models_and_glued_instance_parameters() {
    let root = tree("bins");
    let (_, d) = deck_of(&root.join("sub/B/b.lib"), "BIN");
    assert!(d.missing.is_empty(), "{:?}", d.missing);
    let (_, d) = deck_of(&root.join("sub/B/b.lib"), "GLUE");
    assert!(d.missing.is_empty(), "{:?}", d.missing);
    assert!(d.text().contains(".subckt PSW"), "{}", d.text());
}

#[test]
fn pdk_parameters_come_from_the_typical_corner() {
    let root = tree("pdk");
    write(&root.join("cells/nf.spice"), ".subckt NF d g s b\nm1 d g s b nf__model l=1 w=1\n.model nf__model nmos level=1 vto={0.5+pdk__vth_shift} kp=1e-4\n.ends\n");
    write(&root.join("tech/corners/ff.spice"), ".param pdk__vth_shift=-0.1\n");
    write(&root.join("tech/corners/tt.spice"), ".param pdk__vth_shift=0.0\n+ pdk__other=1\n");
    let (lib, d) = deck_of(&root.join("cells/nf.spice"), "NF");
    let t = d.text();
    assert!(t.contains(".param pdk__vth_shift=0.0"), "{t}");
    assert!(!t.contains("-0.1"), "{t}");
    let r = d.resolved.iter().find(|r| r.how == "collection");
    assert!(r.is_none() || lib.display(r.unwrap().file).ends_with("tt.spice"));
}

#[test]
fn sky130_geometry_is_prescaled_inside_the_pdk_only() {
    // SKY130 netlists give L / W in microns under the PDK's global `.option scale=1.0u`: the PDK's own leaf devices are
    // scaled in the deck, nothing else is
    let root = tree("sky");
    write(&root.join("sky130_cells/c.spice"), ".subckt sky130_fd_pr__x d g s b l=1 w=1\nm1 d g s b nmodx l = {l} w = {w} ad={2*w} m=1\nd1 b d dmodx area='0.5*w' pj=2\nr1 d s 1k\n.model nmodx nmos level=1\n.model dmodx d\n.ends\n");
    let (_, d) = deck_of(&root.join("sky130_cells/c.spice"), "sky130_fd_pr__x");
    let t = d.text();
    assert!(t.contains("l={((l)>1e-3)?((l)*1e-6):(l)}") && t.contains("w={((w)>1e-3)?((w)*1e-6):(w)}") && t.contains("ad={((2*w)>1e-6)?((2*w)*1e-12):(2*w)}") && t.contains("m=1"), "{t}");
    assert!(t.contains("area={((0.5*w)>1e-6)?((0.5*w)*1e-12):(0.5*w)}") && t.contains("pj={((2)>1e-3)?((2)*1e-6):(2)}"), "{t}");
    assert!(t.contains("r1 d s 1k"), "{t}");
    let (_, d) = deck_of(&root.join("sub/K/k.lib"), "K1");
    assert!(!d.text().contains("*1e-6"));
}

#[test]
fn xspice_state_files_get_an_absolute_path() {
    // KiCad 74LS92 uses d_state(state_file=count6.txt) without shipping the file: BetterSPICE's own table is used,
    // a file next to the library wins
    let root = tree("state");
    write(&root.join("dig/l.lib"), ".subckt CNT clk r q\nacount [low] clk r [q] cnt6\n.model cnt6 d_state(state_file=count6.txt reset_delay=26n)\n.ends\n\
.subckt OWN clk r q\nacount [low] clk r [q] own\n.model own d_state(state_file=mine.txt)\n.ends\n");
    write(&root.join("dig/mine.txt"), "0 0s 0 -> 0\n");
    let (_, d) = deck_of(&root.join("dig/l.lib"), "CNT");
    let t = d.text();
    let line = t.lines().find(|l| l.contains("d_state")).unwrap();
    assert!(line.contains("bspice-xspice-state/count6.txt\""), "{line}");
    let p = line.split('"').nth(1).unwrap();
    assert!(std::fs::read_to_string(p).unwrap().contains("5 0s 1s 1s 0 -> 0"));
    // the table next to the library is used, as a copy in BetterSPICE's own state folder: the only place the deck
    // filter lets ngspice read a table from (item 2.10)
    let (_, d) = deck_of(&root.join("dig/l.lib"), "OWN");
    let t = d.text();
    let p = t.lines().find(|l| l.contains("d_state")).and_then(|l| l.split('"').nth(1)).unwrap_or_else(|| panic!("{t}"));
    assert!(bs_ngspice::deck_allow::own_state_file(p) && p.ends_with("-mine.txt"), "{t}");
    assert_eq!(std::fs::read_to_string(p).unwrap(), "0 0s 0 -> 0\n");
}

#[test]
fn resolution_is_the_same_on_a_reused_library() {
    // validation workers keep one Library per file: a later entry must see the same binding, and a name bound to a
    // dependency file must not leak into plain lookups
    let root = tree("reuse");
    let p = root.join("sub/K/k.lib");
    let mut lib = Library::new();
    let f = lib.load_file(&p).unwrap();
    let def = lib.find_subckt("K1", Some(f)).map(DefRef::Subckt).unwrap();
    let a = closure_full(&mut lib, def).text();
    let b = closure_full(&mut lib, def).text();
    assert_eq!(a, b);
    let dsib = lib.find_model("DSIB", None).unwrap();
    assert!(lib.dep_files.contains_key(&lib.models[dsib].file));
}
