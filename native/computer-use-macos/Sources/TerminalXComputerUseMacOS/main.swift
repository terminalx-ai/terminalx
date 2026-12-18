import AppKit
import ApplicationServices
import CoreGraphics
import Darwin
import Foundation
import ImageIO
import TerminalXComputerUseMacOSCore
import os
import ScreenCaptureKit
import Security

private let providerName = "terminalx-computer-use-macos"
// Why: read before anything else runs. Once the launcher dies this process is
// re-parented to launchd, and a later getppid() would name the wrong process.
private let helperLauncherPid: pid_t = getppid()

/// The helper bundle the drag tile may offer: the one TerminalX named with
/// `--drag-source`, only if it is signed, intact, and runs exactly this
/// code. See `DragSource`.
private let verifiedDragSource: URL? = {
    guard let path = DragSource.path(in: CommandLine.arguments) else { return nil }
    let url = URL(fileURLWithPath: path)
    return DragSource.accepts(candidateCdhash: verifiedCdhash(ofBundleAt: url), ownCdhash: ownVerifiedCdhash()) ? url : nil
}()

private func cdhash(of code: SecStaticCode) -> Data? {
    var information: CFDictionary?
    guard SecCodeCopySigningInformation(code, SecCSFlags(rawValue: kSecCSSigningInformation), &information) == errSecSuccess else {
        return nil
    }
    return (information as? [String: Any])?[kSecCodeInfoUnique as String] as? Data
}

private func verifiedCdhash(ofBundleAt url: URL) -> Data? {
    var code: SecStaticCode?
    guard SecStaticCodeCreateWithPath(url as CFURL, [], &code) == errSecSuccess, let code else { return nil }
    let flags = SecCSFlags(rawValue: kSecCSStrictValidate | kSecCSCheckAllArchitectures | kSecCSCheckNestedCode | kSecCSRestrictSymlinks)
    guard SecStaticCodeCheckValidity(code, flags, nil) == errSecSuccess else { return nil }
    return cdhash(of: code)
}

private func ownVerifiedCdhash() -> Data? {
    var selfCode: SecCode?
    var staticCode: SecStaticCode?
    guard SecCodeCopySelf([], &selfCode) == errSecSuccess, let selfCode,
          SecCodeCheckValidity(selfCode, [], nil) == errSecSuccess,
          SecCodeCopyStaticCode(selfCode, [], &staticCode) == errSecSuccess, let staticCode
    else {
        return nil
    }
    return cdhash(of: staticCode)
}
private let providerVersion = "1.0.0"
private let providerProtocolVersion = 1

struct Request: Decodable {
    let id: Int
    let method: String
    let params: [String: JSONValue]?
    let token: String?
}

enum JSONValue: Decodable {
    case string(String)
    case number(Double)
    case bool(Bool)
    case object([String: JSONValue])
    case array([JSONValue])
    case null

    init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if container.decodeNil() {
            self = .null
        } else if let value = try? container.decode(Bool.self) {
            self = .bool(value)
        } else if let value = try? container.decode(Double.self) {
            self = .number(value)
        } else if let value = try? container.decode(String.self) {
            self = .string(value)
        } else if let value = try? container.decode([JSONValue].self) {
            self = .array(value)
        } else {
            self = .object(try container.decode([String: JSONValue].self))
        }
    }

    var string: String? {
        if case let .string(value) = self { return value }
        return nil
    }

    var number: Double? {
        if case let .number(value) = self { return value }
        return nil
    }

    var bool: Bool? {
        if case let .bool(value) = self { return value }
        return nil
    }
}

enum ProviderError: Error {
    case coded(String, String)

    var code: String {
        switch self {
        case let .coded(code, _):
            return code
        }
    }

    var message: String {
        switch self {
        case let .coded(_, message):
            return message
        }
    }
}

struct AppDescriptor {
    let name: String
    let bundleId: String?
    let pid: pid_t
    let app: NSRunningApplication

    var needsManualAccessibilityMode: Bool {
        // Chromium/Electron apps often need this private AX mode, but applying it
        // broadly can corrupt native Cocoa app trees into app-root-only nodes.
        guard let bundleId = bundleId?.lowercased() else {
            return false
        }
        return bundleId.hasPrefix("com.google.chrome") ||
            bundleId.hasPrefix("com.microsoft.edgemac") ||
            bundleId.hasPrefix("com.brave.browser") ||
            bundleId.hasPrefix("com.operasoftware.opera") ||
            bundleId.hasPrefix("com.vivaldi.vivaldi") ||
            bundleId == "com.github.electron" ||
            bundleId == "com.tinyspeck.slackmacgap" ||
            bundleId == "com.spotify.client" ||
            bundleId == "com.hnc.discord" ||
            bundleId == "com.microsoft.teams2" ||
            bundleId == "notion.id"
    }

    var isKnownBrowser: Bool {
        let bundle = bundleId?.lowercased() ?? ""
        let appName = name.lowercased()
        return bundle == "com.apple.safari" ||
            bundle == "org.mozilla.firefox" ||
            bundle == "company.thebrowser.browser" ||
            bundle == "app.zen-browser.zen" ||
            bundle.hasPrefix("com.google.chrome") ||
            bundle.hasPrefix("com.microsoft.edgemac") ||
            bundle.hasPrefix("com.brave.browser") ||
            bundle.hasPrefix("com.operasoftware.opera") ||
            bundle.hasPrefix("com.vivaldi.vivaldi") ||
            appName == "safari" ||
            appName == "firefox" ||
            appName == "arc" ||
            appName == "zen" ||
            appName.contains("chrome") ||
            appName.contains("chromium") ||
            appName.contains("edge") ||
            appName.contains("brave") ||
            appName.contains("opera") ||
            appName.contains("vivaldi")
    }
}

final class ElementRecord {
    let index: Int
    let element: AXUIElement
    let localFrame: CGRect?
    let actions: [String]
    let signature: String

    init(index: Int, element: AXUIElement, localFrame: CGRect?, actions: [String], signature: String) {
        self.index = index
        self.element = element
        self.localFrame = localFrame
        self.actions = actions
        self.signature = signature
    }
}

struct Snapshot {
    let id: String
    let app: AppDescriptor
    let windowTitle: String
    let windowBounds: CGRect
    let windowId: CGWindowID
    let windowLayer: Int
    let treeText: String
    let focusedElementId: Int?
    let screenshot: ScreenshotPayload?
    let screenshotStatus: ScreenshotStatus
    let screenshotScale: CGSize
    let screenshotEngine: String?
    let elements: [Int: ElementRecord]
    let truncated: Bool
    let maxDepthReached: Bool

    func withoutScreenshotPayload() -> Snapshot {
        Snapshot(
            id: id,
            app: app,
            windowTitle: windowTitle,
            windowBounds: windowBounds,
            windowId: windowId,
            windowLayer: windowLayer,
            treeText: treeText,
            focusedElementId: focusedElementId,
            screenshot: nil,
            screenshotStatus: .skipped,
            screenshotScale: CGSize(width: 1, height: 1),
            screenshotEngine: nil,
            elements: elements,
            truncated: truncated,
            maxDepthReached: maxDepthReached
        )
    }
}

struct ScreenshotPayload {
    let data: String
    let width: Int
    let height: Int
    let scale: Double
}

struct CapturedImage {
    let image: CGImage
    let engine: String
}

enum ScreenshotStatus {
    case captured
    case skipped
    case withheld(String)
    case failed(String)
}

private struct CachedSnapshotEntry {
    let snapshotId: String
    let keys: [String]
    let createdAt: Date
}

final class Provider {
    private var snapshots: [String: Snapshot] = [:]
    private var snapshotEntries: [CachedSnapshotEntry] = []
    private let trustMode: HelperTrustMode
    private let externalLock: NSLock?
    private var owner: ComputerUseOwner?
    private var ownWindowsAllowedForTests = false
    private var ownAppAllowedBySetting = false
    private var executionMode: ExecutionMode = .drive
    private let takeoverState = PhysicalTakeoverState()
    private lazy var takeoverTap: PhysicalTakeoverTapMonitor = {
        let state = takeoverState
        let sinkLock = notificationSinkLock
        return PhysicalTakeoverTapMonitor(
            takeoverState: state,
            onTakeover: { event in
                let held = state.drainHeldModifierKeyCodes()
                PhysicalTakeoverTapMonitor.releaseSyntheticModifiers(held)
                if let sink = sinkLock.withLock({ $0 }) {
                    sink(event.notificationDictionary())
                }
            }
        )
    }()
    private let screenStream = ScreenStreamController()
    private let notificationSinkLock = OSAllocatedUnfairLock<(@Sendable ([String: Any]) -> Void)?>(initialState: nil)

    init(trustMode: HelperTrustMode, lock: NSLock? = nil) {
        self.trustMode = trustMode
        self.externalLock = lock
    }

    func setNotificationSink(_ sink: (@Sendable ([String: Any]) -> Void)?) {
        notificationSinkLock.withLock { $0 = sink }
    }

    func shutdown() {
        takeoverTap.stop()
        screenStream.stop()
    }

    func abortImmediately(params: [String: JSONValue]) -> [String: Any] {
        let nowMs = currentEpochMs()
        let reason: TakeoverReason = {
            if let raw = params["reason"]?.string, let parsed = TakeoverReason(rawValue: raw) {
                return parsed
            }
            return .manualAbort
        }()
        let event = takeoverState.markAborted(reason: reason, timestampMs: nowMs)
        let held = takeoverState.drainHeldModifierKeyCodes()
        PhysicalTakeoverTapMonitor.releaseSyntheticModifiers(held)
        if params["emitNotification"]?.bool == true,
           let sink = notificationSinkLock.withLock({ $0 }) {
            sink(event.notificationDictionary())
        }
        return [
            "aborted": true,
            "reason": event.reason.rawValue,
            "timestampMs": event.timestampMs,
            "releasedModifiers": held.map { Int($0) },
        ]
    }

    func latestFrameLockFree(params: [String: JSONValue]) throws -> [String: Any] {
        let afterSeq: UInt64?
        if let raw = params["afterSeq"]?.number {
            guard raw >= 0, let parsed = boundedInteger(raw, as: UInt64.self) else {
                throw ProviderError.coded("invalid_argument", "afterSeq is out of range")
            }
            afterSeq = parsed
        } else {
            afterSeq = nil
        }
        let includeData = params["includeData"]?.bool ?? true
        let result = screenStream.latestFrame(afterSeq: afterSeq)
        guard let frame = result.frame else {
            return [
                "available": false,
                "streamRunning": result.running,
                "latestFrameSeq": Int64(bitPattern: result.latestSeq),
            ]
        }
        var payload: [String: Any] = [
            "available": true,
            "streamRunning": result.running,
            "frameSeq": Int64(bitPattern: frame.frameSeq),
            "timestampMs": frame.timestampMs,
            "windowId": frame.windowId.map { Int($0) } ?? NSNull(),
            "displayId": frame.displayId.map { Int($0) } ?? NSNull(),
            "width": frame.width,
            "height": frame.height,
            "format": "jpeg",
            "byteCount": frame.jpegData.count,
            "diffScore": frame.diffScore,
            "thumbnailHash": String(frame.thumbnailHash, radix: 16),
            "scope": frame.captureScope.rawValue,
        ]
        if includeData {
            payload["data"] = frame.jpegData.base64EncodedString()
        }
        return payload
    }

    func streamStatusLockFree() -> [String: Any] {
        var status = screenStream.status().toJSONDictionary()
        status["takeoverMonitorActive"] = takeoverTap.isActive
        status["isAborted"] = takeoverState.isAborted
        if let lastEvent = takeoverState.lastEvent {
            status["lastTakeover"] = lastEvent.notificationDictionary()
        }
        return status
    }

    private func checkNotAborted() throws {
        if takeoverState.isAborted {
            let reason = takeoverState.lastEvent?.reason.rawValue ?? TakeoverReason.manualAbort.rawValue
            throw ProviderError.coded(
                "user_takeover",
                "action aborted due to physical user takeover or explicit abort (\(reason))"
            )
        }
    }

    private func effectiveExecutionMode(_ params: [String: JSONValue]) throws -> ExecutionMode {
        guard let raw = params["mode"]?.string else {
            return executionMode
        }
        guard let parsed = ExecutionMode.parse(raw) else {
            throw ProviderError.coded("invalid_argument", "unsupported execution mode '\(raw)'")
        }
        return parsed
    }

    private func evaluateMode(
        _ mode: ExecutionMode,
        channel: ActionDeliveryChannel,
        action: String
    ) throws -> ExecutionModePolicy.Decision {
        let decision = ExecutionModePolicy.evaluate(mode: mode, channel: channel, action: action)
        if case let .reject(code, message) = decision {
            throw ProviderError.coded(code, message)
        }
        return decision
    }

    private func dryRunActionMetadata(_ preview: DryRunPreviewGeometry) -> [String: Any] {
        var metadata = actionMetadata(path: "dryRun", actionName: preview.plannedChannel.rawValue)
        metadata["dryRun"] = true
        metadata["preview"] = preview.toJSONDictionary()
        return metadata
    }

    private func sleepOutsideProviderLock(milliseconds: Int) {
        guard milliseconds > 0 else { return }
        let duration = TimeInterval(milliseconds) / 1_000
        if let externalLock {
            externalLock.unlock()
            defer { externalLock.lock() }
            Thread.sleep(forTimeInterval: duration)
        } else {
            Thread.sleep(forTimeInterval: duration)
        }
    }

    private func recoverWindow(
        _ app: AppDescriptor,
        windowId: CGWindowID? = nil,
        windowBounds: CGRect? = nil
    ) throws {
        try recoverWindowImpl(
            app,
            windowId: windowId,
            windowBounds: windowBounds,
            sleepOutsideLock: { [self] ms in
                self.sleepOutsideProviderLock(milliseconds: ms)
            }
        )
    }

    /// The authenticated peer: the app whose windows this helper never acts on.
    func setOwner(_ owner: ComputerUseOwner) {
        self.owner = owner
    }

    private func protectedReason(pid: pid_t, bundleId: String?) -> OwnAppProtection.Reason? {
        OwnAppProtection.protectedReason(
            targetPid: pid,
            targetBundleId: bundleId,
            owner: owner,
            ownWindowsAllowedForTests: ownWindowsAllowedForTests,
            allowOwnApp: ownAppAllowedBySetting
        )
    }

    /// Synthetic keys go to whatever holds the keyboard focus, not to the app
    /// named in the request. Checked before every key so a TerminalX dialog
    /// that takes the focus mid-way receives nothing further.
    private func refuseKeyboardIntoProtectedApp() throws {
        try checkNotAborted()
        // Why: the accessibility focus is what the target-focus check before
        // this one read, so the two cannot disagree about a window that was
        // only just brought forward; the workspace answers when it is silent.
        let focusedApp = copyElement(AXUIElementCreateSystemWide(), kAXFocusedApplicationAttribute as String)
        guard let pid = focusedApp.flatMap(pidAttribute)
            ?? NSWorkspace.shared.frontmostApplication?.processIdentifier
        else {
            return
        }
        let bundleId = NSRunningApplication(processIdentifier: pid)?.bundleIdentifier
        if protectedReason(pid: pid, bundleId: bundleId) != nil {
            throw ProviderError.coded(OwnAppProtection.errorCode, OwnAppProtection.keyboardRefusal)
        }
        if let bundleId, OwnAppProtection.isBlockedBundleId(bundleId) {
            throw ProviderError.coded("app_blocked", "app '\(bundleId)' is blocked for safety")
        }
    }

    func handle(method: String, params: [String: JSONValue]) throws -> Any {
        switch method {
        case "handshake":
            // Why: only the handshake, which the app sends itself and never
            // forwards from a command-line caller, can ask for the test
            // escape hatch or reflect the user's Settings → Experimental
            // computerUseOwnApp toggle.
            ownWindowsAllowedForTests = OwnAppProtection.honorsTestEscapeHatch(
                mode: trustMode,
                requested: params["allowOwnWindowsForTests"]?.bool == true
            )
            ownAppAllowedBySetting = params["allowOwnApp"]?.bool == true
            return providerHandshake()
        case "capabilities":
            return providerHandshake()
        case "startStream":
            return try startStream(params: params)
        case "stopStream":
            return stopStream()
        case "latestFrame":
            return try latestFrameLockFree(params: params)
        case "streamStatus":
            return streamStatusLockFree()
        case "setMode":
            return try setMode(params: params)
        case "abort":
            return abortImmediately(params: params)
        case "listApps":
            return ["apps": listApps().map(renderListedApp)]
        case "listWindows":
            return try listWindows(params: params)
        case "getAppState":
            return try renderSnapshot(observe(params: params))
        case "click":
            return try actionResult(params: params) { try click(params: params) }
        case "performSecondaryAction":
            return try actionResult(params: params) { try performSecondaryAction(params: params) }
        case "setValue":
            return try actionResult(params: params) { try setValue(params: params) }
        case "typeText":
            return try actionResult(params: params) { try typeText(params: params) }
        case "pressKey":
            return try actionResult(params: params) { try pressKey(params: params) }
        case "hotkey":
            return try actionResult(params: params) { try hotkey(params: params) }
        case "pasteText":
            return try actionResult(params: params) { try pasteText(params: params) }
        case "scroll":
            return try actionResult(params: params) { try scroll(params: params) }
        case "drag":
            return try actionResult(params: params) { try drag(params: params) }
        default:
            throw ProviderError.coded("invalid_argument", "unknown method '\(method)'")
        }
    }

    private func actionResult(params: [String: JSONValue], action runAction: () throws -> [String: Any]) throws -> [String: Any] {
        let mode = try effectiveExecutionMode(params)
        if mode == .drive {
            try checkNotAborted()
        }
        let beforeOS = captureOSVerificationSnapshot()
        var action = try runAction()
        let isDryRun = (action["dryRun"] as? Bool) == true
        if !isDryRun {
            let afterOS = captureOSVerificationSnapshot()
            let verificationDict = action["verification"] as? [String: Any]
            let isSensitive = (verificationDict?["redacted"] as? Bool) == true
            let osVerification = PostActionOSVerification.compare(
                before: beforeOS,
                after: afterOS,
                isSensitive: isSensitive
            )
            action["osVerification"] = osVerification.toJSONDictionary()
            screenStream.signalActivity()
        }
        let observeParams: [String: JSONValue]
        if mode != .drive {
            var nonActivatingParams = params
            nonActivatingParams["restoreWindow"] = .bool(false)
            observeParams = nonActivatingParams
        } else {
            observeParams = params
        }
        do {
            return try renderActionResult(action: action, snapshot: observe(params: observeParams))
        } catch let error as ProviderError where (error.code == "window_not_found" || error.code == "window_stale") && hasRequestedWindowSelector(observeParams) {
            var fallbackParams = observeParams
            fallbackParams.removeValue(forKey: "windowId")
            fallbackParams.removeValue(forKey: "windowIndex")
            if action["verification"] == nil {
                action["verification"] = ["state": "unverified", "reason": "window_changed"]
            }
            return try renderActionResult(action: action, snapshot: observe(params: fallbackParams))
        }
    }

    private func observe(
        params: [String: JSONValue],
        forAction: Bool = false,
        cachedForAction: Snapshot? = nil
    ) throws -> Snapshot {
        let query = try requiredString(params, "app")
        let windowId = try requestedWindowId(params)
        let windowIndex = try requestedWindowIndex(params)
        let app = try resolveApp(query)
        // Why: decided on the resolved process, before anything touches it
        // (restoring a window already activates the app). Every action reaches
        // its target through here, so none can act on a protected app.
        let protection = protectedReason(pid: app.pid, bundleId: app.bundleId)
        if forAction, protection != nil {
            throw ProviderError.coded(OwnAppProtection.errorCode, OwnAppProtection.actionRefusal(targetName: app.name))
        }
        // Why: looking at a protected app must not change it either; restoring
        // activates, unminimises and raises its window.
        let restoreWindow = params["restoreWindow"]?.bool == true && protection == nil
        if restoreWindow {
            try recoverWindow(app)
        }
        if forAction {
            return try buildActionSnapshot(
                app: app,
                windowId: windowId,
                windowIndex: windowIndex,
                restoreWindow: restoreWindow,
                cached: cachedForAction,
                requestedIndexes: try requestedElementIndexes(params)
            )
        }
        let snapshot = try buildSnapshot(
            app: app,
            includeScreenshot: params["noScreenshot"]?.bool != true,
            protectedTarget: protection != nil,
            windowId: windowId,
            windowIndex: windowIndex,
            restoreWindow: restoreWindow
        )
        // Why: cached snapshots only validate element identity for follow-up
        // actions; retaining MB-scale screenshot base64 in the long-lived agent grows memory.
        rememberSnapshot(
            query: query,
            app: app,
            snapshot: snapshot.withoutScreenshotPayload(),
            params: params,
            windowIndex: windowIndex
        )
        return snapshot
    }

    private func rememberSnapshot(
        query: String,
        app: AppDescriptor,
        snapshot cachedSnapshot: Snapshot,
        params: [String: JSONValue],
        windowIndex: Int?
    ) {
        let keys = [query, app.name, app.bundleId ?? "", "pid:\(app.pid)"]
            .filter { !$0.isEmpty }
            .map { $0.lowercased() }
        let namespace = snapshotNamespace(params)
        var storedKeys: [String] = []
        let canonicalWindowKey = snapshotCanonicalWindowIdKey(cachedSnapshot.windowId)
        if !isExplicitSnapshotNamespace(namespace) {
            snapshots[canonicalWindowKey.lowercased()] = cachedSnapshot
            storedKeys.append(canonicalWindowKey.lowercased())
        }
        snapshots[namespacedSnapshotKey(namespace, canonicalWindowKey)] = cachedSnapshot
        storedKeys.append(namespacedSnapshotKey(namespace, canonicalWindowKey))
        if let windowIndex {
            let canonicalWindowIndexKey = snapshotCanonicalWindowIndexKey(windowIndex)
            if !isExplicitSnapshotNamespace(namespace) {
                snapshots[canonicalWindowIndexKey.lowercased()] = cachedSnapshot
                storedKeys.append(canonicalWindowIndexKey.lowercased())
            }
            snapshots[namespacedSnapshotKey(namespace, canonicalWindowIndexKey)] = cachedSnapshot
            storedKeys.append(namespacedSnapshotKey(namespace, canonicalWindowIndexKey))
        }
        for key in keys {
            if !isExplicitSnapshotNamespace(namespace) {
                snapshots[key] = cachedSnapshot
                storedKeys.append(key)
                snapshots[snapshotWindowKey(key, cachedSnapshot.windowId)] = cachedSnapshot
                storedKeys.append(snapshotWindowKey(key, cachedSnapshot.windowId))
                if let windowIndex {
                    snapshots[snapshotWindowIndexKey(key, windowIndex)] = cachedSnapshot
                    storedKeys.append(snapshotWindowIndexKey(key, windowIndex))
                }
            }
            snapshots[namespacedSnapshotKey(namespace, key)] = cachedSnapshot
            storedKeys.append(namespacedSnapshotKey(namespace, key))
            let namespacedWindowKey = namespacedSnapshotKey(
                namespace,
                snapshotWindowKey(key, cachedSnapshot.windowId)
            )
            snapshots[namespacedWindowKey] = cachedSnapshot
            storedKeys.append(namespacedWindowKey)
            if let windowIndex {
                let namespacedWindowIndexKey = namespacedSnapshotKey(
                    namespace,
                    snapshotWindowIndexKey(key, windowIndex)
                )
                snapshots[namespacedWindowIndexKey] = cachedSnapshot
                storedKeys.append(namespacedWindowIndexKey)
            }
        }
        snapshotEntries.append(
            CachedSnapshotEntry(snapshotId: cachedSnapshot.id, keys: storedKeys, createdAt: Date())
        )
        pruneSnapshotCache()
    }

    private func pruneSnapshotCache() {
        let now = Date()
        while let oldest = snapshotEntries.first,
              ComputerSnapshotCachePolicy.shouldPrune(
                  entryCount: snapshotEntries.count,
                  createdAt: oldest.createdAt,
                  now: now
              ) {
            let expired = snapshotEntries.removeFirst()
            for key in expired.keys where snapshots[key]?.id == expired.snapshotId {
                snapshots.removeValue(forKey: key)
            }
        }
    }

    private func currentSnapshot(params: [String: JSONValue]) throws -> Snapshot {
        pruneSnapshotCache()
        let cached = try cachedSnapshot(params: params)
        // Why: cached AX frames can be stale after a window move or resize, and
        // stale geometry can turn an intended action into a misclick. Re-validate
        // live window bounds and only the requested elements instead of running a
        // duplicate 1,200-node AX crawl before the action executes.
        let snapshot = try observe(
            params: params.merging(["noScreenshot": .bool(true)]) { _, replacement in replacement },
            forAction: true,
            cachedForAction: cached
        )
        try validateRequestedElements(cached: cached, current: snapshot, params: params)
        return snapshot
    }

    private func currentKeyboardSnapshot(params: [String: JSONValue]) throws -> Snapshot {
        // Why: AX text replacement/select-all do not post global input, so only
        // synthetic fallback paths require the target window to be focused.
        try currentSnapshot(params: params.merging(["noScreenshot": .bool(true)]) { _, replacement in replacement })
    }

    private func cachedSnapshot(params: [String: JSONValue]) throws -> Snapshot? {
        guard let query = params["app"]?.string, !query.isEmpty else { return nil }
        let namespace = snapshotNamespace(params)
        if let targetWindowId = try requestedWindowId(params) {
            let canonicalKey = snapshotCanonicalWindowIdKey(targetWindowId)
            if let cached = snapshots[namespacedSnapshotKey(namespace, canonicalKey)] {
                return cached
            }
            if !isExplicitSnapshotNamespace(namespace), let cached = snapshots[canonicalKey.lowercased()] {
                return cached
            }
            let windowKey = snapshotWindowKey(query.lowercased(), targetWindowId)
            if let cached = snapshots[namespacedSnapshotKey(namespace, windowKey)] {
                return cached
            }
            if !isExplicitSnapshotNamespace(namespace), let cached = snapshots[windowKey] {
                return cached
            }
            return nil
        }
        if let targetWindowIndex = try requestedWindowIndex(params) {
            let canonicalKey = snapshotCanonicalWindowIndexKey(targetWindowIndex)
            if let cached = snapshots[namespacedSnapshotKey(namespace, canonicalKey)] {
                return cached
            }
            if !isExplicitSnapshotNamespace(namespace), let cached = snapshots[canonicalKey.lowercased()] {
                return cached
            }
            let windowKey = snapshotWindowIndexKey(query.lowercased(), targetWindowIndex)
            if let cached = snapshots[namespacedSnapshotKey(namespace, windowKey)] {
                return cached
            }
            if !isExplicitSnapshotNamespace(namespace), let cached = snapshots[windowKey] {
                return cached
            }
            return nil
        }
        let key = query.lowercased()
        return snapshots[namespacedSnapshotKey(namespace, key)] ??
            (isExplicitSnapshotNamespace(namespace) ? nil : snapshots[key])
    }

