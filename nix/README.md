# BetterSPICE on NixOS (`nix/`)

This folder holds the Nix expressions that build BetterSPICE from source: the WebAssembly engine, the UI, the desktop app with the `bspice` command line, and the vendor model library. `default.nix` wires them into one package set. The root `flake.nix` and `default.nix` import that set, so `nix build .#betterspice-full` from the repository root builds it. The files are listed in the Files table below, and the install guide for users follows it.

BetterSPICE 0.8.0 for Nix and NixOS. The Nix package builds BetterSPICE from source with nixpkgs, so it runs
on the system's own WebKitGTK 4.1, GTK 3, Mesa and GPU drivers (native hardware rendering), with ngspice from
nixpkgs (`libngspice`) and the `bspice` command line next to the app.

| Package | What it is |
|---|---|
| `betterspice-full` (default) | the app + `bspice` + the vendor model library (about 3 GB, 207,000 files) |
| `betterspice` | the app + `bspice`, ngspice, examples, parts, manual. No model library |
| `betterspice-models` | the vendor model library alone (`share/betterspice/models`) |

All of them: the desktop entry with the BetterSPICE icon, the file types `.bsc` (circuit), `.bspart` (part) and
`.bssym` (symbol) with their icons, Help > User manual (F1).

## Files

| File | What it does |
|---|---|
| `default.nix` | The package set: `betterspice-wasm`, `betterspice-ui`, `betterspice`, `betterspice-models` and `betterspice-full`, used by the flake, the root `default.nix` and the overlay. |
| `full.nix` | Wraps `betterspice` so `BSPICE_MODELS` ends with the model library, without linking its files. |
| `models.nix` | Unpacks the Model library zip (added to the Nix store by hand) to `share/betterspice/models`. |
| `package.nix` | The Tauri 2 desktop app and the `bspice` command line on the system's WebKitGTK 4.1, with ngspice from nixpkgs. |
| `source.nix` | Selects only the repository files each build needs, so unrelated changes do not rebuild the app. |
| `ui.nix` | The UI built with Vite, with the WASM engine inside, npm packages taken from `ui/package-lock.json`. |
| `wasm-bindgen-cli.nix` | A `wasm-bindgen-cli` 0.2.129 definition for nixpkgs versions that lack it. |
| `wasm.nix` | The engine (`crates/bs-wasm`) compiled to WebAssembly, run through `wasm-bindgen` and `wasm-opt`. |

## What is in this folder

| File | Use |
|---|---|
| `betterspice-flake-0.8.0.tar.gz` (about 53 MB) | the flake: BetterSPICE's source with `flake.nix`, `flake.lock`, `default.nix` and `nix/` |
| `betterspice-full-closure-x86_64-linux.nar.zst` (about 891 MB, 4 GB unpacked) | the built `betterspice-full` and everything it needs (glibc, WebKitGTK, ngspice, the model library), made with `nix-store --export` and compressed with zstd: import it and nothing is built |
| `BetterSPICE-0.8.0-NixOS-STORE-PATHS.txt` | the three package paths in that closure (full, app, models) |
| `run-betterspice-nixos.sh` (on the 0.2.1 release) | fallback: runs the Full AppImage through `appimage-run` |
| `BetterSPICE-0.8.0-NixOS-README.md` | this file |

The model library has not changed since 0.2.1, so the flake still needs `BetterSPICE-0.2.1-Model-Library.zip` (897 MB): it is on the 0.2.1 release and in the installer folder's `Model-Library`. The prebuilt closure already holds the library.

## 1. Install from the flake (builds on your machine)

Needs flakes (`nix.settings.experimental-features = [ "nix-command" "flakes" ];`). The build takes about 15 to 30
minutes and 6 GB of free space in `/nix` while it runs.

```sh
tar -xzf betterspice-flake-0.8.0.tar.gz        # -> betterspice-flake-0.8.0/
cd betterspice-flake-0.8.0

# once: the vendor model library is not downloadable, add its zip to the Nix store (only betterspice-full needs it)
nix-store --add-fixed sha256 /path/to/BetterSPICE-0.2.1-Model-Library.zip

nix run .#betterspice-full                     # try it without installing
nix profile install .#betterspice-full         # or install it for your user (nix profile add on newer Nix)
```

