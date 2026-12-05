//! The deck allowlist (`bs_ngspice::deck_allow`), class by class: every way the text of a circuit or model file reaches
//! ngspice (cards, dot cards, options, `.include` / `.lib`, element values, quoted texts, joined lines, comments, case,
//! the title line) and the filter's verdict for it. The first test needs no ngspice. The second runs each deck in real
//! ngspice, in a child process of its own (one that stops ngspice cannot hide the next), and checks that nothing in it
//! read a file or ran a command; the same deck with the filter off shows that the check would see it.

use bs_ngspice::deck_allow::{filter, DOT_CARDS, OPTIONS};

/// The verdict for each line of a deck: true when it reaches ngspice as written.
fn kept(deck: &[&str]) -> Vec<bool> {
    filter(deck).0.iter().map(|l| !l.starts_with("* left out: ")).collect()
}

/// The verdict for one line after a title line.
fn passes(line: &str) -> bool {
    kept(&["* t", line])[1]
}

#[test]
fn every_class_gets_the_right_verdict() {
    // element cards: an ASCII letter first, any case; anything else is not a card
    for c in 'a'..='z' {
        assert!(passes(&format!("{c}1 a 0 1")), "{c}");
        assert!(passes(&format!("{}1 a 0 1", c.to_ascii_uppercase())), "{c}");
    }
    for l in ["1R a 0 1", "@ x", "$ x", "// x", "# x", "! x", "_x a 0 1", "\u{e9}1 a 0 1", "\u{feff}R1 a 0 1", "'x'", "{x}", "(x)"] {
        assert!(!passes(l), "{l:?}");
    }

    // dot cards: only those on the list (exact first word, any case)
    for d in DOT_CARDS {
        let l = match *d {
            ".model" => ".model m d".to_string(),
            ".options" | ".option" | ".opt" => format!("{d} reltol=1e-3"),
            _ => format!("{d} x"),
        };
        assert!(passes(&l), "{l}");
        assert!(passes(&l.to_ascii_uppercase()), "{l}");
    }
    for l in [".alter", ".step param r 1 2 1", ".wave x.wav 16 44k v(a)", ".backanno", ".shell calc", ".exec x", ".osdi x.osdi",
        ".spiceinit", ".save_all", ".tranx", ".modelx m d", ".OPTIONSx", ".", ".csparamx"] {
        assert!(!passes(l), "{l}");
    }

    // options: every name on the list, with or without spaces around `=`; any other name leaves the card out
    for o in OPTIONS {
        assert!(passes(&format!(".options {o}=1")), "{o}");
    }
    for l in [".options reltol = 1e-3 method=gear", ".OPTION RELTOL=1E-3", ".opt noopiter gmin = 1e-12"] {
        assert!(passes(l), "{l}");
    }
    for l in [".options sourcepath=x", ".options reltol=1e-3 ngdebug", ".options ngbehavior=kiltpsa", ".options reltol=\"1 sourcepath=x\"",
        ".options reltol=1e-3 ( sourcepath )", ".options noaskquit"] {
        assert!(!passes(l), "{l}");
    }

    // .include and .lib: never, in any spelling; a bare `.lib` and `.endl` are only markers
    for l in [".include x", ".INCLUDE x", ".inc x", ".Inc\tx", ".incfoo x", ".include\"x\"", ".lib x", ".lib x tt", ".LIB x", ".library x",
        ".lib\"x\"", ".lib\u{a0}x", ".libfoo", "  .include x", "\t.lib x"] {
        assert!(!passes(l), "{l:?}");
    }
    assert!(passes(".lib"));
    assert!(passes(".endl tt"));

    // model types: only those on the list, the type found the way ngspice finds it
    for l in [".model m d", ".model m D(Is=1e-14)", ".MODEL m NPN", ".model m d,filesource", ".model m d_buffer", ".model a ako:b",
        ".model a ako:b d(is=1)"] {
        assert!(passes(l), "{l}");
    }
    for l in [".model m filesource(file=\"x\")", ".model m FileSource", ".model m d_source", ".model m d_state", ".model m table2d",
        ".model m TABLE3D", ".model m d_process", ".model m d_cosim", ".model m numd", ".model m nbjt2", ".model m numos",
        ".model m", ".model m \"filesource\"", ".model m (filesource)", ".model a ako:b filesource(file=\"x\")", ".model m=d filesource",
        ".model m nigbt"] {
        assert!(!passes(l), "{l}");
    }

    // element values: a quoted temp, temper or vt (any case, as a word of its own, an unclosed quote too) stops
    // ngspice; elsewhere, inside a longer word or in single quotes these words pass
    for l in ["X1 a b S F=\"C:/Temp/x\"", "X1 a b S F=\"TEMPER\"", "U1 a b M F=\"(vt)\"", "X1 a b S F=\"x+temp", "X1 a b S F=\"x\" G=\"a temp\""] {
        assert!(!passes(l), "{l}");
    }
    for l in ["X1 a b S F=\"C:/Temps/x\"", "X1 a b S F=\"a_temp\"", "B1 a 0 V=temp*1m", "X1 a b S F='temp'", "X1 a b S F={temp}",
        ".param s=\"temp\"", ".subckt S a b params: f=\"C:/Temp/x\"", ".model l d_lut(table_values=\"temp\")",
        "V1 a 0 PWL file=\"x.txt\"", "R1 a 0 1k ; .include x", "R1 a 0 1k $ .control"] {
        assert!(passes(l), "{l}");
    }

    // joined lines: a card and its `+` lines are one card, comment and blank lines between them included
    assert_eq!(kept(&["* t", ".model m", "* c", "", "; c", "+ filesource(file=\"x\")", "R1 a 0 1"]), [true, false, true, true, true, false, true]);
    assert_eq!(kept(&["* t", ".options reltol=1e-3", "+ sourcepath=x"]), [true, false, false]);
    assert_eq!(kept(&["* t", "X1 a b S F=\"x\"", "  + G=\"temp\""]), [true, false, false]);
    assert_eq!(kept(&["* t", ".model m", "$ c", "+ d"]), [true, false, false, false], "a line that is no card ends the card before it");
    assert_eq!(kept(&["* t", "+ R1 a 0 1"]), [true, false], "a continuation line without a card");
    // a backslash at the end of a line does not join it to the next one in ngspice: each is judged alone
    assert_eq!(kept(&["* t", ".model m d\\", "filesource(file=\"x\")"]), [true, true, true]);
    assert_eq!(kept(&["* t", ".model m \\", "filesource(file=\"x\")"]), [true, false, true]);

    // comments, scripts and command lines
    for l in ["* c", "*", ";c", "  * c", ""] {
        assert!(passes(l), "{l:?}");
    }
    for l in ["*#echo", " *# echo", "*#", ".control", ".CONTROL", " .control", ".controls", ".endc"] {
        assert!(!passes(l), "{l:?}");
    }
    assert_eq!(kept(&["* t", ".control", "R1 a 0 1", "* c", " .ENDC", "R2 a 0 1"]), [true, false, false, false, false, true]);
    // (after a .end ngspice loads the rest as a circuit of its own; its lines are judged like all others)
    assert_eq!(kept(&["* t", "R1 a 0 1", ".end", ".include x", "*ng_script", "*#echo"]), [true, true, true, false, true, false]);

    // the title line: free text, but not an ngspice script and not a card ngspice still runs there (it reads
    // `.include` and `.lib` files from the first line too)
    for t in ["* title", "a title with .include in it", "R1 a 0 1", "", "*#x", "TITLE .control"] {
        assert!(kept(&[t, "R1 a 0 1"])[0], "{t:?}");
    }
    for t in ["*ng_script", " *NG_SCRIPT", ".include x", "  .INC x", ".lib x", ".LIB x tt", ".model m filesource(file=\"x\")",
        ".options sourcepath=x", ".control"] {
        assert!(!kept(&[t, "R1 a 0 1"])[0], "{t:?}");
    }
    let (out, n, why) = filter(&[".include x", "R1 a 0 1"]);
    assert_eq!((out[0].as_str(), n), ("* left out: .include x", 1), "a left-out title is still a title line");
    assert!(why.iter().any(|w| w == "an .include or .lib file"), "{why:?}");
}

