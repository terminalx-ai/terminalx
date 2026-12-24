//! Which boot of the machine this is. Two different answers prove a reboot in
//! between. A time would not: the clock may have been set meanwhile.

/// The kernel's own name for this boot, where it has one.
#[cfg(target_os = "linux")]
pub(super) fn id() -> Option<String> {
    std::fs::read_to_string("/proc/sys/kernel/random/boot_id").ok().and_then(|text| named(&text))
}

#[cfg(target_os = "macos")]
pub(super) fn id() -> Option<String> {
    let mut bytes = [0u8; 128];
    let mut len = bytes.len();
    // SAFETY: fixed valid output buffer; no new value is supplied.
    if unsafe { libc::sysctlbyname(c"kern.bootsessionuuid".as_ptr(), bytes.as_mut_ptr().cast(), &mut len, std::ptr::null_mut(), 0) } != 0 { return None; }
    std::str::from_utf8(bytes.get(..len)?).ok().and_then(|text| named(text.trim_end_matches('\0')))
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
pub(super) fn id() -> Option<String> { None }

/// A UUID and nothing else.
#[cfg(any(target_os = "linux", target_os = "macos"))]
fn named(text: &str) -> Option<String> {
    uuid::Uuid::parse_str(text.trim()).ok().map(|id| id.to_string())
}
