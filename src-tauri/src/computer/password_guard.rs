//! Two-phase password-field and secure-input read blocking for Computer Use.
//!
//! - **Phase 1 (Pre-read / accessibility inspection)**: detects secure fields
//!   (`AXSecureTextField`, `role == "password"`, `subrole == "AXSecureTextField"`,
//!   `autocomplete=current-password` / `new-password` / `one-time-code`, or
//!   sensitive input labels like password / passcode / pin / secret) and refuses
//!   reading their `AXValue` / text contents, returning `[REDACTED:secure-field]`
//!   or `secure_field_blocked`.
//! - **Phase 2 (Post-read / output sanitization)**: recursively scans every
//!   accessibility snapshot or action result returned by a platform provider
//!   and scrubs any exposed value attached to a secure-role node before the
//!   payload ever reaches an agent.

use serde_json::Value;

use super::ComputerError;

/// Canonical placeholder replacing any secure-field value.
pub const REDACTED_SECURE_FIELD: &str = "[REDACTED:secure-field]";
/// Error code returned when a caller explicitly attempts to read a secure field.
pub const SECURE_FIELD_BLOCKED_CODE: &str = "secure_field_blocked";

const SECURE_ROLES: &[&str] = &[
    "axsecuretextfield",
    "securetextfield",
    "password",
    "passwordfield",
    "passwordtext",
    "axpasswordfield",
    "secureinput",
];

const SECURE_AUTOCOMPLETE_VALUES: &[&str] = &[
    "current-password",
    "new-password",
    "one-time-code",
    "cc-csc",
    "cc-number",
];

const TEXT_INPUT_ROLES: &[&str] = &[
    "axtextfield",
    "axtextarea",
    "axcombobox",
    "axsearchfield",
    "textfield",
    "textarea",
    "textbox",
    "input",
    "edit",
    "entry",
    "text",
];

/// Exact token matches (split on non-alphanumeric separators) that mark an
/// input field's label/placeholder/identifier as carrying a secret credential.
const SENSITIVE_FIELD_TOKENS: &[&str] = &[
    "password",
    "passwd",
    "passphrase",
    "passcode",
    "pin",
    "pincode",
    "secret",
    "totp",
    "otp",
    "2fa",
    "cvv",
    "cvc",
    "ssn",
];

/// Multi-word sensitive label phrases checked on input-like elements.
const SENSITIVE_FIELD_PHRASES: &[&str] = &[
    "api key",
    "api token",
    "access token",
    "auth token",
    "bearer token",
    "private key",
    "recovery key",
    "recovery code",
    "verification code",
    "security code",
    "master key",
];

/// Value-bearing property names (matched case-insensitively) scrubbed directly
/// on any secure node during Phase 2 post-read sanitization.
const VALUE_FIELDS_LOWER: &[&str] = &[
    "value",
    "axvalue",
    "text",
    "selectedtext",
    "axselectedtext",
    "rawvalue",
    "displayvalue",
    "content",
    "valuedescription",
    "axvaluedescription",
    "stringvalue",
    "axstringvalue",
    "attributedstring",
    "axattributedstring",
    "attributedtext",
    "innertext",
    "textcontent",
    "defaultvalue",
];

/// Additional value-bearing property names (matched case-insensitively) scrubbed
/// inside attribute containers (`attributes`, `domAttributes`, `axAttributes`,
/// `meta`) belonging to a secure node.
const CONTAINER_EXTRA_VALUE_FIELDS_LOWER: &[&str] = &[
    "title",
    "axtitle",
    "description",
    "axdescription",
    "help",
    "axhelp",
    "placeholdervalue",
    "axplaceholdervalue",
];

/// Attribute container keys on accessibility/DOM nodes that must inherit secure
/// sanitization context when attached to a secure node.
const ATTR_CONTAINER_KEYS: &[&str] = &["attributes", "domAttributes", "axAttributes", "meta"];

/// Summary of Phase 2 sanitization applied to a provider payload.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct SanitizationReport {
    pub secure_nodes_seen: usize,
    pub redacted_fields: usize,
}

#[inline]
fn trimmed_non_empty(value: &Value) -> Option<&str> {
    value.as_str().map(str::trim).filter(|s| !s.is_empty())
}

