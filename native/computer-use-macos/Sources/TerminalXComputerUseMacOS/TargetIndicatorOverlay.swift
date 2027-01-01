import AppKit
import CoreGraphics
import Darwin
import Foundation

struct IndicatorOverlayArguments: Sendable {
    static let defaultTimeoutMs: UInt64 = 15_000
    static let minTimeoutMs: UInt64 = 50
    static let maxTimeoutMs: UInt64 = 30_000
    static let defaultRimWidth: CGFloat = 2.5
    static let minRimWidth: CGFloat = 1.0
    static let maxRimWidth: CGFloat = 6.0
    static let defaultCornerRadius: CGFloat = 10.0

    let cgRect: CGRect
    let timeoutMs: UInt64
    let windowId: CGWindowID?
    let rimWidth: CGFloat
    let cornerRadius: CGFloat

    static func parse(_ arguments: [String]) throws -> IndicatorOverlayArguments {
        var x: Double?
        var y: Double?
        var width: Double?
        var height: Double?
        var timeoutMs: UInt64 = defaultTimeoutMs
        var windowId: CGWindowID?
        var rimWidth: CGFloat = defaultRimWidth
        var cornerRadius: CGFloat = defaultCornerRadius

        var index = 0
        while index < arguments.count {
            let flag = arguments[index]
            func nextValue() throws -> String {
                let valueIndex = index + 1
                guard valueIndex < arguments.count else {
                    throw IndicatorOverlayError.invalidArguments("missing value for \(flag)")
                }
                index += 1
                return arguments[valueIndex]
            }

            switch flag {
            case "--x":
                let raw = try nextValue()
                guard let parsed = Double(raw), parsed.isFinite else {
                    throw IndicatorOverlayError.invalidArguments("invalid --x value")
                }
                x = parsed
            case "--y":
                let raw = try nextValue()
                guard let parsed = Double(raw), parsed.isFinite else {
                    throw IndicatorOverlayError.invalidArguments("invalid --y value")
                }
                y = parsed
            case "--width":
                let raw = try nextValue()
                guard let parsed = Double(raw), parsed.isFinite, parsed > 0 else {
                    throw IndicatorOverlayError.invalidArguments("invalid --width value (must be > 0)")
                }
                width = parsed
            case "--height":
                let raw = try nextValue()
                guard let parsed = Double(raw), parsed.isFinite, parsed > 0 else {
                    throw IndicatorOverlayError.invalidArguments("invalid --height value (must be > 0)")
                }
                height = parsed
            case "--timeout-ms":
                let raw = try nextValue()
                guard let parsed = UInt64(raw) else {
                    throw IndicatorOverlayError.invalidArguments("invalid --timeout-ms value")
                }
                timeoutMs = min(max(parsed, minTimeoutMs), maxTimeoutMs)
            case "--window-id":
                let raw = try nextValue()
                guard let parsed = UInt32(raw) else {
                    throw IndicatorOverlayError.invalidArguments("invalid --window-id value")
                }
                windowId = CGWindowID(parsed)
            case "--rim-width":
                let raw = try nextValue()
                guard let parsed = Double(raw), parsed.isFinite, parsed > 0 else {
                    throw IndicatorOverlayError.invalidArguments("invalid --rim-width value")
                }
                rimWidth = CGFloat(min(max(parsed, Double(minRimWidth)), Double(maxRimWidth)))
            case "--corner-radius":
                let raw = try nextValue()
                guard let parsed = Double(raw), parsed.isFinite, parsed >= 0 else {
                    throw IndicatorOverlayError.invalidArguments("invalid --corner-radius value")
                }
                cornerRadius = CGFloat(min(parsed, 24.0))
            default:
                throw IndicatorOverlayError.invalidArguments("unknown option: \(flag)")
            }
            index += 1
        }

        guard let x, let y, let width, let height else {
            throw IndicatorOverlayError.invalidArguments("required flags: --x <f64> --y <f64> --width <f64> --height <f64>")
        }

        return IndicatorOverlayArguments(
            cgRect: CGRect(x: x, y: y, width: width, height: height),
            timeoutMs: timeoutMs,
            windowId: windowId,
            rimWidth: rimWidth,
            cornerRadius: cornerRadius
        )
    }
}

