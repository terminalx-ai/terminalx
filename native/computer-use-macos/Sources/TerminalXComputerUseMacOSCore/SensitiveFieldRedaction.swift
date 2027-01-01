import Foundation

/// Shared sensitive/password-field classification and verification readback
/// redaction used by `AXSnapshotReader`, `setValue`, and `TextInput`.
///
/// Ensures agents cannot recover redacted password/passcode/PIN/secret values
/// through tree summaries, `Cmd+A` selection readbacks, `replaceSelection`, or
/// `setValue` verification readbacks.
public enum SensitiveFieldRedaction {
    public static let redactedPlaceholder = "[redacted]"

    public static let sensitiveTerms: [String] = [
        "secure",
        "password",
        "passcode",
        "secret",
        "verification code",
        "one-time code",
    ]

    public static let topLevelAncestorRoles: Set<String> = [
        "AXApplication",
        "AXWindow",
        "AXSheet",
        "AXDialog",
    ]

    public static func isSensitiveMetadata(
        role: String,
        subrole: String? = nil,
        title: String? = nil,
        description: String? = nil,
        placeholder: String? = nil,
        identifier: String? = nil
    ) -> Bool {
        if role == "AXSecureTextField" || subrole == "AXSecureTextField" {
            return true
        }
        if fieldMatchesSensitive(role) { return true }
        if let subrole, fieldMatchesSensitive(subrole) { return true }
        if let title, fieldMatchesSensitive(title) { return true }
        if let description, fieldMatchesSensitive(description) { return true }
        if let placeholder, fieldMatchesSensitive(placeholder) { return true }
        if let identifier, fieldMatchesSensitive(identifier) { return true }

        // Preserve exact semantics of `[role, subrole ?? "", title ?? "", description ?? "",
        // placeholder ?? "", identifier ?? ""].joined(separator: " ")` for the two multi-word
        // terms ("verification code", "one-time code") if split across adjacent non-empty fields.
        if adjacentFieldsMatchMultiWordTerm(role, subrole) ||
            adjacentFieldsMatchMultiWordTerm(subrole, title) ||
            adjacentFieldsMatchMultiWordTerm(title, description) ||
            adjacentFieldsMatchMultiWordTerm(description, placeholder) ||
            adjacentFieldsMatchMultiWordTerm(placeholder, identifier) {
            return true
        }
        return false
    }

    private static let verificationCodeBytes: [UInt8] = Array("verification code".utf8)
    private static let oneTimeCodeBytes: [UInt8] = Array("one-time code".utf8)
    private static let verificationBytes: [UInt8] = Array("verification".utf8)
    private static let oneTimeBytes: [UInt8] = Array("one-time".utf8)
    private static let codeBytes: [UInt8] = Array("code".utf8)

    @inline(__always)
    private static func asciiLower(_ byte: UInt8) -> UInt8 {
        (byte >= 65 && byte <= 90) ? (byte &+ 32) : byte
    }

    @inline(__always)
    private static func isAsciiAlnum(_ byte: UInt8) -> Bool {
        (byte >= 97 && byte <= 122) ||
            (byte >= 65 && byte <= 90) ||
            (byte >= 48 && byte <= 57)
    }

    private static func fieldMatchesSensitive(_ value: String) -> Bool {
        guard !value.isEmpty else { return false }
        let utf8 = value.utf8
        if let matched = utf8.withContiguousStorageIfAvailable({ scanBuffer($0) }) {
            return matched
        }
        return scanUTF8View(utf8)
    }

    private static func scanBuffer(_ buf: UnsafeBufferPointer<UInt8>) -> Bool {
        let count = buf.count
        guard count >= 3 else { return false }
        var i = 0
        while i < count {
            switch asciiLower(buf[i]) {
            case 0x73: // 's': "secure", "secret"
                if i + 6 <= count,
                   asciiLower(buf[i + 1]) == 0x65, // 'e'
                   asciiLower(buf[i + 2]) == 0x63 { // 'c'
                    let b3 = asciiLower(buf[i + 3])
                    let b4 = asciiLower(buf[i + 4])
                    let b5 = asciiLower(buf[i + 5])
                    if (b3 == 0x75 && b4 == 0x72 && b5 == 0x65) || // "ure"
                        (b3 == 0x72 && b4 == 0x65 && b5 == 0x74) { // "ret"
                        return true
                    }
                }
            case 0x70: // 'p': "pin" (word-bounded), "password", "passcode"
                if i + 3 <= count,
                   asciiLower(buf[i + 1]) == 0x69, // 'i'
                   asciiLower(buf[i + 2]) == 0x6E { // 'n'
                    let leftOk = i == 0 || !isAsciiAlnum(buf[i - 1])
                    let rightOk = i + 3 == count || !isAsciiAlnum(buf[i + 3])
                    if leftOk && rightOk {
                        return true
                    }
                }
                if i + 8 <= count,
                   asciiLower(buf[i + 1]) == 0x61, // 'a'
                   asciiLower(buf[i + 2]) == 0x73, // 's'
                   asciiLower(buf[i + 3]) == 0x73 { // 's'
                    let b4 = asciiLower(buf[i + 4])
                    let b5 = asciiLower(buf[i + 5])
                    let b6 = asciiLower(buf[i + 6])
                    let b7 = asciiLower(buf[i + 7])
                    if (b4 == 0x77 && b5 == 0x6F && b6 == 0x72 && b7 == 0x64) || // "word"
                        (b4 == 0x63 && b5 == 0x6F && b6 == 0x64 && b7 == 0x65) { // "code"
                        return true
                    }
                }
            case 0x76: // 'v': "verification code"
                if matchesPattern(buf, at: i, pattern: verificationCodeBytes) {
                    return true
                }
            case 0x6F: // 'o': "one-time code"
                if matchesPattern(buf, at: i, pattern: oneTimeCodeBytes) {
                    return true
                }
            default:
                break
            }
            i += 1
        }
        return false
    }