#[inline]
fn is_secure_role(val: &str) -> bool {
    SECURE_ROLES
        .iter()
        .any(|role| val.eq_ignore_ascii_case(role))
}

#[inline]
fn is_text_input_role(val: &str) -> bool {
    TEXT_INPUT_ROLES
        .iter()
        .any(|role| val.eq_ignore_ascii_case(role))
}

#[inline]
fn has_secure_autocomplete(val: &str) -> bool {
    val.split_whitespace().any(|word| {
        SECURE_AUTOCOMPLETE_VALUES
            .iter()
            .any(|token| word.eq_ignore_ascii_case(token))
    })
}

#[inline]
fn contains_ascii_case_insensitive(haystack: &str, needle_lower: &str) -> bool {
    let h = haystack.as_bytes();
    let n = needle_lower.as_bytes();
    if n.is_empty() {
        return true;
    }
    if n.len() > h.len() {
        return false;
    }
    let first = n[0];
    let limit = h.len() - n.len();
    for i in 0..=limit {
        if h[i].to_ascii_lowercase() == first
            && h[i + 1..i + n.len()]
                .iter()
                .zip(&n[1..])
                .all(|(a, b)| a.to_ascii_lowercase() == *b)
        {
            return true;
        }
    }
    false
}

fn label_looks_sensitive(text: &str) -> bool {
    if text.as_bytes().contains(&b' ')
        && SENSITIVE_FIELD_PHRASES
            .iter()
            .any(|phrase| contains_ascii_case_insensitive(text, phrase))
    {
        return true;
    }
    for part in text.split(|c: char| !c.is_ascii_alphanumeric()) {
        if !part.is_empty()
            && SENSITIVE_FIELD_TOKENS
                .iter()
                .any(|token| part.eq_ignore_ascii_case(token))
        {
            return true;
        }
    }
    false
}

/// Single-pass zero-allocation scanner for a single JSON map.
///
/// Returns `true` immediately when an unconditional secure signal (boolean
/// secure flag, secure role/subrole/type, or secure autocomplete token) is
/// found. Otherwise records whether the map marks the node as input-like,
/// collects candidate label strings into a stack buffer (avoiding scanning
/// labels on the ~90% of nodes that are not input-like), and optionally
/// records present `ATTR_CONTAINER_KEYS` submaps without extra `BTreeMap`
/// lookups.
type AttrContainerSlots<'a, 'b> = (&'b mut [Option<&'a serde_json::Map<String, Value>>; 4], &'b mut usize);

