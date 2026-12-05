//! The cards of a circuit or model file deck that may reach ngspice: an allowlist (item 2.1).
//!
//! A deck is built from a circuit file and vendor model files, which come from other people. Only what is on the lists
//! below reaches ngspice; every other line becomes a comment (`* left out: <line>`) and its reason goes into the run's
//! warning. The lists are pinned by the tests at the end of this file and by `tests/deck_allowlist.rs`, which also fails
//! when ngspice offers a device or code model that is on neither the allowed nor the refused list: a new card, option or
//! model type reaches ngspice only after someone reviewed it and added it here.
//!
//! The title line (the first) is free text, but not `*ng_script` (ngspice runs the deck as a script) and not a dot card
//! the lists below leave out (ngspice still reads an `.include` or `.lib` file named on it).
//!
//! What may pass, after the title line:
//! - blank lines and comments (`*`, `;`), but not `*#` lines (ngspice runs them as commands);
//! - element cards: a first character that is an ASCII letter (R, C, Q, X, A ...), but not one with a word of
//!   [`QUOTED_STOP_WORDS`] in a double-quoted text (ngspice stops on it);
//! - the dot cards in [`DOT_CARDS`] (exact first word, any case); `.ends` with anything after it; a bare `.lib`;
//! - in `.model` cards, only the types in [`MODEL_TYPES`]; [`REFUSED_MODEL_TYPES`] are the reviewed refusals
//!   (XSPICE code models and numerical devices that read or write files, start programs or load libraries), but a
//!   `d_state` model passes when its table is one BetterSPICE's deck builder placed in its own state folder
//!   ([`own_state_file`]) and it has only the d_state parameters;
//! - in `.options` cards, only the names in [`OPTIONS`].
//!
//! A card and its `+` continuation lines are judged as one (ngspice joins them, comment lines between them included),
//! so a model type on a continuation line is seen. `.control` ... `.endc` blocks, a first line `*ng_script` and
//! `.include` / `.inc` / `.lib <file>` never pass.

/// Dot cards that may reach ngspice (lower case, the whole first word). `.model` and `.options` are checked further.
pub const DOT_CARDS: &[&str] = &[
    // structure
    ".subckt", ".ends", ".end", ".model", ".param", ".params", ".func", ".function", ".global", ".title", ".endl",
    ".if", ".elseif", ".else", ".endif", ".csparam",
    // conditions and options
    ".options", ".option", ".opt", ".temp", ".ic", ".nodeset",
    // analyses
    ".op", ".dc", ".ac", ".tran", ".noise", ".tf", ".sens", ".pz", ".disto", ".sp", ".pss", ".four",
    // results (nothing is written to a file in shared mode)
    ".save", ".print", ".plot", ".probe", ".width", ".meas", ".measure",
];

/// `.model` types that may reach ngspice (lower case): the built-in devices and the XSPICE code models that only
/// compute. ngspice resolves a model type to a built-in device or to a code model its spinit loaded (`devhelp` lists
/// both); a type on neither list is left out.
pub const MODEL_TYPES: &[&str] = &[
    // built-in devices
    "r", "res", "c", "cap", "l", "ind", "sw", "csw", "vswitch", "iswitch", "urc", "ltra", "txl", "cpl",
    "d", "npn", "pnp", "lpnp", "njf", "pjf", "nmf", "pmf", "nhfet", "phfet", "nmos", "pmos", "vdmos",
    // PSpice-style "a kind of" another model (the model it names is a card of its own)
    "ako",
    // PSpice digital timing and I/O models (ngspice turns U devices into the digital code models below)
    "ugate", "utgate", "ueff", "ugff", "udly", "uio",
    // XSPICE code models: spice2poly.cm, analog.cm
    "spice2poly", "climit", "divide", "d_dt", "gain", "hyst", "ilimit", "int", "limit", "mult", "multi_input_pwl",
    "oneshot", "pwl", "sine", "slew", "square", "summer", "xfer", "s_xfer", "triangle", "delay", "pwlts", "astate",
    "ota",
    // digital.cm
    "adc_bridge", "dac_bridge", "bidi_bridge", "d_and", "d_buffer", "d_dff", "d_dlatch", "d_fdiv", "d_genlut",
    "d_inverter", "d_jkff", "d_lut", "d_nand", "d_nor", "d_open_c", "d_open_e", "d_or", "d_osc", "d_pulldown",
    "d_pullup", "d_pwm", "d_ram", "d_srff", "d_srlatch", "d_tff", "d_tristate", "d_xnor", "d_xor",
    // xtradev.cm
    "aswitch", "capacitoric", "cmeter", "core", "inductoric", "lcouple", "lmeter", "potentiometer", "zener",
    "memristor", "sidiode", "pswitch", "seegen",
    // xtraevt.cm
    "d_to_real", "real_delay", "real_gain", "real_to_v",
];

