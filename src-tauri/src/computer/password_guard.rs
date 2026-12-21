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

/// Value-bearing property names scrubbed during Phase 2 post-read sanitization.
const VALUE_FIELDS: &[&str] = &[
    "value",
    "axValue",
    "text",
    "selectedText",
    "rawValue",
    "displayValue",
    "content",
    "valueDescription",
];

/// Summary of Phase 2 sanitization applied to a provider payload.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct SanitizationReport {
    pub secure_nodes_seen: usize,
    pub redacted_fields: usize,
}

fn normalized_str<'a>(obj: &'a serde_json::Map<String, Value>, key: &str) -> Option<&'a str> {
    obj.get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn has_token(haystack_lower: &str, token: &str) -> bool {
    haystack_lower
        .split(|c: char| !c.is_ascii_alphanumeric())
        .any(|part| part == token)
}

fn label_looks_sensitive(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    if SENSITIVE_FIELD_PHRASES.iter().any(|phrase| lower.contains(phrase)) {
        return true;
    }
    SENSITIVE_FIELD_TOKENS
        .iter()
        .any(|token| has_token(&lower, token))
}

fn is_input_like_node(obj: &serde_json::Map<String, Value>) -> bool {
    for key in ["role", "axRole", "controlType", "tagName", "tag"] {
        if let Some(val) = normalized_str(obj, key) {
            let lower = val.to_ascii_lowercase();
            if TEXT_INPUT_ROLES.contains(&lower.as_str()) {
                return true;
            }
        }
    }
    obj.get("editable").and_then(Value::as_bool) == Some(true)
        || obj.get("settable").and_then(Value::as_bool) == Some(true)
        || obj.get("isEditable").and_then(Value::as_bool) == Some(true)
}

fn nested_attr_str<'a>(
    obj: &'a serde_json::Map<String, Value>,
    attr_name: &str,
) -> Option<&'a str> {
    if let Some(direct) = normalized_str(obj, attr_name) {
        return Some(direct);
    }
    for container in ["attributes", "domAttributes", "axAttributes", "meta"] {
        if let Some(map) = obj.get(container).and_then(Value::as_object) {
            if let Some(val) = normalized_str(map, attr_name) {
                return Some(val);
            }
        }
    }
    None
}

/// Phase 1 detector: returns `true` when an accessibility or DOM node object
/// represents a password / secure input field whose value must never be read.
pub fn is_secure_field_node(node: &Value) -> bool {
    let Some(obj) = node.as_object() else {
        return false;
    };

    // 1. Explicit boolean secure flags.
    for flag in ["isSecure", "secure", "isPassword", "protected"] {
        if obj.get(flag).and_then(Value::as_bool) == Some(true) {
            return true;
        }
    }

    // 2. Explicit secure role / subrole / input type.
    for key in ["role", "axRole", "subrole", "axSubrole", "inputType", "type"] {
        if let Some(val) = nested_attr_str(obj, key) {
            let lower = val.to_ascii_lowercase();
            if SECURE_ROLES.contains(&lower.as_str()) {
                return true;
            }
        }
    }

    // 3. HTML/DOM autocomplete attributes (`autocomplete=current-password`, etc.).
    for key in ["autocomplete", "autoComplete"] {
        if let Some(val) = nested_attr_str(obj, key) {
            let lower = val.to_ascii_lowercase();
            if SECURE_AUTOCOMPLETE_VALUES
                .iter()
                .any(|token| lower.split_whitespace().any(|word| word == *token))
            {
                return true;
            }
        }
    }

    // 4. Sensitive label/placeholder/identifier hints on input-like controls
    //    (or any node carrying an explicit value alongside a text role).
    if is_input_like_node(obj) {
        for label_key in [
            "label",
            "title",
            "name",
            "ariaLabel",
            "placeholder",
            "placeholderValue",
            "description",
            "help",
            "identifier",
            "domId",
        ] {
            if let Some(label) = nested_attr_str(obj, label_key) {
                if label_looks_sensitive(label) {
                    return true;
                }
            }
        }
    }

    false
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
    for key in ["value", "axValue", "text"] {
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
/// any value attached to a secure-role accessibility node in place.
pub fn sanitize_snapshot(value: &mut Value) -> SanitizationReport {
    let mut report = SanitizationReport::default();
    sanitize_recursive(value, &mut report);
    report
}

fn sanitize_recursive(value: &mut Value, report: &mut SanitizationReport) {
    match value {
        Value::Array(items) => {
            for item in items {
                sanitize_recursive(item, report);
            }
        }
        Value::Object(map) => {
            let secure = is_secure_field_node(&Value::Object(map.clone()));
            if secure {
                report.secure_nodes_seen += 1;
                let mut scrubbed_any = false;
                for key in VALUE_FIELDS {
                    if let Some(slot) = map.get_mut(*key) {
                        if !slot.is_null() {
                            *slot = Value::String(REDACTED_SECURE_FIELD.to_string());
                            report.redacted_fields += 1;
                            scrubbed_any = true;
                        }
                    }
                }
                if scrubbed_any {
                    map.insert("redacted".to_string(), Value::Bool(true));
                }
            }
            for (k, child) in map.iter_mut() {
                if secure
                    && (VALUE_FIELDS.contains(&k.as_str())
                        || matches!(
                            k.as_str(),
                            "attributes" | "domAttributes" | "axAttributes" | "meta"
                        ))
                {
                    continue;
                }
                sanitize_recursive(child, report);
            }
        }
        _ => {}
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
}
