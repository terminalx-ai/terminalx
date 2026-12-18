import Foundation

/// Execution mode governing how the macOS helper dispatches input actions.
public enum ExecutionMode: String, CaseIterable, Equatable, Sendable {
    /// Resolve target elements/coordinates and return preview geometry without
    /// dispatching any OS input.
    case dryRun = "dryRun"
    /// Show visual guidance only; never dispatch OS input.
    case guide = "guide"
    /// Allow only non-focus-stealing AX operations (`AXPress`, `AXSetValue`,
    /// `AXReplaceSelection`, `AXScroll*ByPage`, `postToPid`); reject foreground
    /// activating clicks and global HID input.
    case background = "background"
    /// Full autonomous control with active passive HID physical-takeover monitor.
    case drive = "drive"

    public static func parse(_ raw: String?) -> ExecutionMode? {
        guard let raw else { return nil }
        switch raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "dryrun", "dry_run", "dry-run":
            return .dryRun
        case "guide", "showme", "show_me", "show-me":
            return .guide
        case "background", "bg":
            return .background
        case "drive", "autonomous":
            return .drive
        default:
            return nil
        }
    }
}

/// Concrete macOS delivery mechanism required to carry out an action.
public enum ActionDeliveryChannel: String, CaseIterable, Equatable, Sendable {
    case axPress = "AXPress"
    case axConfirm = "AXConfirm"
    case axOpen = "AXOpen"
    case axShowMenu = "AXShowMenu"
    case axSecondaryAction = "AXSecondaryAction"
    case axSetValue = "AXSetValue"
    case axReplaceSelection = "AXReplaceSelection"
    case axSelectAll = "AXSelectAll"
    case axScrollByPage = "AXScrollByPage"
    case postToPid = "postToPid"
    case foregroundActivate = "foregroundActivate"
    case hidMouseClick = "hidMouseClick"
    case hidKeyboard = "hidKeyboard"
    case hidClipboardPaste = "hidClipboardPaste"
}

/// Pure policy engine enforcing `ExecutionMode` invariants (`dryRun`, `guide`,
/// `background`, `drive`).
public enum ExecutionModePolicy {
    public static let backgroundViolationErrorCode = "background_mode_violation"
    public static let guideModeViolationErrorCode = "guide_mode_violation"

    /// Returns `true` when `channel` operates without stealing foreground focus
    /// or warping the physical mouse pointer.
    public static func isBackgroundSafe(_ channel: ActionDeliveryChannel) -> Bool {
        switch channel {
        case .axPress,
             .axConfirm,
             .axOpen,
             .axShowMenu,
             .axSecondaryAction,
             .axSetValue,
             .axReplaceSelection,
             .axSelectAll,
             .axScrollByPage,
             .postToPid:
            return true
        case .foregroundActivate,
             .hidMouseClick,
             .hidKeyboard,
             .hidClipboardPaste:
            return false
        }
    }

    /// Returns `true` when an AX action string or `postToPid` channel is safe
    /// in `background` mode.
    public static func isBackgroundSafeOperationName(_ operation: String) -> Bool {
        let trimmed = operation.trimmingCharacters(in: .whitespacesAndNewlines)
        switch trimmed {
        case "AXPress", "AXConfirm", "AXOpen", "AXShowMenu", "AXSetValue",
             "AXReplaceSelection", "AXSelectAll", "postToPid":
            return true
        default:
            return trimmed.hasPrefix("AXScroll") && trimmed.hasSuffix("ByPage")
        }
    }

    public enum Decision: Equatable, Sendable {
        case allow
        case dryRunPreview
        case reject(code: String, message: String)
    }

    public static func evaluate(
        mode: ExecutionMode,
        channel: ActionDeliveryChannel,
        action: String
    ) -> Decision {
        switch mode {
        case .drive:
            return .allow
        case .dryRun:
            return .dryRunPreview
        case .guide:
            return .reject(
                code: guideModeViolationErrorCode,
                message: "action '\(action)' cannot dispatch OS input in guide mode; render overlay guidance instead"
            )
        case .background:
            if isBackgroundSafe(channel) {
                return .allow
            }
            return .reject(
                code: backgroundViolationErrorCode,
                message: "action '\(action)' requires '\(channel.rawValue)' which steals foreground focus and is disallowed in background mode"
            )
        }
    }