/// Model types ngspice has that never reach it from a circuit or model file, with the reason shown in the warning.
pub const REFUSED_MODEL_TYPES: &[(&str, &str)] = &[
    ("filesource", "reads a file"),
    ("d_source", "reads a file"),
    ("d_state", "reads a file"),
    ("table2d", "reads a file"),
    ("table3d", "reads a file"),
    ("d_process", "starts a program"),
    ("d_cosim", "loads a library"),
    ("numd", "reads and writes files"),
    ("numd2", "reads and writes files"),
    ("nbjt", "reads and writes files"),
    ("nbjt2", "reads and writes files"),
    ("numos", "reads and writes files"),
];

/// `.options` names that may reach ngspice (lower case): the simulator options of ngspice's option table and the
/// front-end ones the manual lists for netlists.
pub const OPTIONS: &[&str] = &[
    // tolerances and iteration
    "abstol", "reltol", "vntol", "chgtol", "trtol", "pivtol", "pivrel", "gmin", "gshunt", "gminsteps", "gminfactor",
    "srcsteps", "itl1", "itl2", "itl3", "itl4", "itl5", "itl6", "noopiter", "oldlimit", "nodedamping", "absdv", "reldv",
    "epsmin", "ltereltol", "lteabstol", "ltetrtol", "newtrunc", "xmu", "maxord", "method", "minbreak", "bypass",
    "ramptime", "convlimit", "convstep", "convabsstep", "autopartial", "maxopalter", "maxevtiter", "noopalter",
    // circuit
    "temp", "tnom", "rshunt", "cshunt", "rseries", "scale", "defm", "defl", "defw", "defad", "defas", "badmos3",
    "trytocompact", "try_tocompact", "copynodesets", "keepopinfo", "noopac", "savecurrents", "indverbosity",
    // solver
    "sparse", "klu", "klu_memgrow_factor",
    // listing and limits
    "acct", "noacct", "list", "nomod", "nopage", "node", "opts", "numdgt", "cptime", "limtim", "limpts", "lvlcod",
    "lvltim", "interp", "noinit", "norefvalue", "warn", "maxwarns", "seed", "seedinfo", "autostop",
];

