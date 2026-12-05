//! Junction FET, ngspice JFET level 1 with the Sydney University B parameter
//! (src/spicelib/devices/jfet: jfetset.c defaults, jfettemp.c `JFETtemp`,
//! jfetload.c `JFETload`; BSD-3, Copyright 1990 Regents of the University of
//! California, T. Quarles; Sydney University modification A. Parker).
//!
//! Implemented: VTO, BETA, LAMBDA, B, RD/RS (internal nodes), IS/N gate
//! diodes, CGS/CGD with PB/FC depletion charge, TCV/VTOTC, BEX/BETATCE,
//! XTI/EG, TNOM, AREA, instance multiplier `mult`, TEMP/DTEMP.
//! Not implemented: the Parker-Skellern JFET2 (LEVEL 2). PSpice-only ALPHA,
//! VK, ISR, NR, M are not ngspice JFET parameters and are ignored there too.
//!
//! Convention kept from earlier BetterSPICE versions: the part's `vto` of a
//! `pjf` is the p-channel value (positive for a depletion PJF); ngspice's VTO
//! is that value negated.

use crate::math::CrMath as _;
use super::{exp_c, Pr, BOLTZ, CHARGE, CTOK, E, KOQ, REFTEMP, ROOT2};
use crate::circuit::Part;
use crate::device::Device;
use crate::diag::Diag;
use crate::engine::{LoadCtx, Setup, States};
use crate::num::{fetlim, pnjlim};

#[derive(Clone, Debug)]
pub struct JfetModel {
    pub pjf: bool,
    /// ngspice VTO (n-channel convention)
    pub vto: f64,
    pub beta: f64,
    pub lambda: f64,
    pub rd: f64,
    pub rs: f64,
    pub cgs: f64,
    pub cgd: f64,
    pub pb: f64,
    pub is: f64,
    pub n: f64,
    pub fc: f64,
    pub b: f64,
    pub tcv: f64,
    pub vtotc: Option<f64>,
    pub bex: f64,
    pub betatce: Option<f64>,
    pub xti: Option<f64>,
    pub eg: f64,
    pub area: f64,
    pub mult: f64,
    pub tnom: Option<f64>,
    pub temp: Option<f64>,
    pub dtemp: f64,
}

impl JfetModel {
    pub fn from_part(p: &Part) -> JfetModel {
        let r = Pr::new(p);
        let pjf = p.kind == "pjf";
        let v = r.or(&["vto", "vt0"], if pjf { 2.0 } else { -2.0 });
        JfetModel {
            pjf,
            vto: if pjf { -v } else { v },
            beta: r.or(&["beta"], 1e-3),
            lambda: r.or(&["lambda"], 0.0),
            rd: r.or(&["rd"], 0.0),
            rs: r.or(&["rs"], 0.0),
            cgs: r.or(&["cgs"], 0.0),
            cgd: r.or(&["cgd"], 0.0),
            pb: r.or(&["pb"], 1.0),
            is: r.or(&["is"], 1e-14),
            n: r.or(&["n"], 1.0),
            fc: r.or(&["fc"], 0.5).min(0.95),
            b: r.or(&["b"], 1.0),
            tcv: r.or(&["tcv"], 0.0),
            vtotc: r.get(&["vtotc"]),
            bex: r.or(&["bex"], 0.0),
            betatce: r.get(&["betatce"]),
            xti: r.get(&["xti"]),
            eg: r.or(&["eg"], 1.11),
            area: r.or(&["area"], 1.0),
            mult: r.or(&["mult"], 1.0),
            tnom: r.get(&["tnom", "tref"]).map(|t| t + CTOK),
            temp: r.get(&["temp"]).map(|t| t + CTOK),
            dtemp: r.or(&["dtemp"], 0.0),
        }
    }

    fn ty(&self) -> f64 {
        if self.pjf {
            -1.0
        } else {
            1.0
        }
    }

    pub fn spice_params(&self) -> String {
        let f = crate::export::num;
        let mut s = String::new();
        let mut add = |k: &str, v: f64| s.push_str(&format!(" {k}={}", f(v)));
        for (k, v) in [
            ("VTO", self.vto),
            ("BETA", self.beta),
            ("LAMBDA", self.lambda),
            ("RD", self.rd),
            ("RS", self.rs),
            ("CGS", self.cgs),
            ("CGD", self.cgd),
            ("PB", self.pb),
            ("IS", self.is),
            ("N", self.n),
            ("FC", self.fc),
            ("B", self.b),
            ("TCV", self.tcv),
            ("BEX", self.bex),
            ("EG", self.eg),
        ] {
            add(k, v);
        }
        for (k, v) in [("VTOTC", self.vtotc), ("BETATCE", self.betatce), ("XTI", self.xti)] {
            if let Some(v) = v {
                add(k, v);
            }
        }
        if let Some(t) = self.tnom {
            add("TNOM", t - CTOK);
        }
        s.trim_start().to_string()
    }

