#![forbid(unsafe_code)]
//! Number columns of large results, kept out of `serde_json::Value`s while the desktop app packs a result.
//!
//! A transient result is a time axis and one column per signal. As a `serde_json::Value` every number takes a 32-byte
//! value plus the array around it, four times its 8 bytes, and the result passes through several Values on its way to
//! the page: a 2.4 GB run would have needed far more memory than the machine has. So Simulate used to keep every
//! signal at every step only up to a budget and thinned the rest.
//!
//! While a [`Scope`] is open on the current thread, every column marked with `#[serde(serialize_with = "bs_cols::ser",
//! deserialize_with = "bs_cols::de")]` serialises as `{"$col": k}` and its numbers go into the scope's store; the
//! Value stays small. Deserialising `{"$col": k}` reads column `k` back (a copy: a Value may be cloned, so the same
//! marker can be read twice). [`Scope::take`] hands the columns to the packer (src-tauri/src/packed.rs), which writes
//! them straight into the page's buffer. With no scope open (the CLI, MCP, tests, the WASM engine) columns are plain
//! number arrays as before, and plain arrays always deserialise, with or without a scope.
use serde::de::{self, MapAccess, SeqAccess, Visitor};
use serde::ser::SerializeMap;
use serde::{Deserializer, Serializer};
use std::cell::RefCell;
use std::fmt;

/// Shorter columns stay plain arrays (not worth the indirection).
pub const MIN_LEN: usize = 64;

/// The marker key of a column in a JSON value.
pub const KEY: &str = "$col";

thread_local! {
    static STORE: RefCell<Option<Vec<Vec<f64>>>> = const { RefCell::new(None) };
}

/// Columns go to the store while this lives (on the thread that made it). Dropping it clears the store.
pub struct Scope {
    _not_send: std::marker::PhantomData<*const ()>,
}

impl Scope {
    /// Open a scope on this thread (an open one is replaced, its columns dropped).
    pub fn open() -> Scope {
        STORE.with(|s| *s.borrow_mut() = Some(Vec::new()));
        Scope { _not_send: std::marker::PhantomData }
    }

    /// The columns stored so far, by marker index; the store is left empty (and still open).
    pub fn take(&self) -> Vec<Vec<f64>> {
        STORE.with(|s| s.borrow_mut().as_mut().map(std::mem::take).unwrap_or_default())
    }
}

impl Drop for Scope {
    fn drop(&mut self) {
        STORE.with(|s| *s.borrow_mut() = None);
    }
}

/// True while a scope is open on this thread.
pub fn active() -> bool {
    STORE.with(|s| s.borrow().is_some())
}

fn store(v: &[f64]) -> Option<usize> {
    if v.len() < MIN_LEN {
        return None;
    }
    STORE.with(|s| {
        s.borrow_mut().as_mut().map(|c| {
            c.push(v.to_vec());
            c.len() - 1
        })
    })
}

/// Move a column into the open store without copying it: `Ok(k)` is its marker index (the same numbering [`ser`]
/// uses), `Err(v)` gives it back when no scope is open or it is shorter than [`MIN_LEN`] (it stays a plain array).
/// For results too big to hold twice (the CLI and MCP hub keep a transient of gigabytes this way).
pub fn put(v: Vec<f64>) -> Result<usize, Vec<f64>> {
    if v.len() < MIN_LEN {
        return Err(v);
    }
    STORE.with(|s| match s.borrow_mut().as_mut() {
        Some(c) => {
            c.push(v);
            Ok(c.len() - 1)
        }
        None => Err(v),
    })
}

/// Column `k` of the open store, moved out (its slot is left empty). None with no scope, no such column, or one
/// already taken.
pub fn take(k: usize) -> Option<Vec<f64>> {
    STORE.with(|s| s.borrow_mut().as_mut().and_then(|c| c.get_mut(k)).map(std::mem::take).filter(|c| !c.is_empty()))
}

/// A copy of column `k` of the open store (None as for [`take`]).
pub fn get(k: usize) -> Option<Vec<f64>> {
    STORE.with(|s| s.borrow().as_ref().and_then(|c| c.get(k)).filter(|c| !c.is_empty()).cloned())
}