/// The deck with every line that is not on the lists turned into a comment (`* left out: <line>`, one line for one,
/// so ngspice's line numbers still match), how many lines that was, and the reasons in the order first met (each once).
pub fn filter<S: AsRef<str>>(lines: &[S]) -> (Vec<String>, usize, Vec<String>) {
    let n = lines.len();
    let mut verdict: Vec<Option<String>> = vec![None; n];
    let mut block = false;
    // the card being read: its lines and its joined text
    let mut card: Vec<usize> = Vec::new();
    let mut text = String::new();
    let flush = |card: &mut Vec<usize>, text: &mut String, verdict: &mut Vec<Option<String>>| {
        if let Some(why) = card_verdict(text) {
            for &i in card.iter() {
                verdict[i] = Some(why.clone());
            }
        }
        card.clear();
        text.clear();
    };
    for (i, l) in lines.iter().enumerate() {
        let l = l.as_ref();
        let t = l.trim_start();
        let low = t.to_ascii_lowercase();
        let first = low.split_whitespace().next().unwrap_or("");
        if block {
            block = !first.starts_with(".endc");
            verdict[i] = Some("a .control block".into());
            continue;
        }
        if i == 0 {
            // the title line: free text, but ngspice still reads `.include` and `.lib` files named on it, so a title
            // that starts like a dot card is judged as one
            if low.starts_with("*ng_script") {
                verdict[i] = Some("an ngspice script".into());
            } else if t.starts_with('.') {
                verdict[i] = card_verdict(t.trim_end());
            }
            continue;
        }
        if t.is_empty() || (t.starts_with('*') && !t.starts_with("*#")) || t.starts_with(';') {
            continue; // a comment: also between a card and its continuation lines
        }
        if t.starts_with("*#") {
            verdict[i] = Some("a *# command line".into());
            continue;
        }
        if let Some(rest) = t.strip_prefix('+') {
            if card.is_empty() {
                verdict[i] = Some("a continuation line without a card".into());
            } else {
                card.push(i);
                text.push(' ');
                text.push_str(rest.trim());
            }
            continue;
        }
        flush(&mut card, &mut text, &mut verdict);
        if first.starts_with(".control") {
            block = true;
            verdict[i] = Some("a .control block".into());
            continue;
        }
        card.push(i);
        text.push_str(t.trim_end());
    }
    flush(&mut card, &mut text, &mut verdict);
    let mut out = Vec::with_capacity(n);
    let mut why: Vec<String> = Vec::new();
    let mut count = 0;
    for (l, v) in lines.iter().zip(verdict) {
        let l = l.as_ref();
        match v {
            Some(w) => {
                count += 1;
                out.push(format!("* left out: {l}"));
                if !why.contains(&w) {
                    why.push(w);
                }
            }
            None => out.push(l.to_string()),
        }
    }
    (out, count, why)
}

/// Why a card (its continuation lines joined) may not reach ngspice, or `None` when it may.
fn card_verdict(text: &str) -> Option<String> {
    let Some(c) = text.chars().next() else { return None };
    if c.is_ascii_alphabetic() {
        // an element card
        if let Some(w) = quoted_stop_word(text) {
            return Some(format!("an element card with {w} in quotes (it stops ngspice)"));
        }
        return None;
    }
    if c != '.' {
        return Some("a line that is not a card".into());
    }
    let low = text.to_ascii_lowercase();
    let mut words = low.split_whitespace();
    let first = words.next().unwrap_or("");
    let more = words.next().is_some();
    if first.starts_with(".inc") || (first.starts_with(".lib") && (more || first.len() > 4)) {
        return Some("an .include or .lib file".into());
    }
    if first.starts_with(".ends") || (first == ".lib" && !more) {
        return None;
    }
    if !DOT_CARDS.contains(&first) {
        return Some(format!("the card {first}"));
    }
    match first {
        ".model" => model_verdict(&low, text),
        ".options" | ".option" | ".opt" => options_verdict(&low[first.len()..]),
        _ => None,
    }
}

/// Words that ngspice 47's LTspice / PSpice compatibility rewrites inside a double-quoted text on an element card, and
/// then stops on: the session "cannot recover and awaits to be reset", or the process ends (U, URC and X cards; a
/// stimulus file in a temp folder, `FILE="C:/Temp/x.stm"`, is enough). Case does not matter.
pub const QUOTED_STOP_WORDS: &[&str] = &["temp", "temper", "vt"];

/// The first word of [`QUOTED_STOP_WORDS`] that stands as a word of its own (letters, digits and `_` around it end
/// it) inside a double-quoted text of the card, an unclosed quote running to the end.
fn quoted_stop_word(text: &str) -> Option<&'static str> {
    text.split('"').skip(1).step_by(2).find_map(|q| {
        q.split(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
            .find_map(|w| QUOTED_STOP_WORDS.iter().copied().find(|s| w.eq_ignore_ascii_case(s)))
    })
}