`nix build .#betterspice-full` leaves the result in `./result` (`./result/bin/betterspice`, `./result/bin/bspice`).
Without flakes: `nix-build -A betterspice-full` and `nix-env -f . -iA betterspice-full`.

## 2. Or import the prebuilt closure (nothing to build)

The closure was built from this flake with its own nixpkgs pin (`flake.lock`). Importing it needs root (the paths are
not signed):

```sh
zstd -dc betterspice-full-closure-x86_64-linux.nar.zst | sudo nix-store --import
# (no zstd: nix-shell -p zstd --run 'zstd -dc betterspice-full-closure-x86_64-linux.nar.zst' | sudo nix-store --import)

nix profile install "$(grep betterspice-full BetterSPICE-0.8.0-NixOS-STORE-PATHS.txt)"
```

With the closure imported, `nix run .#betterspice-full` / `nix profile install .#betterspice-full` from the unchanged
flake finds everything already built (same `flake.lock`, same paths). If your configuration makes the flake follow
your own nixpkgs (`inputs.betterspice.inputs.nixpkgs.follows`), the paths change and Nix builds from source instead.

## 3. NixOS configuration (system-wide)

Unpack the flake somewhere (for example `/etc/nixos/betterspice`) and add it as an input of the system flake:

```nix
# /etc/nixos/flake.nix
{
  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
    betterspice.url = "path:/etc/nixos/betterspice";   # or "git+file:///home/you/BetterSPICE"
    # betterspice.inputs.nixpkgs.follows = "nixpkgs";  # optional: build against your nixpkgs (no prebuilt closure then)
  };

  outputs = { nixpkgs, betterspice, ... }: {
    nixosConfigurations.myhost = nixpkgs.lib.nixosSystem {
      system = "x86_64-linux";
      modules = [
        ./configuration.nix
        ({ pkgs, ... }: {
          environment.systemPackages = [ betterspice.packages.${pkgs.system}.betterspice-full ];
          hardware.graphics.enable = true;   # GPU drivers in /run/opengl-driver (hardware.opengl.enable before 24.11)
        })
      ];
    };
  };
}
```

Then `sudo nixos-rebuild switch`. With the overlay instead: `nixpkgs.overlays = [ betterspice.overlays.default ];` and
`environment.systemPackages = [ pkgs.betterspice-full ];`.

Without flakes (channels), in `configuration.nix`:

```nix
{ pkgs, ... }:
let
  betterspice = import /etc/nixos/betterspice { inherit pkgs; };   # builds with your system's nixpkgs
in {
  environment.systemPackages = [ betterspice.betterspice-full ];
  hardware.graphics.enable = true;
}
```

## 4. home-manager

```nix
# flake-based home-manager: add the input as above, then
{ pkgs, inputs, ... }: {
  home.packages = [ inputs.betterspice.packages.${pkgs.system}.betterspice-full ];
}

# or without flakes
{ pkgs, ... }: {
  home.packages = [ (import /home/you/betterspice-flake-0.8.0 { inherit pkgs; }).betterspice-full ];
}
```

The desktop entry and the file types appear after the next login (home-manager links `share/applications` and
`share/mime` into `~/.nix-profile`. `xdg.mime.enable` is on by default).

## 5. Fallback: the AppImage

If you would rather not build: put a Full AppImage from the releases page (the newest one) next to
`run-betterspice-nixos.sh`, or leave both where they are, and run

```sh
./run-betterspice-nixos.sh                     # appimage-run with WEBKIT_DISABLE_DMABUF_RENDERER=1
```

It needs `appimage-run` (`environment.systemPackages = [ pkgs.appimage-run ];`, or `programs.appimage.enable = true;`
on NixOS 24.05+). Without it the script uses `nix run nixpkgs#appimage-run`. The AppImage uses its own bundled
libraries, so the native package above is the better choice for the GPU.

## What to expect