fn scan_map_for_secure_signals<'a>(
    obj: &'a serde_json::Map<String, Value>,
    is_input_like: &mut bool,
    labels: &mut [&'a str; 16],
    label_count: &mut usize,
    mut containers: Option<AttrContainerSlots<'a, '_>>,
    has_nested: Option<&mut bool>,
) -> bool {
    let mut saw_nested = false;
    for (k, v) in obj.iter() {
        if matches!(v, Value::Object(_) | Value::Array(_)) {
            saw_nested = true;
        }
        let bytes = k.as_bytes();
        let Some(&first) = bytes.first() else {
            continue;
        };
        // Fast 1-byte dispatch skips non-matching keys (x, y, width, height,
        // bounds, focused, value, children, elements, index, ...) immediately.
        match first {
            b'r' if k == "role" => {
                if let Some(s) = trimmed_non_empty(v) {
                    if is_secure_role(s) {
                        return true;
                    }
                    if !*is_input_like && is_text_input_role(s) {
                        *is_input_like = true;
                    }
                }
            }
            b'a' => match k.as_str() {
                "axRole" => {
                    if let Some(s) = trimmed_non_empty(v) {
                        if is_secure_role(s) {
                            return true;
                        }
                        if !*is_input_like && is_text_input_role(s) {
                            *is_input_like = true;
                        }
                    }
                }
                "axSubrole" => {
                    if let Some(s) = trimmed_non_empty(v) {
                        if is_secure_role(s) {
                            return true;
                        }
                    }
                }
                "autocomplete" | "autoComplete" => {
                    if let Some(s) = trimmed_non_empty(v) {
                        if has_secure_autocomplete(s) {
                            return true;
                        }
                    }
                }
                "ariaLabel" => {
                    if let Some(s) = trimmed_non_empty(v) {
                        if *label_count < labels.len() {
                            labels[*label_count] = s;
                            *label_count += 1;
                        } else if *is_input_like && label_looks_sensitive(s) {
                            return true;
                        }
                    }
                }
                "attributes" | "axAttributes" => {
                    if let Some((slots, count)) = containers.as_mut() {
                        if let Some(submap) = v.as_object() {
                            if **count < slots.len() {
                                slots[**count] = Some(submap);
                                **count += 1;
                            }
                        }
                    }
                }
                _ => {}
            },
            b'A' => match k.as_str() {
                "AXRole" => {
                    if let Some(s) = trimmed_non_empty(v) {
                        if is_secure_role(s) {
                            return true;
                        }
                        if !*is_input_like && is_text_input_role(s) {
                            *is_input_like = true;
                        }
                    }
                }
                "AXSubrole" => {
                    if let Some(s) = trimmed_non_empty(v) {
                        if is_secure_role(s) {
                            return true;
                        }
                    }
                }
                "AXPlaceholderValue" => {
                    if let Some(s) = trimmed_non_empty(v) {
                        if *label_count < labels.len() {
                            labels[*label_count] = s;
                            *label_count += 1;
                        } else if *is_input_like && label_looks_sensitive(s) {
                            return true;
                        }
                    }
                }
                _ => {}
            },
            b'i' => match k.as_str() {
                "isSecure" | "isPassword" => {
                    if v.as_bool() == Some(true) {
                        return true;
                    }
                }
                "inputType" => {
                    if let Some(s) = trimmed_non_empty(v) {
                        if is_secure_role(s) {
                            return true;
                        }
                    }
                }
                "isEditable" => {
                    if v.as_bool() == Some(true) {
                        *is_input_like = true;
                    }
                }
                "identifier" => {
                    if let Some(s) = trimmed_non_empty(v) {
                        if *label_count < labels.len() {
                            labels[*label_count] = s;
                            *label_count += 1;
                        } else if *is_input_like && label_looks_sensitive(s) {
                            return true;
                        }
                    }
                }
                _ => {}
            },
            b's' => match k.as_str() {
                "secure" => {
                    if v.as_bool() == Some(true) {
                        return true;
                    }
                }
                "subrole" => {
                    if let Some(s) = trimmed_non_empty(v) {
                        if is_secure_role(s) {
                            return true;
                        }
                    }
                }
                "settable" if v.as_bool() == Some(true) => {
                    *is_input_like = true;
                }
                _ => {}
            },
            b'p' => match k.as_str() {
                "protected" => {
                    if v.as_bool() == Some(true) {
                        return true;
                    }
                }
                "placeholder" | "placeholderValue" => {
                    if let Some(s) = trimmed_non_empty(v) {
                        if *label_count < labels.len() {
                            labels[*label_count] = s;
                            *label_count += 1;
                        } else if *is_input_like && label_looks_sensitive(s) {
                            return true;
                        }
                    }
                }
                _ => {}
            },
            b't' => match k.as_str() {
                "type" => {
                    if let Some(s) = trimmed_non_empty(v) {
                        if is_secure_role(s) {
                            return true;
                        }
                    }
                }
                "tagName" | "tag" => {
                    if !*is_input_like {
                        if let Some(s) = trimmed_non_empty(v) {
                            if is_text_input_role(s) {
                                *is_input_like = true;
                            }
                        }
                    }
                }
                "title" => {
                    if let Some(s) = trimmed_non_empty(v) {
                        if *label_count < labels.len() {
                            labels[*label_count] = s;
                            *label_count += 1;
                        } else if *is_input_like && label_looks_sensitive(s) {
                            return true;
                        }
                    }
                }
                _ => {}
            },
            b'd' => match k.as_str() {
                "description" | "domId" => {
                    if let Some(s) = trimmed_non_empty(v) {
                        if *label_count < labels.len() {
                            labels[*label_count] = s;
                            *label_count += 1;
                        } else if *is_input_like && label_looks_sensitive(s) {
                            return true;
                        }
                    }
                }
                "domAttributes" => {
                    if let Some((slots, count)) = containers.as_mut() {
                        if let Some(submap) = v.as_object() {
                            if **count < slots.len() {
                                slots[**count] = Some(submap);
                                **count += 1;
                            }
                        }
                    }
                }
                _ => {}
            },
            b'c' if k == "controlType" => {
                if !*is_input_like {
                    if let Some(s) = trimmed_non_empty(v) {
                        if is_text_input_role(s) {
                            *is_input_like = true;
                        }
                    }
                }
            }
            b'e' if k == "editable" => {
                if v.as_bool() == Some(true) {
                    *is_input_like = true;
                }
            }
            b'l' if k == "label" => {
                if let Some(s) = trimmed_non_empty(v) {
                    if *label_count < labels.len() {
                        labels[*label_count] = s;
                        *label_count += 1;
                    } else if *is_input_like && label_looks_sensitive(s) {
                        return true;
                    }
                }
            }
            b'n' if k == "name" => {
                if let Some(s) = trimmed_non_empty(v) {
                    if *label_count < labels.len() {
                        labels[*label_count] = s;
                        *label_count += 1;
                    } else if *is_input_like && label_looks_sensitive(s) {
                        return true;
                    }
                }
            }
            b'h' if k == "help" => {
                if let Some(s) = trimmed_non_empty(v) {
                    if *label_count < labels.len() {
                        labels[*label_count] = s;
                        *label_count += 1;
                    } else if *is_input_like && label_looks_sensitive(s) {
                        return true;
                    }
                }
            }
            b'm' if k == "meta" => {
                if let Some((slots, count)) = containers.as_mut() {
                    if let Some(submap) = v.as_object() {
                        if **count < slots.len() {
                            slots[**count] = Some(submap);
                            **count += 1;
                        }
                    }
                }
            }
            _ => {}
        }
    }
    if let Some(flag) = has_nested {
        *flag = saw_nested;
    }
    false
}

