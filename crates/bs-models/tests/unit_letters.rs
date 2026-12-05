//! AT1 (21 Nov 2026): a number followed by the ampere letters (`1A`, `3.01789428908089E-04A`, `1Amp`, `0.6Ah`) in vendor
//! text. PSpice 23.1 (PSpice for TI, runs of D:/BetterSPICE-temp/agents/at1/psp) reads the letters as the unit and
//! ignores them in `.MODEL`, `.PARAM`, `{}` expressions and source values (`991.093a` is 991.093 there too); the PSpice
//! Reference Guide's scale table ends at F (femto), the LTspice help's at f, and both say unrecognised letters are
//! ignored. ngspice-47 reads `a` as atto (1e-18) in every one of those places and in every compatibility mode (none,
//! ps, lt, ltpsa, hs: only the RKM resistor value of lt / ltpsa ignores it), as its manual's scale table (2.1.3.2)
//! says, and so does HSPICE (`A = 1e-18`). Simulate hands the vendor text to ngspice through bs-models ngcompat, which
//! drops the ampere letters per the file's dialect; these tests run the whole accurate path (deck, ngcompat, ngspice).
//!
//! The table: strings x contexts x dialects, expected values from the PSpice runs (pspice, ltspice, generic files) and
//! from ngspice / HSPICE's own atto (hspice files). Then the parts that showed it: Vishay 30L30CT (VF at 15 A) and the
//! engineering-notation atto of Vishay VGSOT05, which stays atto (see ngcompat).

fn find_ng() -> bool {
    bs_ngspice::testing::ngspice_present("unit_letters")
}

/// V(OUT) of `vdc V1 -> pin a of subckt <model> (pins a o) -> o -> 1 ohm to ground`, the library text in `lib`.
fn v_out(lib: &str, model: &str, vin: f64, tag: &str) -> f64 {
    let dir = std::env::temp_dir().join(format!("bs-at1-{tag}-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("t.lib"), lib).unwrap();
    let json = format!(
        r#"{{"bsc":1,"name":"at1","parts":[
      {{"id":"V1","type":"vdc","pins":[[0,0],[0,4]],"p":{{"v":{vin}}}}},
      {{"id":"U1","type":"subckt","pins":[[0,0],[4,0]],"p":{{"model":"{model}","lib":"t.lib","pinout":"a:l o:r"}}}},
      {{"id":"R1","type":"res","pins":[[4,0],[4,4]],"p":{{"r":1}}}},
      {{"id":"G","type":"gnd","pins":[[0,4]]}},
      {{"id":"G2","type":"gnd","pins":[[4,4]]}}],"wires":[],"labels":[{{"name":"OUT","at":[4,0]}}]}}"#
    );
    let r = bs_models::accurate::simulate_accurate(&json, "op", &serde_json::json!({}), &dir).unwrap_or_else(|e| panic!("{model}: {e:?}"));
    let w: bs_ngspice::NgWaves = serde_json::from_value(r["waves"].clone()).unwrap();
    let v = w.get("V(OUT)").unwrap_or_else(|| panic!("no V(OUT): {r}")).values[0];
    if std::env::var("AT1_DEBUG").is_ok_and(|t| tag.starts_with(&t)) {
        eprintln!("{tag}: {}", r["netlist"].as_str().unwrap_or(""));
    }
    let _ = std::fs::remove_dir_all(&dir);
    v
}

/// V(A) of `idc I1 (i amperes into pin <pa>) -> vendor subcircuit -> pin <pk> to ground`.
fn v_forced(lib: &str, model: &str, npins: usize, pa: usize, pk: usize, i: f64, tag: &str) -> f64 {
    let dir = std::env::temp_dir().join(format!("bs-at1-{tag}-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("t.lib"), lib).unwrap();
    let pins: Vec<String> = (0..npins).map(|k| format!("[8,{}]", 4 * k)).collect();
    let pinout: Vec<String> = (0..npins).map(|k| format!("P{k}:r")).collect();
    let (a, k) = (4 * pa, 4 * pk);
    let json = format!(
        r#"{{"bsc":1,"name":"at1f","parts":[
      {{"id":"I1","type":"idc","pins":[[0,{a}],[0,40]],"p":{{"i":{i}}}}},
      {{"id":"U1","type":"subckt","pins":[{}],"p":{{"model":"{model}","lib":"t.lib","pinout":"{}","pinmap":{:?}}}}},
      {{"id":"G","type":"gnd","pins":[[0,40]]}},
      {{"id":"G2","type":"gnd","pins":[[20,{k}]]}}],
      "wires":[[0,{a},8,{a}],[8,{k},20,{k}]],"labels":[{{"name":"A","at":[8,{a}]}}]}}"#,
        pins.join(","),
        pinout.join(" "),
        (0..npins).collect::<Vec<_>>()
    );
    let r = bs_models::accurate::simulate_accurate(&json, "op", &serde_json::json!({}), &dir).unwrap_or_else(|e| panic!("{model}: {e:?}"));
    let w: bs_ngspice::NgWaves = serde_json::from_value(r["waves"].clone()).unwrap_or_else(|e| panic!("{model}: {e} {r}"));
    let v = w.get("V(A)").unwrap_or_else(|| panic!("no V(A): {r}")).values[0];
    let _ = std::fs::remove_dir_all(&dir);
    v
}

