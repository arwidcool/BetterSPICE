//! ngspice's C-runtime dialogs, silenced (0.8.1).
//!
//! The ngspice shared library (and its XSPICE code models) carry their own, statically linked Microsoft C runtime.
//! Inside a DLL that runtime does not know it serves a console program, so a failed `assert()` in ngspice opens the
//! "Microsoft Visual C++ Runtime Library: Assertion failed!" message box (Abort / Retry / Ignore) on the user's screen
//! and stops the simulation until someone clicks. Vendor models that drive ngspice into such a check raised it while
//! the op-amp bench ran thousands of them (owner, 2026-11-17).
//!
//! The runtime finds `MessageBoxW` at the moment it needs it, through `GetProcAddress` from its import table. This
//! module points that one import of ngspice's modules at a filter: asked for `MessageBoxW` / `MessageBoxA`, it hands
//! out a stand-in that records the text, writes it to stderr and answers Ignore (the run goes on, and is then reported
//! as failed with the assertion in the message); every other name goes to the real `GetProcAddress`. Nothing else in
//! the process is touched (the app's own dialogs keep working).
#![allow(clippy::missing_safety_doc)]

use std::sync::Mutex;

static SEEN: Mutex<Vec<String>> = Mutex::new(Vec::new());

/// The assertions ngspice's runtime raised since the last call (cleared by the call).
pub fn take() -> Vec<String> {
    std::mem::take(&mut *SEEN.lock().unwrap_or_else(|p| p.into_inner()))
}

#[cfg(windows)]
mod imp {
    use super::SEEN;
    use std::ffi::c_void;

    type Hmodule = *mut c_void;
    type Farproc = *const c_void;
    #[link(name = "kernel32")]
    extern "system" {
        fn GetProcAddress(m: Hmodule, name: *const u8) -> Farproc;
        fn VirtualProtect(addr: *mut c_void, size: usize, prot: u32, old: *mut u32) -> i32;
        fn GetCurrentProcess() -> *mut c_void;
        fn K32EnumProcessModules(p: *mut c_void, mods: *mut Hmodule, cb: u32, needed: *mut u32) -> i32;
        fn GetModuleFileNameW(m: Hmodule, buf: *mut u16, n: u32) -> u32;
    }
    const PAGE_READWRITE: u32 = 0x04;
    const IDIGNORE: i32 = 5;

    unsafe fn record(text: String) {
        eprintln!("ngspice runtime check failed (dialog suppressed): {text}");
        SEEN.lock().unwrap_or_else(|p| p.into_inner()).push(text);
    }
    unsafe fn wstr(p: *const u16) -> String {
        if p.is_null() {
            return String::new();
        }
        let mut n = 0;
        while *p.add(n) != 0 && n < 8192 {
            n += 1;
        }
        String::from_utf16_lossy(std::slice::from_raw_parts(p, n))
    }
    unsafe fn astr(p: *const u8) -> String {
        if p.is_null() {
            return String::new();
        }
        std::ffi::CStr::from_ptr(p as *const std::ffi::c_char).to_string_lossy().into_owned()
    }
    unsafe extern "system" fn message_box_w(_h: *mut c_void, text: *const u16, caption: *const u16, _t: u32) -> i32 {
        record(format!("{}: {}", wstr(caption), wstr(text).replace(['\r', '\n'], " ")));
        IDIGNORE
    }
    unsafe extern "system" fn message_box_a(_h: *mut c_void, text: *const u8, caption: *const u8, _t: u32) -> i32 {
        record(format!("{}: {}", astr(caption), astr(text).replace(['\r', '\n'], " ")));
        IDIGNORE
    }
    pub(super) unsafe extern "system" fn get_proc_address(m: Hmodule, name: *const u8) -> Farproc {
        // an ordinal (high bits zero) goes straight through
        if (name as usize) >> 16 != 0 {
            let n = std::ffi::CStr::from_ptr(name as *const std::ffi::c_char).to_bytes();
            match n {
                b"MessageBoxW" => return message_box_w as Farproc,
                b"MessageBoxA" => return message_box_a as Farproc,
                _ => {}
            }
        }
        GetProcAddress(m, name)
    }

