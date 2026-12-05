//! `bspice`: BetterSPICE command line. Run `bspice help` for usage.
use bs_cli::diag::{any_error, DiagJson};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::process::ExitCode;
mod import_cmd; // AG8: bspice import (crates/bs-import)

const USAGE: &str = "bspice: BetterSPICE command line

USAGE
  bspice validate <file.bsc|dir>            Diags as JSON lines (exit 1 if any error)
  bspice op <file.bsc>                      DC operating point (JSON)
                                             op, tran, ac, dc and noise take [--temp -40,25,85] (or '-40 to 125 step 25'):
                                             the analysis once per circuit temperature in degC, side by side, each run
                                             labelled ('85 °C'); [--corners VIN=10.8,12,13.2] crosses the supply values
                                             with the temperatures ('VIN 10.8 V, -40 °C'; default -40,25,85; VIN alone
                                             takes its value and 10 % either side). JSON: {runs: [{label, temp, result}]},
                                             CSV: every signal once per run
  bspice tran <file.bsc> [--stop 10m] [--max-step 1u] [--method trap|gear|be] [--predictor] [--out csv|json|<path.csv|.json>]
                                             --predictor: Newton predictor, faster, results differ slightly from the exact run
                                             [--probes V(OUT),I(L1)] keep only these signals (every step of them)
                                             [--max-memory 8G] memory limit in bytes with k, meg, G or T (500meg, 8G),
                                             default 80 % of the free memory: a run
                                             estimated over it is refused, one that grows past it is stopped
                                             [--timeout 600] stop the run after this many seconds (or 10min, 2h)
                                             [--temp -40,25,85] [--corners VIN=10.8,12,13.2]: once per temperature or corner (see bspice op --help)
  bspice ac <file.bsc> [--source V1] [--fstart 1] [--fstop 1meg] [--ppd 20] [--out ...]
                                             [--temp -40,25,85] [--corners VIN=10.8,12,13.2]: once per temperature or corner (see bspice op --help)
  bspice dc <file.bsc> --source V1 --start 0 --stop 5 [--step 0.05] [--out ...]
                                             [--temp -40,25,85] [--corners VIN=10.8,12,13.2]: once per temperature or corner (see bspice op --help)
  bspice noise <file.bsc> --output OUT [--source V1] [--fstart 1] [--fstop 1meg] [--ppd 20] [--out ...]
                                             output and input-referred noise density, each part's share,
                                             integrated rms (V(OUT,REF) for a difference output)
                                             [--temp -40,25,85] [--corners VIN=10.8,12,13.2]: once per temperature or corner (see bspice op --help)
  bspice pz <file.bsc> --output OUT [--source V1]
                                             poles and zeros of V(OUT) / source (rad/s, Hz, Q), gain, self check
  bspice loopgain <file.bsc> --at VINJ|U1.in-|NET|wire:x,y [--fstart 10] [--fstop 10meg] [--ppd 20] [--out ...]
                                             loop gain T(f) by double injection at a break point: crossover,
                                             phase margin, gain margin
  bspice render <file.bsc> --png <out.png> [--scale 20]
  bspice export-spice <file.bsc> [-o out.cir]   ngspice netlist of the circuit
  bspice export-faust <file.bsc> [--method auto|sos|dk|wdf] [--source V1,V2] [--output VOUT] [--fmax 20k]
                   [--sr 44100,48000] [--iters 8] [--controls P1,P2|none] [--oversample 4]
                   [--opamps linear|rails] [--solver newton|table|omega] [--list] [-o out.dsp]
  bspice verify-faust <file.bsc|folder>...   (each Faust export against the engine: sos against AC, dk against tran)
                                             Faust program of an audio circuit: the small-signal transfer from
                                             each input source to each output at the operating point, as
                                             second-order sections (inputs: Setup's AC source, else the sine
                                             sources; outputs: the voltage probes). --fmax: poles and zeros
                                             above it become a constant factor (default 20 kHz). --list: the
                                             inputs, outputs and controls the export can take. --controls: the
                                             pots and resistors the dk program makes sliders (default: all it can;
                                             none freezes them)
  bspice ngspice <netlist.cir> [--analysis \".tran 1u 1m\"] [--out csv|json|<path>] [--timeout 600]
                                             --timeout: seconds before ngspice is stopped (default 600, 0 = none),
                                             or with min / h (10min, 2h)
  bspice verify <dir|file.bsc> [--html verification/report.html] [--json out.json] [--failures] [--all] [--grid union|ngspice]
                                             engine vs ngspice (exit 1 on any FAIL); --all also runs
                                             circuits without a .verify.json (auto spec, e.g. examples/),
                                             with an ngspice result cache (--cache <dir> or BSPICE_VERIFY_CACHE); a folder run
                                             reports circuits without a sidecar as errors
  bspice verify-vendor [--models <KiCad-Spice-Library dir>] [--html out.html]
                                             vendor models: converted + pin-mapped vs direct ngspice
  bspice verify-approx [--models <dir>] [--json out.json]
                                             approximate-class blocks vs vendor / transistor-level references
  bspice verify-status                       per-device verification status (exact / approximate ±x %) as JSON
  bspice report <file.bsc> [--html out.html] [--fft <probe label>] [--window hann|blackman|rect|...] [--svg schematic.svg]
                                             [--sections summary,parts,tran,ac,dc,step,tol,spectrum,diagnostics,appendix] [--run-missing] [--theme auto|dark|light]
                                             circuit report (self-contained HTML, prints to PDF)
  bspice import <file.kicad_sch|.kicad_pro|.SchDoc|.PrjPcb|.zip|.epro|.epro2|.eprj|.asc|.ms11-.ms14|.cir|.net|.sp> [--out x.bsc] [--report r.json] [--no-supplies] [--flat] [--schematic <name>]
  bspice parts list [dir] | show <file.bspart|name> | validate <file.bspart|dir>... | new --template <kind> [-o file]
                                             | quick <kind> key=value ... | quick defaults <type> [variant]
  bspice mcp                                 MCP server on stdio (for AI agents)
  bspice app <command> [options]             drive the running BetterSPICE window from the shell, one command per
                                             MCP tool (bspice app help lists them, JSON out, exit 3 / 4 when the
                                             window cannot be reached)
  bspice serve [--port 47800]                control-API relay for the browser UI (dev mode)
  bspice tline-calc <variant> [--diff] [key=value ...] | <file.bsc> --part T1
                                             transmission-line calculator: Z0, eps_eff, delay, R/L/C/G,
                                             Zdiff / Zodd / Zeven (e.g. tline-calc microstrip w=3m h=1.6m er=4.5)
  bspice help

Every command takes --threads auto|N: threads for independent runs (verify circuits, folders) and ngspice's
OpenMP device evaluation: auto (default, also BSPICE_THREADS=auto|N) = logical cores - 1.

Numbers accept SI suffixes: 10m, 1u, 4.7k, 1meg. Exit codes: 0 ok, 1 diagnostics with errors, 2 usage error.";

struct Args {
    pos: Vec<String>,
    opts: Vec<(String, String)>,
    #[allow(dead_code)]
    flags: Vec<String>,
    /// every option / switch name as typed (`--stp`, `-x`), for the unknown-option error
    typed: Vec<(String, String)>,
}

impl Args {
    fn parse(v: &[String]) -> Args {
        let mut a = Args { pos: vec![], opts: vec![], flags: vec![], typed: vec![] };
        let mut i = 0;
        while i < v.len() {
            let s = &v[i];
            if let Some(name) = s.strip_prefix("--").or_else(|| if s.len() == 2 && s.starts_with('-') { Some(&s[1..]) } else { None }) {
                let bare = name.split_once('=').map_or(name, |(k, _)| k);
                a.typed.push((bare.to_string(), s.split_once('=').map_or(s.as_str(), |(k, _)| k).to_string()));
                if let Some((k, val)) = name.split_once('=') {
                    a.opts.push((k.to_string(), val.to_string()));
                } else if i + 1 < v.len() && !(v[i + 1].starts_with("--")) && !is_flag(name) {
                    a.opts.push((name.to_string(), v[i + 1].clone()));
                    i += 1;
                } else {
                    a.flags.push(name.to_string());
                }
            } else {
                a.pos.push(s.clone());
            }
            i += 1;
        }
        a
    }
    fn opt(&self, names: &[&str]) -> Option<&str> {
        self.opts.iter().rev().find(|(k, _)| names.contains(&k.as_str())).map(|(_, v)| v.as_str())
    }
}

/// Options and switches each command reads (`None` = free-form: tline-calc takes geometry keys).
/// Anything else is a typo (`--stp 10m`) that would silently run with the default.
fn known_options(cmd: &str, a: &Args) -> Option<&'static [&'static str]> {
    Some(match cmd {
        "validate" | "verify-status" | "mcp" => &[],
        "op" => &["reltol", "rescue", "out", "o", "temp", "corners"],
        "tran" => &["stop", "tstop", "max-step", "maxstep", "step", "method", "probes", "reltol", "rescue", "predictor", "max-memory", "timeout", "out", "o", "temp", "corners"],
        "ac" => &["reltol", "rescue", "source", "src", "fstart", "f-start", "fstop", "f-stop", "ppd", "pts-per-dec", "points", "out", "o", "temp", "corners"],
        "dc" => &["reltol", "rescue", "source", "src", "start", "stop", "step", "out", "o", "temp", "corners"],
        "noise" => &["reltol", "rescue", "source", "src", "output", "node", "fstart", "f-start", "fstop", "f-stop", "ppd", "pts-per-dec", "points", "out", "o", "temp", "corners"],
        "pz" => &["reltol", "rescue", "source", "src", "output", "node", "out", "o"],
        "loopgain" => &["reltol", "rescue", "at", "break", "fstart", "f-start", "fstop", "f-stop", "ppd", "pts-per-dec", "points", "out", "o"],
        "render" => &["png", "o", "out", "scale"],
        "export-spice" => &["o", "out"],
        "export-faust" => &["source", "src", "output", "node", "fmax", "method", "sr", "iters", "controls", "oversample", "opamps", "solver", "list", "o", "out"],
        "verify-faust" => &[],
        "ngspice" => &["analysis", "a", "out", "o", "timeout"],
        "verify" => &["all", "grid", "failures", "html", "json", "no-cache", "cache"],
        "verify-vendor" => &["models", "html"],
        "verify-approx" => &["models", "json"],
        "report" => &["html", "o", "out", "svg", "fft", "window", "sections", "run-missing", "theme"],
        "tline-calc" if a.pos.first().is_some_and(|f| f.ends_with(".bsc")) => &["part", "p"],
        "parts" => &["query", "q", "template", "t", "kind", "o", "out"],
        "import" => &["schematic", "s", "out", "o", "report", "r", "no-supplies", "flat", "quiet", "q"],
        "models" => &["kind", "k", "limit", "n", "jobs", "j", "force", "retry-broken", "mpn", "only", "catalog", "timeout", "models-only", "changed", "stamp-fp", "progress", "out", "o", "show", "ids", "md", "retry-encrypted", "pspice-only", "pspice-jobs", "pspice-chunk", "pspice-quick", "pspice-upgrade", "family", "cache", "lines", "merge"],
        "serve" => &["port", "p"],
        _ => return None,
    })
}