fn close(a: f64, b: f64) -> bool {
    (a - b).abs() <= 1e-6 * a.abs().max(b.abs()) + 1e-30
}

/// Marker cards that make the dialect vote of bs-models (parse.rs `vote`) pick each dialect, and the way that dialect
/// writes subcircuit parameters.
fn dialect_text(d: &str) -> (&'static str, &'static str) {
    match d {
        "pspice" => ("", " params:"),
        "ltspice" => (".model MV VDMOS(Vto=1)\n", ""),
        // HSPICE's quoted expressions, enough of them to outvote the PSpice `VALUE=` of the test cards
        "hspice" => (".param hs1='1+1'\n.param hs2='1+2'\n.param hs3='1+3'\n.param hs4='1+4'\n.param hs5='1+5'\n", ""),
        _ => ("", ""),
    }
}

#[test]
fn ampere_letters_read_per_dialect() {
    if !find_ng() {
        return;
    }
    // (text, value in PSpice / LTspice / generic text, value in HSPICE text)
    let rows: &[(&str, f64, f64)] = &[
        ("1A", 1.0, 1e-18),
        ("2.5A", 2.5, 2.5e-18),
        ("3.0E-04A", 3e-4, 3e-22),
        ("1Amp", 1.0, 1e-18),
        ("1Adc", 1.0, 1e-18),
        ("0.6Ah", 0.6, 0.6e-18),
        ("1mA", 1e-3, 1e-3),
        ("1fA", 1e-15, 1e-15),
        ("2.2uA", 2.2e-6, 2.2e-6),
    ];
    let mut bad = vec![];
    for dialect in ["pspice", "ltspice", "generic", "hspice"] {
        let (marker, kw) = dialect_text(dialect);
        for (k, &(text, pv, hv)) in rows.iter().enumerate() {
            let want = if dialect == "hspice" { hv } else { pv };
            // a subcircuit parameter (with a unit on another number of the card, as vendor headers write them), an
            // expression, a source value
            let lib = format!(
                "{marker}.subckt UP a o{kw} P={text} Q=5V\nG1 0 o VALUE={{P}}\n.ends\n.subckt UE a o\nG1 0 o VALUE={{2*{text}}}\n.ends\n.subckt US a o\nI1 0 o DC {text}\n.ends\n"
            );
            for (model, mult) in [("UP", 1.0), ("UE", 2.0), ("US", 1.0)] {
                let tag = format!("{dialect}-{k}-{model}");
                let got = v_out(&lib, model, 0.0, &tag);
                if !close(got, want * mult) {
                    bad.push(format!("{dialect} {model} {text}: {got:e}, want {:e}", want * mult));
                }
            }
        }
    }
    assert!(bad.is_empty(), "{} differences:\n{}", bad.len(), bad.join("\n"));
}

