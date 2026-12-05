//! Junction diode, ngspice level 1 (src/spicelib/devices/dio: diosetup.c
//! defaults, diotemp.c `DIOtempUpdate`, dioload.c `DIOload`, dioconv.c
//! `DIOconvTest`; BSD-3, Copyright 1990 Regents of the University of
//! California, T. Quarles; P. Nenzi 2003, D. Warning 2012).
//!
//! Implemented: IS/JS, JSW/ISW + NS, N, RS (+TRS/TRS2), BV/IBV/NBV (+TCV,
//! breakdown knee matched to IBV like DIOtemp), IKF, IKR, IKP, ISR/NR
//! (recombination with the generation factor), JTUN/JTUNSW/NTUN/XTITUN/KEG
//! (tunnelling), CJO/VJ/M/FC, CJP/PHP/MJSW/FCS, TT (+TTT1/TTT2), TM1/TM2,
//! TLEV 0/1/2, TLEVC 0/1, EG/GAP1/GAP2/XTI, CTA/CTP/TPB/TPHP, AREA, PJ,
//! instance multiplier (`mult`), TNOM, instance TEMP/DTEMP, VP soft reverse
//! recovery (ngspice 47: an internal node QP, see `Diode::load`).
//! Not implemented (the model mapper keeps such cards approximate): LEVEL 3
//! geometry (W/L, metal/poly caps), RSW (separate sidewall node), self-heating
//! (RTH0/CTH0).

use crate::math::CrMath as _;
use super::{exp_c, Pr, BOLTZ, CHARGE, E, EPSMIN, KOQ, REFTEMP, ROOT2};
use crate::circuit::Part;
use crate::device::{Device, Keep, G2};
use crate::diag::Diag;
use crate::engine::{LoadCtx, Setup, States};
use crate::num::pnjlim;

/// Diode model card (ngspice names; `Option` = "given" flag where ngspice has one).
#[derive(Clone, Debug)]
pub struct DiodeModel {
    pub is: f64,
    pub n: f64,
    pub rs: f64,
    pub bv: Option<f64>,
    pub ibv: f64,
    pub nbv: Option<f64>,
    pub cj0: f64,
    pub vj: f64,
    pub m: f64,
    pub fc: f64,
    pub tt: f64,
    pub jsw: Option<f64>,
    pub ns: Option<f64>,
    pub cjp: f64,
    pub php: f64,
    pub mjsw: f64,
    pub fcs: f64,
    pub ikf: Option<f64>,
    pub ikr: Option<f64>,
    pub ikp: Option<f64>,
    pub isr: Option<f64>,
    pub nr: f64,
    pub jtun: Option<f64>,
    pub jtunsw: Option<f64>,
    pub ntun: f64,
    pub xtitun: f64,
    pub keg: f64,
    pub area: f64,
    pub pj: f64,
    /// Instance multiplier (ngspice instance `m`).
    pub mult: f64,
    pub tlev: i32,
    pub tlevc: i32,
    pub eg: f64,
    pub gap1: f64,
    pub gap2: f64,
    pub xti: f64,
    pub cta: f64,
    pub ctp: f64,
    pub tpb: f64,
    pub tphp: f64,
    pub trs: f64,
    pub trs2: f64,
    pub tm1: f64,
    pub tm2: f64,
    pub ttt1: f64,
    pub ttt2: f64,
    pub tcv: f64,
    /// Soft reverse recovery parameter VP (0 = off; ngspice runs it only with TT != 0).
    pub vp: f64,
    /// Model TNOM (K), given flag.
    pub tnom: Option<f64>,
    /// Instance temperature (K), given flag.
    pub temp: Option<f64>,
    pub dtemp: f64,
}

impl DiodeModel {
    /// Plain diode IS, N (ngspice defaults for everything else).
    /// Plain diode IS, N, RS and TT (ngspice defaults for everything else).
    pub fn simple_rs(is: f64, n: f64, rs: f64, tt: f64) -> DiodeModel {
        DiodeModel::from_pr(&Pr { kv: vec![("is".into(), is), ("n".into(), n), ("rs".into(), rs), ("tt".into(), tt)] }, (1e-14, 1.0, 0.0))
    }
    pub fn simple(is: f64, n: f64) -> DiodeModel {
        DiodeModel::from_pr(&Pr { kv: vec![("is".into(), is), ("n".into(), n)] }, (1e-14, 1.0, 0.0))
    }

    pub fn from_part(p: &Part, led: bool) -> DiodeModel {
        let d = if led {
            // defaults by colour (about 1.9 / 2.0 / 2.2 / 3.2 V at 20 mA)
            match p.str("color").unwrap_or("red").to_ascii_lowercase().as_str() {
                "orange" | "yellow" | "amber" => (1e-19, 1.9, 2.0),
                "green" => (1e-20, 2.0, 2.0),
                "blue" | "white" | "uv" | "violet" | "pink" => (1e-22, 2.6, 2.0),
                "ir" | "infrared" => (1e-16, 1.6, 1.0),
                _ => (1e-18, 1.9, 2.0),
            }
        } else {
            (1e-14, 1.0, 0.0)
        };
        let pr = Pr::new(p);
        let mut m = DiodeModel::from_pr(&pr, d);
        // `vf_dev` (V): the forward voltage of this part sits that much above the nominal (the datasheet spread; the
        // Tolerance analysis draws it from `vf_tol`): the saturation current scales by exp(-vf_dev / (n Vt)) at 27 C
        let dv = p.num("vf_dev", 0.0);
        if dv != 0.0 && dv.is_finite() {
            m.is *= (-dv / (m.n * crate::num::VT)).cr_exp();
        }
        if led && pr.get(&["eg"]).is_none() && m.tlev <= 1 {
            // Band-gap default (0.8.1). With EG at the silicon 1.11 eV the IS(T) law of the level-1 diode makes Vf rise
            // about 2.4 mV/K for a red LED (dVf/dT = (Vj - EG - XTI Vt) / T), where real LEDs fall by 2 to 3 mV/K. EG is
            // chosen so the law gives the datasheet tempco at the reference current: EG = Vj - XTI Vt - T TC, with Vj the
            // junction voltage at `if_test` (20 mA) at the model's own IS, N and RS (so a datasheet `vf` or `iv` curve,
            // or a typed `is`, keeps the tempco). `vf_tc` (V/K) overrides the colour's value.
            let tk = m.tnom.unwrap_or(REFTEMP);
            let vt = KOQ * tk;
            let it = pr.or(&["if_test"], 0.02);
            let vj = m.n * vt * (it / m.is + 1.0).cr_ln();
            let tc = pr.get(&["vf_tc"]).unwrap_or_else(|| match p.str("color").unwrap_or("red").to_ascii_lowercase().as_str() {
                "green" | "blue" | "white" | "uv" | "violet" | "pink" => -3.0e-3,
                "ir" | "infrared" => -1.3e-3,
                _ => -2.5e-3,
            });
            let eg = vj - m.xti * vt - tk * tc;
            if eg.is_finite() && eg > 0.0 {
                m.eg = eg;
            }
        }
        m
    }

