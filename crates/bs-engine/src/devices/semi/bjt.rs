//! Bipolar transistor, ngspice Gummel-Poon (src/spicelib/devices/bjt:
//! bjtsetup.c defaults, bjttemp.c `BJTtemp`, bjtload.c `BJTload`,
//! bjtconv.c `BJTconvTest`; BSD-3, Copyright 1990 Regents of the University
//! of California, T. Quarles; later ngspice modifications).
//!
//! Implemented: IS, BF/NF/VAF/IKF/NKF/ISE/NE, BR/NR/VAR/IKR/ISC/NC (ISE/ISC
//! above 1e-4 as IS multipliers like SPICE2), RB/IRB/RBM, RE, RC, CJE/VJE/MJE,
//! TF/XTF/VTF/ITF, CJC/VJC/MJC/XCJC (split B-C charge on the external base),
//! TR, CJS/VJS/MJS (substrate to ground, vertical NPN on the collector,
//! lateral PNP on the base, SUBS), ISS/NS, FC, IBE/IBC, the temperature model
//! (TLEV 0/1/3, TLEVC 0/1, EG/XTI/XTB and every T* coefficient), AREA /
//! AREAB / AREAC, instance multiplier `mult`, TNOM, TEMP/DTEMP, and Kull's
//! quasi-saturation (RCO/VO/GAMMA/QCO, QUASIMOD/VG/CN/D) with its extra
//! collector node.
//! Not implemented (the model mapper keeps such cards approximate): excess
//! phase PTF (needs the previous step size, and its AC form is not a G + jwC
//! linearisation), self-heating (RTH0).

use crate::math::CrMath as _;
use super::{exp_c, Pr, BOLTZ, CHARGE, CTOK, E, KOQ, REFTEMP, ROOT2};
use crate::circuit::Part;
use crate::device::Device;
use crate::diag::Diag;
use crate::engine::{LoadCtx, Setup, States};
use crate::num::pnjlim;

const VCRIT_DISABLED: f64 = 50.0;

#[derive(Clone, Debug)]
pub struct BjtModel {
    pub pnp: bool,
    /// vertical (true) / lateral substrate (ngspice SUBS 1 / -1)
    pub vertical: bool,
    pub is: f64,
    pub ibe: Option<f64>,
    pub ibc: Option<f64>,
    pub bf: f64,
    pub nf: f64,
    pub vaf: Option<f64>,
    pub ikf: Option<f64>,
    pub nkf: Option<f64>,
    pub ise: f64,
    pub ne: f64,
    pub br: f64,
    pub nr: f64,
    pub var: Option<f64>,
    pub ikr: Option<f64>,
    pub isc: f64,
    pub nc: f64,
    pub rb: f64,
    pub irb: f64,
    pub rbm: Option<f64>,
    pub re: f64,
    pub rc: f64,
    pub cje: f64,
    pub vje: f64,
    pub mje: f64,
    pub tf: f64,
    pub xtf: f64,
    pub vtf: Option<f64>,
    pub itf: f64,
    pub ptf: f64,
    pub cjc: f64,
    pub vjc: f64,
    pub mjc: f64,
    pub xcjc: f64,
    pub tr: f64,
    pub cjs: f64,
    pub vjs: f64,
    pub mjs: f64,
    pub xtb: f64,
    pub eg: f64,
    pub xti: f64,
    pub fc: f64,
    pub iss: Option<f64>,
    pub ns: f64,
    pub tlev: i32,
    pub tlevc: i32,
    /// Kull quasi-saturation (RCO given enables it)
    pub rco: Option<f64>,
    pub vo: f64,
    pub gamma: f64,
    pub qco: f64,
    pub quasimod: i32,
    pub vg: f64,
    pub cn: f64,
    pub d: f64,
    /// temperature coefficients by ngspice name (tbf1, tbf2, ..., tiss2)
    pub tc: Vec<(&'static str, f64)>,
    pub area: f64,
    pub areab: Option<f64>,
    pub areac: Option<f64>,
    pub mult: f64,
    pub tnom: Option<f64>,
    pub temp: Option<f64>,
    pub dtemp: f64,
}

/// Temperature coefficients (bjt.c names), all default 0.
const TCOEF: &[&str] = &[
    "tbf1", "tbf2", "tbr1", "tbr2", "tikf1", "tikf2", "tikr1", "tikr2", "tirb1", "tirb2", "tnc1", "tnc2", "tne1", "tne2", "tnf1", "tnf2", "tnr1", "tnr2", "trb1", "trb2", "trc1", "trc2", "tre1",
    "tre2", "trm1", "trm2", "tvaf1", "tvaf2", "tvar1", "tvar2", "ctc", "cte", "cts", "tvjc", "tvje", "tvjs", "titf1", "titf2", "ttf1", "ttf2", "ttr1", "ttr2", "tmje1", "tmje2", "tmjc1",
    "tmjc2", "tmjs1", "tmjs2", "tns1", "tns2", "tis1", "tis2", "tise1", "tise2", "tisc1", "tisc2", "tiss1", "tiss2",
];

impl BjtModel {
    /// RB with a bias-dependent part: RBM different from RB (rbb falls from RB to RBM with qb, or with the base current
    /// when IRB is given), or temperature coefficients that make RB and RBM differ away from the nominal temperature.
    /// Such a base resistance has two more matrix entries. With RBM = RB (or not given) and no coefficients rbb is RB
    /// at every bias and temperature, IRB or not, and the matrix stays as before.
    fn bias_dependent_rb(&self) -> bool {
        self.rb != 0.0 && (self.rbm.is_some_and(|m| m != self.rb) || ["trb1", "trb2", "trm1", "trm2"].iter().any(|k| self.given(k)))
    }
    pub fn from_part(p: &Part) -> BjtModel {
        let r = Pr::new(p);
        let pnp = p.kind == "pnp";
        let subs = r.get(&["subs"]).map(|s| s as i32);
        let vertical = match subs {
            Some(1) => true,
            Some(-1) => false,
            _ => !pnp,
        };
        let mut tc = Vec::new();
        for k in TCOEF {
            let alias: &[&str] = match *k {
                "trb1" => &["trb1", "trb"],
                "trc1" => &["trc1", "trc"],
                "tre1" => &["tre1", "tre"],
                _ => &[],
            };
            let v = if alias.is_empty() { r.get(&[k]) } else { r.get(alias) };
            if let Some(v) = v {
                tc.push((*k, v));
            }
        }
        let pos = |v: Option<f64>| v.filter(|x| x.is_finite() && *x != 0.0 && x.abs() < 1e30);
        let is = r.or(&["is"], 1e-14);
        BjtModel {
            pnp,
            vertical,
            is: if is <= 0.0 { 1e-16 } else { is },
            ibe: r.get(&["ibe"]),
            ibc: r.get(&["ibc"]),
            bf: r.or(&["bf"], 100.0),
            nf: r.or(&["nf"], 1.0),
            vaf: pos(r.get(&["vaf", "va"])),
            ikf: pos(r.get(&["ikf", "ik"])),
            nkf: r.get(&["nkf", "nk"]).map(|v| v.min(1.0)),
            ise: r.or(&["ise", "c2"], 0.0),
            ne: r.or(&["ne"], 1.5),
            br: r.or(&["br"], 1.0),
            nr: r.or(&["nr"], 1.0),
            var: pos(r.get(&["var", "vb"])),
            ikr: pos(r.get(&["ikr"])),
            isc: r.or(&["isc", "c4"], 0.0),
            nc: r.or(&["nc"], 2.0),
            rb: r.or(&["rb"], 0.0),
            irb: r.or(&["irb"], 0.0),
            rbm: r.get(&["rbm"]),
            re: r.or(&["re"], 0.0),
            rc: r.or(&["rc"], 0.0),
            cje: r.or(&["cje"], 0.0),
            vje: r.or(&["vje", "pe"], 0.75),
            mje: r.or(&["mje", "me"], 0.33),
            tf: r.or(&["tf"], 0.0),
            xtf: r.or(&["xtf"], 0.0),
            vtf: r.get(&["vtf"]),
            itf: r.or(&["itf"], 0.0),
            ptf: r.or(&["ptf"], 0.0),
            cjc: r.or(&["cjc"], 0.0),
            vjc: r.or(&["vjc", "pc"], 0.75),
            mjc: r.or(&["mjc", "mc"], 0.33),
            xcjc: r.or(&["xcjc"], 1.0).clamp(0.0, 1.0),
            tr: r.or(&["tr"], 0.0),
            cjs: r.or(&["cjs", "csub", "ccs"], 0.0),
            vjs: r.or(&["vjs", "ps"], 0.75),
            mjs: r.or(&["mjs", "ms"], 0.0),
            xtb: r.or(&["xtb"], 0.0),
            eg: r.or(&["eg"], 1.11),
            xti: r.or(&["xti"], 3.0),
            fc: r.or(&["fc"], 0.5).min(0.9999),
            iss: r.get(&["iss"]),
            ns: r.or(&["ns"], 1.0),
            tlev: match r.or(&["tlev"], 0.0) as i32 {
                t @ (0 | 1 | 3) => t,
                _ => 0,
            },
            tlevc: match r.or(&["tlevc"], 0.0) as i32 {
                1 => 1,
                _ => 0,
            },
            rco: r.get(&["rco"]).map(|v| v.max(0.01)),
            vo: r.or(&["vo"], 10.0),
            gamma: r.or(&["gamma"], 1.0e-11),
            qco: r.or(&["qco"], 0.0),
            quasimod: r.or(&["quasimod"], 0.0) as i32,
            vg: r.or(&["vg"], 1.206),
            cn: r.or(&["cn"], if pnp { 2.2 } else { 2.42 }),
            d: r.or(&["d"], if pnp { 0.52 } else { 0.87 }),
            tc,
            area: r.or(&["area"], 1.0),
            areab: r.get(&["areab"]),
            areac: r.get(&["areac"]),
            mult: r.or(&["mult"], 1.0),
            tnom: r.get(&["tnom", "tref"]).map(|t| t + CTOK),
            temp: r.get(&["temp"]).map(|t| t + CTOK),
            dtemp: r.or(&["dtemp"], 0.0),
        }
    }