/// First option or switch `cmd` does not know, as typed (`--stp`).
fn unknown_option(cmd: &str, a: &Args) -> Option<String> {
    let known = known_options(cmd, a)?;
    let names = a.opts.iter().map(|(k, _)| k).chain(&a.flags);
    let bad = names.filter(|n| !matches!(n.as_str(), "help" | "h")).find(|n| !known.contains(&n.as_str()))?;
    Some(a.typed.iter().find(|(k, _)| k == bad).map_or_else(|| format!("--{bad}"), |(_, t)| t.clone()))
}

/// A value option typed without its value (`bspice tran f.bsc --stop`, or `--stop --max-step 1u`): it was taken for a
/// switch and the run went on with the default.
fn valueless_option(cmd: &str, a: &Args) -> Option<String> {
    if !matches!(cmd, "op" | "tran" | "ac" | "dc" | "noise" | "pz" | "loopgain") {
        return None;
    }
    let bad = a.flags.iter().find(|n| !matches!(n.as_str(), "help" | "h" | "predictor"))?;
    Some(a.typed.iter().find(|(k, _)| k == bad).map_or_else(|| format!("--{bad}"), |(_, t)| t.clone()))
}

fn is_flag(name: &str) -> bool {
    // boolean switches: they never take the next word as their value (`bspice import --flat x.zip`)
    matches!(name, "quiet" | "q" | "pretty" | "help" | "h" | "warnings" | "failures" | "all" | "flat" | "no-supplies" | "force" | "retry-broken" | "models-only" | "changed" | "stamp-fp" | "retry-encrypted" | "pspice-only" | "pspice-quick" | "pspice-upgrade" | "diff" | "md" | "run-missing" | "predictor" | "list")
}

/// The usage lines of one command, cut from `USAGE` (its entry and the lines that continue it), or for `bspice help`
/// the whole text. None for a name that is no command.
fn usage_of(cmd: &str) -> Option<String> {
    if matches!(cmd, "help" | "--help" | "-h") {
        return Some(USAGE.to_string());
    }
    let head = format!("  bspice {cmd}");
    let mut out: Vec<&str> = vec![];
    let mut on = false;
    for l in USAGE.lines() {
        if l.starts_with("  bspice ") {
            on = l.starts_with(&head) && l[head.len()..].starts_with([' ', '\t']) || l == head;
        } else if l.trim().is_empty() || !l.starts_with(' ') {
            on = false;
        }
        if on {
            out.push(l);
        }
    }
    if out.is_empty() {
        // a command with no entry of its own (version, tline-calc ...) still exists: the whole text
        return matches!(cmd, "version" | "--version" | "ngspice-worker").then(|| USAGE.to_string());
    }
    Some(format!("USAGE
{}

Every command takes --threads auto|N. Numbers accept SI suffixes: 10m, 1u, 4.7k, 1meg. Exit codes: 0 ok, 1 diagnostics with errors, 2 usage error. `bspice help` lists every command.", out.join("
")))
}

fn usage_err(msg: &str) -> ExitCode {
    eprintln!("bspice: {msg}\nRun `bspice help` for usage.");
    ExitCode::from(2)
}

fn read(path: &str) -> Result<String, ExitCode> {
    bs_cli::fsx::read_text(Path::new(path)).map_err(|m| {
        print_diags(Some(path), &[DiagJson::error("E_FILE", m, "Check the path. Run from the repository root or pass an absolute path.")]);
        ExitCode::from(1)
    })
}

fn print_diags(file: Option<&str>, d: &[DiagJson]) {
    for x in d {
        let mut v = x.to_value();
        if let (Some(f), Value::Object(m)) = (file, &mut v) {
            m.insert("file".into(), json!(f.replace('\\', "/")));
        }
        println!("{v}");
    }
}

/// Take the global `--threads auto|N` (also `--threads=N`) out of the arguments and apply it (bs_cli::threads).
/// Ok(false) when it was not given.
fn take_threads(argv: &mut Vec<String>) -> Result<bool, String> {
    let Some(i) = argv.iter().position(|a| a == "--threads" || a.starts_with("--threads=")) else { return Ok(false) };
    let val = match argv[i].split_once('=') {
        Some((_, v)) => {
            let v = v.to_string();
            argv.remove(i);
            v
        }
        None if i + 1 < argv.len() && !argv[i + 1].starts_with("--") => {
            let v = argv.remove(i + 1);
            argv.remove(i);
            v
        }
        None => return Err("--threads needs a value: auto or a whole number (for example --threads 4)".into()),
    };
    bs_cli::threads::apply(bs_engine::threads::parse(&val)?);
    Ok(true)
}

/// `bspice ... | head`: stdout closes early and `println!` panics ("failed printing to stdout"), which printed a Rust
/// panic and exit code 101 for a command that did nothing wrong. It ends the program quietly instead.
fn quiet_on_closed_stdout() {
    let default = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let msg = info.payload().downcast_ref::<String>().map(|s| s.as_str()).or_else(|| info.payload().downcast_ref::<&str>().copied()).unwrap_or("");
        if msg.starts_with("failed printing to stdout") {
            std::process::exit(0);
        }
        default(info);
    }));
}

