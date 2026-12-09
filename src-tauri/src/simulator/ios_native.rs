//! Safe Rust FFI wrapper around the native macOS CoreSimulator / SimulatorKit
//! Objective-C bridge (`ios_native.m`).
//!
//! Provides:
//! - ~2.5ms GPU `IOSurface` JPEG capture with ~100ns `IOSurfaceGetSeed()` skip
//! - Direct `SimDeviceLegacyHIDClient` touch/swipe/button/keyboard injection
//!   (zero Accessibility permissions required, works even if Simulator.app is closed)
//! - GPU Metal RGBA -> JPEG downscaling for Android's direct ADB TCP framebuffer

#[cfg(target_os = "macos")]
use std::ffi::CString;

/// Result of a native IOSurface frame poll.
pub enum NativeCapture {
    /// New JPEG frame encoded via Metal `CIContext`.
    Frame {
        bytes: Vec<u8>,
        width: u32,
        height: u32,
        seed: u32,
    },
    /// Framebuffer `IOSurfaceGetSeed()` matched `last_seed` — screen is static.
    Unchanged,
    /// Native CoreSimulator bridge unavailable or surface not ready (use CLI fallback).
    Unavailable,
}

#[cfg(target_os = "macos")]
unsafe extern "C" {
    fn tx_sim_ios_available() -> i32;
    fn tx_sim_ios_invalidate(udid: *const std::ffi::c_char);
    fn tx_sim_ios_capture_jpeg(
        udid: *const std::ffi::c_char,
        max_width: u32,
        quality: f32,
        last_seed: u32,
        out_seed: *mut u32,
        out_w: *mut u32,
        out_h: *mut u32,
        out_buf: *mut *mut u8,
        out_len: *mut usize,
    ) -> i32;
    fn tx_sim_ios_tap(udid: *const std::ffi::c_char, nx: f64, ny: f64) -> i32;
    fn tx_sim_ios_swipe(
        udid: *const std::ffi::c_char,
        nx1: f64,
        ny1: f64,
        nx2: f64,
        ny2: f64,
        duration_ms: u32,
    ) -> i32;
    fn tx_sim_ios_button(udid: *const std::ffi::c_char, button_code: u32) -> i32;
    fn tx_sim_ios_key(udid: *const std::ffi::c_char, hid_usage: u32, with_shift: i32) -> i32;
    fn tx_sim_rgba_to_jpeg(
        rgba: *const u8,
        width: u32,
        height: u32,
        max_width: u32,
        quality: f32,
        out_buf: *mut *mut u8,
        out_len: *mut usize,
    ) -> i32;
    fn tx_sim_free_buf(buf: *mut u8);
}

#[cfg(target_os = "macos")]
pub fn is_available() -> bool {
    unsafe { tx_sim_ios_available() == 1 }
}

#[cfg(not(target_os = "macos"))]
pub fn is_available() -> bool {
    false
}

#[cfg(target_os = "macos")]
pub fn invalidate(udid: &str) {
    if let Ok(c) = CString::new(udid) {
        unsafe { tx_sim_ios_invalidate(c.as_ptr()) };
    }
}

#[cfg(not(target_os = "macos"))]
pub fn invalidate(_udid: &str) {}

#[cfg(target_os = "macos")]
pub fn capture_ios_jpeg(udid: &str, max_width: u32, quality: f32, last_seed: u32) -> NativeCapture {
    let Ok(c) = CString::new(udid) else {
        return NativeCapture::Unavailable;
    };
    let mut seed = 0u32;
    let mut w = 0u32;
    let mut h = 0u32;
    let mut buf: *mut u8 = std::ptr::null_mut();
    let mut len: usize = 0;

    let rc = unsafe {
        tx_sim_ios_capture_jpeg(
            c.as_ptr(),
            max_width,
            quality,
            last_seed,
            &mut seed,
            &mut w,
            &mut h,
            &mut buf,
            &mut len,
        )
    };
    if rc == 1 {
        return NativeCapture::Unchanged;
    }
    if rc == 0 && !buf.is_null() && len > 0 {
        let bytes = unsafe {
            let slice = std::slice::from_raw_parts(buf, len);
            let out = slice.to_vec();
            tx_sim_free_buf(buf);
            out
        };
        return NativeCapture::Frame {
            bytes,
            width: w,
            height: h,
            seed,
        };
    }
    if !buf.is_null() {
        unsafe { tx_sim_free_buf(buf) };
    }
    NativeCapture::Unavailable
}

#[cfg(not(target_os = "macos"))]
pub fn capture_ios_jpeg(_udid: &str, _max_width: u32, _quality: f32, _last_seed: u32) -> NativeCapture {
    NativeCapture::Unavailable
}

#[cfg(target_os = "macos")]
pub fn tap_ios(udid: &str, nx: f64, ny: f64) -> bool {
    let Ok(c) = CString::new(udid) else { return false };
    unsafe { tx_sim_ios_tap(c.as_ptr(), nx.clamp(0.0, 1.0), ny.clamp(0.0, 1.0)) == 0 }
}

#[cfg(not(target_os = "macos"))]
pub fn tap_ios(_udid: &str, _nx: f64, _ny: f64) -> bool {
    false
}

#[cfg(target_os = "macos")]
pub fn swipe_ios(udid: &str, nx1: f64, ny1: f64, nx2: f64, ny2: f64, duration_ms: u32) -> bool {
    let Ok(c) = CString::new(udid) else { return false };
    unsafe {
        tx_sim_ios_swipe(
            c.as_ptr(),
            nx1.clamp(0.0, 1.0),
            ny1.clamp(0.0, 1.0),
            nx2.clamp(0.0, 1.0),
            ny2.clamp(0.0, 1.0),
            duration_ms,
        ) == 0
    }
}

