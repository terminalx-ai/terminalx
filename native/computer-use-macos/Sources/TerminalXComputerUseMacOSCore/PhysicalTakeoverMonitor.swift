import Foundation
import os

/// Magic value stamped onto `CGEventField.eventSourceUserData` for every
/// synthetic `CGEvent` dispatched by TerminalX Computer Use Helper.
///
/// The passive `.listenOnly` HID event tap inspects `eventSourceUserData` on
/// incoming mouse and keyboard events: events carrying this marker originated
/// from our own synthetic input path and are ignored, while unmarked physical
/// user input triggers an immediate takeover abort.
public let TerminalXSyntheticEventMarker: Int64 = 0x5458_4355_4C49_5645 // "TXCULIVE"

/// 2D point in global display points used by `PhysicalTakeoverDetector`.
public struct PhysicalTakeoverPoint: Equatable, Sendable {
    public let x: Double
    public let y: Double

    public init(x: Double, y: Double) {
        self.x = x
        self.y = y
    }

    public func distance(to other: PhysicalTakeoverPoint) -> Double {
        hypot(x - other.x, y - other.y)
    }
}

/// Physical or synthetic HID input event inspected by `PhysicalTakeoverDetector`.
public enum PhysicalInputEventKind: Equatable, Sendable {
    case mouseMoved(PhysicalTakeoverPoint)
    case mouseDown(PhysicalTakeoverPoint)
    case keyDown(keyCode: UInt16)
}

/// Normalized input event passed into `PhysicalTakeoverDetector.evaluate(_:isDriveModeActive:)`.
public struct PhysicalInputEvent: Equatable, Sendable {
    public let kind: PhysicalInputEventKind
    public let eventSourceUserData: Int64
    public let timestampMs: Int64

    public init(
        kind: PhysicalInputEventKind,
        eventSourceUserData: Int64,
        timestampMs: Int64
    ) {
        self.kind = kind
        self.eventSourceUserData = eventSourceUserData
        self.timestampMs = timestampMs
    }

    public var isSynthetic: Bool {
        eventSourceUserData == TerminalXSyntheticEventMarker
    }
}

/// Structured reason reported when physical takeover or abort triggers.
public enum TakeoverReason: String, Equatable, Sendable {
    case mouseMoved = "mouse_moved"
    case mouseClick = "mouse_click"
    case keyPress = "key_press"
    case doubleEscape = "double_escape"
    case manualAbort = "manual_abort"
}

/// Result of evaluating a single HID event against `PhysicalTakeoverDetector`.
public enum TakeoverDecision: Equatable, Sendable {
    case ignore
    case trigger(reason: TakeoverReason, timestampMs: Int64)
}

/// Key handling policy for `PhysicalTakeoverDetector` while Drive mode is active.
public enum PhysicalKeyTakeoverPolicy: Equatable, Sendable {
    /// Any physical key press triggers takeover immediately (and a second `Esc`
    /// within the double-escape window is still classified as `.doubleEscape`).
    case anyPhysicalKey
    /// Only double-`Esc` within the configured window triggers keyboard takeover.
    case doubleEscapeOnly
}

/// Recorded takeover event emitted over UDS and retained in `PhysicalTakeoverState`.
public struct TakeoverEvent: Equatable, Sendable {
    public let reason: TakeoverReason
    public let timestampMs: Int64

    public init(reason: TakeoverReason, timestampMs: Int64) {
        self.reason = reason
        self.timestampMs = timestampMs
    }

    /// JSON object written out-of-band over the authenticated UDS socket.
    public func notificationDictionary() -> [String: Any] {
        [
            "event": "user_takeover",
            "reason": reason.rawValue,
            "timestampMs": timestampMs,
        ]
    }

    /// Serialized single-line JSON bytes (without trailing newline).
    public func notificationJSONData() -> Data? {
        try? JSONSerialization.data(
            withJSONObject: notificationDictionary(),
            options: [.withoutEscapingSlashes, .sortedKeys]
        )
    }
}