fn main() -> ExitCode {
    quiet_on_closed_stdout();
    let mut argv: Vec<String> = std::env::args().skip(1).collect();
    match take_threads(&mut argv) {
        Ok(true) => {}
        Ok(false) => bs_cli::threads::apply(bs_engine::threads::setting()),
        Err(m) => return usage_err(&m),
    }
    // hidden: a worker process for parallel ngspice runs (bs_ngspice pool), started by this program itself
    if argv.first().map(String::as_str) == Some("ngspice-worker") {
        return ExitCode::from(bs_ngspice::worker_main().clamp(0, 255) as u8);
    }
    bs_cli::threads::enable_ngspice_workers(&["ngspice-worker"]);
    let Some(cmd) = argv.first().cloned() else {
        println!("{USAGE}");
        return ExitCode::from(2);
    };
    // its own parser: the commands and flags come from the MCP tool schema (bs_cli::app_cmd)
    if cmd == "app" {
        return bs_cli::app_cmd::run(&argv[1..]);
    }
    let args = Args::parse(&argv[1..]);
    if let Some(o) = unknown_option(&cmd, &args) {
        let known = known_options(&cmd, &args).unwrap_or(&[]);
        let list = if known.is_empty() { "it takes no options".to_string() } else { format!("known: {}", known.iter().map(|k| if k.len() == 1 { format!("-{k}") } else { format!("--{k}") }).collect::<Vec<_>>().join(", ")) };
        return usage_err(&format!("unknown option `{o}` for `{cmd}` ({list})"));
    }
    if let Some(o) = valueless_option(&cmd, &args) {
        return usage_err(&format!("`{o}` needs a value (for example `{o} 10m`). Without it the run would use the default"));
    }
    // a second file (`bspice op a.bsc b.bsc`) was silently ignored
    let max_pos = match cmd.as_str() {
        "op" | "tran" | "ac" | "dc" | "noise" | "pz" | "loopgain" | "render" | "export-spice" | "export-faust" | "ngspice" | "report" | "verify" => Some(1),
        "verify-status" | "verify-vendor" | "verify-approx" | "mcp" | "serve" | "help" | "version" | "--version" => Some(0),
        _ => None, // validate takes several targets; tline-calc takes key=value words; parts / import / models parse their own
    };
    if let Some(n) = max_pos {
        if args.pos.len() > n {
            return usage_err(&format!("`{cmd}` takes {} but got: {}", if n == 0 { "no file arguments".to_string() } else { "one file".to_string() }, args.pos.join(" ")));
        }
    }
    // `bspice tran --help` printed "tran needs a .bsc file" (exit 2); show the usage of that command instead
    // import and parts too (HX4-4: `bspice import x.cir --help` imported and wrote x.bsc, `parts list --help` listed)
    if args.flags.iter().any(|f| f == "help" || f == "h") && cmd != "models" {
        return match usage_of(&cmd) {
            Some(u) => {
                println!("{u}");
                ExitCode::SUCCESS
            }
            // `bspice bogus --help` said ok and printed the global help
            None => usage_err(&format!("unknown command `{cmd}`")),
        };
    }
    match cmd.as_str() {
        "help" | "--help" | "-h" => {
            println!("{USAGE}");
            ExitCode::SUCCESS
        }
        "--version" | "version" => {
            println!("bspice {} (engine: {})", env!("CARGO_PKG_VERSION"), if bs_cli::sim::engine_available() { "linked" } else { "missing" });
            ExitCode::SUCCESS
        }
        "validate" => cmd_validate(&args),
        "op" | "tran" | "ac" | "dc" | "noise" | "pz" | "loopgain" => cmd_sim(&cmd, &args),
        "render" => cmd_render(&args),
        "export-spice" => cmd_export_spice(&args),
        "export-faust" => cmd_export_faust(&args),
        "ngspice" => cmd_ngspice(&args),
        "verify" => cmd_verify(&args),
        "verify-faust" => cmd_verify_faust(&args),
        "verify-vendor" => cmd_verify_vendor(&args),
        "verify-approx" => cmd_verify_approx(&args),
        "verify-status" => {
            println!("{}", serde_json::to_string_pretty(&bs_cli::report::verification_status()).unwrap_or_default());
            ExitCode::SUCCESS
        }
        "report" => cmd_report(&args),
        "tline-calc" => cmd_tline_calc(&args),
        "parts" => bs_cli::parts_cmd::run(&args.pos, &args.opts),
        "import" => import_cmd::run(&args.pos, &args.opts, &args.flags),
        "models" => bs_cli::models_cmd::run(&args.pos, &args.opts, &args.flags),
        "mcp" => bs_cli::mcp::run_stdio(),
        "serve" => {
            // `--port abc` / `--port 99999` used to start silently on the default port (and take it from the app)
            let port = match args.opt(&["port", "p"]) {
                None => bs_cli::hub::DEFAULT_PORT,
                Some(s) => match s.parse::<u16>() {
                    Ok(p) if p > 0 => p,
                    _ => return usage_err(&format!("--port {s} is not a TCP port (1-65535)")),
                },
            };
            bs_cli::relay::serve(port)
        }
        other => usage_err(&format!("unknown command `{other}`")),
    }
}

/// `bspice tline-calc microstrip w=3m h=1.6m er=4.5 len=0.1` or `bspice tline-calc f.bsc --part T1`.
fn cmd_tline_calc(args: &Args) -> ExitCode {
    use bs_engine::devices::ext::tline_geom::calc;
    let Some(first) = args.pos.first() else {
        return usage_err("tline-calc needs a variant (ideal, microstrip, stripline, cpwg, wire, pair, coax, twisted) or a .bsc file");
    };
    let out = if first.ends_with(".bsc") {
        let c = match bs_engine::load_path(Path::new(first)) {
            Ok(c) => c,
            Err(d) => {
                for x in &d {
                    print_diags(Some(first), &[DiagJson::error(&x.code.to_string(), x.message.clone(), x.fix.clone())]);
                }
                return ExitCode::from(1);
            }
        };
        let id = args.opt(&["part", "p"]);
        let Some(p) = c.parts.iter().find(|p| matches!(p.kind.as_str(), "tline" | "tline_diff") && id.is_none_or(|i| p.id == i)) else {
            return usage_err("no tline / tline_diff part found (use --part <id>)");
        };
        calc(&p.kind, p.variant.as_deref(), &p.p)
    } else {
        let mut m = serde_json::Map::new();
        let kv = args.pos[1..].iter().filter_map(|s| s.split_once('=')).map(|(k, v)| (k.to_string(), v.to_string()));
        let opts = args.opts.iter().filter(|(k, _)| k != "diff").cloned();
        for (k, v) in kv.chain(opts) {
            match bs_engine::params::parse_value(&v) {
                // nan / inf would be stored as null, which reads as "not given" and runs on the default
                Some(x) if x.is_finite() => m.insert(k, json!(x)),
                _ => return usage_err(&format!("{k}={v} is not a finite number")),
            };
        }
        let kind = if args.flags.iter().any(|f| f == "diff") || args.opt(&["diff"]).is_some() { "tline_diff" } else { "tline" };
        calc(kind, Some(first), &m)
    };
    println!("{}", serde_json::to_string_pretty(&out).unwrap_or_default());
    if out.ok {
        ExitCode::SUCCESS
    } else {
        ExitCode::from(1)
    }
}

fn collect_bsc(p: &Path, out: &mut Vec<PathBuf>) {
    if p.is_dir() {
        let mut entries: Vec<PathBuf> = std::fs::read_dir(p).map(|rd| rd.flatten().map(|e| e.path()).collect()).unwrap_or_default();
        entries.sort();
        for e in entries {
            collect_bsc(&e, out);
        }
    } else if p.extension().map(|x| x == "bsc").unwrap_or(false) {
        out.push(p.to_path_buf());
    }
}

fn cmd_validate(args: &Args) -> ExitCode {
    if args.pos.is_empty() {
        return usage_err("validate needs a .bsc file or a folder");
    }
    let target = args.pos.join(" ");
    let mut files = vec![];
    // every file or folder named (`validate a.bsc b.bsc` used to check only a.bsc)
    for t in &args.pos {
        let p = Path::new(t);
        if !p.exists() {
            print_diags(Some(t), &[DiagJson::error("E_FILE", format!("{t} does not exist."), "Pass an existing .bsc file or folder (paths are relative to the current directory).")]);
            return ExitCode::from(1);
        }
        if p.is_file() {
            // a file named on the command line is always validated, whatever its extension
            files.push(p.to_path_buf());
        } else {
            collect_bsc(p, &mut files);
        }
    }
    if files.is_empty() {
        print_diags(Some(&target), &[DiagJson::warning("E_FILE", format!("No .bsc files found in {target}."), "Point validate at a folder containing .bsc circuits.")]);
        return ExitCode::SUCCESS;
    }
    let (mut n_err, mut n_warn, mut bad_files) = (0, 0, 0);
    // files validate in parallel (one per core); diagnostics print in file order
    let all = bs_verify::par::map(&files, |f| bs_cli::sim::validate_path(f));
    for (f, d) in files.iter().zip(all) {
        let fs = f.to_string_lossy().to_string();
        let errs = d.iter().filter(|x| x.is_error()).count();
        n_err += errs;
        n_warn += d.len() - errs;
        if errs > 0 {
            bad_files += 1;
        }
        print_diags(Some(&fs), &d);
    }
    eprintln!("validated {} file(s): {} with errors, {} error(s), {} warning(s)", files.len(), bad_files, n_err, n_warn);
    if n_err > 0 {
        ExitCode::from(1)
    } else {
        ExitCode::SUCCESS
    }
}

fn sim_params(cmd: &str, a: &Args) -> Value {
    let mut m = serde_json::Map::new();
    let pairs: &[(&str, &[&str])] = match cmd {
        "tran" => &[("reltol", &["reltol"]), ("rescue", &["rescue"]), ("stop", &["stop", "tstop"]), ("maxStep", &["max-step", "maxstep", "step"]), ("method", &["method"]), ("maxMemory", &["max-memory"]), ("timeout", &["timeout"])],
        "ac" => &[("reltol", &["reltol"]), ("rescue", &["rescue"]), ("source", &["source", "src"]), ("fStart", &["fstart", "f-start"]), ("fStop", &["fstop", "f-stop"]), ("ptsPerDec", &["ppd", "pts-per-dec", "points"])],
        "dc" => &[("reltol", &["reltol"]), ("rescue", &["rescue"]), ("source", &["source", "src"]), ("start", &["start"]), ("stop", &["stop"]), ("step", &["step"])],
        "op" => &[("reltol", &["reltol"]), ("rescue", &["rescue"])],
        "noise" => &[("reltol", &["reltol"]), ("rescue", &["rescue"]), ("source", &["source", "src"]), ("output", &["output", "node"]), ("fStart", &["fstart", "f-start"]), ("fStop", &["fstop", "f-stop"]), ("ptsPerDec", &["ppd", "pts-per-dec", "points"])],
        "pz" => &[("reltol", &["reltol"]), ("rescue", &["rescue"]), ("source", &["source", "src"]), ("output", &["output", "node"])],
        "loopgain" => &[("reltol", &["reltol"]), ("rescue", &["rescue"]), ("at", &["at", "break"]), ("fStart", &["fstart", "f-start"]), ("fStop", &["fstop", "f-stop"]), ("ptsPerDec", &["ppd", "pts-per-dec", "points"])],
        _ => &[],
    };
    for (key, names) in pairs {
        if let Some(v) = a.opt(names) {
            m.insert(key.to_string(), json!(v));
        }
    }
    // `--predictor` (tran): start each time step's Newton solve from a point extrapolated from the last two steps
    if cmd == "tran" && a.flags.iter().any(|f| f == "predictor") {
        m.insert("predictor".into(), json!(true));
    }
    // `--probes V(OUT),I(L1)`: the signals a long vendor-model run keeps (the app sends the probed signals the same way)
    if let Some(v) = a.opt(&["probes"]) {
        // kept as one text: the signal names contain commas (V(N@8,0), V(OUT,REF)), so the run splits it against the
        // circuit's own signal names (sim.rs keep_mask)
        m.insert("probes".into(), json!(v));
    }
    Value::Object(m)
}

