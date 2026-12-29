//! Native Win32 modal dialogs for entering secrets and confirming uploads
//! outside the webview.
//!
//! Uses `DialogBoxIndirectParamW` with an in-memory `DLGTEMPLATEEX` so no
//! secret ever passes through WebView2 or JavaScript memory. Edit control
//! buffers are explicitly cleared and UTF-16 scratch buffers are zeroized on
//! every exit path (Validate, Cancel, Escape, or window close).

use windows_sys::Win32::Foundation::{HWND, LPARAM, WPARAM};
use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
use windows_sys::Win32::UI::WindowsAndMessaging::{
    DialogBoxIndirectParamW, EndDialog, GetDlgItem, GetForegroundWindow, GetWindowLongPtrW,
    GetWindowTextLengthW, GetWindowTextW, GetWindowThreadProcessId, SendMessageW,
    SetForegroundWindow, SetWindowLongPtrW, SetWindowTextW, BS_DEFPUSHBUTTON, BS_PUSHBUTTON,
    DLGTEMPLATE, DS_CENTER, DS_MODALFRAME, DS_SETFONT, ES_AUTOHSCROLL, ES_PASSWORD, GWLP_USERDATA,
    IDCANCEL, IDOK, WM_CLOSE, WM_COMMAND, WM_INITDIALOG, WS_BORDER,
    WS_CAPTION, WS_CHILD, WS_EX_CLIENTEDGE, WS_POPUP, WS_SYSMENU, WS_TABSTOP, WS_VISIBLE,
};
use zeroize::Zeroizing;

/// Result of a native Windows field prompt.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum DialogPromptError {
    Cancelled,
    Empty,
    Unavailable,
}

const ID_STATIC: u32 = 1001;
const ID_EDIT: u32 = 1002;

const CLASS_BUTTON: u16 = 0x0080;
const CLASS_EDIT: u16 = 0x0081;
const CLASS_STATIC: u16 = 0x0082;

const EM_EMPTYUNDOBUFFER: u32 = 0x00CD;
const EM_SETLIMITTEXT: u32 = 0x00C5;
const EM_SETCUEBANNER: u32 = 0x1501;
const SS_LEFT: u32 = 0x0000;
const SS_NOPREFIX: u32 = 0x0080;

const DIALOG_WIDTH_DLU: i16 = 290;
const MARGIN_DLU: i16 = 12;
const CONTENT_WIDTH_DLU: i16 = DIALOG_WIDTH_DLU - MARGIN_DLU * 2;
const EDIT_HEIGHT_DLU: i16 = 14;
const BUTTON_HEIGHT_DLU: i16 = 15;
const BUTTON_GAP_DLU: i16 = 6;
const STANDARD_BUTTON_WIDTH_DLU: i16 = 56;
const MAX_INPUT_CHARS: usize = 16 * 1024;

// Link user32 SetFocus via extern "system" (Win32_UI_Input_KeyboardAndMouse is
// not enabled in Cargo.toml, and SetFocus lives in user32.dll alongside the
// rest of Win32_UI_WindowsAndMessaging).
#[link(name = "user32")]
extern "system" {
    fn SetFocus(hwnd: HWND) -> HWND;
}

/// Convert `\n` to `\r\n` without doubling existing `\r\n`, and strip interior
/// NULs and `0xFFFF` (the dialog template ordinal sentinel) so the template is
/// always well-formed.
fn sanitize_multiline(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len() + 16);
    let mut prev_cr = false;
    for ch in raw.chars() {
        if ch == '\0' || ch == '\u{FFFF}' {
            continue;
        }
        if ch == '\n' {
            if !prev_cr {
                out.push('\r');
            }
            out.push('\n');
            prev_cr = false;
        } else {
            prev_cr = ch == '\r';
            out.push(ch);
        }
    }
    out
}

fn sanitize_single_line(raw: &str) -> String {
    raw.chars()
        .filter(|&ch| ch != '\0' && ch != '\u{FFFF}' && ch != '\r' && ch != '\n')
        .collect()
}

fn encode_utf16_nul(text: &str) -> Vec<u16> {
    text.encode_utf16().chain(std::iter::once(0)).collect()
}