    @inline(__always)
    private static func matchesPattern(
        _ buf: UnsafeBufferPointer<UInt8>,
        at start: Int,
        pattern: [UInt8]
    ) -> Bool {
        let len = pattern.count
        guard start + len <= buf.count else { return false }
        var j = 1
        while j < len {
            if asciiLower(buf[start + j]) != pattern[j] {
                return false
            }
            j += 1
        }
        return true
    }

    private static func scanUTF8View(_ utf8: String.UTF8View) -> Bool {
        // Fallback for non-contiguous bridged NSString views without heap allocation.
        var idx = utf8.startIndex
        let end = utf8.endIndex
        var prevByte: UInt8 = 0
        var hasPrev = false

        func matchView(from start: String.UTF8View.Index, pattern: [UInt8]) -> Bool {
            var cur = start
            for expected in pattern {
                guard cur < end, asciiLower(utf8[cur]) == expected else { return false }
                cur = utf8.index(after: cur)
            }
            return true
        }

        while idx < end {
            let raw = utf8[idx]
            switch asciiLower(raw) {
            case 0x73:
                if matchView(from: idx, pattern: [0x73, 0x65, 0x63, 0x75, 0x72, 0x65]) ||
                    matchView(from: idx, pattern: [0x73, 0x65, 0x63, 0x72, 0x65, 0x74]) {
                    return true
                }
            case 0x70:
                if !hasPrev || !isAsciiAlnum(prevByte) {
                    let i1 = utf8.index(after: idx)
                    if i1 < end, asciiLower(utf8[i1]) == 0x69 {
                        let i2 = utf8.index(after: i1)
                        if i2 < end, asciiLower(utf8[i2]) == 0x6E {
                            let i3 = utf8.index(after: i2)
                            if i3 == end || !isAsciiAlnum(utf8[i3]) {
                                return true
                            }
                        }
                    }
                }
                if matchView(from: idx, pattern: [0x70, 0x61, 0x73, 0x73, 0x77, 0x6F, 0x72, 0x64]) ||
                    matchView(from: idx, pattern: [0x70, 0x61, 0x73, 0x73, 0x63, 0x6F, 0x64, 0x65]) {
                    return true
                }
            case 0x76:
                if matchView(from: idx, pattern: verificationCodeBytes) {
                    return true
                }
            case 0x6F:
                if matchView(from: idx, pattern: oneTimeCodeBytes) {
                    return true
                }
            default:
                break
            }
            prevByte = raw
            hasPrev = true
            idx = utf8.index(after: idx)
        }
        return false
    }

    private static func adjacentFieldsMatchMultiWordTerm(_ first: String?, _ second: String?) -> Bool {
        guard let first, !first.isEmpty, let second, !second.isEmpty else {
            return false
        }
        guard startsWithASCII(second, prefix: codeBytes) else {
            return false
        }
        return endsWithASCII(first, suffix: verificationBytes) ||
            endsWithASCII(first, suffix: oneTimeBytes)
    }

    private static func startsWithASCII(_ value: String, prefix: [UInt8]) -> Bool {
        let utf8 = value.utf8
        var idx = utf8.startIndex
        for expected in prefix {
            guard idx < utf8.endIndex, asciiLower(utf8[idx]) == expected else { return false }
            idx = utf8.index(after: idx)
        }
        return true
    }

    private static func endsWithASCII(_ value: String, suffix: [UInt8]) -> Bool {
        let utf8 = value.utf8
        var idx = utf8.endIndex
        for expected in suffix.reversed() {
            guard idx > utf8.startIndex else { return false }
            idx = utf8.index(before: idx)
            guard asciiLower(utf8[idx]) == expected else { return false }
        }
        return true
    }

    public static func redactedSensitiveVerification(
        property: String? = nil,
        verified: Bool = false
    ) -> [String: Any] {
        if verified, let property {
            return [
                "state": "verified",
                "property": property,
                "actualPreview": redactedPlaceholder,
            ]
        }
        return [
            "state": "unverified",
            "reason": "redacted_sensitive_field",
            "actualPreview": redactedPlaceholder,
        ]
    }

    public static func redactVerification(
        _ verification: [String: Any],
        isSensitive: Bool
    ) -> [String: Any] {
        guard isSensitive else {
            return verification
        }
        var redacted = verification
        if redacted["expected"] != nil {
            redacted["expected"] = redactedPlaceholder
        }
        redacted["actualPreview"] = redactedPlaceholder
        if (redacted["state"] as? String) == "unverified",
           (redacted["reason"] as? String) == "value_mismatch" {
            redacted["reason"] = "redacted_sensitive_field"
        }
        return redacted
    }
}