fn cmd_sim(cmd: &str, args: &Args) -> ExitCode {
    let Some(file) = args.pos.first() else { return usage_err(&format!("{cmd} needs a .bsc file")) };
    let text = match read(file) {
        Ok(t) => t,
        Err(c) => return c,
    };
    // --temp / --corners: the analysis once per circuit temperature (or corner of supply and temperature)
    if args.opt(&["temp"]).is_some() || args.opt(&["corners"]).is_some() {
        return cmd_sweep(cmd, args, file, &text);
    }
    // a circuit with vendor models runs the way the app's Simulate does: the vendor files in ngspice (accurate mode)
    if bs_cli::mcp::accurate_needed(&text) {
        let base = Path::new(file).parent().map(|p| p.to_path_buf()).filter(|p| !p.as_os_str().is_empty()).unwrap_or_else(|| std::env::current_dir().unwrap_or_default());
        // the D03 memory limit on ngspice's transient too: stopped once its projected size passes the limit
        let params = sim_params(cmd, args);
        let csv = args.opt(&["out", "o"]).is_some_and(|o| o == "csv" || o.to_ascii_lowercase().ends_with(".csv"));
        let factor = if csv { bs_cli::sim::budget::CLI_CSV_FACTOR } else { bs_cli::sim::budget::CLI_FACTOR };
        let budget = match bs_cli::sim::budget::ngspice_budget(&params, factor) {
            Ok(b) => b,
            Err(d) => {
                print_diags(Some(file), &d);
                return ExitCode::from(1);
            }
        };
        // --timeout on an ngspice run too (HO4: only the built-in engine's watchdog read it, so a vendor-model transient
        // ran on past it). ngspice does not look at a stop flag while it solves an operating point, so the watchdog ends
        // the process, as `bspice ngspice --timeout` does (D34)
        let (done_tx, done_rx) = std::sync::mpsc::channel::<()>();
        if let Ok(Some(secs)) = bs_cli::sim::budget::timeout_secs(&params) {
            let shown = file.to_string();
            std::thread::spawn(move || {
                if let Err(std::sync::mpsc::RecvTimeoutError::Timeout) = done_rx.recv_timeout(std::time::Duration::from_secs_f64(secs)) {
                    print_diags(
                        Some(shown.as_str()),
                        &[DiagJson::error(
                            "E_TIMEOUT",
                            format!("The ngspice run (vendor models) was stopped after {} (--timeout).", bs_engine::diag::eng(secs, "s")),
                            "Give it longer with a larger --timeout, raise the maximum step (--max-step) or shorten the stop time (--stop).",
                        )],
                    );
                    std::process::exit(1);
                }
            });
        }
        let result = bs_ngspice::budget::with(budget, || bs_cli::mcp::accurate_simulate(&text, cmd, &params, &base));
        drop(done_tx);
        return match result {
            Ok(v) => {
                for d in v.get("diags").and_then(|d| d.as_array()).into_iter().flatten() {
                    eprintln!("{d}");
                }
                write_result(&v, args.opt(&["out", "o"]), file)
            }
            Err(e) => {
                for d in e.as_array().into_iter().flatten() {
                    println!("{d}");
                }
                ExitCode::from(1)
            }
        };
    }
    // a transient keeps every step: one that will not fit in memory is refused before it starts (D03)
    let run = || bs_cli::sim::simulate_path(Path::new(file), cmd, &sim_params(cmd, args));
    let csv = args.opt(&["out", "o"]).is_some_and(|o| o == "csv" || o.to_ascii_lowercase().ends_with(".csv"));
    let factor = if csv { bs_cli::sim::budget::CLI_CSV_FACTOR } else { bs_cli::sim::budget::CLI_FACTOR };
    match bs_cli::sim::budget::budgeted(factor, run) {
        Ok(v) => {
            for d in v.get("diags").and_then(|d| d.as_array()).into_iter().flatten() {
                eprintln!("{d}");
            }
            write_result(&v, args.opt(&["out", "o"]), file)
        }
        Err(d) => {
            print_diags(Some(file), &d);
            if any_error(&d) {
                ExitCode::from(1)
            } else {
                ExitCode::SUCCESS
            }
        }
    }
}

/// `--temp` / `--corners` on op, tran, ac, dc and noise (bs_cli::tempsweep): every run side by side, JSON with one entry
/// per run, or CSV with every signal once per run.
fn cmd_sweep(cmd: &str, args: &Args, file: &str, text: &str) -> ExitCode {
    let doc: Value = match serde_json::from_str(text) {
        Ok(v) => v,
        Err(e) => {
            print_diags(Some(file), &[DiagJson::error("E_PARSE", format!("{file} is not valid JSON: {e}."), "Check the file.")]);
            return ExitCode::from(1);
        }
    };
    let temps = args.opt(&["temp"]).unwrap_or(bs_cli::tempsweep::DEFAULT_TEMPS);
    let corners = args.opt(&["corners"]);
    let runs = match bs_cli::tempsweep::plan(&doc, temps, corners) {
        Ok(r) => r,
        Err(m) => return usage_err(&m),
    };
    let params = sim_params(cmd, args);
    let csv = args.opt(&["out", "o"]).is_some_and(|o| o == "csv" || o.to_ascii_lowercase().ends_with(".csv"));
    // the runs go side by side: each gets its share of the memory budget
    let lanes = bs_engine::threads::for_jobs(runs.len()).max(1) as f64;
    let factor = if csv { bs_cli::sim::budget::CLI_CSV_FACTOR } else { bs_cli::sim::budget::CLI_FACTOR } * lanes;
    let r = bs_cli::sim::budget::budgeted(factor, || bs_cli::tempsweep::run_all(text, Some(Path::new(file)), cmd, &params, &runs, corners.is_some()));
    match r {
        Ok(v) => {
            for run in v["runs"].as_array().into_iter().flatten() {
                for d in run["result"].get("diags").and_then(|d| d.as_array()).into_iter().flatten() {
                    eprintln!("{} {d}", run["label"].as_str().unwrap_or(""));
                }
            }
            if csv {
                let Some(text) = bs_cli::tempsweep::csv(&v) else {
                    print_diags(Some(file), &[DiagJson::error("E_FORMAT", "This sweep has no table to write as CSV.", "Use --out json.")]);
                    return ExitCode::from(1);
                };
                return match args.opt(&["out", "o"]) {
                    Some("csv") => {
                        print!("{text}");
                        ExitCode::SUCCESS
                    }
                    Some(p) => {
                        if let Some(e) = refuse_overwrite(file, p) {
                            return e;
                        }
                        match std::fs::write(p, text) {
                            Ok(()) => {
                                eprintln!("wrote {p}");
                                ExitCode::SUCCESS
                            }
                            Err(e) => {
                                print_diags(Some(file), &[DiagJson::error("E_FILE", format!("Cannot write {p}: {e}."), "Check the folder exists and is writable.")]);
                                ExitCode::from(1)
                            }
                        }
                    }
                    None => ExitCode::SUCCESS,
                };
            }
            write_result(&v, args.opt(&["out", "o"]), file)
        }
        Err(e) => {
            for d in e.as_array().into_iter().flatten() {
                println!("{d}");
            }
            ExitCode::from(1)
        }
    }
}

/// Waves (`t` + `series`) or AcResult (`f` + `series` mag/phase) -> CSV (bs_cli::textout, rows formatted side by side).
#[cfg(test)]
fn to_csv(v: &Value) -> Option<String> {
    bs_cli::textout::csv_parts(v).map(|p| p.concat())
}

/// HO6: an output path that is the input circuit itself (`export-spice x.bsc -o x.bsc`, `tran x.bsc --out x.bsc`): the
/// circuit was overwritten by the netlist or the result without a word. Some(exit) when refused.
fn refuse_overwrite(src: &str, out: &str) -> Option<ExitCode> {
    let (Ok(a), Ok(b)) = (std::fs::canonicalize(src), std::fs::canonicalize(out)) else { return None };
    if a != b {
        return None;
    }
    print_diags(
        Some(src),
        &[DiagJson::error("E_FILE", format!("The output {out} is the circuit file itself, so it was not written (it would replace the circuit)."), "Choose another output file name.")],
    );
    Some(ExitCode::from(1))
}