    fn c(&self, k: &str) -> f64 {
        self.tc.iter().find(|(n, _)| *n == k).map(|x| x.1).unwrap_or(0.0)
    }
    fn given(&self, k: &str) -> bool {
        self.tc.iter().any(|(n, _)| *n == k)
    }

    /// ngspice `.model` parameters (every value that changes the result explicit).
    pub fn spice_params(&self) -> String {
        let f = crate::export::num;
        let mut s = String::new();
        let mut add = |k: &str, v: f64| s.push_str(&format!(" {k}={}", f(v)));
        add("IS", self.is);
        add("BF", self.bf);
        add("NF", self.nf);
        add("BR", self.br);
        add("NR", self.nr);
        add("ISE", self.ise);
        add("NE", self.ne);
        add("ISC", self.isc);
        add("NC", self.nc);
        add("RB", self.rb);
        add("IRB", self.irb);
        add("RE", self.re);
        add("RC", self.rc);
        add("CJE", self.cje);
        add("VJE", self.vje);
        add("MJE", self.mje);
        add("TF", self.tf);
        add("XTF", self.xtf);
        add("ITF", self.itf);
        add("PTF", self.ptf);
        add("CJC", self.cjc);
        add("VJC", self.vjc);
        add("MJC", self.mjc);
        add("XCJC", self.xcjc);
        add("TR", self.tr);
        add("CJS", self.cjs);
        add("VJS", self.vjs);
        add("MJS", self.mjs);
        add("FC", self.fc);
        add("NS", self.ns);
        for (k, v) in [("VAF", self.vaf), ("IKF", self.ikf), ("NKF", self.nkf), ("VAR", self.var), ("IKR", self.ikr), ("RBM", self.rbm), ("VTF", self.vtf), ("ISS", self.iss), ("IBE", self.ibe), ("IBC", self.ibc)] {
            if let Some(v) = v {
                add(k, v);
            }
        }
        if let Some(r) = self.rco {
            add("RCO", r);
            add("VO", self.vo);
            add("GAMMA", self.gamma);
            add("QCO", self.qco);
            if self.quasimod != 0 {
                add("VG", self.vg);
                add("CN", self.cn);
                add("D", self.d);
            }
        }
        if self.vertical != !self.pnp {
            add("SUBS", if self.vertical { 1.0 } else { -1.0 });
        }
        let non_nom = self.tnom.is_some() || self.temp.is_some() || self.dtemp != 0.0;
        if non_nom {
            if let Some(t) = self.tnom {
                add("TNOM", t - CTOK);
            }
            add("XTB", self.xtb);
            add("EG", self.eg);
            add("XTI", self.xti);
            for (k, v) in &self.tc {
                add(k, *v);
            }
        }
        if non_nom {
            s.push_str(&format!(" TLEV={} TLEVC={}", self.tlev, self.tlevc));
        }
        if self.rco.is_some() && self.quasimod != 0 {
            s.push_str(&format!(" QUASIMOD={}", self.quasimod));
        }
        s.trim_start().to_string()
    }

    pub fn spice_instance(&self) -> String {
        let f = crate::export::num;
        let mut s = String::new();
        if self.area != 1.0 {
            s.push_str(&format!(" AREA={}", f(self.area)));
        }
        if let Some(a) = self.areab {
            s.push_str(&format!(" AREAB={}", f(a)));
        }
        if let Some(a) = self.areac {
            s.push_str(&format!(" AREAC={}", f(a)));
        }
        if self.mult != 1.0 {
            s.push_str(&format!(" M={}", f(self.mult)));
        }
        if let Some(t) = self.temp {
            s.push_str(&format!(" TEMP={}", f(t - CTOK)));
        } else if self.dtemp != 0.0 {
            s.push_str(&format!(" DTEMP={}", f(self.dtemp)));
        }
        s
    }

