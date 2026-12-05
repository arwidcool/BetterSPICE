//! Mutation fuzz of the SPICE front end: parse -> closure -> convert on damaged copies of dialect samples,
//! and the number / expression helpers on random strings. Nothing may panic or hang.

use bs_models::convert::convert;
use bs_models::deck::closure;
use bs_models::parse::{DefRef, Library};
use std::path::Path;
use std::sync::mpsc;
use std::time::Duration;

struct Lcg(u64);
impl Lcg {
    fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
        self.0 >> 33
    }
    fn below(&mut self, n: usize) -> usize {
        (self.next() as usize) % n.max(1)
    }
}

const CORPUS: &[&str] = &[
    // PSpice ABM, tables, Laplace, OPTIONAL pins, AKO
    ".param GAIN=2\n.subckt AMP 1 2 3 PARAMS: G=10\nE1 3 0 VALUE={IF(V(1,2)>0, G*V(1,2), 0)}\nG2 3 0 TABLE {V(1)} = (0,0) (1,1m)\nE3 4 0 LAPLACE {V(1)} = {G/(1+s/1k)}\nR1 4 0 1k\n.ends\n",
    ".subckt OPA 1 2 3 4 5 OPTIONAL: vcc=5 vee=-5 PARAMS: gbw=1meg\nE1 6 0 VALUE={LIMIT(V(1,2)*1e5, V(4), V(5))}\nR1 6 5 1k\nC1 5 0 {1/(6.28*gbw*1k)}\n.ends OPA\n",
    ".model QX NPN(IS=1e-14 BF=100)\n.model QY ako:QX NPN(BF=300 mfg=Acme Vceo=40)\n.model DSW VSWITCH(RON=1 ROFF=1MEG VON=2 VOFF=1)\n.subckt SW2 a b c\nQ1 a b c QY\nS1 a 0 b 0 DSW\nD1 a b DX\n.model DX D(IS=1n)\n.ends\n",
    // LTspice
    ".subckt LT a b\nC1 a b 1u Rser=10m Rpar=1meg\nB1 a b V=uplim(V(a),5,0.1) Rpar=1k\nR1 a b 4k7\nD1 a b DI\n.model DI D(Ron=1 Roff=1meg Vfwd=0.6)\nA1 a b 0 0 0 0 0 0 SCHMITT Vt=1 Vh=.2\n.ends\n",
    ".subckt LT2 in out vdd=5 vss=0\nB2 out 0 V=table(V(in), 0, 0, 1, 5) ; table\nA2 in 0 0 0 0 0 out 0 OTA g=1m Iout=1m\nR2 out 0 {10k*2}\n.func f(x)={x*x}\n.param p={f(3)}\n.ends\n",
    // HSPICE
    ".lib TT\n.param w='1u*2'\n.model nch NMOS LEVEL=53 VTO='0.5'\n.subckt INV a y\nM1 y a 0 0 nch W='w' L=1u\nR1 y 0 '1k'\n.ends\n.endl TT\n",
    // SIMetrix / TI style continuation and glued junk
    ".SUBCKT TI1 IN+ IN- OUT VCC VEE\n+ PARAMS: A0=1e5\nR1 IN+ 0 1T\n.ENDS*//// glued\n.subckt TI2 1 2\n*comment\n+ 3 4\nR 1 2 1\n.ENDS.SUBCKT TI3 1 2\nR 1 2 2\n.ENDS\n",
    // encrypted and odd cards
    ".subckt ENC 1 2\n$CDNENCSTART_ADV2\n0123456789abcdef\n$CDNENCFINISH_ADV2\n.ends\n.protect\nx\n.unprotect\n.model BAD\n.subckt\n.ends\nU1 a b c d e f g h IC=1\n",
    ".model ZD D(IS=1n BV=5.1 IBV=5m)\n.subckt Z a k\nD1 a k ZD\nXr a b RES PARAMS: r=1k\nE9 b 0 POLY(1) (a,0) 0 1\nG9 b 0 FREQ {V(a)} = (1,0,0) (1k,-20,0)\nB9 b 0 I=pwr(V(a),2)+pwrs(V(a),3)+stp(V(a))\nB10 b 0 V=V(a)>1&V(a)<2|V(b)\n.ends\n",
];