    private func requestedElementIndexes(_ params: [String: JSONValue]) throws -> [Int] {
        try ["elementIndex", "fromElementIndex", "toElementIndex"].compactMap { key -> Int? in
            guard params[key]?.number != nil else { return nil }
            return try optionalInteger(params, key)
        }
    }

    private func validateRequestedElements(cached: Snapshot?, current: Snapshot, params: [String: JSONValue]) throws {
        let requestedIndexes = try requestedElementIndexes(params)
        guard !requestedIndexes.isEmpty else { return }
        guard let cached else {
            throw ProviderError.coded("element_not_found", "element indexes require a fresh get-app-state snapshot for this app/window")
        }
        for index in requestedIndexes {
            guard let expected = cached.elements[index], let actual = current.elements[index] else {
                throw ProviderError.coded("element_not_found", "element \(index) is stale; run get-app-state again and use a fresh element index")
            }
            guard expected.signature == actual.signature else {
                throw ProviderError.coded("element_not_found", "element \(index) changed since the last snapshot; run get-app-state again and use a fresh element index")
            }
        }
    }

    private func ensureWindowStillAvailable(_ snapshot: Snapshot) throws {
        guard WindowCapture.candidates(pid: snapshot.app.pid).contains(where: { $0.windowId == snapshot.windowId }) else {
            throw ProviderError.coded("window_stale", "window \(Int(snapshot.windowId)) is no longer available; run get-app-state again to refresh the target window")
        }
    }

    private func listApps() -> [AppDescriptor] {
        var seen = Set<String>()
        return NSWorkspace.shared.runningApplications
            .filter { !$0.isTerminated && $0.activationPolicy == .regular }
            .compactMap { app in
                guard let name = app.localizedName, !name.isEmpty else { return nil }
                let pid = app.processIdentifier
                guard pid > 0, pidIsLive(pid) else { return nil }
                let key = (app.bundleIdentifier ?? "pid:\(pid)").lowercased()
                guard seen.insert(key).inserted else { return nil }
                return AppDescriptor(name: name, bundleId: app.bundleIdentifier, pid: pid, app: app)
            }
            .sorted { lhs, rhs in
                if lhs.app.isActive != rhs.app.isActive {
                    return lhs.app.isActive && !rhs.app.isActive
                }
                return lhs.name.localizedCaseInsensitiveCompare(rhs.name) == .orderedAscending
            }
    }

    private func renderListedApp(_ app: AppDescriptor) -> [String: Any] {
        [
            "name": app.name,
            "bundleId": jsonNullable(app.bundleId),
            "pid": Int(app.pid),
            "isRunning": true,
            "lastUsedAt": NSNull(),
            "useCount": NSNull(),
        ]
    }

    private func providerHandshake() -> [String: Any] {
        [
            "platform": "darwin",
            "provider": providerName,
            "providerVersion": providerVersion,
            "protocolVersion": providerProtocolVersion,
            "capabilities": [
                "liveStream": true,
                "physicalTakeover": true,
                "captureExclusion": true,
                "backgroundMode": true,
            ],
            "supports": [
                "apps": [
                    "list": true,
                    "bundleIds": true,
                    "pids": true,
                ],
                "windows": [
                    "list": true,
                    "targetById": true,
                    "targetByIndex": true,
                    "focus": false,
                    "moveResize": false,
                ],
                "observation": [
                    "screenshot": true,
                    "annotatedScreenshot": false,
                    "elementFrames": true,
                    "ocr": false,
                    "liveStream": true,
                    "captureExclusion": true,
                ],
                "safety": [
                    "ownAppProtection": true,
                    "ownWindowsAllowedForTests": ownWindowsAllowedForTests,
                    "ownAppAllowedBySetting": ownAppAllowedBySetting,
                    "physicalTakeover": true,
                    "backgroundMode": true,
                    "captureExclusion": true,
                ],
                "streaming": [
                    "liveStream": true,
                    "captureExclusion": true,
                    "activeWindowOnly": true,
                    "displayCapture": true,
                ],
                "modes": [
                    "dryRun": true,
                    "guide": true,
                    "background": true,
                    "drive": true,
                ],
                "actions": [
                    "click": true,
                    "typeText": true,
                    "pressKey": true,
                    "hotkey": true,
                    "pasteText": true,
                    "scroll": true,
                    "drag": true,
                    "setValue": true,
                    "performAction": true,
                ],
                "surfaces": [
                    "menus": false,
                    "dialogs": false,
                    "dock": false,
                    "menubar": false,
                ],
            ],
        ]
    }

    private func setMode(params: [String: JSONValue]) throws -> [String: Any] {
        let rawMode = try requiredString(params, "mode")
        guard let mode = ExecutionMode.parse(rawMode) else {
            throw ProviderError.coded("invalid_argument", "unsupported execution mode '\(rawMode)'")
        }
        let resetAbort = params["resetAbort"]?.bool ?? true
        let jitter = params["jitterThresholdPoints"]?.number
        let doubleEscWindow: Int64?
        if let rawWindow = params["doubleEscapeWindowMs"]?.number {
            guard rawWindow > 0, let parsed = boundedInteger(rawWindow, as: Int64.self) else {
                throw ProviderError.coded("invalid_argument", "doubleEscapeWindowMs is out of range")
            }
            doubleEscWindow = parsed
        } else {
            doubleEscWindow = nil
        }

        executionMode = mode
        let currentCursor = CGEvent(source: nil)?.location
        let anchor = currentCursor.map { PhysicalTakeoverPoint(x: Double($0.x), y: Double($0.y)) }
        if resetAbort {
            takeoverState.reset(anchorPoint: anchor)
        }
        let shouldMonitor = ExecutionModePolicy.shouldMonitorPhysicalTakeover(mode: mode)
        takeoverState.setDriveModeActive(
            shouldMonitor,
            anchorPoint: anchor,
            jitterThresholdPoints: jitter,
            doubleEscapeWindowMs: doubleEscWindow
        )

        let tapResult: (active: Bool, warning: String?)
        if shouldMonitor {
            tapResult = takeoverTap.start()
        } else {
            takeoverTap.stop()
            tapResult = (false, nil)
        }

        return [
            "mode": mode.rawValue,
            "takeoverMonitorActive": tapResult.active,
            "isAborted": takeoverState.isAborted,
            "warning": jsonNullable(tapResult.warning),
        ]
    }

    private func startStream(params: [String: JSONValue]) throws -> [String: Any] {
        let scope: ScreenStreamCaptureScope
        if let rawScope = params["scope"]?.string {
            guard let parsed = ScreenStreamCaptureScope.parse(rawScope) else {
                throw ProviderError.coded("invalid_argument", "unsupported stream scope '\(rawScope)'")
            }
            scope = parsed
        } else {
            scope = .activeWindow
        }

        var targetWindowId = try requestedWindowId(params)
        if scope == .activeWindow, targetWindowId == nil, let appQuery = params["app"]?.string, !appQuery.isEmpty {
            let app = try resolveApp(appQuery)
            if protectedReason(pid: app.pid, bundleId: app.bundleId) != nil {
                throw ProviderError.coded(OwnAppProtection.errorCode, OwnAppProtection.screenshotRefusal)
            }
            let candidates = WindowCapture.candidates(pid: app.pid)
            let windowIndex = try requestedWindowIndex(params)
            if let capture = WindowCapture.resolve(
                candidates: candidates,
                titleHint: nil,
                windowId: nil,
                windowIndex: windowIndex,
                captureImage: false
            ) {
                targetWindowId = capture.windowId
            }
        }

        let targetDisplayId: CGDirectDisplayID?
        if let rawDisplay = params["displayId"]?.number {
            guard rawDisplay >= 0, let parsed = boundedInteger(rawDisplay, as: UInt32.self) else {
                throw ProviderError.coded("invalid_argument", "displayId is out of range")
            }
            targetDisplayId = CGDirectDisplayID(parsed)
        } else {
            targetDisplayId = nil
        }

        let config = ScreenStreamConfiguration(
            scope: scope,
            idleFps: params["idleFps"]?.number ?? ScreenStreamConfiguration.defaultIdleFps,
            activeFps: params["activeFps"]?.number ?? ScreenStreamConfiguration.defaultActiveFps,
            activeCooldownMs: (params["activeCooldownMs"]?.number).flatMap { boundedInteger($0, as: Int64.self) }
                ?? ScreenStreamConfiguration.defaultActiveCooldownMs,
            maxLongEdge: (params["maxLongEdge"]?.number).flatMap { boundedInteger($0, as: Int.self) }
                ?? ScreenStreamConfiguration.defaultMaxLongEdge,
            jpegQuality: params["jpegQuality"]?.number ?? ScreenStreamConfiguration.defaultJpegQuality,
            ringBufferCapacity: (params["ringBufferCapacity"]?.number).flatMap { boundedInteger($0, as: Int.self) }
                ?? ScreenStreamConfiguration.defaultRingBufferCapacity,
            diffThreshold: params["diffThreshold"]?.number ?? ScreenStreamConfiguration.defaultDiffThreshold,
            hammingThreshold: (params["hammingThreshold"]?.number).flatMap { boundedInteger($0, as: Int.self) }
                ?? ScreenStreamConfiguration.defaultHammingThreshold,
            maxStaticSkipMs: (params["maxStaticSkipMs"]?.number).flatMap { boundedInteger($0, as: Int64.self) }
        )

        let options = ScreenStreamController.StartOptions(
            configuration: config,
            targetWindowId: targetWindowId,
            targetDisplayId: targetDisplayId,
            helperOwnerPid: owner?.pid,
            helperPid: getpid()
        )
        let status = try screenStream.start(options: options)
        return status.toJSONDictionary()
    }

    private func stopStream() -> [String: Any] {
        screenStream.stop()
        return streamStatusLockFree()
    }

