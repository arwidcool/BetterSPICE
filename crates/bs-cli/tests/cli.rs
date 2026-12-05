//! End-to-end tests of the `bspice` binary: validate, tran, render, MCP handshake, control-API hub.
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::time::Duration;

/// A port nothing listens on right now. "1" was used for this, but the real-app scripts start the app on BSPICE_PORT=1 (D40).
fn free_port() -> String {
    std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port().to_string()
}

fn bin() -> PathBuf {
    PathBuf::from(env!("CARGO_BIN_EXE_bspice"))
}

fn fixture(name: &str) -> String {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests").join("fixtures").join(name).to_string_lossy().to_string()
}

fn not_implemented(stdout: &str) -> bool {
    stdout.contains("not implemented yet")
}

/// A client that connects to the control API and never finishes the handshake is dropped, not kept for good.
#[test]
fn a_silent_connection_is_closed() {
    use std::io::Read;
    let hub = bs_cli::hub::Hub::new("t".repeat(16), None, false, "test");
    let l = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let port = l.local_addr().unwrap().port();
    drop(l);
    hub.listen(port).unwrap();
    let mut s = std::net::TcpStream::connect(("127.0.0.1", port)).unwrap();
    s.set_read_timeout(Some(Duration::from_secs(20))).unwrap();
    let t0 = std::time::Instant::now();
    let mut b = [0u8; 16];
    let n = s.read(&mut b).unwrap_or(0);
    assert_eq!(n, 0, "the server closes the socket");
    assert!(t0.elapsed() < Duration::from_secs(15), "took {:?}", t0.elapsed());
}

/// Part ids that clean up to one element name: ngspice stopped with "device already exists". The exported netlist runs,
/// and verify compares the right vectors, also of a renamed source (the sweep and the current).
#[test]
fn parts_whose_ids_clean_up_alike_verify() {
    let dir = std::env::temp_dir().join(format!("bs-cli-names-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    for (name, a, b, v2) in [("case", "R1", "r1", "v1"), ("clean", "R-1", "R_1", "V-1"), ("letter", "R7", "7", "1"), ("sheet", "S1/R1", "S1_R1", "V_1")] {
        let doc = json!({"bsc": 1, "name": name, "sim": {"simulate": {"stop": 1e-3, "maxStep": 1e-5}}, "parts": [
            {"id": "V1", "type": "vdc", "pins": [[0, 0], [0, 8]], "p": {"v": 10}},
            {"id": a, "type": "res", "pins": [[0, 0], [4, 0]], "p": {"r": 1000}},
            {"id": b, "type": "res", "pins": [[4, 0], [0, 8]], "p": {"r": 3000}},
            {"id": v2, "type": "vdc", "pins": [[8, 0], [0, 8]], "p": {"v": 2}},
            {"id": "R9", "type": "res", "pins": [[8, 0], [0, 8]], "p": {"r": 1000}},
            {"id": "G", "type": "gnd", "pins": [[0, 8]]}], "wires": [], "labels": [{"name": "OUT", "at": [4, 0]}]});
        let f = dir.join(format!("{name}.bsc"));
        std::fs::write(&f, doc.to_string()).unwrap();
        let spec = json!({"analyses": [{"type": "op"}, {"type": "dc", "source": v2, "start": 0, "stop": 2, "step": 1}]});
        std::fs::write(dir.join(format!("{name}.verify.json")), spec.to_string()).unwrap();
        let out = Command::new(bin()).args(["verify", &f.to_string_lossy()]).env("BSPICE_PORT", free_port()).env("BSPICE_PSPICE", "off").output().unwrap();
        let text = String::from_utf8_lossy(&out.stdout);
        if text.contains("ngspice") && text.contains("not found") {
            return; // no ngspice here
        }
        assert!(!text.contains("already exists"), "{name}: {text}");
        assert!(out.status.success(), "{name}: {text} {}", String::from_utf8_lossy(&out.stderr));
    }
    let _ = std::fs::remove_dir_all(&dir);
}

/// `verify <file> --all` on one circuit without a sidecar whose parts are not exported: nothing is compared, so the
/// output is a SKIP with the reason and the exit code is 1, never "0 / 0 circuits ... pass" with exit 0.
#[test]
fn verify_of_one_file_that_compares_nothing_is_a_skip_not_a_pass() {
    let dir = std::env::temp_dir().join(format!("bs-cli-verify-skip-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let doc = json!({"bsc": 1, "name": "relay-only", "sim": {"simulate": {"stop": 1e-2, "maxStep": 1e-4}}, "parts": [
        {"id": "V1", "type": "vdc", "pins": [[0, 0], [0, 8]], "p": {"v": 5}},
        {"id": "K1", "type": "relay", "variant": "spst_no", "pins": [[0, 0], [0, 8], [0, 0], [4, 0]], "p": {}},
        {"id": "R1", "type": "res", "pins": [[4, 0], [0, 8]], "p": {"r": 1000}},
        {"id": "G", "type": "gnd", "pins": [[0, 8]]}], "wires": [], "labels": [{"name": "OUT", "at": [4, 0]}]});
    let f = dir.join("relay-only.bsc");
    std::fs::write(&f, doc.to_string()).unwrap();
    let out = Command::new(bin()).args(["verify", &f.to_string_lossy(), "--all"]).env("BSPICE_PORT", free_port()).env("BSPICE_PSPICE", "off").stdin(std::process::Stdio::null()).output().unwrap();
    let text = String::from_utf8_lossy(&out.stdout);
    assert!(text.contains("SKIP: nothing was compared with ngspice (1 of 1 circuit(s) skipped)"), "{text}");
    assert!(text.contains("relay-only: approximate-class parts are not compared point by point: K1 (relay)"), "{text}");
    assert!(!text.contains("0 / 0 circuits"), "{text}");
    assert_eq!(out.status.code(), Some(1), "{text}");
    let _ = std::fs::remove_dir_all(&dir);
}

