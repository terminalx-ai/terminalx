import CoreGraphics
import Foundation
import TerminalXComputerUseMacOSCore

/// Passive `.listenOnly` `CGEvent.tapCreate` monitor active during `Drive` mode.
///
/// Observes global HID mouse moves, clicks, and key presses on a dedicated
/// background `CFRunLoop` thread without intercepting or delaying user input.
/// Any unmarked physical event matching `PhysicalTakeoverDetector` immediately
/// flips `PhysicalTakeoverState.isAborted`, releases held synthetic modifiers,
/// and invokes `onTakeover` to emit an out-of-band UDS notification.
final class PhysicalTakeoverTapMonitor: @unchecked Sendable {
    private final class TapContext: @unchecked Sendable {
        let state: PhysicalTakeoverState
        let onTakeover: @Sendable (TakeoverEvent) -> Void
        private let tapLock = NSLock()
        private var tapPort: CFMachPort?

        init(state: PhysicalTakeoverState, onTakeover: @escaping @Sendable (TakeoverEvent) -> Void) {
            self.state = state
            self.onTakeover = onTakeover
        }

        func setTapPort(_ port: CFMachPort?) {
            tapLock.lock()
            tapPort = port
            tapLock.unlock()
        }

        func currentTapPort() -> CFMachPort? {
            tapLock.lock()
            defer { tapLock.unlock() }
            return tapPort
        }
    }

    private struct LifecycleState {
        var active = false
        var tapPort: CFMachPort?
        var runLoop: CFRunLoop?
        var warning: String?
    }

    private let takeoverState: PhysicalTakeoverState
    private let onTakeover: @Sendable (TakeoverEvent) -> Void
    private let lifecycleLock = NSLock()
    private var lifecycle = LifecycleState()

    init(
        takeoverState: PhysicalTakeoverState,
        onTakeover: @escaping @Sendable (TakeoverEvent) -> Void
    ) {
        self.takeoverState = takeoverState
        self.onTakeover = onTakeover
    }

    deinit {
        stop()
    }

    private func withLifecycleLock<T>(_ body: (inout LifecycleState) -> T) -> T {
        lifecycleLock.lock()
        defer { lifecycleLock.unlock() }
        return body(&lifecycle)
    }

    var isActive: Bool {
        withLifecycleLock { $0.active }
    }

    var lastWarning: String? {
        withLifecycleLock { $0.warning }
    }

    /// Starts the passive `.listenOnly` HID event tap if not already running.
    ///
    /// Returns `(active: true, warning: nil)` on success, or degrades gracefully
    /// with `(active: false, warning: ...)` if macOS refuses tap creation.
    @discardableResult
    func start() -> (active: Bool, warning: String?) {
        let alreadyActive = withLifecycleLock { $0.active }
        if alreadyActive {
            return (true, nil)
        }

        let context = TapContext(state: takeoverState, onTakeover: onTakeover)
        let retainedContext = Unmanaged.passRetained(context)
        let mask: CGEventMask =
            (1 << CGEventType.mouseMoved.rawValue) |
            (1 << CGEventType.leftMouseDown.rawValue) |
            (1 << CGEventType.rightMouseDown.rawValue) |
            (1 << CGEventType.otherMouseDown.rawValue) |
            (1 << CGEventType.leftMouseDragged.rawValue) |
            (1 << CGEventType.rightMouseDragged.rawValue) |
            (1 << CGEventType.otherMouseDragged.rawValue) |
            (1 << CGEventType.keyDown.rawValue)

        let callback: CGEventTapCallBack = { _, type, event, userInfo in
            guard let userInfo else {
                return Unmanaged.passUnretained(event)
            }
            let ctx = Unmanaged<TapContext>.fromOpaque(userInfo).takeUnretainedValue()

            if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
                if let tap = ctx.currentTapPort() {
                    CGEvent.tapEnable(tap: tap, enable: true)
                }
                return Unmanaged.passUnretained(event)
            }

            let userData = event.getIntegerValueField(.eventSourceUserData)
            let timestampMs = Int64((Date().timeIntervalSince1970 * 1_000.0).rounded())
            let inputEvent: PhysicalInputEvent?

            switch type {
            case .mouseMoved, .leftMouseDragged, .rightMouseDragged, .otherMouseDragged:
                let loc = event.location
                inputEvent = PhysicalInputEvent(
                    kind: .mouseMoved(PhysicalTakeoverPoint(x: Double(loc.x), y: Double(loc.y))),
                    eventSourceUserData: userData,
                    timestampMs: timestampMs
                )
            case .leftMouseDown, .rightMouseDown, .otherMouseDown:
                let loc = event.location
                inputEvent = PhysicalInputEvent(
                    kind: .mouseDown(PhysicalTakeoverPoint(x: Double(loc.x), y: Double(loc.y))),
                    eventSourceUserData: userData,
                    timestampMs: timestampMs
                )
            case .keyDown:
                let keyCode = UInt16(truncatingIfNeeded: event.getIntegerValueField(.keyboardEventKeycode))
                inputEvent = PhysicalInputEvent(
                    kind: .keyDown(keyCode: keyCode),
                    eventSourceUserData: userData,
                    timestampMs: timestampMs
                )
            default:
                inputEvent = nil
            }

            if let inputEvent, let triggered = ctx.state.handleEvent(inputEvent) {
                ctx.onTakeover(triggered)
            }

            return Unmanaged.passUnretained(event)
        }