    private func resolveApp(_ query: String) throws -> AppDescriptor {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            throw ProviderError.coded("invalid_argument", "app query must not be empty")
        }
        if let pid = parsePid(trimmed) {
            if let app = appByPid(pid) {
                try rejectBlockedApp(app)
                return app
            }
            throw ProviderError.coded("app_not_found", "app '\(trimmed)' not found")
        }
        if OwnAppProtection.isBlockedBundleId(trimmed) {
            throw ProviderError.coded("app_blocked", "app '\(trimmed)' is blocked for safety")
        }
        if let app = listApps().first(where: { matches($0, query: trimmed) }) {
            // Several running instances can share a bundle id (Dev builds): pick one
            // that is running, by a stable rule, and never ask LaunchServices for one.
            let chosen = runningInstance(sharingBundleWith: app) ?? app
            try rejectBlockedApp(chosen)
            return chosen
        }
        throw ProviderError.coded("app_not_found", "app '\(trimmed)' not found")
    }

    private func runningInstance(sharingBundleWith app: AppDescriptor) -> AppDescriptor? {
        guard let bundleId = app.bundleId else { return nil }
        let running = NSRunningApplication.runningApplications(withBundleIdentifier: bundleId)
            .filter { $0.activationPolicy == .regular && pidIsLive($0.processIdentifier) }
        guard running.count > 1 else { return nil }
        let instances = running.map {
            RunningAppInstance(pid: $0.processIdentifier, bundleId: $0.bundleIdentifier, isTerminated: $0.isTerminated)
        }
        let frontmost = NSWorkspace.shared.frontmostApplication?.processIdentifier
        guard let picked = RunningAppActivation.pickRunning(bundleId: bundleId, among: instances, frontmostPid: frontmost) else {
            return nil
        }
        return appByPid(picked.pid)
    }

    private func rejectBlockedApp(_ app: AppDescriptor) throws {
        if let bundle = app.bundleId, OwnAppProtection.isBlockedBundleId(bundle) {
            throw ProviderError.coded("app_blocked", "app '\(bundle)' is blocked for safety")
        }
    }

    private func listWindows(params: [String: JSONValue]) throws -> [String: Any] {
        let app = try resolveApp(try requiredString(params, "app"))
        if protectedReason(pid: app.pid, bundleId: app.bundleId) != nil {
            return [
                "app": renderListedApp(app),
                "windows": [],
            ]
        }
        let windows = WindowCapture.candidates(pid: app.pid)
            .filter { $0.layer == 0 }
            .enumerated()
            .map { index, candidate -> [String: Any] in
                [
                    "index": index,
                    "app": [
                        "name": app.name,
                        "bundleId": jsonNullable(app.bundleId),
                        "pid": Int(app.pid),
                    ],
                    "id": Int(candidate.windowId),
                    "title": candidate.title ?? "",
                    "x": Int(candidate.bounds.origin.x.rounded()),
                    "y": Int(candidate.bounds.origin.y.rounded()),
                    "width": Int(candidate.bounds.width.rounded()),
                    "height": Int(candidate.bounds.height.rounded()),
                    "isMinimized": false,
                    "isOffscreen": !candidate.isOnScreen,
                    "screenIndex": jsonNullable(screenIndex(for: candidate.bounds)),
                    "isMain": NSNull(),
                    "platform": [
                        "layer": candidate.layer,
                        "alpha": candidate.alpha,
                    ],
                ]
            }
        return [
            "app": renderListedApp(app),
            "windows": windows,
        ]
    }

    private func appByPid(_ pid: pid_t) -> AppDescriptor? {
        guard let app = NSRunningApplication(processIdentifier: pid),
              !app.isTerminated,
              let name = app.localizedName
        else {
            return nil
        }
        return AppDescriptor(name: name, bundleId: app.bundleIdentifier, pid: pid, app: app)
    }

    private func buildActionSnapshot(
        app: AppDescriptor,
        windowId: CGWindowID?,
        windowIndex: Int?,
        restoreWindow: Bool,
        cached: Snapshot?,
        requestedIndexes: [Int]
    ) throws -> Snapshot {
        guard accessibilityTrustedSettled() else {
            throw ProviderError.coded(
                "permission_denied",
                "Accessibility permission is required for TerminalX Computer Use Helper. Run `terminalx computer permissions` or open TerminalX Settings > General > Computer use, grant Accessibility to TerminalX Computer Use Helper, then retry."
            )
        }
        let appElement = AXUIElementCreateApplication(app.pid)
        enableManualAccessibilityIfNeeded(appElement, app: app)
        let windowCandidates = WindowCapture.candidates(pid: app.pid)
        let focused = try focusedWindow(
            appElement: appElement,
            app: app,
            visibleWindowCount: windowCandidates.count,
            allowRecovery: restoreWindow,
            recover: { try self.recoverWindow(app) }
        )
        let focusedTitle = stringAttribute(focused, kAXTitleAttribute as String) ?? app.name
        guard let capture = WindowCapture.resolve(
            candidates: windowCandidates,
            titleHint: focusedTitle,
            windowId: windowId,
            windowIndex: windowIndex,
            captureImage: false
        ) else {
            throw ProviderError.coded("window_not_found", "app '\(app.name)' has no on-screen window")
        }
        guard let window = matchingWindow(appElement: appElement, capture: capture, focused: focused, explicitTarget: windowId != nil || windowIndex != nil) else {
            throw ProviderError.coded("window_not_found", "could not match accessibility window to requested window; run get-app-state again or retry without a window selector")
        }
        let title = stringAttribute(window, kAXTitleAttribute as String) ?? capture.title ?? app.name
        let reader = AXSnapshotReader()
        var elements: [Int: ElementRecord] = [:]
        for index in requestedIndexes {
            guard let expected = cached?.elements[index] else { continue }
            if let liveRecord = revalidatedElementRecord(
                expected: expected,
                appPid: app.pid,
                targetWindow: window,
                capture: capture,
                reader: reader
            ) {
                elements[index] = liveRecord
            }
        }
        var focusedElementId: Int?
        if let focusedEl = focusedElement(appElement: appElement),
           pidAttribute(focusedEl) == app.pid,
           elementBelongsToWindow(focusedEl, targetWindow: window, capture: capture) {
            if let matchingRequested = elements.first(where: { CFEqual($0.value.element, focusedEl) }) {
                focusedElementId = matchingRequested.key
            } else {
                let focusedKey = -1
                elements[focusedKey] = ElementRecord(
                    index: focusedKey,
                    element: focusedEl,
                    localFrame: nil,
                    actions: [],
                    signature: ""
                )
                focusedElementId = focusedKey
            }
        }
        return Snapshot(
            id: UUID().uuidString,
            app: app,
            windowTitle: title,
            windowBounds: capture.bounds,
            windowId: capture.windowId,
            windowLayer: capture.layer,
            treeText: "",
            focusedElementId: focusedElementId,
            screenshot: nil,
            screenshotStatus: .skipped,
            screenshotScale: CGSize(width: 1, height: 1),
            screenshotEngine: nil,
            elements: elements,
            truncated: false,
            maxDepthReached: false
        )
    }

    private func buildSnapshot(
        app: AppDescriptor,
        includeScreenshot: Bool,
        protectedTarget: Bool,
        windowId: CGWindowID?,
        windowIndex: Int?,
        restoreWindow: Bool
    ) throws -> Snapshot {
        guard accessibilityTrustedSettled() else {
            // Why: agents retry failed observations. Only the explicit setup flow
            // should open macOS privacy prompts/settings; runtime calls stay quiet.
            throw ProviderError.coded(
                "permission_denied",
                "Accessibility permission is required for TerminalX Computer Use Helper. Run `terminalx computer permissions` or open TerminalX Settings > General > Computer use, grant Accessibility to TerminalX Computer Use Helper, then retry."
            )
        }
        let appElement = AXUIElementCreateApplication(app.pid)
        // Why: this writes accessibility attributes on the target; a protected
        // app is not written to at all.
        if !protectedTarget {
            enableManualAccessibilityIfNeeded(appElement, app: app)
        }
        let windowCandidates = WindowCapture.candidates(pid: app.pid)
        let focused = try focusedWindow(
            appElement: appElement,
            app: app,
            visibleWindowCount: windowCandidates.count,
            allowRecovery: restoreWindow,
            recover: { try self.recoverWindow(app) }
        )
        let focusedTitle = stringAttribute(focused, kAXTitleAttribute as String) ?? app.name
        let wantsScreenshot = includeScreenshot && !protectedTarget
        let canCaptureScreenshot = wantsScreenshot && screenCaptureTrustedSettled()
        guard let capture = WindowCapture.resolve(
            candidates: windowCandidates,
            titleHint: focusedTitle,
            windowId: windowId,
            windowIndex: windowIndex,
            captureImage: canCaptureScreenshot
        ) else {
            throw ProviderError.coded("window_not_found", "app '\(app.name)' has no on-screen window")
        }
        guard let window = matchingWindow(appElement: appElement, capture: capture, focused: focused, explicitTarget: windowId != nil || windowIndex != nil) else {
            throw ProviderError.coded("window_not_found", "could not match accessibility window to requested window; run get-app-state again or retry without a window selector")
        }
        let title = stringAttribute(window, kAXTitleAttribute as String) ?? capture.title ?? app.name
        let renderer = TreeRenderer(
            windowBounds: capture.bounds,
            focused: focusedElement(appElement: appElement),
            compactBrowserTabs: app.isKnownBrowser
        )
        if protectedTarget {
            // Why: TerminalX's windows show secrets as plain text (the phone
            // pairing code, invite links, other sessions' terminals), and a
            // secret also reaches the summaries of the elements around it.
            // Nothing of the tree is read, so nothing can leak.
            renderer.withhold(reason: OwnAppProtection.treeRefusal)
        } else {
            renderer.render(window)
        }
        let screenshot = wantsScreenshot ? capture.screenshotPayload() : nil
        let screenshotStatus: ScreenshotStatus = if screenshot != nil {
            .captured
        } else if includeScreenshot && protectedTarget {
            .withheld(OwnAppProtection.screenshotRefusal)
        } else if includeScreenshot && !canCaptureScreenshot {
            .failed("Screen Recording permission is required for TerminalX Computer Use Helper; grant permission or pass --no-screenshot to inspect accessibility state only.")
        } else if includeScreenshot {
            .failed("window screenshot capture returned no image; retry with --no-screenshot if accessibility state is sufficient.")
        } else {
            .skipped
        }
        return Snapshot(
            id: UUID().uuidString,
            app: app,
            windowTitle: title,
            windowBounds: capture.bounds,
            windowId: capture.windowId,
            windowLayer: capture.layer,
            treeText: renderTreeText(app: app, title: title, bounds: capture.bounds, lines: renderer.lines, focused: renderer.focusedSummary),
            focusedElementId: renderer.focusedElementId,
            screenshot: screenshot,
            screenshotStatus: screenshotStatus,
            screenshotScale: screenshotScale(screenshot: screenshot, bounds: capture.bounds),
            screenshotEngine: capture.image?.engine,
            elements: renderer.records,
            truncated: renderer.truncated,
            maxDepthReached: renderer.maxDepthReached
        )
    }

    private func renderSnapshot(_ snapshot: Snapshot) -> [String: Any] {
        var screenshot: Any = NSNull()
        if let payload = snapshot.screenshot {
            screenshot = [
                "data": payload.data,
                "format": "png",
                "width": payload.width,
                "height": payload.height,
                "scale": payload.scale,
            ]
        }
        return [
            "snapshot": [
                "id": snapshot.id,
                "app": [
                    "name": snapshot.app.name,
                    "bundleId": jsonNullable(snapshot.app.bundleId),
                    "pid": Int(snapshot.app.pid),
                ],
                "window": [
                    "id": Int(snapshot.windowId),
                    "title": snapshot.windowTitle,
                    "x": Int(snapshot.windowBounds.origin.x.rounded()),
                    "y": Int(snapshot.windowBounds.origin.y.rounded()),
                    "width": Int(snapshot.windowBounds.width.rounded()),
                    "height": Int(snapshot.windowBounds.height.rounded()),
                    "isMinimized": false,
                    "isOffscreen": false,
                    "screenIndex": jsonNullable(screenIndex(for: snapshot.windowBounds)),
                    "platform": [
                        "layer": snapshot.windowLayer,
                    ],
                ],
                "coordinateSpace": "window",
                "treeText": snapshot.treeText,
                "elementCount": snapshot.elements.count,
                "focusedElementId": snapshot.focusedElementId as Any,
                "truncation": [
                    "truncated": snapshot.truncated,
                    "maxNodes": TreeRenderer.maxNodes,
                    "maxDepth": TreeRenderer.maxDepth,
                    "maxDepthReached": snapshot.maxDepthReached,
                ],
            ],
            "screenshot": screenshot,
            "screenshotStatus": renderScreenshotStatus(snapshot.screenshotStatus, snapshot: snapshot),
        ]
    }

    private func renderActionResult(action: [String: Any], snapshot: Snapshot) -> [String: Any] {
        var result = renderSnapshot(snapshot)
        var metadata = action
        metadata["targetWindowId"] = Int(snapshot.windowId)
        result["action"] = metadata
        return result
    }

    private func click(params: [String: JSONValue]) throws -> [String: Any] {
        let snapshot = try currentSnapshot(params: params)
        let mode = try effectiveExecutionMode(params)
        let button = try mouseButton(params["mouseButton"]?.string)
        let count = try positiveInteger(params["clickCount"]?.number, defaultValue: 1, name: "clickCount")
        guard count <= SyntheticMouseClickDelivery.maxClickCount else {
            throw ProviderError.coded(
                "invalid_argument",
                "clickCount must be at most \(SyntheticMouseClickDelivery.maxClickCount)"
            )
        }
        let modifiers = try KeyMap.parseModifiers(params["modifiers"]?.string)
        if let elementIndex = try optionalInteger(params, "elementIndex") {
            let record = try element(snapshot, elementIndex)
            let canUseAX = modifiers.isEmpty && count <= 1 && button.hasAccessibilityAction
            let axCandidate = canUseAX ? preferredAXClickAction(record: record, mouseButton: button) : nil
            let plannedChannel: ActionDeliveryChannel = {
                switch axCandidate {
                case "AXPress": return .axPress
                case "AXConfirm": return .axConfirm
                case "AXOpen": return .axOpen
                case "AXShowMenu": return .axShowMenu
                default: return .hidMouseClick
                }
            }()
            let decision = try evaluateMode(mode, channel: plannedChannel, action: "click")
            let targetPoint = center(record.localFrame, in: snapshot.windowBounds)
            if decision == .dryRunPreview {
                return dryRunActionMetadata(DryRunPreviewGeometry(
                    action: "click",
                    appName: snapshot.app.name,
                    windowId: snapshot.windowId,
                    windowBounds: previewRect(snapshot.windowBounds),
                    targetPoint: targetPoint.map(previewPoint),
                    localPoint: record.localFrame.map { PreviewPoint(x: Double($0.midX), y: Double($0.midY)) },
                    targetFrame: record.localFrame.map(previewRect),
                    elementIndex: record.index,
                    plannedChannel: plannedChannel
                ))
            }
            if ExecutionModePolicy.shouldActivateTargetWindow(mode: mode) {
                // Why: agents expect a click into a target app to make the next
                // keyboard action safe, even when the click uses an AX action path.
                try recoverWindow(snapshot.app, windowId: snapshot.windowId, windowBounds: snapshot.windowBounds)
            }
            if canUseAX, let actionName = try performClickAction(record: record, mouseButton: button) {
                return actionMetadata(path: "accessibility", actionName: actionName)
            }
            _ = try evaluateMode(mode, channel: .hidMouseClick, action: "click")
            if let point = targetPoint {
                try Input.click(
                    at: point,
                    button: button,
                    count: count,
                    modifiers: modifiers,
                    targetWindow: snapshot,
                    abortCheck: checkNotAborted
                )
                return actionMetadata(
                    path: "synthetic",
                    fallbackReason: "actionUnsupported",
                    verification: unverifiedAction(reason: "synthetic_input")
                )
            }
            throw ProviderError.coded("element_not_clickable", "element \(record.index) has no clickable frame")
        }
        let point = try coordinatePoint(params: params, xKey: "x", yKey: "y", snapshot: snapshot)
        let decision = try evaluateMode(mode, channel: .hidMouseClick, action: "click")
        if decision == .dryRunPreview {
            return dryRunActionMetadata(DryRunPreviewGeometry(
                action: "click",
                appName: snapshot.app.name,
                windowId: snapshot.windowId,
                windowBounds: previewRect(snapshot.windowBounds),
                targetPoint: previewPoint(point),
                localPoint: PreviewPoint(
                    x: Double(point.x - snapshot.windowBounds.minX),
                    y: Double(point.y - snapshot.windowBounds.minY)
                ),
                plannedChannel: .hidMouseClick
            ))
        }
        if ExecutionModePolicy.shouldActivateTargetWindow(mode: mode) {
            try recoverWindow(snapshot.app, windowId: snapshot.windowId, windowBounds: snapshot.windowBounds)
        }
        try Input.click(
            at: point,
            button: button,
            count: count,
            modifiers: modifiers,
            targetWindow: snapshot,
            abortCheck: checkNotAborted
        )
        return actionMetadata(
            path: "synthetic",
            verification: unverifiedAction(reason: "synthetic_input")
        )
    }

    private func preferredAXClickAction(record: ElementRecord, mouseButton: MouseButtonSelection) -> String? {
        if mouseButton == .right {
            return record.actions.contains(where: { $0.caseInsensitiveCompare("AXShowMenu") == .orderedSame }) ? "AXShowMenu" : nil
        }
        for candidate in ["AXPress", "AXConfirm", "AXOpen"] {
            if record.actions.contains(where: { $0.caseInsensitiveCompare(candidate) == .orderedSame }) {
                return candidate
            }
        }
        return nil
    }

    private func performClickAction(record: ElementRecord, mouseButton: MouseButtonSelection) throws -> String? {
        if mouseButton == .right {
            return performAction(record.element, "AXShowMenu") ? "AXShowMenu" : nil
        }
        for action in ["AXPress", "AXConfirm", "AXOpen"] {
            if performAction(record.element, action) {
                return action
            }
        }
        return nil
    }

    private func performSecondaryAction(params: [String: JSONValue]) throws -> [String: Any] {
        let snapshot = try currentSnapshot(params: params)
        let mode = try effectiveExecutionMode(params)
        let record = try element(snapshot, try requiredInteger(params, "elementIndex"))
        let requested = try requiredString(params, "action")
        let action = record.actions.first { SnapshotRenderHeuristics.prettyAction($0).caseInsensitiveCompare(requested) == .orderedSame || $0.caseInsensitiveCompare(requested) == .orderedSame }
        guard let action else {
            throw ProviderError.coded("action_not_supported", "'\(requested)' is not a valid secondary action for element \(record.index)")
        }
        let decision = try evaluateMode(mode, channel: .axSecondaryAction, action: "performSecondaryAction")
        if decision == .dryRunPreview {
            return dryRunActionMetadata(DryRunPreviewGeometry(
                action: "performSecondaryAction",
                appName: snapshot.app.name,
                windowId: snapshot.windowId,
                windowBounds: previewRect(snapshot.windowBounds),
                targetPoint: center(record.localFrame, in: snapshot.windowBounds).map(previewPoint),
                localPoint: record.localFrame.map { PreviewPoint(x: Double($0.midX), y: Double($0.midY)) },
                targetFrame: record.localFrame.map(previewRect),
                elementIndex: record.index,
                plannedChannel: .axSecondaryAction
            ))
        }
        guard performAction(record.element, action) else {
            throw ProviderError.coded("accessibility_error", "AXUIElementPerformAction(\(action)) failed")
        }
        return actionMetadata(path: "accessibility", actionName: action)
    }

    private func setValue(params: [String: JSONValue]) throws -> [String: Any] {
        let snapshot = try currentSnapshot(params: params)
        let mode = try effectiveExecutionMode(params)
        let record = try element(snapshot, try requiredInteger(params, "elementIndex"))
        let expected = try requiredStringAllowingEmpty(params, "value")
        guard isSettable(record.element, kAXValueAttribute as String) else {
            throw ProviderError.coded("value_not_settable", "element \(record.index) is not settable")
        }
        let decision = try evaluateMode(mode, channel: .axSetValue, action: "setValue")
        if decision == .dryRunPreview {
            return dryRunActionMetadata(DryRunPreviewGeometry(
                action: "setValue",
                appName: snapshot.app.name,
                windowId: snapshot.windowId,
                windowBounds: previewRect(snapshot.windowBounds),
                targetPoint: center(record.localFrame, in: snapshot.windowBounds).map(previewPoint),
                localPoint: record.localFrame.map { PreviewPoint(x: Double($0.midX), y: Double($0.midY)) },
                targetFrame: record.localFrame.map(previewRect),
                elementIndex: record.index,
                plannedChannel: .axSetValue
            ))
        }
        let sensitive = isSensitiveElement(record.element)
        if sensitive {
            let result = AXUIElementSetAttributeValue(record.element, kAXValueAttribute as CFString, expected as CFString)
            guard result == .success else {
                throw ProviderError.coded("accessibility_error", "AXUIElementSetAttributeValue failed with \(result.rawValue)")
            }
            return actionMetadata(
                path: "accessibility",
                actionName: "AXSetValue",
                verification: SensitiveFieldRedaction.redactedSensitiveVerification(property: "value", verified: false)
            )
        }
        let current = rawAttributeValue(record.element, kAXValueAttribute as String)
        let coercion = AttributeValueCoercion(existingValue: current, requested: expected)
        let result: AXError
        switch coercion.writeValue {
        case .string:
            result = AXUIElementSetAttributeValue(record.element, kAXValueAttribute as CFString, expected as CFString)
        case let .integer(value):
            result = AXUIElementSetAttributeValue(record.element, kAXValueAttribute as CFString, NSNumber(value: value))
        case let .double(value):
            result = AXUIElementSetAttributeValue(record.element, kAXValueAttribute as CFString, NSNumber(value: value))
        case let .boolean(value):
            result = AXUIElementSetAttributeValue(record.element, kAXValueAttribute as CFString, value ? kCFBooleanTrue : kCFBooleanFalse)
        }
        guard result == .success else {
            throw ProviderError.coded("accessibility_error", "AXUIElementSetAttributeValue failed with \(result.rawValue)")
        }
        let verification: [String: Any]
        switch coercion.compare(readback: rawAttributeValue(record.element, kAXValueAttribute as String)) {
        case let .match(actualPreview):
            verification = verifiedAction(property: "value", expected: expected, actualPreview: actualPreview)
        case let .mismatch(actualPreview):
            verification = unverifiedAction(reason: "value_mismatch", expected: expected, actualPreview: actualPreview)
        case .unsupported:
            verification = unverifiedAction(reason: "readback_unsupported", expected: expected)
        }
        return actionMetadata(
            path: "accessibility",
            actionName: "AXSetValue",
            verification: SensitiveFieldRedaction.redactVerification(verification, isSensitive: isSensitiveElement(record.element))
        )
    }

    private func typeText(params: [String: JSONValue]) throws -> [String: Any] {
        let snapshot = try currentKeyboardSnapshot(params: params)
        let mode = try effectiveExecutionMode(params)
        let text = try requiredString(params, "text")
        if let focused = focusedRecord(snapshot), TextInput.canReplaceSelection(focused.element) {
            let decision = try evaluateMode(mode, channel: .axReplaceSelection, action: "typeText")
            if decision == .dryRunPreview {
                return dryRunActionMetadata(DryRunPreviewGeometry(
                    action: "typeText",
                    appName: snapshot.app.name,
                    windowId: snapshot.windowId,
                    windowBounds: previewRect(snapshot.windowBounds),
                    targetPoint: center(focused.localFrame, in: snapshot.windowBounds).map(previewPoint),
                    targetFrame: focused.localFrame.map(previewRect),
                    elementIndex: focused.index >= 0 ? focused.index : nil,
                    plannedChannel: .axReplaceSelection
                ))
            }
            if let verification = TextInput.replaceSelection(focused.element, with: text) {
                return actionMetadata(path: "accessibility", actionName: "AXReplaceSelection", verification: verification)
            }
        }
        let decision = try evaluateMode(mode, channel: .hidKeyboard, action: "typeText")
        if decision == .dryRunPreview {
            return dryRunActionMetadata(DryRunPreviewGeometry(
                action: "typeText",
                appName: snapshot.app.name,
                windowId: snapshot.windowId,
                windowBounds: previewRect(snapshot.windowBounds),
                plannedChannel: .hidKeyboard
            ))
        }
        try requireTargetWindowFocused(snapshot, restoreWindowRequested: params["restoreWindow"]?.bool == true)
        try Input.typeText(text, pid: snapshot.app.pid, fence: refuseKeyboardIntoProtectedApp, abortCheck: checkNotAborted)
        return actionMetadata(
            path: "synthetic",
            actionName: "typeText",
            verification: unverifiedAction(reason: "synthetic_input")
        )
    }

    private func pressKey(params: [String: JSONValue]) throws -> [String: Any] {
        let snapshot = try currentKeyboardSnapshot(params: params)
        let mode = try effectiveExecutionMode(params)
        let key = try requiredString(params, "key")
        let decision = try evaluateMode(mode, channel: .hidKeyboard, action: "pressKey")
        if decision == .dryRunPreview {
            _ = try KeyMap.parse(key)
            return dryRunActionMetadata(DryRunPreviewGeometry(
                action: "pressKey",
                appName: snapshot.app.name,
                windowId: snapshot.windowId,
                windowBounds: previewRect(snapshot.windowBounds),
                plannedChannel: .hidKeyboard
            ))
        }
        try requireTargetWindowFocused(snapshot, restoreWindowRequested: params["restoreWindow"]?.bool == true)
        try Input.pressKey(key, pid: snapshot.app.pid, fence: refuseKeyboardIntoProtectedApp, takeoverState: takeoverState)
        return actionMetadata(
            path: "synthetic",
            actionName: "pressKey",
            verification: unverifiedAction(reason: "synthetic_input")
        )
    }

    private func hotkey(params: [String: JSONValue]) throws -> [String: Any] {
        let snapshot = try currentKeyboardSnapshot(params: params)
        let mode = try effectiveExecutionMode(params)
        let key = try requiredString(params, "key")
        if isSelectAllHotkey(key), let focused = focusedRecord(snapshot) {
            let decision = try evaluateMode(mode, channel: .axSelectAll, action: "hotkey")
            if decision == .dryRunPreview {
                return dryRunActionMetadata(DryRunPreviewGeometry(
                    action: "hotkey",
                    appName: snapshot.app.name,
                    windowId: snapshot.windowId,
                    windowBounds: previewRect(snapshot.windowBounds),
                    targetFrame: focused.localFrame.map(previewRect),
                    elementIndex: focused.index >= 0 ? focused.index : nil,
                    plannedChannel: .axSelectAll
                ))
            }
            if TextInput.selectAll(focused.element) {
                return actionMetadata(
                    path: "accessibility",
                    actionName: "AXSelectAll",
                    verification: TextInput.selectionVerification(focused.element)
                )
            }
        }
        let decision = try evaluateMode(mode, channel: .hidKeyboard, action: "hotkey")
        if decision == .dryRunPreview {
            _ = try KeyMap.parse(key)
            return dryRunActionMetadata(DryRunPreviewGeometry(
                action: "hotkey",
                appName: snapshot.app.name,
                windowId: snapshot.windowId,
                windowBounds: previewRect(snapshot.windowBounds),
                plannedChannel: .hidKeyboard
            ))
        }
        try requireTargetWindowFocused(snapshot, restoreWindowRequested: params["restoreWindow"]?.bool == true)
        try Input.pressKey(key, pid: snapshot.app.pid, fence: refuseKeyboardIntoProtectedApp, takeoverState: takeoverState)
        return actionMetadata(
            path: "synthetic",
            actionName: "hotkey",
            verification: unverifiedAction(reason: "synthetic_input")
        )
    }

    private func pasteText(params: [String: JSONValue]) throws -> [String: Any] {
        let snapshot = try currentKeyboardSnapshot(params: params)
        let mode = try effectiveExecutionMode(params)
        let text = try requiredString(params, "text")
        if let focused = focusedRecord(snapshot), TextInput.canReplaceSelection(focused.element) {
            let decision = try evaluateMode(mode, channel: .axReplaceSelection, action: "pasteText")
            if decision == .dryRunPreview {
                return dryRunActionMetadata(DryRunPreviewGeometry(
                    action: "pasteText",
                    appName: snapshot.app.name,
                    windowId: snapshot.windowId,
                    windowBounds: previewRect(snapshot.windowBounds),
                    targetFrame: focused.localFrame.map(previewRect),
                    elementIndex: focused.index >= 0 ? focused.index : nil,
                    plannedChannel: .axReplaceSelection
                ))
            }
            if let verification = TextInput.replaceSelection(focused.element, with: text) {
                return actionMetadata(path: "accessibility", actionName: "AXReplaceSelection", verification: verification)
            }
        }
        let decision = try evaluateMode(mode, channel: .hidClipboardPaste, action: "pasteText")
        if decision == .dryRunPreview {
            return dryRunActionMetadata(DryRunPreviewGeometry(
                action: "pasteText",
                appName: snapshot.app.name,
                windowId: snapshot.windowId,
                windowBounds: previewRect(snapshot.windowBounds),
                plannedChannel: .hidClipboardPaste
            ))
        }
        try requireTargetWindowFocused(snapshot, restoreWindowRequested: params["restoreWindow"]?.bool == true)
        try Input.pasteText(text, pid: snapshot.app.pid, fence: refuseKeyboardIntoProtectedApp, takeoverState: takeoverState)
        return actionMetadata(
            path: "clipboard",
            actionName: "paste",
            verification: unverifiedAction(reason: "clipboard_paste")
        )
    }

    private func scroll(params: [String: JSONValue]) throws -> [String: Any] {
        let snapshot = try currentSnapshot(params: params)
        let mode = try effectiveExecutionMode(params)
        let direction = try scrollDirection(try requiredString(params, "direction"))
        let pages = try positiveNumber(params["pages"]?.number, defaultValue: 1, name: "pages")
        if let elementIndex = try optionalInteger(params, "elementIndex") {
            let record = try element(snapshot, elementIndex)
            let action = "AXScroll\(direction.capitalized)ByPage"
            if pages.rounded() == pages, let pageCount = boundedInteger(pages, as: Int.self),
               record.actions.contains(action) {
                let decision = try evaluateMode(mode, channel: .axScrollByPage, action: "scroll")
                if decision == .dryRunPreview {
                    return dryRunActionMetadata(DryRunPreviewGeometry(
                        action: "scroll",
                        appName: snapshot.app.name,
                        windowId: snapshot.windowId,
                        windowBounds: previewRect(snapshot.windowBounds),
                        targetPoint: center(record.localFrame, in: snapshot.windowBounds).map(previewPoint),
                        targetFrame: record.localFrame.map(previewRect),
                        elementIndex: record.index,
                        plannedChannel: .axScrollByPage
                    ))
                }
                for _ in 0..<max(1, pageCount) {
                    if mode == .drive { try checkNotAborted() }
                    _ = performAction(record.element, action)
                }
                return actionMetadata(path: "accessibility", actionName: action)
            }
            guard let point = center(record.localFrame, in: snapshot.windowBounds) else {
                throw ProviderError.coded("element_not_found", "element \(record.index) has no scrollable frame")
            }
            let decision = try evaluateMode(mode, channel: .postToPid, action: "scroll")
            if decision == .dryRunPreview {
                return dryRunActionMetadata(DryRunPreviewGeometry(
                    action: "scroll",
                    appName: snapshot.app.name,
                    windowId: snapshot.windowId,
                    windowBounds: previewRect(snapshot.windowBounds),
                    targetPoint: previewPoint(point),
                    targetFrame: record.localFrame.map(previewRect),
                    elementIndex: record.index,
                    plannedChannel: .postToPid
                ))
            }
            try Input.scroll(pid: snapshot.app.pid, at: point, direction: direction, pages: pages)
            return actionMetadata(path: "synthetic", fallbackReason: "actionUnsupported")
        }
        let point = try coordinatePoint(params: params, xKey: "x", yKey: "y", snapshot: snapshot)
        let decision = try evaluateMode(mode, channel: .postToPid, action: "scroll")
        if decision == .dryRunPreview {
            return dryRunActionMetadata(DryRunPreviewGeometry(
                action: "scroll",
                appName: snapshot.app.name,
                windowId: snapshot.windowId,
                windowBounds: previewRect(snapshot.windowBounds),
                targetPoint: previewPoint(point),
                localPoint: PreviewPoint(
                    x: Double(point.x - snapshot.windowBounds.minX),
                    y: Double(point.y - snapshot.windowBounds.minY)
                ),
                plannedChannel: .postToPid
            ))
        }
        try Input.scroll(pid: snapshot.app.pid, at: point, direction: direction, pages: pages)
        return actionMetadata(path: "synthetic")
    }

    private func drag(params: [String: JSONValue]) throws -> [String: Any] {
        let snapshot = try currentSnapshot(params: params)
        let mode = try effectiveExecutionMode(params)
        let start: CGPoint
        let end: CGPoint
        var startElementIndex: Int?
        if let fromIndex = try optionalInteger(params, "fromElementIndex"),
           let toIndex = try optionalInteger(params, "toElementIndex") {
            let from = try element(snapshot, fromIndex)
            let to = try element(snapshot, toIndex)
            guard let fromPoint = center(from.localFrame, in: snapshot.windowBounds),
                  let toPoint = center(to.localFrame, in: snapshot.windowBounds)
            else {
                throw ProviderError.coded("element_not_found", "drag element has no frame")
            }
            start = fromPoint
            end = toPoint
            startElementIndex = fromIndex
        } else {
            start = try coordinatePoint(params: params, xKey: "fromX", yKey: "fromY", snapshot: snapshot)
            end = try coordinatePoint(params: params, xKey: "toX", yKey: "toY", snapshot: snapshot)
        }
        let decision = try evaluateMode(mode, channel: .postToPid, action: "drag")
        if decision == .dryRunPreview {
            return dryRunActionMetadata(DryRunPreviewGeometry(
                action: "drag",
                appName: snapshot.app.name,
                windowId: snapshot.windowId,
                windowBounds: previewRect(snapshot.windowBounds),
                targetPoint: previewPoint(start),
                localPoint: PreviewPoint(
                    x: Double(start.x - snapshot.windowBounds.minX),
                    y: Double(start.y - snapshot.windowBounds.minY)
                ),
                endTargetPoint: previewPoint(end),
                endLocalPoint: PreviewPoint(
                    x: Double(end.x - snapshot.windowBounds.minX),
                    y: Double(end.y - snapshot.windowBounds.minY)
                ),
                elementIndex: startElementIndex,
                plannedChannel: .postToPid
            ))
        }
        try Input.drag(pid: snapshot.app.pid, from: start, to: end, abortCheck: checkNotAborted)
        return actionMetadata(path: "synthetic")
    }

    private func element(_ snapshot: Snapshot, _ index: Int) throws -> ElementRecord {
        guard let record = snapshot.elements[index] else {
            throw ProviderError.coded("element_not_found", "element \(index) is not in the current cached snapshot for \(snapshot.app.name); run get-app-state again and use a fresh element index")
        }
        return record
    }

    private func focusedRecord(_ snapshot: Snapshot) -> ElementRecord? {
        guard let focusedElementId = snapshot.focusedElementId else {
            return nil
        }
        return snapshot.elements[focusedElementId]
    }
}

private func requiredString(_ params: [String: JSONValue], _ key: String) throws -> String {
    guard let value = params[key]?.string, !value.isEmpty else {
        throw ProviderError.coded("invalid_argument", "missing \(key)")
    }
    return value
}

private func requiredStringAllowingEmpty(_ params: [String: JSONValue], _ key: String) throws -> String {
    guard let value = params[key]?.string else {
        throw ProviderError.coded("invalid_argument", "missing \(key)")
    }
    return value
}

private func requiredNumber(_ params: [String: JSONValue], _ key: String) throws -> Double {
    guard let value = params[key]?.number, value.isFinite else {
        throw ProviderError.coded("invalid_argument", "missing \(key)")
    }
    return value
}

private func requiredInteger(_ params: [String: JSONValue], _ key: String) throws -> Int {
    guard let value = boundedInteger(try requiredNumber(params, key), as: Int.self) else {
        throw ProviderError.coded("invalid_argument", "\(key) is out of range")
    }
    return value
}

private func optionalInteger(_ params: [String: JSONValue], _ key: String) throws -> Int? {
    guard let raw = params[key]?.number else { return nil }
    guard let value = boundedInteger(raw, as: Int.self) else {
        throw ProviderError.coded("invalid_argument", "\(key) is out of range")
    }
    return value
}

private func positiveInteger(_ value: Double?, defaultValue: Int, name: String) throws -> Int {
    switch ActionArgumentValidation.positiveInteger(value, defaultValue: defaultValue, name: name) {
    case let .success(value):
        return value
    case let .failure(error):
        throw ProviderError.coded("invalid_argument", error.message)
    }
}

private func positiveNumber(_ value: Double?, defaultValue: Double, name: String) throws -> Double {
    switch ActionArgumentValidation.positiveNumber(value, defaultValue: defaultValue, name: name) {
    case let .success(value):
        return value
    case let .failure(error):
        throw ProviderError.coded("invalid_argument", error.message)
    }
}

private func scrollDirection(_ value: String) throws -> String {
    switch ActionArgumentValidation.scrollDirection(value) {
    case let .success(value):
        return value
    case let .failure(error):
        throw ProviderError.coded("invalid_argument", error.message)
    }
}

private func parsePid(_ query: String) -> pid_t? {
    guard query.hasPrefix("pid:") else { return nil }
    guard let pid = Int32(query.dropFirst(4)), pid > 0 else { return nil }
    return pid
}

private func matches(_ app: AppDescriptor, query: String) -> Bool {
    app.name.caseInsensitiveCompare(query) == .orderedSame ||
        app.bundleId?.caseInsensitiveCompare(query) == .orderedSame
}

private func pidIsLive(_ pid: pid_t) -> Bool {
    kill(pid, 0) == 0
}

private func accessibilityTrusted() -> Bool {
    AXIsProcessTrusted()
}

private func accessibilityTrustedSettled() -> Bool {
    // Fresh helper processes can receive transient TCC preflight denials before the real grant settles.
    PermissionTrustSettling.settle(probe: accessibilityTrusted).settled
}

private func screenCaptureTrusted() -> Bool {
    CGPreflightScreenCaptureAccess()
}

private func screenCaptureTrustedSettled() -> Bool {
    PermissionTrustSettling.settle(timeoutMs: 2_000, probe: screenCaptureTrusted).settled
}

private func permissionStatusSnapshotSettled() -> PermissionStatusSnapshot {
    PermissionStatusSnapshotProbe.capture(
        accessibilityProbe: accessibilityTrustedSettled,
        screenshotsProbe: screenCaptureTrustedSettled
    )
}

private func openAccessibilitySettings() {
    openSystemSettings("x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility")
}

private func openScreenRecordingSettings() {
    openSystemSettings("x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture")
}

private func openSystemSettings(_ value: String) {
    guard let url = URL(string: value) else { return }
    NSWorkspace.shared.open(url)
}

private func enableManualAccessibilityIfNeeded(_ appElement: AXUIElement, app: AppDescriptor) {
    guard app.needsManualAccessibilityMode else {
        return
    }
    _ = AXUIElementSetAttributeValue(appElement, "AXManualAccessibility" as CFString, kCFBooleanTrue)
    _ = AXUIElementSetAttributeValue(appElement, "AXEnhancedUserInterface" as CFString, kCFBooleanTrue)
}

private func focusedWindow(
    appElement: AXUIElement,
    app: AppDescriptor,
    visibleWindowCount: Int,
    allowRecovery: Bool,
    recover: () throws -> Void
) throws -> AXUIElement {
    let systemWide = AXUIElementCreateSystemWide()
    if let window = lookupUsableWindow(systemWide: systemWide, appElement: appElement, app: app) {
        return window
    }
    if allowRecovery {
        try recover()
        if let window = lookupUsableWindow(systemWide: systemWide, appElement: appElement, app: app) {
            return window
        }
    }
    if visibleWindowCount > 0 {
        var settledWindow: AXUIElement?
        let outcome = PermissionTrustSettling.settle {
            settledWindow = lookupUsableWindow(
                systemWide: systemWide,
                appElement: appElement,
                app: app
            )
            return settledWindow != nil
        }
        if let window = settledWindow, outcome.settled {
            return window
        }
        throw ProviderError.coded("permission_denied", "app '\(app.name)' has visible windows but no accessibility window (AX reads stayed blocked for \(outcome.waitedMs)ms after retries). macOS Accessibility may need TerminalX Computer Use Helper toggled off and on again in System Settings.")
    }
    throw ProviderError.coded("window_not_found", "app '\(app.name)' has no accessibility window; make sure the app has a visible window, then retry with --restore-window.")
}

private func lookupUsableWindow(
    systemWide: AXUIElement,
    appElement: AXUIElement,
    app: AppDescriptor
) -> AXUIElement? {
    if let window = focusedSystemWindow(systemWide: systemWide, app: app) {
        return window
    }
    if let window = copyElement(appElement, kAXFocusedWindowAttribute as String), usableWindow(window) {
        return window
    }
    if let windows = copyArray(appElement, kAXWindowsAttribute as String) {
        return windows.first(where: usableWindow)
    }
    return nil
}

private func focusedSystemWindow(systemWide: AXUIElement, app: AppDescriptor) -> AXUIElement? {
    guard let focusedApp = copyElement(systemWide, kAXFocusedApplicationAttribute as String),
          pidAttribute(focusedApp) == app.pid
    else {
        return nil
    }
    if let window = copyElement(systemWide, kAXFocusedWindowAttribute as String), usableWindow(window) {
        return window
    }
    if let window = copyElement(focusedApp, kAXFocusedWindowAttribute as String), usableWindow(window) {
        return window
    }
    if let windows = copyArray(focusedApp, kAXWindowsAttribute as String) {
        return windows.first(where: usableWindow)
    }
    return nil
}