/// Conservative height in dialog units (DLUs) for wrapped static text inside
/// `CONTENT_WIDTH_DLU` at 9pt Segoe UI.
fn estimate_text_height_dlu(text: &str) -> i16 {
    const CHARS_PER_LINE: usize = 54;
    let mut lines: usize = 0;
    for paragraph in text.split('\n') {
        let len = paragraph.trim_end_matches('\r').chars().count();
        lines += len.div_ceil(CHARS_PER_LINE).max(1);
    }
    let height = (lines as i32) * 10 + 10;
    height.clamp(28, 240) as i16
}

fn button_width_dlu(label: &str) -> i16 {
    let chars = label.chars().count() as i32;
    (chars * 4 + 20).clamp(STANDARD_BUTTON_WIDTH_DLU as i32, 140) as i16
}

struct TemplateBuilder {
    words: Vec<u16>,
}

impl TemplateBuilder {
    fn new(title: &str, width: i16, height: i16, item_count: u16) -> Self {
        let mut this = Self {
            words: Vec::with_capacity(256),
        };
        let style = (DS_SETFONT as u32)
            | (DS_MODALFRAME as u32)
            | (DS_CENTER as u32)
            | WS_POPUP
            | WS_CAPTION
            | WS_SYSMENU;
        // DLGTEMPLATEEX header
        this.push_u16(1); // dlgVer
        this.push_u16(0xFFFF); // signature
        this.push_u32(0); // helpID
        this.push_u32(0); // exStyle
        this.push_u32(style);
        this.push_u16(item_count);
        this.push_i16(0); // x
        this.push_i16(0); // y
        this.push_i16(width);
        this.push_i16(height);
        this.push_u16(0); // menu (none)
        this.push_u16(0); // windowClass (standard dialog)
        this.push_utf16_nul(&sanitize_single_line(title));
        // Font (because DS_SETFONT is set)
        this.push_u16(9); // pointsize
        this.push_u16(400); // weight (FW_NORMAL)
        this.push_u16(0x0100); // italic=0 (low byte), charset=DEFAULT_CHARSET=1 (high byte)
        this.push_utf16_nul("Segoe UI");
        this
    }

    fn push_u16(&mut self, value: u16) {
        self.words.push(value);
    }

    fn push_i16(&mut self, value: i16) {
        self.words.push(value as u16);
    }

    fn push_u32(&mut self, value: u32) {
        self.words.push((value & 0xFFFF) as u16);
        self.words.push((value >> 16) as u16);
    }

    fn push_utf16_nul(&mut self, text: &str) {
        self.words.extend(text.encode_utf16());
        self.words.push(0);
    }