fn mutate(src: &str, r: &mut Lcg) -> String {
    let mut v: Vec<char> = src.chars().collect();
    if v.is_empty() {
        return String::new();
    }
    for _ in 0..1 + r.below(3) {
        if v.is_empty() {
            break;
        }
        match r.below(7) {
            0 => v.truncate(r.below(v.len() + 1)),
            1 => {
                let a = r.below(v.len());
                let b = (a + 1 + r.below(30)).min(v.len());
                v.drain(a..b);
            }
            2 => {
                let a = r.below(v.len());
                v[a] = ['(', ')', '{', '}', '\'', '"', '=', '+', '*', ';', '$', '\n', ' ', ',', '[', ']', '%', '&', '|', '?', ':', '\t', 'é', '\u{0}'][r.below(24)];
            }
            3 => {
                let a = r.below(v.len());
                let junk = ["(", ")", "{", "}", "'", "PARAMS:", "OPTIONAL:", ".ends\n", ".subckt X 1 2\n", "\n+ ", "1e999", "-", "ako:", "VALUE=", "TABLE", "LAPLACE", "s*s", "IF(", "{{", "}}"];
                for (k, c) in junk[r.below(junk.len())].chars().enumerate() {
                    v.insert(a + k, c);
                }
            }
            4 => {
                let a = r.below(v.len());
                let b = (a + 1 + r.below(120)).min(v.len());
                let chunk: Vec<char> = v[a..b].to_vec();
                let at = r.below(v.len());
                for (k, c) in chunk.into_iter().enumerate() {
                    v.insert(at + k, c);
                }
            }
            5 => {
                // swap two lines
                let s: String = v.iter().collect();
                let mut lines: Vec<&str> = s.lines().collect();
                if lines.len() > 1 {
                    let (a, b) = (r.below(lines.len()), r.below(lines.len()));
                    lines.swap(a, b);
                }
                v = lines.join("\n").chars().collect();
            }
            _ => {
                // delete a whole line
                let s: String = v.iter().collect();
                let mut lines: Vec<&str> = s.lines().collect();
                if !lines.is_empty() {
                    lines.remove(r.below(lines.len()));
                }
                v = lines.join("\n").chars().collect();
            }
        }
    }
    v.into_iter().collect()
}

fn pipeline(text: &str) {
    let mut lib = Library::new();
    lib.load_text(Path::new("mem/f.lib"), text);
    let dialect = lib.files.first().map(|f| f.features.dialect()).unwrap_or("generic");
    let defs: Vec<DefRef> = (0..lib.subckts.len()).map(DefRef::Subckt).chain((0..lib.models.len()).map(DefRef::Model)).collect();
    for d in defs {
        let deck = closure(&lib, d);
        let _ = deck.text();
        let c = convert(&lib, &deck, dialect);
        let _ = c.deck.text();
    }
}

fn run_guarded(text: String) -> Option<String> {
    let (tx, rx) = mpsc::channel();
    std::thread::Builder::new()
        .stack_size(16 << 20)
        .spawn(move || {
            let r = std::panic::catch_unwind(|| pipeline(&text));
            let _ = tx.send(r.err().map(|e| e.downcast_ref::<String>().cloned().or_else(|| e.downcast_ref::<&str>().map(|s| s.to_string())).unwrap_or_default()));
        })
        .unwrap();
    match rx.recv_timeout(Duration::from_secs(20)) {
        Ok(r) => r,
        Err(_) => Some("TIMEOUT".into()),
    }
}

#[test]
fn damaged_libraries_do_not_panic_or_hang() {
    let n: usize = std::env::var("BS_FUZZ_N").ok().and_then(|s| s.parse().ok()).unwrap_or(150);
    let hook = std::panic::take_hook();
    std::panic::set_hook(Box::new(|_| {}));
    let mut r = Lcg(2024);
    let mut bad: Vec<String> = Vec::new();
    for (ci, c) in CORPUS.iter().enumerate() {
        if let Some(e) = run_guarded(c.to_string()) {
            bad.push(format!("corpus {ci} unmutated: {e}"));
        }
        for k in 0..n {
            let m = mutate(c, &mut r);
            if let Some(e) = run_guarded(m.clone()) {
                bad.push(format!("corpus {ci} #{k}: {e}\n--- input\n{m}\n---"));
            }
        }
    }
    std::panic::set_hook(hook);
    assert!(bad.is_empty(), "{} failures, first:\n{}", bad.len(), bad.iter().take(3).cloned().collect::<Vec<_>>().join("\n"));
}

