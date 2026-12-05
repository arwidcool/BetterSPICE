# Export dialogs (`ui/src/panels/export/`)

File > Export image. `ExportImage.tsx` is the dialog: SVG or PNG of the schematic, light, dark or the current theme, with or without live colours. The drawing comes from `../../editor/export.ts`.

File > Export Faust program. `ExportFaust.tsx` previews the circuit as a Faust program and saves it as `<name>.dsp`: method (auto, sos, dk), inputs, outputs, live sliders and sample rates, from `faustInterface` and `exportFaust` in `../../engine/wasm.ts`. The method is described in [docs/FAUST_EXPORT.md](../../../../docs/FAUST_EXPORT.md).

## Files

| File | What it does |
|---|---|
| `ExportImage.tsx` | The image export dialog. |
| `ExportFaust.tsx` | The Faust export dialog. |