/// `.model <name> <type>[(...)]`: the type must be on [`MODEL_TYPES`]. A `state_file` anywhere on the card (an `ako:`
/// copy of a d_state model too) must name a table in BetterSPICE's own state folder ([`state_verdict`]).
fn model_verdict(low: &str, text: &str) -> Option<String> {
    let verdict = model_type_verdict(low);
    let d_state = verdict.as_deref() == Some(D_STATE_REFUSED);
    if d_state || low.contains("state_file") {
        return state_verdict(low, text, d_state).or(if d_state { None } else { verdict });
    }
    verdict
}

/// The reason a d_state model is left out ([`REFUSED_MODEL_TYPES`]).
const D_STATE_REFUSED: &str = "the model type d_state (reads a file)";

/// The parameters of ngspice's d_state code model; only `state_file` names a file.
const D_STATE_PARAMS: &[&str] = &["clk_delay", "reset_delay", "state_file", "reset_state", "input_load", "clk_load", "reset_load"];

/// The folder name under which BetterSPICE's deck builder writes d_state tables (`bs_models::deck`).
pub const STATE_DIR: &str = "bspice-xspice-state";

/// The folders BetterSPICE's deck builder writes d_state tables to, in the order it tries them: the temp folder's
/// [`STATE_DIR`], and elsewhere than Windows also `~/.bspice`, /tmp and /var/tmp (for a temp folder ngspice cannot take
/// in a quoted path). The deck builder and this filter both use this list.
pub fn state_file_dirs() -> Vec<std::path::PathBuf> {
    let mut dirs = vec![std::env::temp_dir().join(STATE_DIR)];
    if !cfg!(windows) {
        if let Some(h) = std::env::var_os("HOME") {
            dirs.push(std::path::PathBuf::from(h).join(".bspice").join(STATE_DIR));
        }
        dirs.push(std::path::Path::new("/tmp").join(STATE_DIR));
        dirs.push(std::path::Path::new("/var/tmp").join(STATE_DIR));
    }
    dirs
}

/// True when `path` (a d_state `state_file` value) is a plain file name directly inside one of [`state_file_dirs`]:
/// never `..`, another folder or a relative name (ngspice reads those from its working folder). On Windows the folder
/// is compared without case, since the deck builder writes some of its words in capitals for ngspice.
pub fn own_state_file(path: &str) -> bool {
    let p = path.replace('\\', "/");
    let Some((dir, name)) = p.rsplit_once('/') else { return false };
    if name.is_empty() || name == "." || name == ".." || name.contains(':') || p.split('/').any(|s| s == "..") {
        return false;
    }
    state_file_dirs().iter().any(|d| {
        let d = d.to_string_lossy().replace('\\', "/");
        let d = d.trim_end_matches('/');
        if cfg!(windows) { d.eq_ignore_ascii_case(dir) } else { d == dir }
    })
}

/// A card with `state_file` on it: every `state_file` must be followed (`=` optional) by a double-quoted
/// [`own_state_file`], and a d_state card (`d_state`) may have no word outside quotes that is not one of its
/// [`D_STATE_PARAMS`] or a value. `None` when it may pass.
fn state_verdict(low: &str, text: &str, d_state: bool) -> Option<String> {
    let refused = || Some(D_STATE_REFUSED.to_string());
    let mut found = false;
    for (k, _) in low.match_indices("state_file") {
        let rest = text[k + "state_file".len()..].trim_start();
        let rest = rest.strip_prefix('=').unwrap_or(rest).trim_start();
        let Some(q) = rest.strip_prefix('"') else { return refused() };
        let Some(end) = q.find('"') else { return refused() };
        if !own_state_file(&q[..end]) {
            return refused();
        }
        found = true;
    }
    if !d_state {
        return None;
    }
    if !found {
        return refused(); // ngspice's default table is state.txt in its working folder
    }
    // the words outside quotes after the type (`.model <name> [ako:<base>] d_state`): parameter names and values only
    let outside: String = low.split('"').step_by(2).collect::<Vec<_>>().join(" ");
    let words: Vec<&str> = outside.split(|c: char| c.is_whitespace() || "=(),".contains(c)).filter(|w| !w.is_empty()).collect();
    let Some(ty) = words.iter().skip(2).position(|w| *w == "d_state") else { return refused() };
    for w in &words[ty + 3..] {
        let value = w.starts_with(|c: char| c.is_ascii_digit() || ".+-".contains(c));
        if !value && !D_STATE_PARAMS.contains(&w) {
            return refused();
        }
    }
    None
}

