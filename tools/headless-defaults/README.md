# Headless part defaults generator (`tools/headless-defaults/`)

`gen.mjs` reads the editor's part catalog and writes `crates/bs-cli/src/add_defaults.json`. That file tells the command line what a part gets when it is added headless: the id prefix, the default variant, the parameters of the type and of each variant, and the pins (rotation 0) of each variant. The doc op `add` in `crates/bs-cli/src/doc.rs` uses it, so a part without `pins`, `p` or `variant` gets what the library tile gives it in `ui/src/editor/docops.ts`. Pin layouts that depend on parameters use the default layout. Run `cd ui && node ../tools/headless-defaults/gen.mjs`, or add `--check` to fail when the stored file is out of date.

## Files

| File | What it does |
|---|---|
| `gen.mjs` | The generator and its `--check` mode. |