/// Pure, deterministic decision engine distinguishing synthetic events
/// (matching `TerminalXSyntheticEventMarker`) from physical user mouse movement,
/// physical mouse clicks, and physical key presses (including double-`Esc`).
public struct PhysicalTakeoverDetector: Sendable {
    /// Default mouse movement jitter threshold in display points.
    public static let defaultJitterThresholdPoints: Double = 12.0
    /// Default double-`Esc` killswitch window in milliseconds.
    public static let defaultDoubleEscapeWindowMs: Int64 = 400
    /// macOS virtual key code for Escape (`kVK_Escape`).
    public static let escapeKeyCode: UInt16 = 53

    public let jitterThresholdPoints: Double
    public let doubleEscapeWindowMs: Int64
    public let keyPolicy: PhysicalKeyTakeoverPolicy

    private var mouseAnchor: PhysicalTakeoverPoint?
    private var lastEscapeTimestampMs: Int64?

    public init(
        jitterThresholdPoints: Double = defaultJitterThresholdPoints,
        doubleEscapeWindowMs: Int64 = defaultDoubleEscapeWindowMs,
        keyPolicy: PhysicalKeyTakeoverPolicy = .anyPhysicalKey,
        initialMouseAnchor: PhysicalTakeoverPoint? = nil
    ) {
        self.jitterThresholdPoints = max(0, jitterThresholdPoints.isFinite ? jitterThresholdPoints : Self.defaultJitterThresholdPoints)
        self.doubleEscapeWindowMs = max(1, doubleEscapeWindowMs)
        self.keyPolicy = keyPolicy
        self.mouseAnchor = initialMouseAnchor
    }

    public var currentMouseAnchor: PhysicalTakeoverPoint? {
        mouseAnchor
    }

    public mutating func reset(anchorPoint: PhysicalTakeoverPoint? = nil) {
        mouseAnchor = anchorPoint
        lastEscapeTimestampMs = nil
    }

    /// Evaluates one HID event.
    ///
    /// - Parameters:
    ///   - event: Incoming event from the passive `.listenOnly` tap.
    ///   - isDriveModeActive: When `true`, physical mouse movement exceeding
    ///     `jitterThresholdPoints`, any physical mouse click, and physical key
    ///     presses trigger takeover. When `false`, only double-`Esc` within
    ///     `doubleEscapeWindowMs` triggers an emergency abort.
    public mutating func evaluate(
        _ event: PhysicalInputEvent,
        isDriveModeActive: Bool = true
    ) -> TakeoverDecision {
        if event.isSynthetic {
            switch event.kind {
            case let .mouseMoved(point), let .mouseDown(point):
                // Track synthetic cursor position so a subsequent physical move
                // is measured from where the agent placed the cursor rather than
                // a stale coordinate.
                mouseAnchor = point
            case .keyDown:
                break
            }
            return .ignore
        }

        switch event.kind {
        case let .mouseMoved(point):
            guard isDriveModeActive else {
                return .ignore
            }
            guard let anchor = mouseAnchor else {
                mouseAnchor = point
                return .ignore
            }
            if anchor.distance(to: point) > jitterThresholdPoints {
                mouseAnchor = point
                return .trigger(reason: .mouseMoved, timestampMs: event.timestampMs)
            }
            return .ignore

        case let .mouseDown(point):
            guard isDriveModeActive else {
                return .ignore
            }
            mouseAnchor = point
            return .trigger(reason: .mouseClick, timestampMs: event.timestampMs)

        case let .keyDown(keyCode):
            if keyCode == Self.escapeKeyCode {
                if let previousEscape = lastEscapeTimestampMs {
                    let delta = event.timestampMs - previousEscape
                    if delta >= 0 && delta <= doubleEscapeWindowMs {
                        lastEscapeTimestampMs = nil
                        return .trigger(reason: .doubleEscape, timestampMs: event.timestampMs)
                    }
                }
                lastEscapeTimestampMs = event.timestampMs
                if isDriveModeActive && keyPolicy == .anyPhysicalKey {
                    return .trigger(reason: .keyPress, timestampMs: event.timestampMs)
                }
                return .ignore
            }

            guard isDriveModeActive else {
                return .ignore
            }
            if keyPolicy == .anyPhysicalKey {
                return .trigger(reason: .keyPress, timestampMs: event.timestampMs)
            }
            return .ignore
        }
    }
}

