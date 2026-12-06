# Brand image scripts (`scripts/branding/`)

Two steps make every brand image from the logo (`ui/public/favicon.svg`). First `node scripts/branding/render-branding.cjs` renders the PNG and bitmap images with headless Chrome (through `puppeteer-core` from `ui/node_modules`) into `scripts/branding/out`, which is not committed. Then `python scripts/branding/pack-icons.py` packs them into what the build uses: `src-tauri/icons/icon.ico`, and the file type icons in `src-tauri/icons/filetypes/`. `tauri icon` writes the other icon sizes from the 1024 px image.

## Files

| File | What it does |
|---|---|
| `.gitignore` | Ignores the `out/` folder that the render step writes. |
| `pack-icons.py` | Packs the rendered PNGs into `icon.ico` and the `.bsc`, `.bspart` and `.bssym` icons, and writes a preview sheet. The installer pictures come from `docs/readme/brand/make_brand.py --installer`. Option `--ico-only`. |
| `render-branding.cjs` | Renders the app icon, the small waveform icons for 16 px and 24 px, the file type icons and the NSIS header and sidebar artwork. |
