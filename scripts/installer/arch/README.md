# BetterSPICE 0.8.0 (beta) on Arch Linux

Native packages for Arch Linux and derivatives (Manjaro, EndeavourOS, CachyOS, Garuda). They are built from the
BetterSPICE source with Arch's own toolchain and run on Arch's WebKitGTK 4.1, GTK 3 and **ngspice 47** (`libngspice.so`
from the `ngspice` package), so there is nothing bundled that Arch already ships. The `bspice` command line / MCP
server is installed next to the app.

| File | What it is |
|---|---|
| `betterspice-full-0.8.0-1-x86_64.pkg.tar.zst` | meta package: depends on the two below. **Install this one** (with the other two next to it) |
| `betterspice-0.8.0-1-x86_64.pkg.tar.zst` | the app: `betterspice`, `bspice`, 715 examples, parts, the user manual, desktop entry, `.bsc` / `.bspart` / `.bssym` file types and icons |
| `betterspice-models-0.8.0-1-x86_64.pkg.tar.zst` | the vendor model library in `/usr/share/betterspice/models` (about 3.0 GB, 207,849 files) |
| `PKGBUILD`, `BetterSPICE-0.8.0-src.tar.gz` | rebuild all three yourself (see below) |
| `BetterSPICE-0.8.0-Arch-Patch` | a signed patch for an installed 0.2.0 (see Update below) |

## Install

```sh
cd Arch
sudo pacman -U ./betterspice-full-0.8.0-1-x86_64.pkg.tar.zst ./betterspice-0.8.0-1-x86_64.pkg.tar.zst ./betterspice-models-0.8.0-1-x86_64.pkg.tar.zst
```

pacman resolves the dependencies (`webkit2gtk-4.1 gtk3 libsoup3 openssl glib2 gcc-libs ngspice xdg-utils`) from the
official repositories. App only, without the vendor models: install just `betterspice-0.8.0-1-x86_64.pkg.tar.zst`
(add the models later, or set `BSPICE_MODELS` to a folder that holds `catalog/` and `library/`).

Then start **BetterSPICE** from the application menu, or run `betterspice`. `bspice --version` prints `bspice 0.8.0`.
Help > User manual (F1) opens the PDF with `xdg-open`.

Remove: `sudo pacman -Rns betterspice-full betterspice betterspice-models`.

## Rebuild from source (PKGBUILD)

```sh
sudo pacman -S --needed base-devel
cp ../Model-Library/BetterSPICE-0.2.1-Model-Library.zip .     # next to the PKGBUILD
makepkg -s                                                           # about 25 minutes; needs internet
```

`makepkg` builds the WebAssembly engine, the UI, the app and `bspice` (Rust 1.99 and Node.js from the Arch repositories;
`rust-wasm` for the wasm32 target) and fetches the Rust crates and npm packages the lock files name. It also builds the
`wasm-bindgen` command line at the exact version the source needs (0.2.129; Arch ships 0.2.128). The build leaves the three packages in the
current folder. `PKGBUILD` has `sha256sums` for the source tarball and the model zip.

## AppImage as a fallback

The Full AppImage in `..` runs on Arch too. It needs FUSE 2 (`sudo pacman -S fuse2`) or `--appimage-extract-and-run`:

```sh
chmod +x ../BetterSPICE-0.8.0-Linux-Full-x86_64.AppImage
../BetterSPICE-0.8.0-Linux-Full-x86_64.AppImage --appimage-extract-and-run
```

It carries its own ngspice 47 and libraries (built on Ubuntu 24.04, glibc 2.39), so it does not depend on the Arch
packages, but its WebKitGTK is Ubuntu's; the native package is the better choice for GPU drivers.

## Update an installed copy

An installed 0.2.0 or newer takes `BetterSPICE-0.8.0-Arch-Patch` instead of the whole package: `sudo ./BetterSPICE-0.8.0-Arch-Patch`
(`--yes` skips the question). It replaces only the app's own files (the model package is not touched), checks every file first and puts
everything back if a step fails; running it twice changes nothing. The app also offers it itself (Help > Check for updates).
pacman does not know the files a patch changed: if you later install a newer package over a patched copy and pacman stops with
`/usr/lib/BetterSPICE/update.json exists in filesystem`, run it again with `--overwrite /usr/lib/BetterSPICE/update.json`.

## Notes

- **Blank window / `EGL_NOT_INITIALIZED` / GBM errors:** BetterSPICE starts with `WEBKIT_DISABLE_DMABUF_RENDERER=1` unless the
  variable is set, like every other Linux package of BetterSPICE. `WEBKIT_DISABLE_DMABUF_RENDERER=0 betterspice` tries the
  DMA-BUF renderer on your GPU.
- **PSpice for TI** (only for Cadence-encrypted TI models) can run under Wine: `sudo pacman -S wine`, then see the main guide.
  Without it those parts use their fitted behavioural models and the run's warnings name them.
- The packages are licensed AGPL-3.0-only with the Commons Clause (see `LICENSE`); the vendor models belong to their makers and keep their own terms.
- Not for aarch64 (`arch=(x86_64)`).