    pub fn spice_instance(&self) -> String {
        let f = crate::export::num;
        let mut s = String::new();
        if self.area != 1.0 {
            s.push_str(&format!(" AREA={}", f(self.area)));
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

    /// ngspice jfettemp.c.
    fn temp_update(&self) -> JfT {
        let tnom = self.tnom.unwrap_or(REFTEMP);
        let temp = self.temp.unwrap_or(REFTEMP + self.dtemp);
        let vtnom = KOQ * tnom;
        let fact1 = tnom / REFTEMP;
        let kt1 = BOLTZ * tnom;
        let egfet1 = 1.16 - (7.02e-4 * tnom * tnom) / (tnom + 1108.0);
        let arg1 = -egfet1 / (kt1 + kt1) + 1.1150877 / (BOLTZ * (REFTEMP + REFTEMP));
        let pbfact1 = -2.0 * vtnom * (1.5 * fact1.cr_ln() + CHARGE * arg1);
        let pbo = (self.pb - pbfact1) / fact1;
        let gmaold = (self.pb - pbo) / pbo;
        let cjfact = 1.0 / (1.0 + 0.5 * (4e-4 * (tnom - REFTEMP) - gmaold));
        let xfc = (1.0 - self.fc).cr_ln();
        let bfac = (1.0 - self.b) / (self.pb - self.vto);
        let vt = temp * KOQ;
        let vtn = vt * self.n;
        let fact2 = temp / REFTEMP;
        let ratio1 = temp / tnom - 1.0;
        let tsat = match self.xti {
            Some(x) => self.is * (ratio1 * self.eg / vtn).cr_exp() * (ratio1 + 1.0).cr_powf(x),
            None => self.is * (ratio1 * self.eg / vtn).cr_exp(),
        };
        let kt = BOLTZ * temp;
        let egfet = 1.16 - (7.02e-4 * temp * temp) / (temp + 1108.0);
        let arg = -egfet / (kt + kt) + 1.1150877 / (BOLTZ * (REFTEMP + REFTEMP));
        let pbfact = -2.0 * vt * (1.5 * fact2.cr_ln() + CHARGE * arg);
        let tpot = fact2 * pbo + pbfact;
        let gmanew = (tpot - pbo) / pbo;
        let cjfact1 = 1.0 + 0.5 * (4e-4 * (temp - REFTEMP) - gmanew);
        let tthr = match self.vtotc {
            Some(c) => self.vto + c * (temp - tnom),
            None => self.vto - self.tcv * (temp - tnom),
        };
        let tbeta = match self.betatce {
            Some(c) => self.beta * 1.01f64.cr_powf(c * (temp - tnom)),
            None => self.beta * (temp / tnom).cr_powf(self.bex),
        };
        JfT {
            vt,
            tsat,
            tcgs: self.cgs * cjfact * cjfact1,
            tcgd: self.cgd * cjfact * cjfact1,
            tpot,
            cordep: self.fc * tpot,
            f1: tpot * (1.0 - ((1.0 - 0.5) * xfc).cr_exp()) / (1.0 - 0.5),
            f2: ((1.0 + 0.5) * xfc).cr_exp(),
            f3: 1.0 - self.fc * (1.0 + 0.5),
            vcrit: vt * (vt / (ROOT2 * tsat)).cr_ln(),
            tthr,
            tbeta,
            bfac,
        }
    }
}

#[derive(Clone, Debug, Default)]
struct JfT {
    vt: f64,
    tsat: f64,
    tcgs: f64,
    tcgd: f64,
    tpot: f64,
    cordep: f64,
    f1: f64,
    f2: f64,
    f3: f64,
    vcrit: f64,
    tthr: f64,
    tbeta: f64,
    bfac: f64,
}

/// Gate diode (jfetload.c).
#[inline]
fn gate(v: f64, csat: f64, vtn: f64, gmin: f64) -> (f64, f64) {
    if v < -3.0 * vtn {
        let a = 3.0 * vtn / (v * E);
        let a = a * a * a;
        (-csat * (1.0 + a) + gmin * v, csat * 3.0 * a / v + gmin)
    } else {
        let e = exp_c(v / vtn);
        (csat * (e - 1.0) + gmin * v, csat * e / vtn + gmin)
    }
}

impl JfetModel {
    /// Drain current, Sydney University form (jfetload.c): (cdrain, gm, gds).
    fn ids(&self, t: &JfT, vgs: f64, vgd: f64) -> (f64, f64, f64) {
        let vds = vgs - vgd;
        let vto = t.tthr;
        let beta = t.tbeta * self.area;
        let l = self.lambda;
        let b = self.b;
        if vds >= 0.0 {
            let vgst = vgs - vto;
            if vgst <= 0.0 {
                return (0.0, 0.0, 0.0);
            }
            let betap = beta * (1.0 + l * vds);
            let mut bfac = t.bfac;
            if vgst >= vds {
                let apart = 2.0 * b + 3.0 * bfac * (vgst - vds);
                let cpart = vds * (vds * (bfac * vds - b) + vgst * apart);
                (betap * cpart, betap * vds * (apart + 3.0 * bfac * vgst), betap * (vgst - vds) * apart + beta * l * cpart)
            } else {
                bfac *= vgst;
                let gm = betap * vgst * (2.0 * b + 3.0 * bfac);
                let cpart = vgst * vgst * (b + bfac);
                (betap * cpart, gm, l * beta * cpart)
            }
        } else {
            let vgdt = vgd - vto;
            if vgdt <= 0.0 {
                return (0.0, 0.0, 0.0);
            }
            let betap = beta * (1.0 - l * vds);
            let mut bfac = t.bfac;
            if vgdt + vds >= 0.0 {
                let apart = 2.0 * b + 3.0 * bfac * (vgdt + vds);
                let cpart = vds * (-vds * (-bfac * vds - b) + vgdt * apart);
                let gm = betap * vds * (apart + 3.0 * bfac * vgdt);
                (betap * cpart, gm, betap * (vgdt + vds) * apart - beta * l * cpart - gm)
            } else {
                bfac *= vgdt;
                let gm = -betap * vgdt * (2.0 * b + 3.0 * bfac);
                let cpart = vgdt * vgdt * (b + bfac);
                (-betap * cpart, gm, l * beta * cpart - gm)
            }
        }
    }

    /// Gate junction charge (jfetload.c): (q, c).
    fn charge(&self, t: &JfT, v: f64, cz: f64) -> (f64, f64) {
        let twop = t.tpot + t.tpot;
        if v < t.cordep {
            let sarg = (1.0 - v / t.tpot).sqrt();
            (twop * cz * (1.0 - sarg), cz / sarg)
        } else {
            let czf2 = cz / t.f2;
            let fcpb2 = t.cordep * t.cordep;
            (cz * t.f1 + czf2 * (t.f3 * (v - t.cordep) + (v * v - fcpb2) / (twop + twop)), czf2 * (t.f3 + v / twop))
        }
    }
}

pub struct Jfet {
    /// d g s d' s'
    n: [usize; 5],
    pub md: JfetModel,
    t: JfT,
    h: [usize; 15],
    sgs: usize,
    sgd: usize,
    vgs: f64,
    vgd: f64,
    cg: f64,
    cd: f64,
    cgd: f64,
    gm: f64,
    gds: f64,
    ggs: f64,
    ggd: f64,
    /// flicker noise KF, AF (noise analysis)
    kf: f64,
    af: f64,
}

impl Jfet {
    pub fn new(p: &Part) -> Jfet {
        let md = JfetModel::from_part(p);
        let t = md.temp_update();
        let (d, g, s) = (p.nets[0], p.nets[1], p.nets[2]);
        Jfet { n: [d, g, s, d, s], md, t, h: [0; 15], sgs: 0, sgd: 0, vgs: 0.0, vgd: 0.0, cg: 0.0, cd: 0.0, cgd: 0.0, gm: 0.0, gds: 0.0, ggs: 0.0, ggd: 0.0, kf: crate::noise::kf_af(p).0, af: crate::noise::kf_af(p).1 }
    }
    fn volts(&self, x: &[f64]) -> (f64, f64) {
        let ty = self.md.ty();
        let [_, g, _, dp, sp] = self.n;
        (ty * (x[g] - x[sp]), ty * (x[g] - x[dp]))
    }
    /// Terminal currents (d, g, s) at a solution, plus the charge currents.
    fn currents(&self, x: &[f64], st: &States) -> (f64, f64) {
        let (vgs, vgd) = self.volts(x);
        let vtn = self.t.vt * self.md.n;
        let csat = self.t.tsat * self.md.area;
        let (cgs_, _) = gate(vgs, csat, vtn, 1e-12);
        let (cgd_, _) = gate(vgd, csat, vtn, 1e-12);
        let (cdrain, ..) = self.md.ids(&self.t, vgs, vgd);
        let qgs = st.cq(self.sgs);
        let qgd = st.cq(self.sgd);
        let ty = self.md.ty();
        let m = self.md.mult;
        // into the drain: cdrain - cgd - cqgd; into the gate: cgs + cgd + charges
        (m * ty * (cdrain - cgd_ - qgd), m * ty * (cgs_ + cgd_ + qgs + qgd))
    }
}

impl Device for Jfet {
    fn setup(&mut self, s: &mut Setup) {
        let [d, g, sn, ..] = self.n;
        // ngspice jfetset.c: internal nodes only for non-zero RD / RS
        let dp = if self.md.rd != 0.0 { s.internal("drain'") } else { d };
        let sp = if self.md.rs != 0.0 { s.internal("source'") } else { sn };
        self.n[3] = dp;
        self.n[4] = sp;
        let pairs = [(d, dp), (g, dp), (g, sp), (sn, sp), (dp, d), (dp, g), (dp, sp), (sp, g), (sp, sn), (sp, dp), (d, d), (g, g), (sn, sn), (dp, dp), (sp, sp)];
        for (k, &(r, c)) in pairs.iter().enumerate() {
            self.h[k] = s.entry(r, c);
        }
        self.sgs = s.state_charge();
        self.sgd = s.state_charge();
    }
    fn load(&mut self, cx: &mut LoadCtx) {
        let ty = self.md.ty();
        let t = &self.t;
        let (mut vgs, mut vgd);
        if cx.init {
            vgs = -1.0;
            vgd = -1.0;
        } else {
            let v = self.volts(cx.x);
            vgs = v.0;
            vgd = v.1;
            if cx.pred {
                self.vgs = vgs;
                self.vgd = vgd;
            }
            let (a, l1) = pnjlim(vgs, self.vgs, t.vt, t.vcrit);
            let (b, l2) = pnjlim(vgd, self.vgd, t.vt, t.vcrit);
            cx.noncon |= l1 || l2;
            vgs = fetlim(a, self.vgs, t.tthr);
            vgd = fetlim(b, self.vgd, t.tthr);
        }
        let vds = vgs - vgd;
        let vtn = t.vt * self.md.n;
        let csat = t.tsat * self.md.area;
        let (cgs_, mut ggs) = gate(vgs, csat, vtn, cx.gmin);
        let (mut cgd, mut ggd) = gate(vgd, csat, vtn, cx.gmin);
        let mut cg = cgs_ + cgd;
        let (cdrain, gm, gds) = self.md.ids(t, vgs, vgd);
        let mut cd = cdrain - cgd;
        let (qgs, capgs) = self.md.charge(t, vgs, t.tcgs * self.md.area);
        let (qgd, capgd) = self.md.charge(t, vgd, t.tcgd * self.md.area);
        let (cqgs, ag0) = cx.integrate(self.sgs, qgs);
        let (cqgd, _) = cx.integrate(self.sgd, qgd);
        ggs += ag0 * capgs;
        cg += cqgs;
        ggd += ag0 * capgd;
        cg += cqgd;
        cd -= cqgd;
        cgd += cqgd;
        self.vgs = vgs;
        self.vgd = vgd;
        self.cg = cg;
        self.cd = cd;
        self.cgd = cgd;
        self.gm = gm;
        self.gds = gds;
        self.ggs = ggs;
        self.ggd = ggd;
        let m = self.md.mult;
        let ceqgd = ty * (cgd - ggd * vgd);
        let ceqgs = ty * ((cg - cgd) - ggs * vgs);
        let cdreq = ty * ((cd + cgd) - gds * vds - gm * vgs);
        let [_, g, _, dp, sp] = self.n;
        cx.rhs[g] += m * (-ceqgs - ceqgd);
        cx.rhs[dp] += m * (-cdreq + ceqgd);
        cx.rhs[sp] += m * (cdreq + ceqgs);
        let gdpr = if self.md.rd != 0.0 { self.md.area / self.md.rd } else { 0.0 };
        let gspr = if self.md.rs != 0.0 { self.md.area / self.md.rs } else { 0.0 };
        let v = [
            -gdpr,
            -ggd,
            -ggs,
            -gspr,
            -gdpr,
            gm - ggd,
            -gds - gm,
            -ggs - gm,
            -gspr,
            -gds,
            gdpr,
            ggd + ggs,
            gspr,
            gdpr + gds + ggd,
            gspr + gds + gm + ggs,
        ];
        for (k, x) in v.iter().enumerate() {
            cx.m[self.h[k]] += m * x;
        }
    }
    fn noise(&self, x: &[f64], out: &mut Vec<crate::noise::NoiseSrc>) {
        // ngspice jfetnoi.c: RD, RS thermal, channel thermal 4kT (2/3) gm, flicker KF |Id|^AF / f (Id = drain current
        // less the gate-drain diode's)
        use crate::noise::NoiseSrc;
        let [d, _, s, dp, sp] = self.n;
        let temp = self.t.vt / super::KOQ;
        if d != dp && self.md.rd != 0.0 {
            out.push(NoiseSrc::thermal("rd", d, dp, self.md.area / self.md.rd, temp));
        }
        if s != sp && self.md.rs != 0.0 {
            out.push(NoiseSrc::thermal("rs", s, sp, self.md.area / self.md.rs, temp));
        }
        let (vgs, vgd) = self.volts(x);
        let csat = self.t.tsat * self.md.area;
        let (cgd, _) = gate(vgd, csat, self.t.vt * self.md.n, 1e-12);
        let (cdrain, gm, _) = self.md.ids(&self.t, vgs, vgd);
        out.push(NoiseSrc::thermal("id", dp, sp, 2.0 / 3.0 * gm.abs(), temp));
        out.push(NoiseSrc::flicker("flicker", dp, sp, self.kf, self.af, cdrain - cgd));
    }
    fn converged(&self, x: &[f64]) -> bool {
        let (vgs, vgd) = self.volts(x);
        let delvgs = vgs - self.vgs;
        let delvgd = vgd - self.vgd;
        let delvds = delvgs - delvgd;
        let cghat = self.cg + self.ggd * delvgd + self.ggs * delvgs;
        let cdhat = self.cd + self.gm * delvgs + self.gds * delvds - self.ggd * delvgd;
        let (rt, at) = crate::num::conv_tol();
        let ok1 = (cghat - self.cg).abs() < rt * cghat.abs().max(self.cg.abs()) + at;
        let ok2 = (cdhat - self.cd).abs() <= rt * cdhat.abs().max(self.cd.abs()) + at;
        ok1 && ok2
    }
    fn pin_currents(&self, x: &[f64], st: &States, out: &mut [f64]) {
        let (id, ig) = self.currents(x, st);
        out[0] = id;
        out[1] = ig;
        out[2] = -id - ig;
    }
    fn set_temp(&mut self, tc: f64) -> bool {
        self.md.temp = Some(tc + CTOK);
        self.t = self.md.temp_update();
        true
    }
    fn update(&mut self, p: &Part) -> Result<bool, Diag> {
        let md = JfetModel::from_part(p);
        if (md.rd != 0.0) != (self.md.rd != 0.0) || (md.rs != 0.0) != (self.md.rs != 0.0) || md.pjf != self.md.pjf {
            return Ok(false);
        }
        self.t = md.temp_update();
        self.md = md;
        Ok(true)
    }
    /// The gate junction charges at the present voltages: an edited cgs or cgd keeps the node voltages.
    fn charges(&self, x: &[f64]) -> Vec<(usize, f64)> {
        let (vgs, vgd) = self.volts(x);
        let t = &self.t;
        vec![(self.sgs, self.md.charge(t, vgs, t.tcgs * self.md.area).0), (self.sgd, self.md.charge(t, vgd, t.tcgd * self.md.area).0)]
    }
}

impl Jfet {
    /// The Faust export's view of this JFET (`export_faust::dk`).
    pub fn dk(&self) -> super::JfetDk {
        let (md, t) = (&self.md, &self.t);
        let m = md.mult;
        super::JfetDk {
            d: self.n[0],
            g: self.n[1],
            s: self.n[2],
            pjf: md.pjf,
            is: t.tsat * md.area * m,
            vtn: t.vt * md.n,
            vto: t.tthr,
            beta: t.tbeta * md.area * m,
            lambda: md.lambda,
            b: md.b,
            bfac: t.bfac,
            rd: if md.rd != 0.0 { md.rd / (md.area * m) } else { 0.0 },
            rs: if md.rs != 0.0 { md.rs / (md.area * m) } else { 0.0 },
        }
    }
    /// The gate-source and gate-drain capacitances at `vgs`, `vgd` (n-channel sense), times area and multiplier.
    pub fn dk_caps(&self, vgs: f64, vgd: f64) -> (f64, f64) {
        let (md, t) = (&self.md, &self.t);
        let k = md.area * md.mult;
        (md.charge(t, vgs, t.tcgs * k).1, md.charge(t, vgd, t.tcgd * k).1)
    }
}
