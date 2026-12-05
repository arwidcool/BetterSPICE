# bs-ngspice tests (`crates/bs-ngspice/tests/`)

Integration tests that run real ngspice decks. Each skips with a message when the ngspice library is not found. Several are their own test binary on purpose: ngspice starts once per process and `cancel` is process-wide. Run them with `cargo test -p bs-ngspice`.

## Files

| File | What it does |
|---|---|
| `deck_allow_classes.rs` | The deck allowlist class by class (cards, dot cards, options, `.include` / `.lib`, element values, quoted texts, joined lines, comments, case, the title line): the verdict for each, then real ngspice runs, each in a child process, showing that no deck reads a file or runs a command, and that the same deck with the filter off would. |
| `deck_allowlist.rs` | Every device and code model the loaded ngspice lists (`devhelp`) was reviewed for the deck allowlist (`deck_allow`): an ngspice update or a spinit with one more code model fails here until someone reviews it. |
| `deck_file_read.rs` | A circuit or model file cannot make ngspice read a file by an absolute path through a code model (`filesource`). The circuit around a left-out card still runs and the warning names the card and why. A d_state table loads only from BetterSPICE's own state folder, never by an absolute path elsewhere or through `..`. |
| `deck_quoted_temp.rs` | An element card with `temp`, `temper` or `vt` in quotes (a stimulus file in a temp folder) stopped ngspice or ended its process: it is left out, the circuit around it runs, the warning names it and the next run works. The deck runs in a child process with a 60 s limit, so the test never hangs or goes down with ngspice. |
| `fatal_parse.rs` | A deck ngspice cannot parse (undefined parameter in a subcircuit header) must leave the next run working with the right answer. |
| `fix_text.rs` | The E_NGSPICE_MISSING fix text: one short instruction per system (Windows, macOS, Linux), and the real error carries it. |
| `fresh_worker.rs` | `in_fresh_workers` runs a retry after a failed vendor deck in a new ngspice process. |
| `library_search.rs` | `find_library` takes the ngspice library only from its fixed places: libraries planted in the working folder, the folders above it and the folders above a copy of the program are never returned. Needs no ngspice. |
| `max_points.rs` | `budget::with_max_points` stops a transient that makes more points than allowed, and only inside its scope. |
| `model_logs.rs` | The log files BSIM3 and BSIM4 model checks write into the working folder are moved to the temp folder after the run. |
| `op_limit.rs` | An operating point that never ends gets a time limit and an error that says what happened. |
| `progress_cancel.rs` | `run_ngspice` reports progress, stops on `cancel()`, and the simulator works again right after. |
| `run_groups.rs` | Cancelling one job of a group stops the rest of that group, queued or running, and leaves other groups alone. |
| `spiceinit.rs` | A `.spiceinit` file in the working folder is not run by ngspice. |
| `spinit_cwd.rs` | A `spinit` file in the working folder is not run by ngspice when the library's own `spinit` is not found. |
| `stuck_run.rs` | After Cancel on an operating point that never checks the stop flag, the next run goes to a worker process or is refused. |
| `vector_names_cmdline.rs` | A result vector name is sent to ngspice's command line (`unlet`, to free the vector once copied) only when the command line takes it as one unchanged word: every printable character is echoed at the start, inside and at the end of a word, and each word the check lets through comes back as sent. |
| `worker_budget.rs` | A run sent to a worker process keeps the caller's memory budget and point cap. |
