// Standalone benchmark helper, built with rustc for 64-bit Windows.
// Query resident private bytes for the app and its WebView2/Node descendants.
use std::{ffi::c_void, mem::size_of, ptr::null_mut};
type Handle = *mut c_void;
#[repr(C)]
struct Entry {
    size: u32,
    usage: u32,
    pid: u32,
    heap: usize,
    module: u32,
    threads: u32,
    parent: u32,
    priority: i32,
    flags: u32,
    name: [u16; 260],
}
#[repr(C)]
#[derive(Default)]
struct Counters {
    size: u32,
    faults: u32,
    peak: usize,
    working: usize,
    pool: [usize; 4],
    page: usize,
    peak_page: usize,
    private: usize,
    private_working: usize,
    shared_commit: u64,
}
#[link(name = "kernel32")]
extern "system" {
    fn CreateToolhelp32Snapshot(flags: u32, pid: u32) -> Handle;
    fn Process32FirstW(snapshot: Handle, entry: *mut Entry) -> i32;
    fn Process32NextW(snapshot: Handle, entry: *mut Entry) -> i32;
    fn OpenProcess(access: u32, inherit: i32, pid: u32) -> Handle;
    fn K32GetProcessMemoryInfo(process: Handle, counters: *mut Counters, size: u32) -> i32;
    fn GetProcessTimes(
        process: Handle,
        created: *mut u64,
        exited: *mut u64,
        kernel: *mut u64,
        user: *mut u64,
    ) -> i32;
    fn CloseHandle(handle: Handle) -> i32;
}
fn main() {
    let root: u32 = std::env::args().nth(1).unwrap().parse().unwrap();
    unsafe {
        let snapshot = CreateToolhelp32Snapshot(2, 0);
        assert_ne!(snapshot as isize, -1);
        let mut e: Entry = std::mem::zeroed();
        e.size = size_of::<Entry>() as u32;
        let mut ok = Process32FirstW(snapshot, &mut e);
        let mut all = vec![];
        while ok != 0 {
            let end = e.name.iter().position(|c| *c == 0).unwrap_or(260);
            all.push((e.pid, e.parent, String::from_utf16_lossy(&e.name[..end])));
            ok = Process32NextW(snapshot, &mut e);
        }
        CloseHandle(snapshot);
        let mut tree = vec![root];
        let mut i = 0;
        while i < tree.len() {
            for &(pid, parent, _) in &all {
                if parent == tree[i] && !tree.contains(&pid) {
                    tree.push(pid)
                }
            }
            i += 1;
        }
        for (pid, _, name) in all {
            if !tree.contains(&pid) {
                continue;
            }
            let h = OpenProcess(0x1000, 0, pid);
            let mut c = Counters::default();
            c.size = size_of::<Counters>() as u32;
            let (mut a, mut b, mut k, mut u) = (0, 0, 0, 0);
            if h == null_mut() || K32GetProcessMemoryInfo(h, &mut c, c.size) == 0 {
                eprintln!("Cannot measure {name}: {}", std::io::Error::last_os_error());
                std::process::exit(2)
            }
            assert_ne!(GetProcessTimes(h, &mut a, &mut b, &mut k, &mut u), 0);
            CloseHandle(h);
            println!(
                "{}\t{}\t{}\t{}\t{}",
                pid,
                c.private_working,
                c.working,
                (k + u) as f64 / 10000.,
                name
            );
        }
    }
}
