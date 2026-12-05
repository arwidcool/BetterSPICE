# User manual build (`tools/manual/`)

These scripts build the printed manual and the in-app guide from one source, the chapter files in `content/`. `build.mjs` renders everything in one Chrome pass to `docs/manual/manual.html` and `docs/manual/BetterSPICE-User-Manual.pdf` (cover, front matter, parts, index), then PyMuPDF adds metadata and page labels and the build checks every internal link and the tag tree. `guide.mjs` writes the same chapters as `guide.json` and resampled pictures into `ui/public/guide/` for the in-app guide in `ui/src/guide`. `lib.mjs` has the layout and the element helpers the chapters call. `capture.mjs` and `capture-exe.mjs` take the screenshots the chapters show. `node tools/voice/check.mjs manual` lints the text. Run `node tools/manual/build.mjs`, or `BS_GUIDE_ONLY=1 node tools/manual/build.mjs` to write only the guide.

## Files

| File | What it does |
|---|---|
| `build.mjs` | Builds `manual.html` and the PDF from `content/`, cuts the picture crops, numbers pages, builds the index, calls `emitGuide()` and checks links. |
| `capture-exe.mjs` | Takes the manual's screenshots from the real desktop exe through `real-exe-lib.mjs`, using the scene lists of `scenes-exe.mjs` and `scenes030.mjs`. |
| `capture.mjs` | Takes the manual's screenshots headless against a running UI (`vite preview`): 1600x1000 window, writes `docs/manual/img/<scene>.jpg` and `meta.json`. |
| `guide.mjs` | `emitGuide()`: writes the in-app guide data (`guide.json`, WebP pictures) from the same chapter sources. |
| `lib.mjs` | Shared helpers: A4 layout and CSS tokens, figures, tables, steps, notes, cross-references (`ref`), index marks and file writing. |
| `scenes-exe.mjs` | The scene lists (`DS`, `NEW`, `NEW070`, `NEW080`, `NEW081`, `NEW090`, `NEW100`, `NEW110`) that `capture-exe.mjs` runs, with their step helpers. |
| `scenes030.mjs` | `makeScenes()`: scenes for tolerance and measurements, reference, energy view, probes, FFT readouts, Fit Y, wizard curves, key figures and the share dialog. |

## Folders

| Folder | What it holds |
|---|---|
| `content/` | The chapter sources, one module per chapter or part. |