fn inspect_map_for_secure_field(obj: &serde_json::Map<String, Value>) -> (bool, bool) {
    let mut is_input_like = false;
    let mut labels = [""; 16];
    let mut label_count = 0usize;
    let mut containers: [Option<&serde_json::Map<String, Value>>; 4] = [None; 4];
    let mut container_count = 0usize;
    let mut has_nested = false;

    if scan_map_for_secure_signals(
        obj,
        &mut is_input_like,
        &mut labels,
        &mut label_count,
        Some((&mut containers, &mut container_count)),
        Some(&mut has_nested),
    ) {
        return (true, true);
    }

    if is_input_like {
        for &label in &labels[..label_count] {
            if label_looks_sensitive(label) {
                return (true, has_nested);
            }
        }
    }

    if container_count > 0 {
        let mut container_labels = [""; 16];
        let mut container_label_count = 0usize;
        let was_input_like = is_input_like;
        for slot in &containers[..container_count] {
            let Some(submap) = *slot else {
                continue;
            };
            if scan_map_for_secure_signals(
                submap,
                &mut is_input_like,
                &mut container_labels,
                &mut container_label_count,
                None,
                None,
            ) {
                return (true, has_nested);
            }
        }
        if is_input_like {
            if !was_input_like {
                for &label in &labels[..label_count] {
                    if label_looks_sensitive(label) {
                        return (true, has_nested);
                    }
                }
            }
            for &label in &container_labels[..container_label_count] {
                if label_looks_sensitive(label) {
                    return (true, has_nested);
                }
            }
        }
    }

    (false, has_nested)
}

fn is_secure_field_node_map(obj: &serde_json::Map<String, Value>) -> bool {
    inspect_map_for_secure_field(obj).0
}

/// Phase 1 detector: returns `true` when an accessibility or DOM node object
/// represents a password / secure input field whose value must never be read.
pub fn is_secure_field_node(node: &Value) -> bool {
    node.as_object().is_some_and(is_secure_field_node_map)
}

/// Phase 1 pre-read gate for a single accessibility node.
///
/// Refuses reading `AXValue` / text from a secure field, returning
/// `Err(secure_field_blocked)`. For non-secure nodes, returns the node's
/// readable value (if any).
pub fn read_node_value_checked(node: &Value) -> Result<Option<String>, ComputerError> {
    if is_secure_field_node(node) {
        return Err(ComputerError::new(
            SECURE_FIELD_BLOCKED_CODE,
            format!(
                "Refused reading value from a secure/password field ({REDACTED_SECURE_FIELD})."
            ),
        ));
    }
    let Some(obj) = node.as_object() else {
        return Ok(None);
    };
    for key in ["value", "axValue", "AXValue", "text"] {
        if let Some(val) = obj.get(key).and_then(Value::as_str) {
            return Ok(Some(val.to_string()));
        }
    }
    Ok(None)
}