private func isTargetWindowFocused(_ snapshot: Snapshot) -> Bool {
    guard let focusedWindow = focusedSystemWindow(systemWide: AXUIElementCreateSystemWide(), app: snapshot.app) else {
        return false
    }
    if windowNumber(focusedWindow) == snapshot.windowId {
        return true
    }
    guard let frame = absoluteFrame(focusedWindow) else {
        return false
    }
    let intersection = frame.intersection(snapshot.windowBounds)
    return !intersection.isNull && intersection.area >= min(frame.area, snapshot.windowBounds.area) * 0.75
}

private enum AXElementProbe {
    case value(AXUIElement)
    case absent
    case unavailable
}

private func copyElementProbe(_ element: AXUIElement, _ attribute: String) -> AXElementProbe {
    var value: CFTypeRef?
    switch AXUIElementCopyAttributeValue(element, attribute as CFString, &value) {
    case .success:
        guard let value else { return .unavailable }
        return .value(value as! AXUIElement)
    case .noValue:
        return .absent
    default:
        return .unavailable
    }
}

private func currentSyntheticClickRecipient(
    snapshot: Snapshot,
    point: CGPoint
) -> SyntheticMouseClickDelivery.RecipientObservation {
    let target = syntheticClickRecipient(pid: snapshot.app.pid, windowId: snapshot.windowId)
    var cachedTargetCandidates: [WindowCandidate]?
    func targetCandidates() -> [WindowCandidate] {
        if let cachedTargetCandidates { return cachedTargetCandidates }
        let candidates = WindowCapture.candidates(pid: snapshot.app.pid)
        cachedTargetCandidates = candidates
        return candidates
    }
    switch focusedSyntheticClickRecipient(
        targetPID: snapshot.app.pid,
        targetCandidates: targetCandidates
    ) {
    case let .focused(focused):
        guard focused == target else { return .focused(focused) }
        switch hitTestSyntheticClickRecipient(
            at: point,
            targetPID: snapshot.app.pid,
            targetCandidates: targetCandidates
        ) {
        case let .focused(recipient):
            return .focused(recipient)
        case .dismissed, .unavailable:
            return .unavailable
        }
    case .dismissed:
        return .dismissed
    case .unavailable:
        return .unavailable
    }
}

private func focusedSyntheticClickRecipient(
    targetPID: pid_t,
    targetCandidates: () -> [WindowCandidate]
) -> SyntheticMouseClickDelivery.RecipientObservation {
    let systemWide = AXUIElementCreateSystemWide()
    let focusedApp: AXUIElement
    switch copyElementProbe(systemWide, kAXFocusedApplicationAttribute as String) {
    case let .value(value):
        focusedApp = value
    case .absent:
        return .dismissed
    case .unavailable:
        return .unavailable
    }
    guard let ownerPID = pidAttribute(focusedApp) else { return .unavailable }

    let focusedWindow: AXUIElement
    switch copyElementProbe(focusedApp, kAXFocusedWindowAttribute as String) {
    case let .value(value):
        focusedWindow = value
    case .absent:
        guard ownerPID == targetPID else { return .unavailable }
        return .dismissed
    case .unavailable:
        return .unavailable
    }

    if let windowId = windowNumber(focusedWindow) {
        return .focused(syntheticClickRecipient(pid: ownerPID, windowId: windowId))
    }
    guard ownerPID == targetPID else { return .unavailable }
    guard let frame = absoluteFrame(focusedWindow),
          let candidate = SyntheticMouseClickDelivery.uniqueWindowCandidate(
            from: targetCandidates(),
            matching: {
              windowFramesMatch($0.bounds, frame)
            }
          )
    else { return .unavailable }
    return .focused(syntheticClickRecipient(pid: ownerPID, windowId: candidate.windowId))
}

private func hitTestSyntheticClickRecipient(
    at point: CGPoint,
    targetPID: pid_t,
    targetCandidates: () -> [WindowCandidate]
) -> SyntheticMouseClickDelivery.RecipientObservation {
    let systemWide = AXUIElementCreateSystemWide()
    var hitElement: AXUIElement?
    switch AXUIElementCopyElementAtPosition(
        systemWide,
        Float(point.x),
        Float(point.y),
        &hitElement
    ) {
    case .success:
        break
    case .noValue:
        return .dismissed
    default:
        return .unavailable
    }
    guard let hitElement,
          let ownerPID = pidAttribute(hitElement),
          let window = containingWindow(hitElement)
    else { return .unavailable }
    if let windowId = windowNumber(window) {
        return .focused(syntheticClickRecipient(pid: ownerPID, windowId: windowId))
    }
    guard ownerPID == targetPID else { return .unavailable }
    guard let frame = absoluteFrame(window),
          let candidate = SyntheticMouseClickDelivery.uniqueWindowCandidate(
            from: targetCandidates(),
            matching: {
              windowFramesMatch($0.bounds, frame)
            }
          )
    else { return .unavailable }
    return .focused(syntheticClickRecipient(pid: ownerPID, windowId: candidate.windowId))
}

private func containingWindow(_ element: AXUIElement) -> AXUIElement? {
    var current = element
    for _ in 0..<64 {
        if stringAttribute(current, kAXRoleAttribute as String) == kAXWindowRole as String {
            return current
        }
        if let window = copyElement(current, kAXWindowAttribute as String) {
            return window
        }
        guard let parent = copyElement(current, kAXParentAttribute as String) else {
            return nil
        }
        current = parent
    }
    return nil
}

private func syntheticClickRecipient(
    pid: pid_t,
    windowId: CGWindowID
) -> SyntheticMouseClickDelivery.Recipient {
    SyntheticMouseClickDelivery.Recipient(ownerPID: pid, windowID: windowId)
}

private func requireTargetWindowFocused(_ snapshot: Snapshot, restoreWindowRequested: Bool) throws {
    guard let failure = KeyboardInputSafety.syntheticInputFocusFailure(
        targetWindowFocused: isTargetWindowFocused(snapshot),
        restoreWindowRequested: restoreWindowRequested
    ) else {
        return
    }
    switch failure {
    case .targetNotFocused:
        throw ProviderError.coded("window_not_focused", "keyboard input requires the target \(snapshot.app.name) window to be focused; retry with --restore-window or use set-value for editable elements")
    case .targetNotFocusedAfterRestore:
        throw ProviderError.coded("window_not_focused", "keyboard input requires the target \(snapshot.app.name) window to be focused; --restore-window was requested but the target is still not focused; bring it forward manually or check Accessibility permissions")
    }
}

private func matchingWindow(appElement: AXUIElement, capture: WindowCapture, focused: AXUIElement, explicitTarget: Bool) -> AXUIElement? {
    guard let windows = copyArray(appElement, kAXWindowsAttribute as String) else {
        return nil
    }
    if let byNumber = windows.first(where: { windowNumber($0) == capture.windowId }) {
        return byNumber
    }
    if let byBounds = windows.first(where: { window in
        guard usableWindow(window), let frame = absoluteFrame(window) else { return false }
        let intersection = frame.intersection(capture.bounds)
        return !intersection.isNull && intersection.area >= min(frame.area, capture.bounds.area) * 0.75
    }) {
        return byBounds
    }
    if explicitTarget {
        return nil
    }
    guard let titleHint = capture.title, !titleHint.isEmpty else {
        return focused
    }
    return windows.first {
        usableWindow($0) && stringAttribute($0, kAXTitleAttribute as String) == titleHint
    } ?? focused
}

/// Bring the target's window forward. This activates the exact running
/// instance the selector resolved to, by pid, and never asks LaunchServices
/// for an app by bundle id (neither `open` by bundle nor NSWorkspace's open by bundle):
/// when builds share a bundle id, that launched a different, stale copy. An
/// instance that is no longer running is an error; nothing is launched.
private func recoverWindowImpl(
    _ app: AppDescriptor,
    windowId: CGWindowID? = nil,
    windowBounds: CGRect? = nil,
    sleepOutsideLock: (Int) -> Void
) throws {
    let current = NSRunningApplication(processIdentifier: app.pid)
    let decision = RunningAppActivation.decide(
        targetPid: app.pid,
        name: app.name,
        current: current.map {
            RunningAppInstance(pid: $0.processIdentifier, bundleId: $0.bundleIdentifier, isTerminated: $0.isTerminated || !pidIsLive($0.processIdentifier))
        }
    )
    guard case .activate = decision, let running = current else {
        if case let .refuse(code, message) = decision {
            throw ProviderError.coded(code, message)
        }
        throw ProviderError.coded(RunningAppActivation.notRunningCode, RunningAppActivation.notRunningMessage(name: app.name, pid: app.pid))
    }
    let appElement = AXUIElementCreateApplication(app.pid)
    let focusedWindow = copyElement(appElement, kAXFocusedWindowAttribute as String)
    var cachedWindows: [AXUIElement]?
    func windows() -> [AXUIElement] {
        if let cachedWindows { return cachedWindows }
        let value = copyArray(appElement, kAXWindowsAttribute as String) ?? []
        cachedWindows = value
        return value
    }
    let targetWindow: AXUIElement?
    if let focusedWindow,
       (windowId == nil && windowBounds == nil || windowMatchesCapture(
           focusedWindow,
           windowId: windowId,
           windowBounds: windowBounds
       )) {
        targetWindow = focusedWindow
    } else {
        let exactWindow = windowId.flatMap { targetId in
            windows().first { windowNumber($0) == targetId }
        }
        targetWindow = exactWindow ?? windowBounds.flatMap { targetBounds in
            windows().first { window in
                absoluteFrame(window).map { windowFramesMatch($0, targetBounds) } == true
            }
        }
    }
    let resolvedWindow = targetWindow ?? focusedWindow ?? windows().first
    if isRecoveredWindowReady(
        app: app,
        running: running,
        targetWindow: resolvedWindow,
        windowId: windowId,
        windowBounds: windowBounds
    ) {
        return
    }
    _ = running.unhide()
    _ = running.activate(options: [.activateAllWindows])
    // Frontmost through the target's own accessibility element, the same process.
    _ = AXUIElementSetAttributeValue(appElement, kAXFrontmostAttribute as CFString, kCFBooleanTrue)
    if let window = resolvedWindow {
        _ = AXUIElementSetAttributeValue(window, kAXMinimizedAttribute as CFString, kCFBooleanFalse)
        _ = AXUIElementPerformAction(window, kAXRaiseAction as CFString)
        _ = AXUIElementSetAttributeValue(window, kAXMainAttribute as CFString, kCFBooleanTrue)
        _ = AXUIElementSetAttributeValue(window, kAXFocusedAttribute as CFString, kCFBooleanTrue)
    }
    _ = WindowActivationSettling.settle(
        sleepOutsideLock: sleepOutsideLock,
        probe: {
            isRecoveredWindowReady(
                app: app,
                running: running,
                targetWindow: resolvedWindow,
                windowId: windowId,
                windowBounds: windowBounds
            )
        }
    )
}

private func isRecoveredWindowReady(
    app: AppDescriptor,
    running: NSRunningApplication,
    targetWindow: AXUIElement?,
    windowId: CGWindowID?,
    windowBounds: CGRect?
) -> Bool {
    guard running.isActive || NSWorkspace.shared.frontmostApplication?.processIdentifier == app.pid else {
        return false
    }
    guard let focused = focusedSystemWindow(systemWide: AXUIElementCreateSystemWide(), app: app) else {
        return false
    }
    if boolAttribute(focused, kAXMinimizedAttribute as String) == true {
        return false
    }
    if windowId != nil || windowBounds != nil {
        return windowMatchesCapture(focused, windowId: windowId, windowBounds: windowBounds)
    }
    if let targetWindow {
        if CFEqual(focused, targetWindow) {
            return true
        }
        if let targetId = windowNumber(targetWindow), windowNumber(focused) == targetId {
            return true
        }
    }
    return true
}

private func elementBelongsToWindow(
    _ element: AXUIElement,
    targetWindow: AXUIElement,
    capture: WindowCapture
) -> Bool {
    if CFEqual(element, targetWindow) {
        return true
    }
    guard let container = containingWindow(element) else {
        return false
    }
    if CFEqual(container, targetWindow) {
        return true
    }
    return windowMatchesCapture(container, windowId: capture.windowId, windowBounds: capture.bounds)
}

private func revalidatedElementRecord(
    expected: ElementRecord,
    appPid: pid_t,
    targetWindow: AXUIElement,
    capture: WindowCapture,
    reader: AXSnapshotReader
) -> ElementRecord? {
    guard pidAttribute(expected.element) == appPid,
          elementBelongsToWindow(expected.element, targetWindow: targetWindow, capture: capture),
          let role = reader.stringAttribute(expected.element, kAXRoleAttribute as String)
    else {
        return nil
    }
    let rawActions = reader.actions(expected.element)
    let roleDescription = reader.stringAttribute(expected.element, kAXRoleDescriptionAttribute as String)
    let title = reader.stringAttribute(expected.element, kAXTitleAttribute as String)
    let label = reader.stringAttribute(expected.element, kAXDescriptionAttribute as String)
    let url = reader.stringAttribute(expected.element, kAXURLAttribute as String)
    let linkText = role == "AXLink" ? reader.descendantTextSnippets(expected.element, limit: 2, maxDepth: 3).first : nil
    let liveNode = SnapshotRenderNode(
        role: role,
        roleDescription: roleDescription,
        title: title,
        label: label,
        linkText: linkText,
        url: url,
        rawActions: rawActions
    )
    let localFrame = reader.frame(expected.element, windowBounds: capture.bounds)
    return ElementRecord(
        index: expected.index,
        element: expected.element,
        localFrame: localFrame,
        actions: rawActions,
        signature: elementSignature(liveNode)
    )
}

private func windowMatchesCapture(
    _ window: AXUIElement,
    windowId: CGWindowID?,
    windowBounds: CGRect?
) -> Bool {
    if let windowId, windowNumber(window) == windowId { return true }
    guard let windowBounds, let frame = absoluteFrame(window) else { return false }
    return windowFramesMatch(frame, windowBounds)
}

private func windowFramesMatch(_ lhs: CGRect, _ rhs: CGRect) -> Bool {
    let tolerance: CGFloat = 2
    return abs(lhs.minX - rhs.minX) <= tolerance &&
        abs(lhs.minY - rhs.minY) <= tolerance &&
        abs(lhs.width - rhs.width) <= tolerance &&
        abs(lhs.height - rhs.height) <= tolerance
}

private func hasRequestedWindowSelector(_ params: [String: JSONValue]) -> Bool {
    params["windowId"] != nil || params["windowIndex"] != nil
}

private func requestedWindowId(_ params: [String: JSONValue]) throws -> CGWindowID? {
    guard let raw = params["windowId"] else { return nil }
    guard let value = raw.number, value >= 0, let id = boundedInteger(value, as: UInt32.self) else {
        throw ProviderError.coded("invalid_argument", "windowId is out of range")
    }
    return CGWindowID(id)
}

private func snapshotWindowKey(_ query: String, _ windowId: CGWindowID) -> String {
    "\(query.lowercased())#window:\(Int(windowId))"
}

private func snapshotCanonicalWindowIdKey(_ windowId: CGWindowID) -> String {
    "window-id:\(Int(windowId))"
}

private func snapshotWindowIndexKey(_ query: String, _ windowIndex: Int) -> String {
    "\(query.lowercased())#windowIndex:\(windowIndex)"
}

private func snapshotCanonicalWindowIndexKey(_ windowIndex: Int) -> String {
    "window-index:\(windowIndex)"
}

private func snapshotNamespace(_ params: [String: JSONValue]) -> String {
    if let session = params["session"]?.string, !session.isEmpty {
        return "session:\(session)"
    }
    if let worktree = params["worktree"]?.string, !worktree.isEmpty {
        return "worktree:\(worktree)"
    }
    return "default"
}

private func namespacedSnapshotKey(_ namespace: String, _ key: String) -> String {
    "\(namespace):\(key.lowercased())"
}

private func isExplicitSnapshotNamespace(_ namespace: String) -> Bool {
    namespace != "default"
}

private func requestedWindowIndex(_ params: [String: JSONValue]) throws -> Int? {
    guard let raw = params["windowIndex"] else { return nil }
    guard let value = raw.number, value >= 0, let index = boundedInteger(value, as: Int.self) else {
        throw ProviderError.coded("invalid_argument", "windowIndex is out of range")
    }
    return index
}

private func usableWindow(_ element: AXUIElement) -> Bool {
    stringAttribute(element, kAXRoleAttribute as String) == kAXWindowRole as String &&
        boolAttribute(element, kAXMinimizedAttribute as String) != true
}

private func focusedElement(appElement: AXUIElement) -> AXUIElement? {
    copyElement(appElement, kAXFocusedUIElementAttribute as String)
}

private func copyElement(_ element: AXUIElement, _ attribute: String) -> AXUIElement? {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, attribute as CFString, &value) == .success, let value else {
        return nil
    }
    return (value as! AXUIElement)
}

private func copyArray(_ element: AXUIElement, _ attribute: String) -> [AXUIElement]? {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, attribute as CFString, &value) == .success, let value else {
        return nil
    }
    return value as? [AXUIElement]
}

private func pidAttribute(_ element: AXUIElement) -> pid_t? {
    var pid: pid_t = 0
    guard AXUIElementGetPid(element, &pid) == .success else {
        return nil
    }
    return pid
}

private func stringAttribute(_ element: AXUIElement, _ attribute: String) -> String? {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, attribute as CFString, &value) == .success, let value else {
        return nil
    }
    if CFGetTypeID(value) == CFStringGetTypeID(), let string = value as? String {
        let trimmed = string.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }
    if CFGetTypeID(value) == CFURLGetTypeID(), let url = value as? URL {
        return url.absoluteString
    }
    return nil
}

private func rawStringAttribute(_ element: AXUIElement, _ attribute: String) -> String? {
    guard let value = rawAttributeValue(element, attribute), CFGetTypeID(value) == CFStringGetTypeID()
    else {
        return nil
    }
    return value as? String
}

private func rawAttributeValue(_ element: AXUIElement, _ attribute: String) -> CFTypeRef? {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, attribute as CFString, &value) == .success else {
        return nil
    }
    return value
}

private func boolAttribute(_ element: AXUIElement, _ attribute: String) -> Bool? {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, attribute as CFString, &value) == .success else {
        return nil
    }
    return value as? Bool
}

private func numberAttribute(_ element: AXUIElement, _ attribute: String) -> NSNumber? {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, attribute as CFString, &value) == .success else {
        return nil
    }
    return value as? NSNumber
}

private func windowNumber(_ element: AXUIElement) -> CGWindowID? {
    guard let number = numberAttribute(element, "AXWindowNumber") else {
        return nil
    }
    return CGWindowID(number.uint32Value)
}

private func absoluteFrame(_ element: AXUIElement) -> CGRect? {
    var positionValue: CFTypeRef?
    var sizeValue: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, kAXPositionAttribute as CFString, &positionValue) == .success,
          AXUIElementCopyAttributeValue(element, kAXSizeAttribute as CFString, &sizeValue) == .success,
          let positionValue,
          let sizeValue
    else {
        return nil
    }
    var point = CGPoint.zero
    var size = CGSize.zero
    guard AXValueGetValue(positionValue as! AXValue, .cgPoint, &point),
          AXValueGetValue(sizeValue as! AXValue, .cgSize, &size)
    else {
        return nil
    }
    return CGRect(origin: point, size: size)
}

private extension CGRect {
    var area: CGFloat {
        max(width, 0) * max(height, 0)
    }
}

private func actions(_ element: AXUIElement) -> [String] {
    var value: CFArray?
    guard AXUIElementCopyActionNames(element, &value) == .success, let value else {
        return []
    }
    return value as? [String] ?? []
}

private func performAction(_ element: AXUIElement, _ action: String) -> Bool {
    actions(element).contains(where: { $0.caseInsensitiveCompare(action) == .orderedSame }) &&
        AXUIElementPerformAction(element, action as CFString) == .success
}

private func isSettable(_ element: AXUIElement, _ attribute: String) -> Bool {
    var settable = DarwinBoolean(false)
    return AXUIElementIsAttributeSettable(element, attribute as CFString, &settable) == .success && settable.boolValue
}

private func frame(_ element: AXUIElement, windowBounds: CGRect) -> CGRect? {
    var positionValue: CFTypeRef?
    var sizeValue: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, kAXPositionAttribute as CFString, &positionValue) == .success,
          AXUIElementCopyAttributeValue(element, kAXSizeAttribute as CFString, &sizeValue) == .success,
          let positionValue,
          let sizeValue
    else {
        return nil
    }
    var point = CGPoint.zero
    var size = CGSize.zero
    guard AXValueGetValue(positionValue as! AXValue, .cgPoint, &point),
          AXValueGetValue(sizeValue as! AXValue, .cgSize, &size)
    else {
        return nil
    }
    return CGRect(x: point.x - windowBounds.minX, y: point.y - windowBounds.minY, width: size.width, height: size.height)
}

private func elementSignature(_ node: SnapshotRenderNode) -> String {
    // Why: cached element validation should prove identity, not reject text
    // controls because their value/placeholder/summary changed after focus.
    [
        node.role,
        node.roleDescription ?? "",
        node.title ?? "",
        node.label ?? "",
        node.linkText ?? "",
        node.url ?? "",
        SnapshotRenderHeuristics.meaningfulActions(node.rawActions, role: node.role).joined(separator: ","),
    ].joined(separator: "\u{1f}")
}

private func center(_ localFrame: CGRect?, in windowBounds: CGRect) -> CGPoint? {
    guard let localFrame else { return nil }
    return CGPoint(x: windowBounds.minX + localFrame.midX, y: windowBounds.minY + localFrame.midY)
}

private func screenIndex(for bounds: CGRect) -> Int? {
    guard let index = NSScreen.screens.firstIndex(where: { $0.frame.intersects(bounds) }) else {
        return nil
    }
    return index
}

private func coordinatePoint(params: [String: JSONValue], xKey: String, yKey: String, snapshot: Snapshot) throws -> CGPoint {
    let x = try requiredNumber(params, xKey)
    let y = try requiredNumber(params, yKey)
    guard x >= 0,
          y >= 0,
          x <= Double(snapshot.windowBounds.width),
          y <= Double(snapshot.windowBounds.height)
    else {
        throw ProviderError.coded(
            "invalid_argument",
            "\(xKey) and \(yKey) (\(x), \(y)) are out of window bounds [0, \(Double(snapshot.windowBounds.width))] x [0, \(Double(snapshot.windowBounds.height))]"
        )
    }
    return CGPoint(
        x: snapshot.windowBounds.minX + x,
        y: snapshot.windowBounds.minY + y
    )
}

private func screenshotScale(screenshot: ScreenshotPayload?, bounds: CGRect) -> CGSize {
    guard let screenshot, bounds.width > 0, bounds.height > 0 else {
        return CGSize(width: 1, height: 1)
    }
    return CGSize(
        width: CGFloat(screenshot.width) / bounds.width,
        height: CGFloat(screenshot.height) / bounds.height
    )
}

extension MouseButtonSelection {
    // Why: macOS has no dedicated middle-button event family; it rides `otherMouse*`
    // with the button number carried by `mouseButton:` on the event constructor.
    var cgButton: CGMouseButton {
        switch self {
        case .left:
            return .left
        case .right:
            return .right
        case .middle:
            return .center
        }
    }

    var downEvent: CGEventType {
        switch self {
        case .left:
            return .leftMouseDown
        case .right:
            return .rightMouseDown
        case .middle:
            return .otherMouseDown
        }
    }

    var upEvent: CGEventType {
        switch self {
        case .left:
            return .leftMouseUp
        case .right:
            return .rightMouseUp
        case .middle:
            return .otherMouseUp
        }
    }
}

private func mouseButton(_ raw: String?) throws -> MouseButtonSelection {
    switch ActionArgumentValidation.mouseButton(raw) {
    case let .success(button):
        return button
    case let .failure(error):
        throw ProviderError.coded("invalid_argument", error.message)
    }
}

private func renderTreeText(app: AppDescriptor, title: String, bounds: CGRect, lines: [String], focused: String?) -> String {
    var output = [
        "App=\(app.bundleId ?? app.name.replacingOccurrences(of: " ", with: "_")) (pid \(app.pid))",
        "Window: \"\(sanitize(title))\", App: \(sanitize(app.name)).",
        "",
    ]
    output.append(contentsOf: lines)
    output.append("")
    output.append(focused.map { "The focused UI element is \($0)." } ?? "No UI element is currently focused.")
    return output.joined(separator: "\n")
}

private func renderScreenshotStatus(_ status: ScreenshotStatus, snapshot: Snapshot) -> [String: Any] {
    let metadata: [String: Any] = [
        "engine": snapshot.screenshotEngine ?? "unknown",
        "windowId": Int(snapshot.windowId),
    ]
    switch status {
    case .captured:
        return ["state": "captured", "metadata": metadata]
    case .skipped:
        return ["state": "skipped", "reason": "no_screenshot_flag"]
    case let .withheld(message):
        return ["state": "skipped", "reason": OwnAppProtection.errorCode, "message": message]
    case let .failed(message):
        return ["state": "failed", "code": "screenshot_failed", "message": message, "metadata": metadata]
    }
}

private final class TreeRenderer {
    let windowBounds: CGRect
    let focused: AXUIElement?
    let compactBrowserTabs: Bool
    var lines: [String] = []
    var records: [Int: ElementRecord] = [:]
    var focusedSummary: String?
    var focusedElementId: Int?
    var truncated = false
    var maxDepthReached = false
    private let reader = AXSnapshotReader()
    private var nextIndex = 0
    static let maxNodes = 1200
    static let maxDepth = 64

    init(windowBounds: CGRect, focused: AXUIElement?, compactBrowserTabs: Bool) {
        self.windowBounds = windowBounds
        self.focused = focused
        self.compactBrowserTabs = compactBrowserTabs
    }

    /// Drop everything rendered so far; nothing of the window is served.
    func withhold(reason: String) {
        lines = ["(\(reason))"]
        records = [:]
        focusedSummary = nil
        focusedElementId = nil
    }

