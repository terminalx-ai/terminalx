import Foundation

public enum BatchActionKind: String, Equatable, Sendable, CaseIterable {
    case click
    case doubleClick
    case rightClick
    case middleClick
    case tripleClick
    case move
    case drag
    case typeText
    case pasteText
    case pressKey
    case hotkey
    case scroll
    case wait

    public static func parse(_ raw: String) -> BatchActionKind? {
        switch raw.trimmingCharacters(in: .whitespacesAndNewlines) {
        case "click":
            return .click
        case "doubleClick", "double_click":
            return .doubleClick
        case "rightClick", "right_click":
            return .rightClick
        case "middleClick", "middle_click":
            return .middleClick
        case "tripleClick", "triple_click":
            return .tripleClick
        case "move", "hover":
            return .move
        case "drag":
            return .drag
        case "typeText", "type":
            return .typeText
        case "pasteText", "paste":
            return .pasteText
        case "pressKey", "key":
            return .pressKey
        case "hotkey":
            return .hotkey
        case "scroll":
            return .scroll
        case "wait":
            return .wait
        default:
            return nil
        }
    }
}

public enum ValidatedBatchAction: Equatable, Sendable {
    case click(x: Double, y: Double, button: MouseButtonSelection, clickCount: Int, modifiersSpec: String?)
    case move(x: Double, y: Double, modifiersSpec: String?)
    case drag(fromX: Double, fromY: Double, toX: Double, toY: Double, steps: Int?)
    case typeText(text: String)
    case pasteText(text: String)
    case pressKey(keySpec: String, repeatCount: Int)
    case hotkey(keySpec: String)
    case scroll(x: Double?, y: Double?, direction: String, pages: Double)
    case wait(milliseconds: Int)

    public var canonicalType: String {
        switch self {
        case let .click(_, _, button, clickCount, _):
            if button == .right && clickCount == 1 { return BatchActionKind.rightClick.rawValue }
            if button == .middle && clickCount == 1 { return BatchActionKind.middleClick.rawValue }
            if button == .left && clickCount == 2 { return BatchActionKind.doubleClick.rawValue }
            if button == .left && clickCount == 3 { return BatchActionKind.tripleClick.rawValue }
            return BatchActionKind.click.rawValue
        case .move:
            return BatchActionKind.move.rawValue
        case .drag:
            return BatchActionKind.drag.rawValue
        case .typeText:
            return BatchActionKind.typeText.rawValue
        case .pasteText:
            return BatchActionKind.pasteText.rawValue
        case .pressKey:
            return BatchActionKind.pressKey.rawValue
        case .hotkey:
            return BatchActionKind.hotkey.rawValue
        case .scroll:
            return BatchActionKind.scroll.rawValue
        case .wait:
            return BatchActionKind.wait.rawValue
        }
    }

    public var requiresKeyboardFocus: Bool {
        switch self {
        case .typeText, .pasteText, .pressKey, .hotkey:
            return true
        case .click, .move, .drag, .scroll, .wait:
            return false
        }
    }

    public var requiresSecureFieldGuard: Bool {
        switch self {
        case .typeText, .pasteText:
            return true
        case .click, .move, .drag, .pressKey, .hotkey, .scroll, .wait:
            return false
        }
    }

    public var requiresWindowRecovery: Bool {
        switch self {
        case .wait:
            return false
        case .click, .move, .drag, .typeText, .pasteText, .pressKey, .hotkey, .scroll:
            return true
        }
    }
}

/// Validation and normalization rules for the `executeBatch` RPC.
public enum BatchActionPlan {
    public static let maxBatchActions = 64
    public static let maxWaitMilliseconds = 10_000
    public static let maxKeyRepeat = 20
    public static let maxDragSteps = 30
    public static let defaultDragSteps = 10
    public static let fastDragSteps = 5

    public static func validateActionCount(_ count: Int) -> Result<Void, ActionArgumentValidationError> {
        guard count > 0 else {
            return .failure(ActionArgumentValidationError("actions must contain at least 1 action"))
        }
        guard count <= maxBatchActions else {
            return .failure(
                ActionArgumentValidationError("actions must contain at most \(maxBatchActions) actions")
            )
        }
        return .success(())
    }