    fn from_pr(r: &Pr, (is0, n0, rs0): (f64, f64, f64)) -> DiodeModel {
        let n = r.or(&["n"], n0);
        let tlev = r.or(&["tlev"], 0.0) as i32;
        let bv = r.get(&["bv", "vb", "vrb", "var"]).filter(|b| b.is_finite() && *b < 1e30);
        // ngspice diosetup.c: knee currents below CKTepsmin disable the effect
        let knee = |k: &[&str]| r.get(k).filter(|v| *v >= EPSMIN);
        DiodeModel {
            is: r.or(&["is", "js"], is0),
            n,
            rs: r.or(&["rs"], rs0),
            bv,
            ibv: r.or(&["ibv", "ib"], 1e-3),
            nbv: r.get(&["nbv", "nz"]),
            cj0: r.or(&["cjo", "cj0", "cj"], 0.0),
            vj: r.or(&["vj", "pb"], 1.0),
            // M = 1 is the pole of the depletion charge's 1 / (1 - M): a hair off it
            m: Some(r.or(&["m", "mj"], 0.5)).map(|m| if m == 1.0 { 1.0 - 1e-9 } else { m }).unwrap(),
            fc: r.or(&["fc"], 0.5),
            tt: r.or(&["tt"], 0.0),
            jsw: r.get(&["jsw", "isw"]),
            ns: r.get(&["ns"]),
            cjp: r.or(&["cjp", "cjsw"], 0.0),
            php: r.or(&["php", "vjsw"], 1.0),
            mjsw: r.or(&["mjsw"], 0.33),
            fcs: r.or(&["fcs"], 0.5),
            ikf: knee(&["ikf", "ik"]),
            ikr: knee(&["ikr"]),
            ikp: knee(&["ikp"]),
            isr: r.get(&["isr"]),
            nr: r.or(&["nr"], 2.0),
            jtun: r.get(&["jtun"]),
            jtunsw: r.get(&["jtunsw"]),
            ntun: r.or(&["ntun"], 30.0),
            xtitun: r.or(&["xtitun"], 3.0),
            keg: r.or(&["keg"], 1.0),
            area: r.or(&["area"], 1.0),
            pj: r.or(&["pj", "perim"], 0.0),
            mult: r.or(&["mult"], 1.0),
            tlev,
            tlevc: r.or(&["tlevc"], 0.0) as i32,
            eg: r.or(&["eg"], if tlev == 2 { 1.16 } else { 1.11 }),
            gap1: r.or(&["gap1"], 7.02e-4),
            gap2: r.or(&["gap2"], 1108.0),
            xti: r.or(&["xti"], 3.0),
            cta: r.or(&["cta", "ctc"], 0.0),
            ctp: r.or(&["ctp"], 0.0),
            tpb: r.or(&["tpb", "tvj"], 0.0),
            tphp: r.or(&["tphp"], 0.0),
            trs: r.or(&["trs", "trs1"], 0.0),
            trs2: r.or(&["trs2"], 0.0),
            tm1: r.or(&["tm1"], 0.0),
            tm2: r.or(&["tm2"], 0.0),
            ttt1: r.or(&["ttt1"], 0.0),
            ttt2: r.or(&["ttt2"], 0.0),
            tcv: r.or(&["tcv", "tbv1"], 0.0),
            vp: r.or(&["vp"], 0.0),
            tnom: r.get(&["tnom", "tref"]).map(|t| t + super::CTOK),
            temp: r.get(&["temp"]).map(|t| t + super::CTOK),
            dtemp: r.or(&["dtemp"], 0.0),
        }
    }

    fn temp_k(&self) -> f64 {
        self.temp.unwrap_or(REFTEMP + self.dtemp)
    }

    /// The temperature (deg C) and the unfloored junction potential (V) when the potential has vanished at the part's
    /// temperature (below 10 mV), else None. See [`temp_update`](Self::temp_update).
    pub fn vanished_potential(&self) -> Option<(f64, f64)> {
        if self.cj0 <= 0.0 {
            return None;
        }
        let t = self.temp_update(1e-3);
        (t.pot_raw < 0.01).then(|| (self.temp_k() - 273.15, t.pot_raw))
    }