/// Lock-protected, wait-free-fast abort & takeover coordinator shared between
/// the passive `CGEventTap` thread, the UDS request threads, and in-flight
/// synthetic input loops.
public final class PhysicalTakeoverState: @unchecked Sendable {
    private struct Storage {
        var isAborted = false
        var isDriveModeActive = false
        var lastEvent: TakeoverEvent?
        var detector: PhysicalTakeoverDetector
        var heldModifierKeyCodes: [UInt16] = []
    }

    private let lock: OSAllocatedUnfairLock<Storage>

    public init(detector: PhysicalTakeoverDetector = PhysicalTakeoverDetector()) {
        self.lock = OSAllocatedUnfairLock(initialState: Storage(detector: detector))
    }

    public var isAborted: Bool {
        lock.withLock { $0.isAborted }
    }

    public var isDriveModeActive: Bool {
        lock.withLock { $0.isDriveModeActive }
    }

    public var lastEvent: TakeoverEvent? {
        lock.withLock { $0.lastEvent }
    }

    public func setDriveModeActive(
        _ active: Bool,
        anchorPoint: PhysicalTakeoverPoint? = nil,
        jitterThresholdPoints: Double? = nil,
        doubleEscapeWindowMs: Int64? = nil
    ) {
        lock.withLock { state in
            state.isDriveModeActive = active
            if jitterThresholdPoints != nil || doubleEscapeWindowMs != nil {
                state.detector = PhysicalTakeoverDetector(
                    jitterThresholdPoints: jitterThresholdPoints ?? state.detector.jitterThresholdPoints,
                    doubleEscapeWindowMs: doubleEscapeWindowMs ?? state.detector.doubleEscapeWindowMs,
                    keyPolicy: state.detector.keyPolicy,
                    initialMouseAnchor: anchorPoint
                )
            } else {
                state.detector.reset(anchorPoint: anchorPoint)
            }
        }
    }

    /// Evaluates an incoming HID event atomically.
    ///
    /// Returns a `TakeoverEvent` if this event newly triggered an abort (or
    /// escalated to `.doubleEscape`), or `nil` if ignored / already aborted.
    public func handleEvent(_ event: PhysicalInputEvent) -> TakeoverEvent? {
        lock.withLock { state in
            let decision = state.detector.evaluate(event, isDriveModeActive: state.isDriveModeActive)
            guard case let .trigger(reason, timestampMs) = decision else {
                return nil
            }
            let takeover = TakeoverEvent(reason: reason, timestampMs: timestampMs)
            let alreadyAborted = state.isAborted
            state.isAborted = true
            state.lastEvent = takeover
            if !alreadyAborted || reason == .doubleEscape {
                return takeover
            }
            return nil
        }
    }

    /// Explicitly sets the aborted flag (for out-of-band `abort` RPC calls).
    public func markAborted(reason: TakeoverReason = .manualAbort, timestampMs: Int64) -> TakeoverEvent {
        lock.withLock { state in
            let event = TakeoverEvent(reason: reason, timestampMs: timestampMs)
            state.isAborted = true
            state.lastEvent = event
            return event
        }
    }

    /// Clears the aborted state and resets detector anchors/timers.
    public func reset(anchorPoint: PhysicalTakeoverPoint? = nil) {
        lock.withLock { state in
            state.isAborted = false
            state.lastEvent = nil
            state.detector.reset(anchorPoint: anchorPoint)
        }
    }

    /// Records a synthetic modifier key as currently held down.
    public func noteModifierPressed(_ keyCode: UInt16) {
        lock.withLock { state in
            if !state.heldModifierKeyCodes.contains(keyCode) {
                state.heldModifierKeyCodes.append(keyCode)
            }
        }
    }

    /// Records a synthetic modifier key as released.
    public func noteModifierReleased(_ keyCode: UInt16) {
        lock.withLock { state in
            state.heldModifierKeyCodes.removeAll { $0 == keyCode }
        }
    }

    /// Atomically drains and returns all currently held synthetic modifier key codes
    /// in reverse press order so the caller can release them immediately on takeover.
    public func drainHeldModifierKeyCodes() -> [UInt16] {
        lock.withLock { state in
            let held = Array(state.heldModifierKeyCodes.reversed())
            state.heldModifierKeyCodes.removeAll()
            return held
        }
    }
}