    /// Whether actions are permitted to raise/activate the target window.
    public static func shouldActivateTargetWindow(mode: ExecutionMode) -> Bool {
        mode == .drive
    }

    /// Whether the passive `.listenOnly` `CGEventTap` physical takeover monitor
    /// should be armed for physical mouse/keyboard interception.
    public static func shouldMonitorPhysicalTakeover(mode: ExecutionMode) -> Bool {
        mode == .drive
    }
}

/// Platform-neutral 2D point for dry-run previews and verification bounds.
public struct PreviewPoint: Equatable, Sendable {
    public let x: Double
    public let y: Double

    public init(x: Double, y: Double) {
        self.x = x
        self.y = y
    }

    public func toJSONDictionary() -> [String: Any] {
        ["x": x, "y": y]
    }
}

/// Platform-neutral rectangle for dry-run previews and verification bounds.
public struct PreviewRect: Equatable, Sendable {
    public let x: Double
    public let y: Double
    public let width: Double
    public let height: Double

    public init(x: Double, y: Double, width: Double, height: Double) {
        self.x = x
        self.y = y
        self.width = width
        self.height = height
    }

    public func approximatelyEquals(_ other: PreviewRect, tolerance: Double = 0.5) -> Bool {
        abs(x - other.x) <= tolerance &&
            abs(y - other.y) <= tolerance &&
            abs(width - other.width) <= tolerance &&
            abs(height - other.height) <= tolerance
    }

    public func toJSONDictionary() -> [String: Any] {
        [
            "x": x,
            "y": y,
            "width": width,
            "height": height,
        ]
    }
}

/// Structured preview returned in `dryRun` mode without dispatching input.
public struct DryRunPreviewGeometry: Equatable, Sendable {
    public let action: String
    public let appName: String
    public let windowId: UInt32
    public let windowBounds: PreviewRect
    public let targetPoint: PreviewPoint?
    public let localPoint: PreviewPoint?
    public let endTargetPoint: PreviewPoint?
    public let endLocalPoint: PreviewPoint?
    public let targetFrame: PreviewRect?
    public let elementIndex: Int?
    public let plannedChannel: ActionDeliveryChannel

    public init(
        action: String,
        appName: String,
        windowId: UInt32,
        windowBounds: PreviewRect,
        targetPoint: PreviewPoint? = nil,
        localPoint: PreviewPoint? = nil,
        endTargetPoint: PreviewPoint? = nil,
        endLocalPoint: PreviewPoint? = nil,
        targetFrame: PreviewRect? = nil,
        elementIndex: Int? = nil,
        plannedChannel: ActionDeliveryChannel
    ) {
        self.action = action
        self.appName = appName
        self.windowId = windowId
        self.windowBounds = windowBounds
        self.targetPoint = targetPoint
        self.localPoint = localPoint
        self.endTargetPoint = endTargetPoint
        self.endLocalPoint = endLocalPoint
        self.targetFrame = targetFrame
        self.elementIndex = elementIndex
        self.plannedChannel = plannedChannel
    }

    public func toJSONDictionary() -> [String: Any] {
        var preview: [String: Any] = [
            "action": action,
            "appName": appName,
            "windowId": Int(windowId),
            "windowBounds": windowBounds.toJSONDictionary(),
            "plannedChannel": plannedChannel.rawValue,
            "dispatched": false,
        ]
        if let targetPoint {
            preview["targetPoint"] = targetPoint.toJSONDictionary()
        }
        if let localPoint {
            preview["localPoint"] = localPoint.toJSONDictionary()
        }
        if let endTargetPoint {
            preview["endTargetPoint"] = endTargetPoint.toJSONDictionary()
        }
        if let endLocalPoint {
            preview["endLocalPoint"] = endLocalPoint.toJSONDictionary()
        }
        if let targetFrame {
            preview["targetFrame"] = targetFrame.toJSONDictionary()
        }
        if let elementIndex {
            preview["elementIndex"] = elementIndex
        }
        return preview
    }
}

/// Lightweight OS-layer state captured immediately before and after an action
/// (<20ms budget, single-attribute AX reads, no tree crawl).
public struct OSVerificationSnapshot: Equatable, Sendable {
    public let focusedAppPid: Int32?
    public let focusedAppBundleId: String?
    public let focusedWindowId: UInt32?
    public let focusedWindowBounds: PreviewRect?
    public let focusedElementSignature: String?
    public let targetValuePreview: String?
    public let timestampMs: Int64