    /// ngspice `.model` parameters (every value explicit so ngspice defaults never differ).
    pub fn spice_params(&self) -> String {
        let f = crate::export::num;
        let mut s = format!(
            "IS={} N={} RS={} CJO={} VJ={} M={} FC={} TT={}",
            f(self.is),
            f(self.n),
            f(self.rs),
            f(self.cj0),
            f(self.vj),
            f(self.m),
            f(self.fc),
            f(self.tt)
        );
        fn add(s: &mut String, k: &str, v: f64) {
            s.push_str(&format!(" {k}={}", crate::export::num(v)));
        }
        if let Some(b) = self.bv {
            add(&mut s, "BV", b);
            add(&mut s, "IBV", self.ibv);
        }
        for (k, v) in [("NBV", self.nbv), ("JSW", self.jsw), ("NS", self.ns), ("IKF", self.ikf), ("IKR", self.ikr), ("IKP", self.ikp), ("ISR", self.isr), ("JTUN", self.jtun), ("JTUNSW", self.jtunsw)] {
            if let Some(v) = v {
                add(&mut s, k, v);
            }
        }
        if self.jsw.is_some() || self.cjp != 0.0 {
            add(&mut s, "CJP", self.cjp);
            add(&mut s, "PHP", self.php);
            add(&mut s, "MJSW", self.mjsw);
            add(&mut s, "FCS", self.fcs);
        }
        if self.isr.is_some() {
            add(&mut s, "NR", self.nr);
        }
        if self.jtun.is_some() || self.jtunsw.is_some() {
            add(&mut s, "NTUN", self.ntun);
            add(&mut s, "XTITUN", self.xtitun);
            add(&mut s, "KEG", self.keg);
        }
        if self.area != 1.0 {
            add(&mut s, "AREA", self.area);
        }
        if self.pj != 0.0 {
            add(&mut s, "PJ", self.pj);
        }
        if self.vp != 0.0 {
            add(&mut s, "VP", self.vp);
        }
        let non_nom = self.tnom.is_some() || self.temp.is_some() || self.dtemp != 0.0;
        if non_nom {
            if let Some(t) = self.tnom {
                add(&mut s, "TNOM", t - super::CTOK);
            }
            s.push_str(&format!(" TLEV={} TLEVC={}", self.tlev, self.tlevc));
            for (k, v) in [
                ("EG", self.eg),
                ("GAP1", self.gap1),
                ("GAP2", self.gap2),
                ("XTI", self.xti),
                ("CTA", self.cta),
                ("CTP", self.ctp),
                ("TPB", self.tpb),
                ("TPHP", self.tphp),
                ("TRS", self.trs),
                ("TRS2", self.trs2),
                ("TM1", self.tm1),
                ("TM2", self.tm2),
                ("TTT1", self.ttt1),
                ("TTT2", self.ttt2),
                ("TCV", self.tcv),
            ] {
                add(&mut s, k, v);
            }
        }
        s
    }

    /// Instance parameters for the ngspice element line ("" when none).
    pub fn spice_instance(&self) -> String {
        let f = crate::export::num;
        let mut s = String::new();
        if self.mult != 1.0 {
            s.push_str(&format!(" M={}", f(self.mult)));
        }
        if let Some(t) = self.temp {
            s.push_str(&format!(" TEMP={}", f(t - super::CTOK)));
        } else if self.dtemp != 0.0 {
            s.push_str(&format!(" DTEMP={}", f(self.dtemp)));
        }
        s
    }