fn write_result(v: &Value, out: Option<&str>, src: &str) -> ExitCode {
    let (fmt, path) = match out {
        None | Some("json") => ("json", None),
        Some("csv") => ("csv", None),
        Some(p) => (if p.to_ascii_lowercase().ends_with(".csv") { "csv" } else { "json" }, Some(p)),
    };
    if let Some(e) = path.and_then(|p| refuse_overwrite(src, p)) {
        return e;
    }
    // the text is formatted in pieces on the Threads setting's cores (bs_cli::textout), then written in order
    let parts = if fmt == "csv" {
        match bs_cli::textout::csv_parts(v) {
            Some(t) => t,
            None => {
                print_diags(Some(src), &[DiagJson::error("E_FORMAT", "This result has no waveform table, so it cannot be written as CSV.", "Use --out json for operating points.")]);
                return ExitCode::from(1);
            }
        }
    } else {
        bs_cli::textout::pretty_json_parts(v)
    };
    let write_all = |w: &mut dyn std::io::Write| -> std::io::Result<()> {
        for p in &parts {
            w.write_all(p.as_bytes())?;
        }
        w.flush()
    };
    match path {
        None => {
            let mut o = std::io::BufWriter::new(std::io::stdout().lock());
            match write_all(&mut o).and_then(|_| std::io::Write::write_all(&mut o, b"
")).and_then(|_| std::io::Write::flush(&mut o)) {
                Ok(()) => ExitCode::SUCCESS,
                // `bspice tran x | head`: the reader has what it wanted
                Err(e) if e.kind() == std::io::ErrorKind::BrokenPipe => ExitCode::SUCCESS,
                // a full disk behind `> out.json` used to exit 0 with half a file
                Err(e) => {
                    eprintln!("bspice: cannot write the result to stdout: {e}.");
                    ExitCode::from(1)
                }
            }
        }
        Some(p) => match std::fs::File::create(p).and_then(|f| write_all(&mut std::io::BufWriter::new(f))) {
            Ok(()) => {
                eprintln!("wrote {p}");
                ExitCode::SUCCESS
            }
            Err(e) => {
                print_diags(Some(src), &[DiagJson::error("E_FILE", format!("Cannot write {p}: {e}."), "Check the folder exists and is writable.")]);
                ExitCode::from(1)
            }
        },
    }
}

fn cmd_render(args: &Args) -> ExitCode {
    let Some(file) = args.pos.first() else { return usage_err("render needs a .bsc file") };
    let Some(png) = args.opt(&["png", "o", "out"]) else { return usage_err("render needs --png <out.png>") };
    let text = match read(file) {
        Ok(t) => t,
        Err(c) => return c,
    };
    let doc: Value = match serde_json::from_str(&text) {
        Ok(v) => v,
        Err(e) => {
            print_diags(Some(file), &[DiagJson::error("E_PARSE", format!("{file} is not valid JSON: {e}."), "Fix the JSON at that line and column.")]);
            return ExitCode::from(1);
        }
    };
    // `[]`, `null` or a number is valid JSON but no circuit: it used to give a blank picture and exit 0
    if !doc.is_object() {
        print_diags(Some(file), &[DiagJson::error("E_PARSE", format!("{file} is valid JSON but not a circuit: a .bsc file is a JSON object."), "Pass a .bsc file saved from BetterSPICE.")]);
        return ExitCode::from(1);
    }
    // a typo (`--scale 2O`) or 0 used to render silently at the default scale / an empty picture
    let scale = match args.opt(&["scale"]) {
        None => 20.0,
        Some(s) => match bs_engine::params::parse_value(s) {
            Some(v) if v > 0.0 && v.is_finite() => v,
            _ => return usage_err(&format!("--scale {s} is not a positive number (pixels per grid unit, e.g. --scale 20)")),
        },
    };
    let opt = bs_cli::render::RenderOptions { scale: scale as f32, ..Default::default() };
    if let Some(e) = refuse_overwrite(file, png) {
        return e;
    }
    match bs_cli::render::render_png(&doc, &opt).and_then(|b| std::fs::write(png, b).map_err(|e| format!("Cannot write {png}: {e}."))) {
        Ok(()) => {
            eprintln!("wrote {png}");
            ExitCode::SUCCESS
        }
        Err(m) => {
            print_diags(Some(file), &[DiagJson::error("E_RENDER", m, "Check the output path and the circuit's pins/wires.")]);
            ExitCode::from(1)
        }
    }
}

fn cmd_export_spice(args: &Args) -> ExitCode {
    let Some(file) = args.pos.first() else { return usage_err("export-spice needs a .bsc file") };
    let text = match read(file) {
        Ok(t) => t,
        Err(c) => return c,
    };
    let _ = &text;
    match bs_cli::sim::export_spice_path(Path::new(file)) {
        Ok(net) => match args.opt(&["o", "out"]) {
            Some(p) if refuse_overwrite(file, p).is_some() => ExitCode::from(1),
            Some(p) => match std::fs::write(p, net) {
                Ok(()) => {
                    eprintln!("wrote {p}");
                    ExitCode::SUCCESS
                }
                Err(e) => {
                    print_diags(Some(file), &[DiagJson::error("E_FILE", format!("Cannot write {p}: {e}."), "Check the folder exists and is writable.")]);
                    ExitCode::from(1)
                }
            },
            None => {
                print!("{net}");
                ExitCode::SUCCESS
            }
        },
        Err(d) => {
            print_diags(Some(file), &d);
            ExitCode::from(1)
        }
    }
}

/// `bspice export-faust`: the Faust program of an audio circuit (bs_engine::export_faust), on stdout or in `-o`; its notes
/// go to stderr as JSON lines, so the program on stdout stays clean.
/// `bspice verify-faust`: every Faust export of the circuits named (a folder: its `.bsc` files) checked against the
/// engine (bs_engine::export_faust::verify), one line per output; exits with 1 when a check fails or a circuit errs.
fn cmd_verify_faust(args: &Args) -> ExitCode {
    if args.pos.is_empty() {
        return usage_err("verify-faust needs .bsc files or folders");
    }
    let mut files = Vec::new();
    for p in &args.pos {
        let path = Path::new(p);
        if path.is_dir() {
            let mut v: Vec<_> = match std::fs::read_dir(path) {
                Ok(r) => r.filter_map(|e| e.ok().map(|e| e.path())).filter(|f| f.extension().is_some_and(|x| x == "bsc")).collect(),
                Err(e) => return usage_err(&format!("cannot read the folder {p}: {e}")),
            };
            v.sort();
            files.extend(v);
        } else {
            files.push(path.to_path_buf());
        }
    }
    let (mut pass, mut fail, mut skip, mut err) = (0, 0, 0, 0);
    for f in &files {
        let name = f.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        match bs_cli::sim::verify_faust_path(f) {
            Ok(Err(why)) => {
                skip += 1;
                println!("SKIP   {name}: {why}");
            }
            Ok(Ok(checks)) => {
                let ok = checks.iter().all(|c| c.4);
                if ok {
                    pass += 1;
                } else {
                    fail += 1;
                }
                for (method, what, value, tol, p, how) in checks {
                    println!("{}  {name}  {method}  {what}  {value:.2e} (tol {tol:.0e}, {how})", if p { "PASS " } else { "FAIL " });
                }
            }
            Err(d) => {
                err += 1;
                let m = d.first().map(|x| x.message.clone()).unwrap_or_default();
                println!("ERROR  {name}: {m}");
            }
        }
    }
    println!("{} circuits: {pass} pass, {fail} fail, {skip} skipped, {err} errors", files.len());
    if fail + err > 0 {
        ExitCode::from(1)
    } else {
        ExitCode::SUCCESS
    }
}

fn cmd_export_faust(args: &Args) -> ExitCode {
    let Some(file) = args.pos.first() else { return usage_err("export-faust needs a .bsc file") };
    if let Err(c) = read(file) {
        return c;
    }
    if args.flags.iter().any(|f| f == "list") {
        return match bs_cli::sim::faust_interface_path(Path::new(file)) {
            Ok(t) => {
                print!("{t}");
                ExitCode::SUCCESS
            }
            Err(d) => {
                print_diags(Some(file), &d);
                ExitCode::from(1)
            }
        };
    }
    let names = |k: &[&str]| -> Vec<String> { args.opt(k).map(|v| v.split(',').map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).collect()).unwrap_or_default() };
    let fmax = match args.opt(&["fmax"]) {
        None => 0.0,
        Some(v) => match bs_engine::params::parse_value(v) {
            Some(f) if f.is_finite() && f > 0.0 => f,
            _ => return usage_err(&format!("--fmax needs a frequency in Hz above 0 (for example 20k), not `{v}`")),
        },
    };
    let method = args.opt(&["method"]).unwrap_or("auto").to_ascii_lowercase();
    if !matches!(method.as_str(), "auto" | "sos" | "dk" | "wdf") {
        return usage_err(&format!("--method takes auto, sos, dk or wdf, not `{method}`"));
    }
    let mut srs = Vec::new();
    for v in names(&["sr"]) {
        match bs_engine::params::parse_value(&v) {
            Some(f) if f.is_finite() && f >= 1000.0 => srs.push(f),
            _ => return usage_err(&format!("--sr needs sample rates in Hz (for example 48000 or 44.1k,48k), not `{v}`")),
        }
    }
    let iters = match args.opt(&["iters"]) {
        None => 0,
        Some(v) => match v.parse::<usize>() {
            Ok(n) if (1..=100).contains(&n) => n,
            _ => return usage_err(&format!("--iters needs a number of Newton iterations from 1 to 100, not `{v}`")),
        },
    };
    let controls = match args.opt(&["controls"]) {
        None => None,
        Some(v) if v.trim().eq_ignore_ascii_case("none") => Some(Vec::new()),
        Some(_) => Some(names(&["controls"])),
    };
    let oversample = match args.opt(&["oversample"]) {
        None => 1,
        Some(v) => match v.parse::<usize>() {
            Ok(n) if (1..=16).contains(&n) => n,
            _ => return usage_err(&format!("--oversample needs a factor from 1 to 16 (for example 4), not `{v}`")),
        },
    };
    let opamp_rails = match args.opt(&["opamps"]).map(|v| v.to_ascii_lowercase()) {
        None => false,
        Some(v) if v == "linear" => false,
        Some(v) if v == "rails" => true,
        Some(v) => return usage_err(&format!("--opamps takes linear or rails, not `{v}`")),
    };
    let solver = match args.opt(&["solver"]).map(|v| v.to_ascii_lowercase()) {
        None => String::new(),
        Some(v) if ["newton", "table", "omega"].contains(&v.as_str()) => v,
        Some(v) => return usage_err(&format!("--solver takes newton, table or omega, not `{v}`")),
    };
    let f = bs_cli::sim::FaustCli { inputs: names(&["source", "src"]), outputs: names(&["output", "node"]), fmax, method, srs, iters, controls, oversample, opamp_rails, solver };
    match bs_cli::sim::export_faust_path(Path::new(file), f) {
        Ok((text, notes)) => {
            for n in &notes {
                let mut v = n.to_value();
                if let Value::Object(m) = &mut v {
                    m.insert("file".into(), json!(file.replace('\\', "/")));
                }
                eprintln!("{v}");
            }
            match args.opt(&["o", "out"]) {
                Some(p) if refuse_overwrite(file, p).is_some() => ExitCode::from(1),
                Some(p) => match std::fs::write(p, text) {
                    Ok(()) => {
                        eprintln!("wrote {p}");
                        ExitCode::SUCCESS
                    }
                    Err(e) => {
                        print_diags(Some(file), &[DiagJson::error("E_FILE", format!("Cannot write {p}: {e}."), "Check the folder exists and is writable.")]);
                        ExitCode::from(1)
                    }
                },
                None => {
                    print!("{text}");
                    ExitCode::SUCCESS
                }
            }
        }
        Err(d) => {
            print_diags(Some(file), &d);
            ExitCode::from(1)
        }
    }
}