    func render(_ element: AXUIElement, depth: Int = 0, ancestors: [AXUIElement] = []) {
        guard nextIndex < Self.maxNodes else {
            truncated = true
            return
        }
        guard depth < Self.maxDepth else {
            truncated = true
            maxDepthReached = true
            return
        }
        guard !ancestors.contains(where: { CFEqual($0, element) }) else { return }

        let role = reader.stringAttribute(element, kAXRoleAttribute as String) ?? "AXUnknown"
        let children = reader.primaryChildren(element, role: role, windowBounds: windowBounds)
        let value = reader.valueString(element, role: role)
        let placeholder = reader.placeholderString(element)
        let rawActions = reader.actions(element)
        let rowSummary = reader.rowTextSummary(element, role: role)
        let roleDescription = reader.stringAttribute(element, kAXRoleDescriptionAttribute as String)
        let title = reader.stringAttribute(element, kAXTitleAttribute as String)
        let label = reader.stringAttribute(element, kAXDescriptionAttribute as String)
        let url = reader.stringAttribute(element, kAXURLAttribute as String)
        let linkText = role == "AXLink" ? reader.descendantTextSnippets(element, limit: 2, maxDepth: 3).first : nil
        let baseNode = SnapshotRenderNode(
            role: role,
            roleDescription: roleDescription,
            title: title,
            label: label,
            linkText: linkText,
            value: value,
            placeholder: placeholder,
            url: url,
            traits: [],
            rawActions: rawActions,
            childCount: children.count,
            rowSummary: rowSummary
        )
        let name = SnapshotRenderHeuristics.displayName(baseNode)
        let meaningful = SnapshotRenderHeuristics.meaningfulActions(rawActions, role: role)
        let localFrame = reader.frame(element, windowBounds: windowBounds)
        let traits = reader.traitsFor(element, role: role)
        let webAreaDepth = reader.webAreaDepth(role: role, ancestors: ancestors)
        let summary = reader.genericTextSummary(element, role: role, name: name, actions: meaningful, traits: traits)
        let node = SnapshotRenderNode(
            role: role,
            roleDescription: roleDescription,
            title: title,
            label: label,
            linkText: linkText,
            value: value,
            placeholder: placeholder,
            url: url,
            traits: traits,
            rawActions: rawActions,
            childCount: children.count,
            summary: summary,
            rowSummary: rowSummary,
            webAreaDepth: webAreaDepth
        )
        if SnapshotRenderHeuristics.shouldElide(node) {
            for child in children {
                render(child, depth: depth, ancestors: ancestors + [element])
            }
            return
        }

        let index = nextIndex
        nextIndex += 1
        let line = SnapshotRenderHeuristics.line(index: index, node: node)
        lines.append(String(repeating: "\t", count: depth) + line)
        records[index] = ElementRecord(
            index: index,
            element: element,
            localFrame: localFrame,
            actions: rawActions,
            signature: elementSignature(node)
        )
        if let focused, CFEqual(focused, element) {
            focusedElementId = index
            focusedSummary = line
        }
        if summary != nil || SnapshotRenderHeuristics.shouldSuppressChildren(node) {
            return
        }
        if compactBrowserTabs, let tabStripCompaction = tabStripCompaction(parent: node, children: children) {
            for (childIndex, child) in children.enumerated() where tabStripCompaction.retainedIndexes.contains(childIndex) {
                render(child, depth: depth + 1, ancestors: ancestors + [element])
            }
            lines.append(
                String(repeating: "\t", count: depth + 1) +
                    "... \(tabStripCompaction.omittedCount) inactive browser tabs omitted"
            )
            return
        }
        let childLineStart = lines.count
        for child in children {
            render(child, depth: depth + 1, ancestors: ancestors + [element])
        }
        if compactBrowserTabs {
            compactRenderedBrowserTabs(parent: node, startLine: childLineStart, depth: depth + 1)
        }
    }

    private func tabStripCompaction(parent: SnapshotRenderNode, children: [AXUIElement]) -> SnapshotTabStripCompaction? {
        guard SnapshotRenderHeuristics.shouldInspectTabStripCompaction(parent: parent, childCount: children.count) else {
            return nil
        }
        // Why: browsers expose every open tab through AX; retaining only the active
        // tab keeps snapshots focused on the current page instead of stale tab titles.
        return SnapshotRenderHeuristics.tabStripCompaction(
            parent: parent,
            childCount: children.count,
            childRole: { index in
                let child = children[index]
                let role = reader.stringAttribute(child, kAXRoleAttribute as String) ?? "AXUnknown"
                let roleDescription = reader.stringAttribute(child, kAXRoleDescriptionAttribute as String)
                return (role: role, roleDescription: roleDescription)
            },
            isChildSelected: { index in
                let child = children[index]
                if reader.boolAttribute(child, kAXSelectedAttribute as String) == true {
                    return true
                }
                let role = reader.stringAttribute(child, kAXRoleAttribute as String) ?? "AXUnknown"
                return SnapshotRenderHeuristics.isSelectedBrowserTab(
                    isSelected: false,
                    value: reader.valueString(child, role: role)
                )
            }
        )
    }

    private func compactRenderedBrowserTabs(parent: SnapshotRenderNode, startLine: Int, depth: Int) {
        guard SnapshotRenderHeuristics.roleText(parent) == "scroll area" else { return }
        let indent = String(repeating: "\t", count: depth)
        let tabLineIndexes = lines.indices.dropFirst(startLine).filter { lineIndex in
            isDirectRenderedBrowserTabLine(lines[lineIndex], indent: indent)
        }
        guard tabLineIndexes.count >= 10 else { return }
        let activeLineIndexes = Set(tabLineIndexes.filter { lineIndex in
            isActiveRenderedBrowserTabLine(lines[lineIndex])
        })
        guard !activeLineIndexes.isEmpty else { return }

        let insertionIndex = tabLineIndexes.first!
        var omittedCount = 0
        for lineIndex in tabLineIndexes.reversed() where !activeLineIndexes.contains(lineIndex) {
            if let recordIndex = renderedElementIndex(lines[lineIndex], indent: indent) {
                records.removeValue(forKey: recordIndex)
                if focusedElementId == recordIndex {
                    focusedElementId = nil
                    focusedSummary = nil
                }
            }
            lines.remove(at: lineIndex)
            omittedCount += 1
        }
        guard omittedCount > 0 else { return }
        lines.insert("\(indent)... \(omittedCount) inactive browser tabs omitted", at: insertionIndex)
    }
}

private final class AXSnapshotReader {
    private enum CachedAttribute {
        case missing
        case found(CFTypeRef)
    }

    private final class ElementCache {
        let element: AXUIElement
        var loadedAttributeNames = false
        var advertisedAttributes: Set<String>?
        var attributes: [String: CachedAttribute] = [:]
        var actions: [String]?
        var settable: [String: Bool] = [:]

        init(element: AXUIElement) {
            self.element = element
        }
    }

    private var elementsByHash: [CFHashCode: [ElementCache]] = [:]

    func stringAttribute(_ element: AXUIElement, _ attribute: String) -> String? {
        guard let value = copyAttribute(element, attribute) else { return nil }
        if CFGetTypeID(value) == CFStringGetTypeID(), let string = value as? String {
            let trimmed = string.trimmingCharacters(in: .whitespacesAndNewlines)
            return trimmed.isEmpty ? nil : trimmed
        }
        if CFGetTypeID(value) == CFURLGetTypeID(), let url = value as? URL {
            return url.absoluteString
        }
        return nil
    }

    func boolAttribute(_ element: AXUIElement, _ attribute: String) -> Bool? {
        copyAttribute(element, attribute) as? Bool
    }

    func numberAttribute(_ element: AXUIElement, _ attribute: String) -> NSNumber? {
        copyAttribute(element, attribute) as? NSNumber
    }

    func copyArray(_ element: AXUIElement, _ attribute: String) -> [AXUIElement]? {
        copyAttribute(element, attribute) as? [AXUIElement]
    }

    func actions(_ element: AXUIElement) -> [String] {
        let cache = cache(for: element)
        if let actions = cache.actions {
            return actions
        }
        var value: CFArray?
        let actions = AXUIElementCopyActionNames(element, &value) == .success ? value as? [String] ?? [] : []
        cache.actions = actions
        return actions
    }

    func isSettable(_ element: AXUIElement, _ attribute: String) -> Bool {
        let cache = cache(for: element)
        if let cached = cache.settable[attribute] {
            return cached
        }
        var settable = DarwinBoolean(false)
        let value = AXUIElementIsAttributeSettable(element, attribute as CFString, &settable) == .success && settable.boolValue
        cache.settable[attribute] = value
        return value
    }

    func frame(_ element: AXUIElement, windowBounds: CGRect) -> CGRect? {
        guard let absolute = absoluteFrame(element) else { return nil }
        return CGRect(
            x: absolute.minX - windowBounds.minX,
            y: absolute.minY - windowBounds.minY,
            width: absolute.width,
            height: absolute.height
        )
    }

    func primaryChildren(_ element: AXUIElement, role: String, windowBounds: CGRect) -> [AXUIElement] {
        if usesRowsAsPrimaryChildren(role: role),
           let rows = visibleRows(parent: element, windowBounds: windowBounds) {
            return rows
        }
        return copyArray(element, kAXChildrenAttribute as String) ?? []
    }

    func valueString(_ element: AXUIElement, role: String) -> String? {
        if isSecureTextElement(element, role: role) {
            return "[redacted]"
        }
        if let string = stringAttribute(element, kAXValueAttribute as String) {
            return string
        }
        if let number = numberAttribute(element, kAXValueAttribute as String) {
            return number.stringValue
        }
        return nil
    }

    func placeholderString(_ element: AXUIElement) -> String? {
        stringAttribute(element, "AXPlaceholderValue") ?? stringAttribute(element, "AXPlaceholder")
    }

    func traitsFor(_ element: AXUIElement, role: String) -> [String] {
        var traits: [String] = []
        if boolAttribute(element, kAXSelectedAttribute as String) == true { traits.append("selected") }
        if boolAttribute(element, kAXExpandedAttribute as String) == true { traits.append("expanded") }
        if boolAttribute(element, kAXEnabledAttribute as String) == false { traits.append("disabled") }
        if valueSettableRoles.contains(role), isSettable(element, kAXValueAttribute as String) { traits.append("settable") }
        return traits
    }

    func genericTextSummary(
        _ element: AXUIElement,
        role: String,
        name: String?,
        actions: [String],
        traits: [String]
    ) -> String? {
        guard (role == kAXGroupRole as String || role == kAXUnknownRole as String),
              name == nil,
              actions.isEmpty,
              traits.isEmpty
        else {
            return nil
        }
        guard let texts = plainTextSubtreeSnippets(element, limit: 8, maxDepth: 4),
              texts.count >= 2
        else {
            return nil
        }
        let summary = texts.joined(separator: " ")
        guard summary.count <= 220 else { return nil }
        return summary
    }

    func rowTextSummary(_ element: AXUIElement, role: String) -> String? {
        guard ["AXRow", "AXCell", "AXOutlineRow"].contains(role) else { return nil }
        let texts = descendantTextSnippets(element, limit: 6, maxDepth: 3)
        guard !texts.isEmpty else { return nil }
        return texts.joined(separator: " ")
    }

    func descendantTextSnippets(_ element: AXUIElement, limit: Int, maxDepth: Int) -> [String] {
        var values: [String] = []
        var seen = Set<String>()

        func collect(_ node: AXUIElement, depth: Int) {
            guard values.count < limit, depth <= maxDepth else { return }
            let role = stringAttribute(node, kAXRoleAttribute as String) ?? ""
            if role == kAXStaticTextRole as String || role == "AXLink" {
                let valueCandidate = isSecureTextElement(node, role: role)
                    ? SensitiveFieldRedaction.redactedPlaceholder
                    : stringAttribute(node, kAXValueAttribute as String)
                for candidate in [
                    valueCandidate,
                    stringAttribute(node, kAXTitleAttribute as String),
                    stringAttribute(node, kAXDescriptionAttribute as String),
                ] {
                    guard let candidate else { continue }
                    let text = preview(candidate, maxLength: 80)
                    guard !text.isEmpty, seen.insert(text).inserted else { continue }
                    values.append(text)
                    if values.count >= limit { return }
                }
            }
            for child in copyArray(node, kAXChildrenAttribute as String) ?? [] {
                collect(child, depth: depth + 1)
                if values.count >= limit { return }
            }
        }

        collect(element, depth: 0)
        return values
    }

    func webAreaDepth(role: String, ancestors: [AXUIElement]) -> Int? {
        if role == "AXWebArea" { return 0 }
        guard let index = ancestors.firstIndex(where: { stringAttribute($0, kAXRoleAttribute as String) == "AXWebArea" }) else {
            return nil
        }
        return ancestors.count - index
    }

    private func copyAttribute(_ element: AXUIElement, _ attribute: String) -> CFTypeRef? {
        let cache = cache(for: element)
        if let cached = cache.attributes[attribute] {
            switch cached {
            case .missing:
                return nil
            case let .found(value):
                return value
            }
        }
        if let advertisedAttributes = advertisedAttributes(cache),
           !SnapshotRenderHeuristics.supportsAttribute(attribute, advertisedAttributes: advertisedAttributes) {
            cache.attributes[attribute] = .missing
            return nil
        }
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, attribute as CFString, &value) == .success, let value else {
            cache.attributes[attribute] = .missing
            return nil
        }
        cache.attributes[attribute] = .found(value)
        return value
    }

    private func advertisedAttributes(_ cache: ElementCache) -> Set<String>? {
        if cache.loadedAttributeNames {
            return cache.advertisedAttributes
        }
        cache.loadedAttributeNames = true
        var value: CFArray?
        guard AXUIElementCopyAttributeNames(cache.element, &value) == .success, let attributes = value as? [String] else {
            return nil
        }
        cache.advertisedAttributes = Set(attributes)
        return cache.advertisedAttributes
    }

    private func absoluteFrame(_ element: AXUIElement) -> CGRect? {
        guard let positionValue = copyAttribute(element, kAXPositionAttribute as String),
              let sizeValue = copyAttribute(element, kAXSizeAttribute as String)
        else {
            return nil
        }
        var point = CGPoint.zero
        var size = CGSize.zero
        guard AXValueGetValue(positionValue as! AXValue, .cgPoint, &point),
              AXValueGetValue(sizeValue as! AXValue, .cgSize, &size)
        else {
            return nil
        }
        return CGRect(origin: point, size: size)
    }

    private func visibleRows(parent: AXUIElement, windowBounds: CGRect) -> [AXUIElement]? {
        var cachedParentFrame: CGRect??
        func parentFrame() -> CGRect? {
            if let cachedParentFrame { return cachedParentFrame }
            let computed = frame(parent, windowBounds: windowBounds)
            cachedParentFrame = computed
            return computed
        }
        return SnapshotRenderHeuristics.selectVisibleRows(
            directVisibleRows: {
                copyArray(parent, kAXVisibleRowsAttribute as String)
            },
            allRows: {
                copyArray(parent, kAXRowsAttribute as String)
            },
            hasParentFrame: { parentFrame() != nil },
            isRowVisible: { row in
                guard let containerFrame = parentFrame(),
                      let rowFrame = frame(row, windowBounds: windowBounds)
                else {
                    return false
                }
                return rowFrame.intersects(containerFrame)
            }
        )
    }

    private func isSecureTextElement(_ element: AXUIElement, role: String) -> Bool {
        if role == "AXSecureTextField" {
            return true
        }
        let subrole = stringAttribute(element, kAXSubroleAttribute as String)
        if subrole == "AXSecureTextField" {
            return true
        }
        if SnapshotRenderHeuristics.shouldProbeSecureTextMetadata(role: role),
           SensitiveFieldRedaction.isSensitiveMetadata(
               role: role,
               subrole: subrole,
               title: stringAttribute(element, kAXTitleAttribute as String),
               description: stringAttribute(element, kAXDescriptionAttribute as String),
               placeholder: placeholderString(element),
               identifier: stringAttribute(element, kAXIdentifierAttribute as String)
                   ?? stringAttribute(element, "AXDOMIdentifier")
           ) {
            return true
        }
        return hasSensitiveAncestor(element)
    }

    private func hasSensitiveAncestor(_ element: AXUIElement, maxDepth: Int = 16) -> Bool {
        var current = element
        for _ in 0..<maxDepth {
            guard let parent = copyElementAttribute(current, kAXParentAttribute as String) else {
                break
            }
            let parentRole = stringAttribute(parent, kAXRoleAttribute as String) ?? ""
            if SensitiveFieldRedaction.topLevelAncestorRoles.contains(parentRole) {
                break
            }
            if SensitiveFieldRedaction.isSensitiveMetadata(
                role: parentRole,
                subrole: stringAttribute(parent, kAXSubroleAttribute as String),
                title: stringAttribute(parent, kAXTitleAttribute as String),
                description: stringAttribute(parent, kAXDescriptionAttribute as String),
                placeholder: placeholderString(parent),
                identifier: stringAttribute(parent, kAXIdentifierAttribute as String)
                    ?? stringAttribute(parent, "AXDOMIdentifier")
            ) {
                return true
            }
            current = parent
        }
        return false
    }

    private func copyElementAttribute(_ element: AXUIElement, _ attribute: String) -> AXUIElement? {
        guard let value = copyAttribute(element, attribute),
              CFGetTypeID(value) == AXUIElementGetTypeID()
        else {
            return nil
        }
        return unsafeBitCast(value, to: AXUIElement.self)
    }

    private func plainTextSubtreeSnippets(_ element: AXUIElement, limit: Int, maxDepth: Int) -> [String]? {
        var sawText = false
        var values: [String] = []
        var seen = Set<String>()
        let allowedContainerRoles: Set<String> = [
            kAXGroupRole as String,
            kAXUnknownRole as String,
            kAXStaticTextRole as String,
            "AXLink",
            "AXImage",
        ]

        func visit(_ node: AXUIElement, depth: Int) -> Bool {
            guard depth <= maxDepth else { return false }
            let role = stringAttribute(node, kAXRoleAttribute as String) ?? "AXUnknown"
            guard allowedContainerRoles.contains(role) else { return false }
            guard SnapshotRenderHeuristics.meaningfulActions(actions(node), role: role).isEmpty else { return false }
            if role == kAXStaticTextRole as String || role == "AXLink" {
                sawText = true
                if values.count < limit {
                    let valueCandidate = isSecureTextElement(node, role: role)
                        ? SensitiveFieldRedaction.redactedPlaceholder
                        : stringAttribute(node, kAXValueAttribute as String)
                    for candidate in [
                        valueCandidate,
                        stringAttribute(node, kAXTitleAttribute as String),
                        stringAttribute(node, kAXDescriptionAttribute as String),
                    ] {
                        guard let candidate else { continue }
                        let text = preview(candidate, maxLength: 80)
                        guard !text.isEmpty, seen.insert(text).inserted else { continue }
                        values.append(text)
                        if values.count >= limit { break }
                    }
                }
            }
            for child in copyArray(node, kAXChildrenAttribute as String) ?? [] {
                guard visit(child, depth: depth + 1) else { return false }
            }
            return true
        }

        guard visit(element, depth: 0), sawText else { return nil }
        return values
    }

    private func cache(for element: AXUIElement) -> ElementCache {
        let hash = CFHash(element)
        if let cache = elementsByHash[hash]?.first(where: { CFEqual($0.element, element) }) {
            return cache
        }
        let cache = ElementCache(element: element)
        elementsByHash[hash, default: []].append(cache)
        return cache
    }
}

private let valueSettableRoles: Set<String> = [
    kAXCheckBoxRole as String,
    kAXComboBoxRole as String,
    kAXRadioButtonRole as String,
    "AXSearchField",
    kAXSliderRole as String,
    kAXTextAreaRole as String,
    kAXTextFieldRole as String,
]

private func usesRowsAsPrimaryChildren(role: String) -> Bool {
    [
        kAXBrowserRole as String,
        kAXListRole as String,
        kAXOutlineRole as String,
        kAXTableRole as String,
    ].contains(role)
}

private func isDirectRenderedBrowserTabLine(_ line: String, indent: String) -> Bool {
    guard line.hasPrefix(indent), !line.dropFirst(indent.count).hasPrefix("\t") else {
        return false
    }
    let text = String(line.dropFirst(indent.count))
    return text.range(of: #"^\d+ tab($| \(|,)"#, options: .regularExpression) != nil
}

private func isActiveRenderedBrowserTabLine(_ line: String) -> Bool {
    line.contains("(selected") || line.contains("Value: 1")
}

private func renderedElementIndex(_ line: String, indent: String) -> Int? {
    let text = line.dropFirst(indent.count)
    let digits = text.prefix { character in
        character >= "0" && character <= "9"
    }
    return Int(digits)
}

private func sanitize(_ value: String) -> String {
    value.replacingOccurrences(of: "\n", with: " ").replacingOccurrences(of: "\r", with: " ")
}

private func preview(_ value: String, maxLength: Int = 120) -> String {
    let clean = sanitize(value)
    if clean.count <= maxLength {
        return clean
    }
    return String(clean.prefix(maxLength)) + "..."
}

private func actionMetadata(
    path: String,
    actionName: String? = nil,
    fallbackReason: String? = nil,
    verification: [String: Any]? = nil
) -> [String: Any] {
    var metadata: [String: Any] = [
        "path": path,
        "actionName": jsonNullable(actionName),
        "fallbackReason": jsonNullable(fallbackReason),
    ]
    if let verification {
        metadata["verification"] = verification
    }
    return metadata
}

private func verifiedAction(property: String, expected: String? = nil, actualPreview: String? = nil) -> [String: Any] {
    [
        "state": "verified",
        "property": property,
        "expected": jsonNullable(expected),
        "actualPreview": jsonNullable(actualPreview),
    ]
}

private func unverifiedAction(reason: String, expected: String? = nil, actualPreview: String? = nil) -> [String: Any] {
    [
        "state": "unverified",
        "reason": reason,
        "expected": jsonNullable(expected),
        "actualPreview": jsonNullable(actualPreview),
    ]
}

private func jsonNullable<T>(_ value: T?) -> Any {
    value ?? NSNull()
}

private struct WindowCandidate {
    let windowId: CGWindowID
    let layer: Int
    let bounds: CGRect
    let title: String?
    let alpha: CGFloat
    let isOnScreen: Bool
    let sharingState: Int?

    var score: Int {
        var value = Int(bounds.width * bounds.height)
        if layer == 0 { value += 1_000_000_000 }
        if title != nil && title?.isEmpty == false { value += 10_000_000 }
        if isOnScreen { value += 1_000_000 }
        if alpha >= 0.99 { value += 100_000 }
        return value
    }
}

private struct WindowCapture {
    let windowId: CGWindowID
    let layer: Int
    let bounds: CGRect
    let title: String?
    let image: CapturedImage?

    static func resolve(
        pid: pid_t,
        titleHint: String?,
        windowId: CGWindowID?,
        windowIndex: Int?,
        captureImage: Bool
    ) -> WindowCapture? {
        resolve(
            candidates: candidates(pid: pid),
            titleHint: titleHint,
            windowId: windowId,
            windowIndex: windowIndex,
            captureImage: captureImage
        )
    }

    static func resolve(
        candidates: [WindowCandidate],
        titleHint: String?,
        windowId: CGWindowID?,
        windowIndex: Int?,
        captureImage: Bool
    ) -> WindowCapture? {
        if let windowId {
            guard let candidate = candidates.first(where: { $0.windowId == windowId }) else { return nil }
            return WindowCapture(candidate: candidate, captureImage: captureImage)
        }
        if let windowIndex {
            let visibleWindows = candidates.filter { $0.layer == 0 }
            guard visibleWindows.indices.contains(windowIndex) else { return nil }
            return WindowCapture(candidate: visibleWindows[windowIndex], captureImage: captureImage)
        }
        guard let best = candidates.sorted(by: { lhs, rhs in
            if let titleHint, lhs.title == titleHint, rhs.title != titleHint { return true }
            if let titleHint, rhs.title == titleHint, lhs.title != titleHint { return false }
            return lhs.score > rhs.score
        }).first else {
            return nil
        }
        return WindowCapture(candidate: best, captureImage: captureImage)
    }

    private init(candidate: WindowCandidate, captureImage: Bool) {
        self.windowId = candidate.windowId
        self.layer = candidate.layer
        self.bounds = candidate.bounds
        self.title = candidate.title
        // Why: probing image APIs before TCC preflight can raise Screen
        // Recording prompts, even for --no-screenshot calls.
        if captureImage {
            self.image = Self.captureImage(windowId: candidate.windowId, bounds: candidate.bounds)
        } else {
            self.image = nil
        }
    }

    static func candidates(pid: pid_t) -> [WindowCandidate] {
        guard let infos = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] else {
            return []
        }
        return infos.compactMap { info in
            guard let ownerPid = info[kCGWindowOwnerPID as String] as? pid_t, ownerPid == pid,
                  let number = info[kCGWindowNumber as String] as? NSNumber,
                  let layer = info[kCGWindowLayer as String] as? Int,
                  let boundsDictionary = info[kCGWindowBounds as String] as? NSDictionary,
                  let bounds = CGRect(dictionaryRepresentation: boundsDictionary),
                  bounds.width >= 48,
                  bounds.height >= 48
            else {
                return nil
            }
            let alpha = info[kCGWindowAlpha as String] as? CGFloat ?? 1
            guard alpha > 0.01 else { return nil }
            let sharing = (info[kCGWindowSharingState as String] as? NSNumber).map { $0.intValue }
            if sharing == 0 { return nil }
            let isOnScreen = (info[kCGWindowIsOnscreen as String] as? Bool) ?? true
            return WindowCandidate(
                windowId: CGWindowID(number.uint32Value),
                layer: layer,
                bounds: bounds,
                title: info[kCGWindowName as String] as? String,
                alpha: alpha,
                isOnScreen: isOnScreen,
                sharingState: sharing
            )
        }
        .sorted { lhs, rhs in
            lhs.score > rhs.score
        }
    }

    func screenshotPayload() -> ScreenshotPayload? {
        guard let image, let bounded = boundedPngData(image.image) else { return nil }
        return ScreenshotPayload(
            data: bounded.data.base64EncodedString(),
            width: bounded.width,
            height: bounded.height,
            scale: Double(bounded.width) / max(Double(bounds.width), 1)
        )
    }

    private static func captureImage(windowId: CGWindowID, bounds: CGRect) -> CapturedImage? {
        if ProcessInfo.processInfo.environment["TERMINALX_COMPUTER_USE_SCK_SCREENSHOTS"] == "1",
           let image = captureImageWithScreenCaptureKit(windowId: windowId, bounds: bounds) {
            return CapturedImage(image: image, engine: "screenCaptureKit")
        }
        if let image = CGWindowListCreateImage(.null, [.optionIncludingWindow], windowId, [.boundsIgnoreFraming, .bestResolution]) {
            return CapturedImage(image: image, engine: "cgWindowList")
        }
        return nil
    }

    private static func captureImageWithScreenCaptureKit(windowId: CGWindowID, bounds: CGRect) -> CGImage? {
        try? BlockingAsync.run(timeout: 3) {
            let content = try await SCShareableContent.current
            guard let window = content.windows.first(where: { $0.windowID == windowId }) else {
                return nil
            }
            let filter = SCContentFilter(desktopIndependentWindow: window)
            let configuration = SCStreamConfiguration()
            let scale = NSScreen.screens.first(where: { $0.frame.intersects(bounds) })?.backingScaleFactor ?? NSScreen.main?.backingScaleFactor ?? 2
            configuration.width = size_t(max(1, Int((bounds.width * scale).rounded(.up))))
            configuration.height = size_t(max(1, Int((bounds.height * scale).rounded(.up))))
            configuration.scalesToFit = true
            configuration.preservesAspectRatio = true
            configuration.showsCursor = false
            configuration.ignoreShadowsSingleWindow = true
            configuration.ignoreGlobalClipSingleWindow = true
            return try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: configuration)
        }
    }
}