    /// Temperature-adjusted values, ngspice diotemp.c `DIOtempUpdate`.
    fn temp_update(&self, reltol: f64) -> DioT {
        let temp = self.temp_k();
        let tnom = self.tnom.unwrap_or(REFTEMP);
        let area_m = self.area * self.mult;
        let pj_m = self.pj * self.mult;
        let is = self.is.max(EPSMIN);
        let ns = self.ns.unwrap_or(1.0);
        let jsw = self.jsw.unwrap_or(0.0);
        let vt = KOQ * temp;
        let vte = self.n * vt;
        let vts = ns * vt;
        let vtt = self.ntun * vt;
        let vtr = self.nr * vt;
        let vtnom = KOQ * tnom;
        let dt = temp - tnom;
        let ln_tr = (temp / tnom).cr_ln();

        let factor = 1.0 + self.tm1 * dt + self.tm2 * dt * dt;
        let tgrad = self.m * factor;
        let tgradsw = self.mjsw * factor;

        let (egfet, egfet1) = if self.tlev == 0 || self.tlev == 1 {
            (1.16 - (7.02e-4 * temp * temp) / (temp + 1108.0), 1.16 - (7.02e-4 * tnom * tnom) / (tnom + 1108.0))
        } else {
            (self.eg - (self.gap1 * temp * temp) / (temp + self.gap2), self.eg - (self.gap1 * tnom * tnom) / (tnom + self.gap2))
        };
        let fact2 = temp / REFTEMP;
        let arg = -egfet / (2.0 * BOLTZ * temp) + 1.1150877 / (BOLTZ * (REFTEMP + REFTEMP));
        let pbfact = -2.0 * vt * (1.5 * fact2.cr_ln() + CHARGE * arg);
        let arg1 = -egfet1 / (BOLTZ * 2.0 * tnom) + 1.1150877 / (2.0 * BOLTZ * REFTEMP);
        let fact1 = tnom / REFTEMP;
        let pbfact1 = -2.0 * vtnom * (1.5 * fact1.cr_ln() + CHARGE * arg1);

        let jcap = self.cj0 * area_m;
        let jswcap = self.cjp * pj_m;
        let (mut tjctcap, mut tjctpot, mut tjctswcap, mut tjctswpot) = (0.0, 0.0, 0.0, 0.0);
        if self.tlevc == 0 {
            let pbo = (self.vj - pbfact1) / fact1;
            let gmaold = (self.vj - pbo) / pbo;
            tjctcap = jcap / (1.0 + tgrad * (400e-6 * (tnom - REFTEMP) - gmaold));
            tjctpot = pbfact + fact2 * pbo;
            let gmanew = (tjctpot - pbo) / pbo;
            tjctcap *= 1.0 + tgrad * (400e-6 * (temp - REFTEMP) - gmanew);

            let pbo_sw = (self.php - pbfact1) / fact1;
            let gmaswold = (self.php - pbo_sw) / pbo_sw;
            tjctswcap = jswcap / (1.0 + self.mjsw * (400e-6 * (tnom - REFTEMP) - gmaswold));
            tjctswpot = pbfact + fact2 * pbo_sw;
            let gmaswnew = (tjctswpot - pbo_sw) / pbo_sw;
            tjctswcap *= 1.0 + self.mjsw * (400e-6 * (temp - REFTEMP) - gmaswnew);
        } else if self.tlevc == 1 {
            tjctpot = self.vj - self.tpb * (temp - REFTEMP);
            tjctcap = jcap * (1.0 + self.cta * (temp - REFTEMP));
            tjctswpot = self.php - self.tphp * (temp - REFTEMP);
            tjctswcap = jswcap * (1.0 + self.ctp * (temp - REFTEMP));
        }

        // The junction potential falls with temperature (about -2 mV/K): a Schottky-like VJ of 0.35 V is below zero at 147 C.
        // ngspice then takes pow() of a negative base (NaN: "Timestep too small" in a transient), and the capacitance here
        // made DC sweeps E_SINGULAR. Keep it positive; `pot_raw` lets the checks say so.
        let pot_raw = tjctpot;
        const POT_MIN: f64 = 0.01;
        if self.tlevc == 0 || self.tlevc == 1 {
            tjctpot = tjctpot.max(POT_MIN);
            tjctswpot = tjctswpot.max(POT_MIN);
        }

        let eg = self.eg;
        let (tsat, tsatsw, ttun, ttunsw, trec);
        if self.tlev == 0 || self.tlev == 1 {
            let tr1 = temp / tnom - 1.0;
            tsat = is * area_m * (tr1 * eg / vte + self.xti / self.n * ln_tr).cr_exp();
            tsatsw = jsw * pj_m * (tr1 * eg / vts + self.xti / ns * ln_tr).cr_exp();
            let a = tr1 * self.keg * eg / vtt + self.xtitun / self.ntun * ln_tr;
            ttun = self.jtun.unwrap_or(0.0) * area_m * a.cr_exp();
            ttunsw = self.jtunsw.unwrap_or(0.0) * pj_m * a.cr_exp();
            trec = self.isr.unwrap_or(1e-14) * area_m * (tr1 * eg / vtr + self.xti / self.nr * ln_tr).cr_exp();
        } else {
            tsat = is * area_m * (egfet1 / (self.n * vtnom) - egfet / vte + self.xti / self.n * ln_tr).cr_exp();
            tsatsw = jsw * pj_m * (egfet1 / (ns * vtnom) - egfet / vts + self.xti / ns * ln_tr).cr_exp();
            let a = self.keg * egfet1 / (self.ntun * vtnom) - self.keg * egfet / vtt + self.xtitun / self.ntun * ln_tr;
            ttun = self.jtun.unwrap_or(0.0) * area_m * a.cr_exp();
            ttunsw = self.jtunsw.unwrap_or(0.0) * pj_m * a.cr_exp();
            trec = self.isr.unwrap_or(1e-14) * area_m * (egfet1 / (self.nr * vtnom) - egfet / vtr + self.xti / self.nr * ln_tr).cr_exp();
        }

        let xfc = (1.0 - self.fc).cr_ln();
        let xfcs = (1.0 - self.fcs).cr_ln();
        let tf1 = tjctpot * (1.0 - ((1.0 - tgrad) * xfc).cr_exp()) / (1.0 - tgrad);
        let tdepcap = self.fc * tjctpot;
        let tf1sw = tjctswpot * (1.0 - ((1.0 - tgradsw) * xfcs).cr_exp()) / (1.0 - tgradsw);
        let tdepswcap = self.fcs * tjctswpot;
        let total = tsat + tsatsw;
        let tvcrit = vte * (vte / (ROOT2 * total)).cr_ln();

        let tbv = self.bv.map(|bv| {
            let tbv0 = if self.tlev == 0 { bv - self.tcv * dt } else { bv * (1.0 - self.tcv * dt) };
            let cbv = self.mult * self.ibv;
            let nbv = self.nbv.unwrap_or(self.n);
            if cbv < total * tbv0 / vt {
                tbv0
            } else {
                let tol = reltol * cbv;
                let mut xbv = tbv0 - nbv * vt * (1.0 + cbv / total).cr_ln();
                for _ in 0..25 {
                    xbv = tbv0 - nbv * vt * (cbv / total + 1.0 - xbv / vt).cr_ln();
                    let xcbv = total * (((tbv0 - xbv) / (nbv * vt)).cr_exp() - 1.0 + xbv / vt);
                    if (xcbv - cbv).abs() <= tol {
                        break;
                    }
                }
                xbv
            }
        });

        let mut f = 1.0 + self.ttt1 * dt + self.ttt2 * dt * dt;
        if f < 1e-3 {
            f = 1e-3;
        }
        let ttt = self.tt * f;

        let gspr = if self.rs != 0.0 {
            let f = 1.0 + self.trs * dt + self.trs2 * dt * dt;
            (1.0 / self.rs) * area_m / f
        } else {
            0.0
        };

        DioT {
            vt,
            tsat,
            tsatsw,
            ttun,
            ttunsw,
            trec,
            tgrad,
            tjctcap,
            tjctpot,
            pot_raw,
            tjctswcap,
            tjctswpot,
            tf1,
            tdepcap,
            tf1sw,
            tdepswcap,
            tvcrit,
            tbv,
            ttt,
            gspr,
            tf2: ((1.0 + tgrad) * xfc).cr_exp(),
            tf3: 1.0 - self.fc * (1.0 + tgrad),
            tf2sw: ((1.0 + self.mjsw) * xfcs).cr_exp(),
            tf3sw: 1.0 - self.fcs * (1.0 + self.mjsw),
            ikf: self.ikf.map(|v| v * area_m),
            ikr: self.ikr.map(|v| v * area_m),
            ikp: self.ikp.map(|v| v * pj_m),
            reltol,
        }
    }
}