    public static func validateWaitMilliseconds(_ raw: Double?) -> Result<Int, ActionArgumentValidationError> {
        guard let raw else {
            return .failure(ActionArgumentValidationError("wait action requires ms"))
        }
        guard raw.isFinite,
              raw >= 0,
              raw.rounded(.towardZero) == raw,
              let parsed = boundedInteger(raw, as: Int.self),
              parsed <= maxWaitMilliseconds
        else {
            return .failure(
                ActionArgumentValidationError("wait ms must be an integer between 0 and \(maxWaitMilliseconds)")
            )
        }
        return .success(parsed)
    }

    public static func validateKeyRepeat(_ raw: Double?) -> Result<Int, ActionArgumentValidationError> {
        guard let raw else { return .success(1) }
        guard raw.isFinite,
              raw >= 1,
              raw.rounded(.towardZero) == raw,
              let parsed = boundedInteger(raw, as: Int.self),
              parsed <= maxKeyRepeat
        else {
            return .failure(
                ActionArgumentValidationError("repeat must be an integer between 1 and \(maxKeyRepeat)")
            )
        }
        return .success(parsed)
    }

    public static func validateDragSteps(_ raw: Double?) -> Result<Int?, ActionArgumentValidationError> {
        guard let raw else { return .success(nil) }
        guard raw.isFinite,
              raw >= 1,
              raw.rounded(.towardZero) == raw,
              let parsed = boundedInteger(raw, as: Int.self),
              parsed <= maxDragSteps
        else {
            return .failure(
                ActionArgumentValidationError("drag steps must be an integer between 1 and \(maxDragSteps)")
            )
        }
        return .success(parsed)
    }

    public static func effectiveDragSteps(requested: Int?, fastPath: Bool) -> Int {
        if let requested {
            return min(max(requested, 1), maxDragSteps)
        }
        return fastPath ? fastDragSteps : defaultDragSteps
    }

    public static func validateWindowCoordinate(
        x: Double,
        y: Double,
        windowWidth: Double,
        windowHeight: Double,
        xName: String = "x",
        yName: String = "y"
    ) -> Result<Void, ActionArgumentValidationError> {
        guard x.isFinite, y.isFinite,
              x >= 0, y >= 0,
              x <= windowWidth, y <= windowHeight
        else {
            return .failure(
                ActionArgumentValidationError(
                    "\(xName) and \(yName) (\(x), \(y)) are out of window bounds [0, \(windowWidth)] x [0, \(windowHeight)]"
                )
            )
        }
        return .success(())
    }

    public static func normalizeModifiersSpec(
        string: String?,
        array: [String]?
    ) -> Result<String?, ActionArgumentValidationError> {
        if let string {
            let trimmed = string.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty else {
                return .failure(ActionArgumentValidationError("modifiers must not be empty"))
            }
            return .success(trimmed)
        }
        if let array {
            if array.isEmpty {
                return .success(nil)
            }
            let cleaned = array.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            guard !cleaned.contains(where: \.isEmpty) else {
                return .failure(ActionArgumentValidationError("modifiers array contains empty entry"))
            }
            return .success(cleaned.joined(separator: "+"))
        }
        return .success(nil)
    }

    public static func combineKeyAndModifiers(key: String, modifiersSpec: String?) -> String {
        let trimmedKey = key.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let modifiersSpec, !modifiersSpec.isEmpty else {
            return trimmedKey
        }
        return "\(modifiersSpec)+\(trimmedKey)"
    }

    public static func combineHotkeyKeys(_ keys: [String]) -> Result<String, ActionArgumentValidationError> {
        let cleaned = keys.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
        guard !cleaned.isEmpty, !cleaned.contains(where: \.isEmpty) else {
            return .failure(ActionArgumentValidationError("hotkey keys must be a non-empty array of non-empty key names"))
        }
        return .success(cleaned.joined(separator: "+"))
    }

    public static func requiresWindowRecovery(for actions: [ValidatedBatchAction]) -> Bool {
        actions.contains(where: \.requiresWindowRecovery)
    }
}