private final class AsyncBox<T>: @unchecked Sendable {
    var result: Result<T, Error>?
}

private enum BlockingAsync {
    static func run<T>(timeout: TimeInterval, operation: @escaping @Sendable () async throws -> T) throws -> T {
        let semaphore = DispatchSemaphore(value: 0)
        let box = AsyncBox<T>()
        let task = Task.detached {
            do {
                box.result = .success(try await operation())
            } catch {
                box.result = .failure(error)
            }
            semaphore.signal()
        }
        guard semaphore.wait(timeout: .now() + timeout) == .success else {
            task.cancel()
            throw ProviderError.coded("action_timeout", "screenshot capture timed out")
        }
        return try box.result!.get()
    }
}

private struct BoundedPNG {
    let data: Data
    let width: Int
    let height: Int
}

private func boundedPngData(_ image: CGImage) -> BoundedPNG? {
    let initialScale = ScreenshotScalePolicy.initialScale(width: image.width, height: image.height)
    let floorScale = ScreenshotScalePolicy.floorScale(
        initialScale: initialScale,
        width: image.width,
        height: image.height
    )

    // P-77: downscale to maxEdge <= 1280 BEFORE the first PNG encode so 2x Retina / 4K
    // windows never spend CPU compressing a multi-MB full-resolution PNG only to discard it.
    let initial: BoundedPNG? = autoreleasepool {
        if initialScale >= 1.0 {
            let rep = NSBitmapImageRep(cgImage: image)
            guard let data = rep.representation(using: .png, properties: [:]) else { return nil }
            return BoundedPNG(data: data, width: image.width, height: image.height)
        }
        return resizePng(image, scale: CGFloat(initialScale))
    }
    guard var best = initial else { return nil }
    if best.data.count <= ScreenshotScalePolicy.maxPngBytes {
        return best
    }

    var scale = initialScale
    var prevWidth = best.width
    var prevHeight = best.height
    for _ in 1..<ScreenshotScalePolicy.maxEncodeAttempts {
        guard let nextScale = ScreenshotScalePolicy.nextScale(
            currentScale: scale,
            currentBytes: best.data.count,
            maxBytes: ScreenshotScalePolicy.maxPngBytes,
            floorScale: floorScale
        ) else {
            break
        }
        scale = nextScale
        let dims = ScreenshotScalePolicy.scaledDimensions(
            originalWidth: image.width,
            originalHeight: image.height,
            scale: scale
        )
        if dims.width == prevWidth && dims.height == prevHeight {
            break
        }
        prevWidth = dims.width
        prevHeight = dims.height
        let resized: BoundedPNG? = autoreleasepool {
            resizePng(image, scale: CGFloat(scale))
        }
        guard let resized else {
            break
        }
        best = resized
        if resized.data.count <= ScreenshotScalePolicy.maxPngBytes {
            return resized
        }
    }
    return best
}

private func resizePng(_ image: CGImage, scale: CGFloat) -> BoundedPNG? {
    let dims = ScreenshotScalePolicy.scaledDimensions(
        originalWidth: image.width,
        originalHeight: image.height,
        scale: Double(scale)
    )
    let width = dims.width
    let height = dims.height
    guard let context = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else {
        return nil
    }
    context.interpolationQuality = .medium
    context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
    guard let resized = context.makeImage() else { return nil }
    guard let data = NSBitmapImageRep(cgImage: resized).representation(using: .png, properties: [:]) else {
        return nil
    }
    return BoundedPNG(data: data, width: width, height: height)
}

private func currentEpochMs() -> Int64 {
    Int64((Date().timeIntervalSince1970 * 1_000.0).rounded())
}

private func previewPoint(_ point: CGPoint) -> PreviewPoint {
    PreviewPoint(x: Double(point.x), y: Double(point.y))
}

private func previewRect(_ rect: CGRect) -> PreviewRect {
    PreviewRect(
        x: Double(rect.origin.x),
        y: Double(rect.origin.y),
        width: Double(rect.size.width),
        height: Double(rect.size.height)
    )
}

/// Fast (<20ms) single-attribute AX observation of focused app/window/element
/// and non-sensitive value for post-action OS-layer verification.
private func captureOSVerificationSnapshot() -> OSVerificationSnapshot {
    let timestampMs = currentEpochMs()
    let systemWide = AXUIElementCreateSystemWide()
    let focusedApp = copyElement(systemWide, kAXFocusedApplicationAttribute as String)
    let appPid = focusedApp.flatMap(pidAttribute) ?? NSWorkspace.shared.frontmostApplication?.processIdentifier
    let bundleId = appPid.flatMap { NSRunningApplication(processIdentifier: $0)?.bundleIdentifier }

    let focusedWin = copyElement(systemWide, kAXFocusedWindowAttribute as String)
        ?? focusedApp.flatMap { copyElement($0, kAXFocusedWindowAttribute as String) }
    let windowId = focusedWin.flatMap(windowNumber)
    let windowBounds = focusedWin.flatMap(absoluteFrame).map(previewRect)

    let focusedEl = focusedApp.flatMap { copyElement($0, kAXFocusedUIElementAttribute as String) }
    var focusedSignature: String?
    var valuePreview: String?
    if let focusedEl {
        let role = rawStringAttribute(focusedEl, kAXRoleAttribute as String) ?? "AXUnknown"
        let title = stringAttribute(focusedEl, kAXTitleAttribute as String) ?? ""
        let desc = stringAttribute(focusedEl, kAXDescriptionAttribute as String) ?? ""
        focusedSignature = "\(role)|\(title)|\(desc)"
        if !isSensitiveElement(focusedEl),
           let rawVal = rawStringAttribute(focusedEl, kAXValueAttribute as String) {
            valuePreview = preview(rawVal, maxLength: 80)
        }
    }

    return OSVerificationSnapshot(
        focusedAppPid: appPid,
        focusedAppBundleId: bundleId,
        focusedWindowId: windowId,
        focusedWindowBounds: windowBounds,
        focusedElementSignature: focusedSignature,
        targetValuePreview: valuePreview,
        timestampMs: timestampMs
    )
}

private enum Input {
    static func click(
        at point: CGPoint,
        button: MouseButtonSelection,
        count: Int,
        modifiers: [KeyModifier],
        targetWindow: Snapshot,
        abortCheck: () throws -> Void = {}
    ) throws {
        guard let source = CGEventSource(stateID: .combinedSessionState) else {
            throw ProviderError.coded("accessibility_error", "failed to create event source")
        }
        let flags = modifiers.reduce(into: CGEventFlags()) { result, modifier in
            result.insert(modifier.flag)
        }
        let target = syntheticClickRecipient(pid: targetWindow.app.pid, windowId: targetWindow.windowId)
        do {
            try SyntheticMouseClickDelivery.deliver(
                clickCount: count,
                target: target,
                currentObservation: {
                    currentSyntheticClickRecipient(snapshot: targetWindow, point: point)
                },
                makeEvent: { step in
                    try abortCheck()
                    let type: CGEventType
                    switch step {
                    case .move:
                        type = .mouseMoved
                    case .buttonDown:
                        type = button.downEvent
                    case .buttonUp:
                        type = button.upEvent
                    }
                    guard let event = CGEvent(
                        mouseEventSource: source,
                        mouseType: type,
                        mouseCursorPosition: point,
                        mouseButton: button.cgButton
                    ) else {
                        throw ProviderError.coded("accessibility_error", "failed to create mouse event")
                    }
                    event.setIntegerValueField(.eventSourceUserData, value: TerminalXSyntheticEventMarker)
                    event.flags = flags
                    let clickState = SyntheticMouseClickDelivery.clickState(for: step)
                    if clickState > 0 {
                        event.setIntegerValueField(.mouseEventClickState, value: clickState)
                    }
                    return event
                },
                post: { $0.post(tap: .cghidEventTap) },
                pause: { _ = usleep($0) }
            )
        } catch let failure as SyntheticMouseClickDelivery.FenceFailure {
            switch failure {
            case let .recipientChanged(expected, actual, deliveredPresses):
                let actualDescription = actual.map {
                    "pid \($0.ownerPID) window \($0.windowID)"
                } ?? "no focused window"
                let recovery = deliveredPresses == 0
                    ? "bring the target window forward, run get-app-state again, and retry"
                    : "\(deliveredPresses) press(es) may already have been delivered; run get-app-state and verify state before retrying"
                throw ProviderError.coded(
                    "window_not_focused",
                    "coordinate click aborted because target pid \(expected.ownerPID) window \(expected.windowID) is no longer the focused topmost recipient (current: \(actualDescription)); \(recovery)"
                )
            }
        }
    }

    static func scroll(pid: pid_t, at point: CGPoint, direction: String, pages: Double) throws {
        guard let delta = boundedInteger(max(1, (12 * pages).rounded()), as: Int32.self) else {
            throw ProviderError.coded("invalid_argument", "pages is out of range")
        }
        let wheel1: Int32 = direction == "up" ? delta : direction == "down" ? -delta : 0
        let wheel2: Int32 = direction == "left" ? delta : direction == "right" ? -delta : 0
        guard let event = CGEvent(scrollWheelEvent2Source: nil, units: .line, wheelCount: 2, wheel1: wheel1, wheel2: wheel2, wheel3: 0) else {
            throw ProviderError.coded("accessibility_error", "failed to create scroll event")
        }
        event.setIntegerValueField(.eventSourceUserData, value: TerminalXSyntheticEventMarker)
        event.location = point
        event.postToPid(pid)
    }

    static func drag(pid: pid_t, from start: CGPoint, to end: CGPoint, abortCheck: () throws -> Void = {}) throws {
        guard let source = CGEventSource(stateID: .combinedSessionState) else {
            throw ProviderError.coded("accessibility_error", "failed to create event source")
        }
        try abortCheck()
        try mouse(.mouseMoved, source: source, point: start, button: .left, pid: pid)
        try mouse(.leftMouseDown, source: source, point: start, button: .left, pid: pid)
        for step in 1...10 {
            try abortCheck()
            let progress = CGFloat(step) / 10
            try mouse(
                .leftMouseDragged,
                source: source,
                point: CGPoint(x: start.x + (end.x - start.x) * progress, y: start.y + (end.y - start.y) * progress),
                button: .left,
                pid: pid
            )
        }
        try mouse(.leftMouseUp, source: source, point: end, button: .left, pid: pid)
    }

    static func typeText(
        _ text: String,
        pid: pid_t,
        fence: () throws -> Void,
        abortCheck: () throws -> Void = {}
    ) throws {
        var throttle = KeyboardInputSafety.TypingFenceThrottle()
        for unit in text.utf16 {
            try abortCheck()
            if throttle.shouldCheckFence(now: ProcessInfo.processInfo.systemUptime) {
                try fence()
            }
            var char = unit
            guard let down = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: true),
                  let up = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: false)
            else {
                throw ProviderError.coded("accessibility_error", "failed to create keyboard event")
            }
            down.setIntegerValueField(.eventSourceUserData, value: TerminalXSyntheticEventMarker)
            up.setIntegerValueField(.eventSourceUserData, value: TerminalXSyntheticEventMarker)
            down.keyboardSetUnicodeString(stringLength: 1, unicodeString: &char)
            up.keyboardSetUnicodeString(stringLength: 1, unicodeString: &char)
            down.post(tap: .cghidEventTap)
            up.post(tap: .cghidEventTap)
        }
    }

    static func pressKey(
        _ key: String,
        pid: pid_t,
        fence: () throws -> Void,
        takeoverState: PhysicalTakeoverState? = nil
    ) throws {
        let parsed = try KeyMap.parse(key)
        try fence()
        var flags = CGEventFlags()
        var pressedModifiers: [KeyModifier] = []
        defer {
            for modifier in pressedModifiers.reversed() {
                flags.remove(modifier.flag)
                try? keyEvent(modifier.keyCode, down: false, flags: flags, pid: pid)
                takeoverState?.noteModifierReleased(modifier.keyCode)
            }
        }
        for modifier in parsed.modifiers {
            flags.insert(modifier.flag)
            try keyEvent(modifier.keyCode, down: true, flags: flags, pid: pid)
            pressedModifiers.append(modifier)
            takeoverState?.noteModifierPressed(modifier.keyCode)
        }
        // Why: holding the modifiers took time; look once more before the key
        // that makes the chord act.
        try fence()
        try keyEvent(parsed.keyCode, down: true, flags: flags, pid: pid)
        try keyEvent(parsed.keyCode, down: false, flags: flags, pid: pid)
    }

    static func pasteText(
        _ text: String,
        pid: pid_t,
        fence: () throws -> Void,
        takeoverState: PhysicalTakeoverState? = nil
    ) throws {
        // Why: checked before the clipboard is touched, and again by pressKey.
        try fence()
        let pasteboard = NSPasteboard.general
        let previousItems: [NSPasteboardItem] = pasteboard.pasteboardItems?.map { item in
            let copy = NSPasteboardItem()
            for type in item.types {
                if let data = item.data(forType: type) {
                    copy.setData(data, forType: type)
                }
            }
            return copy
        } ?? []
        pasteboard.clearContents()
        pasteboard.setString(text, forType: .string)
        defer {
            pasteboard.clearContents()
            if !previousItems.isEmpty {
                pasteboard.writeObjects(previousItems)
            }
        }
        try pressKey("cmd+v", pid: pid, fence: fence, takeoverState: takeoverState)
    }

    private static func mouse(
        _ type: CGEventType,
        source: CGEventSource,
        point: CGPoint,
        button: CGMouseButton,
        flags: CGEventFlags = [],
        pid: pid_t
    ) throws {
        guard let event = CGEvent(mouseEventSource: source, mouseType: type, mouseCursorPosition: point, mouseButton: button) else {
            throw ProviderError.coded("accessibility_error", "failed to create mouse event")
        }
        event.setIntegerValueField(.eventSourceUserData, value: TerminalXSyntheticEventMarker)
        event.flags = flags
        event.postToPid(pid)
    }

    private static func keyEvent(_ keyCode: CGKeyCode, down: Bool, flags: CGEventFlags, pid: pid_t) throws {
        guard let event = CGEvent(keyboardEventSource: nil, virtualKey: keyCode, keyDown: down) else {
            throw ProviderError.coded("accessibility_error", "failed to create key event")
        }
        event.setIntegerValueField(.eventSourceUserData, value: TerminalXSyntheticEventMarker)
        event.flags = flags
        event.post(tap: .cghidEventTap)
    }
}

private func isSensitiveElement(_ element: AXUIElement, maxAncestorDepth: Int = 16) -> Bool {
    var current: AXUIElement? = element
    for depth in 0...maxAncestorDepth {
        guard let node = current else { break }
        let role = rawStringAttribute(node, kAXRoleAttribute as String) ?? ""
        if depth > 0 && SensitiveFieldRedaction.topLevelAncestorRoles.contains(role) {
            break
        }
        if SensitiveFieldRedaction.isSensitiveMetadata(
            role: role,
            subrole: rawStringAttribute(node, kAXSubroleAttribute as String),
            title: rawStringAttribute(node, kAXTitleAttribute as String),
            description: rawStringAttribute(node, kAXDescriptionAttribute as String),
            placeholder: rawStringAttribute(node, "AXPlaceholderValue")
                ?? rawStringAttribute(node, "AXPlaceholder"),
            identifier: rawStringAttribute(node, kAXIdentifierAttribute as String)
                ?? rawStringAttribute(node, "AXDOMIdentifier")
        ) {
            return true
        }
        guard let parentValue = rawAttributeValue(node, kAXParentAttribute as String),
              CFGetTypeID(parentValue) == AXUIElementGetTypeID()
        else {
            break
        }
        current = unsafeBitCast(parentValue, to: AXUIElement.self)
    }
    return false
}

private enum TextInput {
    static func canReplaceSelection(_ element: AXUIElement) -> Bool {
        !isSensitiveElement(element) &&
            isSettable(element, kAXValueAttribute as String) &&
            rawStringAttribute(element, kAXValueAttribute as String) != nil
    }

    static func replaceSelection(_ element: AXUIElement, with text: String) -> [String: Any]? {
        // Why: never read, splice, or echo plaintext from a password/sensitive field;
        // returning nil falls through to synthetic/clipboard input without readback.
        guard !isSensitiveElement(element),
              isSettable(element, kAXValueAttribute as String),
              let current = rawStringAttribute(element, kAXValueAttribute as String)
        else {
            return nil
        }
        let selectedRange = selectedTextRange(element) ?? CFRange(location: current.utf16.count, length: 0)
        let startOffset = max(0, min(selectedRange.location, current.utf16.count))
        let endOffset = max(startOffset, min(startOffset + selectedRange.length, current.utf16.count))
        let start = String.Index(utf16Offset: startOffset, in: current)
        let end = String.Index(utf16Offset: endOffset, in: current)
        let next = String(current[..<start]) + text + String(current[end...])
        guard AXUIElementSetAttributeValue(element, kAXValueAttribute as CFString, next as CFString) == .success else {
            return nil
        }
        setSelectedTextRange(element, CFRange(location: startOffset + text.utf16.count, length: 0))
        guard rawStringAttribute(element, kAXValueAttribute as String) == next else {
            return nil
        }
        return SensitiveFieldRedaction.redactVerification(
            verifiedAction(
                property: "focusedText",
                expected: text,
                actualPreview: preview(next)
            ),
            isSensitive: isSensitiveElement(element)
        )
    }

    static func selectAll(_ element: AXUIElement) -> Bool {
        if isSensitiveElement(element) {
            guard let count = (rawAttributeValue(element, kAXNumberOfCharactersAttribute as String) as? NSNumber)?.intValue,
                  count >= 0
            else {
                return false
            }
            return setSelectedTextRange(element, CFRange(location: 0, length: count))
        }
        guard let current = rawStringAttribute(element, kAXValueAttribute as String) else {
            return false
        }
        return setSelectedTextRange(element, CFRange(location: 0, length: current.utf16.count))
    }

    static func selectionVerification(_ element: AXUIElement) -> [String: Any] {
        if isSensitiveElement(element) {
            if let count = (rawAttributeValue(element, kAXNumberOfCharactersAttribute as String) as? NSNumber)?.intValue,
               let selectedRange = selectedTextRange(element),
               selectedRange.location == 0,
               selectedRange.length == count {
                return SensitiveFieldRedaction.redactedSensitiveVerification(property: "selection", verified: true)
            }
            return SensitiveFieldRedaction.redactedSensitiveVerification(property: "selection", verified: false)
        }
        guard let current = rawStringAttribute(element, kAXValueAttribute as String),
              let selectedRange = selectedTextRange(element),
              selectedRange.location == 0,
              selectedRange.length == current.utf16.count
        else {
            return unverifiedAction(reason: "provider_unavailable")
        }
        return SensitiveFieldRedaction.redactVerification(
            verifiedAction(property: "selection", actualPreview: preview(current)),
            isSensitive: isSensitiveElement(element)
        )
    }

    private static func selectedTextRange(_ element: AXUIElement) -> CFRange? {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, kAXSelectedTextRangeAttribute as CFString, &value) == .success,
              let value,
              CFGetTypeID(value) == AXValueGetTypeID()
        else {
            return nil
        }
        var range = CFRange(location: 0, length: 0)
        guard AXValueGetValue(value as! AXValue, .cfRange, &range) else {
            return nil
        }
        return range
    }

    @discardableResult
    private static func setSelectedTextRange(_ element: AXUIElement, _ range: CFRange) -> Bool {
        var mutableRange = range
        guard let value = AXValueCreate(.cfRange, &mutableRange) else {
            return false
        }
        return AXUIElementSetAttributeValue(element, kAXSelectedTextRangeAttribute as CFString, value) == .success
    }
}

private func isSelectAllHotkey(_ key: String) -> Bool {
    let parts = key
        .lowercased()
        .replacingOccurrences(of: " ", with: "")
        .replacingOccurrences(of: "-", with: "+")
        .split(separator: "+")
        .map(String.init)
    guard parts.last == "a" else {
        return false
    }
    let modifiers = Set(parts.dropLast())
    return modifiers.contains("cmd") ||
        modifiers.contains("command") ||
        modifiers.contains("meta") ||
        modifiers.contains("cmdorctrl") ||
        modifiers.contains("commandorcontrol")
}

private struct KeyModifier {
    let keyCode: CGKeyCode
    let flag: CGEventFlags
}

private struct ParsedKey {
    let keyCode: CGKeyCode
    let modifiers: [KeyModifier]
}

private enum KeyMap {
    static func parse(_ spec: String) throws -> ParsedKey {
        let parts = spec.split(separator: "+").map { String($0).lowercased() }
        var modifiers: [KeyModifier] = []
        var keyName: String?
        for part in parts {
            if let modifier = modifier(part) {
                modifiers.append(modifier)
            } else {
                keyName = part
            }
        }
        guard let keyName, let keyCode = codes[keyName] else {
            throw ProviderError.coded("invalid_argument", "unsupported key '\(spec)'")
        }
        return ParsedKey(keyCode: keyCode, modifiers: modifiers)
    }

    static func parseModifiers(_ spec: String?) throws -> [KeyModifier] {
        guard let spec else {
            return []
        }
        let parts = spec.split(separator: "+", omittingEmptySubsequences: false)
            .map { String($0).trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }
        guard !parts.isEmpty, !parts.contains(where: \.isEmpty) else {
            throw ProviderError.coded("invalid_argument", "click modifiers require modifier keys only")
        }
        return try parts.map { part in
            guard let modifier = modifier(part) else {
                throw ProviderError.coded("invalid_argument", "unsupported click modifier '\(part)'")
            }
            return modifier
        }
    }

    private static func modifier(_ part: String) -> KeyModifier? {
        switch part {
        case "cmd", "command", "meta", "super", "win", "cmdorctrl", "commandorcontrol":
            return KeyModifier(keyCode: 55, flag: .maskCommand)
        case "ctrl", "control":
            return KeyModifier(keyCode: 59, flag: .maskControl)
        case "alt", "option":
            return KeyModifier(keyCode: 58, flag: .maskAlternate)
        case "shift":
            return KeyModifier(keyCode: 56, flag: .maskShift)
        default:
            return nil
        }
    }

    private static let codes: [String: CGKeyCode] = [
        "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9,
        "b": 11, "q": 12, "w": 13, "e": 14, "r": 15, "y": 16, "t": 17, "1": 18, "2": 19,
        "3": 20, "4": 21, "6": 22, "5": 23, "=": 24, "9": 25, "7": 26, "-": 27, "8": 28,
        "0": 29, "]": 30, "o": 31, "u": 32, "[": 33, "i": 34, "p": 35, "return": 36,
        "enter": 36, "l": 37, "j": 38, "'": 39, "k": 40, ";": 41, "\\": 42, ",": 43,
        "/": 44, "n": 45, "m": 46, ".": 47, "tab": 48, "space": 49, "`": 50,
        "backspace": 51, "delete": 51, "escape": 53, "esc": 53, "left": 123, "right": 124,
        "down": 125, "up": 126, "insert": 114, "home": 115, "pageup": 116, "page_up": 116,
        "forwarddelete": 117, "end": 119, "pagedown": 121, "page_down": 121,
    ]
}

private final class AgentRuntime: NSObject, NSApplicationDelegate {
    private static let unclaimedSessionDeadline: TimeInterval = 30

    private let socketPath: String
    private let token: String?
    private var listener: SocketListener?
    private var unclaimedSessionTimeout: DispatchWorkItem?

    init(socketPath: String, token: String?) {
        self.socketPath = socketPath
        self.token = token
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        do {
            let timeout = DispatchWorkItem {
                fputs("computer-use agent received no authenticated session before its deadline\n", stderr)
                NSApp.terminate(nil)
            }
            unclaimedSessionTimeout = timeout
            let listener = try SocketListener(
                socketPath: socketPath,
                token: token,
                onSessionClaimed: {
                    timeout.cancel()
                },
                onSessionClosed: {
                    DispatchQueue.main.async {
                        NSApp.terminate(nil)
                    }
                }
            )
            self.listener = listener
            listener.start()
            DispatchQueue.main.asyncAfter(
                deadline: .now() + Self.unclaimedSessionDeadline,
                execute: timeout
            )
        } catch {
            fputs("failed to start computer-use socket: \(error)\n", stderr)
            NSApp.terminate(nil)
        }
    }

    func applicationWillTerminate(_ notification: Notification) {
        unclaimedSessionTimeout?.cancel()
        unclaimedSessionTimeout = nil
        listener?.stop()
    }
}

private final class PermissionRuntime: NSObject, NSApplicationDelegate {
    private let initialPermission: PermissionKind?
    private var windowController: PermissionWindowController?

    init(initialPermission: PermissionKind?) {
        self.initialPermission = initialPermission
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        windowController = PermissionWindowController(
            initialPermission: initialPermission,
            terminateWhenDragAssistantCloses: initialPermission != nil
        )
        if let initialPermission {
            windowController?.openPermission(initialPermission)
        } else {
            windowController?.showWindow(nil)
            windowController?.window?.makeKeyAndOrderFront(nil)
            NSApp.activate(ignoringOtherApps: true)
        }
        windowController?.refreshPermissions()
    }

    func applicationDidBecomeActive(_ notification: Notification) {
        windowController?.refreshPermissions()
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        initialPermission == nil
    }
}

private final class PermissionWindowController: NSWindowController {
    private var dragAssistant: PermissionDragAssistantController?
    private var dragAssistantPermission: PermissionKind?
    private let initialPermission: PermissionKind?
    private let terminateWhenDragAssistantCloses: Bool
    private var permissionStatusRefresh: PermissionStatusRefreshCoordinator?