/// Temperature-adjusted instance values (ngspice DIOinstance `DIOt*`).
#[derive(Clone, Debug, Default)]
struct DioT {
    vt: f64,
    tsat: f64,
    tsatsw: f64,
    ttun: f64,
    ttunsw: f64,
    trec: f64,
    tgrad: f64,
    tjctcap: f64,
    tjctpot: f64,
    /// `tjctpot` before the floor (negative: the junction potential vanished at this temperature)
    pot_raw: f64,
    tjctswcap: f64,
    tjctswpot: f64,
    tf1: f64,
    tdepcap: f64,
    tf1sw: f64,
    tdepswcap: f64,
    tvcrit: f64,
    tbv: Option<f64>,
    ttt: f64,
    gspr: f64,
    tf2: f64,
    tf3: f64,
    tf2sw: f64,
    tf3sw: f64,
    ikf: Option<f64>,
    ikr: Option<f64>,
    ikp: Option<f64>,
    reltol: f64,
}

/// Knee-current limiting (dioload.c, IKF/IKR/IKP blocks).
#[inline]
fn knee_fwd(c: f64, g: f64, ik: f64) -> (f64, f64) {
    let s = (c / ik).sqrt();
    (c / (1.0 + s), ((1.0 + s) * g - c * g / (2.0 * s * ik)) / (1.0 + 2.0 * s + c / ik))
}
#[inline]
fn knee_rev(c: f64, g: f64, ik: f64) -> (f64, f64) {
    let s = (c / (-ik)).sqrt();
    (c / (1.0 + s), ((1.0 + s) * g + c * g / (2.0 * s * ik)) / (1.0 + 2.0 * s - c / ik))
}

impl DiodeModel {
    /// Junction current and conductance including gmin (dioload.c, "compute dc current").
    fn dc(&self, t: &DioT, vd: f64, gmin: f64) -> (f64, f64) {
        let vt = t.vt;
        let vte = self.n * vt;
        let vtesw = self.ns.unwrap_or(1.0) * vt;
        let vtebrk = self.nbv.unwrap_or(self.n) * vt;
        let vterec = self.nr * vt;
        let csat = t.tsat;
        let csatsw = t.tsatsw;
        let (mut cdsw, mut gdsw) = (0.0, 0.0);
        if self.jsw.is_some() && self.ns.is_some() {
            // sidewall with its own emission coefficient
            if vd >= -3.0 * vtesw {
                let evd = exp_c(vd / vtesw);
                cdsw = csatsw * (evd - 1.0);
                gdsw = csatsw * evd / vtesw;
            } else if t.tbv.is_none() || vd >= -t.tbv.unwrap() {
                let a = 3.0 * vtesw / (vd * E);
                let a = a * a * a;
                cdsw = -csatsw * (1.0 + a);
                gdsw = csatsw * 3.0 * a / vd;
            } else {
                let evrev = exp_c(-(t.tbv.unwrap() + vd) / vtebrk);
                cdsw = -csatsw * evrev;
                gdsw = csatsw * evrev / vtebrk;
            }
        }
        let sw_common = self.jsw.is_some() && self.ns.is_none();
        let gen_rec = |v: f64| -> (f64, f64) {
            // recombination generation factor t1^(m/2), t1 = (1 - v/VJ)^2 + 0.005, and its derivative
            // (m/2) t1^(m/2 - 1) * 2 (1 - v/VJ) (-1/VJ). ngspice's dioload.c leaves out the 1/VJ (OR1-4).
            let t1 = (1.0 - v / t.tjctpot).cr_powi(2) + 0.005;
            // t1^(m/2) and t1^(m/2 - 1) with one logarithm of t1: the same bits as two `cr_powf` calls
            let (p0, p1) = crate::math::powf2(t1, t.tgrad / 2.0, t.tgrad / 2.0 - 1.0);
            (p0, -t.tgrad * (1.0 - v / t.tjctpot) / t.tjctpot * p1)
        };
        let (mut cdb, mut gdb);
        if vd >= -3.0 * vte {
            let evd = exp_c(vd / vte);
            cdb = csat * (evd - 1.0);
            gdb = csat * evd / vte;
            if sw_common {
                cdsw = csatsw * (evd - 1.0);
                gdsw = csatsw * evd / vte;
            }
            if self.isr.is_some() {
                let evd_rec = exp_c(vd / vterec);
                let cdb_rec0 = t.trec * (evd_rec - 1.0);
                let gdb_rec0 = t.trec * evd_rec / vterec;
                let (gen_fac, gen_fac_vd) = gen_rec(vd);
                let cdb_rec = cdb_rec0 * gen_fac;
                // d (I0 f) = f dI0 + I0 df: ngspice's dioload.c multiplies the second term by f again (OR1-4)
                let gdb_rec = gdb_rec0 * gen_fac + cdb_rec0 * gen_fac_vd;
                cdb += cdb_rec;
                gdb += gdb_rec;
            }
        } else if t.tbv.is_none() || vd >= -t.tbv.unwrap() {
            let a = 3.0 * vte / (vd * E);
            let a = a * a * a;
            cdb = -csat * (1.0 + a);
            if self.isr.is_some() {
                let evd_rec = exp_c((-3.0 * vte) / vterec);
                let cdb_rec = t.trec * (evd_rec - 1.0);
                cdb += gen_rec(-3.0 * vte).0 * cdb_rec;
            }
            gdb = csat * 3.0 * a / vd;
            if sw_common {
                cdsw = -csatsw * (1.0 + a);
                gdsw = csatsw * 3.0 * a / vd;
            }
        } else {
            let tbv = t.tbv.unwrap();
            let evrev = exp_c(-(tbv + vd) / vtebrk);
            cdb = -csat * evrev;
            if self.isr.is_some() {
                let evd_rec = exp_c((-3.0 * vte) / vterec);
                let cdb_rec = t.trec * (evd_rec - 1.0);
                cdb += gen_rec(-3.0 * vte).0 * cdb_rec;
            }
            gdb = csat * evrev / vtebrk;
            if sw_common {
                // ngspice evaluates this with the sidewall voltage, which is 0 without RSW
                let evrev = exp_c(-tbv / vtebrk);
                cdsw = -csatsw * evrev;
                gdsw = csatsw * evrev / vtebrk;
            }
        }
        if self.jtunsw.is_some() || self.jtun.is_some() {
            let vtetun = self.ntun * vt;
            let evd = exp_c(-vd / vtetun);
            if self.jtunsw.is_some() {
                cdsw -= t.ttunsw * (evd - 1.0);
                gdsw += t.ttunsw * evd / vtetun;
            }
            if self.jtun.is_some() {
                cdb -= t.ttun * (evd - 1.0);
                gdb += t.ttun * evd / vtetun;
            }
        }
        if vd >= -3.0 * vte {
            if let Some(ik) = t.ikf {
                if cdb > 1.0e-18 {
                    (cdb, gdb) = knee_fwd(cdb, gdb, ik);
                }
            }
        } else if let Some(ik) = t.ikr {
            if cdb < -1.0e-18 {
                (cdb, gdb) = knee_rev(cdb, gdb, ik);
            }
        }
        if let Some(ik) = t.ikp {
            if cdsw > 1.0e-18 {
                (cdsw, gdsw) = knee_fwd(cdsw, gdsw, ik);
            }
        }
        (cdb + cdsw + gmin * vd, gdb + gdsw + gmin)
    }

