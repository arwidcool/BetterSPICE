//! The test helpers `close_rel` and `close_rel_floor` against `close` (audit item 1.1).
//! `close` is `|a - b| <= tol (1 + |b|)`, about `tol` absolute below 1, so it cannot see a wrong current.
mod common;
use common::*;

#[test]
fn close_rel_catches_a_10x_error_on_1_ua_that_close_lets_pass() {
    // a 1 uA current that comes out 10 uA (10x), checked at 0.1 %
    assert!(close(10e-6, 1e-6, 1e-3), "close lets the 10x error through: this is why close_rel exists");
    assert!(!close_rel(10e-6, 1e-6, 1e-3));
    // and 0 A for an expected 1 mA (a dead supply) at 0.1 %
    assert!(close(0.0, 1e-3, 1e-3));
    assert!(!close_rel(0.0, 1e-3, 1e-3));
}

#[test]
fn close_rel_bounds() {
    // inside and outside 1 % of 1 uA
    assert!(close_rel(1.0099e-6, 1e-6, 1e-2));
    assert!(close_rel(0.9901e-6, 1e-6, 1e-2));
    assert!(!close_rel(1.0101e-6, 1e-6, 1e-2));
    assert!(!close_rel(0.9899e-6, 1e-6, 1e-2));
    // the sign counts
    assert!(!close_rel(-1e-3, 1e-3, 1e-2));
    // exact zero matches zero, nothing that is not finite matches
    assert!(close_rel(0.0, 0.0, 1e-3));
    assert!(!close_rel(f64::NAN, 1e-3, 1e-3));
    assert!(!close_rel(f64::INFINITY, 1e-3, 1e-3));
}

#[test]
fn close_rel_floor_adds_the_floor() {
    // 1 uA expected, 1 nA floor: 1 % of 1 uA plus 1 nA
    assert!(close_rel_floor(1.0109e-6, 1e-6, 1e-2, 1e-9));
    assert!(!close_rel_floor(1.0111e-6, 1e-6, 1e-2, 1e-9));
    // expected 0 (a leak): only the floor
    assert!(close_rel_floor(0.9e-9, 0.0, 1e-2, 1e-9));
    assert!(!close_rel_floor(1.1e-9, 0.0, 1e-2, 1e-9));
    assert!(!close_rel_floor(f64::NAN, 0.0, 1e-2, 1e-9));
}
