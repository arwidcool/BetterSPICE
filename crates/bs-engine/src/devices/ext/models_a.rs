//! Analog, power, driver and passive table types with real physics (the
//! models-a set): `darr`, `timer556`, `digipot`, `inamp`, `mult`, `ota`,
//! `audioamp`, `pot_dual`, `xfmr_multi`, `attenuator`, `boostic`, `charger`,
//! `batprot`, `psu_module`, `offline`, `hbridge2`, `stepdrv`, `isense_hall`,
//! `peltier`.
//!
//! The device models live in `analog.rs`, `power2.rs` and `modules.rs`
//! (dispatched from `mod.rs`); this module owns their pin tables (from
//! `tables.rs`, the editor's ext-pins.ts), the variant checks, and the
//! I2C target decoder the `digipot` i2c variant uses. None of these types is
//! a placeholder: none loads as "supply current only" or warns W_NO_MODEL.

use super::common::*;
use super::{ic, tables};
use crate::circuit::Part;
use crate::diag::Diag;

pub const TYPES: &[&str] = &[
    "darr", "timer556", "digipot", "inamp", "mult", "ota", "audioamp", "pot_dual", "xfmr_multi", "attenuator", "boostic", "charger", "batprot", "psu_module", "offline",
    "hbridge2", "stepdrv", "isense_hall", "peltier",
];

pub fn owns(kind: &str) -> bool {
    TYPES.contains(&kind)
}

/// Variants the editor offers that the pin table does not list (same pins as "*").
fn extra_variants(kind: &str) -> &'static [&'static str] {
    match kind {
        "pot_dual" => &["lin", "log"],
        _ => &[],
    }
}

pub fn pin_names(kind: &str, variant: Option<&str>) -> Option<&'static [&'static str]> {
    if !owns(kind) {
        return None;
    }
    tables::names(kind, variant)
}

pub fn pin_counts(kind: &str, variant: Option<&str>) -> Option<&'static [usize]> {
    let n = pin_names(kind, variant)?.len();
    ic::pin_counts("chip", None).map(|c| &c[n - 1..n])
}

pub fn check_part(p: &Part, out: &mut Vec<Diag>) {
    if let Some(v) = p.variant.as_deref() {
        let mut vs: Vec<&str> = tables::variants(&p.kind).collect();
        vs.extend_from_slice(extra_variants(&p.kind));
        if !vs.is_empty() && !vs.contains(&v) {
            out.push(variant_err(p, &vs));
        }
    }
    if p.kind == "inamp" {
        out.extend(super::analog::slew_floor_warning(p));
    }
}

// ------------------------------------------------------------- I2C target

/// Bus phase of an [`I2cTarget`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum I2cPhase {
    /// waiting for a START
    Idle,
    /// receiving the address byte
    Addr,
    /// addressed for writing: receiving data bytes
    Write,
    /// addressed for reading: sending the data byte
    Read,
    /// not addressed (or the master NACKed a read): ignore until STOP / START
    Ignore,
}

/// Bit-level I2C target (7-bit address, one data register), as in the
/// MCP4017 / MCP4018 digital rheostats: a write sends the wiper byte, a read
/// returns it. Bits are sampled on SCL rising; the target changes SDA (ACK,
/// read data) on SCL falling. The caller feeds the logic levels of SCL and
/// SDA at every accepted point and pulls SDA low while `low()` is true.
#[derive(Clone, Debug)]
pub struct I2cTarget {
    addr: u8,
    phase: I2cPhase,
    /// clock count in the current byte (rising edges, 0..=9)
    bit: u8,
    shift: u8,
    /// pull SDA low (ACK or a 0 data bit)
    low: bool,
    /// the master ACKed the last read byte
    mack: bool,
    scl: bool,
    sda: bool,
}