/// The reader of a pipe goes away (`bspice ... | head -1`): no Rust panic, no exit code 101.
#[test]
fn a_closed_stdout_is_not_a_panic() {
    let dir = std::env::temp_dir().join(format!("bs-cli-pipe-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    // many diagnostic lines, more than a pipe buffer holds
    for i in 0..400 {
        std::fs::copy(fixture("noground.bsc"), dir.join(format!("n{i}.bsc"))).unwrap();
    }
    let mut c = Command::new(bin()).args(["validate", &dir.to_string_lossy()]).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().unwrap();
    drop(c.stdout.take());
    let out = c.wait_with_output().unwrap();
    let _ = std::fs::remove_dir_all(&dir);
    let err = String::from_utf8_lossy(&out.stderr);
    assert!(!err.contains("panicked"), "{err}");
    assert_ne!(out.status.code(), Some(101), "{err}");
}

#[test]
fn validate_ok_and_errors() {
    let ok = Command::new(bin()).args(["validate", &fixture("rc.bsc")]).output().unwrap();
    assert!(ok.status.success(), "rc.bsc should validate: {}", String::from_utf8_lossy(&ok.stdout));

    let bad = Command::new(bin()).args(["validate", &fixture("noground.bsc")]).output().unwrap();
    assert_eq!(bad.status.code(), Some(1));
    let line = String::from_utf8_lossy(&bad.stdout);
    let first: Value = serde_json::from_str(line.lines().next().expect("a diag line")).unwrap();
    assert_eq!(first["code"], "E_NO_GROUND");
    assert!(first["file"].as_str().unwrap().ends_with("noground.bsc"));
    assert!(!first["fix"].as_str().unwrap().is_empty());

    let dir = Command::new(bin()).args(["validate", &PathBuf::from(fixture("rc.bsc")).parent().unwrap().to_string_lossy()]).output().unwrap();
    assert_eq!(dir.status.code(), Some(1), "folder with one bad file exits 1");

    let missing = Command::new(bin()).args(["validate", "no/such/file.bsc"]).output().unwrap();
    assert_eq!(missing.status.code(), Some(1));
    assert!(String::from_utf8_lossy(&missing.stdout).contains("does not exist"));
}

#[test]
fn tran_rc_step() {
    let out = Command::new(bin()).args(["tran", &fixture("rc.bsc"), "--stop", "5m", "--max-step", "10u", "--out", "json"]).output().unwrap();
    let stdout = String::from_utf8_lossy(&out.stdout);
    if not_implemented(&stdout) {
        eprintln!("skipping: engine transient not implemented yet");
        return;
    }
    assert!(out.status.success(), "{stdout}");
    let v: Value = serde_json::from_str(&stdout).unwrap();
    let t: Vec<f64> = v["t"].as_array().unwrap().iter().map(|x| x.as_f64().unwrap()).collect();
    let s = v["series"].as_array().unwrap().iter().find(|s| s["name"].as_str().unwrap().eq_ignore_ascii_case("V(OUT)")).expect("V(OUT) series");
    let y: Vec<f64> = s["values"].as_array().unwrap().iter().map(|x| x.as_f64().unwrap()).collect();
    // The vdc source is on from t = 0, so the DC operating point already has C charged: V(OUT) = 1 V throughout.
    // (A step response needs a pulse source; this checks the analysis runs and reports the right node.)
    assert_eq!(t.len(), y.len());
    assert!((y.last().unwrap() - 1.0).abs() < 1e-3, "V(OUT) final = {}", y.last().unwrap());

    let csv = Command::new(bin()).args(["tran", &fixture("rc.bsc"), "--out", "csv"]).output().unwrap();
    let text = String::from_utf8_lossy(&csv.stdout);
    assert!(text.lines().next().unwrap().starts_with("time,"));
}

#[test]
fn render_png() {
    let out = std::env::temp_dir().join(format!("bspice-render-{}.png", std::process::id()));
    let r = Command::new(bin()).args(["render", &fixture("rc.bsc"), "--png", &out.to_string_lossy()]).output().unwrap();
    assert!(r.status.success(), "{}", String::from_utf8_lossy(&r.stdout));
    let bytes = std::fs::read(&out).unwrap();
    assert_eq!(&bytes[1..4], b"PNG");
    let _ = std::fs::remove_file(out);
}

/// Spawn `bspice mcp` (pointed at an unused port so it runs headless) and talk MCP.
#[test]
fn mcp_handshake_and_headless_tools() {
    let mut child = Command::new(bin())
        .arg("mcp")
        .env("BSPICE_PORT", "47999")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let mut stdin = child.stdin.take().unwrap();
    let mut out = BufReader::new(child.stdout.take().unwrap());
    fn send(stdin: &mut std::process::ChildStdin, out: &mut BufReader<std::process::ChildStdout>, msg: Value) -> Value {
        writeln!(stdin, "{msg}").unwrap();
        stdin.flush().unwrap();
        let mut line = String::new();
        out.read_line(&mut line).unwrap();
        serde_json::from_str(&line).unwrap_or_else(|e| panic!("bad reply {line:?}: {e}"))
    }
    macro_rules! rpc {
        ($m:expr) => {
            send(&mut stdin, &mut out, $m)
        };
    }
    let init = rpc!(json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"test","version":"0"}}}));
    assert_eq!(init["id"], 1);
    assert_eq!(init["result"]["protocolVersion"], "2025-06-18");
    assert_eq!(init["result"]["serverInfo"]["name"], "bspice");
    assert!(init["result"]["capabilities"]["tools"].is_object());
    // notification: no reply expected, so send it together with the next request
    writeln!(stdin, "{}", json!({"jsonrpc":"2.0","method":"notifications/initialized"})).unwrap();
    let list = rpc!(json!({"jsonrpc":"2.0","id":2,"method":"tools/list"}));
    let tools = list["result"]["tools"].as_array().unwrap();
    for name in ["open_circuit", "get_circuit", "apply", "add_part", "add_wire", "set_param", "delete", "simulate", "get_waveform", "screenshot", "list_parts", "list_examples"] {
        assert!(tools.iter().any(|t| t["name"] == name), "missing tool {name}");
    }
    assert!(tools.iter().all(|t| t["inputSchema"]["type"] == "object"));

    // headless editing on a copy of the fixture
    let tmp = std::env::temp_dir().join(format!("bspice-mcp-{}.bsc", std::process::id()));
    std::fs::copy(fixture("rc.bsc"), &tmp).unwrap();
    let open = rpc!(json!({"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"open_circuit","arguments":{"path": tmp.to_string_lossy()}}}));
    assert!(open["result"]["isError"].is_null(), "{open}");
    let add = rpc!(json!({"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"add_part","arguments":{"type":"res","at":[10,0],"p":{"r":2200}}}}));
    let text = add["result"]["content"][0]["text"].as_str().unwrap();
    assert!(text.contains("R2"), "{text}");
    let saved: Value = serde_json::from_str(&std::fs::read_to_string(&tmp).unwrap()).unwrap();
    assert!(saved["parts"].as_array().unwrap().iter().any(|p| p["id"] == "R2"), "edit written to the file");
    let bad = rpc!(json!({"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"delete","arguments":{"ids":["Q9"]}}}));
    assert_eq!(bad["result"]["isError"], true);
    assert!(bad["result"]["content"][0]["text"].as_str().unwrap().contains("Q9"));
    let view = rpc!(json!({"jsonrpc":"2.0","id":6,"method":"tools/call","params":{"name":"view_focus","arguments":{"ids":["R1"]}}}));
    assert_eq!(view["result"]["isError"], true, "view tools need the app");
    let shot = rpc!(json!({"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"name":"screenshot","arguments":{}}}));
    assert_eq!(shot["result"]["content"][0]["type"], "image");
    let unknown = rpc!(json!({"jsonrpc":"2.0","id":8,"method":"nope"}));
    assert_eq!(unknown["error"]["code"], -32601);
    drop(stdin);
    let _ = child.wait();
    let _ = std::fs::remove_file(tmp);
}

/// Control-API hub: auth, forwarding to a fake UI, replies, event fan-out with subscription.
#[test]
fn hub_forwards_and_streams_events() {
    use bs_cli::hub::{Hub, UiLink, UiRequest};
    use std::sync::{Arc, Mutex};

    struct FakeUi(Mutex<Vec<UiRequest>>);
    impl UiLink for FakeUi {
        fn send(&self, req: &UiRequest) -> Result<(), String> {
            self.0.lock().unwrap().push(req.clone());
            Ok(())
        }
    }
    let port = 47811;
    let hub = Hub::new("secret-token-123456".into(), None, false, "test");
    let ui = Arc::new(FakeUi(Mutex::new(vec![])));
    hub.set_ui(ui.clone());
    hub.emit("bridge.ready", json!({}));
    hub.listen(port).unwrap();

    // the fake UI answers every request it gets
    {
        let hub = hub.clone();
        let ui = ui.clone();
        std::thread::spawn(move || loop {
            let reqs: Vec<UiRequest> = ui.0.lock().unwrap().drain(..).collect();
            for r in reqs {
                if r.method == "get_circuit" {
                    hub.reply(r.rid, Some(json!({"author": r.author, "doc": {"bsc": 1}})), None);
                } else {
                    hub.reply(r.rid, None, Some(json!({"code": -32601, "message": "no"})));
                }
            }
            std::thread::sleep(Duration::from_millis(5));
        });
    }

    // malformed requests get Invalid Request, not "no window" (or silence)
    {
        let (mut ws, _) = tungstenite::connect(format!("ws://127.0.0.1:{port}/?token=secret-token-123456")).unwrap();
        for raw in [r#"{"id":1}"#, r#"{"id":2,"method":5}"#, "[]", "{}"] {
            ws.send(tungstenite::Message::text(raw)).unwrap();
            let r: Value = serde_json::from_str(&ws.read().unwrap().into_text().unwrap()).unwrap();
            assert_eq!(r["error"]["code"], -32600, "{raw}: {r}");
        }
    }

    // wrong token
    let (mut bad, _) = tungstenite::connect(format!("ws://127.0.0.1:{port}/?token=wrong")).unwrap();
    bad.send(tungstenite::Message::text(json!({"jsonrpc":"2.0","id":1,"method":"get_circuit"}).to_string())).unwrap();
    let r: Value = serde_json::from_str(&bad.read().unwrap().into_text().unwrap()).unwrap();
    assert_eq!(r["error"]["code"], -32001);
    assert!(r["error"]["message"].as_str().unwrap().contains("token"));

    let (mut ws, _) = tungstenite::connect(format!("ws://127.0.0.1:{port}/?token=secret-token-123456&agent=tester")).unwrap();
    let mut call = |id: u64, method: &str, params: Value| -> Value {
        ws.send(tungstenite::Message::text(json!({"jsonrpc":"2.0","id":id,"method":method,"params":params}).to_string())).unwrap();
        loop {
            let v: Value = serde_json::from_str(&ws.read().unwrap().into_text().unwrap()).unwrap();
            if v["id"] == id {
                return v;
            }
        }
    };
    let hello = call(1, "hello", json!({}));
    assert_eq!(hello["result"]["author"], "ai:tester");
    assert_eq!(hello["result"]["ui"], true);
    let gc = call(2, "get_circuit", json!({}));
    assert_eq!(gc["result"]["author"], "ai:tester", "UI saw the agent as author");
    // UI says method not found -> hub answers list_examples natively (or explains why it cannot)
    let ex = call(3, "list_examples", json!({}));
    assert!(ex.get("result").is_some() || ex["error"]["message"].as_str().unwrap().contains("examples"), "{ex}");
    let sub = call(4, "subscribe", json!({"events": ["circuit.changed", "sim.frame"]}));
    assert!(sub["result"]["subscribed"].is_array());
    let bad_sub = call(5, "subscribe", json!({"events": ["nope"]}));
    assert_eq!(bad_sub["error"]["code"], -32602);
    let _ = call(6, "subscribe", json!({"events": ["circuit.changed", "sim.frame"]}));

    hub.emit("circuit.changed", json!({"ops": [{"op": "del", "ids": ["R1"]}], "author": "user"}));
    hub.emit("selection.changed", json!({"ids": []})); // not subscribed
    for i in 0..5 {
        hub.emit("sim.frame", json!({"t": i})); // throttled: only the first within 100 ms
    }
    let mut got = vec![];
    if let tungstenite::stream::MaybeTlsStream::Plain(s) = ws.get_mut() {
        s.set_read_timeout(Some(Duration::from_millis(300))).unwrap();
    }
    while let Ok(m) = ws.read() {
        if let Ok(t) = m.into_text() {
            got.push(serde_json::from_str::<Value>(&t).unwrap());
        }
    }
    let names: Vec<&str> = got.iter().filter_map(|v| v["method"].as_str()).collect();
    assert_eq!(names.iter().filter(|n| **n == "circuit.changed").count(), 1, "{names:?}");
    assert_eq!(names.iter().filter(|n| **n == "sim.frame").count(), 1, "sim.frame throttled: {names:?}");
    assert!(!names.contains(&"selection.changed"));
}

/// export-spice -> ngspice .op matches the engine's operating point (needs the exporter and the DLL).
#[cfg(feature = "spice-export")]
#[test]
fn engine_op_matches_ngspice() {
    if bs_ngspice::find_library().is_none() {
        eprintln!("skipping: ngspice DLL missing (scripts/fetch-ngspice.ps1)");
        return;
    }
    let json = std::fs::read_to_string(fixture("rc.bsc")).unwrap();
    let ours = bs_cli::sim::simulate(&json, "op", &json!({})).unwrap();
    let net = bs_cli::sim::export_spice(&json).unwrap();
    let ng = bs_cli::ngspice::run_ngspice(&net, Some(".op")).unwrap();
    let names = ours["net_names"].as_array().unwrap();
    for (i, n) in names.iter().enumerate().skip(1) {
        let v = ours["node_v"][i].as_f64().unwrap();
        // the exporter sanitizes net names for SPICE ("N@0,0" -> "N_0_0", "S1/VIN" -> "S1_VIN")
        let spice: String = n.as_str().unwrap().chars().map(|ch| if ch.is_ascii_alphanumeric() || ch == '_' { ch } else { '_' }).collect();
        let s = ng.get(&format!("V({spice})")).unwrap_or_else(|| panic!("ngspice has no node {n} (as {spice})"));
        assert!((v - s.values[0]).abs() < 1e-6, "node {n}: engine {v}, ngspice {}", s.values[0]);
    }
}

/// B-14: `bspice parts validate` (docs/BSPART.md) exits 1 with exact errors naming the JSON path.
#[test]
fn parts_validate_reports_exact_errors() {
    let dir = std::env::temp_dir().join(format!("bspice-parts-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let bad = dir.join("bad.bspart");
    std::fs::write(&bad, r#"{"bspart":"1.0","kind":"passive.resistor"}"#).unwrap();
    let out = Command::new(bin()).args(["parts", "validate", &bad.to_string_lossy()]).output().unwrap();
    assert_eq!(out.status.code(), Some(1), "{}", String::from_utf8_lossy(&out.stdout));
    let text = String::from_utf8_lossy(&out.stdout);
    let first: Value = serde_json::from_str(text.lines().next().unwrap()).unwrap();
    assert_eq!(first["code"], "E_PART");
    assert!(first["message"].as_str().unwrap().starts_with("identity.mpn"), "{first}");
    assert!(first["file"].as_str().unwrap().ends_with("bad.bspart"));
    let missing = Command::new(bin()).args(["parts", "validate", "no/such.bspart"]).output().unwrap();
    assert_eq!(missing.status.code(), Some(1));
    let _ = std::fs::remove_dir_all(&dir);
}

/// A non-ASCII agent name travels percent-encoded in the connect URL and comes back intact; long analyses get
/// a long window timeout (the hub used to give up on `simulate` after 30 s although `bspice mcp` waits 600 s).
#[test]
fn hub_decodes_agent_names_and_waits_long_for_analyses() {
    use bs_cli::hub::{pct_encode, ui_timeout, Hub, UI_TIMEOUT};
    let hub = Hub::new("secret-token-abcdef".into(), None, false, "test");
    hub.listen(47812).unwrap();
    let url = format!("ws://127.0.0.1:47812/?token=secret-token-abcdef&agent={}", pct_encode("Claud\u{e9} \u{65e5}"));
    let (mut ws, _) = tungstenite::connect(url).unwrap();
    ws.send(tungstenite::Message::text(json!({"jsonrpc":"2.0","id":1,"method":"hello","params":{}}).to_string())).unwrap();
    let r: Value = serde_json::from_str(&ws.read().unwrap().into_text().unwrap()).unwrap();
    assert_eq!(r["result"]["agent"], "Claud\u{e9} \u{65e5}", "{r}");
    assert_eq!(ui_timeout("simulate"), Duration::from_secs(600));
    assert_eq!(ui_timeout("run_analysis"), Duration::from_secs(600));
    assert_eq!(ui_timeout("apply"), UI_TIMEOUT);
}

/// A file named on the command line is validated whatever its extension (it used to be skipped with a warning
/// and exit 0, so a broken circuit saved as `.json` looked fine).
#[test]
fn validate_checks_an_explicitly_named_file_with_any_extension() {
    let dir = std::env::temp_dir().join(format!("bspice-validate-ext-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let f = dir.join("circuit.json");
    std::fs::write(&f, r#"{"bsc":1,"name":"no ground","parts":[{"id":"R1","type":"res","pins":[[0,0],[4,0]],"p":{"r":1000}}],"wires":[],"labels":[]}"#).unwrap();
    let out = Command::new(bin()).args(["validate", &f.to_string_lossy()]).output().unwrap();
    assert_eq!(out.status.code(), Some(1), "{}", String::from_utf8_lossy(&out.stdout));
    assert!(String::from_utf8_lossy(&out.stdout).contains("E_NO_GROUND"));
    let _ = std::fs::remove_dir_all(&dir);
}

/// `bspice import --flat <file>`: a boolean switch before the file used to swallow it as its value.
#[test]
fn import_switch_before_the_file_keeps_the_file() {
    let out = Command::new(bin()).args(["import", "--flat", "no/such/board.kicad_sch"]).output().unwrap();
    let err = String::from_utf8_lossy(&out.stderr);
    assert!(err.contains("cannot read") && err.contains("board.kicad_sch"), "the file argument was lost: {err}");
}

/// `bspice parts list <missing folder>` answered "0 part(s)" with exit 0, which looks like an empty library.
#[test]
fn parts_list_of_a_missing_folder_fails() {
    let out = Command::new(bin()).args(["parts", "list", "no/such/folder"]).output().unwrap();
    assert_eq!(out.status.code(), Some(1), "{}", String::from_utf8_lossy(&out.stderr));
    assert!(String::from_utf8_lossy(&out.stderr).contains("not a folder"));
}

/// `--fstop inf` reached bs-engine and panicked (exit 101); it is a usage error now.
#[test]
fn ac_with_an_infinite_limit_is_a_diag_not_a_panic() {
    let out = Command::new(bin()).args(["ac", &fixture("rc.bsc"), "--source", "V1", "--fstop", "inf"]).output().unwrap();
    assert_eq!(out.status.code(), Some(1), "{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
    assert!(String::from_utf8_lossy(&out.stdout).contains("E_PARAM"));
}

fn scratch(name: &str) -> PathBuf {
    let d = std::env::temp_dir().join(format!("bs-cli-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&d);
    std::fs::create_dir_all(&d).unwrap();
    d
}

fn run(args: &[&str]) -> (Option<i32>, String, String) {
    let o = Command::new(bin()).args(args).output().unwrap();
    (o.status.code(), String::from_utf8_lossy(&o.stdout).into_owned(), String::from_utf8_lossy(&o.stderr).into_owned())
}

/// A .bsc saved by Notepad starts with a UTF-8 byte-order mark: validate / op reported "not valid JSON at line 1,
/// column 1". Non-UTF-8 files and folders got "stream did not contain valid UTF-8 ... Check file permissions" and
/// "Access is denied".
#[test]
fn bom_non_utf8_and_folder_inputs() {
    let d = scratch("enc");
    let bom = d.join("bom.bsc");
    std::fs::write(&bom, [&[0xEF, 0xBB, 0xBF][..], std::fs::read(fixture("rc.bsc")).unwrap().as_slice()].concat()).unwrap();
    let b = bom.to_string_lossy().to_string();
    assert_eq!(run(&["validate", &b]).0, Some(0));
    let (code, out, _) = run(&["op", &b]);
    assert_eq!(code, Some(0), "{out}");
    assert!(out.contains("\"node_v\""));
    assert_eq!(run(&["export-spice", &b]).0, Some(0));

    let latin = d.join("latin.bsc");
    std::fs::write(&latin, b"{\"name\":\"caf\xE9\"}").unwrap();
    let (code, out, _) = run(&["validate", &latin.to_string_lossy()]);
    assert_eq!(code, Some(1));
    assert!(out.contains("not UTF-8") && !out.contains("permissions"), "{out}");

    let (code, out, _) = run(&["op", &d.to_string_lossy()]);
    assert_eq!(code, Some(1));
    assert!(out.contains("is a folder"), "{out}");
    let _ = std::fs::remove_dir_all(&d);
}

/// A typo in a number (`--stop abc`) silently ran with the default and exited 0; `--ppd 0` was turned into 1.
#[test]
fn malformed_numbers_are_errors_not_defaults() {
    let f = fixture("rc.bsc");
    for args in [
        vec!["tran", f.as_str(), "--stop", "abc"],
        vec!["tran", f.as_str(), "--stop", "1m", "--max-step", "1x"],
        vec!["ac", f.as_str(), "--ppd", "0"],
        vec!["ac", f.as_str(), "--fstart", "low"],
        vec!["dc", f.as_str(), "--source", "V1", "--start", "x", "--stop", "1"],
    ] {
        let (code, out, err) = run(&args);
        assert_eq!(code, Some(1), "{args:?}: {out}{err}");
        assert!(out.contains("E_PARAM"), "{args:?}: {out}");
    }
    // render scale, serve port, verify grid: usage errors (exit 2), and serve must not start on the default port
    for args in [
        vec!["render", f.as_str(), "--png", "x.png", "--scale", "abc"],
        vec!["render", f.as_str(), "--png", "x.png", "--scale", "0"],
        vec!["serve", "--port", "abc"],
        vec!["serve", "--port", "99999"],
        vec!["verify", f.as_str(), "--grid", "bogus"],
    ] {
        let t0 = std::time::Instant::now();
        let (code, _, err) = run(&args);
        assert_eq!(code, Some(2), "{args:?}: {err}");
        assert!(t0.elapsed() < Duration::from_secs(20), "{args:?} kept running");
    }
    let (code, out, _) = run(&["verify-vendor", "--models", "no/such/lib"]);
    assert_eq!(code, Some(1));
    assert!(out.contains("is not a folder"), "{out}");
}

#[test]
fn extra_and_multiple_file_arguments() {
    let f = fixture("rc.bsc");
    let (code, _, err) = run(&["op", &f, "other.bsc"]);
    assert_eq!(code, Some(2), "{err}");
    assert!(err.contains("other.bsc"));
    // validate checks every target named
    let (code, out, _) = run(&["validate", &f, &fixture("noground.bsc")]);
    assert_eq!(code, Some(1), "{out}");
    assert!(out.contains("E_NO_GROUND"));
}

#[test]
fn subcommand_help_prints_usage() {
    let (code, out, _) = run(&["tran", "--help"]);
    assert_eq!(code, Some(0));
    assert!(out.contains("USAGE"));
}

/// A netlist without an analysis card "succeeded" with ngspice's constants plot (exit 0).
#[test]
fn ngspice_without_an_analysis_is_an_error() {
    if bs_ngspice::find_library().is_none() {
        return;
    }
    let d = scratch("ng");
    let f = d.join("nojob.cir");
    std::fs::write(&f, "* no job\nV1 in 0 1\nR1 in 0 1k\n.end\n").unwrap();
    let (code, out, _) = run(&["ngspice", &f.to_string_lossy()]);
    assert_eq!(code, Some(1), "{out}");
    assert!(out.contains("no analysis card"), "{out}");
    let (code, _, _) = run(&["ngspice", &f.to_string_lossy(), "--analysis", ".op"]);
    assert_eq!(code, Some(0));
    let _ = std::fs::remove_dir_all(&d);
}

/// One `bspice mcp` session: send requests, read replies (one per line).
struct Mcp {
    child: std::process::Child,
    out: BufReader<std::process::ChildStdout>,
    next: u64,
}

impl Mcp {
    fn start(env: &[(&str, &str)]) -> Mcp {
        let mut cmd = Command::new(bin());
        // a token file named by the caller's environment would win over the profile folders these tests set up
        cmd.arg("mcp").env_remove("BSPICE_AGENT_TOKEN").stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null());
        for (k, v) in env {
            cmd.env(k, v);
        }
        let mut child = cmd.spawn().unwrap();
        let out = BufReader::new(child.stdout.take().unwrap());
        Mcp { child, out, next: 1 }
    }
    fn call(&mut self, method: &str, params: Value) -> Value {
        let id = self.next;
        self.next += 1;
        let stdin = self.child.stdin.as_mut().unwrap();
        writeln!(stdin, "{}", json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params})).unwrap();
        stdin.flush().unwrap();
        let mut line = String::new();
        self.out.read_line(&mut line).unwrap();
        serde_json::from_str(&line).unwrap_or_else(|e| panic!("{e}: {line}"))
    }
    fn tool_text(&mut self, name: &str, args: Value) -> String {
        let r = self.call("tools/call", json!({"name": name, "arguments": args}));
        r["result"]["content"].as_array().unwrap_or_else(|| panic!("{name}: {r}")).iter().filter_map(|c| c["text"].as_str()).collect::<Vec<_>>().join("\n")
    }
}

impl Drop for Mcp {
    fn drop(&mut self) {
        let _ = self.child.kill();
    }
}

/// The MCP server used to fall back to headless silently whenever connecting to the app failed for any reason
/// (stale token, a relay without a window): the agent then edited files while the user watched the app. Now a
/// reachable-but-unusable app is named on every headless result and in app-only tool errors; with nothing
/// listening, headless stays quiet.
#[test]
fn mcp_says_why_it_works_headless_when_the_app_is_unreachable() {
    let cfg_a = scratch("mcp-a");
    let cfg_b = scratch("mcp-b");
    let (a, b) = (cfg_a.to_string_lossy().to_string(), cfg_b.to_string_lossy().to_string());
    let port = "47993";
    struct Kill(std::process::Child);
    impl Drop for Kill {
        fn drop(&mut self) {
            let _ = self.0.kill();
        }
    }
    let serve = Kill(
        Command::new(bin())
            .args(["serve", "--port", port])
            .env_remove("BSPICE_AGENT_TOKEN")
            .env("APPDATA", &a)
            .env("USERPROFILE", &a)
            .env("XDG_CONFIG_HOME", &a)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap(),
    );
    std::thread::sleep(Duration::from_millis(800));

    // same token, relay without a browser tab
    let mut m = Mcp::start(&[("BSPICE_PORT", port), ("APPDATA", &a), ("USERPROFILE", &a), ("XDG_CONFIG_HOME", &a)]);
    m.call("initialize", json!({"protocolVersion": "2025-06-18", "capabilities": {}}));
    let t = m.tool_text("list_examples", json!({"limit": 1}));
    assert!(t.contains("NOT in the BetterSPICE window") && t.contains("no window is connected"), "{t}");
    let t = m.tool_text("select", json!({"ids": ["R1"]}));
    assert!(t.contains("no window is connected"), "{t}");
    drop(m);

    // another token file (a second profile): the relay rejects it, and the agent is told. The token lives under the
    // user profile on Windows (hub::token_path), in the config folder elsewhere: both get the other token
    for d in [cfg_b.join("BetterSPICE"), cfg_b.join(".bspice")] {
        std::fs::create_dir_all(&d).unwrap();
        std::fs::write(d.join("agent-token"), "0123456789abcdef0123456789abcdef").unwrap();
    }
    let mut m = Mcp::start(&[("BSPICE_PORT", port), ("APPDATA", &b), ("USERPROFILE", &b), ("XDG_CONFIG_HOME", &b)]);
    let t = m.tool_text("list_examples", json!({"limit": 1}));
    assert!(t.contains("NOT in the BetterSPICE window") && t.contains("refused"), "{t}");
    drop(m);
    drop(serve);

    // nothing listening: plain headless, no note
    let mut m = Mcp::start(&[("BSPICE_PORT", "47994"), ("APPDATA", &a), ("USERPROFILE", &a), ("XDG_CONFIG_HOME", &a)]);
    let t = m.tool_text("list_examples", json!({"limit": 1}));
    assert!(!t.contains("NOT in the BetterSPICE window"), "{t}");
    let t = m.tool_text("select", json!({"ids": ["R1"]}));
    assert!(t.contains("a browser tab). None is running on 127.0.0.1:47994"), "{t}");
    drop(m);
    let _ = std::fs::remove_dir_all(&cfg_a);
    let _ = std::fs::remove_dir_all(&cfg_b);
}

/// `BSPICE_AGENT_TOKEN` names the one token file of a run (tests and scripts use a scratch file so that they never touch
/// the user's token). The token of the user's older settings folder was still consulted behind it: a scratch `serve`
/// adopted the running app's token and wrote it into the scratch file, and a client with no scratch token file
/// connected with the user's token. (Found 2026-11-08 in the viewer, MCP and update hunt.)
#[test]
fn a_token_file_named_by_the_environment_never_falls_back_to_the_users_token() {
    let cfg = scratch("tokenenv");
    let c = cfg.to_string_lossy().to_string();
    let old_dir = cfg.join("BetterSPICE");
    std::fs::create_dir_all(&old_dir).unwrap();
    let users = "USERTOKEN0123456789USERTOKEN0123";
    std::fs::write(old_dir.join("agent-token"), users).unwrap();
    std::fs::create_dir_all(cfg.join(".bspice")).unwrap();
    std::fs::write(cfg.join(".bspice").join("agent-token"), users).unwrap();
    let own = cfg.join("own-token");
    let port = "47989";
    struct Kill(std::process::Child);
    impl Drop for Kill {
        fn drop(&mut self) {
            let _ = self.0.kill();
        }
    }
    let serve = Kill(
        Command::new(bin())
            .args(["serve", "--port", port])
            .env("APPDATA", &c)
            .env("USERPROFILE", &c)
            .env("XDG_CONFIG_HOME", &c)
            .env("BSPICE_AGENT_TOKEN", &own)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap(),
    );
    let t0 = std::time::Instant::now();
    while !own.is_file() && t0.elapsed() < Duration::from_secs(30) {
        std::thread::sleep(Duration::from_millis(100));
    }
    let made = std::fs::read_to_string(&own).unwrap_or_default();
    assert!(made.trim().len() >= 16, "the server made its own token file");
    assert_ne!(made.trim(), users, "the scratch server adopted the user's token");
    assert_eq!(std::fs::read_to_string(old_dir.join("agent-token")).unwrap(), users, "the user's token file was changed");
    // a client whose own token file is missing says so, instead of connecting with the user's token
    let mut m = Mcp::start(&[("BSPICE_PORT", port), ("APPDATA", &c), ("USERPROFILE", &c), ("XDG_CONFIG_HOME", &c), ("BSPICE_AGENT_TOKEN", &cfg.join("missing-token").to_string_lossy())]);
    let t = m.tool_text("select", json!({"ids": ["R1"]}));
    assert!(t.contains("no agent token"), "{t}");
    drop(m);
    drop(serve);
    let _ = std::fs::remove_dir_all(&cfg);
}

/// A window that reloads (or a browser tab that closes) mid-request never answers: the agent waited for the full
/// timeout, 600 s for an analysis. bridge.closed now answers every waiting request at once.
#[test]
fn hub_fails_waiting_requests_when_the_window_goes_away() {
    use bs_cli::hub::{Hub, UiLink, UiRequest, E_NO_UI};
    use std::sync::Arc;
    // never answers; tells the test when the request has reached the window
    struct Silent(std::sync::Mutex<std::sync::mpsc::Sender<()>>);
    impl UiLink for Silent {
        fn send(&self, _req: &UiRequest) -> Result<(), String> {
            let _ = self.0.lock().unwrap().send(());
            Ok(())
        }
    }
    let (sent_tx, sent_rx) = std::sync::mpsc::channel();
    let hub = Hub::new("secret-token-123456".into(), None, false, "test");
    hub.set_ui(Arc::new(Silent(std::sync::Mutex::new(sent_tx))));
    hub.emit("bridge.ready", json!({}));
    let h = hub.clone();
    let t0 = std::time::Instant::now();
    let waiter = std::thread::spawn(move || h.request_ui("simulate", json!({}), "ai:t", Duration::from_secs(600)));
    sent_rx.recv_timeout(Duration::from_secs(10)).expect("the request reached the window");
    hub.emit("bridge.closed", json!({}));
    let r = waiter.join().unwrap();
    let e = r.expect_err("the request must fail");
    assert_eq!(e.code, E_NO_UI);
    assert!(e.message.contains("reloaded or closed"), "{}", e.message);
    assert!(t0.elapsed() < Duration::from_secs(5));
    // and the next request says no window is connected right away
    let e = hub.request_ui("get_circuit", json!({}), "ai:t", Duration::from_secs(600)).unwrap_err();
    assert_eq!(e.code, E_NO_UI);
}

/// `bspice report --fft <label>` with a probe the circuit does not have silently analysed the first probe.
#[test]
fn report_fft_with_an_unknown_probe_lists_the_probes() {
    let d = scratch("fft");
    let ex = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../examples/basics/rc-charge.bsc");
    let ex = ex.to_string_lossy().to_string();
    let out = d.join("r.html").to_string_lossy().to_string();
    let (code, o, _) = run(&["report", &ex, "--html", &out, "--fft", "NOPE"]);
    assert_eq!(code, Some(1), "{o}");
    assert!(o.contains("NOPE") && o.contains("V C1") && o.contains("I C1"), "{o}");
    let (code, o, e) = run(&["report", &ex, "--html", &out, "--fft", "V C1"]);
    assert_eq!(code, Some(0), "{o}{e}");
    let _ = std::fs::remove_dir_all(&d);
}

/// `bspice parts new --template X` wrote nulls and empty strings that `parts validate` answered with a generic
/// error per field (18 for ldo, optional ones included). Now every template's file has only the required values,
/// as "TODO", and validate names each one with what to fill in; filling them in makes the file valid.
#[test]
fn every_part_template_lists_exactly_what_to_fill_in() {
    let d = scratch("tpl");
    let names: Vec<String> = bs_parts::templates().iter().map(|t| t.name.clone()).collect();
    assert!(names.len() > 10, "{names:?}");
    for name in &names {
        let f = d.join(format!("{name}.bspart"));
        let fs = f.to_string_lossy().to_string();
        let (code, _, err) = run(&["parts", "new", "--template", name, "-o", &fs]);
        assert_eq!(code, Some(0), "{name}: {err}");
        let (code, out, _) = run(&["parts", "validate", &fs]);
        assert_eq!(code, Some(1), "{name}: a TODO file must not pass");
        let diags: Vec<Value> = out.lines().filter_map(|l| serde_json::from_str(l).ok()).collect();
        // nothing but TODO diagnostics, each naming its path and what belongs there
        let other: Vec<&Value> = diags.iter().filter(|x| x["code"] != "E_PART_TODO").collect();
        assert!(other.is_empty(), "{name}: diagnostics other than TODO: {other:?}");
        assert!(diags.iter().any(|x| x["message"].as_str().unwrap().starts_with("identity.mpn: still TODO")), "{name}");
        // fill every TODO with a plausible value: the file then validates without errors
        let mut v: Value = serde_json::from_str(&std::fs::read_to_string(&f).unwrap()).unwrap();
        fn fill(v: &mut Value, tpl: &bs_parts::Template) {
            if let Value::Object(m) = v {
                let keys: Vec<String> = m.keys().cloned().collect();
                for k in keys {
                    let x = m.get_mut(&k).unwrap();
                    if x.as_str() == Some("TODO") {
                        *x = if k == "typ" { json!(1.0) } else { json!("X1") };
                    } else {
                        fill(x, tpl);
                    }
                }
            }
        }
        let tpl = bs_parts::templates().iter().find(|t| &t.name == name).unwrap();
        fill(&mut v, tpl);
        // put each required value inside its allowed range
        for fld in tpl.fields.iter().filter(|f| f.required) {
            let mid = if fld.range[0] > 0.0 { (fld.range[0] * fld.range[1]).sqrt() } else { (fld.range[0] + fld.range[1]) / 2.0 };
            let mid = if fld.unit.is_empty() || fld.key == "n" { mid.round().max(1.0) } else { mid };
            match fld.section() {
                "package.fields" => v["package"]["fields"][&fld.key]["typ"] = json!(mid),
                s => v[s][&fld.key]["typ"] = json!(mid),
            }
        }
        std::fs::write(&f, serde_json::to_string_pretty(&v).unwrap()).unwrap();
        let (code, out, _) = run(&["parts", "validate", &fs]);
        let errs: Vec<&str> = out.lines().filter(|l| l.contains("\"Error\"")).collect();
        assert!(errs.is_empty(), "{name}: still invalid after filling every TODO: {errs:?}");
        let _ = code;
    }
    let _ = std::fs::remove_dir_all(&d);
}

/// An installed copy has the catalog's index but not the vendor model files: Simulate used to fail later with
/// ngspice unable to open the path. Now the error says the model file is not installed and what to do.
#[test]
fn a_catalog_model_whose_file_is_not_installed_says_so() {
    let d = scratch("notinst");
    let cat = d.join("catalog");
    std::fs::create_dir_all(&cat).unwrap();
    let missing_root = d.join("library-not-installed");
    std::fs::write(
        cat.join("categories.json"),
        json!({"total": 1, "kinds": {"opamp": 1}, "files": {"opamp": ["models-opamp.json"]}, "sources": {"raw": {"count": 1, "root": missing_root}}}).to_string(),
    )
    .unwrap();
    std::fs::write(
        cat.join("models-opamp.json"),
        json!([{"id": "abc123", "mpn": "OPX1", "kind": "opamp", "file": "ti/opx1.lib", "line": 1, "source": "raw", "type": "subckt", "pins": ["IN+", "IN-", "V+", "V-", "OUT"]}]).to_string(),
    )
    .unwrap();
    let bsc = d.join("c.bsc");
    std::fs::write(&bsc, r#"{"bsc":1,"name":"m","parts":[
      {"id":"V1","type":"vdc","pins":[[0,0],[0,4]],"p":{"v":1}},
      {"id":"U1","type":"subckt","pins":[[0,0],[8,0],[0,4],[0,4],[8,4]],"p":{"modelId":"abc123","model":"OPX1","pinmap":[0,1,2,3,4]}},
      {"id":"G","type":"gnd","pins":[[0,4]]}],"wires":[],"labels":[]}"#).unwrap();
    // headless MCP simulate takes the accurate path for modelId parts
    let mut m = Mcp::start(&[("BSPICE_PORT", "47995"), ("BETTERSPICE_CATALOG", &cat.to_string_lossy())]);
    m.tool_text("open_circuit", json!({"path": bsc.to_string_lossy()}));
    let t = m.tool_text("simulate", json!({"analysis": "op"}));
    assert!(t.contains("not installed on this computer") && t.contains("OPX1"), "{t}");
    drop(m);
    let _ = std::fs::remove_dir_all(&d);
}

/// An id whose keeper the audit retired (1,151 saved ids were in that state) used to end in "modelId is not in the
/// model catalog". Simulate and `bspice models show` now say it is retired, and why.
#[test]
fn a_retired_catalog_model_says_retired_and_why() {
    let d = scratch("retired");
    let cat = d.join("catalog");
    std::fs::create_dir_all(&cat).unwrap();
    std::fs::write(cat.join("categories.json"), json!({"total": 1, "kinds": {"opamp": 1}, "files": {"opamp": ["models-opamp.json"]}, "sources": {"raw": {"count": 1, "root": d.join("raw")}}}).to_string()).unwrap();
    std::fs::write(cat.join("models-opamp.json"), json!([{"id": "live01", "mpn": "OPLIVE", "kind": "opamp", "file": "x.lib", "line": 1, "source": "raw", "type": "subckt"}]).to_string()).unwrap();
    // "olddup" was dropped as a duplicate of "gone01", which was retired afterwards; "gone01" itself may also be stored
    std::fs::write(cat.join("aliases.json"), json!({"aliases": {"olddup": "gone01"}}).to_string()).unwrap();
    let broken = d.join("library").join("broken").join("catalog");
    std::fs::create_dir_all(&broken).unwrap();
    std::fs::write(
        broken.join("opamp.json"),
        json!({"kind": "opamp", "count": 1, "entries": [{"id": "gone01", "mpn": "OPGONE", "kind": "opamp", "maker": null, "status": "broken", "reason": "Runs (works), but the output never leaves the rail (measured 14.9 V).", "tried": ["ngspice-native conversion"]}]}).to_string(),
    )
    .unwrap();
    // the broken folder sits three levels above the catalog in a checkout: ui/public/catalog -> library/broken/catalog
    let cat3 = d.join("ui").join("public").join("catalog");
    std::fs::create_dir_all(&cat3).unwrap();
    for f in ["categories.json", "models-opamp.json", "aliases.json"] {
        std::fs::copy(cat.join(f), cat3.join(f)).unwrap();
    }
    let c = cat3.to_string_lossy().to_string();
    for id in ["olddup", "gone01"] {
        let (code, out, err) = run(&["models", "show", id, "--catalog", &c]);
        assert_eq!(code, Some(1), "{out}{err}");
        assert!(err.contains("retired:") && err.contains("OPGONE (opamp) was retired") && err.contains("never leaves the rail"), "{id}: {err}");
        assert!(out.contains("never leaves the rail"), "{id}: {out}");
    }
    // by part number too
    let (code, _out, err) = run(&["models", "show", "opgone", "--catalog", &c]);
    assert_eq!(code, Some(1));
    assert!(err.contains("retired:"), "{err}");
    // a listed model is unaffected
    let (code, out, _) = run(&["models", "show", "live01", "--catalog", &c]);
    assert_eq!(code, Some(0), "{out}");
    // Simulate (headless MCP, accurate path) names the retirement instead of "not in the model catalog"
    let bsc = d.join("c.bsc");
    std::fs::write(&bsc, r#"{"bsc":1,"name":"m","parts":[
      {"id":"V1","type":"vdc","pins":[[0,0],[0,4]],"p":{"v":1}},
      {"id":"U1","type":"subckt","pins":[[0,0],[8,0],[0,4],[0,4],[8,4]],"p":{"modelId":"olddup","model":"OPX1","pinmap":[0,1,2,3,4]}},
      {"id":"G","type":"gnd","pins":[[0,4]]}],"wires":[],"labels":[]}"#).unwrap();
    let mut m = Mcp::start(&[("BSPICE_PORT", &free_port()), ("BETTERSPICE_CATALOG", &c)]);
    m.tool_text("open_circuit", json!({"path": bsc.to_string_lossy()}));
    let t = m.tool_text("simulate", json!({"analysis": "op"}));
    assert!(t.contains("retired:") && t.contains("OPGONE") && t.contains("never leaves the rail") && !t.contains("is not in the model catalog"), "{t}");
    drop(m);
    let _ = std::fs::remove_dir_all(&d);
}

/// HJ2: `bspice export-spice` refused vendor models that Simulate (and File > Export SPICE netlist) run: an LTspice
/// ideal-diode card ("ngspice does not implement" it, yet ngspice-47 runs it: 5 V - 0.6 V across 1 kohm + 0.1 ohm =
/// 4.39956 V) and every model the catalog finds in its library/raw roots (the vendor-chip-regulator examples). It now
/// falls back to the deck Simulate runs.
#[test]
fn export_spice_writes_the_simulate_deck_for_vendor_models_the_kicad_lookup_refuses() {
    let d = scratch("exportvendor");
    std::fs::write(d.join("idrect.lib"), "* ideal-diode macro (LTspice dialect)\n.subckt IDRECT A K\nD1 A K DI\n.model DI D(Ron=0.1 Roff=1meg Vfwd=0.6)\n.ends IDRECT\n").unwrap();
    let doc = json!({"bsc": 1, "name": "idrect", "parts": [
        {"id": "V1", "type": "vdc", "pins": [[0, 0], [0, 4]], "p": {"v": 5}},
        {"id": "U1", "type": "subckt", "pins": [[0, 0], [8, 0]], "p": {"model": "IDRECT", "lib": "idrect.lib", "pinmap": [0, 1]}},
        {"id": "R1", "type": "res", "pins": [[8, 0], [0, 4]], "p": {"r": 1000}},
        {"id": "G", "type": "gnd", "pins": [[0, 4]]}], "wires": [], "labels": [{"name": "OUT", "at": [8, 0]}]});
    let f = d.join("c.bsc");
    std::fs::write(&f, doc.to_string()).unwrap();
    let (code, out, err) = run(&["export-spice", &f.to_string_lossy()]);
    assert_eq!(code, Some(0), "{out}{err}");
    assert!(out.contains("XU1 ") && out.contains(".subckt IDRECT") && out.contains("Vfwd=0.6") && out.trim_end().ends_with(".end"), "{out}");
    let _ = std::fs::remove_dir_all(&d);
}

/// `bspice export-spice` writes the deck Simulate runs: a `.control` block in a model file or in a part's own model
/// text is a comment there, as in the run (bs_ngspice leaves it out), and the subcircuits themselves stay.
#[test]
fn export_spice_leaves_out_control_blocks_of_model_text() {
    let d = scratch("exportcontrol");
    std::fs::write(d.join("buf.lib"), "* vendor\n.subckt BUF a b\nR1 a b 2k\n.control\necho in the file\n.endc\n.ends BUF\n").unwrap();
    let own = ".subckt LOAD a b\nR1 a b 4k\n.ends\n.CONTROL\necho after\n.endc\n";
    let doc = json!({"bsc": 1, "name": "ctl", "parts": [
        {"id": "V1", "type": "vdc", "pins": [[0, 0], [0, 4]], "p": {"v": 5}},
        {"id": "U1", "type": "subckt", "pins": [[0, 0], [8, 0]], "p": {"model": "BUF", "lib": "buf.lib", "pinmap": [0, 1]}},
        {"id": "U2", "type": "subckt", "pins": [[8, 0], [0, 4]], "p": {"model": "LOAD", "pinmap": [0, 1], "modelText": own}},
        {"id": "G", "type": "gnd", "pins": [[0, 4]]}], "wires": [], "labels": []});
    let f = d.join("c.bsc");
    std::fs::write(&f, doc.to_string()).unwrap();
    let (code, out, err) = run(&["export-spice", &f.to_string_lossy()]);
    assert_eq!(code, Some(0), "{out}{err}");
    // ngspice runs the lines from a `.control` card to `.endc` as commands (first word, any case, any indent)
    let card = |l: &str| l.split_whitespace().next().unwrap_or("").to_ascii_lowercase();
    assert!(!out.lines().any(|l| card(l).starts_with(".control") || card(l).starts_with(".endc") || card(l) == "echo"), "{out}");
    assert!(out.contains("XU1 ") && out.contains("XU2 ") && out.contains("R1 a b 2k") && out.contains("R1 a b 4k") && out.trim_end().ends_with(".end"), "{out}");
    let _ = std::fs::remove_dir_all(&d);
}

/// F16: the D03 memory limit holds for a vendor-model transient too. ngspice's points are known only while it runs, so
/// the run stops with E_MEMORY once its projected size passes the limit (here 50 MB: 2 s at 1 us is about 2e6 points
/// of 5 signals, 80 MB of results and 600 MB with the CLI's factor of 7.5 for CSV out), and a run within the limit finishes.
#[test]
fn a_vendor_model_transient_over_the_memory_limit_stops_with_e_memory() {
    if bs_ngspice::find_library().is_none() {
        eprintln!("skipped: no ngspice library");
        return;
    }
    let d = scratch("ngbudget");
    std::fs::write(d.join("idrect.lib"), "* ideal-diode macro (LTspice dialect)\n.subckt IDRECT A K\nD1 A K DI\n.model DI D(Ron=0.1 Roff=1meg Vfwd=0.6)\n.ends IDRECT\n").unwrap();
    let doc = json!({"bsc": 1, "name": "idrect", "parts": [
        {"id": "V1", "type": "vsin", "pins": [[0, 0], [0, 4]], "p": {"amp": 5, "freq": 1000}},
        {"id": "U1", "type": "subckt", "pins": [[0, 0], [8, 0]], "p": {"model": "IDRECT", "lib": "idrect.lib", "pinmap": [0, 1]}},
        {"id": "R1", "type": "res", "pins": [[8, 0], [0, 4]], "p": {"r": 1000}},
        {"id": "G", "type": "gnd", "pins": [[0, 4]]}], "wires": [], "labels": [{"name": "OUT", "at": [8, 0]}]});
    let f = d.join("c.bsc");
    std::fs::write(&f, doc.to_string()).unwrap();
    let csv = d.join("o.csv");
    let (code, out, err) = run(&["tran", &f.to_string_lossy(), "--stop", "2", "--max-step", "1u", "--max-memory", "50meg", "--out", &csv.to_string_lossy()]);
    let all = format!("{out}{err}");
    assert_eq!(code, Some(1), "{all}");
    assert!(all.contains("E_MEMORY") && all.contains("points so far") && all.contains("(--max-memory)") && all.contains("--probes"), "{all}");
    let (code, out, err) = run(&["tran", &f.to_string_lossy(), "--stop", "20m", "--max-step", "1u", "--max-memory", "4G", "--out", &csv.to_string_lossy()]);
    assert_eq!(code, Some(0), "{out}{err}");
    let _ = std::fs::remove_dir_all(&d);
}

/// F16: `bspice export-spice` finds a vendor model as Simulate and verify find it (bs_models::accurate first, the
/// KiCad-Spice-Library lookup only as the fallback), and a model neither finds gives verify's message: the file, every
/// place both lookups tried and what BSPICE_MODELS says. It gave the KiCad lookup's short "not found" text before.
#[test]
fn export_spice_names_every_place_it_looked_for_a_missing_vendor_model() {
    let d = scratch("exportmissing");
    let doc = json!({"bsc": 1, "name": "missing", "parts": [
        {"id": "V1", "type": "vdc", "pins": [[0, 0], [0, 4]], "p": {"v": 5}},
        {"id": "U1", "type": "subckt", "pins": [[0, 0], [8, 0]], "p": {"model": "NOPE1", "lib": "nowhere/nope1.sub", "pinmap": [0, 1]}},
        {"id": "R1", "type": "res", "pins": [[8, 0], [0, 4]], "p": {"r": 1000}},
        {"id": "G", "type": "gnd", "pins": [[0, 4]]}], "wires": [], "labels": []});
    let f = d.join("c.bsc");
    std::fs::write(&f, doc.to_string()).unwrap();
    let (code, out, err) = run(&["export-spice", &f.to_string_lossy()]);
    let all = format!("{out}{err}");
    assert_eq!(code, Some(1), "{all}");
    assert!(all.contains("E_MODEL") && all.contains("nowhere/nope1.sub") && all.contains("Looked in") && all.contains("BSPICE_MODELS") && all.contains("The verification library lookup did not find it either"), "{all}");
    let _ = std::fs::remove_dir_all(&d);
}

/// HO6: an output path that is the circuit itself (a typo, `-o` on the input) replaced the circuit with the netlist or
/// the result and said "wrote". It is refused, the circuit stays as it was, and a path with spaces and non-ASCII
/// letters is the same file however it is written.
#[test]
fn an_output_that_is_the_circuit_itself_is_refused() {
    let d = scratch("same out é ω");
    let f = d.join("Grüße ω.bsc");
    let original = std::fs::read(fixture("rc.bsc")).unwrap();
    std::fs::write(&f, &original).unwrap();
    let p = f.to_string_lossy().to_string();
    let other = d.join(".").join("Grüße ω.bsc").to_string_lossy().to_string();
    for args in [
        vec!["export-spice", p.as_str(), "-o", p.as_str()],
        vec!["tran", p.as_str(), "--stop", "1m", "--out", other.as_str()],
        vec!["render", p.as_str(), "--png", p.as_str()],
        vec!["report", p.as_str(), "--html", other.as_str()],
    ] {
        let (code, out, err) = run(&args);
        assert_eq!(code, Some(1), "{args:?}: {out} {err}");
        assert!(out.contains("is the circuit file itself") || err.contains("is the circuit file itself"), "{args:?}: {out} {err}");
        assert_eq!(std::fs::read(&f).unwrap(), original, "{args:?} changed the circuit");
    }
    // another output file is written as before
    let net = d.join("net.cir").to_string_lossy().to_string();
    assert_eq!(run(&["export-spice", p.as_str(), "-o", net.as_str()]).0, Some(0));
}

/// HO9: verify read a circuit past the 64 MB text limit that validate, op, app and export-spice refuse at once. It now
/// gives that circuit the same message (an error row, exit 1) without reading it.
#[test]
fn verify_refuses_a_circuit_over_the_text_limit_as_every_command_does() {
    let d = scratch("big verify");
    let f = d.join("big.bsc");
    let rc = std::fs::read_to_string(fixture("rc.bsc")).unwrap();
    let pad = format!(",\"description\":\"{}\"}}", "x".repeat(65 * 1024 * 1024));
    let body = rc.trim_end().trim_end_matches('}').to_string() + pad.as_str();
    std::fs::write(&f, body).unwrap();
    std::fs::write(d.join("big.verify.json"), r#"{"analyses":[{"type":"op"}]}"#).unwrap();
    let p = f.to_string_lossy().to_string();
    let (vcode, vout, verr) = run(&["validate", p.as_str()]);
    let t0 = std::time::Instant::now();
    let (code, out, err) = run(&["verify", p.as_str()]);
    let _ = std::fs::remove_dir_all(&d);
    assert_eq!(vcode, Some(1), "{vout} {verr}");
    assert_eq!(code, Some(1), "{out} {err}");
    let msg = "MB, too large for a circuit, part or symbol file (limit 64 MB)";
    assert!(format!("{vout}{verr}").contains(msg), "validate: {vout} {verr}");
    assert!(out.contains(msg) || err.contains(msg), "verify: {out} {err}");
    assert!(t0.elapsed() < Duration::from_secs(20), "took {:?}", t0.elapsed());
}

/// A plain part number finds the vendor models (crates/bs-models/src/partname.rs): `models smoke --only 1N5819` ran
/// nothing because the catalog lists M_1N5819 / DI_1N5819HW; `models show|info LM1117` found nothing. Now the smoke
/// bench runs on the best match, and a part with one model per output voltage answers with the list to pick from.
#[test]
fn a_plain_part_number_finds_its_vendor_models() {
    let d = scratch("partname");
    let cat = d.join("catalog");
    std::fs::create_dir_all(&cat).unwrap();
    let root = d.join("raw");
    std::fs::create_dir_all(&root).unwrap();
    std::fs::write(root.join("d.lib"), ".model M_1N5819 D(IS=1e-8 N=1.05 RS=0.1 BV=40 CJO=100p)\n.model DI_1N5819HW D(IS=2e-8 N=1.05 RS=0.12 BV=40)\n.model Q2N3904X NPN(IS=1e-14 BF=200 VAF=100)\n").unwrap();
    std::fs::write(
        cat.join("categories.json"),
        json!({"total": 6, "kinds": {"schottky": 2, "npn": 1, "regulator": 3}, "files": {"schottky": ["models-schottky.json"], "npn": ["models-npn.json"], "regulator": ["models-regulator.json"]}, "sources": {"raw": {"count": 6, "root": root}}}).to_string(),
    )
    .unwrap();
    let e = |id: &str, mpn: &str, kind: &str, ty: &str, line: usize, mfr: Option<&str>| json!({"id": id, "mpn": mpn, "kind": kind, "manufacturer": mfr, "file": "d.lib", "line": line, "source": "raw", "type": ty, "pins": []});
    std::fs::write(cat.join("models-schottky.json"), json!([e("s1", "DI_1N5819HW", "schottky", "model:D", 2, Some("Diodes Incorporated")), e("s2", "M_1N5819", "schottky", "model:D", 1, Some("ON Semiconductor"))]).to_string()).unwrap();
    std::fs::write(cat.join("models-npn.json"), json!([e("n1", "Q2N3904X", "npn", "model:NPN", 3, None)]).to_string()).unwrap();
    let r = |id: &str, mpn: &str| e(id, mpn, "regulator", "subckt", 1, Some("Texas Instruments"));
    std::fs::write(cat.join("models-regulator.json"), json!([r("r1", "LM1117_N_3P3_TRANS"), r("r2", "LM1117_N_5P0_TRANS"), r("r3", "AMS1117-ADJ")]).to_string()).unwrap();
    let c = cat.to_string_lossy().to_string();

    // smoke: the plain name runs the bench of the best vendor-named model and says which one and why
    let (code, out, err) = run(&["models", "smoke", "--only", "1N5819", "--catalog", &c, "--jobs", "1", "--timeout", "60"]);
    assert!(err.contains("using M_1N5819") && err.contains("DI_1N5819HW"), "{out}{err}");
    // the bench runs the model in ngspice: a system without the library (the WSL test distro) cannot run it (T1)
    if out.contains("was not found (looked in $BSPICE_NGSPICE") {
        eprintln!("the ngspice library is not on this system, the smoke bench of a plain part number did not run: skipped");
        return;
    }
    assert!(out.contains("models smoke: 1 models") && code == Some(0), "{code:?} {out}{err}");
    let (_, out, err) = run(&["models", "smoke", "--only", "2N3904", "--catalog", &c, "--jobs", "1", "--timeout", "60"]);
    assert!(out.contains("models smoke: 1 models"), "{out}{err}");

    // show: one match is shown with the reason, voltages come back as a list to pick from
    let (code, out, err) = run(&["models", "show", "1N5819", "--catalog", &c]);
    assert!(code == Some(0) && out.contains("\"M_1N5819\"") && out.contains("matchedBy"), "{code:?} {out}{err}");
    let (code, out, err) = run(&["models", "show", "LM1117", "--catalog", &c]);
    assert_eq!(code, Some(1));
    assert!(err.contains("one model per output voltage") && out.contains("LM1117_N_3P3_TRANS") && out.contains("LM1117_N_5P0_TRANS") && out.contains("needsChoice"), "{out}{err}");
    // another part number stays unknown
    let (code, _out, err) = run(&["models", "show", "LM11", "--catalog", &c]);
    assert_eq!(code, Some(1));
    assert!(err.contains("no model"), "{err}");
    // HU2: a name pasted with spaces around it is the same name (it went to the vendor-name fallback and was reported
    // as "under its vendor name ... best of N matches" although it was exact)
    let (code, out, err) = run(&["models", "show", " M_1N5819 ", "--catalog", &c]);
    assert!(code == Some(0) && out.contains("\"M_1N5819\"") && !out.contains("matchedBy") && !err.contains("vendor name"), "{code:?} {out}{err}");
    let (_, out, err) = run(&["models", "smoke", "--only", " M_1N5819 ", "--catalog", &c, "--jobs", "1", "--timeout", "60"]);
    assert!(out.contains("models smoke: 1 models") && !err.contains("vendor name"), "{out}{err}");
    let _ = std::fs::remove_dir_all(&d);
}

/// HX4-4: `--help` on import and parts did the work instead (`bspice import x.cir --help` wrote x.bsc, `parts list --help`
/// listed parts, `import --help` said "missing file" with exit 2).
#[test]
fn import_and_parts_help_print_usage_and_do_nothing() {
    let d = scratch("hx4help");
    let f = d.join("div.cir");
    std::fs::write(&f, "* div\nV1 in 0 5\nR1 in out 1k\nR2 out 0 1k\n.op\n.end\n").unwrap();
    let out_bsc = d.join("div.bsc");
    let (code, out, err) = run(&["import", &f.to_string_lossy(), "--out", &out_bsc.to_string_lossy(), "--help"]);
    assert_eq!(code, Some(0), "{out}{err}");
    assert!(out.contains("bspice import <file"), "{out}");
    assert!(!out_bsc.exists(), "--help must not import");
    let (code, out, _) = run(&["import", "--help"]);
    assert_eq!(code, Some(0));
    assert!(out.contains("USAGE"));
    for sub in ["list", "show", "validate", "new", "quick"] {
        let (code, out, err) = run(&["parts", sub, "--help"]);
        assert_eq!(code, Some(0), "parts {sub}: {out}{err}");
        assert!(out.contains("bspice parts list") && out.contains("quick <kind>"), "parts {sub}: {out}");
    }
    let _ = std::fs::remove_dir_all(&d);
}

/// HX4-5: `bspice ngspice x.cir --out csv` wrote only the real part of an AC result under the signal's name, and an
/// operating point as a header with no numbers (exit 0).
#[test]
fn ngspice_csv_of_ac_and_op() {
    if bs_ngspice::find_library().is_none() {
        return;
    }
    let d = scratch("hx4ngcsv");
    let ac = d.join("ac.cir");
    std::fs::write(&ac, "* rc\nV1 in 0 DC 0 AC 1\nR1 in out 1k\nC1 out 0 1u\n.ac dec 2 10 1k\n.end\n").unwrap();
    let (code, out, err) = run(&["ngspice", &ac.to_string_lossy(), "--out", "csv"]);
    assert_eq!(code, Some(0), "{out}{err}");
    let mut lines = out.lines();
    assert_eq!(lines.next(), Some("frequency,V(IN) dB,V(IN) deg,V(OUT) dB,V(OUT) deg,I(V1) dB,I(V1) deg"));
    let last: Vec<f64> = out.lines().filter(|l| !l.is_empty()).last().unwrap().split(',').map(|x| x.parse().unwrap()).collect();
    // 1 kHz, RC = 1 ms: |H| = 1 / sqrt(1 + (2 pi)^2) = -16.07 dB, phase -atan(2 pi) = -80.96 deg
    let w = 2.0 * std::f64::consts::PI;
    assert!((last[0] - 1000.0).abs() < 1e-6);
    assert!((last[3] - (-10.0 * (1.0 + w * w).log10())).abs() < 1e-3, "{last:?}");
    assert!((last[4] - (-w.atan().to_degrees())).abs() < 1e-3, "{last:?}");
    let op = d.join("op.cir");
    std::fs::write(&op, "* div\nV1 in 0 5\nR1 in out 1k\nR2 out 0 1k\n.op\n.end\n").unwrap();
    let (code, out, _) = run(&["ngspice", &op.to_string_lossy(), "--out", "csv"]);
    assert_eq!(code, Some(1), "{out}");
    assert!(out.contains("E_FORMAT"), "{out}");
    let _ = std::fs::remove_dir_all(&d);
}