/// The marker `{"$col": k}` as a JSON value.
pub fn marker(k: usize) -> serde_json::Value {
    serde_json::json!({ KEY: k })
}

/// The marker index of `v` when it is `{"$col": k}`.
pub fn marker_of(v: &serde_json::Value) -> Option<usize> {
    match v {
        serde_json::Value::Object(m) if m.len() == 1 => m.get(KEY).and_then(|k| k.as_u64()).map(|k| k as usize),
        _ => None,
    }
}

/// `serialize_with` for a `Vec<f64>` column: `{"$col": k}` inside a scope, else the plain array.
pub fn ser<S: Serializer>(v: &[f64], s: S) -> Result<S::Ok, S::Error> {
    match store(v) {
        Some(k) => {
            let mut m = s.serialize_map(Some(1))?;
            m.serialize_entry(KEY, &k)?;
            m.end()
        }
        None => s.collect_seq(v),
    }
}

/// `deserialize_with` for a `Vec<f64>` column: a plain number array, or `{"$col": k}` read from the open scope.
pub fn de<'de, D: Deserializer<'de>>(d: D) -> Result<Vec<f64>, D::Error> {
    struct V;
    impl<'de> Visitor<'de> for V {
        type Value = Vec<f64>;
        fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
            f.write_str("an array of numbers or {\"$col\": index}")
        }
        fn visit_seq<A: SeqAccess<'de>>(self, mut a: A) -> Result<Vec<f64>, A::Error> {
            let mut out = Vec::with_capacity(a.size_hint().unwrap_or(0));
            while let Some(x) = a.next_element::<f64>()? {
                out.push(x);
            }
            Ok(out)
        }
        fn visit_map<A: MapAccess<'de>>(self, mut a: A) -> Result<Vec<f64>, A::Error> {
            let mut k: Option<usize> = None;
            while let Some(key) = a.next_key::<String>()? {
                if key == KEY {
                    k = Some(a.next_value()?);
                } else {
                    a.next_value::<de::IgnoredAny>()?;
                }
            }
            let k = k.ok_or_else(|| de::Error::missing_field(KEY))?;
            STORE
                .with(|s| s.borrow().as_ref().and_then(|c| c.get(k).cloned()))
                .ok_or_else(|| de::Error::custom(format!("column {k} is not in the open store")))
        }
    }
    d.deserialize_any(V)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde::{Deserialize, Serialize};

    #[derive(Serialize, Deserialize, PartialEq, Debug, Clone)]
    struct W {
        #[serde(serialize_with = "ser", deserialize_with = "de")]
        t: Vec<f64>,
        #[serde(serialize_with = "ser", deserialize_with = "de")]
        short: Vec<f64>,
    }

    fn w() -> W {
        W { t: (0..100).map(|i| i as f64 * 0.5).collect(), short: vec![1.0, 2.0] }
    }

    #[test]
    fn plain_without_a_scope() {
        let v = serde_json::to_value(w()).unwrap();
        assert!(v["t"].is_array() && v["short"].is_array());
        assert_eq!(serde_json::from_value::<W>(v).unwrap(), w());
    }

    #[test]
    fn markers_inside_a_scope_read_back_twice() {
        let sc = Scope::open();
        let v = serde_json::to_value(w()).unwrap();
        assert_eq!(v["t"], serde_json::json!({"$col": 0}));
        assert!(v["short"].is_array(), "short columns stay inline");
        // a cloned Value reads the same column again
        assert_eq!(serde_json::from_value::<W>(v.clone()).unwrap(), w());
        assert_eq!(serde_json::from_value::<W>(v).unwrap(), w());
        let cols = sc.take();
        assert_eq!(cols.len(), 1);
        assert_eq!(cols[0], w().t);
        drop(sc);
        assert!(!active());
    }

    #[test]
    fn nan_survives_a_column() {
        let sc = Scope::open();
        let mut x = w();
        x.t[3] = f64::NAN;
        let v = serde_json::to_value(&x).unwrap();
        assert!(sc.take()[0][3].is_nan());
        drop(v);
    }
}