/// 3000 nested parentheses / calls used to overflow a 2 MB stack in the expression evaluator (500 did in a
/// debug build) and in rewrite_functions.
#[test]
fn deeply_nested_expressions_are_errors_not_stack_overflows() {
    let depth = 3000;
    let parens = format!("{}1{}", "(".repeat(depth), ")".repeat(depth));
    let calls = format!("{}1{}", "f(".repeat(depth), ")".repeat(depth));
    let signs = format!("{}1", "-".repeat(depth));
    let (p1, p2, c1, s1) = (parens.clone(), parens, calls.clone(), signs);
    let text = format!(".subckt X a b\nE1 a b VALUE={{{calls}}}\nB2 a b V={calls}\nR1 a b {{{p2}}}\n.ends\n");
    let h = std::thread::Builder::new()
        .stack_size(2 << 20)
        .spawn(move || {
            let env = std::collections::HashMap::new();
            assert!(bs_models::expr::eval_const(&p1, &env).is_err());
            assert!(bs_models::expr::eval_const(&s1, &env).is_err());
            let _ = bs_models::expr::rewrite_functions(&c1, &mut Vec::new(), &mut Vec::new());
            let mut lib = Library::new();
            lib.load_text(Path::new("mem/deep.lib"), &text);
            let r = lib.find("X").unwrap();
            let d = closure(&lib, r);
            let _ = convert(&lib, &d, "pspice");
        })
        .unwrap();
    h.join().expect("stack overflow or panic on deeply nested input");
}

#[test]
fn number_and_expression_helpers_survive_random_strings() {
    let hook = std::panic::take_hook();
    std::panic::set_hook(Box::new(|_| {}));
    let alphabet: Vec<char> = "0123456789.eE+-*/^()[]{}'\" ,;:=<>!&|?%$_abcdsxkKmMuUnNpPfFgGtTmegΩµ\u{0}é".chars().collect();
    let mut r = Lcg(77);
    let mut bad = Vec::new();
    for k in 0..20000 {
        let len = r.below(24);
        let s: String = (0..len).map(|_| alphabet[r.below(alphabet.len())]).collect();
        let env = std::collections::HashMap::new();
        let calls: [(&str, Box<dyn Fn() + '_>); 9] = [
            ("spice_num", Box::new(|| drop(bs_models::text::spice_num(&s)))),
            ("eval_const", Box::new(|| drop(bs_models::expr::eval_const(&s, &env)))),
            ("eval_rational", Box::new(|| drop(bs_models::expr::eval_rational(&s, &env, true)))),
            ("rewrite_functions", Box::new(|| drop(bs_models::expr::rewrite_functions(&s, &mut Vec::new(), &mut Vec::new())))),
            ("fix_booleans", Box::new(|| drop(bs_models::expr::fix_booleans(&s, &mut Vec::new())))),
            ("split_tokens", Box::new(|| drop(bs_models::parse::split_tokens(&s)))),
            ("parse_model_card", Box::new(|| drop(bs_models::parse::parse_model_card(&format!(".model {s}"))))),
            ("parse_subckt_header", Box::new(|| drop(bs_models::parse::parse_subckt_header(&format!(".subckt {s}"))))),
            ("param_assignments", Box::new(|| drop(bs_models::convert::param_assignments(&s)))),
        ];
        for (name, f) in calls {
            if std::panic::catch_unwind(std::panic::AssertUnwindSafe(f)).is_err() {
                bad.push(format!("{name} #{k}: {s:?}"));
            }
        }
    }
    std::panic::set_hook(hook);
    assert!(bad.is_empty(), "{} panics, first {:?}", bad.len(), &bad[..bad.len().min(5)]);
}

/// Found by the model_parse fuzz night (5 Dec): an `$ENCRYPTED` card whose next character is not ASCII
/// cut the line inside that character and panicked the library loader.
#[test]
fn an_encrypted_card_followed_by_a_wide_character_does_not_panic() {
    let mut lib = Library::new();
    lib.load_text(Path::new("fuzz.lib"), ".subckt A 1 2\n$ENCRYPTED\u{FFFD}GND 1Meg\n.ends\n$ENCRYPTED\u{FFFD}\n");
}