enum IndicatorOverlayError: Error, CustomStringConvertible {
    case invalidArguments(String)

    var description: String {
        switch self {
        case let .invalidArguments(detail):
            return detail
        }
    }
}

/// Convert a CoreGraphics global screen rectangle (top-left origin on the
/// primary display, Y increasing downward) into AppKit screen coordinates
/// (bottom-left origin on the primary display, Y increasing upward).
@MainActor
func appKitFrameFromCoreGraphicsRect(_ cgRect: CGRect) -> CGRect {
    let mainDisplayBounds = CGDisplayBounds(CGMainDisplayID())
    let primaryHeight: CGFloat
    if mainDisplayBounds.height > 0 && mainDisplayBounds.height.isFinite {
        primaryHeight = mainDisplayBounds.height
    } else if let primaryScreen = NSScreen.screens.first(where: { $0.frame.origin == .zero }) ?? NSScreen.screens.first {
        primaryHeight = primaryScreen.frame.height
    } else {
        return cgRect
    }

    return CGRect(
        x: cgRect.origin.x,
        y: primaryHeight - cgRect.origin.y - cgRect.size.height,
        width: cgRect.size.width,
        height: cgRect.size.height
    )
}

/// Look up the live on-screen CoreGraphics bounds for `windowId`.
/// Returns `nil` when the window no longer exists, is hidden/minimized,
/// is on another Space (not on-screen), or has invalid bounds.
func liveOnScreenWindowBounds(for windowId: CGWindowID) -> CGRect? {
    guard let infos = CGWindowListCopyWindowInfo([.optionIncludingWindow], windowId) as? [[String: Any]],
          let info = infos.first
    else {
        return nil
    }
    let isOnScreen = (info[kCGWindowIsOnscreen as String] as? NSNumber)?.boolValue ?? false
    guard isOnScreen else {
        return nil
    }
    let alpha = (info[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1.0
    guard alpha > 0.01 else {
        return nil
    }
    guard let boundsDict = info[kCGWindowBounds as String] as? NSDictionary,
          let bounds = CGRect(dictionaryRepresentation: boundsDict),
          bounds.origin.x.isFinite,
          bounds.origin.y.isFinite,
          bounds.size.width.isFinite,
          bounds.size.height.isFinite,
          bounds.size.width > 0,
          bounds.size.height > 0
    else {
        return nil
    }
    return bounds
}

/// Borderless, click-through, non-activating floating panel that never steals
/// key or main focus from the user's active app.
@MainActor
final class NonActivatingIndicatorPanel: NSPanel {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }

    init(contentRect: NSRect, anchoredToWindow: Bool) {
        super.init(
            contentRect: contentRect,
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        isOpaque = false
        backgroundColor = .clear
        hasShadow = false
        ignoresMouseEvents = true
        hidesOnDeactivate = false
        isFloatingPanel = true
        becomesKeyOnlyIfNeeded = false
        isMovable = false
        isMovableByWindowBackground = false
        isReleasedWhenClosed = false
        animationBehavior = .none
        level = .floating
        if anchoredToWindow {
            // Anchored to a specific window on one Space: stay on that Space only
            // so the rim never floats over unrelated Spaces.
            collectionBehavior = [.fullScreenAuxiliary, .ignoresCycle]
        } else {
            collectionBehavior = [.moveToActiveSpace, .fullScreenAuxiliary, .ignoresCycle]
        }
    }
}

/// Draws a crisp rounded Onyx accent border rim around the target window.
@MainActor
final class TargetIndicatorRimView: NSView {
    // Onyx primary accent (#2F71E3)
    private static let onyxAccentR: CGFloat = 47.0 / 255.0
    private static let onyxAccentG: CGFloat = 113.0 / 255.0
    private static let onyxAccentB: CGFloat = 227.0 / 255.0

    private let rimWidth: CGFloat
    private let cornerRadius: CGFloat

    init(frame: NSRect, rimWidth: CGFloat, cornerRadius: CGFloat) {
        self.rimWidth = rimWidth
        self.cornerRadius = cornerRadius
        super.init(frame: frame)
        wantsLayer = true
        layer?.backgroundColor = NSColor.clear.cgColor
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    override var isOpaque: Bool { false }

    override func hitTest(_ point: NSPoint) -> NSView? {
        nil
    }

    override func draw(_ dirtyRect: NSRect) {
        NSColor.clear.setFill()
        dirtyRect.fill()

        let minSide = min(bounds.width, bounds.height)
        guard minSide > 2.0 else { return }

        let strokeWidth = max(1.0, min(rimWidth, minSide / 4.0))
        let outerHaloInset = (strokeWidth + 2.0) / 2.0
        let primaryInset = strokeWidth / 2.0 + 1.0
        let primaryRect = bounds.insetBy(dx: primaryInset, dy: primaryInset)
        guard primaryRect.width > 0 && primaryRect.height > 0 else { return }

        let radius = max(0, min(cornerRadius, min(primaryRect.width, primaryRect.height) / 2.0))

        // Subtle outer Onyx glow halo for visibility over dark chrome.
        let haloRect = bounds.insetBy(dx: outerHaloInset, dy: outerHaloInset)
        if haloRect.width > 0 && haloRect.height > 0 {
            let haloRadius = max(0, min(cornerRadius + 0.5, min(haloRect.width, haloRect.height) / 2.0))
            let haloPath = NSBezierPath(roundedRect: haloRect, xRadius: haloRadius, yRadius: haloRadius)
            haloPath.lineWidth = strokeWidth + 2.0
            NSColor(
                srgbRed: Self.onyxAccentR,
                green: Self.onyxAccentG,
                blue: Self.onyxAccentB,
                alpha: 0.28
            ).setStroke()
            haloPath.stroke()
        }

        // Crisp primary Onyx accent border rim.
        let primaryPath = NSBezierPath(roundedRect: primaryRect, xRadius: radius, yRadius: radius)
        primaryPath.lineWidth = strokeWidth
        NSColor(
            srgbRed: Self.onyxAccentR,
            green: Self.onyxAccentG,
            blue: Self.onyxAccentB,
            alpha: 0.94
        ).setStroke()
        primaryPath.stroke()

        // Subtle inner highlight hairline for contrast over bright surfaces.
        let innerRect = primaryRect.insetBy(dx: strokeWidth * 0.5 + 0.5, dy: strokeWidth * 0.5 + 0.5)
        if innerRect.width > 2.0 && innerRect.height > 2.0 {
            let innerRadius = max(0, min(max(0, radius - 1.5), min(innerRect.width, innerRect.height) / 2.0))
            let innerPath = NSBezierPath(roundedRect: innerRect, xRadius: innerRadius, yRadius: innerRadius)
            innerPath.lineWidth = 0.75
            NSColor(white: 1.0, alpha: 0.22).setStroke()
            innerPath.stroke()
        }
    }
}

@MainActor
private final class TargetIndicatorRuntime: NSObject, NSApplicationDelegate {
    private let args: IndicatorOverlayArguments
    private var panel: NonActivatingIndicatorPanel?
    private var timeoutWorkItem: DispatchWorkItem?
    private var sigTermSource: DispatchSourceSignal?
    private var sigIntSource: DispatchSourceSignal?
    private var terminating = false

    init(args: IndicatorOverlayArguments) {
        self.args = args
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        installSignalHandlers()
        installTimeoutWatchdog()
        installStdinMonitor()

        guard !NSScreen.screens.isEmpty else {
            terminateCleanly()
            return
        }

        let targetCgRect: CGRect
        if let windowId = args.windowId {
            // Validate the target window still exists on screen and use its live
            // CoreGraphics bounds; exit cleanly if it is closed or on another Space.
            guard let liveBounds = liveOnScreenWindowBounds(for: windowId) else {
                terminateCleanly()
                return
            }
            targetCgRect = liveBounds
        } else {
            targetCgRect = args.cgRect
        }

        let panelFrame = appKitFrameFromCoreGraphicsRect(targetCgRect)
        let panel = NonActivatingIndicatorPanel(
            contentRect: panelFrame,
            anchoredToWindow: args.windowId != nil
        )
        let rimView = TargetIndicatorRimView(
            frame: NSRect(origin: .zero, size: panelFrame.size),
            rimWidth: args.rimWidth,
            cornerRadius: args.cornerRadius
        )
        panel.contentView = rimView
        self.panel = panel

        // Non-activating presentation ONLY: never call makeKeyAndOrderFront or NSApp.activate.
        panel.orderFrontRegardless()
        emitReadyAck()
    }

    private func emitReadyAck() {
        let ack = "READY\n"
        ack.withCString { ptr in
            let len = strlen(ptr)
            var written = 0
            while written < len {
                let n = Darwin.write(STDOUT_FILENO, ptr.advanced(by: written), len - written)
                if n > 0 {
                    written += n
                } else if n < 0 && errno == EINTR {
                    continue
                } else {
                    break
                }
            }
        }
    }

    func applicationWillTerminate(_ notification: Notification) {
        teardown()
    }

    private func installSignalHandlers() {
        signal(SIGTERM, SIG_IGN)
        let term = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
        term.setEventHandler { [weak self] in
            MainActor.assumeIsolated {
                self?.terminateCleanly()
            }
        }
        term.resume()
        sigTermSource = term

        signal(SIGINT, SIG_IGN)
        let interrupt = DispatchSource.makeSignalSource(signal: SIGINT, queue: .main)
        interrupt.setEventHandler { [weak self] in
            MainActor.assumeIsolated {
                self?.terminateCleanly()
            }
        }
        interrupt.resume()
        sigIntSource = interrupt
    }

    private func installTimeoutWatchdog() {
        let timeoutMs = Int(args.timeoutMs)
        let workItem = DispatchWorkItem { [weak self] in
            MainActor.assumeIsolated {
                self?.terminateCleanly()
            }
        }
        timeoutWorkItem = workItem
        DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(timeoutMs), execute: workItem)

        // Hard background failsafe so an orphaned rim can never outlive its ceiling.
        DispatchQueue.global(qos: .utility).asyncAfter(
            deadline: .now() + .milliseconds(timeoutMs + 500)
        ) {
            _exit(0)
        }
    }

    private func installStdinMonitor() {
        DispatchQueue.global(qos: .userInitiated).async {
            var buffer = [UInt8](repeating: 0, count: 256)
            while true {
                let bytesRead = Darwin.read(STDIN_FILENO, &buffer, buffer.count)
                if bytesRead == 0 {
                    // EOF: parent dropped its stdin pipe or exited.
                    break
                }
                if bytesRead < 0 {
                    if errno == EINTR {
                        continue
                    }
                    break
                }
                if let command = String(bytes: buffer[0..<bytesRead], encoding: .utf8)?
                    .trimmingCharacters(in: .whitespacesAndNewlines)
                    .lowercased(),
                   command == "hide" || command == "quit" || command == "exit" {
                    break
                }
            }
            DispatchQueue.main.async {
                MainActor.assumeIsolated {
                    NSApp.terminate(nil)
                }
            }
            DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + .milliseconds(50)) {
                _exit(0)
            }
        }
    }

    private func terminateCleanly() {
        guard !terminating else { return }
        terminating = true
        teardown()
        NSApp.terminate(nil)
        // NSApp.terminate(nil) can defer if invoked during applicationDidFinishLaunching
        // before the main run loop begins; guarantee a clean status-0 exit.
        DispatchQueue.main.async {
            NSApp.terminate(nil)
            exit(0)
        }
    }

    private func teardown() {
        timeoutWorkItem?.cancel()
        timeoutWorkItem = nil
        sigTermSource?.cancel()
        sigTermSource = nil
        sigIntSource?.cancel()
        sigIntSource = nil
        if let panel {
            panel.orderOut(nil)
            panel.close()
            self.panel = nil
        }
    }
}

/// Manages a non-activating target-window indicator rim inside the long-lived
/// `--agent` helper process so `showIndicator` / `hideIndicator` RPCs avoid
/// spawning a fresh AppKit subprocess on every action.
@MainActor
final class InBandTargetIndicatorController {
    static let shared = InBandTargetIndicatorController()

    private var panel: NonActivatingIndicatorPanel?
    private var timeoutWorkItem: DispatchWorkItem?

    func show(
        cgRect: CGRect?,
        windowId: CGWindowID?,
        timeoutMs: UInt64 = IndicatorOverlayArguments.defaultTimeoutMs,
        rimWidth: CGFloat = IndicatorOverlayArguments.defaultRimWidth,
        cornerRadius: CGFloat = IndicatorOverlayArguments.defaultCornerRadius
    ) -> Bool {
        hide()
        guard !NSScreen.screens.isEmpty else {
            return false
        }

        let targetCgRect: CGRect
        if let windowId {
            guard let liveBounds = liveOnScreenWindowBounds(for: windowId) else {
                return false
            }
            targetCgRect = liveBounds
        } else if let cgRect,
                  cgRect.origin.x.isFinite,
                  cgRect.origin.y.isFinite,
                  cgRect.size.width.isFinite,
                  cgRect.size.height.isFinite,
                  cgRect.size.width > 0,
                  cgRect.size.height > 0 {
            targetCgRect = cgRect
        } else {
            return false
        }

        let clampedTimeoutMs = min(
            max(timeoutMs, IndicatorOverlayArguments.minTimeoutMs),
            IndicatorOverlayArguments.maxTimeoutMs
        )
        let clampedRimWidth = min(
            max(rimWidth, IndicatorOverlayArguments.minRimWidth),
            IndicatorOverlayArguments.maxRimWidth
        )
        let clampedCornerRadius = min(max(cornerRadius, 0), 24.0)

        let panelFrame = appKitFrameFromCoreGraphicsRect(targetCgRect)
        let panel = NonActivatingIndicatorPanel(
            contentRect: panelFrame,
            anchoredToWindow: windowId != nil
        )
        let rimView = TargetIndicatorRimView(
            frame: NSRect(origin: .zero, size: panelFrame.size),
            rimWidth: clampedRimWidth,
            cornerRadius: clampedCornerRadius
        )
        panel.contentView = rimView
        self.panel = panel
        panel.orderFrontRegardless()

        let workItem = DispatchWorkItem { [weak self] in
            MainActor.assumeIsolated {
                self?.hide()
            }
        }
        timeoutWorkItem = workItem
        DispatchQueue.main.asyncAfter(
            deadline: .now() + .milliseconds(Int(clampedTimeoutMs)),
            execute: workItem
        )
        return true
    }

    func hide() {
        timeoutWorkItem?.cancel()
        timeoutWorkItem = nil
        if let panel {
            panel.orderOut(nil)
            panel.close()
            self.panel = nil
        }
    }
}

@MainActor
func runTargetIndicatorOverlay(arguments: [String]) {
    let parsed: IndicatorOverlayArguments
    do {
        parsed = try IndicatorOverlayArguments.parse(arguments)
    } catch {
        fputs(
            "usage: terminalx-computer-use-macos show-indicator --x <f64> --y <f64> --width <f64> --height <f64> [--timeout-ms <u64>] [--window-id <u32>] [--rim-width <f64>] [--corner-radius <f64>]\nerror: \(error)\n",
            stderr
        )
        exit(2)
    }

    let app = NSApplication.shared
    // Accessory policy: no Dock icon, no menu bar, never activates.
    app.setActivationPolicy(.accessory)
    let delegate = TargetIndicatorRuntime(args: parsed)
    app.delegate = delegate
    withExtendedLifetime(delegate) {
        app.run()
    }
}
