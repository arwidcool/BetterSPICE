# Release scripts (`scripts/release/`)

The release chain, run from the build PC. The full flow, in order, is in [RELEASING.md](../../docs/RELEASING.md). In short: `chain.sh` builds and tests every platform for one version and commit and publishes nothing. `release.py` then publishes the packages as one GitHub release with a signed `app.json` that the app's updater reads (`crates/bs-update`). `public_push.sh` builds the filtered public mirror. Every shell script reads its paths from `release.env` through `lib.sh`, so no personal path is in the scripts. Copy `release.env.example` to `release.env` and fill it in. Test the Python helpers with `python scripts/release/test_release_add.py`.

## Files

| File | What it does |
|---|---|
| `build-linux.sh` | Builds the Ubuntu deb patch, the AppImage and the Arch patch, each in a clean WSL2 distro, through `build_linux.py`. |
| `build-nix.sh` | Builds the NixOS flake tarball and the full closure in a clean Arch distro, then imports the closure into a second one as a test. |
| `build-windows.sh` | Builds the app from a clean worktree of the commit, the NSIS setup and the signed update patch made against the real files of the oldest supported version. |
| `build_linux.py` | Host side of `build-linux.sh`: takes the source of the commit, sets up two clean distros, then runs `wsl-ubuntu.sh` and `wsl-arch.sh`. |
| `build_manifest.py` | Writes `build-manifest-<version>.json` (commit, catalog origin and hash, tool versions, whether the build is reproducible from the tag) and checks one. |
| `catalog_snapshot.py` | Makes, extracts and hashes a named snapshot of the catalog, so a build is made from a tag plus one file. |
| `chain.sh` | Runs the platform builds one after the other: Windows patch and test, Linux patches and AppImage, NixOS flake and closure. Stops at the first failure. |
| `codemagic_build.py` | Starts the Mac build on Codemagic, waits for it and fetches its packages. Commands `start`, `status`, `wait`. |
| `lib-wsl.sh` | Sourced inside a build distro: reads the environment file and puts the chosen catalog into the source tree. |
| `lib.sh` | Shared by the shell scripts: reads `release.env`, sets the paths, checks the version and commit arguments, makes a clean worktree. |
| `mac_assets.py` | Fetches the Mac packages of the Codemagic build into the work folder and uploads extra plain assets to a release. |
| `nix-build-inside.sh` | Inside a clean Arch distro: builds the flake tarball, the Nix packages and the exported closure. |
| `nix-import-inside.sh` | Inside a second clean distro: imports the closure, checks that nothing is built and that the files hold no personal data. |
| `nix_publish.py` | Collects the NixOS files of a release, writes the README and checksums, and with `--upload` puts them on the release. |
| `organize_installers.py` | Copies the files of a release run into an archive folder, one folder per version and platform, and writes an index. |
| `public_push.sh` | Builds the filtered public mirror of the repository and checks it. With `--push` it also pushes `main` and the tags to GitHub. |
| `qpush.sh` | Quick push of the newest local commits onto the existing filtered mirror, for commits that touch no excluded path. |
| `release.env.example` | The template of `release.env`: names the locations of the work folder, key file, base installs and archive. It holds no secret. |
| `release.py` | Publishes releases: `stage`, `publish`, `go`, `add`, `latest`, `delete`, `list` and `web`. With `publish --hold` the release stays a draft with every file uploaded, and `go` publishes it, so the release, its email and the website can go out together. Signs `app.json` and names packages by rule. `publish` first runs the version sweep (`tools/release/version_sweep.py`) and stops while it fails, unless `--allow-stale-version "<reason>"` is given (logged). |
| `smoke_core.sh` | The smoke checks of a built app on Linux and macOS, sourced by `test_linux_smoke.sh` and the Mac smoke script. |
| `test_linux_patch.sh` | Applies the Linux update patch to a real older package in a clean distro and checks the result. |
| `test_linux_smoke.sh` | Runs the CLI and a headless start of a built AppImage in a throwaway distro. |
| `test_release_add.py` | Unit test that `release.py add` deletes the old signed files only after the new ones are uploaded and verified. |
| `test_release_hold.py` | Unit test that `publish --hold` uploads every file and leaves a draft, and that `go` publishes only a complete draft. |
| `test_windows_patch.py` | Applies the Windows patch to copies of real older installs and checks that the copy's own files stay and the rest equals the new version. |
| `wsl-arch.sh` | Inside a clean Arch distro: the `PKGBUILD` steps, the package tree and the Arch update patch. |
| `wsl-ubuntu.sh` | Inside a clean Ubuntu distro: the `.deb` update patch and the app-only AppImage. |