    public init(
        focusedAppPid: Int32?,
        focusedAppBundleId: String?,
        focusedWindowId: UInt32?,
        focusedWindowBounds: PreviewRect?,
        focusedElementSignature: String?,
        targetValuePreview: String?,
        timestampMs: Int64
    ) {
        self.focusedAppPid = focusedAppPid
        self.focusedAppBundleId = focusedAppBundleId
        self.focusedWindowId = focusedWindowId
        self.focusedWindowBounds = focusedWindowBounds
        self.focusedElementSignature = focusedElementSignature
        self.targetValuePreview = targetValuePreview
        self.timestampMs = timestampMs
    }
}

/// Structured post-action OS verification delta attached to action results.
public struct PostActionOSVerification: Equatable, Sendable {
    /// Target latency budget for OS-layer verification (20 ms).
    public static let latencyBudgetMs: Int64 = 20

    public let elapsedMs: Int64
    public let withinBudget: Bool
    public let focusedAppPid: Int32?
    public let focusedAppBundleId: String?
    public let focusedWindowId: UInt32?
    public let focusedWindowBounds: PreviewRect?
    public let appFocusChanged: Bool
    public let windowFocusChanged: Bool
    public let windowBoundsChanged: Bool
    public let focusedElementChanged: Bool
    public let valueChanged: Bool
    public let valueBeforePreview: String?
    public let valueAfterPreview: String?
    public let isSensitive: Bool

    public static func compare(
        before: OSVerificationSnapshot,
        after: OSVerificationSnapshot,
        isSensitive: Bool = false
    ) -> PostActionOSVerification {
        let elapsedMs = max(0, after.timestampMs - before.timestampMs)
        let appFocusChanged = before.focusedAppPid != after.focusedAppPid
        let windowFocusChanged = appFocusChanged || (before.focusedWindowId != after.focusedWindowId)
        let windowBoundsChanged: Bool = {
            switch (before.focusedWindowBounds, after.focusedWindowBounds) {
            case (nil, nil):
                return false
            case let (lhs?, rhs?):
                return !lhs.approximatelyEquals(rhs)
            default:
                return true
            }
        }()
        let focusedElementChanged = before.focusedElementSignature != after.focusedElementSignature
        let valueChanged = isSensitive ? false : (before.targetValuePreview != after.targetValuePreview)

        return PostActionOSVerification(
            elapsedMs: elapsedMs,
            withinBudget: elapsedMs <= latencyBudgetMs,
            focusedAppPid: after.focusedAppPid,
            focusedAppBundleId: after.focusedAppBundleId,
            focusedWindowId: after.focusedWindowId,
            focusedWindowBounds: after.focusedWindowBounds,
            appFocusChanged: appFocusChanged,
            windowFocusChanged: windowFocusChanged,
            windowBoundsChanged: windowBoundsChanged,
            focusedElementChanged: focusedElementChanged,
            valueChanged: valueChanged,
            valueBeforePreview: isSensitive ? nil : before.targetValuePreview,
            valueAfterPreview: isSensitive ? nil : after.targetValuePreview,
            isSensitive: isSensitive
        )
    }

    public func toJSONDictionary() -> [String: Any] {
        var result: [String: Any] = [
            "elapsedMs": elapsedMs,
            "withinBudget": withinBudget,
            "focusedAppPid": focusedAppPid.map { Int($0) } ?? NSNull(),
            "focusedAppBundleId": focusedAppBundleId ?? NSNull(),
            "focusedWindowId": focusedWindowId.map { Int($0) } ?? NSNull(),
            "focusedWindowBounds": focusedWindowBounds?.toJSONDictionary() ?? NSNull(),
            "appFocusChanged": appFocusChanged,
            "windowFocusChanged": windowFocusChanged,
            "windowBoundsChanged": windowBoundsChanged,
            "focusedElementChanged": focusedElementChanged,
            "valueChanged": valueChanged,
            "redacted": isSensitive,
        ]
        if isSensitive {
            result["valueBeforePreview"] = SensitiveFieldRedaction.redactedPlaceholder
            result["valueAfterPreview"] = SensitiveFieldRedaction.redactedPlaceholder
        } else {
            result["valueBeforePreview"] = valueBeforePreview ?? NSNull()
            result["valueAfterPreview"] = valueAfterPreview ?? NSNull()
        }
        return result
    }
}