fn cmd_ngspice(args: &Args) -> ExitCode {
    let Some(file) = args.pos.first() else { return usage_err("ngspice needs a netlist file (.cir / .sp)") };
    let text = match read(file) {
        Ok(t) => t,
        Err(c) => return c,
    };
    let card = args.opt(&["analysis", "a"]);
    if let Some(c) = card {
        if let Some(own) = analysis_cards(&text).first() {
            eprintln!("bspice ngspice: the netlist already has `{own}`; --analysis `{c}` runs as well and the result shows the plot ngspice made last.");
        }
    }
    // the deck the user named on the command line: its .control blocks and .include cards are what they asked for
    bs_ngspice::allow_deck_scripts(true);
    // D34: an endless `.control` loop (or a run that never ends) ran until the process was killed. ngspice runs the
    // script while it loads the deck and never looks at a stop flag there, so the watchdog ends the process itself.
    // seconds, min or h (HO: `2m` read as 2 ms with the SPICE suffixes)
    let secs = match args.opt(&["timeout"]).map(bs_cli::sim::parse_duration) {
        None => 600.0,
        Some(Ok(t)) if t >= 0.0 && t.is_finite() => t,
        Some(Err(m)) => return usage_err(&format!("--timeout {m}")),
        Some(_) => return usage_err("--timeout needs a number of seconds, min or h (0 = no limit)"),
    };
    let (done_tx, done_rx) = std::sync::mpsc::channel::<()>();
    if secs > 0.0 {
        let shown = file.to_string();
        std::thread::spawn(move || {
            if let Err(std::sync::mpsc::RecvTimeoutError::Timeout) = done_rx.recv_timeout(std::time::Duration::from_secs_f64(secs)) {
                print_diags(
                    Some(shown.as_str()),
                    &[DiagJson::error(
                        "E_TIMEOUT",
                        format!("ngspice did not finish within {secs:.0} s (--timeout), so it was stopped. An endless loop in a .control block, or a run far longer than expected, does this."),
                        "Check the .control script for a loop that never ends, or give the run longer with --timeout <seconds> (0 = no limit).",
                    )],
                );
                std::process::exit(1);
            }
        });
    }
    let result = bs_cli::ngspice::run_ngspice(&text, card);
    drop(done_tx);
    match result {
        Ok(w) => {
            for l in &w.warnings {
                eprintln!("ngspice warning: {l}");
            }
            // no analysis card: ngspice only "ran" its constants plot; that is not a result
            if w.analysis == "const" {
                print_diags(Some(file), &[DiagJson::error("E_NGSPICE", "The netlist has no analysis card (.op, .tran, .ac, .dc), so ngspice produced no results.", "Add an analysis line before .end, or pass --analysis \".tran 1u 1m\".")]);
                return ExitCode::from(1);
            }
            let v = serde_json::to_value(&w).unwrap_or(Value::Null);
            let csvable = if w.x.is_empty() {
                // an operating point has no table (HX4-5: the CSV was a header and no numbers, exit 0): E_FORMAT, as
                // `bspice op --out csv` says
                json!({ "series": [] })
            } else if w.series.iter().any(|s| s.imag.is_some()) {
                // AC: magnitude in dB and phase, as `bspice ac --out csv` writes them (HX4-5: only the real part was
                // written, under the plain signal name)
                json!({
                    "f": w.x,
                    "series": w.series.iter().map(|s| {
                        let im = |i: usize| s.imag.as_ref().and_then(|v| v.get(i).copied()).unwrap_or(0.0);
                        let db: Vec<f64> = s.values.iter().enumerate().map(|(i, re)| 20.0 * re.hypot(im(i)).log10()).collect();
                        let deg: Vec<f64> = s.values.iter().enumerate().map(|(i, re)| im(i).atan2(*re).to_degrees()).collect();
                        json!({"name": s.name, "mag_db": db, "phase_deg": deg})
                    }).collect::<Vec<_>>()
                })
            } else {
                json!({
                    "t": w.x, "x_name": w.x_name,
                    "series": w.series.iter().map(|s| json!({"name": s.name, "values": s.values})).collect::<Vec<_>>()
                })
            };
            match args.opt(&["out", "o"]) {
                Some(o) if o == "csv" || o.to_ascii_lowercase().ends_with(".csv") => write_result(&csvable, Some(o), file),
                o => write_result(&v, o, file),
            }
        }
        Err(d) => {
            print_diags(Some(file), &d);
            ExitCode::from(1)
        }
    }
}

/// The analysis cards (`.tran ...`, `.op`, ...) in a netlist, as written.
fn analysis_cards(netlist: &str) -> Vec<String> {
    netlist
        .lines()
        .map(|l| l.trim())
        .filter(|l| {
            let w = l.split_whitespace().next().unwrap_or("").to_ascii_lowercase();
            matches!(w.as_str(), ".op" | ".tran" | ".ac" | ".dc" | ".noise" | ".tf" | ".sens" | ".pz" | ".disto")
        })
        .map(|l| l.to_string())
        .collect()
}