/// The type verdict of a `.model` card alone.
fn model_type_verdict(low: &str) -> Option<String> {
    let rest = low[".model".len()..].trim_start();
    let after_name = rest.split_once(char::is_whitespace).map(|(_, r)| r.trim_start()).unwrap_or("");
    let ty = word(after_name);
    if ty == "ako" {
        // `ako:<base> [type] (...)`: a type named after the base model is checked as well
        let rest = after_name[3..].trim_start();
        let rest = rest.strip_prefix(':').map(|r| r.trim_start().trim_start_matches(|c: char| !c.is_whitespace() && c != '(')).unwrap_or(rest);
        let also = word(rest.trim_start());
        if !also.is_empty() {
            return type_verdict(also);
        }
        return None;
    }
    type_verdict(ty)
}

fn type_verdict(ty: &str) -> Option<String> {
    if MODEL_TYPES.contains(&ty) {
        return None;
    }
    if let Some((_, why)) = REFUSED_MODEL_TYPES.iter().find(|(t, _)| *t == ty) {
        return Some(format!("the model type {ty} ({why})"));
    }
    if ty.is_empty() {
        return Some("a .model card without a type".into());
    }
    Some(format!("the model type {ty}"))
}

/// The leading run of letters, digits and `_`.
fn word(s: &str) -> &str {
    let end = s.find(|c: char| !(c.is_ascii_alphanumeric() || c == '_')).unwrap_or(s.len());
    &s[..end]
}