    fn align_dword(&mut self) {
        if !self.words.len().is_multiple_of(2) {
            self.words.push(0);
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn push_item(
        &mut self,
        id: u32,
        class_atom: u16,
        style: u32,
        ex_style: u32,
        x: i16,
        y: i16,
        cx: i16,
        cy: i16,
        text: &str,
    ) {
        self.align_dword();
        self.push_u32(0); // helpID
        self.push_u32(ex_style);
        self.push_u32(style);
        self.push_i16(x);
        self.push_i16(y);
        self.push_i16(cx);
        self.push_i16(cy);
        self.push_u32(id);
        self.push_u16(0xFFFF); // predefined atom marker
        self.push_u16(class_atom);
        self.push_utf16_nul(text);
        self.push_u16(0); // extraCount
    }

    fn finish(mut self) -> Vec<u16> {
        self.align_dword();
        self.words
    }
}

fn build_field_prompt_template(title: &str, text: &str, secure: bool) -> Vec<u16> {
    let body = sanitize_multiline(text);
    let text_h = estimate_text_height_dlu(&body);
    let edit_y = MARGIN_DLU + text_h + 6;
    let btn_y = edit_y + EDIT_HEIGHT_DLU + 12;
    let total_h = btn_y + BUTTON_HEIGHT_DLU + MARGIN_DLU;

    let cancel_x = DIALOG_WIDTH_DLU - MARGIN_DLU - STANDARD_BUTTON_WIDTH_DLU;
    let ok_x = cancel_x - BUTTON_GAP_DLU - STANDARD_BUTTON_WIDTH_DLU;

    let mut edit_style =
        WS_CHILD | WS_VISIBLE | WS_BORDER | WS_TABSTOP | (ES_AUTOHSCROLL as u32);
    if secure {
        edit_style |= ES_PASSWORD as u32;
    }

    let mut builder = TemplateBuilder::new(title, DIALOG_WIDTH_DLU, total_h, 4);
    builder.push_item(
        ID_STATIC,
        CLASS_STATIC,
        WS_CHILD | WS_VISIBLE | SS_LEFT | SS_NOPREFIX,
        0,
        MARGIN_DLU,
        MARGIN_DLU,
        CONTENT_WIDTH_DLU,
        text_h,
        &body,
    );
    builder.push_item(
        ID_EDIT,
        CLASS_EDIT,
        edit_style,
        WS_EX_CLIENTEDGE,
        MARGIN_DLU,
        edit_y,
        CONTENT_WIDTH_DLU,
        EDIT_HEIGHT_DLU,
        "",
    );
    builder.push_item(
        IDOK as u32,
        CLASS_BUTTON,
        WS_CHILD | WS_VISIBLE | WS_TABSTOP | (BS_DEFPUSHBUTTON as u32),
        0,
        ok_x,
        btn_y,
        STANDARD_BUTTON_WIDTH_DLU,
        BUTTON_HEIGHT_DLU,
        "Validate",
    );
    builder.push_item(
        IDCANCEL as u32,
        CLASS_BUTTON,
        WS_CHILD | WS_VISIBLE | WS_TABSTOP | (BS_PUSHBUTTON as u32),
        0,
        cancel_x,
        btn_y,
        STANDARD_BUTTON_WIDTH_DLU,
        BUTTON_HEIGHT_DLU,
        "Cancel",
    );
    builder.finish()
}

fn build_confirm_template(title: &str, text: &str, confirm: &str) -> Vec<u16> {
    let body = sanitize_multiline(text);
    let confirm_label = sanitize_single_line(confirm);
    let text_h = estimate_text_height_dlu(&body);
    let btn_y = MARGIN_DLU + text_h + 12;
    let total_h = btn_y + BUTTON_HEIGHT_DLU + MARGIN_DLU;

    let confirm_w = button_width_dlu(&confirm_label);
    let cancel_x = DIALOG_WIDTH_DLU - MARGIN_DLU - STANDARD_BUTTON_WIDTH_DLU;
    let confirm_x = cancel_x - BUTTON_GAP_DLU - confirm_w;

    // Cancel is the default button so pressing Enter never uploads or confirms
    // anything by accident (matching macOS `native_confirm`).
    let mut builder = TemplateBuilder::new(title, DIALOG_WIDTH_DLU, total_h, 3);
    builder.push_item(
        ID_STATIC,
        CLASS_STATIC,
        WS_CHILD | WS_VISIBLE | SS_LEFT | SS_NOPREFIX,
        0,
        MARGIN_DLU,
        MARGIN_DLU,
        CONTENT_WIDTH_DLU,
        text_h,
        &body,
    );
    builder.push_item(
        IDOK as u32,
        CLASS_BUTTON,
        WS_CHILD | WS_VISIBLE | WS_TABSTOP | (BS_PUSHBUTTON as u32),
        0,
        confirm_x,
        btn_y,
        confirm_w,
        BUTTON_HEIGHT_DLU,
        &confirm_label,
    );
    builder.push_item(
        IDCANCEL as u32,
        CLASS_BUTTON,
        WS_CHILD | WS_VISIBLE | WS_TABSTOP | (BS_DEFPUSHBUTTON as u32),
        0,
        cancel_x,
        btn_y,
        STANDARD_BUTTON_WIDTH_DLU,
        BUTTON_HEIGHT_DLU,
        "Cancel",
    );
    builder.finish()
}

struct PromptState {
    placeholder: Vec<u16>,
    value: Option<Zeroizing<String>>,
}

unsafe fn wipe_edit_control(hwnd: HWND) {
    let edit = GetDlgItem(hwnd, ID_EDIT as i32);
    if !edit.is_null() {
        static EMPTY: [u16; 1] = [0];
        SetWindowTextW(edit, EMPTY.as_ptr());
        SendMessageW(edit, EM_EMPTYUNDOBUFFER, 0, 0);
    }
}

unsafe extern "system" fn field_prompt_proc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> isize {
    match msg {
        WM_INITDIALOG => {
            SetWindowLongPtrW(hwnd, GWLP_USERDATA, lparam);
            let edit = GetDlgItem(hwnd, ID_EDIT as i32);
            if !edit.is_null() {
                SendMessageW(edit, EM_SETLIMITTEXT, MAX_INPUT_CHARS, 0);
                let state = lparam as *const PromptState;
                if !state.is_null() {
                    SendMessageW(
                        edit,
                        EM_SETCUEBANNER,
                        1,
                        (*state).placeholder.as_ptr() as isize,
                    );
                }
                SetForegroundWindow(hwnd);
                SetFocus(edit);
            }
            0 // FALSE: we explicitly set focus to the edit control.
        }
        WM_COMMAND => {
            let control_id = (wparam & 0xFFFF) as i32;
            if control_id == IDOK {
                let edit = GetDlgItem(hwnd, ID_EDIT as i32);
                let state = GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *mut PromptState;
                if !edit.is_null() && !state.is_null() {
                    let len = GetWindowTextLengthW(edit);
                    if len > 0 {
                        let mut buf = Zeroizing::new(vec![0u16; (len as usize) + 1]);
                        let copied = GetWindowTextW(edit, buf.as_mut_ptr(), buf.len() as i32);
                        let slice = &buf[..(copied.max(0) as usize).min(buf.len())];
                        (*state).value = Some(Zeroizing::new(String::from_utf16_lossy(slice)));
                    } else {
                        (*state).value = Some(Zeroizing::new(String::new()));
                    }
                }
                wipe_edit_control(hwnd);
                EndDialog(hwnd, IDOK as isize);
                1
            } else if control_id == IDCANCEL {
                wipe_edit_control(hwnd);
                EndDialog(hwnd, IDCANCEL as isize);
                1
            } else {
                0
            }
        }
        WM_CLOSE => {
            wipe_edit_control(hwnd);
            EndDialog(hwnd, IDCANCEL as isize);
            1
        }
        _ => 0,
    }
}

unsafe extern "system" fn confirm_proc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    _lparam: LPARAM,
) -> isize {
    match msg {
        WM_INITDIALOG => {
            SetForegroundWindow(hwnd);
            let cancel = GetDlgItem(hwnd, IDCANCEL);
            if !cancel.is_null() {
                SetFocus(cancel);
            }
            0 // FALSE: keep focus on Cancel so Enter never confirms.
        }
        WM_COMMAND => {
            let control_id = (wparam & 0xFFFF) as i32;
            if control_id == IDOK {
                EndDialog(hwnd, IDOK as isize);
                1
            } else if control_id == IDCANCEL {
                EndDialog(hwnd, IDCANCEL as isize);
                1
            } else {
                0
            }
        }
        WM_CLOSE => {
            EndDialog(hwnd, IDCANCEL as isize);
            1
        }
        _ => 0,
    }
}

/// Return the foreground window only when it belongs to this TerminalX process
/// so the modal dialog stays owned by and centered over our own window.
fn active_app_window() -> HWND {
    unsafe {
        let fg = GetForegroundWindow();
        if fg.is_null() {
            return std::ptr::null_mut();
        }
        let mut pid: u32 = 0;
        GetWindowThreadProcessId(fg, &mut pid);
        if pid == std::process::id() {
            fg
        } else {
            std::ptr::null_mut()
        }
    }
}

/// Show a native Win32 modal dialog with a single input field (masked when
/// `secure` is true). Must be called on the UI thread.
pub(crate) fn field_prompt(
    title: &str,
    text: &str,
    placeholder: &str,
    secure: bool,
) -> Result<Zeroizing<String>, DialogPromptError> {
    let template = build_field_prompt_template(title, text, secure);
    let mut state = PromptState {
        placeholder: encode_utf16_nul(&sanitize_single_line(placeholder)),
        value: None,
    };
    let result = unsafe {
        let hinstance = GetModuleHandleW(std::ptr::null());
        DialogBoxIndirectParamW(
            hinstance,
            template.as_ptr() as *const DLGTEMPLATE,
            active_app_window(),
            Some(field_prompt_proc),
            (&mut state as *mut PromptState) as LPARAM,
        )
    };
    if result == -1 {
        return Err(DialogPromptError::Unavailable);
    }
    if result != IDOK as isize {
        return Err(DialogPromptError::Cancelled);
    }
    let value = state.value.take().ok_or(DialogPromptError::Empty)?;
    if value.trim().is_empty() {
        return Err(DialogPromptError::Empty);
    }
    Ok(value)
}

/// Show a native Win32 confirmation dialog whose default button is Cancel.
/// Must be called on the UI thread.
pub(crate) fn native_confirm(title: &str, text: &str, confirm: &str) -> Option<bool> {
    let template = build_confirm_template(title, text, confirm);
    let result = unsafe {
        let hinstance = GetModuleHandleW(std::ptr::null());
        DialogBoxIndirectParamW(
            hinstance,
            template.as_ptr() as *const DLGTEMPLATE,
            active_app_window(),
            Some(confirm_proc),
            0,
        )
    };
    if result == -1 {
        None
    } else {
        Some(result == IDOK as isize)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn read_u32(words: &[u16], idx: usize) -> u32 {
        (words[idx] as u32) | ((words[idx + 1] as u32) << 16)
    }

    fn skip_utf16_nul(words: &[u16], mut idx: usize) -> usize {
        while words[idx] != 0 {
            idx += 1;
        }
        idx + 1
    }

    fn parse_items(template: &[u16]) -> Vec<(u32, u16, u32)> {
        assert_eq!(template[0], 1, "DLGTEMPLATEEX dlgVer");
        assert_eq!(template[1], 0xFFFF, "DLGTEMPLATEEX signature");
        let item_count = template[8] as usize;
        // Skip header fields up to menu(13), class(14), title(15..)
        let mut idx = 13;
        idx += 1; // menu = 0
        idx += 1; // windowClass = 0
        idx = skip_utf16_nul(template, idx); // title
        // DS_SETFONT block: pointsize, weight, italic+charset, typeface
        idx += 3;
        idx = skip_utf16_nul(template, idx);

        let mut items = Vec::with_capacity(item_count);
        for _ in 0..item_count {
            if idx % 2 != 0 {
                idx += 1;
            }
            let style = read_u32(template, idx + 4);
            let id = read_u32(template, idx + 10);
            assert_eq!(template[idx + 12], 0xFFFF, "predefined class atom marker");
            let class_atom = template[idx + 13];
            let after_text = skip_utf16_nul(template, idx + 14);
            assert_eq!(template[after_text], 0, "extraCount is 0");
            idx = after_text + 1;
            items.push((id, class_atom, style));
        }
        items
    }

    #[test]
    fn field_prompt_template_masks_secret_only_when_secure() {
        let secret_tpl = build_field_prompt_template("Log in with Claude", "Paste code\nLine 2", true);
        let secret_items = parse_items(&secret_tpl);
        assert_eq!(secret_items.len(), 4);
        assert_eq!(secret_items[0].1, CLASS_STATIC);
        assert_ne!(secret_items[0].2 & SS_NOPREFIX, 0);
        assert_eq!(secret_items[1].1, CLASS_EDIT);
        assert_ne!(secret_items[1].2 & (ES_PASSWORD as u32), 0);
        assert_eq!(secret_items[2].0, IDOK as u32);
        assert_ne!(secret_items[2].2 & (BS_DEFPUSHBUTTON as u32), 0);
        assert_eq!(secret_items[3].0, IDCANCEL as u32);

        let plain_tpl = build_field_prompt_template("Provider", "Account ID", false);
        let plain_items = parse_items(&plain_tpl);
        assert_eq!(plain_items[1].1, CLASS_EDIT);
        assert_eq!(plain_items[1].2 & (ES_PASSWORD as u32), 0);
    }

    #[test]
    fn confirm_template_makes_cancel_the_default_button() {
        let tpl = build_confirm_template("Lend sign-in?", "Line 1\n\nLine 2", "Upload access token");
        let items = parse_items(&tpl);
        assert_eq!(items.len(), 3);
        let confirm_item = items.iter().find(|(id, _, _)| *id == IDOK as u32).unwrap();
        let cancel_item = items.iter().find(|(id, _, _)| *id == IDCANCEL as u32).unwrap();
        assert_eq!(confirm_item.2 & (BS_DEFPUSHBUTTON as u32), 0, "confirm must not be default");
        assert_ne!(cancel_item.2 & (BS_DEFPUSHBUTTON as u32), 0, "cancel must be default");
    }

    #[test]
    fn sanitize_multiline_normalizes_newlines_and_strips_sentinels() {
        assert_eq!(sanitize_multiline("a\nb\r\nc\0d\u{FFFF}e"), "a\r\nb\r\ncde");
    }

    #[test]
    fn height_estimation_grows_for_long_confirmations() {
        let short = estimate_text_height_dlu("Enter key.");
        let long = estimate_text_height_dlu("Organization: Personal\nAccount: user@example.com\n\nTerminalX will upload this sign-in's short-lived access token to the account service.\n\nTo end it sooner, disconnect it in Settings.");
        assert!(long > short);
        assert!(long <= 240);
    }
}