fn cmd_verify(args: &Args) -> ExitCode {
    let Some(target) = args.pos.first() else { return usage_err("verify needs a folder of .bsc + .verify.json files, or one .bsc file") };
    let p = Path::new(target);
    if !p.exists() {
        print_diags(Some(target), &[DiagJson::error("E_FILE", format!("{target} does not exist."), "Pass verification/circuits or a .bsc file (paths are relative to the current directory).")]);
        return ExitCode::from(1);
    }
    let all = args.flags.iter().any(|f| f == "all");
    if let Some(g) = args.opt(&["grid"]) {
        if !matches!(g, "union" | "ngspice") {
            return usage_err(&format!("--grid {g} is not a grid. Use --grid union or --grid ngspice"));
        }
        bs_verify::set_grid_ngspice(g == "ngspice");
    }
    let files = if all && p.is_dir() {
        // a sheet another circuit of the folder uses is verified through its parent, as in the run without --all
        // (suite.rs Orphan::ChildSheet): on its own it is a fragment, often with no source and floating nets
        let child: Vec<PathBuf> = bs_verify::suite::sidecar_less(p).into_iter().filter(|(_, k)| *k == bs_verify::suite::Orphan::ChildSheet).map(|(f, _)| f).collect();
        if !child.is_empty() {
            eprintln!("{} child sheet(s) verified through their parent circuit: {}", child.len(), child.iter().map(|f| f.display().to_string()).collect::<Vec<_>>().join(", "));
        }
        bs_verify::collect_all(p).into_iter().filter(|f| !child.contains(f)).collect()
    } else {
        bs_verify::collect(p)
    };
    if files.is_empty() {
        print_diags(Some(target), &[DiagJson::error("E_FILE", format!("No .bsc file with a .verify.json sidecar found in {target}."), "Add <name>.verify.json next to each circuit (see docs/VERIFICATION.md).")]);
        return ExitCode::from(1);
    }
    // circuits verify side by side on the Threads setting's cores (overlapping ngspice runs go to worker processes,
    // bs_ngspice pool); results keep the file order
    let grid = bs_verify::grid_ngspice();
    // Auto is capped at 6 threads, and any count is lowered to what the free memory holds (D17): ngspice refusing a
    // circuit for memory is the machine, not the circuit
    let explicit = bs_engine::threads::setting().is_some();
    let (threads, why) = bs_verify::suite::plan_threads(bs_engine::threads::get(), explicit, files.len(), bs_verify::suite::free_memory());
    if let Some(w) = why {
        eprintln!("{w}");
    }
    bs_engine::threads::set(Some(threads));
    // verify examples --all: ngspice results cached by deck hash and ngspice version, opt-in (--cache <dir> or
    // BSPICE_VERIFY_CACHE): the examples fill about 9 GB, and the engine side, which is not cached, is most of the time
    let cache = args.opt(&["cache"]).map(PathBuf::from).or_else(|| std::env::var_os("BSPICE_VERIFY_CACHE").map(PathBuf::from));
    if let (true, Some(d), false) = (all, cache, args.flags.iter().any(|f| f == "no-cache")) {
        eprintln!("ngspice result cache: {} (--no-cache to run every deck)", d.display());
        bs_verify::suite::set_cache(Some(d));
    }
    let t_run = std::time::Instant::now();
    let mut results = bs_verify::par::map(&files, |f| {
        bs_verify::set_grid_ngspice(grid);
        eprintln!("verify {}", f.display());
        // the text limit of every other command (HO9): a circuit over it is that circuit's error, the others still run
        if let Some(e) = std::fs::metadata(f).ok().and_then(|m| bs_cli::fsx::size_ok(f, m.len()).err()) {
            return bs_verify::CircuitResult { file: f.to_string_lossy().replace('\\', "/"), error: Some(e), ..Default::default() };
        }
        bs_verify::verify_file(f)
    });
    eprintln!("{} ({} circuits in {:.1} s)", bs_engine::threads::label(threads), files.len(), t_run.elapsed().as_secs_f64());
    if bs_verify::suite::cache_dir().is_some() {
        let (hits, stored) = bs_verify::suite::cache_stats();
        eprintln!("ngspice cache: {hits} runs read back, {stored} stored");
    }
    // a folder's circuits without a sidecar are an error (nothing checks them), not a silent skip (D18)
    if !all && p.is_dir() {
        let orphans = bs_verify::suite::orphan_results(p);
        if !orphans.is_empty() {
            results.extend(orphans);
            results.sort_by(|a, b| a.file.cmp(&b.file));
        }
    }
    print!("{}", bs_verify::text_table(&results, args.flags.iter().any(|f| f == "failures")));
    let sm = bs_verify::summarize(&results);
    // nothing compared (every circuit skipped, as one file without a sidecar whose parts are not exported): a SKIP that
    // says why and exit 1, never "0 / 0 circuits pass" with exit 0 (the D20 rule of verify-approx)
    let approx_n = results.iter().filter(|r| r.approximate.is_some()).count();
    let nothing = sm.circuits == 0 && approx_n == 0;
    if nothing {
        let skipped: Vec<&bs_verify::CircuitResult> = results.iter().filter(|r| r.skipped.is_some()).collect();
        println!("\nSKIP: nothing was compared with ngspice ({} of {} circuit(s) skipped)", skipped.len(), results.len());
        for r in skipped {
            let stem = Path::new(&r.file).file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
            println!("  {stem}: {}", r.skipped.as_deref().unwrap_or_default());
        }
    } else if sm.circuits == 0 {
        println!("\n0 circuits compared point by point, {approx_n} measured as approximate (vendor model in ngspice against the behavioural equivalent)");
    } else {
        println!(
            "\n{} / {} circuits, {} / {} analyses, {} / {} signals pass",
            sm.circuits_pass, sm.circuits, sm.analyses_pass, sm.analyses, sm.signals_pass, sm.signals
        );
    }
    if results.iter().flat_map(|r| r.analyses.iter()).flat_map(|a| a.signals.iter()).any(|s| s.reference == "converged") {
        println!("PASS* = within tolerance of ngspice run at reltol 1e-10. ngspice at the suite reltol had not converged that far itself.");
    }
    if results.iter().flat_map(|r| r.analyses.iter()).flat_map(|a| a.signals.iter()).any(|s| s.reference == "edge") {
        println!("PASS~ = pointwise error is interpolation at fast edges: window integrals between source corners and settled values agree (edge-aware check).");
    }
    if results.iter().flat_map(|r| r.analyses.iter()).flat_map(|a| a.signals.iter()).any(|s| s.reference == "fine") {
        println!("PASS^ = pointwise error is the sampling error of the example's max step: against ngspice run at a 5-20x finer step, ours is within the tolerance (or both are).");
    }
    if results.iter().flat_map(|r| r.analyses.iter()).flat_map(|a| a.signals.iter()).any(|s| s.reference == "periodic") {
        println!("PASS# = periodic steady state (periodicFrom in the .verify.json): the phase of a start-up set by round-off, or of numerical chatter, does not reproduce between simulators. Period, mean, rms and 2 % / 98 % levels over whole periods agree.");
    }
    if results.iter().flat_map(|r| r.analyses.iter()).flat_map(|a| a.signals.iter()).any(|s| s.reference == "known") {
        println!("PASS! = a known difference (knownDifferences in the .verify.json): ngspice is wrong on this signal, proved against an independent reference. Ours is within the listed bound of ngspice. The reason is in the signal's diagnosis.");
    }
    for r in &results {
        for a in &r.analyses {
            if !a.note.is_empty() {
                println!("note: {} {}: {}", Path::new(&r.file).file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_default(), a.kind, a.note);
            }
        }
    }
    if let Some(h) = args.opt(&["html"]) {
        // approximate-class measurements go with the curated suite report
        let approx = if all { vec![] } else { bs_verify::approx::run_all(bs_verify::vendor::default_library().as_deref()) };
        let page = bs_verify::html::verify_report_with(&results, &approx, "BetterSPICE verification against ngspice");
        if let Err(e) = std::fs::write(h, page) {
            print_diags(Some(h), &[DiagJson::error("E_FILE", format!("Cannot write {h}: {e}."), "Check the folder exists and is writable.")]);
            return ExitCode::from(1);
        }
        eprintln!("wrote {h}");
        // the per-device status that `bspice report` shows comes from the curated suite only
        if !all {
            let st = Path::new(h).with_file_name("status.json");
            // merged, not replaced: a run of one circuit or a sub-folder must not drop the other devices' status
            let old = std::fs::read_to_string(&st).ok();
            let fresh = bs_verify::report::status_json(&results, &approx);
            match std::fs::write(&st, bs_verify::report::merge_status_json(old.as_deref(), &fresh)) {
                Ok(()) => eprintln!("wrote {}", st.display()),
                Err(e) => {
                    print_diags(Some(&st.to_string_lossy()), &[DiagJson::error("E_FILE", format!("Cannot write {}: {e}.", st.display()), "The device status the inspector and reports show is now out of date. Check the folder is writable and run again.")]);
                    return ExitCode::from(1);
                }
            }
        }
    }
    if let Some(j) = args.opt(&["json"]) {
        let v = json!({ "summary": sm, "threads": threads, "results": results });
        if let Err(e) = std::fs::write(j, serde_json::to_string_pretty(&v).unwrap_or_default()) {
            print_diags(Some(j), &[DiagJson::error("E_FILE", format!("Cannot write {j}: {e}."), "Check the folder exists and is writable.")]);
            return ExitCode::from(1);
        }
        eprintln!("wrote {j}");
    }
    if sm.circuits_pass == sm.circuits && !nothing {
        ExitCode::SUCCESS
    } else {
        ExitCode::from(1)
    }
}

/// `--models <dir>` must name an existing folder (a typo used to run every fixture into a "Cannot read" row).
fn models_dir_arg(args: &Args) -> Result<Option<PathBuf>, ExitCode> {
    match args.opt(&["models"]) {
        Some(m) if !Path::new(m).is_dir() => {
            print_diags(None, &[DiagJson::error("E_FILE", format!("--models {m} is not a folder."), "Pass the KiCad-Spice-Library folder, or drop --models to use sources/models/KiCad-Spice-Library.")]);
            Err(ExitCode::from(1))
        }
        Some(m) => Ok(Some(PathBuf::from(m))),
        None => Ok(None),
    }
}

