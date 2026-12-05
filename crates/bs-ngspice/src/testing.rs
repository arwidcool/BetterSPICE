//! Loud skips for tests that need ngspice (audit item 1.2).
//!
//! A test that cannot run says so on stderr with the line "SKIPPED". When the environment variable
//! `BS_REQUIRE_ALL=1` is set (the release tiers set it), the same test fails instead, so a missing
//! ngspice, model folder or package can never pass as a green run.

/// True when `BS_REQUIRE_ALL` is set to anything but empty, `0` or `false`.
pub fn require_all() -> bool {
    std::env::var("BS_REQUIRE_ALL").is_ok_and(|v| switch_on(&v))
}

fn switch_on(v: &str) -> bool {
    let v = v.trim();
    !(v.is_empty() || v == "0" || v.eq_ignore_ascii_case("false"))
}

/// A test that cannot run for `reason`: panics under `BS_REQUIRE_ALL=1`, otherwise prints a SKIPPED line.
/// Call it, then return from the test.
pub fn skip(reason: &str) {
    if require_all() {
        panic!("BS_REQUIRE_ALL=1: test cannot run and a skip counts as a failure: {reason}");
    }
    eprintln!("SKIPPED (set BS_REQUIRE_ALL=1 to make this a failure): {reason}");
}

/// True when the ngspice library is found. When it is not, the skip is reported (see [`skip`]) and false is returned.
/// `what` names the test or file in the message.
pub fn ngspice_present(what: &str) -> bool {
    if crate::find_library().is_some() {
        return true;
    }
    skip(&format!("ngspice library not found (BSPICE_NGSPICE, or scripts/fetch-ngspice.ps1): {what}"));
    false
}

/// At the top of a test that needs ngspice: returns from the test with a loud SKIPPED line when the library is
/// missing, and fails the test instead when `BS_REQUIRE_ALL=1`.
#[macro_export]
macro_rules! require_ngspice {
    () => {
        if !$crate::testing::ngspice_present(concat!(file!(), ":", line!())) {
            return;
        }
    };
}

/// A loud skip for any other reason (missing model folder, package, tool): prints SKIPPED, or fails under
/// `BS_REQUIRE_ALL=1`, then returns from the test.
#[macro_export]
macro_rules! skip_test {
    ($($arg:tt)*) => {{
        $crate::testing::skip(&format!("{}:{}: {}", file!(), line!(), format!($($arg)*)));
        return;
    }};
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn switch_values() {
        for on in ["1", "true", "yes", " 1 "] {
            assert!(switch_on(on), "{on:?}");
        }
        for off in ["", "0", "false", "FALSE", "  "] {
            assert!(!switch_on(off), "{off:?}");
        }
    }
}