    /// ngspice bjttemp.c `BJTtemp`.
    fn temp_update(&self) -> BjtT {
        let temp = self.temp.unwrap_or(REFTEMP + self.dtemp);
        let tnom = self.tnom.unwrap_or(REFTEMP);
        let area = self.area;
        let areab = self.areab.unwrap_or(area);
        let areac = self.areac.unwrap_or(area);
        let c = |k: &str| self.c(k);
        let poly = |k1: &str, k2: &str, dt: f64| 1.0 + c(k1) * dt + c(k2) * dt * dt;
        let mut leak_be = self.ise;
        if leak_be > 1e-4 {
            leak_be *= self.is;
        }
        let mut leak_bc = self.isc;
        if leak_bc > 1e-4 {
            leak_bc *= self.is;
        }
        let vtnom = KOQ * tnom;
        let fact1 = tnom / REFTEMP;
        let rbm = self.rbm.unwrap_or(self.rb);
        let ovtf = match self.vtf {
            Some(v) if v != 0.0 => 1.0 / (v * 1.44),
            _ => 0.0,
        };
        let xfc = (1.0 - self.fc).cr_ln();
        let dt = temp - tnom;
        let inv = |v: Option<f64>, k1, k2| v.map(|v| 1.0 / (v * poly(k1, k2, dt))).unwrap_or(0.0);
        let tinv_vaf = inv(self.vaf, "tvaf1", "tvaf2");
        let tinv_ikf = inv(self.ikf, "tikf1", "tikf2") / area;
        let tinv_var = inv(self.var, "tvar1", "tvar2");
        let tinv_ikr = inv(self.ikr, "tikr1", "tikr2") / area;
        let gcol = if self.rc != 0.0 { 1.0 / (self.rc * poly("trc1", "trc2", dt)) * area } else { 0.0 };
        let gemit = if self.re != 0.0 { 1.0 / (self.re * poly("tre1", "tre2", dt)) * area } else { 0.0 };
        let trb = self.rb * poly("trb1", "trb2", dt) / area;
        let trbm = rbm * poly("trm1", "trm2", dt) / area;
        let tirb = self.irb * poly("tirb1", "tirb2", dt) * area;
        let tnf = self.nf * poly("tnf1", "tnf2", dt);
        let tnr = self.nr * poly("tnr1", "tnr2", dt);
        let tne = self.ne * poly("tne1", "tne2", dt);
        let tnc = self.nc * poly("tnc1", "tnc2", dt);
        let titf = self.itf * poly("titf1", "titf2", dt) * area;
        let ttf = self.tf * poly("ttf1", "ttf2", dt);
        let ttr = self.tr * poly("ttr1", "ttr2", dt);
        let tmje = (self.mje * poly("tmje1", "tmje2", dt)).min(0.999);
        let tmjc = (self.mjc * poly("tmjc1", "tmjc2", dt)).min(0.999);
        let tmjs = (self.mjs * poly("tmjs1", "tmjs2", dt)).min(0.999);
        let tns = self.ns * poly("tns1", "tns2", dt);

        let vt = temp * KOQ;
        let fact2 = temp / REFTEMP;
        let egfet = 1.16 - (7.02e-4 * temp * temp) / (temp + 1108.0);
        let arg = -egfet / (2.0 * BOLTZ * temp) + 1.1150877 / (BOLTZ * (REFTEMP + REFTEMP));
        let pbfact = -2.0 * vt * (1.5 * fact2.cr_ln() + CHARGE * arg);
        let egfet1 = 1.16 - (7.02e-4 * tnom * tnom) / (tnom + 1108.0);
        let arg1 = -egfet1 / (2.0 * BOLTZ * tnom) + 1.1150877 / (BOLTZ * (REFTEMP + REFTEMP));
        let pbfact1 = -2.0 * vtnom * (1.5 * fact1.cr_ln() + CHARGE * arg1);

        let ratlog = (temp / tnom).cr_ln();
        let ratio1 = temp / tnom - 1.0;
        let factlog = ratio1 * self.eg / vt + self.xti * ratlog;
        let both = self.ibe.is_some() && self.ibc.is_some();
        let (mut tsat, mut be_tsat, mut bc_tsat, mut tsub) = (0.0, 0.0, 0.0, 0.0);
        if self.tlev == 0 || self.tlev == 1 {
            tsat = area * self.is * factlog.cr_exp();
            be_tsat = if both { area * self.ibe.unwrap() * (factlog / self.nf).cr_exp() } else { tsat };
            // ngspice-47 (the verification reference) keeps the emitter area in the B-C
            // saturation current before the AREAB/AREAC factor
            bc_tsat = if both { self.ibc.unwrap() * (factlog / self.nr).cr_exp() } else { tsat };
            if let Some(iss) = self.iss {
                tsub = iss * (factlog / self.ns).cr_exp();
            }
        } else if self.tlev == 3 {
            let e = poly("tis1", "tis2", dt);
            tsat = area * self.is.cr_powf(e);
            be_tsat = if both { area * self.ibe.unwrap().cr_powf(e) } else { tsat };
            bc_tsat = if both { self.ibc.unwrap().cr_powf(e) } else { tsat };
            if let Some(iss) = self.iss {
                tsub = iss.cr_powf(poly("tiss1", "tiss2", dt));
            }
        }
        bc_tsat *= if self.vertical { areab } else { areac };
        if self.iss.is_some() {
            tsub *= if both {
                if self.vertical {
                    areac
                } else {
                    areab
                }
            } else {
                area
            };
        }

        let mut bfactor = 1.0;
        if self.tlev == 0 {
            bfactor = (ratlog * self.xtb).cr_exp();
        } else if self.tlev == 1 {
            bfactor = 1.0 + self.xtb * dt;
        }
        let tbf = if self.given("tbf1") || self.given("tbf2") { self.bf * poly("tbf1", "tbf2", dt) } else { self.bf * bfactor };
        let tbr = if self.given("tbr1") || self.given("tbr2") { self.br * poly("tbr1", "tbr2", dt) } else { self.br * bfactor };
        let (mut tbe_leak, mut tbc_leak) = (0.0, 0.0);
        if self.tlev == 0 || self.tlev == 1 {
            tbe_leak = area * leak_be * (factlog / self.ne).cr_exp() / bfactor;
            tbc_leak = leak_bc * (factlog / self.nc).cr_exp() / bfactor;
        } else if self.tlev == 3 {
            tbe_leak = area * leak_be.cr_powf(poly("tise1", "tise2", dt));
            tbc_leak = leak_bc.cr_powf(poly("tisc1", "tisc2", dt));
        }
        tbc_leak *= if self.vertical { areab } else { areac };

        let jt = |cj: f64, pb: f64, mj: f64, ct: &str, tv: &str| -> (f64, f64) {
            if self.tlevc == 0 {
                let pbo = (pb - pbfact1) / fact1;
                let gmaold = (pb - pbo) / pbo;
                let mut cap = cj / (1.0 + mj * (4e-4 * (tnom - REFTEMP) - gmaold));
                let pot = fact2 * pbo + pbfact;
                let gmanew = (pot - pbo) / pbo;
                cap *= 1.0 + mj * (4e-4 * (temp - REFTEMP) - gmanew);
                (cap, pot)
            } else {
                (cj * (1.0 + c(ct) * dt), pb - c(tv) * dt)
            }
        };
        let (mut tbecap, tbepot) = jt(self.cje, self.vje, tmje, "cte", "tvje");
        tbecap *= area;
        let (mut tbccap, tbcpot) = jt(self.cjc, self.vjc, tmjc, "ctc", "tvjc");
        tbccap *= if self.vertical { areab } else { areac };
        let (mut tsubcap, tsubpot) = jt(self.cjs, self.vjs, tmjs, "cts", "tvjs");
        tsubcap *= if self.vertical { areac } else { areab };

        let (trci, tvo, tepi) = match self.rco {
            Some(rco) if self.quasimod == 1 => {
                let rt = temp / tnom;
                (rco * rt.cr_powf(self.cn), self.vo * rt.cr_powf(self.d), self.gamma * rt.cr_powf(self.xti) * (-self.vg * (1.0 - rt) / vt).cr_exp())
            }
            Some(rco) => (rco, self.vo, self.gamma),
            None => (0.0, 0.0, 0.0),
        };
        BjtT {
            trci,
            tvo,
            tepi,
            vt,
            tsat,
            be_tsat,
            bc_tsat,
            tsub,
            tbe_leak,
            tbc_leak,
            tbf,
            tbr,
            tnf,
            tnr,
            tne,
            tnc,
            tns,
            tinv_vaf,
            tinv_ikf,
            tinv_var,
            tinv_ikr,
            gcol,
            gemit,
            trb,
            trbm,
            tirb,
            titf,
            ttf,
            ttr,
            ovtf,
            tmje,
            tmjc,
            tmjs,
            tbecap,
            tbepot,
            tbccap,
            tbcpot,
            tsubcap,
            tsubpot,
            tdepcap: self.fc * tbepot,
            tf1: tbepot * (1.0 - ((1.0 - tmje) * xfc).cr_exp()) / (1.0 - tmje),
            tf4: self.fc * tbcpot,
            tf5: tbcpot * (1.0 - ((1.0 - tmjc) * xfc).cr_exp()) / (1.0 - tmjc),
            tvcrit: vt * (vt / (ROOT2 * tsat)).cr_ln(),
            tsubvcrit: if self.iss.is_some() { vt * (vt / (ROOT2 * tsub)).cr_ln() } else { VCRIT_DISABLED },
            tf2: ((1.0 + tmje) * xfc).cr_exp(),
            tf3: 1.0 - self.fc * (1.0 + tmje),
            tf6: ((1.0 + tmjc) * xfc).cr_exp(),
            tf7: 1.0 - self.fc * (1.0 + tmjc),
        }
    }
}

/// Temperature-adjusted instance values (ngspice BJTinstance `BJTt*`).
#[derive(Clone, Debug, Default)]
struct BjtT {
    trci: f64,
    tvo: f64,
    tepi: f64,
    vt: f64,
    #[allow(dead_code)]
    tsat: f64,
    be_tsat: f64,
    bc_tsat: f64,
    tsub: f64,
    tbe_leak: f64,
    tbc_leak: f64,
    tbf: f64,
    tbr: f64,
    tnf: f64,
    tnr: f64,
    tne: f64,
    tnc: f64,
    tns: f64,
    tinv_vaf: f64,
    tinv_ikf: f64,
    tinv_var: f64,
    tinv_ikr: f64,
    gcol: f64,
    gemit: f64,
    trb: f64,
    trbm: f64,
    tirb: f64,
    titf: f64,
    ttf: f64,
    ttr: f64,
    ovtf: f64,
    tmje: f64,
    tmjc: f64,
    tmjs: f64,
    tbecap: f64,
    tbepot: f64,
    tbccap: f64,
    tbcpot: f64,
    tsubcap: f64,
    tsubpot: f64,
    tdepcap: f64,
    tf1: f64,
    tf4: f64,
    tf5: f64,
    tvcrit: f64,
    tsubvcrit: f64,
    tf2: f64,
    tf3: f64,
    tf6: f64,
    tf7: f64,
}

/// Junction diode current with the SPICE reverse cubic (bjtload.c).
#[inline]
fn jdiode(v: f64, is: f64, vtn: f64) -> (f64, f64) {
    if v >= -3.0 * vtn {
        let e = exp_c(v / vtn);
        (is * (e - 1.0), is * e / vtn)
    } else {
        let a = 3.0 * vtn / (v * E);
        let a = a * a * a;
        (-is * (1.0 + a), is * 3.0 * a / v)
    }
}

/// Everything bjtload.c computes at one set of junction voltages.
#[derive(Clone, Copy, Debug, Default)]
struct Op {
    cc: f64,
    cb: f64,
    gpi: f64,
    gmu: f64,
    gm: f64,
    go: f64,
    gx: f64,
    /// d gx / d vbe and d gx / d vbc: RBM (through qb) and IRB (through the base current) make the base resistance
    /// bias-dependent (FX4)
    gx_vbe: f64,
    gx_vbc: f64,
    cdsub: f64,
    gdsub: f64,
    // charges and capacitances
    qbe: f64,
    capbe: f64,
    qbc: f64,
    capbc: f64,
    qbx: f64,
    capbx: f64,
    qsub: f64,
    capsub: f64,
    /// d qbe / d vbc (transcapacitance, before multiplication by ag0)
    geqcb: f64,
    // Kull quasi-saturation
    irci: f64,
    irci_vrci: f64,
    irci_vbci: f64,
    irci_vbcx: f64,
    qbcx: f64,
    capbcx: f64,
}

impl BjtModel {
    /// DC currents, conductances and charges (bjtload.c "determine dc current
    /// and derivatives", "base charge terms", "charge storage elements").
    fn eval(&self, t: &BjtT, vbe: f64, vbc: f64, vbcx: f64, vbx: f64, vsub: f64, gmin: f64) -> Op {
        let vt = t.vt;
        let rbpi = t.trb - t.trbm;
        let vte = t.tne * vt;
        let vtc = t.tnc * vt;
        let (mut cbe, mut gbe) = jdiode(vbe, t.be_tsat, vt * t.tnf);
        let (mut cben, mut gben) = if t.tbe_leak == 0.0 { (0.0, 0.0) } else { jdiode(vbe, t.tbe_leak, vte) };
        gben += gmin;
        cben += gmin * vbe;
        let (cbc, gbc) = jdiode(vbc, t.bc_tsat, vt * t.tnr);
        let (mut cbcn, mut gbcn) = if t.tbc_leak == 0.0 { (0.0, 0.0) } else { jdiode(vbc, t.tbc_leak, vtc) };
        gbcn += gmin;
        cbcn += gmin * vbc;
        let (cdsub, gdsub) = if self.iss.is_some() {
            let vts = vt * t.tns;
            if vsub <= -3.0 * vts {
                let a = 3.0 * vts / (vsub * E);
                let a = a * a * a;
                (-t.tsub * (1.0 + a) + gmin * vsub, t.tsub * 3.0 * a / vsub + gmin)
            } else {
                let ev = exp_c(vsub / vts);
                (t.tsub * (ev - 1.0) + gmin * vsub, t.tsub * ev / vts + gmin)
            }
        } else {
            (gmin * vsub, gmin)
        };
        // Kull's quasi-saturation model
        let vrci = vbc - vbcx;
        let (mut irci, mut irci_vrci, mut irci_vbci, mut irci_vbcx, mut qbci, mut qbci_vbci, mut qbcx, mut qbcx_vbcx) = (0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0);
        if self.rco.is_some() {
            // K at the internal and external B-C junctions. The charges qco*(K - 1)
            // are functions of vbci and vbcx alone, so they are computed on both
            // sides of vrci = 0; only the epi-layer current has two branches.
            let kbci = (1.0 + t.tepi * exp_c(vbc / vt)).sqrt();
            let kbci_vbci = t.tepi * exp_c(vbc / vt) / (2.0 * vt * kbci);
            let kbcx = (1.0 + t.tepi * exp_c(vbcx / vt)).sqrt();
            let kbcx_vbcx = t.tepi * exp_c(vbcx / vt) / (2.0 * vt * kbcx);
            if vrci > 0.0 {
                let rkp1 = (1.0 + kbci) / (1.0 + kbcx);
                let rkp1_vbci = kbci_vbci / (1.0 + kbcx);
                let rkp1_vbcx = -(1.0 + kbci) * kbcx_vbcx / ((kbcx + 1.0) * (kbcx + 1.0));
                let xvar1 = rkp1.cr_ln();
                let xvar1_vbci = rkp1_vbci / rkp1;
                let xvar1_vbcx = rkp1_vbcx / rkp1;
                let vcorr = vt * (kbci - kbcx - xvar1);
                let vcorr_vbci = vt * (kbci_vbci - xvar1_vbci);
                let vcorr_vbcx = vt * (-kbcx_vbcx - xvar1_vbcx);
                let iohm = (vrci + vcorr) / t.trci;
                let iohm_vrci = 1.0 / t.trci;
                let iohm_vbci = vcorr_vbci / t.trci;
                let iohm_vbcx = vcorr_vbcx / t.trci;
                let quot = 1.0 + vrci.abs() / t.tvo;
                let quot_vrci = vrci / (t.tvo * vrci.abs());
                irci = iohm / quot + gmin * vrci;
                irci_vrci = iohm_vrci / quot - iohm * quot_vrci / (quot * quot) + gmin;
                irci_vbci = iohm_vbci / quot;
                irci_vbcx = iohm_vbcx / quot;
            } else {
                irci = vrci / t.trci + gmin * vrci;
                irci_vrci = 1.0 / t.trci + gmin;
            }
            // ngspice uses qco*K for vrci > 0 and 0 for vrci <= 0: a charge step
            // of qco*K whenever the collector current reverses (an impulse of
            // qco*K/h; ngspice stops with "timestep too small"). Setting the
            // charges only for vrci > 0, as here before 1.0.0, still stepped by
            // qco*(K - 1), which is large where the B-C junction is forward
            // biased (OR1-1). qco*(K - 1) on both sides is continuous and gives
            // the same DC currents.
            qbci = self.qco * (kbci - 1.0);
            qbci_vbci = self.qco * kbci_vbci;
            qbcx = self.qco * (kbcx - 1.0);
            qbcx_vbcx = self.qco * kbcx_vbcx;
        }
        // base charge
        let q1 = 1.0 / (1.0 - t.tinv_vaf * vbc - t.tinv_var * vbe);
        let (qb, dqbdve, dqbdvc);
        if t.tinv_ikf == 0.0 && t.tinv_ikr == 0.0 {
            qb = q1;
            dqbdve = q1 * qb * t.tinv_var;
            dqbdvc = q1 * qb * t.tinv_vaf;
        } else {
            let q2 = t.tinv_ikf * cbe + t.tinv_ikr * cbc;
            let arg = (1.0 + 4.0 * q2).max(0.0);
            let mut sqarg = 1.0;
            match self.nkf {
                None => {
                    if arg != 0.0 {
                        sqarg = arg.sqrt();
                    }
                }
                Some(nkf) => {
                    if arg != 0.0 {
                        sqarg = arg.cr_powf(nkf);
                    }
                }
            }
            qb = q1 * (1.0 + sqarg) / 2.0;
            match self.nkf {
                None => {
                    dqbdve = q1 * (qb * t.tinv_var + t.tinv_ikf * gbe / sqarg);
                    dqbdvc = q1 * (qb * t.tinv_vaf + t.tinv_ikr * gbc / sqarg);
                }
                Some(nkf) => {
                    dqbdve = q1 * (qb * t.tinv_var + t.tinv_ikf * gbe * 2.0 * sqarg * nkf / arg);
                    dqbdvc = q1 * (qb * t.tinv_vaf + t.tinv_ikr * gbc * 2.0 * sqarg * nkf / arg);
                }
            }
        }
        let cex = cbe;
        let gex = gbe;
        let cc = (cex - cbc) / qb - cbc / t.tbr - cbcn;
        let cb = cbe / t.tbf + cben + cbc / t.tbr + cbcn;
        let mut gx = t.trbm + rbpi / qb;
        // d rbb / d vbe, d vbc (the resistance before inversion): RBM's term through qb
        let (mut drx_e, mut drx_c) = (-rbpi / (qb * qb) * dqbdve, -rbpi / (qb * qb) * dqbdvc);
        if t.tirb != 0.0 {
            let a1 = (cb / t.tirb).max(1e-9);
            let a2 = (-1.0 + (1.0 + 14.59025 * a1).sqrt()) / 2.4317 / a1.sqrt();
            let z = a2;
            let a1t = a2.cr_tan();
            {
                let a1 = a1t;
                gx = t.trbm + 3.0 * rbpi * (a1 - a2) / a2 / a1 / a1;
            }
            // IRB: rbb = rbm + 3 (rb - rbm) (tan z - z) / (z tan^2 z), z of a1 = ib / irb (no qb term)
            let dz_da = if cb / t.tirb > 1e-9 {
                let sq = (1.0 + 14.59025 * a1).sqrt();
                (14.59025 / (2.0 * sq) * a1.sqrt() - (sq - 1.0) / (2.0 * a1.sqrt())) / (2.4317 * a1)
            } else {
                0.0
            };
            let (num, den) = (a1t - z, z * a1t * a1t);
            let df_dz = (a1t * a1t * den - num * (a1t * a1t + 2.0 * z * a1t * (1.0 + a1t * a1t))) / (den * den);
            let k = 3.0 * rbpi * df_dz * dz_da / t.tirb;
            // d ib / d vbe and d vbc: gpi and gmu before the charge terms
            drx_e = k * (gbe / t.tbf + gben);
            drx_c = k * (gbc / t.tbr + gbcn);
        }
        let (mut gx_vbe, mut gx_vbc) = (0.0, 0.0);
        if gx != 0.0 {
            gx = 1.0 / gx;
            gx_vbe = -gx * gx * drx_e;
            gx_vbc = -gx * gx * drx_c;
        }
        let gpi = gbe / t.tbf + gben;
        let gmu = gbc / t.tbr + gbcn;
        let go = (gbc + (cex - cbc) * dqbdvc / qb) / qb;
        let gm = (gex - (cex - cbc) * dqbdve / qb) / qb - go;

        // charge storage
        let tf = t.ttf;
        let tr = t.ttr;
        let czbe = t.tbecap;
        let pe = t.tbepot;
        let xme = t.tmje;
        let ctot = t.tbccap;
        let czbc = ctot * self.xcjc;
        let czbx = ctot - czbc;
        let pc = t.tbcpot;
        let xmc = t.tmjc;
        let fcpe = t.tdepcap;
        let czsub = t.tsubcap;
        let ps = t.tsubpot;
        let xms = t.tmjs;
        let xtf = self.xtf;
        let ovtf = t.ovtf;
        let xjtf = t.titf;
        let mut geqcb = 0.0;
        if tf != 0.0 && vbe > 0.0 {
            let (mut argtf, mut arg2, mut arg3) = (0.0, 0.0, 0.0);
            if xtf != 0.0 {
                argtf = xtf;
                if ovtf != 0.0 {
                    argtf *= (vbc * ovtf).cr_exp();
                }
                arg2 = argtf;
                if xjtf != 0.0 {
                    let tmp = cbe / (cbe + xjtf);
                    argtf = argtf * tmp * tmp;
                    arg2 = argtf * (3.0 - tmp - tmp);
                }
                arg3 = cbe * argtf * ovtf;
            }
            cbe = cbe * (1.0 + argtf) / qb;
            gbe = (gbe * (1.0 + arg2) - cbe * dqbdve) / qb;
            geqcb = tf * (arg3 - cbe * dqbdvc) / qb;
        }
        let (qbe, capbe) = if vbe < fcpe {
            let arg = 1.0 - vbe / pe;
            let sarg = (-xme * arg.cr_ln()).cr_exp();
            (tf * cbe + pe * czbe * (1.0 - arg * sarg) / (1.0 - xme), tf * gbe + czbe * sarg)
        } else {
            let czbef2 = czbe / t.tf2;
            (tf * cbe + czbe * t.tf1 + czbef2 * (t.tf3 * (vbe - fcpe) + (xme / (pe + pe)) * (vbe * vbe - fcpe * fcpe)), tf * gbe + czbef2 * (t.tf3 + xme * vbe / pe))
        };
        let fcpc = t.tf4;
        let (f1, f2, f3) = (t.tf5, t.tf6, t.tf7);
        let (qbc, capbc) = if vbc < fcpc {
            let arg = 1.0 - vbc / pc;
            let sarg = (-xmc * arg.cr_ln()).cr_exp();
            (tr * cbc + pc * czbc * (1.0 - arg * sarg) / (1.0 - xmc), tr * gbc + czbc * sarg)
        } else {
            let czbcf2 = czbc / f2;
            (tr * cbc + czbc * f1 + czbcf2 * (f3 * (vbc - fcpc) + (xmc / (pc + pc)) * (vbc * vbc - fcpc * fcpc)), tr * gbc + czbcf2 * (f3 + xmc * vbc / pc))
        };
        let (qbx, capbx) = if vbx < fcpc {
            let arg = 1.0 - vbx / pc;
            let sarg = (-xmc * arg.cr_ln()).cr_exp();
            (pc * czbx * (1.0 - arg * sarg) / (1.0 - xmc), czbx * sarg)
        } else {
            let czbxf2 = czbx / f2;
            (czbx * f1 + czbxf2 * (f3 * (vbx - fcpc) + (xmc / (pc + pc)) * (vbx * vbx - fcpc * fcpc)), czbxf2 * (f3 + xmc * vbx / pc))
        };
        let (qsub, capsub) = if vsub < 0.0 {
            let arg = 1.0 - vsub / ps;
            let sarg = (-xms * arg.cr_ln()).cr_exp();
            (ps * czsub * (1.0 - arg * sarg) / (1.0 - xms), czsub * sarg)
        } else {
            (vsub * czsub * (1.0 + xms * vsub / (2.0 * ps)), czsub * (1.0 + xms * vsub / ps))
        };
        Op {
            cc,
            cb,
            gpi,
            gmu,
            gm,
            go,
            gx,
            gx_vbe,
            gx_vbc,
            cdsub,
            gdsub,
            qbe,
            capbe,
            qbc: qbc + qbci,
            capbc: capbc + qbci_vbci,
            qbx,
            capbx,
            qsub,
            capsub,
            geqcb,
            irci,
            irci_vrci,
            irci_vbci,
            irci_vbcx,
            qbcx,
            capbcx: qbcx_vbcx,
        }
    }
}


// terminals: c b e cx (collector after RC) cp (after RCO) bp ep substrate, and
// the substrate-connection terminal (cp vertical, bp lateral)
const TC: usize = 0;
const TB: usize = 1;
const TE: usize = 2;
const TCX: usize = 3;
const TCP: usize = 4;
const TBP: usize = 5;
const TEP: usize = 6;
const TSU: usize = 7;
const SUBCON: usize = 8;
/// (row, column) terminals of every matrix entry bjtload.c touches.
const STAMPS: [(usize, usize); 37] = [
    (TC, TC),
    (TB, TB),
    (TE, TE),
    (TCP, TCP),
    (TCX, TCX),
    (SUBCON, SUBCON),
    (TBP, TBP),
    (TEP, TEP),
    (TC, TCX),
    (TB, TBP),
    (TE, TEP),
    (TCX, TC),
    (TCP, TBP),
    (TCP, TEP),
    (TBP, TB),
    (TBP, TCP),
    (TBP, TEP),
    (TEP, TE),
    (TEP, TCP),
    (TEP, TBP),
    (TSU, TSU),
    (SUBCON, TSU),
    (TSU, SUBCON),
    (TB, TCP),
    (TCP, TB),
    // Kull: Irci and the epi charge
    (TCX, TCX),
    (TCX, TCP),
    (TCX, TBP),
    (TCP, TCX),
    (TCP, TCP),
    (TCP, TBP),
    (TBP, TBP),
    (TCX, TCX),
    (TBP, TCX),
    (TCX, TBP),
    // bias-dependent base resistance (RBM, IRB): the base row against e' and c' (FX4)
    (TB, TEP),
    (TB, TCP),
];

pub struct Bjt {
    /// c b e cx cp bp ep substrate subcon
    n: [usize; 9],
    pub md: BjtModel,
    t: BjtT,
    h: [usize; 37],
    /// the base resistance depends on the bias (RB with RBM or IRB, or RB's and RBM's temperature coefficients):
    /// its derivative is stamped, in two more matrix entries
    rbx: bool,
    sbe: usize,
    sbc: usize,
    sbx: usize,
    ssub: usize,
    sbcx: usize,
    // last load (ngspice state0)
    vbe: f64,
    vbc: f64,
    vbcx: f64,
    vrci: f64,
    vsub: f64,
    cc: f64,
    cb: f64,
    gpi: f64,
    gmu: f64,
    gm: f64,
    go: f64,
    irci: f64,
    irci_vrci: f64,
    irci_vbci: f64,
    irci_vbcx: f64,
    sv: [f64; 37],
    rhs: [f64; 9],
    /// flicker noise KF, AF (noise analysis)
    kf: f64,
    af: f64,
}

impl Bjt {
    pub fn new(p: &Part) -> Bjt {
        let md = BjtModel::from_part(p);
        let t = md.temp_update();
        let (c, b, e) = (p.nets[0], p.nets[1], p.nets[2]);
        Bjt {
            n: [c, b, e, c, c, b, e, 0, 0],
            md,
            t,
            h: [0; 37],
            rbx: false,
            sbe: 0,
            sbc: 0,
            sbx: 0,
            ssub: 0,
            sbcx: 0,
            vbe: 0.0,
            vbc: 0.0,
            vbcx: 0.0,
            vrci: 0.0,
            vsub: 0.0,
            cc: 0.0,
            cb: 0.0,
            gpi: 0.0,
            gmu: 0.0,
            gm: 0.0,
            go: 0.0,
            irci: 0.0,
            irci_vrci: 0.0,
            irci_vbci: 0.0,
            irci_vbcx: 0.0,
            sv: [0.0; 37],
            rhs: [0.0; 9],
            kf: crate::noise::kf_af(p).0,
            af: crate::noise::kf_af(p).1,
        }
    }
    fn ty(&self) -> f64 {
        if self.md.pnp {
            -1.0
        } else {
            1.0
        }
    }
    fn ttype(&self) -> f64 {
        self.ty() * if self.md.vertical { 1.0 } else { -1.0 }
    }
    /// (vbe, vbc, vbcx, vbx, vsub) at a solution.
    fn volts(&self, x: &[f64]) -> (f64, f64, f64, f64, f64) {
        let t = self.ty();
        let n = &self.n;
        (
            t * (x[n[TBP]] - x[n[TEP]]),
            t * (x[n[TBP]] - x[n[TCP]]),
            t * (x[n[TBP]] - x[n[TCX]]),
            t * (x[n[TB]] - x[n[TCP]]),
            self.ttype() * (x[n[TSU]] - x[n[SUBCON]]),
        )
    }
}

impl Device for Bjt {
    fn setup(&mut self, s: &mut Setup) {
        let [c, b, e, ..] = self.n;
        // ngspice bjtsetup.c: internal nodes only for non-zero resistances / RCO given
        let cx = if self.md.rc != 0.0 { s.internal("collector'") } else { c };
        let cp = if self.md.rco.is_some() { s.internal("collector (quasi-saturation)") } else { cx };
        let bp = if self.md.rb != 0.0 { s.internal("base'") } else { b };
        let ep = if self.md.re != 0.0 { s.internal("emitter'") } else { e };
        self.n = [c, b, e, cx, cp, bp, ep, 0, if self.md.vertical { cp } else { bp }];
        self.rbx = self.md.bias_dependent_rb();
        let nst = if self.rbx { 37 } else { 35 };
        for (k, &(r, cc)) in STAMPS.iter().enumerate().take(nst) {
            self.h[k] = s.entry(self.n[r], self.n[cc]);
        }
        self.sbe = s.state_charge();
        self.sbc = s.state_charge();
        self.sbx = s.state_charge();
        self.ssub = s.state_charge();
        self.sbcx = s.state_charge();
    }
    fn load(&mut self, cx: &mut LoadCtx) {
        let t = self.ty();
        let tt = self.ttype();
        let vt = self.t.vt;
        let (mut vbe, mut vbc, vbcx, vbx, mut vsub);
        if cx.init {
            vbe = self.t.tvcrit;
            vbc = 0.0;
            vbcx = 0.0;
            vsub = 0.0;
            vbx = 0.0;
        } else {
            let v = self.volts(cx.x);
            vbe = v.0;
            vbc = v.1;
            vbcx = v.2;
            vbx = v.3;
            vsub = v.4;
            if cx.pred {
                self.vbe = vbe;
                self.vbc = vbc;
                self.vsub = vsub;
            }
            let (v1, l1) = pnjlim(vbe, self.vbe, vt, self.t.tvcrit);
            let (v2, l2) = pnjlim(vbc, self.vbc, vt, self.t.tvcrit);
            let (v3, l3) = pnjlim(vsub, self.vsub, vt, self.t.tsubvcrit);
            vbe = v1;
            vbc = v2;
            vsub = v3;
            cx.noncon |= l1 || l2 || l3;
        }
        // in case vbc was limited (bjtload.c)
        let vrci = vbc - vbcx;
        let o = self.md.eval(&self.t, vbe, vbc, vbcx, vbx, vsub, cx.gmin);
        let (mut cc, mut cb, mut gpi, mut gmu) = (o.cc, o.cb, o.gpi, o.gmu);
        // no base resistance (RB = 0): the base' node is the base node and gx would cancel in the matrix. With RBM given it
        // is 1 / (rbm - rbm / qb), which is about 1e14 S when qb is 1 - 1e-15 (reverse bias), and +gx - gx in one matrix entry then
        // erased the other conductances of the node (a 1 kOhm base resistor, 0.3 V reverse: the base node at -3e8 V)
        let (gm, go) = (o.gm, o.go);
        let gx = if self.n[TB] == self.n[TBP] { 0.0 } else { o.gx };
        let (cqbe, ag0) = cx.integrate(self.sbe, o.qbe);
        let (cqbc, _) = cx.integrate(self.sbc, o.qbc);
        let (cqbx, _) = cx.integrate(self.sbx, o.qbx);
        let (cqsub, _) = cx.integrate(self.ssub, o.qsub);
        let (cbcx, _) = cx.integrate(self.sbcx, o.qbcx);
        let gbcx = ag0 * o.capbcx;
        let geqcb = o.geqcb * ag0;
        gpi += ag0 * o.capbe;
        cb += cqbe;
        gmu += ag0 * o.capbc;
        cb += cqbc;
        cc -= cqbc;
        let gcsub = ag0 * o.capsub;
        let geqbx = ag0 * o.capbx;
        self.vbe = vbe;
        self.vbc = vbc;
        self.vbcx = vbcx;
        self.vrci = vrci;
        self.vsub = vsub;
        self.cc = cc;
        self.cb = cb;
        self.gpi = gpi;
        self.gmu = gmu;
        self.gm = gm;
        self.go = go;
        self.irci = o.irci;
        self.irci_vrci = o.irci_vrci;
        self.irci_vbci = o.irci_vbci;
        self.irci_vbcx = o.irci_vbcx;

        let m = self.md.mult;
        let geqsub = gcsub + o.gdsub;
        let ceqsub = tt * (cqsub + o.cdsub - vsub * geqsub);
        let ceqbx = t * (cqbx - vbx * geqbx);
        let ceqbe = t * (cc + cb - vbe * (gm + go + gpi) + vbc * (go - geqcb));
        let ceqbc = t * (-cc + vbe * (gm + go) - vbc * (gmu + go));
        let mut rhs = [0.0; 9];
        rhs[TB] += -ceqbx;
        rhs[TCP] += ceqbx + ceqbc;
        rhs[SUBCON] += ceqsub;
        rhs[TBP] += -ceqbe - ceqbc;
        rhs[TEP] += ceqbe;
        rhs[TSU] += -ceqsub;
        let (gcol, gemit) = (self.t.gcol, self.t.gemit);
        let mut sv = [0.0; 37];
        let main = [
            gcol,
            gx + geqbx,
            gemit,
            gmu + go + geqbx,
            gcol,
            geqsub,
            gx + gpi + gmu + geqcb,
            gpi + gemit + gm + go,
            -gcol,
            -gx,
            -gemit,
            -gcol,
            -gmu + gm,
            -gm - go,
            -gx,
            -gmu - geqcb,
            -gpi,
            -gemit,
            -go + geqcb,
            -gpi - gm - geqcb,
            geqsub,
            -geqsub,
            -geqsub,
            -geqbx,
            -geqbx,
        ];
        sv[..25].copy_from_slice(&main);
        if self.rbx && gx != 0.0 && !cx.init {
            // The base resistance's current gx (vb - vb') with gx a function of vbe and vbc (RBM through qb, IRB through
            // the base current): its derivative against vb' (through vbe and vbc), e' and c', with the constant
            // -vrb (gx_vbe vbe + gx_vbc vbc) on the right-hand side, so the converged solution is unchanged. ngspice's
            // bjtload.c stamps gx as a plain conductance, so its AC gain of a stage with RBM / IRB misses this (FX4).
            let vrb = cx.x[self.n[TB]] - cx.x[self.n[TBP]];
            let (ge, gc) = (vrb * o.gx_vbe, vrb * o.gx_vbc);
            // row b (current gx vrb leaving b): columns b', e', c'
            sv[9] += t * (ge + gc);
            sv[35] = -t * ge;
            sv[36] = -t * gc;
            // row b' (the same current entering b')
            sv[6] -= t * (ge + gc);
            sv[16] += t * ge;
            sv[15] += t * gc;
            let c0 = ge * vbe + gc * vbc;
            rhs[TB] += c0;
            rhs[TBP] -= c0;
        }
        if self.md.rco.is_some() {
            let (iv, ib, ix) = (o.irci_vrci, o.irci_vbci, o.irci_vbcx);
            let rhs_current = t * (o.irci - iv * vrci - ib * vbc - ix * vbcx);
            rhs[TCX] += -rhs_current;
            rhs[TCP] += rhs_current;
            // cx row: +iv (cx,cx) -iv (cx,cp) +ib (cx,bp) -ib (cx,cp) +ix (cx,bp) -ix (cx,cx)
            sv[25] = iv - ix;
            sv[26] = -iv - ib;
            sv[27] = ib + ix;
            // cp row: -iv (cp,cx) +iv (cp,cp) -ib (cp,bp) +ib (cp,cp) -ix (cp,bp) +ix (cp,cx)
            sv[28] = -iv + ix;
            sv[29] = iv + ib;
            sv[30] = -ib - ix;
            let ceqbcx = t * (cbcx - vbcx * gbcx);
            rhs[TBP] += -ceqbcx;
            rhs[TCX] += ceqbcx;
            sv[31] = gbcx;
            sv[32] = gbcx;
            sv[33] = -gbcx;
            sv[34] = -gbcx;
        }
        for k in 0..if self.rbx { 37 } else { 35 } {
            cx.m[self.h[k]] += m * sv[k];
        }
        for (k, v) in rhs.iter().enumerate() {
            cx.rhs[self.n[k]] += m * v;
        }
        self.sv = sv;
        self.rhs = rhs;
    }
    fn noise(&self, x: &[f64], out: &mut Vec<crate::noise::NoiseSrc>) {
        // ngspice bjtnoi.c: RC, RB (the bias-dependent gx), RE thermal; collector and base shot noise; flicker
        // KF |Ib|^AF / f between base' and emitter'
        use crate::noise::NoiseSrc;
        let (vbe, vbc, vbcx, vbx, vsub) = self.volts(x);
        let o = self.md.eval(&self.t, vbe, vbc, vbcx, vbx, vsub, 1e-12);
        let (n, m, temp) = (&self.n, self.md.mult, self.t.vt / super::KOQ);
        if n[TC] != n[TCX] {
            out.push(NoiseSrc::thermal("rc", n[TC], n[TCX], self.t.gcol * m, temp));
        }
        if n[TB] != n[TBP] {
            out.push(NoiseSrc::thermal("rb", n[TB], n[TBP], o.gx * m, temp));
        }
        if n[TE] != n[TEP] {
            out.push(NoiseSrc::thermal("re", n[TE], n[TEP], self.t.gemit * m, temp));
        }
        out.push(NoiseSrc::shot("ic", n[TCP], n[TEP], o.cc * m));
        out.push(NoiseSrc::shot("ib", n[TBP], n[TEP], o.cb * m));
        let mut fl = NoiseSrc::flicker("flicker", n[TBP], n[TEP], self.kf, self.af, o.cb);
        fl.flicker *= m;
        out.push(fl);
    }
    fn converged(&self, x: &[f64]) -> bool {
        // ngspice BJTconvTest
        let (vbe, vbc, vbcx, _, _) = self.volts(x);
        let dvbe = vbe - self.vbe;
        let dvbc = vbc - self.vbc;
        let cchat = self.cc + (self.gm + self.go) * dvbe - (self.go + self.gmu) * dvbc;
        let cbhat = self.cb + self.gpi * dvbe + self.gmu * dvbc;
        let (rt, at) = crate::num::conv_tol();
        if (cchat - self.cc).abs() > rt * cchat.abs().max(self.cc.abs()) + at {
            return false;
        }
        if (cbhat - self.cb).abs() > rt * cbhat.abs().max(self.cb.abs()) + at {
            return false;
        }
        if self.md.rco.is_some() {
            let t = self.ty();
            let vrci = t * (x[self.n[TCX]] - x[self.n[TCP]]);
            let dvrci = vrci - self.vrci;
            let dvbcx = vbcx - self.vbcx;
            let hat = self.irci + self.irci_vrci * dvrci + self.irci_vbci * dvbc + self.irci_vbcx * dvbcx;
            if (hat - self.irci).abs() > rt * hat.abs().max(self.irci.abs()) + at {
                return false;
            }
        }
        true
    }
    fn pin_currents(&self, x: &[f64], _st: &States, out: &mut [f64]) {
        // current into each terminal from the last load's linearisation (exact at convergence)
        let mut it = [0.0; 9];
        for (k, &(r, c)) in STAMPS.iter().enumerate() {
            it[r] += self.sv[k] * x[self.n[c]];
        }
        for k in 0..9 {
            it[k] -= self.rhs[k];
        }
        let n = &self.n;
        let m = self.md.mult;
        // an internal terminal that is the same node as an external pin belongs to that pin
        let mut ic = it[TC];
        let mut ib = it[TB];
        let mut ie = it[TE];
        for k in [TCX, TCP, TBP, TEP, SUBCON] {
            if n[k] == n[TC] {
                ic += it[k];
            } else if n[k] == n[TB] {
                ib += it[k];
            } else if n[k] == n[TE] {
                ie += it[k];
            }
        }
        out[0] = m * ic;
        out[1] = m * ib;
        out[2] = m * ie;
    }
    fn set_temp(&mut self, tc: f64) -> bool {
        self.md.temp = Some(tc + CTOK);
        self.t = self.md.temp_update();
        true
    }
    fn update(&mut self, p: &Part) -> Result<bool, Diag> {
        let md = BjtModel::from_part(p);
        if (md.rb != 0.0) != (self.md.rb != 0.0)
            || (md.rc != 0.0) != (self.md.rc != 0.0)
            || (md.re != 0.0) != (self.md.re != 0.0)
            || md.rco.is_some() != self.md.rco.is_some()
            || md.bias_dependent_rb() != self.md.bias_dependent_rb()
            || md.vertical != self.md.vertical
            || md.pnp != self.md.pnp
        {
            return Ok(false);
        }
        self.t = md.temp_update();
        self.md = md;
        Ok(true)
    }
    /// The junction charges at the present voltages: an edited cje, cjc, tf, ... keeps the node voltages.
    fn charges(&self, x: &[f64]) -> Vec<(usize, f64)> {
        let v = self.volts(x);
        let o = self.md.eval(&self.t, v.0, v.1, v.2, v.3, v.4, 1e-12);
        vec![(self.sbe, o.qbe), (self.sbc, o.qbc), (self.sbx, o.qbx), (self.ssub, o.qsub), (self.sbcx, o.qbcx)]
    }
}

/// Pre-biased ("digital") transistor, variant `prebias` (DTC114 / MMUN2211, DEVICES_EXT.md): the BJT
/// with `r1` (10 kOhm) in series with the base and `r2` (10 kOhm, 0 = none) from the inner base to
/// the emitter. Pins c, b, e as for `npn` / `pnp`. Before this the variant was drawn with its
/// resistors but simulated as a bare transistor.
pub struct PreBias {
    q: Bjt,
    b: usize,
    e: usize,
    bi: usize,
    g1: f64,
    g2: f64,
    h1: [usize; 4],
    h2: [usize; 4],
}

impl PreBias {
    pub fn new(p: &Part) -> PreBias {
        let r2 = p.num("r2", 10e3);
        PreBias {
            q: Bjt::new(p),
            b: p.nets[1],
            e: p.nets[2],
            bi: 0,
            g1: 1.0 / p.num("r1", 10e3).max(1e-3),
            g2: if r2 > 0.0 { 1.0 / r2 } else { 0.0 },
            h1: [0; 4],
            h2: [0; 4],
        }
    }
}

impl Device for PreBias {
    fn setup(&mut self, s: &mut Setup) {
        self.bi = s.internal("base (behind R1)");
        let (b, bi, e) = (self.b, self.bi, self.e);
        self.h1 = [s.entry(b, b), s.entry(bi, bi), s.entry(b, bi), s.entry(bi, b)];
        self.h2 = [s.entry(bi, bi), s.entry(e, e), s.entry(bi, e), s.entry(e, bi)];
        // the transistor's base is the inner node
        self.q.n[TB] = bi;
        self.q.n[TBP] = bi;
        self.q.setup(s);
    }
    fn load(&mut self, cx: &mut LoadCtx) {
        self.q.load(cx);
        for (h, g) in [(self.h1, self.g1), (self.h2, self.g2)] {
            cx.m[h[0]] += g;
            cx.m[h[1]] += g;
            cx.m[h[2]] -= g;
            cx.m[h[3]] -= g;
        }
    }
    fn converged(&self, x: &[f64]) -> bool {
        self.q.converged(x)
    }
    fn noise(&self, x: &[f64], out: &mut Vec<crate::noise::NoiseSrc>) {
        use crate::noise::{NoiseSrc, T_NOM};
        out.push(NoiseSrc::thermal("r1", self.b, self.bi, self.g1, T_NOM));
        if self.g2 > 0.0 {
            out.push(NoiseSrc::thermal("r2", self.bi, self.e, self.g2, T_NOM));
        }
        self.q.noise(x, out);
    }
    fn pin_currents(&self, x: &[f64], st: &States, out: &mut [f64]) {
        let mut q = [0.0; 3];
        self.q.pin_currents(x, st, &mut q);
        out[0] = q[0];
        out[1] = self.g1 * (x[self.b] - x[self.bi]);
        out[2] = q[2] - self.g2 * (x[self.bi] - x[self.e]);
    }
    fn update(&mut self, p: &Part) -> Result<bool, Diag> {
        let r2 = p.num("r2", 10e3);
        if (r2 > 0.0) != (self.g2 > 0.0) || !self.q.update(p)? {
            return Ok(false);
        }
        self.g1 = 1.0 / p.num("r1", 10e3).max(1e-3);
        self.g2 = if r2 > 0.0 { 1.0 / r2 } else { 0.0 };
        Ok(true)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn model(p: &str) -> (BjtModel, BjtT) {
        let part = Part { id: "Q1".into(), kind: "npn".into(), variant: None, pins: vec![], nets: vec![1, 2, 0], p: serde_json::from_str(p).unwrap() };
        let md = BjtModel::from_part(&part);
        let t = md.temp_update();
        (md, t)
    }

    /// OR1-1: the Kull quasi-saturation charges qco (K - 1) depend on vbci and vbcx only, so they must not jump when
    /// the epi-layer voltage vrci = vbci - vbcx changes sign. Before 1.0.0 they were set only for vrci > 0: with the
    /// B-C junction forward-biased (K about 115 at vbc 0.85 V here) the charge stepped by qco (K - 1) = 1.1e-8 C.
    /// Checked on both sides of vrci = 0 at several vbc, and the stored capacitances against central differences of
    /// the charges on each side.
    #[test]
    fn quasi_saturation_charges_are_continuous_at_vrci_zero() {
        let (md, t) = model(r#"{"is":1e-15,"bf":200,"vaf":80,"rco":20,"qco":1e-10,"vo":5,"gamma":1e-11,"rc":1}"#);
        let vbe = 0.85;
        for &vbc in &[-0.5, 0.0, 0.4, 0.7, 0.8, 0.85] {
            let d = 1e-9;
            // vrci = vbc - vbcx: above zero with vbcx below vbc, below zero with vbcx above it
            let up = md.eval(&t, vbe, vbc, vbc - d, vbc - d, 0.0, 1e-12);
            let dn = md.eval(&t, vbe, vbc, vbc + d, vbc + d, 0.0, 1e-12);
            let scale = 1e-12 + up.qbc.abs() + up.qbcx.abs();
            // across 2 nV the charges may move by C * 2 nV, nothing more
            let qbc_step = (up.qbc - dn.qbc).abs();
            let qbcx_step = (up.qbcx - dn.qbcx).abs();
            assert!(qbc_step < 1e-9 * scale + 2.0 * d * up.capbc.abs() * 1.01, "qbc steps by {qbc_step:e} at vbc {vbc}");
            assert!(qbcx_step < 1e-9 * scale + 2.0 * d * up.capbcx.abs() * 1.01 + 1e-30, "qbcx steps by {qbcx_step:e} at vbc {vbc}");
            // the capacitances are the derivatives of the charges, on both sides
            for &s in &[1.0, -1.0] {
                let vx = vbc + s * 1e-3; // vbcx: vrci = -s mV
                let h = 1e-6;
                let p = md.eval(&t, vbe, vbc, vx + h, vx, 0.0, 1e-12);
                let m = md.eval(&t, vbe, vbc, vx - h, vx, 0.0, 1e-12);
                let o = md.eval(&t, vbe, vbc, vx, vx, 0.0, 1e-12);
                let fd = (p.qbcx - m.qbcx) / (2.0 * h);
                assert!((fd - o.capbcx).abs() <= 1e-5 * (fd.abs() + o.capbcx.abs()) + 1e-18, "capbcx {:e} against FD {fd:e} at vbc {vbc}, vrci {}", o.capbcx, -s * 1e-3);
            }
        }
    }

    /// FX4: the bias-dependent base resistance's derivatives d gx / d vbe and d gx / d vbc against central differences
    /// of gx, with RBM alone (gx through qb, with and without IKF / IKR and NKF) and with IRB (through the base
    /// current), from cut-off through high injection and saturation.
    #[test]
    fn base_resistance_derivatives_are_the_derivatives_of_gx() {
        let cards = [
            ("rbm", r#"{"is":1e-15,"bf":200,"vaf":80,"var":20,"rb":200,"rbm":20}"#),
            ("rbm ikf ikr", r#"{"is":1e-15,"bf":200,"vaf":80,"var":20,"ikf":0.02,"ikr":0.005,"rb":200,"rbm":20}"#),
            ("rbm ikf nkf", r#"{"is":1e-15,"bf":200,"vaf":80,"ikf":0.02,"nkf":0.58,"rb":200,"rbm":20}"#),
            ("irb", r#"{"is":1e-15,"bf":200,"vaf":80,"ikf":0.02,"rb":200,"rbm":20,"irb":1e-4,"ise":1e-13,"ne":1.6}"#),
            ("irb, no ikf", r#"{"is":1e-15,"bf":100,"rb":500,"rbm":50,"irb":1e-5}"#),
        ];
        for (name, p) in cards {
            let (md, t) = model(p);
            // [0]: every point, relative; [1]: IRB with ib < 1e-3 IRB, where (tan z - z) / (z tan^2 z) cancels and
            // gx moves by ~1e-13 of itself per uV, so the central difference is rounding-limited: there the error is
            // taken against gx per volt (the derivative itself is below 1e-4 gx per volt; measured 2e-5 at most)
            let mut worst = [(0.0f64, 0.0, 0.0); 2];
            for &vbe in &[-0.3, 0.3, 0.55, 0.65, 0.72, 0.78, 0.85, 0.95] {
                for &vbc in &[-5.0, -1.0, -0.2, 0.3, 0.6, 0.75] {
                    let o = md.eval(&t, vbe, vbc, vbc, vbc, 0.0, 1e-12);
                    // central differences with Richardson extrapolation (h 1e-4 and 5e-5 V: truncation of order h^4)
                    let g = |e: f64, c: f64| md.eval(&t, e, c, c, c, 0.0, 1e-12).gx;
                    let cd = |h: f64, f: &dyn Fn(f64) -> f64| (f(h) - f(-h)) / (2.0 * h);
                    let rich = |f: &dyn Fn(f64) -> f64| (4.0 * cd(5e-5, f) - cd(1e-4, f)) / 3.0;
                    let fe = rich(&|d| g(vbe + d, vbc));
                    let fc = rich(&|d| g(vbe, vbc + d));
                    // relative to the larger derivative, with a floor of 1e-4 gx per volt
                    let sc = fe.abs().max(fc.abs()).max(o.gx_vbe.abs()).max(o.gx_vbc.abs()) + 1e-4 * o.gx;
                    let k = if t.tirb != 0.0 && o.cb < 1e-3 * t.tirb { 1 } else { 0 };
                    let e = (o.gx_vbe - fe).abs().max((o.gx_vbc - fc).abs()) / if k == 0 { sc } else { o.gx };
                    if e > worst[k].0 {
                        worst[k] = (e, vbe, vbc);
                    }
                }
            }
            eprintln!("{name}: d gx worst {:.2e} at (vbe, vbc) ({}, {}); IRB at ib < 1e-3 IRB {:.2e} at ({}, {})", worst[0].0, worst[0].1, worst[0].2, worst[1].0, worst[1].1, worst[1].2);
            assert!(worst[0].0 < 1e-6, "{name}: d gx off by {:.2e} at (vbe, vbc) ({}, {})", worst[0].0, worst[0].1, worst[0].2);
            assert!(worst[1].0 < 1e-4, "{name}: d gx off by {:.2e} at small ib, (vbe, vbc) ({}, {})", worst[1].0, worst[1].1, worst[1].2);
        }
    }
}

impl Bjt {
    /// The Faust export's view of this transistor (`export_faust::dk`).
    pub fn dk(&self) -> super::BjtDk {
        let (md, t) = (&self.md, &self.t);
        let m = md.mult;
        let mut ignored = Vec::new();
        if md.nkf.is_some() {
            ignored.push("NKF");
        }
        if md.bias_dependent_rb() || md.irb != 0.0 {
            ignored.push("RBM/IRB");
        }
        if md.rco.is_some() {
            ignored.push("RCO");
        }
        if md.iss.is_some() {
            ignored.push("ISS");
        }
        let inv = |g: f64| if g > 0.0 { 1.0 / (g * m) } else { 0.0 };
        super::BjtDk {
            c: self.n[0],
            b: self.n[1],
            e: self.n[2],
            pnp: md.pnp,
            is_be: t.be_tsat * m,
            is_bc: t.bc_tsat * m,
            vtf: t.vt * t.tnf,
            vtr: t.vt * t.tnr,
            ise: t.tbe_leak * m,
            vte: t.vt * t.tne,
            isc: t.tbc_leak * m,
            vtc: t.vt * t.tnc,
            bf: t.tbf,
            br: t.tbr,
            inv_vaf: t.tinv_vaf,
            inv_var: t.tinv_var,
            inv_ikf: t.tinv_ikf / m,
            inv_ikr: t.tinv_ikr / m,
            rb: t.trb / m,
            rc: inv(t.gcol),
            re: inv(t.gemit),
            ignored,
        }
    }
    /// The base-emitter and base-collector capacitances (depletion and transit time, the B-C one whole) at the
    /// junction voltages `vbe`, `vbc` in the npn sense, as the engine computes them, times the multiplier.
    pub fn dk_caps(&self, vbe: f64, vbc: f64) -> (f64, f64) {
        let o = self.md.eval(&self.t, vbe, vbc, vbc, vbc, 0.0, 1e-12);
        (o.capbe * self.md.mult, (o.capbc + o.capbx) * self.md.mult)
    }
}