impl I2cTarget {
    pub fn new(addr: u8) -> I2cTarget {
        I2cTarget { addr: addr & 0x7f, phase: I2cPhase::Idle, bit: 0, shift: 0, low: false, mack: false, scl: true, sda: true }
    }
    /// True while the target pulls SDA low.
    pub fn low(&self) -> bool {
        self.low
    }
    /// Initial bus levels (DC operating point): no edges.
    pub fn set_levels(&mut self, scl: bool, sda: bool) {
        (self.scl, self.sda) = (scl, sda);
    }
    /// New bus levels at an accepted point; `data` is the register a read returns.
    /// Returns a data byte the master wrote (complete and ACKed), if any.
    pub fn step(&mut self, scl: bool, sda: bool, data: u8) -> Option<u8> {
        let (scl0, sda0) = (self.scl, self.sda);
        (self.scl, self.sda) = (scl, sda);
        let mut wrote = None;
        if scl && scl0 && sda != sda0 {
            // SDA moves while SCL is high: START (falling) or STOP (rising)
            self.low = false;
            self.bit = 0;
            self.shift = 0;
            self.phase = if sda { I2cPhase::Idle } else { I2cPhase::Addr };
            return None;
        }
        if scl && !scl0 {
            // rising: sample
            match self.phase {
                I2cPhase::Addr | I2cPhase::Write if self.bit < 8 => self.shift = (self.shift << 1) | sda as u8,
                I2cPhase::Read if self.bit == 8 => self.mack = !sda,
                _ => {}
            }
            if self.phase != I2cPhase::Idle && self.phase != I2cPhase::Ignore {
                self.bit = (self.bit + 1).min(9);
            }
        } else if !scl && scl0 {
            // falling: drive
            match self.phase {
                I2cPhase::Addr if self.bit == 8 => {
                    if self.shift >> 1 == self.addr {
                        self.low = true; // ACK
                    } else {
                        self.phase = I2cPhase::Ignore;
                    }
                }
                I2cPhase::Write if self.bit == 8 => {
                    self.low = true;
                    wrote = Some(self.shift);
                }
                I2cPhase::Addr | I2cPhase::Write if self.bit == 9 => {
                    self.low = false;
                    if self.phase == I2cPhase::Addr {
                        self.phase = if self.shift & 1 == 1 { I2cPhase::Read } else { I2cPhase::Write };
                    }
                    self.bit = 0;
                    self.shift = 0;
                    if self.phase == I2cPhase::Read {
                        self.low = data >> 7 & 1 == 0;
                    }
                }
                I2cPhase::Read if self.bit < 8 => self.low = data >> (7 - self.bit) & 1 == 0,
                I2cPhase::Read if self.bit == 8 => self.low = false,
                I2cPhase::Read => {
                    // after the master's ACK clock: next byte, or stop sending on NACK
                    self.bit = 0;
                    if self.mack {
                        self.low = data >> 7 & 1 == 0;
                    } else {
                        self.low = false;
                        self.phase = I2cPhase::Ignore;
                    }
                }
                _ => {}
            }
        }
        wrote
    }
    pub fn save(&self) -> [f64; 6] {
        let ph = match self.phase {
            I2cPhase::Idle => 0.0,
            I2cPhase::Addr => 1.0,
            I2cPhase::Write => 2.0,
            I2cPhase::Read => 3.0,
            I2cPhase::Ignore => 4.0,
        };
        [ph, self.bit as f64, self.shift as f64, self.low as u8 as f64, self.mack as u8 as f64, (self.scl as u8 + 2 * self.sda as u8) as f64]
    }
    pub fn restore(&mut self, s: &[f64]) {
        if let [ph, bit, shift, low, mack, lv, ..] = *s {
            self.phase = match ph as u8 {
                1 => I2cPhase::Addr,
                2 => I2cPhase::Write,
                3 => I2cPhase::Read,
                4 => I2cPhase::Ignore,
                _ => I2cPhase::Idle,
            };
            (self.bit, self.shift, self.low, self.mack) = (bit as u8, shift as u8, low != 0.0, mack != 0.0);
            (self.scl, self.sda) = (lv as u8 & 1 == 1, lv as u8 & 2 == 2);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Clock one byte MSB first; returns the SDA levels the target drove on each of the 9 clocks.
    fn byte(t: &mut I2cTarget, b: u8, data: u8, out: &mut Option<u8>) -> Vec<bool> {
        let mut seen = Vec::new();
        for k in 0..9 {
            let bit = if k < 8 { b >> (7 - k) & 1 == 1 } else { true };
            // master releases SDA (high) unless sending a 0; the target may pull it low
            let sda = bit && !t.low();
            if let Some(w) = t.step(false, sda, data) {
                *out = Some(w);
            }
            let sda = bit && !t.low();
            seen.push(sda);
            if let Some(w) = t.step(true, sda, data) {
                *out = Some(w);
            }
            if let Some(w) = t.step(false, bit && !t.low(), data) {
                *out = Some(w);
            }
        }
        seen
    }

    #[test]
    fn i2c_write_ack_and_read_back() {
        let mut t = I2cTarget::new(0x2f);
        let mut w = None;
        // START
        t.step(true, true, 0);
        t.step(true, false, 0);
        let a = byte(&mut t, 0x2f << 1, 0, &mut w);
        assert!(!a[8], "address ACK");
        let d = byte(&mut t, 0x40, 0, &mut w);
        assert!(!d[8], "data ACK");
        assert_eq!(w, Some(0x40));
        // STOP, then another address: NACK
        t.step(true, false, 0);
        t.step(true, true, 0);
        t.step(true, false, 0);
        let a = byte(&mut t, 0x2c << 1, 0, &mut w);
        assert!(a[8], "foreign address must not be ACKed");
        // read: repeated START, address + R, the target sends 0x40 MSB first
        t.step(false, true, 0x40);
        t.step(true, true, 0x40);
        t.step(true, false, 0x40);
        byte(&mut t, (0x2f << 1) | 1, 0x40, &mut w);
        let r = byte(&mut t, 0xff, 0x40, &mut w);
        let got = r[..8].iter().fold(0u8, |acc, &b| (acc << 1) | b as u8);
        assert_eq!(got, 0x40);
    }
}