#[cfg(not(target_os = "macos"))]
pub fn swipe_ios(_udid: &str, _nx1: f64, _ny1: f64, _nx2: f64, _ny2: f64, _duration_ms: u32) -> bool {
    false
}

#[cfg(target_os = "macos")]
pub fn button_ios(udid: &str, button: &str) -> bool {
    let Ok(c) = CString::new(udid) else { return false };
    match button.to_ascii_lowercase().as_str() {
        "home" => unsafe { tx_sim_ios_button(c.as_ptr(), 1) == 0 },
        "lock" | "power" => unsafe { tx_sim_ios_button(c.as_ptr(), 2) == 0 },
        "volume_up" => unsafe { tx_sim_ios_button(c.as_ptr(), 3) == 0 },
        "volume_down" => unsafe { tx_sim_ios_button(c.as_ptr(), 4) == 0 },
        "enter" | "return" => unsafe { tx_sim_ios_key(c.as_ptr(), 0x28, 0) == 0 },
        "backspace" | "delete" => unsafe { tx_sim_ios_key(c.as_ptr(), 0x2A, 0) == 0 },
        "escape" => unsafe { tx_sim_ios_key(c.as_ptr(), 0x29, 0) == 0 },
        "tab" => unsafe { tx_sim_ios_key(c.as_ptr(), 0x2B, 0) == 0 },
        // App Switcher / Recents: swipe up from bottom edge and pause slightly.
        "recents" | "overview" | "app_switch" => swipe_ios(udid, 0.5, 0.98, 0.5, 0.55, 360),
        // Back gesture on iOS: swipe from left edge toward center.
        "back" => swipe_ios(udid, 0.02, 0.5, 0.65, 0.5, 220),
        _ => false,
    }
}

#[cfg(not(target_os = "macos"))]
pub fn button_ios(_udid: &str, _button: &str) -> bool {
    false
}

/// Map a US-layout ASCII character to `(usb_hid_usage, needs_shift)`.
pub fn ascii_to_hid_usage(ch: char) -> Option<(u32, bool)> {
    match ch {
        'a'..='z' => Some((0x04 + (ch as u32 - 'a' as u32), false)),
        'A'..='Z' => Some((0x04 + (ch as u32 - 'A' as u32), true)),
        '1'..='9' => Some((0x1E + (ch as u32 - '1' as u32), false)),
        '0' => Some((0x27, false)),
        '\n' | '\r' => Some((0x28, false)),
        '\t' => Some((0x2B, false)),
        ' ' => Some((0x2C, false)),
        '-' => Some((0x2D, false)),
        '_' => Some((0x2D, true)),
        '=' => Some((0x2E, false)),
        '+' => Some((0x2E, true)),
        '[' => Some((0x2F, false)),
        '{' => Some((0x2F, true)),
        ']' => Some((0x30, false)),
        '}' => Some((0x30, true)),
        '\\' => Some((0x31, false)),
        '|' => Some((0x31, true)),
        ';' => Some((0x33, false)),
        ':' => Some((0x33, true)),
        '\'' => Some((0x34, false)),
        '"' => Some((0x34, true)),
        '`' => Some((0x35, false)),
        '~' => Some((0x35, true)),
        ',' => Some((0x36, false)),
        '<' => Some((0x36, true)),
        '.' => Some((0x37, false)),
        '>' => Some((0x37, true)),
        '/' => Some((0x38, false)),
        '?' => Some((0x38, true)),
        '!' => Some((0x1E, true)),
        '@' => Some((0x1F, true)),
        '#' => Some((0x20, true)),
        '$' => Some((0x21, true)),
        '%' => Some((0x22, true)),
        '^' => Some((0x23, true)),
        '&' => Some((0x24, true)),
        '*' => Some((0x25, true)),
        '(' => Some((0x26, true)),
        ')' => Some((0x27, true)),
        _ => None,
    }
}

#[cfg(target_os = "macos")]
pub fn type_text_ios(udid: &str, text: &str) -> bool {
    let Ok(c) = CString::new(udid) else { return false };
    let mut sent_any = false;
    for ch in text.chars() {
        let Some((usage, shift)) = ascii_to_hid_usage(ch) else {
            return false;
        };
        if unsafe { tx_sim_ios_key(c.as_ptr(), usage, if shift { 1 } else { 0 }) } != 0 {
            return false;
        }
        sent_any = true;
    }
    sent_any || text.is_empty()
}

#[cfg(not(target_os = "macos"))]
pub fn type_text_ios(_udid: &str, _text: &str) -> bool {
    false
}

#[cfg(target_os = "macos")]
pub fn rgba_to_jpeg(rgba: &[u8], width: u32, height: u32, max_width: u32, quality: f32) -> Option<Vec<u8>> {
    let expected = (width as usize).checked_mul(height as usize)?.checked_mul(4)?;
    if rgba.len() < expected {
        return None;
    }
    let mut buf: *mut u8 = std::ptr::null_mut();
    let mut len: usize = 0;
    let rc = unsafe {
        tx_sim_rgba_to_jpeg(rgba.as_ptr(), width, height, max_width, quality, &mut buf, &mut len)
    };
    if rc == 0 && !buf.is_null() && len > 0 {
        let out = unsafe {
            let slice = std::slice::from_raw_parts(buf, len);
            let v = slice.to_vec();
            tx_sim_free_buf(buf);
            v
        };
        return Some(out);
    }
    if !buf.is_null() {
        unsafe { tx_sim_free_buf(buf) };
    }
    None
}

#[cfg(not(target_os = "macos"))]
pub fn rgba_to_jpeg(_rgba: &[u8], _width: u32, _height: u32, _max_width: u32, _quality: f32) -> Option<Vec<u8>> {
    None
}