fn cmd_verify_vendor(args: &Args) -> ExitCode {
    let dir = match models_dir_arg(args) {
        Ok(d) => d,
        Err(c) => return c,
    };
    let dir = dir.or_else(bs_verify::vendor::default_library);
    let Some(dir) = dir else {
        print_diags(None, &[DiagJson::error("E_FILE", "KiCad-Spice-Library not found (looked for sources/models/KiCad-Spice-Library here and in the parent repositories).", "Pass --models <path to KiCad-Spice-Library>.")]);
        return ExitCode::from(1);
    };
    // its direct reference decks `.include` the untouched vendor files of the suite's library
    bs_ngspice::allow_deck_scripts(true);
    let results = bs_verify::vendor::run_all(&dir);
    print!("{}", bs_verify::vendor::text_table(&results));
    let pass = results.iter().filter(|r| r.pass).count();
    println!("
{pass} / {} vendor models pass", results.len());
    if let Some(h) = args.opt(&["html"]) {
        if let Err(e) = std::fs::write(h, bs_verify::vendor::html(&results)) {
            print_diags(Some(h), &[DiagJson::error("E_FILE", format!("Cannot write {h}: {e}."), "Check the folder exists and is writable.")]);
            return ExitCode::from(1);
        }
        eprintln!("wrote {h}");
    }
    if pass == results.len() && !results.is_empty() {
        ExitCode::SUCCESS
    } else {
        ExitCode::from(1)
    }
}

fn cmd_report(args: &Args) -> ExitCode {
    let Some(file) = args.pos.first() else { return usage_err("report needs a .bsc file") };
    let text = match read(file) {
        Ok(t) => t,
        Err(c) => return c,
    };
    let out = args.opt(&["html", "o", "out"]).map(|s| s.to_string()).unwrap_or_else(|| {
        let p = Path::new(file);
        p.with_extension("report.html").to_string_lossy().to_string()
    });
    let schematic_svg = match args.opt(&["svg"]) {
        Some(p) => match std::fs::read_to_string(p) {
            Ok(t) => Some(t),
            Err(e) => {
                print_diags(Some(p), &[DiagJson::error("E_FILE", format!("Cannot read the schematic SVG {p}: {e}."), "Pass an SVG exported by the editor, or drop --svg to use the built-in render.")]);
                return ExitCode::from(1);
            }
        },
        None => None,
    };
    let mut sel = serde_json::json!({});
    if let Some(v) = args.opt(&["fft"]) {
        sel["fftProbe"] = serde_json::json!(v);
    }
    if let Some(v) = args.opt(&["window"]) {
        sel["fftWindow"] = serde_json::json!(v);
    }
    if let Some(v) = args.opt(&["sections"]) {
        sel["sections"] = serde_json::json!(v);
    }
    if let Some(v) = args.opt(&["theme"]) {
        sel["theme"] = serde_json::json!(v);
    }
    sel["runMissing"] = serde_json::json!(args.flags.iter().any(|f| f == "run-missing") || args.opt(&["run-missing"]).is_some_and(|v| v != "false"));
    let mut opts = match bs_verify::report::ReportOptions::from_json(&sel) {
        Ok(o) => o,
        Err(m) => return usage_err(&m),
    };
    opts.schematic_svg = schematic_svg;
    if let Some(e) = refuse_overwrite(file, &out) {
        return e;
    }
    match bs_cli::report::generate_path(&text, Path::new(file), &opts) {
        Ok(page) => match std::fs::write(&out, page) {
            Ok(()) => {
                eprintln!("wrote {out}");
                ExitCode::SUCCESS
            }
            Err(e) => {
                print_diags(Some(file), &[DiagJson::error("E_FILE", format!("Cannot write {out}: {e}."), "Check the folder exists and is writable.")]);
                ExitCode::from(1)
            }
        },
        Err(m) => {
            // the message says what is wrong; the fix follows from it (an FFT probe that is not there is not a circuit diagnostic)
            let fix = if m.contains("FFT probe") { "Name a probe that exists in the circuit, or drop --fft." } else { "Fix the circuit diagnostics first (bspice validate)." };
            print_diags(Some(file), &[DiagJson::error("E_REPORT", m, fix)]);
            ExitCode::from(1)
        }
    }
}

fn cmd_verify_approx(args: &Args) -> ExitCode {
    let lib = match models_dir_arg(args) {
        Ok(d) => d,
        Err(c) => return c,
    };
    let lib = lib.or_else(bs_verify::vendor::default_library);
    let results = bs_verify::approx::run_all(lib.as_deref());
    print!("{}", bs_verify::approx::text_table(&results));
    println!();
    for l in bs_verify::approx::device_lines(&results) {
        println!("{l}");
    }
    // D20: a fixture that could not run is a SKIP (its reference is not on this PC) or a FAIL, never a pass
    let count = |k: &str| results.iter().filter(|r| bs_verify::approx::outcome(r).0 == k).count();
    let (measured, skipped, failed) = (count("measured"), count("skip"), count("fail"));
    println!();
    println!("{measured} / {} fixtures measured, {skipped} skipped (reference not on this PC), {failed} failed", results.len());
    if measured == 0 {
        println!("FAIL: no fixture was measured");
    }
    if let Some(j) = args.opt(&["json"]) {
        if let Err(e) = std::fs::write(j, serde_json::to_string_pretty(&results).unwrap_or_default()) {
            print_diags(Some(j), &[DiagJson::error("E_FILE", format!("Cannot write {j}: {e}."), "Check the folder exists and is writable.")]);
            return ExitCode::from(1);
        }
        eprintln!("wrote {j}");
    }
    if failed > 0 || measured == 0 {
        return ExitCode::from(1);
    }
    ExitCode::SUCCESS
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(v: &[&str]) -> Args {
        Args::parse(&v.iter().map(|s| s.to_string()).collect::<Vec<_>>())
    }

    /// ENG-04: `bspice <command> --help` shows that command's usage, not the whole text; an unknown name has none.
    #[test]
    fn help_is_cut_to_the_command() {
        let u = usage_of("tran").unwrap();
        assert!(u.contains("bspice tran <file.bsc>") && u.contains("--predictor") && !u.contains("bspice verify "), "{u}");
        let v = usage_of("verify").unwrap();
        assert!(v.contains("bspice verify <dir|file.bsc>") && !v.contains("verify-vendor"), "{v}");
        assert!(usage_of("op").unwrap().contains("DC operating point"));
        assert!(usage_of("help").unwrap().contains("bspice tran"));
        assert!(usage_of("bogus").is_none());
    }

    #[test]
    fn csv_header_quotes_names_with_commas() {
        let v = serde_json::json!({ "t": [0.0, 1e-3], "series": [
            { "name": "V(N@13,36)", "values": [1.0, 2.0] }, { "name": "V(OUT)", "values": [3.0, 4.0] }, { "name": "say \"hi\"", "values": [5.0, 6.0] } ] });
        let csv = to_csv(&v).unwrap();
        let mut lines = csv.lines();
        assert_eq!(lines.next(), Some("time,\"V(N@13,36)\",V(OUT),\"say \"\"hi\"\"\""));
        assert_eq!(lines.next(), Some("0.0,1.0,3.0,5.0"));
        let ac = serde_json::json!({ "f": [10.0], "series": [{ "name": "V(N@1,2)", "mag_db": [-3.0], "phase_deg": [45.0] }] });
        assert_eq!(to_csv(&ac).unwrap().lines().next(), Some("frequency,\"V(N@1,2) dB\",\"V(N@1,2) deg\""));
    }

    #[test]
    fn boolean_switches_do_not_swallow_the_file() {
        for sw in ["--flat", "--no-supplies", "--force", "--models-only", "--quiet"] {
            let a = args(&[sw, "board.zip", "--out", "x.bsc"]);
            assert_eq!(a.pos, vec!["board.zip".to_string()], "{sw} swallowed the file");
            assert!(a.flags.iter().any(|f| format!("--{f}") == sw), "{sw} should be a flag");
            assert_eq!(a.opt(&["out"]), Some("x.bsc"));
        }
    }

    #[test]
    fn unknown_options_are_reported() {
        let a = args(&["f.bsc", "--stp", "10m"]);
        assert_eq!(unknown_option("tran", &a).as_deref(), Some("--stp"));
        let a = args(&["f.bsc", "--stop", "10m", "--max-step=1u", "-o", "w.csv"]);
        assert_eq!(unknown_option("tran", &a), None);
        // a stray switch, a single-letter typo, an option on a command that takes none
        assert_eq!(unknown_option("op", &args(&["f.bsc", "--quiet"])).as_deref(), Some("--quiet"));
        assert_eq!(unknown_option("dc", &args(&["f.bsc", "-x", "1"])).as_deref(), Some("-x"));
        assert_eq!(unknown_option("validate", &args(&["dir", "--all"])).as_deref(), Some("--all"));
        assert_eq!(unknown_option("verify", &args(&["dir", "--all", "--failures"])), None);
        // tline-calc geometry keys are free-form; with a .bsc only --part
        assert_eq!(unknown_option("tline-calc", &args(&["microstrip", "--w", "3m"])), None);
        assert_eq!(unknown_option("tline-calc", &args(&["f.bsc", "--w", "3m"])).as_deref(), Some("--w"));
        assert_eq!(unknown_option("tran", &args(&["f.bsc", "--help"])), None);
    }

    #[test]
    fn a_value_option_without_its_value_is_reported() {
        assert_eq!(valueless_option("tran", &args(&["f.bsc", "--stop"])).as_deref(), Some("--stop"));
        assert_eq!(valueless_option("tran", &args(&["f.bsc", "--stop", "--max-step", "1u"])).as_deref(), Some("--stop"));
        assert_eq!(valueless_option("ac", &args(&["f.bsc", "--out"])).as_deref(), Some("--out"));
        assert_eq!(valueless_option("tran", &args(&["f.bsc", "--stop", "10m", "--predictor"])), None);
        assert_eq!(valueless_option("tran", &args(&["f.bsc", "--stop=10m", "--corners", ""])), None);
        assert_eq!(valueless_option("dc", &args(&["f.bsc", "--start", "-5"])), None);
        assert_eq!(valueless_option("tran", &args(&["f.bsc", "--help"])), None);
    }

    #[test]
    fn options_take_their_value_including_negative_numbers() {
        let a = args(&["f.bsc", "--source", "V1", "--start", "-5", "-o", "out.csv"]);
        assert_eq!(a.pos, vec!["f.bsc".to_string()]);
        assert_eq!(a.opt(&["start"]), Some("-5"));
        assert_eq!(a.opt(&["o", "out"]), Some("out.csv"));
    }
}