#[test]
fn ampere_letters_on_model_current_parameters() {
    if !find_ng() {
        return;
    }
    // diode IS through 0.3 V: I = IS * (exp(0.3 / vt) - 1), measured against IS = 1 on the same deck (ngspice's GMIN,
    // 1e-12 S across the junction, is 0.03 % of the 1e-14 A diode's current there)
    let deck = |is: &str, marker: &str, name: &str| format!("{marker}.subckt {name} a o\nVS a m 0\nD1 m 0 DX\n.model DX D(IS={is} N=1 BV=50V)\nG1 0 o VALUE={{I(VS)}}\n.ends\n");
    for dialect in ["pspice", "ltspice", "generic", "hspice"] {
        let (marker, _) = dialect_text(dialect);
        let marker = if dialect == "pspice" { ".subckt PSMARK a params: k=1\n.ends\n" } else { marker };
        let n1 = format!("UM1{dialect}");
        let unit = v_out(&deck("1", marker, &n1), &n1, 0.3, &format!("m1-{dialect}"));
        for (j, (text, pv, hv)) in [("1E-14A", 1e-14, 1e-32), ("3.01789428908089E-04A", 3.01789428908089e-4, 3.01789428908089e-22), ("2.52n", 2.52e-9, 2.52e-9)].into_iter().enumerate() {
            let want = if dialect == "hspice" { hv } else { pv };
            let name = format!("UM{j}x{dialect}");
            let got = v_out(&deck(text, marker, &name), &name, 0.3, &format!("m-{dialect}-{j}"));
            let ok = if want < 1e-20 { got.abs() < 1e-11 } else { (got - unit * want).abs() <= 1e-3 * (unit * want).abs() };
            assert!(ok, "{dialect} IS={text}: {got:e}, want {:e} (atto: GMIN's 3e-13 A only)", unit * want);
        }
    }
}

/// Vishay 30L30CT (microcap-12 vishaydiode.lib, PSpice): `IS=3.01789428908089E-04A ... IBV=0.40837541124234A`. With the
/// letters read as atto (ngspice on the raw text) VF at 15 A is 1.648 V; the datasheet's maximum is 0.46 V.
#[test]
fn vishay_30l30ct_forward_voltage() {
    if !find_ng() {
        return;
    }
    let lib = "\
.SUBCKT 30l30ct ANO CAT
D1 ANO 1 DMOD (0.08936)
*Define diode model
.MODEL DMOD D(IS=3.01789428908089E-04A,N=1.12506549677918,BV=35V,
+ IBV=0.40837541124234A,RS= 0.000285952,CJO=3.65460570356249E-08,
+ VJ=0.934944724736772,XTI=2, EG=0.674450307828855)
*Implementation of VCG2T
VX 1 2 DC 0V
R1 2 CAT TRES 1E-6
.MODEL TRES RES(R=1,TC1=11.2856367229303)
GP1 ANO CAT VALUE={-ABS(I(VX))*(EXP((((-2.138249E-03/11.28564)*((V(2,CAT)*1E6)/(I(VX)+1E-6)-
+ 1))+1)*9.434315E-02*ABS(V(ANO,CAT)))-1)}
.ENDS 30l30ct
";
    let vf = v_forced(lib, "30l30ct", 2, 0, 1, 15.0, "30l30ct");
    assert!(vf > 0.40 && vf < 0.46, "30L30CT VF at 15 A: {vf} V (datasheet max 0.46 V; 1.648 V with IS read as atto)");
}

/// Vishay VGSOT05 (2025, PSpice): engineering notation, `IS=991.093a` meant as atto. Read as amperes (the PSpice
/// reading, and what ngcompat made of it before AT1) the diode has IS = 991 A: 1.4 mV at 1 A forward and about 1 uV at
/// 1 mA reverse. The datasheet: forward clamping 1.0 V typ / 1.2 V max at 1 A, VBR 6 to 8 V (6.8 typ) at 1 mA.
#[test]
fn vishay_vgsot05_engineering_atto() {
    if !find_ng() {
        return;
    }
    let lib = "\
.SUBCKT VGSOT05 1 2 3 params: T_ABS=25
*
D1 1 3\tDF
DCC 1 3 DC
*
.model DF D
*
+IS=991.093a
+N=980.509m
+ISR=0
+NR=1
+IKF=98.9938m
+RS=1m
+BV=6.67797
+NBV=285.066m
+IBVL=1.2596u
+NBVL=10.578
+TBV1=1a
+TBV2=1a
+EG=1.11
+XTI=3
+TRS1=100u
+TRS2=100u
+CJ0=0
+T_ABS={T_ABS}
*
.model DC D
*
+CJ0=278.469p
+M=332.832m
+VJ=673.429m
+IS=0
+ISR=0
+BV=1T
*
.ENDS VGSOT05
";
    let vf = v_forced(lib, "VGSOT05", 3, 0, 2, 1.0, "vgsot05f");
    assert!(vf > 0.8 && vf < 1.2, "VGSOT05 forward at 1 A: {vf} V (datasheet <= 1.2 V)");
    let vbr = v_forced(lib, "VGSOT05", 3, 2, 0, 1e-3, "vgsot05r");
    assert!(vbr > 6.0 && vbr < 8.0, "VGSOT05 VBR at 1 mA: {vbr} V (datasheet 6 to 8 V)");
}