/// Phase 1 helper that returns `[REDACTED:secure-field]` for secure nodes or
/// the readable text for ordinary nodes.
pub fn read_node_value_or_redact(node: &Value) -> Option<String> {
    if is_secure_field_node(node) {
        return Some(REDACTED_SECURE_FIELD.to_string());
    }
    read_node_value_checked(node).ok().flatten()
}

/// Phase 1 request-level pre-read check: if a caller passes a target node
/// descriptor marked as secure into an explicit value-read request, reject
/// before contacting any provider.
pub fn check_pre_read_params(params: &Value) -> Result<(), ComputerError> {
    for key in ["targetElement", "targetNode", "element"] {
        if let Some(node) = params.get(key) {
            if is_secure_field_node(node) {
                return Err(ComputerError::new(
                    SECURE_FIELD_BLOCKED_CODE,
                    format!(
                        "Refused reading secure field metadata/value ({REDACTED_SECURE_FIELD})."
                    ),
                ));
            }
        }
    }
    Ok(())
}

/// Phase 2 post-read output sanitizer: recursively walks `value` and scrubs
/// any value attached to a secure-role accessibility node in place, including
/// values nested inside `attributes`, `domAttributes`, `axAttributes`, and `meta`.
pub fn sanitize_snapshot(value: &mut Value) -> SanitizationReport {
    let mut report = SanitizationReport::default();
    let _ = sanitize_recursive(value, false, false, &mut report);
    report
}

#[inline]
fn should_redact_key(key: &str, slot: &Value, in_attr_container: bool) -> bool {
    if slot.is_null() {
        return false;
    }
    if VALUE_FIELDS_LOWER
        .iter()
        .any(|candidate| key.eq_ignore_ascii_case(candidate))
    {
        return true;
    }
    if in_attr_container
        && CONTAINER_EXTRA_VALUE_FIELDS_LOWER
            .iter()
            .any(|candidate| key.eq_ignore_ascii_case(candidate))
    {
        if key.eq_ignore_ascii_case("placeholdervalue")
            || key.eq_ignore_ascii_case("axplaceholdervalue")
        {
            return match slot {
                Value::String(s) => !s.trim().is_empty(),
                _ => true,
            };
        }
        return true;
    }
    false
}

#[inline]
fn is_attr_container_key(key: &str) -> bool {
    ATTR_CONTAINER_KEYS
        .iter()
        .any(|candidate| candidate.eq_ignore_ascii_case(key))
}