    convenience init(initialPermission: PermissionKind? = nil, terminateWhenDragAssistantCloses: Bool = false) {
        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 300, height: 315),
            styleMask: [.titled, .closable, .miniaturizable, .fullSizeContentView],
            backing: .buffered,
            defer: false
        )
        window.title = "Enable TerminalX Computer Use Helper"
        window.titleVisibility = .hidden
        window.titlebarAppearsTransparent = true
        window.backgroundColor = PermissionPalette.background
        window.center()
        window.isReleasedWhenClosed = false
        self.init(window: window, initialPermission: initialPermission, terminateWhenDragAssistantCloses: terminateWhenDragAssistantCloses)
        window.contentView = PermissionView(
            frame: window.contentView?.bounds ?? .zero,
            showDragAssistant: { [weak self] permission in
                self?.showDragAssistant(for: permission)
            },
            close: { [weak self] in
                self?.closePermissionWindow()
            }
        )
    }

    init(window: NSWindow?, initialPermission: PermissionKind?, terminateWhenDragAssistantCloses: Bool) {
        self.initialPermission = initialPermission
        self.terminateWhenDragAssistantCloses = terminateWhenDragAssistantCloses
        super.init(window: window)
        permissionStatusRefresh = PermissionStatusRefreshCoordinator(
            probe: permissionStatusSnapshotSettled,
            handler: { [weak self] snapshot in
                Task { @MainActor in
                    self?.applyPermissionStatus(snapshot)
                }
            }
        )
    }

    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    private func showDragAssistant(for permission: PermissionKind) {
        dragAssistant?.close()
        dragAssistantPermission = permission
        dragAssistant = PermissionDragAssistantController(
            permission: permission,
            fallbackVisibleFrame: window?.screen?.visibleFrame,
            onRefreshPermissions: { [weak self] in
                self?.refreshPermissions()
            },
            onClose: { [weak self] in
                if self?.terminateWhenDragAssistantCloses == true {
                    NSApp.terminate(nil)
                }
            }
        )
        dragAssistant?.showWhenReady()
    }

    private func closeDragAssistant() {
        dragAssistant?.close()
        dragAssistant = nil
        dragAssistantPermission = nil
    }

    private func completeDragAssistant() {
        guard let dragAssistant else {
            dragAssistantPermission = nil
            if terminateWhenDragAssistantCloses {
                NSApp.terminate(nil)
            }
            return
        }
        self.dragAssistant = nil
        dragAssistantPermission = nil
        dragAssistant.complete()
    }

    private func closePermissionWindow() {
        // Why: the floating assistant is a separate retained window controller and
        // can keep the helper app alive after the main permission window closes.
        closeDragAssistant()
        window?.close()
    }

    func openPermission(_ permission: PermissionKind) {
        permission.openSettings()
        showDragAssistant(for: permission)
    }

    func refreshPermissions() {
        permissionStatusRefresh?.refresh()
    }

    private func applyPermissionStatus(_ snapshot: PermissionStatusSnapshot) {
        if let initialPermission, initialPermission.isGranted(in: snapshot) {
            // Why: targeted permission helpers should finish once the requested
            // grant lands, even if other Computer Use permissions remain unset.
            completeDragAssistant()
            return
        }
        if dragAssistantPermission?.isGranted(in: snapshot) == true {
            // Why: after one grant in full setup, the remaining missing permission
            // needs fresh guidance instead of the old assistant's instructions.
            closeDragAssistant()
        }
        if PermissionKind.allCases.allSatisfy({ $0.isGranted(in: snapshot) }) {
            closeDragAssistant()
        }
        (window?.contentView as? PermissionView)?.refreshPermissions(snapshot)
    }
}

private enum PermissionKind: CaseIterable {
    case accessibility
    case screenshots

    static func parse(_ value: String?) -> PermissionKind? {
        switch value {
        case "accessibility":
            .accessibility
        case "screenshots", "screen", "screen-recording":
            .screenshots
        default:
            nil
        }
    }

    var dragInstruction: String {
        switch self {
        case .accessibility:
            "Drag TerminalX Computer Use Helper into the list above to allow Accessibility."
        case .screenshots:
            "Drag TerminalX Computer Use Helper into the list above to allow Screenshots."
        }
    }

    /// Shown instead of the drag tile when TerminalX gave no verified copy
    /// of the helper to offer.
    var manualInstruction: String {
        switch self {
        case .accessibility:
            "Click + under the list above and choose TerminalX Computer Use Helper in TerminalX.app › Contents › Resources."
        case .screenshots:
            "Click + under the list above and choose TerminalX Computer Use Helper in TerminalX.app › Contents › Resources."
        }
    }

    var title: String {
        switch self {
        case .accessibility:
            "Accessibility"
        case .screenshots:
            "Screenshots"
        }
    }

    var detail: String {
        switch self {
        case .accessibility:
            "Read and control app interfaces"
        case .screenshots:
            "Capture windows for visual state"
        }
    }

    var icon: NSImage {
        switch self {
        case .accessibility:
            NSImage(systemSymbolName: "figure", accessibilityDescription: "Accessibility") ?? NSImage()
        case .screenshots:
            NSImage(systemSymbolName: "camera.viewfinder", accessibilityDescription: "Screen Recording") ?? NSImage()
        }
    }

    func isGranted(in snapshot: PermissionStatusSnapshot) -> Bool {
        switch self {
        case .accessibility:
            snapshot.accessibilityGranted
        case .screenshots:
            snapshot.screenshotsGranted
        }
    }

    func openSettings() {
        switch self {
        case .accessibility:
            openAccessibilitySettings()
        case .screenshots:
            // The helper drag tile adds the row. Requesting capture access here
            // would also show a macOS prompt over the settings we are opening.
            openScreenRecordingSettings()
        }
    }
}

private final class PermissionView: NSView {
    private let appURL = Bundle.main.bundleURL
    private let showDragAssistant: (PermissionKind) -> Void
    private let close: () -> Void
    private var contentStack: NSStackView?
    private var contentConstraints: [NSLayoutConstraint] = []
    private var permissionStatus: PermissionStatusSnapshot?

    init(frame frameRect: NSRect, showDragAssistant: @escaping (PermissionKind) -> Void, close: @escaping () -> Void) {
        self.showDragAssistant = showDragAssistant
        self.close = close
        super.init(frame: frameRect)
        wantsLayer = true
        layer?.backgroundColor = PermissionPalette.background.cgColor
        build()
    }

    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    private func build() {
        NSLayoutConstraint.deactivate(contentConstraints)
        contentStack?.removeFromSuperview()
        contentConstraints = []

        let stack = NSStackView()
        stack.orientation = .vertical
        stack.alignment = .leading
        stack.spacing = 10
        stack.distribution = .gravityAreas
        stack.translatesAutoresizingMaskIntoConstraints = false
        addSubview(stack)
        contentStack = stack

        let icon = NSImageView(image: NSWorkspace.shared.icon(forFile: appURL.path))
        icon.imageScaling = .scaleProportionallyUpOrDown
        icon.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            icon.widthAnchor.constraint(equalToConstant: 58),
            icon.heightAnchor.constraint(equalToConstant: 58)
        ])

        let missingPermissions = permissionStatus.map { snapshot in
            PermissionKind.allCases.filter { !$0.isGranted(in: snapshot) }
        } ?? []
        let checking = permissionStatus == nil
        let ready = !checking && missingPermissions.isEmpty

        let titleText = checking
            ? "Checking Computer Use"
            : (ready ? "Computer Use is Ready" : "Enable TerminalX Computer Use Helper")
        let title = label(titleText, size: 22, weight: .bold)
        let subtitle = label(
            checking
                ? "Checking Accessibility and Screenshots."
                : (ready
                    ? "TerminalX can use local apps when you ask."
                    : "Grant permissions so TerminalX can use apps when you ask."),
            size: 12,
            weight: .regular
        )
        subtitle.textColor = PermissionPalette.secondaryText
        subtitle.alignment = .center
        subtitle.maximumNumberOfLines = 3

        let header = NSStackView(views: [icon, title, subtitle])
        header.orientation = .vertical
        header.alignment = .centerX
        header.spacing = 6
        header.translatesAutoresizingMaskIntoConstraints = false
        stack.addArrangedSubview(header)
        header.widthAnchor.constraint(equalTo: stack.widthAnchor).isActive = true
        subtitle.widthAnchor.constraint(equalTo: stack.widthAnchor, constant: -10).isActive = true

        if checking {
            let progress = NSProgressIndicator()
            progress.style = .spinning
            progress.controlSize = .small
            progress.translatesAutoresizingMaskIntoConstraints = false
            progress.startAnimation(nil)
            stack.addArrangedSubview(progress)
            progress.setContentHuggingPriority(.required, for: .horizontal)
            progress.centerXAnchor.constraint(equalTo: stack.centerXAnchor).isActive = true
        } else if ready {
            stack.addArrangedSubview(doneButton())
        } else {
            for permission in missingPermissions {
                stack.addArrangedSubview(permissionRow(permission: permission) { [weak self] in
                    permission.openSettings()
                    self?.showDragAssistant(permission)
                })
            }
        }

        contentConstraints = [
            stack.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 18),
            stack.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -18),
            stack.topAnchor.constraint(equalTo: topAnchor, constant: 22),
            stack.bottomAnchor.constraint(lessThanOrEqualTo: bottomAnchor, constant: -20)
        ]
        NSLayoutConstraint.activate(contentConstraints)
    }

    func refreshPermissions(_ snapshot: PermissionStatusSnapshot) {
        guard permissionStatus != snapshot else { return }
        permissionStatus = snapshot
        build()
    }

    private func permissionRow(permission: PermissionKind, action: @escaping () -> Void) -> NSView {
        let row = NSView()
        row.wantsLayer = true
        row.layer?.cornerRadius = 14
        row.layer?.borderWidth = 1
        row.layer?.borderColor = PermissionPalette.border.cgColor
        row.layer?.backgroundColor = PermissionPalette.card.cgColor
        row.translatesAutoresizingMaskIntoConstraints = false

        let iconView = NSImageView(image: permission.icon)
        iconView.symbolConfiguration = NSImage.SymbolConfiguration(pointSize: 30, weight: .regular)
        iconView.contentTintColor = .controlAccentColor
        iconView.translatesAutoresizingMaskIntoConstraints = false

        let titleLabel = label(permission.title, size: 13, weight: .bold)
        let detailLabel = label(permission.detail, size: 11, weight: .regular)
        detailLabel.textColor = PermissionPalette.secondaryText
        let textStack = NSStackView(views: [titleLabel, detailLabel])
        textStack.orientation = .vertical
        textStack.alignment = .leading
        textStack.spacing = 4
        textStack.translatesAutoresizingMaskIntoConstraints = false

        let button = NSButton(title: "Allow", target: nil, action: nil)
        button.bezelStyle = .rounded
        button.controlSize = .regular
        button.font = NSFont.systemFont(ofSize: 13, weight: .semibold)
        button.contentTintColor = .white
        button.bezelColor = .controlAccentColor
        let buttonTitleAttributes: [NSAttributedString.Key: Any] = [
            .foregroundColor: NSColor.white,
            .font: NSFont.systemFont(ofSize: 13, weight: .semibold)
        ]
        button.attributedTitle = NSAttributedString(string: "Allow", attributes: buttonTitleAttributes)
        button.attributedAlternateTitle = NSAttributedString(string: "Allow", attributes: buttonTitleAttributes)
        let target = ButtonTarget(action)
        button.target = target
        button.action = #selector(ButtonTarget.run)
        objc_setAssociatedObject(button, "terminalx-action", target, .OBJC_ASSOCIATION_RETAIN_NONATOMIC)
        button.translatesAutoresizingMaskIntoConstraints = false

        row.addSubview(iconView)
        row.addSubview(textStack)
        row.addSubview(button)
        NSLayoutConstraint.activate([
            row.heightAnchor.constraint(equalToConstant: 62),
            iconView.leadingAnchor.constraint(equalTo: row.leadingAnchor, constant: 12),
            iconView.centerYAnchor.constraint(equalTo: row.centerYAnchor),
            iconView.widthAnchor.constraint(equalToConstant: 34),
            iconView.heightAnchor.constraint(equalToConstant: 34),
            textStack.leadingAnchor.constraint(equalTo: iconView.trailingAnchor, constant: 10),
            textStack.centerYAnchor.constraint(equalTo: row.centerYAnchor),
            button.widthAnchor.constraint(greaterThanOrEqualToConstant: 52),
            button.heightAnchor.constraint(equalToConstant: 30),
            button.trailingAnchor.constraint(equalTo: row.trailingAnchor, constant: -12),
            button.centerYAnchor.constraint(equalTo: row.centerYAnchor),
            textStack.trailingAnchor.constraint(lessThanOrEqualTo: button.leadingAnchor, constant: -12)
        ])
        return row
    }

    private func doneButton() -> NSView {
        let button = NSButton(title: "Done", target: nil, action: nil)
        button.bezelStyle = .rounded
        button.controlSize = .regular
        button.font = NSFont.systemFont(ofSize: 13, weight: .semibold)
        button.contentTintColor = .white
        button.bezelColor = .controlAccentColor
        let buttonTitleAttributes: [NSAttributedString.Key: Any] = [
            .foregroundColor: NSColor.white,
            .font: NSFont.systemFont(ofSize: 13, weight: .semibold)
        ]
        button.attributedTitle = NSAttributedString(string: "Done", attributes: buttonTitleAttributes)
        button.attributedAlternateTitle = NSAttributedString(string: "Done", attributes: buttonTitleAttributes)
        let target = ButtonTarget(close)
        button.target = target
        button.action = #selector(ButtonTarget.run)
        objc_setAssociatedObject(button, "terminalx-action", target, .OBJC_ASSOCIATION_RETAIN_NONATOMIC)
        button.translatesAutoresizingMaskIntoConstraints = false
        button.widthAnchor.constraint(greaterThanOrEqualToConstant: 82).isActive = true
        button.heightAnchor.constraint(equalToConstant: 32).isActive = true
        return button
    }

    private func label(_ text: String, size: CGFloat, weight: NSFont.Weight) -> NSTextField {
        let label = NSTextField(labelWithString: text)
        label.font = NSFont.systemFont(ofSize: size, weight: weight)
        label.lineBreakMode = .byWordWrapping
        label.textColor = PermissionPalette.primaryText
        label.translatesAutoresizingMaskIntoConstraints = false
        return label
    }
}

private final class PermissionDragAssistantController: NSWindowController {
    private struct SettingsWindowState {
        let frame: NSRect
        let isVisible: Bool
    }

    private let fallbackVisibleFrame: NSRect?
    private let onRefreshPermissions: () -> Void
    private let onClose: () -> Void
    private var hasSeenSettingsWindow = false
    private var followTimer: Timer?
    private var isDismissed = false
    private var scheduledShowWorkItems: [DispatchWorkItem] = []

    convenience init(
        permission: PermissionKind,
        fallbackVisibleFrame: NSRect?,
        onRefreshPermissions: @escaping () -> Void,
        onClose: @escaping () -> Void
    ) {
        let window = NSPanel(
            contentRect: NSRect(x: 0, y: 0, width: 390, height: 92),
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        window.title = "Drag TerminalX Computer Use Helper"
        window.backgroundColor = .clear
        window.isOpaque = false
        window.isReleasedWhenClosed = false
        window.level = .floating
        window.hidesOnDeactivate = false
        window.isFloatingPanel = true
        window.becomesKeyOnlyIfNeeded = true
        // Why: the assistant belongs to System Settings' position; user drags
        // should either start the app-file drag or do nothing, not move the panel.
        window.isMovable = false
        window.isMovableByWindowBackground = false
        window.hasShadow = true
        self.init(
            window: window,
            fallbackVisibleFrame: fallbackVisibleFrame,
            onRefreshPermissions: onRefreshPermissions,
            onClose: onClose
        )
        window.contentView = PermissionDragAssistantView(permission: permission, appURL: verifiedDragSource) { [weak self] in
            self?.dismissFromCloseButton()
        }
    }

    init(
        window: NSWindow?,
        fallbackVisibleFrame: NSRect?,
        onRefreshPermissions: @escaping () -> Void,
        onClose: @escaping () -> Void
    ) {
        self.fallbackVisibleFrame = fallbackVisibleFrame
        self.onRefreshPermissions = onRefreshPermissions
        self.onClose = onClose
        super.init(window: window)
    }

    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    func showWhenReady() {
        guard !isDismissed else { return }
        startFollowingSettingsWindow()
        schedulePositionAndShow()
    }

    override func close() {
        isDismissed = true
        scheduledShowWorkItems.forEach { $0.cancel() }
        scheduledShowWorkItems.removeAll()
        followTimer?.invalidate()
        followTimer = nil
        super.close()
    }

    private func dismissFromCloseButton() {
        // Why: closing the NSWindow directly skips this controller's timer cleanup,
        // letting the assistant reappear while System Settings remains visible.
        complete()
    }

    func complete() {
        close()
        onClose()
    }

    private func schedulePositionAndShow() {
        scheduledShowWorkItems.forEach { $0.cancel() }
        scheduledShowWorkItems.removeAll()
        let delays = [0.12, 0.25, 0.4, 0.65, 0.95, 1.35, 1.8, 2.5]
        for (index, delay) in delays.enumerated() {
            let workItem = DispatchWorkItem { [weak self] in
                guard let self, !self.isDismissed, self.window?.isVisible != true else { return }
                if let settingsWindow = self.systemSettingsWindowState(), settingsWindow.isVisible {
                    self.positionNearSettingsWindow(settingsWindow.frame)
                    guard !self.isDismissed else { return }
                    self.showWindow(nil)
                    self.window?.orderFrontRegardless()
                } else if index == delays.count - 1 && self.systemSettingsIsFrontmost() {
                    self.positionFallback()
                    guard !self.isDismissed else { return }
                    self.showWindow(nil)
                    self.window?.orderFrontRegardless()
                }
            }
            scheduledShowWorkItems.append(workItem)
            DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: workItem)
        }
    }

    private func startFollowingSettingsWindow() {
        followTimer?.invalidate()
        followTimer = Timer.scheduledTimer(withTimeInterval: 0.35, repeats: true) { [weak self] _ in
            Task { @MainActor in
                guard let self, !self.isDismissed else { return }
                self.syncVisibilityWithSettingsWindow()
            }
        }
    }

    private func syncVisibilityWithSettingsWindow() {
        guard !isDismissed else {
            followTimer?.invalidate()
            followTimer = nil
            return
        }
        guard let window else {
            followTimer?.invalidate()
            followTimer = nil
            return
        }
        let settingsWindow = systemSettingsWindowState()
        if settingsWindow != nil {
            hasSeenSettingsWindow = true
        } else if hasSeenSettingsWindow {
            NSApp.terminate(nil)
            return
        }
        // Why: System Settings can stay visible on one display while the user
        // works on another; follow actual occlusion instead of app focus.
        if let settingsWindow, settingsWindow.isVisible {
            onRefreshPermissions()
            guard !isDismissed else { return }
            positionNearSettingsWindow(settingsWindow.frame)
            guard !isDismissed else { return }
            if !window.isVisible {
                showWindow(nil)
            }
            guard !isDismissed else { return }
            window.orderFrontRegardless()
        } else if window.isVisible {
            window.orderOut(nil)
        }
    }

    private func systemSettingsIsFrontmost() -> Bool {
        let bundleId = NSWorkspace.shared.frontmostApplication?.bundleIdentifier
        return bundleId == "com.apple.systempreferences" || bundleId == "com.apple.SystemSettings"
    }

    private func positionNearSettingsWindow(_ settingsFrame: NSRect) {
        guard let window else { return }
        let visibleFrame = visibleFrameContaining(settingsFrame)
        let x = settingsFrame.maxX - window.frame.width - 18
        let y = settingsFrame.minY + 18
        window.setFrameOrigin(clampedOrigin(x: x, y: y, window: window, visibleFrame: visibleFrame))
    }

    private func positionFallback() {
        guard let window else { return }
        let visibleFrame = fallbackVisibleFrame ?? NSScreen.main?.visibleFrame ?? NSRect(x: 0, y: 0, width: 900, height: 700)
        let origin = NSPoint(
            x: visibleFrame.midX - window.frame.width / 2,
            y: visibleFrame.minY + 24
        )
        window.setFrameOrigin(clampedOrigin(x: origin.x, y: origin.y, window: window, visibleFrame: visibleFrame))
    }

    private func clampedOrigin(x: CGFloat, y: CGFloat, window: NSWindow, visibleFrame: NSRect) -> NSPoint {
        let inset: CGFloat = 10
        let minX = visibleFrame.minX + inset
        let maxX = visibleFrame.maxX - window.frame.width - inset
        let minY = visibleFrame.minY + inset
        let maxY = visibleFrame.maxY - window.frame.height - inset
        return NSPoint(
            x: min(max(x, minX), maxX),
            y: min(max(y, minY), maxY)
        )
    }

    private func systemSettingsWindowState() -> SettingsWindowState? {
        guard let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else {
            return nil
        }
        var occludingFrames: [NSRect] = []
        for windowInfo in windows {
            guard let frame = cgWindowFrame(windowInfo), isNormalWindow(windowInfo), frame.width > 0, frame.height > 0 else {
                continue
            }
            if isSystemSettingsWindow(windowInfo), frame.width > 520, frame.height > 360 {
                return SettingsWindowState(
                    frame: appKitFrameForCGWindowFrame(frame),
                    isVisible: !isWindowFullyCovered(frame, by: occludingFrames)
                )
            }
            occludingFrames.append(frame)
        }
        return nil
    }

    private func isSystemSettingsWindow(_ windowInfo: [String: Any]) -> Bool {
        guard let ownerName = windowInfo[kCGWindowOwnerName as String] as? String else {
            return false
        }
        return ownerName == "System Settings" || ownerName == "System Preferences"
    }

    private func isNormalWindow(_ windowInfo: [String: Any]) -> Bool {
        guard (windowInfo[kCGWindowLayer as String] as? Int) == 0 else {
            return false
        }
        if let alpha = windowInfo[kCGWindowAlpha as String] as? CGFloat, alpha <= 0 {
            return false
        }
        return true
    }

    private func cgWindowFrame(_ windowInfo: [String: Any]) -> NSRect? {
        guard
            let bounds = windowInfo[kCGWindowBounds as String] as? [String: CGFloat],
            let x = bounds["X"],
            let y = bounds["Y"],
            let width = bounds["Width"],
            let height = bounds["Height"]
        else {
            return nil
        }
        return NSRect(x: x, y: y, width: width, height: height)
    }

    private func isWindowFullyCovered(_ frame: NSRect, by occludingFrames: [NSRect]) -> Bool {
        var uncoveredFrames = [frame]
        for occludingFrame in occludingFrames {
            uncoveredFrames = uncoveredFrames.flatMap { subtract(occludingFrame, from: $0) }
            if uncoveredFrames.isEmpty {
                return true
            }
        }
        return false
    }

    private func subtract(_ coveringFrame: NSRect, from frame: NSRect) -> [NSRect] {
        let overlap = frame.intersection(coveringFrame)
        guard !overlap.isNull, overlap.width > 0, overlap.height > 0 else {
            return [frame]
        }

        var remaining: [NSRect] = []
        if overlap.minY > frame.minY {
            remaining.append(NSRect(x: frame.minX, y: frame.minY, width: frame.width, height: overlap.minY - frame.minY))
        }
        if overlap.maxY < frame.maxY {
            remaining.append(NSRect(x: frame.minX, y: overlap.maxY, width: frame.width, height: frame.maxY - overlap.maxY))
        }
        if overlap.minX > frame.minX {
            remaining.append(NSRect(x: frame.minX, y: overlap.minY, width: overlap.minX - frame.minX, height: overlap.height))
        }
        if overlap.maxX < frame.maxX {
            remaining.append(NSRect(x: overlap.maxX, y: overlap.minY, width: frame.maxX - overlap.maxX, height: overlap.height))
        }
        return remaining.filter { $0.width > 0 && $0.height > 0 }
    }

    private func appKitFrameForCGWindowFrame(_ cgFrame: NSRect) -> NSRect {
        guard let screen = screenContainingCGFrame(cgFrame),
              let screenNumber = screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber
        else {
            return cgFrame
        }

        let displayBounds = CGDisplayBounds(CGDirectDisplayID(screenNumber.uint32Value))
        return NSRect(
            x: cgFrame.minX,
            y: screen.frame.maxY - (cgFrame.minY - displayBounds.minY) - cgFrame.height,
            width: cgFrame.width,
            height: cgFrame.height
        )
    }

    private func screenContainingCGFrame(_ frame: NSRect) -> NSScreen? {
        NSScreen.screens.max { lhs, rhs in
            cgDisplayBounds(for: lhs).intersection(frame).width * cgDisplayBounds(for: lhs).intersection(frame).height <
                cgDisplayBounds(for: rhs).intersection(frame).width * cgDisplayBounds(for: rhs).intersection(frame).height
        }
    }

    private func cgDisplayBounds(for screen: NSScreen) -> NSRect {
        guard let screenNumber = screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber else {
            return screen.frame
        }
        return CGDisplayBounds(CGDirectDisplayID(screenNumber.uint32Value))
    }

    private func visibleFrameContaining(_ frame: NSRect) -> NSRect {
        let screen = NSScreen.screens.max { lhs, rhs in
            lhs.frame.intersection(frame).width * lhs.frame.intersection(frame).height <
                rhs.frame.intersection(frame).width * rhs.frame.intersection(frame).height
        }
        return screen?.visibleFrame ?? NSScreen.main?.visibleFrame ?? NSRect(x: 0, y: 0, width: 900, height: 700)
    }
}

private final class PermissionDragAssistantView: NSView {
    private let permission: PermissionKind
    /// `nil` when no verified drag source was given: then there is no tile.
    private let appURL: URL?
    private let close: () -> Void