    /// Point the module's `GetProcAddress` import at the filter. Returns true when the import was found (now or
    /// before). Reads the PE import table of a module this process loaded (PE32+).
    pub(super) unsafe fn hook(module: Hmodule) -> bool {
        let base = module as *const u8;
        if base.is_null() || *(base as *const u16) != 0x5A4D {
            return false; // "MZ"
        }
        let nt = base.add(*(base.add(0x3C) as *const u32) as usize);
        if *(nt as *const u32) != 0x0000_4550 {
            return false; // "PE\0\0"
        }
        let opt = nt.add(24);
        if *(opt as *const u16) != 0x20B {
            return false; // PE32+ only (64-bit builds)
        }
        let dir = opt.add(112 + 8); // data directory 1: imports
        let (rva, size) = (*(dir as *const u32) as usize, *(dir.add(4) as *const u32) as usize);
        if rva == 0 || size == 0 {
            return false;
        }
        let mut found = false;
        let mut d = base.add(rva);
        loop {
            let oft = *(d as *const u32) as usize;
            let name = *(d.add(12) as *const u32) as usize;
            let ft = *(d.add(16) as *const u32) as usize;
            if name == 0 {
                break;
            }
            let dll = astr(base.add(name)).to_ascii_lowercase();
            if dll.starts_with("kernel32") || dll.starts_with("api-ms-win-core-libraryloader") || dll.starts_with("kernelbase") {
                let names = base.add(if oft != 0 { oft } else { ft }) as *const u64;
                let slots = base.add(ft) as *mut usize;
                let mut i = 0;
                loop {
                    let e = *names.add(i);
                    if e == 0 {
                        break;
                    }
                    if e >> 63 == 0 && astr(base.add(e as usize + 2)) == "GetProcAddress" {
                        let slot = slots.add(i);
                        if *slot != get_proc_address as *const () as usize {
                            let mut old = 0u32;
                            if VirtualProtect(slot as *mut c_void, std::mem::size_of::<usize>(), PAGE_READWRITE, &mut old) != 0 {
                                *slot = get_proc_address as *const () as usize;
                                VirtualProtect(slot as *mut c_void, std::mem::size_of::<usize>(), old, &mut old);
                            } else {
                                i += 1;
                                continue;
                            }
                        }
                        found = true;
                    }
                    i += 1;
                }
            }
            d = d.add(20);
        }
        found
    }

    /// Every module of this process loaded from `dir` (ngspice.dll, its code models, its helper DLLs).
    pub(super) unsafe fn modules_in(dir: &std::path::Path) -> Vec<Hmodule> {
        let mut mods: Vec<Hmodule> = vec![std::ptr::null_mut(); 1024];
        let mut need = 0u32;
        if K32EnumProcessModules(GetCurrentProcess(), mods.as_mut_ptr(), (mods.len() * std::mem::size_of::<Hmodule>()) as u32, &mut need) == 0 {
            return vec![];
        }
        mods.truncate((need as usize / std::mem::size_of::<Hmodule>()).min(1024));
        let want = dir.to_string_lossy().to_ascii_lowercase().replace('/', "\\");
        let want = want.trim_start_matches(r"\\?\").trim_end_matches('\\').to_string();
        mods.into_iter()
            .filter(|&m| {
                let mut buf = [0u16; 1024];
                let n = GetModuleFileNameW(m, buf.as_mut_ptr(), buf.len() as u32) as usize;
                let p = String::from_utf16_lossy(&buf[..n]).to_ascii_lowercase();
                let p = p.trim_start_matches(r"\\?\").to_string();
                !want.is_empty() && p.starts_with(&want)
            })
            .collect()
    }
}

/// Silence the runtime dialogs of every module loaded from the ngspice folder (call after loading ngspice.dll and
/// again after its code models are loaded; hooking twice is harmless). Returns how many modules were hooked.
pub fn quiet_folder(dir: &std::path::Path) -> usize {
    #[cfg(windows)]
    unsafe {
        imp::modules_in(dir).into_iter().filter(|&m| imp::hook(m)).count()
    }
    #[cfg(not(windows))]
    {
        let _ = dir;
        0
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    extern "system" {
        fn GetModuleHandleW(name: *const u16) -> *mut std::ffi::c_void;
    }

    /// The filter hands out the stand-ins for the two message-box names, records the text and answers Ignore; every
    /// other name resolves as before.
    #[test]
    fn filter_replaces_only_the_message_boxes() {
        unsafe {
            let k32: Vec<u16> = "kernel32.dll\0".encode_utf16().collect();
            let h = GetModuleHandleW(k32.as_ptr());
            let real = imp::get_proc_address(h, b"GetTickCount\0".as_ptr());
            assert!(!real.is_null());
            let u32w: Vec<u16> = "user32.dll\0".encode_utf16().collect();
            let mb = imp::get_proc_address(GetModuleHandleW(u32w.as_ptr()), b"MessageBoxW\0".as_ptr());
            assert!(!mb.is_null());
            let f: unsafe extern "system" fn(*mut std::ffi::c_void, *const u16, *const u16, u32) -> i32 = std::mem::transmute(mb);
            let text: Vec<u16> = "Assertion failed!\nFile: x.c\0".encode_utf16().collect();
            let cap: Vec<u16> = "Microsoft Visual C++ Runtime Library\0".encode_utf16().collect();
            let _ = take();
            assert_eq!(f(std::ptr::null_mut(), text.as_ptr(), cap.as_ptr(), 0x12), 5, "answers Ignore without a window");
            let seen = take();
            assert_eq!(seen.len(), 1);
            assert!(seen[0].contains("Assertion failed!") && seen[0].contains("Runtime Library"), "{seen:?}");
        }
    }

    /// The real ngspice.dll: its GetProcAddress import is found and pointed at the filter.
    #[test]
    fn ngspice_dll_import_is_hooked() {
        if !crate::testing::ngspice_present("crtquiet ngspice_dll_import_is_hooked") {
            return;
        }
        let path = crate::find_library().unwrap();
        let ng = crate::NgSpice::get(Some(&path));
        if ng.is_err() {
            return;
        }
        let dir = std::fs::canonicalize(&path).ok().and_then(|p| p.parent().map(|d| d.to_path_buf())).unwrap();
        assert!(quiet_folder(&dir) >= 1, "ngspice.dll's GetProcAddress import was not found in {}", dir.display());
    }
}