fn sanitize_recursive(
    value: &mut Value,
    in_secure_node: bool,
    in_attr_container: bool,
    report: &mut SanitizationReport,
) -> bool {
    match value {
        Value::Array(items) => {
            let mut scrubbed_any = false;
            for item in items {
                if matches!(item, Value::Object(_) | Value::Array(_))
                    && sanitize_recursive(item, in_secure_node, in_attr_container, report)
                {
                    scrubbed_any = true;
                }
            }
            scrubbed_any
        }
        Value::Object(map) => {
            let (node_is_secure, effective_secure, has_nested) = if in_secure_node && in_attr_container {
                (false, true, true)
            } else {
                let (detected, nested) = inspect_map_for_secure_field(map);
                (detected, in_secure_node || detected, nested)
            };
            if node_is_secure && !in_attr_container {
                report.secure_nodes_seen += 1;
            }
            // Fast path: non-secure leaf objects (e.g. bounds/frame dicts) have
            // nothing to redact and no child containers to recurse into.
            if !effective_secure && !has_nested {
                return false;
            }
            let mut scrubbed_any = false;
            for (k, child) in map.iter_mut() {
                if effective_secure && should_redact_key(k, child, in_attr_container) {
                    *child = Value::String(REDACTED_SECURE_FIELD.to_string());
                    report.redacted_fields += 1;
                    scrubbed_any = true;
                    continue;
                }
                if matches!(child, Value::Object(_) | Value::Array(_)) {
                    let is_container = effective_secure && is_attr_container_key(k);
                    let child_in_attr_container = in_attr_container || is_container;
                    let child_scrubbed =
                        sanitize_recursive(child, effective_secure, child_in_attr_container, report);
                    if child_scrubbed && is_container {
                        scrubbed_any = true;
                    }
                }
            }
            if effective_secure && scrubbed_any && !in_attr_container {
                map.insert("redacted".to_string(), Value::Bool(true));
            }
            scrubbed_any
        }
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn phase1_detects_ax_secure_roles_autocomplete_and_sensitive_labels() {
        assert!(is_secure_field_node(&json!({
            "role": "AXSecureTextField",
            "value": "hunter2"
        })));
        assert!(is_secure_field_node(&json!({
            "role": "AXTextField",
            "subrole": "AXSecureTextField",
            "value": "hunter2"
        })));
        assert!(is_secure_field_node(&json!({
            "role": "password",
            "text": "s3cr3t"
        })));
        assert!(is_secure_field_node(&json!({
            "role": "textbox",
            "attributes": { "autocomplete": "current-password" }
        })));
        assert!(is_secure_field_node(&json!({
            "role": "AXTextField",
            "label": "Enter Passcode"
        })));
        assert!(is_secure_field_node(&json!({
            "role": "textbox",
            "placeholder": "6-digit PIN"
        })));
        assert!(is_secure_field_node(&json!({
            "role": "input",
            "ariaLabel": "API Token"
        })));

        // Non-secure ordinary fields must NOT false-positive.
        assert!(!is_secure_field_node(&json!({
            "role": "AXTextField",
            "label": "Spinning wheel speed",
            "value": "42"
        })));
        assert!(!is_secure_field_node(&json!({
            "role": "AXStaticText",
            "title": "Forgot password?"
        })));
    }

    #[test]
    fn phase1_refuses_reading_secure_field_and_allows_ordinary_field() {
        let secure = json!({
            "role": "AXSecureTextField",
            "value": "top-secret-value"
        });
        let err = read_node_value_checked(&secure).unwrap_err();
        assert_eq!(err.code, SECURE_FIELD_BLOCKED_CODE);
        assert!(err.message.contains(REDACTED_SECURE_FIELD));
        assert_eq!(
            read_node_value_or_redact(&secure).as_deref(),
            Some(REDACTED_SECURE_FIELD)
        );

        let normal = json!({
            "role": "AXTextField",
            "label": "Username",
            "value": "alice"
        });
        assert_eq!(read_node_value_checked(&normal).unwrap().as_deref(), Some("alice"));
    }

    #[test]
    fn phase2_scrubs_all_nested_secure_nodes_in_snapshot() {
        let mut payload = json!({
            "snapshot": {
                "app": "Browser",
                "focusedElement": {
                    "role": "AXTextField",
                    "subrole": "AXSecureTextField",
                    "axValue": "super-secret-pw",
                    "selectedText": "super"
                },
                "elements": [
                    {
                        "index": 0,
                        "role": "AXTextField",
                        "label": "Email",
                        "value": "dev@example.com"
                    },
                    {
                        "index": 1,
                        "role": "textbox",
                        "attributes": { "autocomplete": "current-password" },
                        "value": "leaked-pw-123",
                        "text": "leaked-pw-123"
                    },
                    {
                        "index": 2,
                        "role": "AXGroup",
                        "children": [
                            {
                                "role": "AXSecureTextField",
                                "value": "nested-secret"
                            }
                        ]
                    }
                ]
            }
        });

        let report = sanitize_snapshot(&mut payload);
        assert_eq!(report.secure_nodes_seen, 3);
        assert_eq!(report.redacted_fields, 5);

        // Ordinary field untouched.
        assert_eq!(payload["snapshot"]["elements"][0]["value"], "dev@example.com");

        // All secure fields redacted.
        assert_eq!(
            payload["snapshot"]["focusedElement"]["axValue"],
            REDACTED_SECURE_FIELD
        );
        assert_eq!(
            payload["snapshot"]["focusedElement"]["selectedText"],
            REDACTED_SECURE_FIELD
        );
        assert_eq!(payload["snapshot"]["focusedElement"]["redacted"], true);
        assert_eq!(
            payload["snapshot"]["elements"][1]["value"],
            REDACTED_SECURE_FIELD
        );
        assert_eq!(
            payload["snapshot"]["elements"][1]["text"],
            REDACTED_SECURE_FIELD
        );
        assert_eq!(
            payload["snapshot"]["elements"][2]["children"][0]["value"],
            REDACTED_SECURE_FIELD
        );
    }

    #[test]
    fn phase2_propagates_secure_context_into_attribute_containers() {
        // Exact regression test for nested axAttributes on AXSecureTextField.
        let mut ax_node = json!({
            "role": "AXSecureTextField",
            "axAttributes": {
                "value": "secret",
                "AXValue": "secret2"
            }
        });
        let report = sanitize_snapshot(&mut ax_node);
        assert_eq!(report.secure_nodes_seen, 1);
        assert_eq!(report.redacted_fields, 2);
        assert_eq!(ax_node["axAttributes"]["value"], REDACTED_SECURE_FIELD);
        assert_eq!(ax_node["axAttributes"]["AXValue"], REDACTED_SECURE_FIELD);
        assert_eq!(ax_node["redacted"], true);

        // Covers attributes, domAttributes, axAttributes, and meta including nested objects.
        let mut full = json!({
            "role": "AXSecureTextField",
            "attributes": {
                "text": "leaked-text",
                "title": "leaked-title",
                "description": "leaked-desc",
                "selectedText": "leaked-sel",
                "placeholderValue": "secret-placeholder",
                "roleDescription": "secure text field"
            },
            "domAttributes": {
                "value": "dom-secret",
                "autocomplete": "current-password"
            },
            "axAttributes": {
                "AXSelectedText": "ax-sel-secret",
                "nested": {
                    "AXValue": "deep-nested-secret"
                }
            },
            "meta": {
                "axValue": "meta-secret",
                "title": "meta-title"
            }
        });
        let full_report = sanitize_snapshot(&mut full);
        assert_eq!(full_report.secure_nodes_seen, 1);
        assert_eq!(full["attributes"]["text"], REDACTED_SECURE_FIELD);
        assert_eq!(full["attributes"]["title"], REDACTED_SECURE_FIELD);
        assert_eq!(full["attributes"]["description"], REDACTED_SECURE_FIELD);
        assert_eq!(full["attributes"]["selectedText"], REDACTED_SECURE_FIELD);
        assert_eq!(full["attributes"]["placeholderValue"], REDACTED_SECURE_FIELD);
        // Non-value metadata like roleDescription / autocomplete remain intact.
        assert_eq!(full["attributes"]["roleDescription"], "secure text field");
        assert_eq!(full["domAttributes"]["autocomplete"], "current-password");
        assert_eq!(full["domAttributes"]["value"], REDACTED_SECURE_FIELD);
        assert_eq!(full["axAttributes"]["AXSelectedText"], REDACTED_SECURE_FIELD);
        assert_eq!(
            full["axAttributes"]["nested"]["AXValue"],
            REDACTED_SECURE_FIELD
        );
        assert_eq!(full["meta"]["axValue"], REDACTED_SECURE_FIELD);
        assert_eq!(full["meta"]["title"], REDACTED_SECURE_FIELD);
        assert_eq!(full["redacted"], true);
        let serialized = full.to_string();
        for leaked in [
            "leaked-text",
            "leaked-title",
            "leaked-desc",
            "leaked-sel",
            "secret-placeholder",
            "dom-secret",
            "ax-sel-secret",
            "deep-nested-secret",
            "meta-secret",
            "meta-title",
        ] {
            assert!(!serialized.contains(leaked), "secret survived sanitization: {leaked}");
        }
    }

    #[test]
    fn single_pass_sanitizer_preserves_full_redaction_semantics_and_edge_cases() {
        // Nested boolean secure flag inside meta.
        assert!(is_secure_field_node(&json!({
            "role": "AXGroup",
            "meta": { "isPassword": true }
        })));
        // Input-like from nested container + sensitive label on outer node.
        assert!(is_secure_field_node(&json!({
            "label": "Enter 2FA Verification Code",
            "attributes": { "editable": true }
        })));
        // Mixed-case role, autocomplete with multiple tokens, and sensitive phrase.
        assert!(is_secure_field_node(&json!({
            "role": "axTextField",
            "domAttributes": { "autoComplete": "section-login NEW-PASSWORD" }
        })));
        assert!(is_secure_field_node(&json!({
            "tagName": "INPUT",
            "placeholder": "Paste your Private Key here"
        })));
        // Non-input node with sensitive word in title must NOT false-positive.
        assert!(!is_secure_field_node(&json!({
            "role": "AXStaticText",
            "title": "API Key & Password Settings",
            "attributes": { "description": "Manage your secret PIN" }
        })));
        // Empty placeholderValue inside attr container is NOT redacted, while non-empty IS.
        let mut payload = json!({
            "role": "AXSecureTextField",
            "value": null,
            "attributes": {
                "placeholderValue": "   ",
                "axPlaceholderValue": "secret-hint",
                "AXValue": "s3cr3t"
            }
        });
        let report = sanitize_snapshot(&mut payload);
        assert_eq!(report.secure_nodes_seen, 1);
        assert_eq!(report.redacted_fields, 2);
        assert!(payload["value"].is_null());
        assert_eq!(payload["attributes"]["placeholderValue"], "   ");
        assert_eq!(payload["attributes"]["axPlaceholderValue"], REDACTED_SECURE_FIELD);
        assert_eq!(payload["attributes"]["AXValue"], REDACTED_SECURE_FIELD);
        assert_eq!(payload["redacted"], true);
    }

    fn build_synthetic_ax_tree(target_bytes: usize) -> Value {
        let mut elements = Vec::new();
        let mut approx_bytes = 256usize;
        let mut idx = 0usize;
        while approx_bytes < target_bytes {
            let node = if idx % 50 == 49 {
                json!({
                    "index": idx,
                    "role": "AXTextField",
                    "subrole": "AXSecureTextField",
                    "label": "Account Password",
                    "value": "super-secret-credential-value",
                    "selectedText": "super",
                    "bounds": { "x": 100, "y": 200, "width": 320, "height": 32 },
                    "attributes": {
                        "autocomplete": "current-password",
                        "title": "Password field",
                        "value": "nested-secret"
                    }
                })
            } else if idx.is_multiple_of(10) {
                json!({
                    "index": idx,
                    "role": "AXTextField",
                    "label": format!("Search query field {idx}"),
                    "placeholder": "Type to filter items",
                    "value": format!("regular non-secret value {idx}"),
                    "bounds": { "x": 40, "y": idx * 24, "width": 400, "height": 28 },
                    "editable": true
                })
            } else {
                json!({
                    "index": idx,
                    "role": if idx.is_multiple_of(3) { "AXButton" } else if idx % 3 == 1 { "AXStaticText" } else { "AXGroup" },
                    "title": format!("Toolbar item or label number {idx}"),
                    "description": format!("Interactive control description for node {idx}"),
                    "enabled": true,
                    "focused": false,
                    "bounds": { "x": (idx % 10) * 80, "y": (idx / 10) * 32, "width": 76, "height": 28 },
                    "actions": ["AXPress", "AXShowMenu"]
                })
            };
            approx_bytes += node.to_string().len() + 1;
            elements.push(node);
            idx += 1;
        }
        json!({
            "snapshot": {
                "app": { "name": "Browser", "bundleId": "com.example.browser", "pid": 4242 },
                "window": { "id": 101, "index": 0, "title": "Workspace", "x": 0, "y": 0, "width": 1440, "height": 900 },
                "elements": elements
            }
        })
    }

    #[test]
    #[ignore]
    fn bench_password_guard_trees() {
        for target_kb in [60usize, 250, 500] {
            let template = build_synthetic_ax_tree(target_kb * 1024);
            let actual_bytes = template.to_string().len();
            let iters = if target_kb <= 60 { 100 } else if target_kb <= 250 { 40 } else { 20 };
            // Warmup
            let mut warm = template.clone();
            let report = sanitize_snapshot(&mut warm);

            let mut total = std::time::Duration::ZERO;
            for _ in 0..iters {
                let mut payload = template.clone();
                let t0 = std::time::Instant::now();
                let r = sanitize_snapshot(&mut payload);
                total += t0.elapsed();
                assert_eq!(r, report);
            }
            let avg_us = total.as_secs_f64() * 1_000_000.0 / (iters as f64);
            println!(
                "BENCH password_guard {}KB (actual={}B, secure_nodes={}, redacted={}): avg={:.1}us ({:.3}ms) over {} iters",
                target_kb,
                actual_bytes,
                report.secure_nodes_seen,
                report.redacted_fields,
                avg_us,
                avg_us / 1000.0,
                iters
            );
        }
    }
}