    init(permission: PermissionKind, appURL: URL?, close: @escaping () -> Void) {
        self.permission = permission
        self.appURL = appURL
        self.close = close
        super.init(frame: .zero)
        wantsLayer = true
        layer?.backgroundColor = PermissionPalette.background.cgColor
        layer?.cornerRadius = 14
        layer?.borderWidth = 1
        layer?.borderColor = PermissionPalette.border.cgColor
        layer?.masksToBounds = true
        build()
    }

    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    private func build() {
        let closeButton = NSButton(title: "", target: nil, action: nil)
        closeButton.bezelStyle = .shadowlessSquare
        closeButton.isBordered = false
        closeButton.image = NSImage(systemSymbolName: "xmark", accessibilityDescription: "Close")
        closeButton.imagePosition = .imageOnly
        closeButton.contentTintColor = PermissionPalette.secondaryText
        closeButton.controlSize = .small
        closeButton.translatesAutoresizingMaskIntoConstraints = false
        let target = ButtonTarget(close)
        closeButton.target = target
        closeButton.action = #selector(ButtonTarget.run)
        objc_setAssociatedObject(closeButton, "terminalx-action", target, .OBJC_ASSOCIATION_RETAIN_NONATOMIC)

        let instruction = label(appURL == nil ? permission.manualInstruction : permission.dragInstruction, size: 12, weight: .semibold)
        instruction.textColor = PermissionPalette.primaryText
        instruction.maximumNumberOfLines = appURL == nil ? 3 : 2

        addSubview(closeButton)
        addSubview(instruction)

        guard let appURL else {
            NSLayoutConstraint.activate([
                closeButton.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 10),
                closeButton.topAnchor.constraint(equalTo: topAnchor, constant: 10),
                closeButton.widthAnchor.constraint(equalToConstant: 18),
                closeButton.heightAnchor.constraint(equalToConstant: 18),
                instruction.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 36),
                instruction.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -16),
                instruction.topAnchor.constraint(equalTo: closeButton.topAnchor),
                instruction.bottomAnchor.constraint(lessThanOrEqualTo: bottomAnchor, constant: -10)
            ])
            return
        }
        let dragTile = DraggableAppTile(appURL: appURL)
        dragTile.translatesAutoresizingMaskIntoConstraints = false
        addSubview(dragTile)

        NSLayoutConstraint.activate([
            closeButton.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 10),
            closeButton.topAnchor.constraint(equalTo: topAnchor, constant: 10),
            closeButton.widthAnchor.constraint(equalToConstant: 18),
            closeButton.heightAnchor.constraint(equalToConstant: 18),
            instruction.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 36),
            instruction.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -16),
            instruction.centerYAnchor.constraint(equalTo: closeButton.centerYAnchor),
            dragTile.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 16),
            dragTile.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -16),
            dragTile.topAnchor.constraint(equalTo: instruction.bottomAnchor, constant: 8),
            dragTile.heightAnchor.constraint(equalToConstant: 42)
        ])
    }

    private func label(_ text: String, size: CGFloat, weight: NSFont.Weight) -> NSTextField {
        let label = NSTextField(labelWithString: text)
        label.font = NSFont.systemFont(ofSize: size, weight: weight)
        label.lineBreakMode = .byWordWrapping
        label.textColor = PermissionPalette.primaryText
        label.translatesAutoresizingMaskIntoConstraints = false
        return label
    }
}

private final class DraggableAppTile: NSView, NSDraggingSource {
    private let appURL: URL

    override var mouseDownCanMoveWindow: Bool { false }

    init(appURL: URL) {
        self.appURL = appURL
        super.init(frame: .zero)
        wantsLayer = true
        layer?.cornerRadius = 12
        layer?.borderWidth = 1
        layer?.borderColor = PermissionPalette.border.cgColor
        layer?.backgroundColor = PermissionPalette.card.cgColor
        build()
    }

    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    override func mouseDragged(with event: NSEvent) {
        let item = NSPasteboardItem()
        item.setString(appURL.absoluteString, forType: .fileURL)
        item.setString(appURL.path, forType: .string)

        let draggingItem = NSDraggingItem(pasteboardWriter: item)
        let iconSize: CGFloat = 64
        let location = convert(event.locationInWindow, from: nil)
        let dragFrame = NSRect(
            x: location.x - iconSize / 2,
            y: location.y - iconSize / 2,
            width: iconSize,
            height: iconSize
        )
        draggingItem.setDraggingFrame(dragFrame, contents: appIcon(size: iconSize))
        beginDraggingSession(with: [draggingItem], event: event, source: self)
    }

    func draggingSession(_ session: NSDraggingSession, sourceOperationMaskFor context: NSDraggingContext) -> NSDragOperation {
        .copy
    }

    private func build() {
        let icon = NSImageView(image: appIcon(size: 34))
        icon.imageScaling = .scaleProportionallyUpOrDown
        icon.translatesAutoresizingMaskIntoConstraints = false

        let title = NSTextField(labelWithString: "TerminalX Computer Use Helper")
        title.font = NSFont.systemFont(ofSize: 15, weight: .semibold)
        title.textColor = PermissionPalette.primaryText
        title.translatesAutoresizingMaskIntoConstraints = false

        addSubview(icon)
        addSubview(title)
        NSLayoutConstraint.activate([
            icon.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 16),
            icon.centerYAnchor.constraint(equalTo: centerYAnchor),
            icon.widthAnchor.constraint(equalToConstant: 34),
            icon.heightAnchor.constraint(equalToConstant: 34),
            title.leadingAnchor.constraint(equalTo: icon.trailingAnchor, constant: 14),
            title.centerYAnchor.constraint(equalTo: centerYAnchor),
            title.trailingAnchor.constraint(lessThanOrEqualTo: trailingAnchor, constant: -20)
        ])
    }

    private func appIcon(size: CGFloat) -> NSImage {
        let icon = NSWorkspace.shared.icon(forFile: appURL.path)
        icon.size = NSSize(width: size, height: size)
        return icon
    }
}

private enum PermissionPalette {
    static let background = adaptiveColor(
        light: NSColor(calibratedWhite: 0.94, alpha: 0.98),
        dark: NSColor(calibratedWhite: 0.20, alpha: 0.98)
    )
    static let card = adaptiveColor(
        light: NSColor(calibratedWhite: 0.99, alpha: 0.98),
        dark: NSColor(calibratedWhite: 0.25, alpha: 0.98)
    )
    static let border = adaptiveColor(
        light: NSColor(calibratedWhite: 0.0, alpha: 0.14),
        dark: NSColor(calibratedWhite: 1.0, alpha: 0.22)
    )
    static let primaryText = NSColor.labelColor
    static let secondaryText = NSColor.secondaryLabelColor

    private static func adaptiveColor(light: NSColor, dark: NSColor) -> NSColor {
        NSColor(name: nil) { appearance in
            let bestMatch = appearance.bestMatch(from: [
                .aqua,
                .darkAqua,
                .accessibilityHighContrastAqua,
                .accessibilityHighContrastDarkAqua
            ])
            return bestMatch == .darkAqua || bestMatch == .accessibilityHighContrastDarkAqua ? dark : light
        }
    }
}

private final class ButtonTarget: NSObject {
    private let actionBlock: () -> Void

    init(_ actionBlock: @escaping () -> Void) {
        self.actionBlock = actionBlock
    }

    @objc func run() {
        actionBlock()
    }
}

private final class SocketLineWriter: @unchecked Sendable {
    private let lock = NSLock()
    private var fd: Int32

    init(fd: Int32) {
        self.fd = fd
    }

    func write(_ object: Any) {
        guard JSONSerialization.isValidJSONObject(object),
              let data = try? JSONSerialization.data(withJSONObject: object, options: [.withoutEscapingSlashes])
        else {
            return
        }
        lock.lock()
        defer { lock.unlock() }
        guard fd >= 0 else { return }
        _ = writeAll(data, to: fd)
        _ = writeAll(Data([10]), to: fd)
    }

    func invalidate() {
        lock.lock()
        fd = -1
        lock.unlock()
    }
}

private final class SocketListener: @unchecked Sendable {
    private let socketPath: String
    private let token: String?
    private let onSessionClaimed: () -> Void
    private let onSessionClosed: () -> Void
    private let trust = HelperTrust.detect()
    private let provider: Provider
    private let providerLock = NSLock()
    private let sessionLock = NSLock()
    private var sessionOwnership = AgentSessionOwnership()
    private var connectionWriters: [AgentSessionConnectionID: SocketLineWriter] = [:]
    private var lastConnectionID: UInt64 = 0
    private var socketFd: Int32 = -1
    private var isStopped = false

    init(
        socketPath: String,
        token: String?,
        onSessionClaimed: @escaping () -> Void,
        onSessionClosed: @escaping () -> Void
    ) throws {
        self.socketPath = socketPath
        self.token = token
        self.onSessionClaimed = onSessionClaimed
        self.onSessionClosed = onSessionClosed
        self.provider = Provider(trustMode: trust.mode, lock: providerLock)
        try bindSocket()
        self.provider.setNotificationSink { [weak self] payload in
            self?.broadcastNotification(payload)
        }
    }

    func start() {
        Thread.detachNewThread { [weak self] in
            self?.acceptLoop()
        }
    }

    func stop() {
        isStopped = true
        provider.shutdown()
        if socketFd >= 0 {
            close(socketFd)
            socketFd = -1
        }
        // Why: the parent owns the private temp directory cleanup; the helper
        // must not unlink arbitrary caller-supplied paths on shutdown.
    }

    private func broadcastNotification(_ payload: [String: Any]) {
        sessionLock.lock()
        let writers = Array(connectionWriters.values)
        sessionLock.unlock()
        for writer in writers {
            writer.write(payload)
        }
    }

    private func bindSocket() throws {
        socketFd = socket(AF_UNIX, SOCK_STREAM, 0)
        guard socketFd >= 0 else {
            throw ProviderError.coded("accessibility_error", "failed to create computer-use socket")
        }

        var address = sockaddr_un()
        address.sun_family = sa_family_t(AF_UNIX)
        let maxPathLength = MemoryLayout.size(ofValue: address.sun_path)
        guard socketPath.utf8.count < maxPathLength else {
            throw ProviderError.coded("invalid_argument", "computer-use socket path is too long")
        }
        _ = withUnsafeMutablePointer(to: &address.sun_path) { pointer in
            socketPath.withCString { source in
                strncpy(UnsafeMutableRawPointer(pointer).assumingMemoryBound(to: CChar.self), source, maxPathLength)
            }
        }

        let result = withUnsafePointer(to: &address) { pointer -> Int32 in
            pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) { sockaddrPointer in
                bind(socketFd, sockaddrPointer, socklen_t(MemoryLayout<sockaddr_un>.size))
            }
        }
        guard result == 0 else {
            let bindErrno = errno
            let message = String(cString: strerror(bindErrno))
            close(socketFd)
            socketFd = -1
            if UnixSocketPathSafety.shouldRejectExistingPathAfterBindFailure(
                bindErrno: bindErrno,
                existingMode: existingPathMode(socketPath)
            ) {
                throw ProviderError.coded("invalid_argument", "refusing to replace non-socket file at computer-use socket path")
            }
            throw ProviderError.coded("accessibility_error", "failed to bind computer-use socket: \(message)")
        }
        chmod(socketPath, 0o600)

        guard listen(socketFd, 8) == 0 else {
            let message = String(cString: strerror(errno))
            close(socketFd)
            socketFd = -1
            throw ProviderError.coded("accessibility_error", "failed to listen on computer-use socket: \(message)")
        }
    }

    private func acceptLoop() {
        while !isStopped {
            let fd = accept(socketFd, nil, nil)
            if fd < 0 {
                if !isStopped {
                    fputs("computer-use socket accept failed: \(String(cString: strerror(errno)))\n", stderr)
                }
                continue
            }
            guard let connectionID = allocateConnectionID() else {
                fputs("computer-use socket exhausted connection identities\n", stderr)
                close(fd)
                continue
            }
            Thread.detachNewThread { [weak self] in
                self?.handleConnection(fd, connectionID: connectionID)
            }
        }
    }

    private func allocateConnectionID() -> AgentSessionConnectionID? {
        sessionLock.lock()
        defer { sessionLock.unlock() }
        guard lastConnectionID < UInt64.max else { return nil }
        lastConnectionID += 1
        return AgentSessionConnectionID(rawValue: lastConnectionID)
    }

    private enum ConnectionLoopAction {
        case next
        case close
    }

    private func handleConnection(_ fd: Int32, connectionID: AgentSessionConnectionID) {
        var registeredSession = false
        var hangupMonitor: AuthenticatedConnectionHangupMonitor?
        let writer = SocketLineWriter(fd: fd)
        defer {
            writer.invalidate()
            hangupMonitor?.cancel()
            if registeredSession {
                disconnectSession(connectionID)
            }
            close(fd)
        }
        let peerOwner = autoreleasepool {
            trust.authorizedOwner(ofConnection: fd)
        }
        // S-51: close unauthorized peer sockets immediately before reading any bytes.
        guard let peerOwner else {
            return
        }
        let authorizedPeer = true
        let decoder = JSONDecoder()
        let reader = BufferedSocketLineReader(fileDescriptor: fd)
        while case let .line(line) = reader.readLine(
            idleTimeoutMs: registeredSession ? nil : BufferedSocketLineReader.defaultInitialIdleTimeoutMs,
            partialLineTimeoutMs: BufferedSocketLineReader.defaultPartialLineTimeoutMs
        ) {
            let loopAction: ConnectionLoopAction = autoreleasepool {
                guard let data = line.data(using: .utf8),
                      let request = try? decoder.decode(Request.self, from: data)
                else {
                    return .next
                }
                if !registeredSession && isAuthenticatedAgentSession(
                    expectedToken: token,
                    requestToken: request.token,
                    authorizedPeer: authorizedPeer
                ) {
                    let monitor: AuthenticatedConnectionHangupMonitor
                    do {
                        monitor = try AuthenticatedConnectionHangupMonitor(
                            fileDescriptor: fd,
                            onHangup: { [weak self] in
                                self?.disconnectSession(connectionID)
                            }
                        )
                    } catch {
                        fputs("computer-use owner monitor failed: \(error)\n", stderr)
                        return .close
                    }
                    sessionLock.lock()
                    let registration = sessionOwnership.registerConnection(
                        connectionID,
                        authenticated: true
                    )
                    if registration != .rejected {
                        connectionWriters[connectionID] = writer
                    }
                    sessionLock.unlock()
                    guard registration != .rejected else {
                        monitor.cancel()
                        return .close
                    }
                    registeredSession = true
                    providerLock.lock()
                    provider.setOwner(peerOwner)
                    providerLock.unlock()
                    hangupMonitor = monitor
                    monitor.start()
                    if registration == .claimed {
                        onSessionClaimed()
                    }
                }
                let response = handleRequest(
                    provider: provider,
                    lock: providerLock,
                    request: request,
                    expectedToken: token,
                    authorizedPeer: authorizedPeer
                )
                writer.write(response)
                return .next
            }
            if loopAction == .close {
                return
            }
        }
    }

    private func disconnectSession(_ connectionID: AgentSessionConnectionID) {
        sessionLock.lock()
        connectionWriters.removeValue(forKey: connectionID)?.invalidate()
        let shouldTerminate = sessionOwnership.disconnect(connectionID)
        sessionLock.unlock()
        if shouldTerminate {
            provider.shutdown()
            onSessionClosed()
        }
    }
}

private func existingPathMode(_ path: String) -> mode_t? {
    var statInfo = stat()
    guard lstat(path, &statInfo) == 0 else {
        return nil
    }
    return statInfo.st_mode
}

/// Who this helper serves. See `PeerTrust` for the rules; this is the part
/// that asks the system.
private struct HelperTrust {
    let mode: HelperTrustMode
    let launcherPid: pid_t
    private let appRequirement: SecRequirement?

    static func detect() -> HelperTrust {
        let mode = detectMode()
        var requirement: SecRequirement?
        if case let .developerID(teamID) = mode {
            requirement = PeerTrust.appRequirement(teamID: teamID).flatMap(makeRequirement)
        }
        return HelperTrust(mode: mode, launcherPid: helperLauncherPid, appRequirement: requirement)
    }

    /// The app this connection belongs to, or `nil` when the peer is not
    /// allowed to drive this helper.
    func authorizedOwner(ofConnection fd: Int32) -> ComputerUseOwner? {
        let token = peerAuditToken(fd)
        let peerPid = token.map { pid_t(bitPattern: $0.val.5) }
        var satisfiesAppRequirement = false
        if let token, let appRequirement {
            satisfiesAppRequirement = runningCode(token, satisfies: appRequirement)
        }
        let decision = PeerTrust.decide(
            mode: mode,
            peerPid: peerPid,
            launcherPid: launcherPid,
            peerSatisfiesAppRequirement: satisfiesAppRequirement
        )
        guard decision == .trusted, let peerPid else {
            if case let .rejected(reason) = decision {
                fputs("computer-use connection refused: \(reason)\n", stderr)
            }
            return nil
        }
        return ComputerUseOwner(
            pid: peerPid,
            bundleId: NSRunningApplication(processIdentifier: peerPid)?.bundleIdentifier
        )
    }

    private static func detectMode() -> HelperTrustMode {
        var selfCode: SecCode?
        guard SecCodeCopySelf([], &selfCode) == errSecSuccess, let selfCode else {
            return .unverifiable
        }
        // Why: the signature is read from the file on disk, which could have
        // been swapped after this process started. Read it first, then have
        // the system compare it with the code that is actually running; a
        // helper that cannot vouch for itself serves nobody.
        var staticCode: SecStaticCode?
        var information: CFDictionary?
        guard SecCodeCopyStaticCode(selfCode, [], &staticCode) == errSecSuccess,
              let staticCode,
              SecCodeCopySigningInformation(
                  staticCode,
                  SecCSFlags(rawValue: kSecCSSigningInformation),
                  &information
              ) == errSecSuccess,
              SecCodeCheckValidity(selfCode, [], nil) == errSecSuccess
        else {
            return .unverifiable
        }
        let details = information as? [String: Any]
        guard let teamID = details?[kSecCodeInfoTeamIdentifier as String] as? String,
              let requirement = PeerTrust.developerIDRequirement(teamID: teamID).flatMap(makeRequirement),
              SecCodeCheckValidity(selfCode, [], requirement) == errSecSuccess
        else {
            return .development
        }
        return .developerID(teamID: teamID)
    }
}

private func makeRequirement(_ text: String) -> SecRequirement? {
    var requirement: SecRequirement?
    guard SecRequirementCreateWithString(text as CFString, [], &requirement) == errSecSuccess else {
        return nil
    }
    return requirement
}

/// Check the code a process is running, named by audit token so a recycled
/// process id cannot stand in for it.
private func runningCode(_ token: audit_token_t, satisfies requirement: SecRequirement) -> Bool {
    let tokenData = withUnsafeBytes(of: token) { Data($0) }
    let attributes = [kSecGuestAttributeAudit as String: tokenData] as CFDictionary
    var code: SecCode?
    guard SecCodeCopyGuestWithAttributes(nil, attributes, [], &code) == errSecSuccess, let code else {
        return false
    }
    return SecCodeCheckValidity(code, [], requirement) == errSecSuccess
}

private func peerAuditToken(_ fd: Int32) -> audit_token_t? {
    // SOL_LOCAL and LOCAL_PEERTOKEN from <sys/un.h>.
    let solLocal: Int32 = 0
    let localPeerToken: Int32 = 0x006
    var token = audit_token_t()
    var length = socklen_t(MemoryLayout<audit_token_t>.size)
    let result = withUnsafeMutablePointer(to: &token) { pointer in
        getsockopt(fd, solLocal, localPeerToken, pointer, &length)
    }
    guard result == 0, length == socklen_t(MemoryLayout<audit_token_t>.size) else {
        return nil
    }
    return token
}

/// The per-launch secret arrives on a pipe the app keeps the other end of.
/// It is never a file, so no other process can read it.
private func readAgentToken(fromDescriptor fd: Int32) -> String? {
    guard fd > 2 else { return nil }
    defer { close(fd) }
    var bytes: [UInt8] = []
    var buffer = [UInt8](repeating: 0, count: 256)
    while bytes.count <= 4096 {
        let count = read(fd, &buffer, buffer.count)
        if count < 0 {
            if errno == EINTR { continue }
            return nil
        }
        if count == 0 { break }
        bytes.append(contentsOf: buffer[0..<count])
    }
    guard bytes.count <= 4096 else { return nil }
    return String(bytes: bytes, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines)
}

@MainActor
private func runAgent(socketPath: String, token: String?) {
    let app = NSApplication.shared
    let delegate = AgentRuntime(socketPath: socketPath, token: token)
    app.delegate = delegate
    // Why: SCK is reliable once this code runs as a signed app with a real TCC identity.
    setenv("TERMINALX_COMPUTER_USE_SCK_SCREENSHOTS", "1", 1)
    app.run()
}

@MainActor
private func runPermissionCheck(initialPermission: PermissionKind? = nil) {
    let app = NSApplication.shared
    let delegate = PermissionRuntime(initialPermission: initialPermission)
    app.delegate = delegate
    // Why: setup must foreground reliably; the long-running agent path stays accessory-only.
    app.setActivationPolicy(.regular)
    app.run()
}

private func printPermissionStatus() {
    let snapshot = permissionStatusSnapshotSettled()
    let accessibility = snapshot.accessibilityGranted ? "granted" : "not-granted"
    let screenshots = snapshot.screenshotsGranted ? "granted" : "not-granted"
    print(#"{"accessibility":"\#(accessibility)","screenshots":"\#(screenshots)"}"#)
}

private func writePermissionStatus(to path: String) {
    let snapshot = permissionStatusSnapshotSettled()
    let accessibility = snapshot.accessibilityGranted ? "granted" : "not-granted"
    let screenshots = snapshot.screenshotsGranted ? "granted" : "not-granted"
    let text = #"{"accessibility":"\#(accessibility)","screenshots":"\#(screenshots)"}"#
    do {
        try text.write(toFile: path, atomically: true, encoding: .utf8)
    } catch {
        fputs("failed to write permission status: \(error)\n", stderr)
        exit(1)
    }
}

private func runStdio() {
    fputs("TerminalX Computer Use Helper provider must be launched by TerminalX in app-agent mode.\n", stderr)
    exit(13)
}

private func handleRequest(
    provider: Provider,
    lock: NSLock,
    request: Request,
    expectedToken: String?,
    authorizedPeer: Bool
) -> Any {
    if let expectedToken, request.token != expectedToken {
        return ["id": request.id, "ok": false, "error": ["code": "permission_denied", "message": "invalid computer-use agent token"]]
    }
    if expectedToken != nil && !authorizedPeer {
        return ["id": request.id, "ok": false, "error": ["code": "permission_denied", "message": "computer-use agent peer is not authorized"]]
    }
    if request.method == "terminate" {
        provider.shutdown()
        DispatchQueue.main.async {
            NSApp.terminate(nil)
        }
        return ["id": request.id, "ok": true, "result": ["ok": true]]
    }
    if request.method == "abort" {
        let result = provider.abortImmediately(params: request.params ?? [:])
        return ["id": request.id, "ok": true, "result": result]
    }
    if request.method == "latestFrame" {
        do {
            let result = try provider.latestFrameLockFree(params: request.params ?? [:])
            return ["id": request.id, "ok": true, "result": result]
        } catch let error as ProviderError {
            return ["id": request.id, "ok": false, "error": ["code": error.code, "message": error.message]]
        } catch {
            return ["id": request.id, "ok": false, "error": ["code": "accessibility_error", "message": String(describing: error)]]
        }
    }
    if request.method == "streamStatus" {
        let result = provider.streamStatusLockFree()
        return ["id": request.id, "ok": true, "result": result]
    }

    do {
        lock.lock()
        defer { lock.unlock() }
        let result = try provider.handle(method: request.method, params: request.params ?? [:])
        return ["id": request.id, "ok": true, "result": result]
    } catch let error as ProviderError {
        return ["id": request.id, "ok": false, "error": ["code": error.code, "message": error.message]]
    } catch {
        return ["id": request.id, "ok": false, "error": ["code": "accessibility_error", "message": String(describing: error)]]
    }
}

private func writeJSON(_ object: Any, to fd: Int32?) {
    guard JSONSerialization.isValidJSONObject(object),
          let data = try? JSONSerialization.data(withJSONObject: object, options: [.withoutEscapingSlashes])
    else {
        return
    }
    if let fd {
        _ = writeAll(data, to: fd)
        _ = writeAll(Data([10]), to: fd)
    } else {
        guard let text = String(data: data, encoding: .utf8) else {
            return
        }
        print(text)
        fflush(stdout)
    }
}

private func writeAll(_ data: Data, to fd: Int32) -> Bool {
    data.withUnsafeBytes { rawBuffer in
        guard let baseAddress = rawBuffer.baseAddress else {
            return true
        }
        var offset = 0
        while offset < rawBuffer.count {
            let written = write(fd, baseAddress.advanced(by: offset), rawBuffer.count - offset)
            if written < 0 {
                if errno == EINTR {
                    continue
                }
                return false
            }
            if written == 0 {
                return false
            }
            offset += written
        }
        return true
    }
}

// Ignore SIGPIPE so a client closing the helper Unix socket mid-response
// returns EPIPE to writeAll() instead of terminating the helper process.
signal(SIGPIPE, SIG_IGN)

let arguments = Array(CommandLine.arguments.dropFirst())
if arguments.first == "--agent" {
    guard arguments.count >= 2 else {
        fputs("usage: terminalx-computer-use-macos --agent <socket-path> --token-fd <descriptor>\n", stderr)
        exit(2)
    }
    let tokenDescriptorIndex = arguments.firstIndex(of: "--token-fd")
    let token = tokenDescriptorIndex.flatMap { index -> String? in
        let valueIndex = index + 1
        guard valueIndex < arguments.count, let descriptor = Int32(arguments[valueIndex]) else { return nil }
        return readAgentToken(fromDescriptor: descriptor)
    }
    guard let token, !token.isEmpty else {
        fputs("terminalx-computer-use-macos --agent requires a token on --token-fd\n", stderr)
        exit(2)
    }
    MainActor.assumeIsolated {
        runAgent(socketPath: arguments[1], token: token)
    }
} else if arguments.first == "--permissions" {
    MainActor.assumeIsolated {
        runPermissionCheck()
    }
} else if arguments.first == "--permission" {
    MainActor.assumeIsolated {
        runPermissionCheck(initialPermission: PermissionKind.parse(arguments.dropFirst().first))
    }
} else if arguments.first == "--permission-status" {
    printPermissionStatus()
} else if arguments.first == "--permission-status-file" {
    guard arguments.count >= 2 else {
        fputs("usage: terminalx-computer-use-macos --permission-status-file <path>\n", stderr)
        exit(2)
    }
    writePermissionStatus(to: arguments[1])
} else {
    runStdio()
}