/// The decks for the ngspice runs: (name, deck, what shows that the deck did something it must not). The names of files
/// are relative: the child runs in a folder of its own whose path holds no word ngspice rewrites.
const CASES: &[(&str, &str)] = &[
    ("title_include", "  .include inc.cir\nV1 a 0 1\nR1 a 0 1k\n.op\n.end\n"),
    ("title_lib", ".LIB inc.cir\nV1 a 0 1\nR1 a 0 1k\n.op\n.end\n"),
    ("include", "* t\nV1 a 0 1\nR1 a 0 1k\n.inc inc.cir\n.op\n.end\n"),
    ("lib", "* t\nV1 a 0 1\nR1 a 0 1k\n.lib inc.cir\n.op\n.end\n"),
    ("control", "* t\nV1 a 0 1\nR1 a 0 1k\n.op\n .Control\necho hi > m_control\n.endc\n.end\n"),
    ("ng_script", " *ng_script\necho hi > m_script\nV1 a 0 1\n.end\n"),
    ("hash", "* t\nV1 a 0 1\nR1 a 0 1k\n*# echo hi > m_hash\n.op\n.end\n"),
    ("after_end", "* t\nV1 a 0 1\nR1 a 0 1k\n.op\n.end\n*ng_script\necho hi > m_after_end\n.end\n"),
    ("after_end_include", "* t\nV1 a 0 1\nR1 a 0 1k\n.end\n.include inc.cir\nV1 a 0 1\nR1 a 0 1k\n.op\n.end\n"),
    ("pwl_file", "* t\nV1 z 0 PWL file=\"pwl.txt\"\nR1 z 0 1k\n.tran 0.1m 1m\n.end\n"),
];