    /// Junction charge and capacitance: diffusion (TT·cd) + depletion + sidewall (dioload.c).
    fn charge(&self, t: &DioT, vd: f64, cd: f64, gd: f64) -> (f64, f64) {
        let czero = t.tjctcap;
        let (qd, cdep) = if vd < t.tdepcap {
            let arg = 1.0 - vd / t.tjctpot;
            let sarg = (-t.tgrad * arg.cr_ln()).cr_exp();
            (t.tjctpot * czero * (1.0 - arg * sarg) / (1.0 - t.tgrad), czero * sarg)
        } else {
            let czof2 = czero / t.tf2;
            (
                czero * t.tf1 + czof2 * (t.tf3 * (vd - t.tdepcap) + (t.tgrad / (t.tjctpot + t.tjctpot)) * (vd * vd - t.tdepcap * t.tdepcap)),
                czof2 * (t.tf3 + t.tgrad * vd / t.tjctpot),
            )
        };
        let czsw = t.tjctswcap;
        let (qsw, csw) = if czsw == 0.0 {
            (0.0, 0.0)
        } else if vd < t.tdepswcap {
            let arg = 1.0 - vd / t.tjctswpot;
            let sarg = (-self.mjsw * arg.cr_ln()).cr_exp();
            (t.tjctswpot * czsw * (1.0 - arg * sarg) / (1.0 - self.mjsw), czsw * sarg)
        } else {
            let czof2 = czsw / t.tf2sw;
            (
                czsw * t.tf1sw + czof2 * (t.tf3sw * (vd - t.tdepswcap) + (self.mjsw / (t.tjctswpot + t.tjctswpot)) * (vd * vd - t.tdepswcap * t.tdepswcap)),
                czof2 * (t.tf3sw + self.mjsw * vd / t.tjctswpot),
            )
        };
        (t.ttt * cd + qd + qsw, t.ttt * gd + cdep + csw)
    }

    fn has_charge(&self) -> bool {
        self.cj0 != 0.0 || self.tt != 0.0 || self.cjp != 0.0
    }

    /// Soft reverse recovery on (ngspice: VP given non-zero and the temperature-adjusted TT non-zero).
    fn revrec(&self, t: &DioT) -> bool {
        self.vp != 0.0 && t.ttt != 0.0
    }
}

pub struct Diode {
    a: usize,
    k: usize,
    ap: usize,
    pub md: DiodeModel,
    t: DioT,
    gj: G2,
    gs: G2,
    st: usize,
    /// soft reverse recovery (VP): the node QP, its charge state and the matrix handles of its row and of the junction
    /// current it feeds back (`qp` 0 = off)
    qp: usize,
    st_qp: usize,
    h_qq: usize,
    h_qa: usize,
    h_qk: usize,
    h_aq: usize,
    h_kq: usize,
    jrr: G2,
    /// the QP voltage of the last load and the junction current's slope in it (the convergence test)
    vqp: f64,
    gq: f64,
    // last load
    vd: f64,
    cd: f64,
    gd: f64,
    led: bool,
    /// flicker noise KF, AF (noise analysis)
    kf: f64,
    af: f64,
}

impl Diode {
    pub fn new(p: &Part, led: bool) -> Diode {
        let md = DiodeModel::from_part(p, led);
        let (kf, af) = crate::noise::kf_af(p);
        Diode { kf, af, ..Diode::with_model(p.nets[0], p.nets[1], md, led) }
    }
    pub fn with_model(a: usize, k: usize, md: DiodeModel, led: bool) -> Diode {
        let t = md.temp_update(crate::num::conv_tol().0);
        Diode { a, k, ap: a, md, t, gj: G2::default(), gs: G2::default(), st: 0, qp: 0, st_qp: 0, h_qq: 0, h_qa: 0, h_qk: 0, h_aq: 0, h_kq: 0, jrr: G2::default(), vqp: 0.0, gq: 0.0, vd: 0.0, cd: 0.0, gd: 0.0, led, kf: 0.0, af: 1.0 }
    }
    /// The junction temperature in deg C (self-heating): the model's `temp`, with the temperature-adjusted values redone.
    pub(crate) fn set_temp_c(&mut self, tc: f64) {
        self.md.temp = Some(tc + super::CTOK);
        self.t = self.md.temp_update(crate::num::conv_tol().0);
    }
    pub(crate) fn set_nodes(&mut self, a: usize, k: usize) {
        self.a = a;
        self.k = k;
        self.ap = a;
    }
    fn current(&self, x: &[f64]) -> f64 {
        let vd = x[self.ap] - x[self.k];
        let cd = self.md.dc(&self.t, vd, 1e-12).0;
        if self.qp != 0 {
            // the reverse-recovery current (1 - VP) / TT * (TT / VP cd - vqp / VP)
            return cd + self.rr_gain() * (self.t.ttt / self.md.vp * cd - x[self.qp] / self.md.vp);
        }
        cd
    }
    /// ngspice DIOqpGain: (1 - VP) / TT
    fn rr_gain(&self) -> f64 {
        (1.0 - self.md.vp) / self.t.ttt
    }
    /// The breakdown knee depends on the solver reltol (DIOtemp uses CKTreltol).
    #[inline]
    fn refresh(&mut self) {
        let rt = crate::num::conv_tol().0;
        if rt != self.t.reltol && self.md.bv.is_some() {
            self.t = self.md.temp_update(rt);
        }
    }
}