        let createdTap: CFMachPort? =
            CGEvent.tapCreate(
                tap: .cghidEventTap,
                place: .headInsertEventTap,
                options: .listenOnly,
                eventsOfInterest: mask,
                callback: callback,
                userInfo: retainedContext.toOpaque()
            ) ?? CGEvent.tapCreate(
                tap: .cgSessionEventTap,
                place: .headInsertEventTap,
                options: .listenOnly,
                eventsOfInterest: mask,
                callback: callback,
                userInfo: retainedContext.toOpaque()
            )

        guard let tapPort = createdTap,
              let runLoopSource = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, tapPort, 0)
        else {
            retainedContext.release()
            let warning = "Failed to initialize passive CGEventTap physical-takeover monitor (verify Accessibility/Input Monitoring permission); Drive mode retains global shortcut and explicit abort."
            withLifecycleLock { state in
                state.active = false
                state.warning = warning
            }
            return (false, warning)
        }

        context.setTapPort(tapPort)

        let ready = DispatchSemaphore(value: 0)
        let box = TapRunLoopBox(
            tapPort: tapPort,
            runLoopSource: runLoopSource,
            retainedContext: retainedContext
        )

        Thread.detachNewThread { [weak self] in
            let currentRunLoop = CFRunLoopGetCurrent()
            CFRunLoopAddSource(currentRunLoop, box.runLoopSource, .commonModes)
            CGEvent.tapEnable(tap: box.tapPort, enable: true)
            self?.withLifecycleLock { state in
                state.active = true
                state.tapPort = box.tapPort
                state.runLoop = currentRunLoop
                state.warning = nil
            }
            ready.signal()
            CFRunLoopRun()
            CGEvent.tapEnable(tap: box.tapPort, enable: false)
            CFRunLoopRemoveSource(currentRunLoop, box.runLoopSource, .commonModes)
            CFMachPortInvalidate(box.tapPort)
            box.retainedContext.release()
        }

        _ = ready.wait(timeout: .now() + 1.0)
        return (true, nil)
    }

    func stop() {
        let snapshot: (CFMachPort?, CFRunLoop?) = withLifecycleLock { state in
            let result = (state.tapPort, state.runLoop)
            state.active = false
            state.tapPort = nil
            state.runLoop = nil
            return result
        }
        if let tapPort = snapshot.0 {
            CGEvent.tapEnable(tap: tapPort, enable: false)
        }
        if let runLoop = snapshot.1 {
            CFRunLoopStop(runLoop)
        }
    }

    /// Releases any currently held synthetic modifier keys by posting key-up
    /// `CGEvent`s stamped with `TerminalXSyntheticEventMarker`.
    static func releaseSyntheticModifiers(_ keyCodes: [UInt16]) {
        guard !keyCodes.isEmpty else { return }
        for keyCode in keyCodes {
            if let event = CGEvent(keyboardEventSource: nil, virtualKey: CGKeyCode(keyCode), keyDown: false) {
                event.setIntegerValueField(.eventSourceUserData, value: TerminalXSyntheticEventMarker)
                event.flags = []
                event.post(tap: .cghidEventTap)
            }
        }
    }
}

private final class TapRunLoopBox: @unchecked Sendable {
    let tapPort: CFMachPort
    let runLoopSource: CFRunLoopSource
    let retainedContext: Unmanaged<AnyObject>

    init<T: AnyObject>(
        tapPort: CFMachPort,
        runLoopSource: CFRunLoopSource,
        retainedContext: Unmanaged<T>
    ) {
        self.tapPort = tapPort
        self.runLoopSource = runLoopSource
        self.retainedContext = Unmanaged.passUnretained(retainedContext.takeUnretainedValue())
        _ = self.retainedContext.retain()
        retainedContext.release()
    }
}