/// `.options a=1 b c = 2`: every name must be on [`OPTIONS`].
fn options_verdict(rest: &str) -> Option<String> {
    let mut joined = String::with_capacity(rest.len());
    for part in rest.split('=') {
        if !joined.is_empty() {
            joined.truncate(joined.trim_end().len());
            joined.push('=');
            joined.push_str(part.trim_start());
        } else {
            joined.push_str(part);
        }
    }
    for w in joined.split_whitespace() {
        let name = w.split('=').next().unwrap_or("");
        if !OPTIONS.contains(&name) {
            return Some(format!("the option {name}"));
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn kept(deck: &[&str]) -> Vec<bool> {
        filter(deck).0.iter().map(|l| !l.starts_with("* left out: ")).collect()
    }

    /// FNV-1a of the sorted names joined by commas.
    fn pin(names: &[&str]) -> (usize, u64) {
        let mut s = names.to_vec();
        s.sort_unstable();
        let h = s.join(",").bytes().fold(0xcbf2_9ce4_8422_2325u64, |h, b| (h ^ u64::from(b)).wrapping_mul(0x100_0000_01b3));
        (s.len(), h)
    }

    /// The lists are pinned: a card, option or model type added, taken away or swapped fails here until the change
    /// is reviewed (it widens what a circuit or model file can make ngspice do) and the pin is updated with it.
    #[test]
    fn the_lists_are_pinned() {
        assert_eq!(pin(DOT_CARDS), (41, 0x6dc5_ae6a_a501_af82), "DOT_CARDS changed: review it, then update the pin");
        assert_eq!(pin(MODEL_TYPES), (103, 0x21eb_8266_afc3_f94d), "MODEL_TYPES changed: review it, then update the pin");
        let refused: Vec<&str> = REFUSED_MODEL_TYPES.iter().map(|(t, _)| *t).collect();
        assert_eq!(pin(&refused), (12, 0xe30c_e76f_2b93_cdf1), "REFUSED_MODEL_TYPES changed: review it, then update the pin");
        assert_eq!(pin(OPTIONS), (84, 0x1fc4_64df_13b4_fd82), "OPTIONS changed: review it, then update the pin");
        for (t, _) in REFUSED_MODEL_TYPES {
            assert!(!MODEL_TYPES.contains(t), "{t} is both allowed and refused");
        }
        for list in [DOT_CARDS, MODEL_TYPES, OPTIONS] {
            let mut s = list.to_vec();
            s.sort_unstable();
            s.dedup();
            assert_eq!(s.len(), list.len(), "a list holds a name twice");
            assert!(list.iter().all(|w| *w == w.to_ascii_lowercase()));
        }
    }

    #[test]
    fn a_plain_circuit_passes_whole() {
        let deck = [
            "* title .control is just text here",
            "V1 in 0 PULSE(0 5 0 1n 1n 5u 10u)",
            "R1 in out 1k ; comment",
            "* comment",
            "",
            ".subckt OPA in+ in- out",
            "E1 out 0 in+ in- 1e5",
            ".ends OPA",
            "X1 in out out OPA",
            ".model DX D(Is=1e-14",
            "* a comment between continuation lines",
            "+ Rs=0.1)",
            ".MODEL QN NPN (BF=100)",
            ".model buf d_buffer(rise_delay=1n fall_delay=1n)",
            ".model k2 ako:DX D(Is=2e-14)",
            ".param r=1k",
            ".options reltol=1e-4 method = gear noopiter",
            ".ic V(out)=0",
            ".tran 1u 1m",
            ".meas tran vmax MAX V(out)",
            ".end",
        ];
        let (out, n, why) = filter(&deck);
        assert_eq!((n, why.len()), (0, 0), "{why:?}");
        assert_eq!(out, deck);
    }

    /// Code models that read files (filesource, d_source, d_state, table2D, table3D) are left out like those that start
    /// programs, with the type on a continuation line and in a subcircuit too, and the reason names the type.
    #[test]
    fn code_models_that_read_files_are_left_out() {
        let deck = [
            "* t",
            ".model src filesource(file=\"C:/x.txt\" amploffset=[0])",
            ".subckt S a",
            ".model st",
            "* between",
            "+ D_STATE (state_file=\"//host/share/x\")",
            ".ends",
            ".model t2 table2D(file=\"x\")",
            ".model t3 TABLE3D (file=\"x\")",
            ".model ds d_source(input_file=\"x\")",
            ".model n1 numd level=1",
            "R1 a 0 1k",
        ];
        assert_eq!(kept(&deck), [true, false, true, false, true, false, true, false, false, false, false, true]);
        let why = filter(&deck).2;
        assert!(why.iter().any(|w| w == "the model type filesource (reads a file)"), "{why:?}");
        assert!(why.iter().any(|w| w == "the model type d_state (reads a file)"), "{why:?}");
        assert!(why.iter().any(|w| w.starts_with("the model type numd")), "{why:?}");
    }

    /// Item 2.10: a d_state table the deck builder placed in BetterSPICE's own state folder passes (vendor counters
    /// work); one anywhere else (an absolute path, `..`, a relative name, another folder) is still left out, and so
    /// is an unknown word on a d_state card or a `state_file` on an `ako:` copy that points outside.
    #[test]
    fn a_d_state_table_passes_only_from_the_own_state_folder() {
        let own = std::env::temp_dir().join(STATE_DIR).join("count4.txt").to_string_lossy().replace('\\', "/");
        let up = std::env::temp_dir().join(STATE_DIR).join("..").join("x.txt").to_string_lossy().replace('\\', "/");
        let beside = std::env::temp_dir().join("x.txt").to_string_lossy().replace('\\', "/");
        let ok = |card: &str| kept(&["* t", card]) == [true, true];
        assert!(ok(&format!(".model cnt4 d_state(state_file=\"{own}\" reset_delay=26n)")));
        assert!(ok(&format!(".model cnt4 D_STATE (STATE_FILE = \"{own}\" clk_delay=1n reset_state=0)")));
        assert!(ok(&format!(".model my_d_state ako:base d_state(state_file=\"{own}\")")));
        for bad in [
            format!(".model c d_state(state_file=\"{up}\")"),
            format!(".model c d_state(state_file=\"{beside}\")"),
            ".model c d_state(state_file=\"C:/Windows/win.ini\")".to_string(),
            ".model c d_state(state_file=\"/etc/passwd\")".to_string(),
            ".model c d_state(state_file=\"../../x.txt\")".to_string(),
            ".model c d_state(state_file=count4.txt)".to_string(),
            ".model c d_state(reset_delay=1n)".to_string(),
            format!(".model c d_state(state_file=\"{own}\" state_file=\"/etc/passwd\")"),
            format!(".model c d_state(state_file=\"{own}\" input_file=\"x\")"),
            format!(".model c d_state(state_file=\"{own}:x\")"),
            ".model c ako:b (state_file=\"/etc/passwd\")".to_string(),
        ] {
            assert!(!ok(&bad), "{bad}");
            assert_eq!(filter(&["* t", &bad]).2, ["the model type d_state (reads a file)"], "{bad}");
        }
        assert!(own_state_file(&own) && !own_state_file(&up) && !own_state_file(&beside) && !own_state_file("count4.txt"));
    }

    #[test]
    fn cards_options_and_types_not_on_the_lists_are_left_out() {
        let deck = [
            "* t",
            ".options reltol=1e-3 sourcepath=x",
            ".alter",
            ".modelx a d",
            ".model m nigbt",
            ".model m",
            ".model a ako:b filesource(file=\"x\")",
            "1R a 0 1",
            "+ R2 a 0 1",
            "# x",
            "R1 a 0 1",
        ];
        let (out, n, why) = filter(&deck);
        assert_eq!(n, 9, "{out:?}");
        assert_eq!(out[10], "R1 a 0 1");
        assert_eq!(out[0], "* t");
        for w in ["the option sourcepath", "the card .alter", "the card .modelx", "the model type nigbt", "a .model card without a type", "the model type filesource (reads a file)", "a line that is not a card"] {
            assert!(why.iter().any(|x| x == w), "{w}: {why:?}");
        }
    }

    /// A quoted `temp`, `temper` or `vt` on an element card stops ngspice (tests/deck_quoted_temp.rs): the card is left
    /// out, a continuation line and an unclosed quote included. The words elsewhere, or inside a longer word, pass.
    #[test]
    fn element_cards_with_a_quoted_stop_word_are_left_out() {
        let deck = [
            "* t",
            "U1 FSTIM(1) $G_DPWR $G_DGND out IO_STD FILE=\"C:/Temp/stim.stm\"",
            "X1 a b SUB F=\"x\"",
            "+ G=\"(VT)\"",
            "X2 a b SUB F=\"x+temper",
            "X3 a b SUB F=\"a_temp_b\" G=\"1temp2\" H=temp",
            "B1 a 0 V=temp*1m",
            ".param s=\"x+temp+a\"",
            ".model lut d_lut(table_values=\"(temp)\")",
            "U2 in out 0 URCM L=10u",
        ];
        assert_eq!(kept(&deck), [true, false, false, false, false, true, true, true, true, true]);
        let why = filter(&deck).2;
        assert!(why.iter().any(|w| w == "an element card with temp in quotes (it stops ngspice)"), "{why:?}");
        assert!(why.iter().any(|w| w == "an element card with vt in quotes (it stops ngspice)"), "{why:?}");
    }

    #[test]
    fn scripts_and_included_files_are_left_out() {
        let deck = ["*#t", "R1 a 0 1k", ".CONTROL", "shell calc", " .endc", " *#shell calc", ".include x", ".INC x", ".lib x tt", ".lib\"x\"", ".lib", ".libfoo", ".endl", ".ENDSfoo"];
        assert_eq!(kept(&deck), [true, true, false, false, false, false, false, false, false, false, true, false, true, true]);
        assert_eq!(filter(&["*ng_script", "R1 a 0 1"]).1, 1);
    }
}