impl Device for Diode {
    fn setup(&mut self, s: &mut Setup) {
        if self.md.rs != 0.0 {
            self.ap = s.internal("anode'");
            self.gs = G2::new(s, self.a, self.ap);
        } else {
            self.ap = self.a;
        }
        self.gj = G2::new(s, self.ap, self.k);
        self.st = s.state_charge();
        self.qp = 0;
        if self.md.revrec(&self.t) {
            self.qp = s.internal("qp");
            self.st_qp = s.state_charge();
            self.h_qq = s.entry(self.qp, self.qp);
            self.h_qa = s.entry(self.qp, self.ap);
            self.h_qk = s.entry(self.qp, self.k);
            self.h_aq = s.entry(self.ap, self.qp);
            self.h_kq = s.entry(self.k, self.qp);
            self.jrr = G2::new(s, self.ap, self.k);
        }
    }
    fn load(&mut self, cx: &mut LoadCtx) {
        self.refresh();
        let t = &self.t;
        let vte = self.md.n * t.vt;
        let vtebrk = self.md.nbv.unwrap_or(self.md.n) * t.vt;
        let mut vd = cx.x[self.ap] - cx.x[self.k];
        if cx.pred {
            // first iteration of a time point: limit against the accepted point (ngspice MODEINITPRED)
            self.vd = vd;
        }
        if cx.init {
            vd = t.tvcrit;
        } else if let Some(bv) = t.tbv.filter(|&bv| vd < (0.0f64).min(-bv + 10.0 * vtebrk)) {
            let (vt2, lim) = pnjlim(-(vd + bv), -(self.vd + bv), vtebrk, t.tvcrit);
            vd = -(vt2 + bv);
            cx.noncon |= lim;
        } else {
            let (v2, lim) = pnjlim(vd, self.vd, vte, t.tvcrit);
            vd = v2;
            cx.noncon |= lim;
        }
        let (mut cd, mut gd) = self.md.dc(t, vd, cx.gmin);
        let (cdj, gdj) = (cd, gd);
        let mut rr = (0.0, 0.0);
        if self.md.has_charge() {
            // with soft reverse recovery the diffusion charge is the QP node's, not the junction's
            let (q, c) = if self.qp != 0 { self.md.charge(t, vd, 0.0, 0.0) } else { self.md.charge(t, vd, cd, gd) };
            let (cq, ag0) = cx.integrate(self.st, q);
            gd += ag0 * c;
            cd += cq;
        } else {
            cx.integrate(self.st, 0.0);
        }
        if self.qp != 0 {
            // ngspice 47 soft reverse recovery (dioload.c, VP): the node QP carries TT * cd in DC and follows it with the
            // time constant VP TT,  vqp / VP + d(TT vqp)/dt = TT / VP * cd(vd),  and the junction carries
            // (1 - VP) / TT * (TT / VP * cd - vqp / VP) more. Checked against ngspice 47 (AC at zero bias, a reverse
            // recovery transient, the QP voltage it reports as D#QP).
            let (tt, vp) = (t.ttt, self.md.vp);
            let (fac, grr, gain) = (tt / vp, 1.0 / vp, self.rr_gain());
            let vqp = cx.x[self.qp];
            let (iq, ag0) = cx.integrate(self.st_qp, tt * vqp);
            // QP row: f = grr vqp + iq - fac cd(vd), linearised
            let f = grr * vqp + iq - fac * cdj;
            let jq = grr + ag0 * tt;
            cx.m[self.h_qq] += jq;
            cx.m[self.h_qa] -= fac * gdj;
            cx.m[self.h_qk] += fac * gdj;
            cx.rhs[self.qp] -= f - jq * vqp + fac * gdj * vd;
            // the junction's reverse-recovery current from ap to k; none at a DC point, where it is (1 - VP) / TT times the
            // QP row's own residual (stamped, its slope (1 - VP) / (TT VP^2) in vqp, 6e7 S at VP 0.1, stiffens the solve
            // for nothing)
            let dc = cx.mode == crate::engine::Mode::Dc;
            let irr = if dc { 0.0 } else { gain * (fac * cdj - grr * vqp) };
            let (g1, g2) = if dc { (0.0, 0.0) } else { (gain * fac * gdj, -gain * grr) };
            if !dc {
                self.jrr.conductance(cx, g1);
                cx.m[self.h_aq] += g2;
                cx.m[self.h_kq] -= g2;
                self.jrr.current(cx, irr - g1 * vd - g2 * vqp);
            }
            // (stamped here: the junction's own stamp below stays the junction's; the convergence test sees the sum)
            rr = (irr, g1);
            self.vqp = vqp;
            self.gq = g2;
        }
        self.vd = vd;
        self.cd = cd + rr.0;
        self.gd = gd + rr.1;
        if self.md.rs != 0.0 {
            self.gs.conductance(cx, self.t.gspr);
        }
        self.gj.conductance(cx, gd);
        self.gj.current(cx, cd - gd * vd);
    }
    fn noise(&self, x: &[f64], out: &mut Vec<crate::noise::NoiseSrc>) {
        // ngspice dionoi.c: RS thermal, junction shot 2q|Id| and flicker KF |Id|^AF / f (Id with its gmin share)
        use crate::noise::NoiseSrc;
        let temp = self.t.vt / super::KOQ;
        if self.md.rs != 0.0 && self.ap != self.a {
            out.push(NoiseSrc::thermal("rs", self.a, self.ap, self.t.gspr, temp));
        }
        let (cd, _) = self.md.dc(&self.t, x[self.ap] - x[self.k], 1e-12);
        out.push(NoiseSrc::shot("shot", self.ap, self.k, cd));
        out.push(NoiseSrc::flicker("flicker", self.ap, self.k, self.kf, self.af, cd));
    }
    fn converged(&self, x: &[f64]) -> bool {
        // ngspice DIOconvTest
        let vd = x[self.ap] - x[self.k];
        let mut cdhat = self.cd + self.gd * (vd - self.vd);
        if self.qp != 0 {
            // the QP node is a charge in volts (TT cd, 1e-7 V at 60 mA): a move within VNTOL of the node test still moves
            // the reverse-recovery current by up to (1 - VP) / (TT VP) x 1 uV, so the current test takes it in
            cdhat += self.gq * (x[self.qp] - self.vqp);
        }
        let (rt, at) = crate::num::conv_tol();
        let tol = rt * cdhat.abs().max(self.cd.abs()) + at;
        (cdhat - self.cd).abs() <= tol
    }
    fn pin_currents(&self, x: &[f64], st: &States, out: &mut [f64]) {
        let i = self.current(x) + st.cq(self.st);
        out[0] = i;
        out[1] = -i;
    }
    fn ui_state(&self, x: &[f64]) -> f64 {
        if self.led {
            (self.current(x) / 0.02).clamp(0.0, 1.0)
        } else {
            0.0
        }
    }
    fn set_temp(&mut self, tc: f64) -> bool {
        self.set_temp_c(tc);
        true
    }
    fn update(&mut self, p: &Part) -> Result<bool, Diag> {
        let md = DiodeModel::from_part(p, self.led);
        let t = md.temp_update(crate::num::conv_tol().0);
        if (md.rs != 0.0) != (self.md.rs != 0.0) || md.revrec(&t) != (self.qp != 0) {
            return Ok(false);
        }
        self.t = t;
        self.md = md;
        Ok(true)
    }
    /// A junction keeps its voltage when a charge parameter (cj0, tt, ...) is edited: the stored charge moves by what
    /// the new model holds at the present voltage minus what the old one held.
    fn keep_on_update(&self, old: &Part, _new: &Part, x: &[f64]) -> Vec<Keep> {
        let vd = x[self.ap] - x[self.k];
        let om = DiodeModel::from_part(old, self.led);
        let ot = om.temp_update(crate::num::conv_tol().0);
        let q = |md: &DiodeModel, t: &DioT| {
            if !md.has_charge() {
                return 0.0;
            }
            let (cd, gd) = md.dc(t, vd, 1e-12);
            md.charge(t, vd, cd, gd).0
        };
        let d = q(&self.md, &self.t) - q(&om, &ot);
        if d != 0.0 && d.is_finite() { vec![Keep::Shift(self.st, d)] } else { Vec::new() }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// OR1-4: with ISR the recombination current is I0 (exp(v / (NR vt)) - 1) ((1 - v/VJ)^2 + 0.005)^(M/2); its
    /// conductance is now the derivative (central differences). Before 1.0.0 the derivative of the generation factor
    /// lacked 1/VJ and was multiplied by the factor twice (0.26 % of the diode's conductance at 0.2 V for this card).
    #[test]
    fn isr_conductance_is_the_derivative_of_the_current() {
        let p: serde_json::Map<String, serde_json::Value> = serde_json::from_str(r#"{"is":1e-14,"n":1.0,"isr":1e-9,"nr":2.0,"m":0.5,"vj":0.7,"cjo":1e-12}"#).unwrap();
        let part = Part { id: "D1".into(), kind: "diode".into(), variant: None, pins: vec![], nets: vec![1, 0], p };
        let md = DiodeModel::from_part(&part, false);
        let t = md.temp_update(1e-3);
        let mut worst: f64 = 0.0;
        let mut at = 0.0;
        for i in 0..80 {
            let v = -0.07 + i as f64 * 0.01; // forward branch (above -3 N vt), through VJ
            let h = 1e-7;
            let fd = (md.dc(&t, v + h, 0.0).0 - md.dc(&t, v - h, 0.0).0) / (2.0 * h);
            let g = md.dc(&t, v, 0.0).1;
            let e = (g - fd).abs() / fd.abs().max(g.abs());
            if e > worst {
                worst = e;
                at = v;
            }
        }
        eprintln!("diode ISR: largest |g - FD| / g {worst:e} at {at} V");
        assert!(worst < 1e-6, "diode ISR conductance off by {worst:e} at {at} V");
    }
}

impl Diode {
    /// The Faust export's view of this diode (`export_faust::dk`).
    pub fn dk(&self) -> super::DiodeDk {
        let md = &self.md;
        let t = &self.t;
        let sw_common = md.jsw.is_some() && md.ns.is_none();
        let mut ignored = Vec::new();
        if md.isr.is_some() {
            ignored.push("ISR");
        }
        if md.ikf.is_some() || md.ikr.is_some() || md.ikp.is_some() {
            ignored.push("IKF/IKR/IKP");
        }
        if md.jtun.is_some() || md.jtunsw.is_some() {
            ignored.push("JTUN");
        }
        if md.jsw.is_some() && md.ns.is_some() {
            ignored.push("NS");
        }
        if md.revrec(t) {
            ignored.push("VP");
        }
        super::DiodeDk {
            a: self.a,
            k: self.k,
            is: t.tsat + if sw_common { t.tsatsw } else { 0.0 },
            vte: md.n * t.vt,
            bv: t.tbv,
            vtebrk: md.nbv.unwrap_or(md.n) * t.vt,
            rs: if t.gspr > 0.0 { 1.0 / t.gspr } else { 0.0 },
            ignored,
        }
    }
    /// The junction capacitance (depletion and diffusion) at junction voltage `vd`, as the engine computes it.
    pub fn dk_cap(&self, vd: f64) -> f64 {
        if !self.md.has_charge() {
            return 0.0;
        }
        let (cd, gd) = self.md.dc(&self.t, vd, 1e-12);
        self.md.charge(&self.t, vd, cd, gd).1
    }
}