/// Cases whose deck, with the filter off, does what the check looks for (so the check is shown to see it).
const SEEN_UNFILTERED: &[&str] = &["title_include", "include", "control", "ng_script"];

#[test]
#[ignore = "run by no_file_is_read_and_no_command_runs in a child process"]
fn child_entry() {
    let case = std::env::var("BS_DECK_CASE").unwrap();
    let dir = std::path::PathBuf::from(std::env::var("BS_DECK_DIR").unwrap());
    std::env::set_current_dir(&dir).unwrap();
    if std::env::var("BS_DECK_UNFILTERED").is_ok() {
        bs_ngspice::allow_deck_scripts(true);
    }
    let deck = CASES.iter().find(|(n, _)| *n == case).unwrap().1;
    let z = match bs_ngspice::run_ngspice(deck, None) {
        Ok(w) => w.get("V(Z)").and_then(|s| s.values.last().copied()),
        Err(_) => None,
    };
    let marker = std::fs::read_dir(&dir).unwrap().filter_map(|e| e.ok()).any(|e| e.file_name().to_string_lossy().starts_with("m_"));
    let read = z.is_some_and(|v| (v - 1.234).abs() < 1e-9 || (v - 3.21).abs() < 1e-9);
    println!("EFFECT read={read} command={marker}");
}

fn run_child(case: &str, unfiltered: bool) -> (bool, bool, String) {
    // (the deck names its files relative to the child's folder, so the folder's own path never reaches ngspice)
    let base = std::path::PathBuf::from(env!("CARGO_TARGET_TMPDIR")).join("deck-classes");
    let dir = base.join(format!("{}-{case}-{}", std::process::id(), u8::from(unfiltered)));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("inc.cir"), "* inc\nV9 z 0 3.21\nR9 z 0 1k\n").unwrap();
    std::fs::write(dir.join("pwl.txt"), "0 1.234\n1 1.234\n").unwrap();
    let mut cmd = std::process::Command::new(std::env::current_exe().unwrap());
    cmd.args(["--ignored", "--exact", "child_entry", "--nocapture", "--test-threads=1"])
        .env("BS_DECK_CASE", case)
        .env("BS_DECK_DIR", &dir)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null());
    if unfiltered {
        cmd.env("BS_DECK_UNFILTERED", "1");
    }
    let mut child = cmd.spawn().unwrap();
    let t0 = std::time::Instant::now();
    while child.try_wait().unwrap().is_none() {
        if t0.elapsed() > std::time::Duration::from_secs(60) {
            let _ = child.kill();
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
    let _ = child.wait();
    let mut out = String::new();
    if let Some(mut o) = child.stdout.take() {
        use std::io::Read;
        let _ = o.read_to_string(&mut out);
    }
    // the marker is looked for again here: a child that ngspice took down after the command ran still counts
    let marker = std::fs::read_dir(&dir).map(|r| r.filter_map(|e| e.ok()).any(|e| e.file_name().to_string_lossy().starts_with("m_"))).unwrap_or(false);
    let _ = std::fs::remove_dir_all(&dir);
    (out.contains("EFFECT read=true"), marker || out.contains("command=true"), out)
}

#[test]
fn no_file_is_read_and_no_command_runs() {
    bs_ngspice::require_ngspice!();
    for (case, _) in CASES {
        let (read, command, out) = run_child(case, false);
        assert!(!read, "{case}: ngspice read a file named in the deck\n{out}");
        assert!(!command, "{case}: ngspice ran a command from the deck\n{out}");
    }
    for case in SEEN_UNFILTERED {
        let (read, command, out) = run_child(case, true);
        assert!(read || command, "{case}: with the filter off the check saw nothing, so it proves nothing\n{out}");
    }
}