- The window opens dark with a running example circuit. The status bar says **Engine Live MNA · WASM** and
  **Accurate ngspice (/nix/store/...-libngspice-45/lib/libngspice.so) ready**. That is ngspice 45 from nixpkgs (the
  .deb/AppImage ship ngspice 47). On the TI TLV9062 test circuit the two gave the same waveform (101 samples, largest
  difference 1e-17 V).
- Vendor parts (op-amps, regulators, ...) simulate in ngspice with the model library (`betterspice-full`). With
  `betterspice` alone, a vendor part says the model library is not installed: use `betterspice-full`, or set
  `BSPICE_MODELS` to a folder holding `catalog/` and `library/`.
- Help > User manual (F1) opens the PDF with `xdg-open`.
- Cadence-encrypted TI models need PSpice for TI under Wine (see the main guide). Without it they use their fitted
  models and the run's warnings name them.
- `bspice --help` lists the command line. `bspice tran circuit.bsc` runs a transient without a window.

## Troubleshooting

| What you see | What to do |
|---|---|
| `Could not create GBM EGL display: EGL_NOT_INITIALIZED. Aborting...` | BetterSPICE sets `WEBKIT_DISABLE_DMABUF_RENDERER=1` by itself unless the variable is set. Check it is not set to 0 in your environment. Check `hardware.graphics.enable = true;`. |
| `Could not create default EGL display: EGL_BAD_PARAMETER. Aborting...` and an empty window | WebKitGTK found no graphics driver: `/run/opengl-driver` is missing. Set `hardware.graphics.enable = true;` and rebuild (on Nix outside NixOS this needs nixGL). Seen in testing: without `/run/opengl-driver` exactly this happens. With it the window works. |
| The window is blank, white or black | Try both: `WEBKIT_DISABLE_DMABUF_RENDERER=1 betterspice` and `WEBKIT_DISABLE_DMABUF_RENDERER=0 betterspice`. If only software rendering helps: `LIBGL_ALWAYS_SOFTWARE=1 betterspice` (slow, please report the GPU and driver). |
| Native DMA-BUF rendering | The default keeps DMA-BUF off (WebKitGTK still composites and runs WebGL on the GPU). With the native package it may work: `WEBKIT_DISABLE_DMABUF_RENDERER=0 betterspice`. |
| NVIDIA (proprietary driver) | Set `hardware.nvidia.modesetting.enable = true;` and `hardware.graphics.enable = true;`. The wrapper sets `__NV_DISABLE_EXPLICIT_SYNC=1` (Tauri's NVIDIA fix). If the window flickers or stays blank, also try `WEBKIT_DISABLE_COMPOSITING_MODE=1 betterspice`. On Wayland with an old driver, `GDK_BACKEND=x11 betterspice` helps. |
| `Gtk-Message: Failed to load module "colorreload-gtk-module"` | Harmless (a GTK module from the desktop theme that the app does not have). |
| `error: ... BetterSPICE-0.2.1-Model-Library.zip ... not in the Nix store` | Run the `nix-store --add-fixed sha256 ...zip` line from step 1, or install `betterspice` (no models). |
| Status bar: **ngspice not found** | The wrapper sets `BSPICE_NGSPICE` to nixpkgs' `libngspice.so`. Something in your environment overrides it. `unset BSPICE_NGSPICE`. |
| A vendor part says the model library is not installed | Use `betterspice-full`, or `BSPICE_MODELS=/path/to/models betterspice`. |
| Files do not open with BetterSPICE on double-click | Log out and in once (the MIME database is rebuilt on activation), or run `update-mime-database ~/.nix-profile/share/mime`. |

The app's log is `~/.config/BetterSPICE/betterspice.log` (startup times, errors). Starting `betterspice` from a
terminal also shows WebKitGTK's own messages.

## How 0.3.2 was tested (9 November 2026, WSL, Nix single-user as root, sandbox on, the flake's own nixpkgs pin)

- `nix build .#betterspice-full` from this tarball on a fresh Arch install with Nix from its package (6 cores, one
  job): wasm, UI, app and full, with the model library package from the 0.2.1 zip. Store paths: see
  `BetterSPICE-0.3.2-NixOS-STORE-PATHS.txt`.
- The prebuilt closure: `zstd -t` passes. Imported with `zstd -dc ... | nix-store --import` into an **empty** Nix store
  on a second, clean Arch install (no WebKitGTK, GTK or ngspice before, 192 paths, `nix-store --verify-path` ok).
  `nix profile add` of the full path gives `bspice 0.3.2 (engine: linked)`, 702 examples listed, an example simulated
  through `bspice mcp`, and the TI TLV9062 vendor follower V(OUT) = 1.0001127213482135 V (nixpkgs' ngspice, the same
  value as 0.2.1). `nix build .#betterspice-full` from the unchanged flake in that store gives the same output path
  and builds nothing.
- No file in the installed packages holds a home-folder path or a personal address.
- Updates: a Nix install has no `update.json` and no patch: an update is a new flake, or a new closure.
- Not tested for 0.3.2: the window on a virtual display (it was for 0.2.1, see below), a real GPU, Wayland, NVIDIA,
  NixOS itself (the tests ran on Arch Linux with Nix) and the AppImage fallback. Check on the NixOS machine: the
  window opens, the scope animates smoothly, `WEBKIT_DISABLE_DMABUF_RENDERER=0 betterspice` (does native DMA-BUF
  work?), double-click a `.bsc` file, F1.

## How 0.2.1 was tested (7 November 2026, WSL, Nix 2.35.4 single-user as root, sandbox on, nixpkgs nixos-unstable 1c89083e)

- `nix build .#betterspice-full` from this tarball in an empty folder: wasm (2 min), UI, app and the model library
  package built in about 15 minutes (4 cores, one job). Store paths: see `STORE-PATHS.txt`.
- `bspice`: `bspice 0.2.1 (engine: linked)`. 644 examples listed. An example simulated. The XSPICE `gain` code model
  loads in nixpkgs' ngspice 45 (V(out) = 3.0 V from 1.5 V). The TI TLV9062 vendor follower simulated through
  `bspice mcp` with the model library: V(OUT) = 1.00011272134821 V, against 1.00011272134857 V on Windows and in the
  Ubuntu / Arch packages (ngspice 47): a difference of 3.5e-13 V.
- The app on a virtual display (Xvfb, nixpkgs' Mesa linked as `/run/opengl-driver`, as `hardware.graphics.enable`
  does): the window loads with the welcome card of the guided tours, WebKitGTK's web process runs with
  `WEBKIT_DISABLE_DMABUF_RENDERER=1`, the control API lists 644 examples, simulates one, and simulates the vendor
  circuit in the app. F1 opens the in-app guide. "Start Quick intro" starts the 8-step tour. Without
  `/run/opengl-driver` the window opens but no page is connected (the EGL error described above).
- The prebuilt closure: `zstd -t` passes. Imported with `zstd -dc ... | nix-store --import` into an **empty** Nix store
  on a second, clean Arch install (192 paths, `nix-store --verify-path` ok). `nix profile add` of the full path then
  ran `bspice` (644 examples, same vendor result). `nix build .#betterspice-full` from the unchanged flake in that
  store finished in 25 seconds with the same output path and built nothing.
- Updates: the app recognises a Nix install by its path (`/nix/store/...`, platform `linux-nix-x86_64`, read from the app on the virtual
  display). It has no `update.json` and no patch: an update is a new flake.
- `run-betterspice-nixos.sh` with a stand-in `appimage-run`: it gets the AppImage next to it or one folder up and
  `WEBKIT_DISABLE_DMABUF_RENDERER=1`. A user's `=0` is kept. A missing AppImage gives a clear message and exit 1.
- Not tested here: a real GPU, Wayland, NVIDIA, NixOS itself (the tests ran on Arch Linux with Nix installed from its
  package) and the AppImage under a real `appimage-run`. Check on the NixOS machine: the window opens, the scope
  animates smoothly, `WEBKIT_DISABLE_DMABUF_RENDERER=0 betterspice` (does native DMA-BUF work?), double-click a
  `.bsc` file, F1.
