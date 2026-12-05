//! Item 0.8: result vector names reach ngspice's command line (`unlet <name>` frees each vector once it is copied out).
//! A name is sent only when the command line takes it as one word, unchanged (`bs_ngspice::is_command_word`). Measured
//! here with `echo` for every printable character, at the start, inside and at the end of a word: each word the check
//! lets through comes back exactly as sent. Characters that redirect, start a command or substitute (`< > ; & | $` and
//! the back quote, quotes) are never echoed: they were refused before this check too. Its own test binary: one ngspice
//! per process.

/// The rule before item 0.8, kept to show what it let through.
fn old_rule(raw: &str) -> bool {
    !(raw.is_empty() || raw.chars().any(|c| c.is_whitespace() || "\"';`$&|<>".contains(c)))
}

#[test]
fn a_vector_name_sent_to_the_command_line_stays_one_unchanged_word() {
    bs_ngspice::require_ngspice!();
    let ng = bs_ngspice::NgSpice::get(None).unwrap_or_else(|e| panic!("{e}"));
    let mut changed_by_old = vec![];
    let mut sent = 0;
    for c in (0x21u8..0x7f).map(char::from).filter(|c| !"\"';`$&|<>".contains(*c)) {
        for word in [format!("a{c}b"), format!("{c}b"), format!("a{c}")] {
            assert!(old_rule(&word), "{word}: refused before too, never echoed");
            let out = ng.session().command_output(&format!("echo {word}"));
            let same = out == [format!("stdout {word}")];
            if bs_ngspice::is_command_word(&word) {
                sent += 1;
                assert!(same, "`unlet {word}` would reach ngspice as something else: echo gave {out:?}");
            } else if !same {
                changed_by_old.push(word);
            }
        }
    }
    // the old rule sent words the command line changes: `a,b` is two words, `a{b` is an error (a brace pair expands), `~b` is b
    for w in ["a,b", "a{b", "~b"] {
        assert!(changed_by_old.contains(&w.to_string()), "{w} not changed: {changed_by_old:?}");
    }
    assert!(sent > 200, "only {sent} words checked");
    // the names real decks give stay sendable
    for n in ["out", "xu1.n001", "v1#branch", "@r1[i]", "net-(r1-pad1)", "/in", "a_b", "n+1", "x:y"] {
        assert!(bs_ngspice::is_command_word(n), "{n}");
    }
}
