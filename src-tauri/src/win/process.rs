//! Process identity and lifetime on Windows: what peer credentials, process
//! groups, `kill(2)`, `proc_pidpath` and `/proc` are on Unix.
use crate::paths::Canonical;
use std::ffi::OsString;
use std::io;
use std::os::windows::ffi::OsStringExt;
use std::os::windows::io::{AsHandle, AsRawHandle, FromRawHandle, OwnedHandle, RawHandle};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use windows_sys::Win32::Foundation::{CloseHandle, HANDLE, INVALID_HANDLE_VALUE, STILL_ACTIVE, WAIT_OBJECT_0, WAIT_TIMEOUT};
use windows_sys::Win32::Storage::FileSystem::SYNCHRONIZE;
use windows_sys::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
};
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation, SetInformationJobObject,
    TerminateJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
};
use windows_sys::Win32::System::Pipes::{GetNamedPipeClientProcessId, GetNamedPipeServerProcessId};
use windows_sys::Win32::System::Threading::{
    GetExitCodeProcess, OpenProcess, QueryFullProcessImageNameW, TerminateProcess, WaitForSingleObject,
    PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_TERMINATE,
};

pub(crate) fn pipe_server_pid(pipe: HANDLE) -> io::Result<u32> {
    let mut pid = 0;
    // SAFETY: `pipe` is a live client pipe handle for the call.
    if unsafe { GetNamedPipeServerProcessId(pipe, &mut pid) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(pid)
}

pub(crate) fn pipe_client_pid(pipe: HANDLE) -> io::Result<u32> {
    let mut pid = 0;
    // SAFETY: `pipe` is a live, connected server pipe handle for the call.
    if unsafe { GetNamedPipeClientProcessId(pipe, &mut pid) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(pid)
}

/// An open process handle, closed on drop.
pub(crate) struct Process(OwnedHandle);

impl Process {
    pub(crate) fn open(pid: u32, access: u32) -> io::Result<Self> {
        // SAFETY: OpenProcess returns an owned handle or NULL.
        let handle = unsafe { OpenProcess(access, 0, pid) };
        if handle.is_null() {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: a fresh handle nobody else owns.
        Ok(Self(unsafe { OwnedHandle::from_raw_handle(handle as RawHandle) }))
    }

    fn raw(&self) -> HANDLE {
        self.0.as_raw_handle() as HANDLE
    }

    pub(crate) fn image(&self) -> io::Result<PathBuf> {
        let mut buffer = vec![0u16; 32 * 1024];
        let mut size = buffer.len() as u32;
        // SAFETY: `buffer` holds `size` u16s.
        if unsafe { QueryFullProcessImageNameW(self.raw(), PROCESS_NAME_WIN32, buffer.as_mut_ptr(), &mut size) } == 0 {
            return Err(io::Error::last_os_error());
        }
        buffer.truncate(size as usize);
        Ok(PathBuf::from(OsString::from_wide(&buffer)))
    }

    pub(crate) fn running(&self) -> io::Result<bool> {
        let mut code = 0u32;
        // SAFETY: the handle has query access.
        if unsafe { GetExitCodeProcess(self.raw(), &mut code) } == 0 {
            return Err(io::Error::last_os_error());
        }
        if code != STILL_ACTIVE as u32 {
            return Ok(false);
        }
        // A process can exit with 259 itself; only a wait is conclusive.
        Ok(self.wait(Duration::ZERO)?.is_none())
    }

    /// `Some(())` once the process has exited, `None` at the deadline.
    pub(crate) fn wait(&self, timeout: Duration) -> io::Result<Option<()>> {
        let millis = timeout.as_millis().min(u32::MAX as u128 - 1) as u32;
        // SAFETY: the handle carries SYNCHRONIZE whenever this is called.
        match unsafe { WaitForSingleObject(self.raw(), millis) } {
            WAIT_OBJECT_0 => Ok(Some(())),
            WAIT_TIMEOUT => Ok(None),
            _ => Err(io::Error::last_os_error()),
        }
    }

    pub(crate) fn terminate(&self, code: u32) -> io::Result<()> {
        // SAFETY: the handle carries PROCESS_TERMINATE whenever this is called.
        if unsafe { TerminateProcess(self.raw(), code) } == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }

    /// As [`started`], of the process this is a handle to.
    fn started(&self) -> io::Result<u64> {
        use windows_sys::Win32::Foundation::FILETIME;
        use windows_sys::Win32::System::Threading::GetProcessTimes;
        let (mut created, mut exited, mut kernel, mut user) = (FILETIME::default(), FILETIME::default(), FILETIME::default(), FILETIME::default());
        // SAFETY: four out-structs for a live handle with query access.
        if unsafe { GetProcessTimes(self.raw(), &mut created, &mut exited, &mut kernel, &mut user) } == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok((u64::from(created.dwHighDateTime) << 32) | u64::from(created.dwLowDateTime))
    }
}

/// A process that is held. Windows gives a pid to another process soon after
/// its own has ended, but not while anybody has a handle to it: until this is
/// dropped, what is asked or done by the pid is about this process.
pub(crate) struct Held {
    process: Process,
    pid: u32,
    started: u64,
}

impl Held {
    /// Hold a process this one has started.
    pub(crate) fn child(child: &std::process::Child) -> io::Result<Self> {
        Self::new(Process(child.as_handle().try_clone_to_owned()?), child.id())
    }

    /// Hold whichever process has the pid now. One of more rights than this
    /// one's can be held, but not ended.
    pub(crate) fn open(pid: u32) -> io::Result<Self> {
        const LOOK: u32 = PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE;
        Self::new(Process::open(pid, LOOK | PROCESS_TERMINATE).or_else(|_| Process::open(pid, LOOK))?, pid)
    }

    fn new(process: Process, pid: u32) -> io::Result<Self> {
        let started = process.started()?;
        Ok(Self { process, pid, started })
    }

    pub(crate) fn running(&self) -> io::Result<bool> {
        self.process.running()
    }

    pub(crate) fn pid(&self) -> u32 {
        self.pid
    }

    fn id(&self) -> (u32, u64) {
        (self.pid, self.started)
    }

    /// One that has ended by itself meanwhile counts as ended: Windows says
    /// "access denied" of it.
    fn end(&self) -> io::Result<()> {
        match self.process.terminate(1) {
            Err(error) if self.running().unwrap_or(true) => Err(error),
            _ => Ok(()),
        }
    }
}

/// The full path of the executable process `pid` runs.
pub(crate) fn image_path(pid: u32) -> io::Result<PathBuf> {
    Process::open(pid, PROCESS_QUERY_LIMITED_INFORMATION)?.image()
}

/// Whether process `pid` still runs. A pid nobody has is not running.
pub(crate) fn is_running(pid: u32) -> bool {
    Process::open(pid, PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE)
        .and_then(|process| process.running())
        .unwrap_or(false)
}

fn same_file(left: &Path, right: &Path) -> bool {
    match (left.canonical(), right.canonical()) {
        (Ok(left), Ok(right)) => left == right,
        _ => left.as_os_str().eq_ignore_ascii_case(right.as_os_str()),
    }
}

/// Terminate process `pid`, but only while it still runs `expected` as this
/// user: a pid that was reused since it was recorded is never killed.
/// Waits up to `wait` for it to go. `Ok(false)`: it was not running.
pub(crate) fn terminate_verified(pid: u32, expected: &Path, wait: Duration) -> io::Result<bool> {
    let process = match Process::open(pid, PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE | SYNCHRONIZE) {
        Ok(process) => process,
        // ERROR_INVALID_PARAMETER: no such process.
        Err(error) if error.raw_os_error() == Some(87) => return Ok(false),
        Err(error) => return Err(error),
    };
    if !process.running()? {
        return Ok(false);
    }
    if !same_file(&process.image()?, expected) {
        return Err(io::Error::new(io::ErrorKind::PermissionDenied, format!("process {pid} no longer runs {}", expected.display())));
    }
    if super::security::process_user(pid)? != super::security::current_user()? {
        return Err(io::Error::new(io::ErrorKind::PermissionDenied, format!("process {pid} belongs to another account")));
    }
    process.terminate(1)?;
    process.wait(wait)?;
    Ok(true)
}

/// When process `pid` started, in 100 ns units since 1601: with the pid, what
/// tells a process from a later one that was given the same pid.
pub(crate) fn started(pid: u32) -> Option<u64> {
    Process::open(pid, PROCESS_QUERY_LIMITED_INFORMATION).ok()?.started().ok()
}

/// What process `pid` uses now: its start time (as [`started`]), the
/// processor time it has used in 100 ns units, and its working set in bytes.
pub(crate) fn usage(pid: u32) -> Option<(u64, u64, u64)> {
    use windows_sys::Win32::Foundation::FILETIME;
    use windows_sys::Win32::System::ProcessStatus::{K32GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS};
    use windows_sys::Win32::System::Threading::GetProcessTimes;
    let process = Process::open(pid, PROCESS_QUERY_LIMITED_INFORMATION).ok()?;
    let (mut created, mut exited, mut kernel, mut user) = (FILETIME::default(), FILETIME::default(), FILETIME::default(), FILETIME::default());
    // SAFETY: four out-structs for a live handle with query access.
    if unsafe { GetProcessTimes(process.raw(), &mut created, &mut exited, &mut kernel, &mut user) } == 0 {
        return None;
    }
    let ticks = |time: FILETIME| (u64::from(time.dwHighDateTime) << 32) | u64::from(time.dwLowDateTime);
    // SAFETY: an all-zero struct is a valid value of this plain C type.
    let mut memory = PROCESS_MEMORY_COUNTERS { cb: std::mem::size_of::<PROCESS_MEMORY_COUNTERS>() as u32, ..unsafe { std::mem::zeroed() } };
    // SAFETY: `memory` is sized as `cb` says; the handle has limited query access, which this call takes.
    let resident = if unsafe { K32GetProcessMemoryInfo(process.raw(), &mut memory, memory.cb) } != 0 { memory.WorkingSetSize as u64 } else { 0 };
    Some((ticks(created), ticks(kernel).saturating_add(ticks(user)), resident))
}

/// The processes that have `file` open, as the Restart Manager (what
/// Windows asks before replacing a file in use) reports them. Empty when it
/// cannot say.
pub(crate) fn openers(file: &Path) -> Vec<u32> {
    use windows_sys::Win32::Foundation::{ERROR_MORE_DATA, ERROR_SUCCESS};
    use windows_sys::Win32::System::RestartManager::{RmEndSession, RmGetList, RmRegisterResources, RmStartSession, CCH_RM_SESSION_KEY, RM_PROCESS_INFO};
    let mut session = 0u32;
    let mut key = [0u16; CCH_RM_SESSION_KEY as usize + 1];
    // SAFETY: `key` has room for the session key and its NUL.
    if unsafe { RmStartSession(&mut session, 0, key.as_mut_ptr()) } != ERROR_SUCCESS {
        return Vec::new();
    }
    let name = super::security::wide_path(file);
    let names = [name.as_ptr()];
    let mut found = Vec::new();
    // SAFETY: one NUL-terminated path, no applications or services.
    if unsafe { RmRegisterResources(session, 1, names.as_ptr(), 0, std::ptr::null(), 0, std::ptr::null()) } == ERROR_SUCCESS {
        let mut infos: Vec<RM_PROCESS_INFO> = Vec::new();
        for _ in 0..3 {
            let (mut needed, mut count, mut reasons) = (0u32, infos.len() as u32, 0u32);
            // SAFETY: `infos` holds `count` entries, as the call is told.
            let status = unsafe { RmGetList(session, &mut needed, &mut count, infos.as_mut_ptr(), &mut reasons) };
            if status == ERROR_SUCCESS {
                found = infos[..count as usize].iter().map(|info| info.Process.dwProcessId).collect();
                break;
            }
            if status != ERROR_MORE_DATA {
                break;
            }
            // SAFETY: an all-zero RM_PROCESS_INFO is a valid empty entry.
            infos = (0..needed + 4).map(|_| unsafe { std::mem::zeroed() }).collect();
        }
    }
    // SAFETY: the session started above.
    unsafe { RmEndSession(session) };
    found
}

/// Give a process that has no console one with no window, once, at start.
///
/// A console program (git, a hook, `cmd`) started by a process without a
/// console gets a console window of its own, which flashes on screen each
/// time. Started by a process that has one, it shares that console instead.
/// The desktop app and the background runtime run without a console, so
/// each takes a windowless one here; a process already on a console (the
/// CLI in a terminal, a hook in an agent's pane) keeps it. What the
/// process's standard handles were (a log file, say) they stay.
pub(crate) fn windowless_console() {
    use windows_sys::Win32::Foundation::INVALID_HANDLE_VALUE;
    use windows_sys::Win32::System::Console::{AllocConsole, GetConsoleProcessList, GetConsoleWindow, GetStdHandle, SetStdHandle, STD_ERROR_HANDLE, STD_INPUT_HANDLE, STD_OUTPUT_HANDLE};
    use windows_sys::Win32::System::LibraryLoader::{GetModuleHandleW, GetProcAddress};
    use windows_sys::Win32::UI::WindowsAndMessaging::{ShowWindow, SW_HIDE};
    let mut attached = [0u32; 1];
    // SAFETY: a one-entry buffer, as the call is told.
    if unsafe { GetConsoleProcessList(attached.as_mut_ptr(), 1) } != 0 {
        return;
    }
    // SAFETY: reads this process's standard handles.
    let saved = [STD_INPUT_HANDLE, STD_OUTPUT_HANDLE, STD_ERROR_HANDLE].map(|which| (which, unsafe { GetStdHandle(which) }));
    /// `ALLOC_CONSOLE_OPTIONS` (Windows 11 24H2 and later).
    #[repr(C)]
    struct Options {
        mode: i32,
        use_show_window: i32,
        show_window: u16,
    }
    const ALLOC_CONSOLE_MODE_NO_WINDOW: i32 = 2;
    type AllocWithOptions = unsafe extern "system" fn(*const Options, *mut i32) -> i32;
    let kernel = super::security::wide(std::ffi::OsStr::new("kernel32.dll"));
    // SAFETY: kernel32 is loaded in every process; the name is NUL-terminated.
    let with_options = unsafe { GetProcAddress(GetModuleHandleW(kernel.as_ptr()), c"AllocConsoleWithOptions".as_ptr().cast()) };
    let made = match with_options {
        Some(found) => {
            // SAFETY: the export has this signature where it exists.
            let alloc: AllocWithOptions = unsafe { std::mem::transmute(found) };
            let options = Options { mode: ALLOC_CONSOLE_MODE_NO_WINDOW, use_show_window: 0, show_window: 0 };
            let mut result = 0i32;
            // SAFETY: both pointers are to live locals.
            let status = unsafe { alloc(&options, &mut result) };
            status >= 0
        }
        None => false,
    };
    if !made {
        // Older Windows: a console made, then its window hidden at once.
        // SAFETY: plain calls on this process's own new console.
        unsafe {
            if AllocConsole() == 0 {
                return;
            }
            let window = GetConsoleWindow();
            if !window.is_null() {
                ShowWindow(window, SW_HIDE);
            }
        }
    }
    for (which, handle) in saved {
        if !handle.is_null() && handle != INVALID_HANDLE_VALUE {
            // SAFETY: puts back a handle this process already had.
            unsafe { SetStdHandle(which, handle) };
        }
    }
}

/// The time all processors together have worked, and have worked or idled, since the start: `(busy, total)`.
pub(crate) fn processor_time() -> Option<(u64, u64)> {
    use windows_sys::Win32::{Foundation::FILETIME, System::Threading::GetSystemTimes};
    let mut times = [FILETIME { dwLowDateTime: 0, dwHighDateTime: 0 }; 3];
    let [idle, kernel, user] = &mut times;
    // SAFETY: three places for the three times it writes.
    if unsafe { GetSystemTimes(idle, kernel, user) } == 0 {
        return None;
    }
    let [idle, kernel, user] = times.map(|time| (u64::from(time.dwHighDateTime) << 32) | u64::from(time.dwLowDateTime));
    // The kernel's time holds the idle time too.
    let total = kernel.checked_add(user)?;
    Some((total.checked_sub(idle)?, total))
}

/// This machine's memory as `(total, available)` in bytes.
pub(crate) fn memory() -> Option<(u64, u64)> {
    use windows_sys::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};
    // SAFETY: an all-zero struct is a valid value of this plain C type.
    let mut status = MEMORYSTATUSEX { dwLength: std::mem::size_of::<MEMORYSTATUSEX>() as u32, ..unsafe { std::mem::zeroed() } };
    // SAFETY: `status` is sized as `dwLength` says.
    (unsafe { GlobalMemoryStatusEx(&mut status) } != 0).then_some((status.ullTotalPhys, status.ullAvailPhys))
}

/// The console host (conhost.exe or OpenConsole.exe) process `pid` is
/// attached to: what a controlling terminal is on Unix. `Ok(None)` when it has
/// no console. Asked of the kernel with `ProcessConsoleHostProcess`, the
/// query Task Manager and Process Explorer use for the same column.
pub(crate) fn console_host(pid: u32) -> io::Result<Option<u32>> {
    use windows_sys::Wdk::System::Threading::NtQueryInformationProcess;
    const PROCESS_CONSOLE_HOST_PROCESS: i32 = 49;
    let process = Process::open(pid, PROCESS_QUERY_LIMITED_INFORMATION)?;
    let mut host: usize = 0;
    let mut written = 0u32;
    // SAFETY: the information class returns one ULONG_PTR into `host`.
    let status = unsafe {
        NtQueryInformationProcess(process.raw(), PROCESS_CONSOLE_HOST_PROCESS, std::ptr::addr_of_mut!(host).cast(), std::mem::size_of::<usize>() as u32, &mut written)
    };
    if status < 0 {
        return Err(io::Error::other(format!("the kernel would not say which console process {pid} has (status {status:#x})")));
    }
    // The low two bits are flags, not part of the pid.
    let host = (host & !3) as u32;
    Ok((host != 0).then_some(host))
}

/// A UNICODE_STRING as it lies in another process's memory (64-bit layout).
#[repr(C)]
#[derive(Default, Clone, Copy)]
struct RemoteString {
    length: u16,
    maximum: u16,
    _pad: u32,
    buffer: u64,
}

/// The command line process `pid` was started with, as the kernel keeps it.
/// Read with the 64-bit layout, so only in a 64-bit build.
#[cfg(not(target_pointer_width = "64"))]
pub(crate) fn command_line(_pid: u32) -> Option<String> {
    None
}

/// The command line process `pid` was started with, as the kernel keeps it.
#[cfg(target_pointer_width = "64")]
pub(crate) fn command_line(pid: u32) -> Option<String> {
    use windows_sys::Wdk::System::Threading::NtQueryInformationProcess;
    const PROCESS_COMMAND_LINE_INFORMATION: i32 = 60;
    let process = Process::open(pid, PROCESS_QUERY_LIMITED_INFORMATION).ok()?;
    let mut needed = 0u32;
    // SAFETY: a size query.
    unsafe { NtQueryInformationProcess(process.raw(), PROCESS_COMMAND_LINE_INFORMATION, std::ptr::null_mut(), 0, &mut needed) };
    if !(16..=1 << 20).contains(&needed) {
        return None;
    }
    let mut buffer = vec![0u64; (needed as usize).div_ceil(8)];
    // SAFETY: the buffer holds `needed` bytes; the class writes a
    // UNICODE_STRING whose characters follow it in the same buffer.
    let status = unsafe { NtQueryInformationProcess(process.raw(), PROCESS_COMMAND_LINE_INFORMATION, buffer.as_mut_ptr().cast(), needed, &mut needed) };
    if status < 0 {
        return None;
    }
    // SAFETY: the start of the buffer is the UNICODE_STRING just written.
    let string = unsafe { *(buffer.as_ptr() as *const RemoteString) };
    let start = string.buffer as usize;
    let base = buffer.as_ptr() as usize;
    let len = string.length as usize / 2;
    if start < base || start + len * 2 > base + buffer.len() * 8 {
        return None;
    }
    // SAFETY: bounds-checked against the buffer just above.
    let units = unsafe { std::slice::from_raw_parts(start as *const u16, len) };
    Some(String::from_utf16_lossy(units))
}

/// A Windows command line split as `CommandLineToArgvW` splits it.
pub(crate) fn split_command_line(line: &str) -> Vec<String> {
    use windows_sys::Win32::UI::Shell::CommandLineToArgvW;
    if line.trim().is_empty() {
        return Vec::new();
    }
    let wide: Vec<u16> = line.encode_utf16().chain(std::iter::once(0)).collect();
    let mut count = 0i32;
    // SAFETY: `wide` is NUL-terminated; the result is LocalAlloc'd and freed below.
    let argv = unsafe { CommandLineToArgvW(wide.as_ptr(), &mut count) };
    if argv.is_null() {
        return Vec::new();
    }
    let args = (0..count.max(0) as usize)
        .map(|index| {
            // SAFETY: `count` NUL-terminated strings, as the call reports.
            unsafe {
                let arg = *argv.add(index);
                let len = (0..).take_while(|&at| *arg.add(at) != 0).count();
                String::from_utf16_lossy(std::slice::from_raw_parts(arg, len))
            }
        })
        .collect();
    // SAFETY: allocated by CommandLineToArgvW, freed once.
    unsafe { windows_sys::Win32::Foundation::LocalFree(argv.cast()) };
    args
}

/// The current directory of process `pid`, read from its process parameters:
/// what `/proc/<pid>/cwd` is on Linux. Only for a 64-bit process of this
/// user's that lets its memory be read; `None` otherwise.
pub(crate) fn working_directory(pid: u32) -> Option<PathBuf> {
    use windows_sys::Wdk::System::Threading::NtQueryInformationProcess;
    use windows_sys::Win32::System::Diagnostics::Debug::ReadProcessMemory;
    use windows_sys::Win32::System::Threading::{IsWow64Process, PROCESS_BASIC_INFORMATION, PROCESS_QUERY_INFORMATION, PROCESS_VM_READ};
    // Offsets in the 64-bit PEB and RTL_USER_PROCESS_PARAMETERS, fixed
    // since Windows XP x64.
    const PARAMETERS_IN_PEB: u64 = 0x20;
    const DIRECTORY_IN_PARAMETERS: u64 = 0x38;
    if !cfg!(target_pointer_width = "64") {
        return None;
    }
    let process = Process::open(pid, PROCESS_QUERY_INFORMATION | PROCESS_VM_READ).ok()?;
    let mut wow64 = 0;
    // SAFETY: a live handle with query access.
    if unsafe { IsWow64Process(process.raw(), &mut wow64) } == 0 || wow64 != 0 {
        return None;
    }
    let mut basic = PROCESS_BASIC_INFORMATION { ExitStatus: 0, PebBaseAddress: std::ptr::null_mut(), AffinityMask: 0, BasePriority: 0, UniqueProcessId: 0, InheritedFromUniqueProcessId: 0 };
    let mut written = 0u32;
    // SAFETY: ProcessBasicInformation (0) fills exactly this struct.
    if unsafe { NtQueryInformationProcess(process.raw(), 0, std::ptr::addr_of_mut!(basic).cast(), std::mem::size_of::<PROCESS_BASIC_INFORMATION>() as u32, &mut written) } < 0 {
        return None;
    }
    let read = |address: u64, into: *mut core::ffi::c_void, size: usize| -> bool {
        let mut done = 0usize;
        // SAFETY: reads `size` bytes of the other process into `into`, which
        // the caller sized; a failed or short read is refused.
        unsafe { ReadProcessMemory(process.raw(), address as *const _, into, size, &mut done) != 0 && done == size }
    };
    let mut parameters = 0u64;
    if !read(basic.PebBaseAddress as u64 + PARAMETERS_IN_PEB, std::ptr::addr_of_mut!(parameters).cast(), 8) || parameters == 0 {
        return None;
    }
    let mut directory = RemoteString::default();
    if !read(parameters + DIRECTORY_IN_PARAMETERS, std::ptr::addr_of_mut!(directory).cast(), std::mem::size_of::<RemoteString>()) {
        return None;
    }
    let len = directory.length as usize / 2;
    if len == 0 || len > 32 * 1024 {
        return None;
    }
    let mut units = vec![0u16; len];
    if !read(directory.buffer, units.as_mut_ptr().cast(), len * 2) {
        return None;
    }
    let path = String::from_utf16_lossy(&units);
    Some(PathBuf::from(path.trim_end_matches('\\')))
}

/// Whether process `pid` sits in a console a person can see and type into:
/// its console host has a visible window of its own (a classic console), or
/// is the pseudo-console of a Windows Terminal tab. A hidden console (a
/// process started with `CREATE_NO_WINDOW`), a pseudo-console another
/// program hosts, or none at all is not one: what a controlling terminal of
/// a person's is to the Unix consent rule.
pub(crate) fn interactive_console(pid: u32) -> bool {
    let Ok(Some(host)) = console_host(pid) else { return false };
    if has_visible_window(host) {
        return true;
    }
    let Ok(table) = processes() else { return false };
    let Some(entry) = table.iter().find(|entry| entry.pid == host) else { return false };
    let hosted = entry.name.eq_ignore_ascii_case("OpenConsole.exe") || entry.name.eq_ignore_ascii_case("conhost.exe");
    let terminal = table.iter().find(|parent| parent.pid == entry.parent)
        .is_some_and(|parent| parent.name.eq_ignore_ascii_case("WindowsTerminal.exe")
            && matches!((started(parent.pid), started(host)), (Some(terminal), Some(console)) if terminal <= console));
    hosted && terminal
}

/// Whether process `pid` owns a visible top-level window.
fn has_visible_window(pid: u32) -> bool {
    use windows_sys::Win32::Foundation::{HWND, LPARAM};
    use windows_sys::Win32::UI::WindowsAndMessaging::{EnumWindows, GetWindowThreadProcessId, IsWindowVisible};
    struct Search {
        pid: u32,
        found: bool,
    }
    unsafe extern "system" fn visit(window: HWND, search: LPARAM) -> windows_sys::core::BOOL {
        // SAFETY: `search` is the `Search` passed to EnumWindows below,
        // alive for the whole enumeration.
        let search = unsafe { &mut *(search as *mut Search) };
        let mut owner = 0u32;
        // SAFETY: a window handle EnumWindows just gave.
        unsafe { GetWindowThreadProcessId(window, &mut owner) };
        // SAFETY: as above.
        if owner == search.pid && unsafe { IsWindowVisible(window) } != 0 {
            search.found = true;
            return 0;
        }
        1
    }
    let mut search = Search { pid, found: false };
    // SAFETY: `visit` only reads windows and writes `search`, which outlives the call.
    unsafe { EnumWindows(Some(visit), std::ptr::addr_of_mut!(search) as LPARAM) };
    search.found
}

/// One row of the process table.
#[derive(Clone, Debug)]
pub(crate) struct Entry {
    pub pid: u32,
    pub parent: u32,
    /// The executable's file name, without its directory.
    pub name: String,
}

/// Every process on the machine, as Toolhelp sees it now.
pub(crate) fn processes() -> io::Result<Vec<Entry>> {
    // SAFETY: returns an owned snapshot handle or INVALID_HANDLE_VALUE.
    let snapshot = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
    if snapshot == INVALID_HANDLE_VALUE {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: a fresh handle, closed by OwnedHandle.
    let snapshot = unsafe { OwnedHandle::from_raw_handle(snapshot as RawHandle) };
    let raw = snapshot.as_raw_handle() as HANDLE;
    let mut entry = PROCESSENTRY32W { dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32, ..Default::default() };
    let mut rows = Vec::new();
    // SAFETY: `entry.dwSize` is set as the API requires.
    let mut more = unsafe { Process32FirstW(raw, &mut entry) } != 0;
    while more {
        let len = entry.szExeFile.iter().position(|&unit| unit == 0).unwrap_or(entry.szExeFile.len());
        rows.push(Entry {
            pid: entry.th32ProcessID,
            parent: entry.th32ParentProcessID,
            name: String::from_utf16_lossy(&entry.szExeFile[..len]),
        });
        // SAFETY: as above.
        more = unsafe { Process32NextW(raw, &mut entry) } != 0;
    }
    Ok(rows)
}

/// Every descendant of `pid` (not `pid` itself), parents before children,
/// each with when it started.
pub(crate) fn descendants(pid: u32) -> io::Result<Vec<(Entry, u64)>> {
    let Ok(root) = Held::open(pid) else { return Ok(Vec::new()) };
    Ok(started_by(&[root.id()], processes)?.into_iter().map(|(held, entry)| (entry, held.started)).collect())
}

/// What the `known` processes (each a pid that is held, and when it started)
/// have started, and what those have, parents before children, each held.
///
/// Windows records a parent by its pid only, also of one that is long gone. So
/// a process that is older than its recorded parent has another parent, and is
/// not counted. And a row of `table` is about a process that may have ended
/// since, with its pid given to another: each is held first, and counts only
/// when the table, read once more, still names the same parent for it.
///
/// The times are the computer's clock's. Were it set back in between, an older
/// process could pass for a younger one, if its parent's pid is now ours too.
fn started_by(known: &[(u32, u64)], mut table: impl FnMut() -> io::Result<Vec<Entry>>) -> io::Result<Vec<(Held, Entry)>> {
    let mut found: Vec<(Held, Entry)> = Vec::new();
    let mut rows = table()?;
    let mut parents = known.to_vec();
    while !parents.is_empty() {
        let mut next: Vec<(Held, Entry)> = Vec::new();
        for &(parent, since) in &parents {
            for row in rows.iter().filter(|row| row.parent == parent && row.pid != parent) {
                if known.iter().any(|(pid, _)| *pid == row.pid) || found.iter().chain(&next).any(|(held, _)| held.pid == row.pid) {
                    continue;
                }
                let Ok(child) = Held::open(row.pid) else { continue };
                if child.started >= since {
                    next.push((child, row.clone()));
                }
            }
        }
        if next.is_empty() {
            break;
        }
        rows = table()?;
        next.retain(|(child, row)| rows.iter().any(|now| now.pid == child.pid && now.parent == row.parent));
        parents = next.iter().map(|(child, _)| child.id()).collect();
        found.append(&mut next);
    }
    Ok(found)
}

/// End `root` and everything it has started, each through its own handle, so
/// that no other program can be met. `taskkill /T /F` does the same by pid
/// alone, and a pid may be another program's by then.
///
/// `close_input` is called once what it started is known: with its input
/// closed an agent may end by itself, and then nothing leads to what its
/// helpers started any more. `false` when it had ended before this was called:
/// what it left running was left on purpose, and stays.
pub(crate) fn end_tree(root: &Held, close_input: impl FnOnce()) -> io::Result<bool> {
    end_tree_by(root, close_input, processes)
}

fn end_tree_by(root: &Held, close_input: impl FnOnce(), mut table: impl FnMut() -> io::Result<Vec<Entry>>) -> io::Result<bool> {
    const LOOKS: usize = 8;
    const ENDS_WITHIN: Duration = Duration::from_millis(500);
    if !root.running()? {
        close_input();
        return Ok(false);
    }
    let mut tree = started_by(&[root.id()], &mut table).unwrap_or_else(|error| {
        log::warn!("list what process {} started: {error}", root.pid);
        Vec::new()
    });
    close_input();
    let ended = root.end();
    end_each(&tree);
    let deadline = Instant::now() + ENDS_WITHIN;
    // What was started while the list was made, or by one that was just being ended.
    for _ in 0..LOOKS {
        for process in std::iter::once(root).chain(tree.iter().map(|(held, _)| held)) {
            let _ = process.process.wait(deadline.saturating_duration_since(Instant::now()));
        }
        let known: Vec<(u32, u64)> = std::iter::once(root.id()).chain(tree.iter().map(|(held, _)| held.id())).collect();
        let more = started_by(&known, &mut table).unwrap_or_default();
        if more.is_empty() {
            break;
        }
        end_each(&more);
        tree.extend(more);
    }
    ended.map(|()| true)
}

fn end_each(tree: &[(Held, Entry)]) {
    for (held, entry) in tree.iter().filter(|(held, _)| held.pid != std::process::id()) {
        if let Err(error) = held.end() {
            log::warn!("end {} ({}): {error}", entry.name, held.pid);
        }
    }
}

/// Terminate process `pid` only while it is still the process that was
/// seen: the same image, started at the same time, of this user. `Ok(false)`
/// when it has gone or is another process now.
pub(crate) fn terminate_if(pid: u32, image: &Path, when: u64, wait: Duration) -> io::Result<bool> {
    let process = match Process::open(pid, PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE | SYNCHRONIZE) {
        Ok(process) => process,
        Err(error) if error.raw_os_error() == Some(87) => return Ok(false),
        Err(error) => return Err(error),
    };
    // With the handle open the pid cannot pass to another process, so what
    // is read now is this process's.
    if !process.running()? || started(pid) != Some(when) || !same_file(&process.image()?, image) {
        return Ok(false);
    }
    if super::security::process_user(pid)? != super::security::current_user()? {
        return Ok(false);
    }
    process.terminate(1)?;
    process.wait(wait)?;
    Ok(true)
}

/// A Job Object that kills every process in it when the last handle to it
/// closes, or when [`Job::terminate`] is called: what a process group and
/// `killpg` are on Unix, without the race of walking the tree.
pub(crate) struct Job(OwnedHandle);

impl Job {
    pub(crate) fn new() -> io::Result<Self> {
        // SAFETY: an unnamed job with default security, owned below.
        let handle = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
        if handle.is_null() {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: a fresh handle nobody else owns.
        let job = Self(unsafe { OwnedHandle::from_raw_handle(handle as RawHandle) });
        let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        // SAFETY: `limits` is the struct this information class names.
        if unsafe {
            SetInformationJobObject(
                job.raw(),
                JobObjectExtendedLimitInformation,
                std::ptr::addr_of!(limits).cast(),
                std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            )
        } == 0
        {
            return Err(io::Error::last_os_error());
        }
        Ok(job)
    }

    fn raw(&self) -> HANDLE {
        self.0.as_raw_handle() as HANDLE
    }

    /// Put process `pid` (and so everything it starts from now on) in the job.
    pub(crate) fn assign_pid(&self, pid: u32) -> io::Result<()> {
        use windows_sys::Win32::System::Threading::PROCESS_SET_QUOTA;
        let process = Process::open(pid, PROCESS_SET_QUOTA | PROCESS_TERMINATE)?;
        // SAFETY: both handles are live with the access the call needs.
        if unsafe { AssignProcessToJobObject(self.raw(), process.raw()) } == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }

    pub(crate) fn assign(&self, child: &std::process::Child) -> io::Result<()> {
        // SAFETY: the child's handle is live for as long as `child`.
        if unsafe { AssignProcessToJobObject(self.raw(), child.as_raw_handle() as HANDLE) } == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }

    /// How many processes in the job are still running: a process the job's
    /// first process started counts even once that one has exited.
    pub(crate) fn active(&self) -> io::Result<u32> {
        use windows_sys::Win32::System::JobObjects::{JobObjectBasicAccountingInformation, QueryInformationJobObject, JOBOBJECT_BASIC_ACCOUNTING_INFORMATION};
        let mut info = JOBOBJECT_BASIC_ACCOUNTING_INFORMATION::default();
        // SAFETY: `info` is the struct this information class fills.
        if unsafe {
            QueryInformationJobObject(
                self.raw(),
                JobObjectBasicAccountingInformation,
                std::ptr::addr_of_mut!(info).cast(),
                std::mem::size_of::<JOBOBJECT_BASIC_ACCOUNTING_INFORMATION>() as u32,
                std::ptr::null_mut(),
            )
        } == 0
        {
            return Err(io::Error::last_os_error());
        }
        Ok(info.ActiveProcesses)
    }

    /// The ids of the processes in the job now.
    pub(crate) fn process_ids(&self) -> io::Result<Vec<u32>> {
        use windows_sys::Win32::System::JobObjects::{JobObjectBasicProcessIdList, QueryInformationJobObject, JOBOBJECT_BASIC_PROCESS_ID_LIST};
        const MOST: usize = 1024;
        // Word-aligned, with room for the header and `MOST` ids after it.
        let mut storage = vec![0usize; MOST + 2];
        let list = storage.as_mut_ptr().cast::<JOBOBJECT_BASIC_PROCESS_ID_LIST>();
        // SAFETY: `list` points at a buffer of the size given, aligned for this struct.
        if unsafe {
            QueryInformationJobObject(
                self.raw(),
                JobObjectBasicProcessIdList,
                list.cast(),
                (storage.len() * std::mem::size_of::<usize>()) as u32,
                std::ptr::null_mut(),
            )
        } == 0
        {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: the call filled the header and that many ids, within the buffer.
        let ids = unsafe {
            let count = ((*list).NumberOfProcessIdsInList as usize).min(MOST);
            std::slice::from_raw_parts(std::ptr::addr_of!((*list).ProcessIdList).cast::<usize>(), count)
        };
        Ok(ids.iter().map(|&id| id as u32).collect())
    }

    /// Whether `process` is in the job. It is for good: what a process of the
    /// job starts is in it too, whatever console or parent it has.
    fn holds(&self, process: &Process) -> io::Result<bool> {
        use windows_sys::Win32::System::JobObjects::IsProcessInJob;
        let mut inside = 0;
        // SAFETY: two live handles, the process's with query access, and an out-parameter.
        if unsafe { IsProcessInJob(process.raw(), self.raw(), &mut inside) } == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(inside != 0)
    }

    /// Whether one of `jobs` holds process `pid`.
    pub(crate) fn any_holds<'a>(mut jobs: impl Iterator<Item = &'a Job>, pid: u32) -> io::Result<bool> {
        let process = Process::open(pid, PROCESS_QUERY_LIMITED_INFORMATION)?;
        jobs.try_fold(false, |held, job| Ok(held || job.holds(&process)?))
    }

    /// Kill every process in the job now.
    pub(crate) fn terminate(&self, code: u32) -> io::Result<()> {
        // SAFETY: a live job handle.
        if unsafe { TerminateJobObject(self.raw(), code) } == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }
}

/// The jobs of processes this one started and must never outlive it, by
/// pid. A job kills what is in it when its last handle closes, which is at
/// the latest when this process ends, however it ends.
fn owned_jobs() -> &'static std::sync::Mutex<std::collections::HashMap<u32, Job>> {
    static JOBS: std::sync::OnceLock<std::sync::Mutex<std::collections::HashMap<u32, Job>>> = std::sync::OnceLock::new();
    JOBS.get_or_init(Default::default)
}

/// Bind `child` and everything it starts to this process's life: what a
/// process group with a watchdog on a pipe is on Unix.
///
/// The jobs of tied processes that have since exited are let go first:
/// closing such a job ends what that process left running, which nothing
/// would otherwise end before this process does. A pid is only given out
/// again once its process has gone, so an entry for this child's pid is
/// always such a job.
pub(crate) fn tie_to_this_process(child: &std::process::Child) -> io::Result<()> {
    let job = Job::new()?;
    job.assign(child)?;
    let mut jobs = owned_jobs().lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    jobs.retain(|pid, _| *pid != child.id() && is_running(*pid));
    jobs.insert(child.id(), job);
    Ok(())
}

/// Start `command` with creation `flags`, tied to this process (as
/// [`tie_to_this_process`]) before it runs anything: it is created
/// suspended, put in its job, and only then let go. A process tied after
/// it was already running could have started another in between, which
/// would be in no job and outlive it. A process that cannot be tied, or
/// let go, is ended without having run, and that is the error.
pub(crate) fn spawn_tied(command: &mut std::process::Command, flags: u32) -> io::Result<std::process::Child> {
    use std::os::windows::process::CommandExt;
    use windows_sys::Win32::System::Threading::CREATE_SUSPENDED;
    let mut child = command.creation_flags(flags | CREATE_SUSPENDED).spawn()?;
    if let Err(error) = tie_to_this_process(&child).and_then(|()| resume(child.id())) {
        kill_tree(child.id());
        let _ = child.kill();
        let _ = child.wait();
        return Err(error);
    }
    Ok(child)
}

/// Let a process created suspended run: resume each of its threads (one,
/// in a process that has not run yet).
fn resume(pid: u32) -> io::Result<()> {
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{Thread32First, Thread32Next, TH32CS_SNAPTHREAD, THREADENTRY32};
    use windows_sys::Win32::System::Threading::{OpenThread, ResumeThread, THREAD_SUSPEND_RESUME};
    // SAFETY: returns an owned snapshot handle or INVALID_HANDLE_VALUE.
    let snapshot = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0) };
    if snapshot == INVALID_HANDLE_VALUE {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: a fresh handle, closed by OwnedHandle.
    let snapshot = unsafe { OwnedHandle::from_raw_handle(snapshot as RawHandle) };
    let raw = snapshot.as_raw_handle() as HANDLE;
    let mut entry = THREADENTRY32 { dwSize: std::mem::size_of::<THREADENTRY32>() as u32, ..Default::default() };
    let mut resumed = false;
    // SAFETY: `entry.dwSize` is set as the API requires.
    let mut more = unsafe { Thread32First(raw, &mut entry) } != 0;
    while more {
        if entry.th32OwnerProcessID == pid {
            // SAFETY: OpenThread returns an owned handle or NULL.
            let thread = unsafe { OpenThread(THREAD_SUSPEND_RESUME, 0, entry.th32ThreadID) };
            if thread.is_null() {
                return Err(io::Error::last_os_error());
            }
            // SAFETY: a fresh handle nobody else owns.
            let thread = unsafe { OwnedHandle::from_raw_handle(thread as RawHandle) };
            // SAFETY: the handle carries THREAD_SUSPEND_RESUME.
            if unsafe { ResumeThread(thread.as_raw_handle() as HANDLE) } == u32::MAX {
                return Err(io::Error::last_os_error());
            }
            resumed = true;
        }
        // SAFETY: as above.
        more = unsafe { Thread32Next(raw, &mut entry) } != 0;
    }
    if resumed {
        Ok(())
    } else {
        Err(io::Error::other(format!("process {pid} has no thread to start")))
    }
}

/// End process `pid` and everything it started, when it was tied to this
/// process, and return once none of it runs (or after a few seconds): a
/// caller may be about to remove the folder they were writing in. `false`
/// when it was not tied.
pub(crate) fn kill_tree(pid: u32) -> bool {
    const EXIT_WAIT: Duration = Duration::from_secs(5);
    let job = owned_jobs().lock().unwrap_or_else(|poisoned| poisoned.into_inner()).remove(&pid);
    match job {
        Some(job) => {
            if job.terminate(1).is_ok() {
                let deadline = std::time::Instant::now() + EXIT_WAIT;
                while job.active().is_ok_and(|running| running > 0) && std::time::Instant::now() < deadline {
                    std::thread::sleep(Duration::from_millis(2));
                }
            }
            true
        }
        None => false,
    }
}

/// What is in the job of a process tied to this one; `None` for one that isn't.
pub(crate) fn tied_members(pid: u32) -> Option<io::Result<Vec<u32>>> {
    owned_jobs().lock().unwrap_or_else(|poisoned| poisoned.into_inner()).get(&pid).map(Job::process_ids)
}

/// Whether `pid` is a process tied to this one, or was started by one, whatever has become of its parent.
pub(crate) fn is_tied(pid: u32) -> io::Result<bool> {
    Job::any_holds(owned_jobs().lock().unwrap_or_else(|poisoned| poisoned.into_inner()).values(), pid)
}

/// What is in the tied job that `pid` is a member of, whichever process the
/// job was recorded under; `None` when no tied job holds it.
#[cfg(test)]
pub(crate) fn members_of_job_holding(pid: u32) -> Option<Vec<u32>> {
    let jobs = owned_jobs().lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    jobs.values().filter_map(|job| job.process_ids().ok()).find(|members| members.contains(&pid))
}

/// Let go of `pid`'s job without ending it first, as this process ending
/// would: closing the last handle kills what is in it.
#[cfg(test)]
pub(crate) fn release_job(pid: u32) {
    owned_jobs().lock().unwrap_or_else(|poisoned| poisoned.into_inner()).remove(&pid);
}

/// Close a raw handle someone gave up ownership of.
pub(crate) fn close(handle: HANDLE) {
    if !handle.is_null() && handle != INVALID_HANDLE_VALUE {
        // SAFETY: the caller owns `handle` and never uses it again.
        unsafe { CloseHandle(handle) };
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::{Command, Stdio};

    fn ping() -> std::process::Child {
        Command::new("ping").args(["-n", "30", "127.0.0.1"]).stdout(Stdio::null()).spawn().unwrap()
    }

    #[test]
    fn this_process_is_running_and_has_an_image() {
        assert!(is_running(std::process::id()));
        let image = image_path(std::process::id()).unwrap();
        assert!(same_file(&image, &std::env::current_exe().unwrap()), "{}", image.display());
        assert!(processes().unwrap().iter().any(|entry| entry.pid == std::process::id()));
    }

    #[test]
    fn terminate_refuses_another_image_and_kills_the_expected_one() {
        let mut child = ping();
        let pid = child.id();
        let wrong = std::env::current_exe().unwrap();
        assert!(terminate_verified(pid, &wrong, Duration::from_secs(1)).is_err());
        assert!(is_running(pid));
        let image = image_path(pid).unwrap();
        assert!(terminate_verified(pid, &image, Duration::from_secs(5)).unwrap());
        child.wait().unwrap();
        assert!(!is_running(pid));
    }

    #[test]
    fn a_process_started_tied_runs_in_its_job_from_the_start() {
        // Let go after it was tied: it runs to its own exit code.
        let mut quick = Command::new("cmd");
        quick.args(["/c", "exit", "7"]).stdout(Stdio::null());
        let mut quick = spawn_tied(&mut quick, 0).unwrap();
        assert_eq!(quick.wait().unwrap().code(), Some(7));
        kill_tree(quick.id());

        // What it starts is in the job with it, and goes with it.
        let mut shell = Command::new("cmd");
        shell.args(["/c", "ping", "-n", "30", "127.0.0.1"]).stdout(Stdio::null());
        let mut shell = spawn_tied(&mut shell, 0).unwrap();
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        let started = loop {
            let members = tied_members(shell.id()).unwrap().unwrap();
            assert!(members.contains(&shell.id()), "{members:?}");
            if let Some(other) = members.into_iter().find(|pid| *pid != shell.id() && image_path(*pid).is_ok_and(|image| image.file_name().is_some_and(|name| name.eq_ignore_ascii_case("ping.exe")))) {
                break other;
            }
            assert!(std::time::Instant::now() < deadline, "the shell started nothing");
            std::thread::sleep(Duration::from_millis(20));
        };
        assert!(kill_tree(shell.id()));
        shell.wait().unwrap();
        assert!(!is_running(started));
        assert!(tied_members(shell.id()).is_none());
    }

    #[test]
    fn a_process_stays_in_its_job_when_its_parent_and_its_console_are_gone() {
        let job = Job::new().unwrap();
        // The first ping leaves time to put the shell in the job. The second has a console of its own, and the shell exits.
        let mut shell = Command::new("cmd").args(["/c", "ping -n 3 127.0.0.1 >nul & start /min ping -n 60 127.0.0.1"]).stdout(Stdio::null()).spawn().unwrap();
        job.assign(&shell).unwrap();
        shell.wait().unwrap();
        drop(shell);
        let left = job.process_ids().unwrap().into_iter().find(|pid| image_path(*pid).is_ok_and(|image| image.file_name().is_some_and(|name| name.eq_ignore_ascii_case("ping.exe")))).expect("the second ping runs");
        assert!(!crate::serve_cli::consent::descends_from(left, std::process::id()));
        assert!(Job::any_holds([&job].into_iter(), left).unwrap());
        assert!(!Job::any_holds([&job].into_iter(), std::process::id()).unwrap());
        assert!(!Job::any_holds([&Job::new().unwrap()].into_iter(), left).unwrap());
        job.terminate(1).unwrap();
    }

    #[test]
    fn a_job_kills_its_processes() {
        let job = Job::new().unwrap();
        let mut child = ping();
        job.assign(&child).unwrap();
        job.terminate(1).unwrap();
        assert!(!child.wait().unwrap().success());
        let mut child = ping();
        let pid = child.id();
        {
            let job = Job::new().unwrap();
            job.assign_pid(pid).unwrap();
        }
        // Closing the last handle to the job kills what is in it, with exit
        // code 0: that it ended, long before its 30 pings, is what tells.
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while is_running(pid) && std::time::Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(20));
        }
        assert!(!is_running(pid));
        child.wait().unwrap();
    }

    /// Something that waits for a minute: a helper an agent has started.
    const WAITS: &str = "ping -n 60 127.0.0.1";

    fn shell(command: &str) -> std::process::Child {
        Command::new("cmd").args(["/d", "/c", command]).stdin(Stdio::piped()).stdout(Stdio::null()).spawn().unwrap()
    }

    /// The ping below `root`, held, once it runs.
    fn helper(root: u32) -> Held {
        let deadline = Instant::now() + Duration::from_secs(30);
        loop {
            let found = descendants(root).unwrap().into_iter().find(|(entry, _)| entry.name.eq_ignore_ascii_case("ping.exe"));
            if let Some(held) = found.and_then(|(entry, _)| Held::open(entry.pid).ok()) {
                return held;
            }
            assert!(Instant::now() < deadline, "the helper never ran");
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    fn ends(held: &Held) -> bool {
        held.process.wait(Duration::from_secs(10)).unwrap();
        !held.running().unwrap()
    }

    fn row(pid: u32, parent: u32) -> Entry {
        Entry { pid, parent, name: "ping.exe".into() }
    }

    #[test]
    fn a_pid_that_passed_to_another_program_is_not_counted_and_not_ended() {
        let (mut root, mut other) = (ping(), ping());
        let (held, stranger) = (Held::child(&root).unwrap(), Held::child(&other).unwrap());
        // The first table still has a helper by that pid; the next one has the program that was given it.
        let mut looks = 0;
        let mut table = || {
            looks += 1;
            Ok(vec![row(other.id(), if looks == 1 { root.id() } else { std::process::id() })])
        };
        assert!(started_by(&[held.id()], &mut table).unwrap().is_empty());
        looks = 0;
        let mut table = || {
            looks += 1;
            Ok(vec![row(other.id(), if looks == 1 { root.id() } else { std::process::id() })])
        };
        assert!(end_tree_by(&held, || {}, &mut table).unwrap());
        assert!(ends(&held));
        assert!(stranger.running().unwrap(), "another program was ended");
        // Named twice by the same parent it is one of the tree.
        let found = started_by(&[held.id()], || Ok(vec![row(other.id(), root.id())])).unwrap();
        assert_eq!(found.iter().map(|(held, _)| held.pid).collect::<Vec<_>>(), [other.id()]);
        other.kill().unwrap();
        other.wait().unwrap();
        root.wait().unwrap();
    }

    #[test]
    fn a_process_older_than_its_recorded_parent_is_not_counted() {
        let mut older = ping();
        let first = Held::child(&older).unwrap();
        std::thread::sleep(Duration::from_millis(50));
        let mut root = ping();
        let held = Held::child(&root).unwrap();
        assert!(first.started < held.started);
        // Its parent has gone, and `root` was given the parent's pid.
        assert!(started_by(&[held.id()], || Ok(vec![row(older.id(), root.id())])).unwrap().is_empty());
        for child in [&mut older, &mut root] {
            child.kill().unwrap();
            child.wait().unwrap();
        }
    }

    #[test]
    fn a_process_is_ended_with_what_it_started_and_what_that_started() {
        let mut root = shell(&format!("cmd /d /c {WAITS}"));
        let held = Held::child(&root).unwrap();
        let last = helper(root.id());
        assert_eq!(descendants(root.id()).unwrap().iter().filter(|(entry, _)| !entry.name.eq_ignore_ascii_case("conhost.exe")).count(), 2);
        assert!(end_tree(&held, || {}).unwrap());
        assert!(ends(&held) && ends(&last));
        root.wait().unwrap();
    }

    #[test]
    fn a_helper_goes_with_an_agent_that_ends_by_itself_once_its_input_is_closed() {
        let mut root = shell(&format!("start /b {WAITS} & set /p line="));
        let held = Held::child(&root).unwrap();
        let left = helper(root.id());
        let input = root.stdin.take();
        assert!(end_tree(&held, || {
            drop(input);
            assert!(ends(&held), "it reads to the end of its input and ends");
        }).unwrap());
        assert!(ends(&left), "its helper was left running");
        root.wait().unwrap();
    }

    #[test]
    fn what_an_ended_agent_left_running_stays() {
        let mut root = shell(&format!("start /b {WAITS}"));
        let held = Held::child(&root).unwrap();
        let left = helper(root.id());
        root.wait().unwrap();
        let mut closed = false;
        assert!(!end_tree(&held, || closed = true).unwrap());
        assert!(closed);
        assert!(left.running().unwrap());
        left.end().unwrap();
        assert!(ends(&left));
    }

    #[test]
    fn a_helper_started_while_the_first_list_was_made_is_ended_too() {
        let mut root = shell(WAITS);
        let held = Held::child(&root).unwrap();
        let late = helper(root.id());
        let mut looks = 0;
        assert!(end_tree_by(&held, || {}, || {
            looks += 1;
            if looks == 1 { Ok(Vec::new()) } else { processes() }
        }).unwrap());
        assert!(ends(&late));
        root.wait().unwrap();
    }

    #[test]
    fn a_held_pid_stays_with_its_process_after_the_end() {
        let mut child = ping();
        let (pid, held) = (child.id(), Held::child(&child).unwrap());
        held.end().unwrap();
        child.wait().unwrap();
        drop(child);
        assert!(!held.running().unwrap());
        assert_eq!(started(pid), Some(held.started), "the pid is another process's, or nobody's");
        // Ending it once more is no error.
        held.end().unwrap();
    }
}
