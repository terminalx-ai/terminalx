import AppKit
import ApplicationServices
import CoreGraphics
import CoreMedia
import CoreVideo
import Darwin
import Foundation
import ImageIO
import TerminalXComputerUseMacOSCore
import ScreenCaptureKit
import Security

private let providerName = "terminalx-computer-use-macos"
// Why: read before anything else runs. Once the launcher dies this process is
// re-parented to launchd, and a later getppid() would name the wrong process.
private let helperLauncherPid: pid_t = getppid()
private let helperProcessStartUptime: TimeInterval = ProcessInfo.processInfo.systemUptime
private let helperNoPermissionSettle: Bool = CommandLine.arguments.contains("--no-settle")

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

    var array: [JSONValue]? {
        if case let .array(value) = self { return value }
        return nil
    }

    var object: [String: JSONValue]? {
        if case let .object(value) = self { return value }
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
    private struct RecentRecovery {
        let pid: pid_t
        let windowId: CGWindowID?
        let uptime: TimeInterval
    }

    private var snapshots: [String: Snapshot] = [:]
    private var snapshotEntries: [CachedSnapshotEntry] = []
    private let trustMode: HelperTrustMode
    private let externalLock: NSLock?
    private var owner: ComputerUseOwner?
    private var ownWindowsAllowedForTests = false
    private var ownAppAllowedBySetting = false
    private var lastRecoveredWindow: RecentRecovery?

    init(
        trustMode: HelperTrustMode,
        lock: NSLock? = nil
    ) {
        self.trustMode = trustMode
        self.externalLock = lock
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

    private func sleepOutsideProviderLock(microseconds: UInt32) {
        guard microseconds > 0 else { return }
        if let externalLock {
            externalLock.unlock()
            defer { externalLock.lock() }
            _ = usleep(microseconds)
        } else {
            _ = usleep(microseconds)
        }
    }

    private func recoverWindow(
        _ app: AppDescriptor,
        windowId: CGWindowID? = nil,
        windowBounds: CGRect? = nil
    ) throws {
        let now = ProcessInfo.processInfo.systemUptime
        if let recent = lastRecoveredWindow,
           recent.pid == app.pid,
           now - recent.uptime < 0.25 {
            if windowId == nil && windowBounds == nil {
                return
            }
            if let windowId, recent.windowId == windowId {
                return
            }
        }
        let recoveredWindowId = try recoverWindowImpl(
            app,
            windowId: windowId,
            windowBounds: windowBounds,
            sleepOutsideLock: { [self] ms in
                self.sleepOutsideProviderLock(milliseconds: ms)
            }
        )
        lastRecoveredWindow = RecentRecovery(
            pid: app.pid,
            windowId: recoveredWindowId ?? windowId,
            uptime: ProcessInfo.processInfo.systemUptime
        )
    }

    func hideIndicator() {
        runOnMainActor {
            InBandTargetIndicatorController.shared.hide()
        }
    }

    private func runOnMainActor<T: Sendable>(_ operation: @MainActor @escaping () -> T) -> T {
        if Thread.isMainThread {
            return MainActor.assumeIsolated { operation() }
        }
        return DispatchQueue.main.sync {
            MainActor.assumeIsolated { operation() }
        }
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
        // Scope recoverWindow deduplication to a single RPC so subsequent RPCs
        // always revalidate live window focus/minimized state.
        lastRecoveredWindow = nil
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
        case "permissionStatus":
            let snapshot = permissionStatusSnapshotSettled()
            return [
                "accessibility": snapshot.accessibilityGranted ? "granted" : "not-granted",
                "screenshots": snapshot.screenshotsGranted ? "granted" : "not-granted",
                "accessibilityGranted": snapshot.accessibilityGranted,
                "screenshotsGranted": snapshot.screenshotsGranted,
            ]
        case "showIndicator":
            return try handleShowIndicator(params: params)
        case "hideIndicator":
            hideIndicator()
            return ["ok": true]
        case "listApps":
            return ["apps": listApps().map(renderListedApp)]
        case "listWindows":
            return try listWindows(params: params)
        case "getAppState":
            return try renderSnapshot(observe(params: params))
        case "captureFrame":
            return try captureFrame(params: params)
        case "executeBatch":
            return try executeBatch(params: params)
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

    private func handleShowIndicator(params: [String: JSONValue]) throws -> [String: Any] {
        let windowId = try requestedWindowId(params)
        let cgRect: CGRect?
        if params["x"] != nil || params["y"] != nil || params["width"] != nil || params["height"] != nil {
            let x = try requiredNumber(params, "x")
            let y = try requiredNumber(params, "y")
            let width = try requiredNumber(params, "width")
            let height = try requiredNumber(params, "height")
            guard width > 0, height > 0 else {
                throw ProviderError.coded("invalid_argument", "indicator width and height must be > 0")
            }
            cgRect = CGRect(x: x, y: y, width: width, height: height)
        } else if windowId != nil {
            cgRect = nil
        } else {
            throw ProviderError.coded("invalid_argument", "showIndicator requires windowId or x/y/width/height")
        }
        let timeoutMs: UInt64
        if let rawTimeout = params["timeoutMs"]?.number {
            guard rawTimeout.isFinite, rawTimeout >= 0, let parsed = boundedInteger(rawTimeout, as: UInt64.self) else {
                throw ProviderError.coded("invalid_argument", "timeoutMs is out of range")
            }
            timeoutMs = parsed
        } else {
            timeoutMs = IndicatorOverlayArguments.defaultTimeoutMs
        }
        let rimWidth: CGFloat
        if let rawRim = params["rimWidth"]?.number {
            guard rawRim.isFinite, rawRim > 0 else {
                throw ProviderError.coded("invalid_argument", "rimWidth must be > 0")
            }
            rimWidth = CGFloat(rawRim)
        } else {
            rimWidth = IndicatorOverlayArguments.defaultRimWidth
        }
        let cornerRadius: CGFloat
        if let rawRadius = params["cornerRadius"]?.number {
            guard rawRadius.isFinite, rawRadius >= 0 else {
                throw ProviderError.coded("invalid_argument", "cornerRadius must be >= 0")
            }
            cornerRadius = CGFloat(rawRadius)
        } else {
            cornerRadius = IndicatorOverlayArguments.defaultCornerRadius
        }
        let shown = runOnMainActor {
            InBandTargetIndicatorController.shared.show(
                cgRect: cgRect,
                windowId: windowId,
                timeoutMs: timeoutMs,
                rimWidth: rimWidth,
                cornerRadius: cornerRadius
            )
        }
        return ["ok": true, "shown": shown]
    }

    private func actionResult(params: [String: JSONValue], action runAction: () throws -> [String: Any]) throws -> [String: Any] {
        var action = try runAction()
        if params["skipSnapshot"]?.bool == true {
            return [
                "snapshot": NSNull(),
                "screenshot": NSNull(),
                "screenshotStatus": ["state": "skipped", "reason": "skip_snapshot_flag"],
                "action": action,
            ]
        }
        var postParams = params
        // The action already restored/focused the target window if requested;
        // avoid a redundant third recoverWindow pass during the post-action snapshot.
        postParams.removeValue(forKey: "restoreWindow")
        do {
            return try renderActionResult(action: action, snapshot: observe(params: postParams))
        } catch let error as ProviderError where (error.code == "window_not_found" || error.code == "window_stale") && hasRequestedWindowSelector(postParams) {
            var fallbackParams = postParams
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
            let canonicalWindowIndexKey = ComputerSnapshotCachePolicy.canonicalWindowIndexKey(
                pid: app.pid,
                windowIndex: windowIndex
            )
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
            let windowKey = snapshotWindowIndexKey(query.lowercased(), targetWindowIndex)
            if let cached = snapshots[namespacedSnapshotKey(namespace, windowKey)] {
                return cached
            }
            if !isExplicitSnapshotNamespace(namespace), let cached = snapshots[windowKey] {
                return cached
            }
            if let pid = parsePid(query.trimmingCharacters(in: .whitespacesAndNewlines)) {
                let canonicalKey = ComputerSnapshotCachePolicy.canonicalWindowIndexKey(
                    pid: pid,
                    windowIndex: targetWindowIndex
                )
                if let cached = snapshots[namespacedSnapshotKey(namespace, canonicalKey)] {
                    return cached
                }
                if !isExplicitSnapshotNamespace(namespace), let cached = snapshots[canonicalKey.lowercased()] {
                    return cached
                }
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
                    "captureFrame": true,
                    "annotatedScreenshot": false,
                    "elementFrames": true,
                    "ocr": false,
                ],
                "safety": [
                    "ownAppProtection": !ownAppAllowedBySetting,
                    "ownWindowsAllowedForTests": ownWindowsAllowedForTests,
                    "ownAppAllowedBySetting": ownAppAllowedBySetting,
                ],
                "actions": [
                    "click": true,
                    "executeBatch": true,
                    "fastPath": true,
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
            captureImage: false
        ) else {
            throw ProviderError.coded("window_not_found", "app '\(app.name)' has no on-screen window")
        }
        guard let window = matchingWindow(appElement: appElement, capture: capture, focused: focused, explicitTarget: windowId != nil || windowIndex != nil) else {
            throw ProviderError.coded("window_not_found", "could not match accessibility window to requested window; run get-app-state again or retry without a window selector")
        }
        let title = stringAttribute(window, kAXTitleAttribute as String) ?? capture.title ?? app.name
        // Overlap GPU-scaled ScreenCaptureKit capture + PNG encoding concurrently
        // with the AX tree walk so screenshot wall-time delta is hidden behind DFS.
        let screenshotFuture: AsyncScreenshotCapture? = if canCaptureScreenshot {
            AsyncScreenshotCapture.start(
                windowId: capture.windowId,
                bounds: capture.bounds,
                backingScale: backingScaleFactor(for: capture.bounds)
            )
        } else {
            nil
        }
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
        let completedScreenshot = screenshotFuture?.wait()
        let screenshot = wantsScreenshot ? completedScreenshot?.payload : nil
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
            screenshotEngine: completedScreenshot?.engine,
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
        let button = try mouseButton(params["mouseButton"]?.string)
        let count = try positiveInteger(params["clickCount"]?.number, defaultValue: 1, name: "clickCount")
        guard count <= SyntheticMouseClickDelivery.maxClickCount else {
            throw ProviderError.coded(
                "invalid_argument",
                "clickCount must be at most \(SyntheticMouseClickDelivery.maxClickCount)"
            )
        }
        let modifiers = try KeyMap.parseModifiers(params["modifiers"]?.string)
        let fastPath = params["fastPath"]?.bool == true
        // Why: agents expect a click into a target app to make the next
        // keyboard action safe, even when the click uses an AX action path.
        try recoverWindow(snapshot.app, windowId: snapshot.windowId, windowBounds: snapshot.windowBounds)
        if let elementIndex = try optionalInteger(params, "elementIndex") {
            let record = try element(snapshot, elementIndex)
            if modifiers.isEmpty,
               count <= 1,
               button.hasAccessibilityAction,
               let actionName = try performClickAction(record: record, mouseButton: button) {
                return actionMetadata(path: "accessibility", actionName: actionName, targetWindowId: snapshot.windowId)
            }
            if let point = center(record.localFrame, in: snapshot.windowBounds) {
                try Input.click(
                    at: point,
                    button: button,
                    count: count,
                    modifiers: modifiers,
                    targetWindow: snapshot,
                    fastPath: fastPath,
                    pause: { [self] microseconds in
                        self.sleepOutsideProviderLock(microseconds: microseconds)
                    }
                )
                return actionMetadata(
                    path: "synthetic",
                    fallbackReason: "actionUnsupported",
                    verification: unverifiedAction(reason: "synthetic_input"),
                    targetWindowId: snapshot.windowId
                )
            }
            throw ProviderError.coded("element_not_clickable", "element \(record.index) has no clickable frame")
        }
        let point = try coordinatePoint(params: params, xKey: "x", yKey: "y", snapshot: snapshot)
        try Input.click(
            at: point,
            button: button,
            count: count,
            modifiers: modifiers,
            targetWindow: snapshot,
            fastPath: fastPath,
            pause: { [self] microseconds in
                self.sleepOutsideProviderLock(microseconds: microseconds)
            }
        )
        return actionMetadata(
            path: "synthetic",
            verification: unverifiedAction(reason: "synthetic_input"),
            targetWindowId: snapshot.windowId
        )
    }

    private func performClickAction(record: ElementRecord, mouseButton: MouseButtonSelection) throws -> String? {
        if mouseButton == .right {
            return performAction(record.element, "AXShowMenu", knownActions: record.actions) ? "AXShowMenu" : nil
        }
        for action in ["AXPress", "AXConfirm", "AXOpen"] {
            if performAction(record.element, action, knownActions: record.actions) {
                return action
            }
        }
        return nil
    }

    private func performSecondaryAction(params: [String: JSONValue]) throws -> [String: Any] {
        let snapshot = try currentSnapshot(params: params)
        let record = try element(snapshot, try requiredInteger(params, "elementIndex"))
        let requested = try requiredString(params, "action")
        let action = record.actions.first { SnapshotRenderHeuristics.prettyAction($0).caseInsensitiveCompare(requested) == .orderedSame || $0.caseInsensitiveCompare(requested) == .orderedSame }
        guard let action else {
            throw ProviderError.coded("action_not_supported", "'\(requested)' is not a valid secondary action for element \(record.index)")
        }
        guard performAction(record.element, action, knownActions: record.actions) else {
            throw ProviderError.coded("accessibility_error", "AXUIElementPerformAction(\(action)) failed")
        }
        return actionMetadata(path: "accessibility", actionName: action, targetWindowId: snapshot.windowId)
    }

    private func setValue(params: [String: JSONValue]) throws -> [String: Any] {
        let snapshot = try currentSnapshot(params: params)
        let record = try element(snapshot, try requiredInteger(params, "elementIndex"))
        let expected = try requiredStringAllowingEmpty(params, "value")
        guard isSettable(record.element, kAXValueAttribute as String) else {
            throw ProviderError.coded("value_not_settable", "element \(record.index) is not settable")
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
                verification: SensitiveFieldRedaction.redactedSensitiveVerification(property: "value", verified: false),
                targetWindowId: snapshot.windowId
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
            verification: SensitiveFieldRedaction.redactVerification(verification, isSensitive: sensitive),
            targetWindowId: snapshot.windowId
        )
    }

    private func typeText(params: [String: JSONValue]) throws -> [String: Any] {
        let snapshot = try currentKeyboardSnapshot(params: params)
        let text = try requiredString(params, "text")
        if let focused = focusedRecord(snapshot), let verification = TextInput.replaceSelection(focused.element, with: text) {
            return actionMetadata(path: "accessibility", actionName: "AXReplaceSelection", verification: verification, targetWindowId: snapshot.windowId)
        }
        try requireTargetWindowFocused(snapshot, restoreWindowRequested: params["restoreWindow"]?.bool == true)
        try Input.typeText(text, pid: snapshot.app.pid, fence: refuseKeyboardIntoProtectedApp)
        return actionMetadata(
            path: "synthetic",
            actionName: "typeText",
            verification: unverifiedAction(reason: "synthetic_input"),
            targetWindowId: snapshot.windowId
        )
    }

    private func pressKey(params: [String: JSONValue]) throws -> [String: Any] {
        let snapshot = try currentKeyboardSnapshot(params: params)
        try requireTargetWindowFocused(snapshot, restoreWindowRequested: params["restoreWindow"]?.bool == true)
        try Input.pressKey(try requiredString(params, "key"), pid: snapshot.app.pid, fence: refuseKeyboardIntoProtectedApp)
        return actionMetadata(
            path: "synthetic",
            actionName: "pressKey",
            verification: unverifiedAction(reason: "synthetic_input"),
            targetWindowId: snapshot.windowId
        )
    }

    private func hotkey(params: [String: JSONValue]) throws -> [String: Any] {
        let snapshot = try currentKeyboardSnapshot(params: params)
        let key = try requiredString(params, "key")
        if isSelectAllHotkey(key), let focused = focusedRecord(snapshot), TextInput.selectAll(focused.element) {
            return actionMetadata(
                path: "accessibility",
                actionName: "AXSelectAll",
                verification: TextInput.selectionVerification(focused.element),
                targetWindowId: snapshot.windowId
            )
        }
        try requireTargetWindowFocused(snapshot, restoreWindowRequested: params["restoreWindow"]?.bool == true)
        try Input.pressKey(key, pid: snapshot.app.pid, fence: refuseKeyboardIntoProtectedApp)
        return actionMetadata(
            path: "synthetic",
            actionName: "hotkey",
            verification: unverifiedAction(reason: "synthetic_input"),
            targetWindowId: snapshot.windowId
        )
    }

    private func pasteText(params: [String: JSONValue]) throws -> [String: Any] {
        let snapshot = try currentKeyboardSnapshot(params: params)
        let text = try requiredString(params, "text")
        if let focused = focusedRecord(snapshot), let verification = TextInput.replaceSelection(focused.element, with: text) {
            return actionMetadata(path: "accessibility", actionName: "AXReplaceSelection", verification: verification, targetWindowId: snapshot.windowId)
        }
        try requireTargetWindowFocused(snapshot, restoreWindowRequested: params["restoreWindow"]?.bool == true)
        try Input.pasteText(text, pid: snapshot.app.pid, fence: refuseKeyboardIntoProtectedApp)
        return actionMetadata(
            path: "clipboard",
            actionName: "paste",
            verification: unverifiedAction(reason: "clipboard_paste"),
            targetWindowId: snapshot.windowId
        )
    }

    private func scroll(params: [String: JSONValue]) throws -> [String: Any] {
        let snapshot = try currentSnapshot(params: params)
        let direction = try scrollDirection(try requiredString(params, "direction"))
        let pages = try positiveNumber(params["pages"]?.number, defaultValue: 1, name: "pages")
        if let elementIndex = try optionalInteger(params, "elementIndex") {
            let record = try element(snapshot, elementIndex)
            let action = "AXScroll\(direction.capitalized)ByPage"
            if pages.rounded() == pages, let pageCount = boundedInteger(pages, as: Int.self),
               record.actions.contains(action) {
                for _ in 0..<max(1, pageCount) {
                    _ = performAction(record.element, action, knownActions: record.actions)
                }
                return actionMetadata(path: "accessibility", actionName: action, targetWindowId: snapshot.windowId)
            }
            guard let point = center(record.localFrame, in: snapshot.windowBounds) else {
                throw ProviderError.coded("element_not_found", "element \(record.index) has no scrollable frame")
            }
            try Input.scroll(pid: snapshot.app.pid, at: point, direction: direction, pages: pages)
            return actionMetadata(path: "synthetic", fallbackReason: "actionUnsupported", targetWindowId: snapshot.windowId)
        }
        let point = try coordinatePoint(params: params, xKey: "x", yKey: "y", snapshot: snapshot)
        try Input.scroll(pid: snapshot.app.pid, at: point, direction: direction, pages: pages)
        return actionMetadata(path: "synthetic", targetWindowId: snapshot.windowId)
    }

    private func drag(params: [String: JSONValue]) throws -> [String: Any] {
        let snapshot = try currentSnapshot(params: params)
        let start: CGPoint
        let end: CGPoint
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
        } else {
            start = try coordinatePoint(params: params, xKey: "fromX", yKey: "fromY", snapshot: snapshot)
            end = try coordinatePoint(params: params, xKey: "toX", yKey: "toY", snapshot: snapshot)
        }
        try Input.drag(pid: snapshot.app.pid, from: start, to: end)
        return actionMetadata(path: "synthetic", targetWindowId: snapshot.windowId)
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

    private func captureFrame(params: [String: JSONValue]) throws -> [String: Any] {
        let query = try requiredString(params, "app")
        let windowId = try requestedWindowId(params)
        let windowIndex = try requestedWindowIndex(params)
        let format = try frameFormatArg(params["format"]?.string)
        let quality = try frameQualityArg(params["quality"]?.number)
        let maxEdge = try frameMaxEdgeArg(params["maxEdge"]?.number)
        let ifNoneMatch = params["ifNoneMatch"]?.string
        let inline = params["inline"]?.bool ?? true

        let app = try resolveApp(query)
        let protection = protectedReason(pid: app.pid, bundleId: app.bundleId)
        if protection != nil {
            throw ProviderError.coded(OwnAppProtection.errorCode, OwnAppProtection.screenshotRefusal)
        }
        // Why: never restore a protected app (already refused above), and only
        // recover the window when explicitly requested so visual polling stays passive.
        let restoreWindow = params["restoreWindow"]?.bool == true && protection == nil
        if restoreWindow {
            try recoverWindow(app, windowId: windowId)
        }
        return try captureFrameForResolvedTarget(
            app: app,
            windowId: windowId,
            windowIndex: windowIndex,
            format: format,
            quality: quality,
            maxEdge: maxEdge,
            ifNoneMatch: ifNoneMatch,
            inline: inline
        )
    }

    private func captureFrameForResolvedTarget(
        app: AppDescriptor,
        windowId: CGWindowID?,
        windowIndex: Int?,
        format: FrameImageFormat,
        quality: Double,
        maxEdge: Int,
        ifNoneMatch: String?,
        inline: Bool,
        minFreshUptime: TimeInterval? = nil
    ) throws -> [String: Any] {
        if !ScreenCaptureStreamPool.shared.hasRecentlyVerifiedPermission() {
            guard screenCaptureTrustedSettled() else {
                throw ProviderError.coded(
                    "permission_denied",
                    "Screen Recording permission is required for TerminalX Computer Use Helper. Run `terminalx computer permissions` or open TerminalX Settings > General > Computer use, grant Screenshots to TerminalX Computer Use Helper, then retry."
                )
            }
            ScreenCaptureStreamPool.shared.notePermissionVerified()
        }
        let captureStart = ProcessInfo.processInfo.systemUptime
        let candidates = WindowCapture.candidates(pid: app.pid)
        guard let capture = WindowCapture.resolve(
            candidates: candidates,
            titleHint: nil,
            windowId: windowId,
            windowIndex: windowIndex,
            captureImage: false
        ) else {
            throw ProviderError.coded("window_not_found", "app '\(app.name)' has no on-screen window")
        }
        let backingScale = backingScaleFactor(for: capture.bounds)
        let capturedImage: CGImage
        let frameHash: String
        let engineName: String
        if let streamed = ScreenCaptureStreamPool.shared.captureFrame(
            windowId: capture.windowId,
            bounds: capture.bounds,
            backingScale: backingScale,
            maxEdge: Double(maxEdge),
            minFreshUptime: minFreshUptime
        ) {
            capturedImage = streamed.image
            frameHash = streamed.frameHash
            engineName = "screenCaptureKitStream"
        } else {
            guard let captured = WindowCapture.captureImage(
                windowId: capture.windowId,
                bounds: capture.bounds,
                backingScale: backingScale,
                maxEdge: Double(maxEdge),
                preferScreenCaptureKit: true
            ) else {
                throw ProviderError.coded("screenshot_failed", "window frame capture returned no image")
            }
            guard let computedHash = FrameCaptureCodec.frameHash(of: captured.image) else {
                throw ProviderError.coded("screenshot_failed", "failed to hash captured frame pixels")
            }
            capturedImage = captured.image
            frameHash = computedHash
            engineName = captured.engine
        }
        let captureMs = roundedMilliseconds(ProcessInfo.processInfo.systemUptime - captureStart)

        let windowPayload: [String: Any] = [
            "id": Int(capture.windowId),
            "title": capture.title ?? app.name,
            "x": Int(capture.bounds.origin.x.rounded()),
            "y": Int(capture.bounds.origin.y.rounded()),
            "width": Int(capture.bounds.width.rounded()),
            "height": Int(capture.bounds.height.rounded()),
        ]
        let appPayload: [String: Any] = [
            "name": app.name,
            "bundleId": jsonNullable(app.bundleId),
            "pid": Int(app.pid),
        ]

        let targetDims: (width: Int, height: Int)
        if max(capturedImage.width, capturedImage.height) > maxEdge {
            let scale = ScreenshotScalePolicy.initialScale(
                width: capturedImage.width,
                height: capturedImage.height,
                maxEdge: Double(maxEdge)
            )
            targetDims = ScreenshotScalePolicy.scaledDimensions(
                originalWidth: capturedImage.width,
                originalHeight: capturedImage.height,
                scale: scale
            )
        } else {
            targetDims = (width: capturedImage.width, height: capturedImage.height)
        }

        if FrameCaptureCodec.matchesIfNoneMatch(ifNoneMatch, frameHash: frameHash) {
            return [
                "unchanged": true,
                "frameHash": frameHash,
                "format": format.rawValue,
                "data": NSNull(),
                "width": targetDims.width,
                "height": targetDims.height,
                "scale": Double(targetDims.width) / max(Double(capture.bounds.width), 1),
                "bytes": 0,
                "captureMs": captureMs,
                "encodeMs": 0.0,
                "engine": engineName,
                "window": windowPayload,
                "app": appPayload,
            ]
        }

        if !inline {
            return [
                "unchanged": false,
                "frameHash": frameHash,
                "format": format.rawValue,
                "data": NSNull(),
                "width": targetDims.width,
                "height": targetDims.height,
                "scale": Double(targetDims.width) / max(Double(capture.bounds.width), 1),
                "bytes": 0,
                "captureMs": captureMs,
                "encodeMs": 0.0,
                "engine": engineName,
                "window": windowPayload,
                "app": appPayload,
            ]
        }

        let encodeStart = ProcessInfo.processInfo.systemUptime
        let encoded: EncodedFrame? = autoreleasepool {
            FrameCaptureCodec.encode(
                capturedImage,
                format: format,
                quality: quality,
                maxEdge: maxEdge
            )
        }
        guard let encoded else {
            throw ProviderError.coded("screenshot_failed", "failed to encode captured frame as \(format.rawValue)")
        }
        let base64 = encoded.data.base64EncodedString()
        let encodeMs = roundedMilliseconds(ProcessInfo.processInfo.systemUptime - encodeStart)
        return [
            "unchanged": false,
            "frameHash": frameHash,
            "format": encoded.format.rawValue,
            "data": base64,
            "width": encoded.width,
            "height": encoded.height,
            "scale": Double(encoded.width) / max(Double(capture.bounds.width), 1),
            "bytes": encoded.data.count,
            "captureMs": captureMs,
            "encodeMs": encodeMs,
            "engine": engineName,
            "window": windowPayload,
            "app": appPayload,
        ]
    }

    private func refuseKeyboardIntoSecureField(appPid: pid_t) throws {
        // Why: visual fast-path bursts run without an AX tree snapshot, so guard
        // against accidentally typing/pasting into a password/passcode/OTP field.
        let appElement = AXUIElementCreateApplication(appPid)
        if let focused = focusedElement(appElement: appElement), isSensitiveElement(focused) {
            throw ProviderError.coded(
                "sensitive_field_protected",
                "refusing batch keyboard input into a secure or sensitive field; handle credentials manually"
            )
        }
    }

    private func runFencedKeyboardAction(
        _ action: ValidatedBatchAction,
        snapshot: Snapshot,
        restoreWindow: Bool
    ) throws -> String {
        try requireTargetWindowFocused(snapshot, restoreWindowRequested: restoreWindow)
        if action.requiresSecureFieldGuard {
            try refuseKeyboardIntoSecureField(appPid: snapshot.app.pid)
        }
        let keyboardFence: () throws -> Void = { [self] in
            try self.refuseKeyboardIntoProtectedApp()
        }
        switch action {
        case let .typeText(text):
            try Input.typeText(text, pid: snapshot.app.pid, fence: keyboardFence)
            return "synthetic"
        case let .pasteText(text):
            try Input.pasteText(text, pid: snapshot.app.pid, fence: keyboardFence)
            return "clipboard"
        case let .pressKey(keySpec, repeatCount):
            for _ in 0..<repeatCount {
                try Input.pressKey(keySpec, pid: snapshot.app.pid, fence: keyboardFence)
            }
            return "synthetic"
        case let .hotkey(keySpec):
            try Input.pressKey(keySpec, pid: snapshot.app.pid, fence: keyboardFence)
            return "synthetic"
        default:
            return "synthetic"
        }
    }

    private func executeBatch(params: [String: JSONValue]) throws -> [String: Any] {
        let batchStart = ProcessInfo.processInfo.systemUptime
        let query = try requiredString(params, "app")
        let windowId = try requestedWindowId(params)
        let windowIndex = try requestedWindowIndex(params)
        let fastPath = params["fastPath"]?.bool == true
        let captureFrameAfter = params["captureFrameAfter"]?.bool == true
        let frameFormat = try frameFormatArg(params["frameFormat"]?.string)
        let frameQuality = try frameQualityArg(params["frameQuality"]?.number)
        let frameMaxEdge = try frameMaxEdgeArg(params["frameMaxEdge"]?.number)

        guard let rawActions = params["actions"]?.array else {
            throw ProviderError.coded("invalid_argument", "missing actions array")
        }
        switch BatchActionPlan.validateActionCount(rawActions.count) {
        case .success:
            break
        case let .failure(error):
            throw ProviderError.coded("invalid_argument", error.message)
        }

        // Enforce blocked-app and own-app protection BEFORE touching or restoring any window.
        let app = try resolveApp(query)
        let protection = protectedReason(pid: app.pid, bundleId: app.bundleId)
        if protection != nil {
            throw ProviderError.coded(OwnAppProtection.errorCode, OwnAppProtection.actionRefusal(targetName: app.name))
        }

        if captureFrameAfter && !screenCaptureTrustedSettled() {
            throw ProviderError.coded(
                "permission_denied",
                "Screen Recording permission is required for TerminalX Computer Use Helper. Run `terminalx computer permissions` or open TerminalX Settings > General > Computer use, grant Screenshots to TerminalX Computer Use Helper, then retry."
            )
        }

        let restoreWindow = params["restoreWindow"]?.bool == true && protection == nil
        if restoreWindow {
            guard accessibilityTrustedSettled() else {
                throw ProviderError.coded(
                    "permission_denied",
                    "Accessibility permission is required for TerminalX Computer Use Helper. Run `terminalx computer permissions` or open TerminalX Settings > General > Computer use, grant Accessibility to TerminalX Computer Use Helper, then retry."
                )
            }
            try recoverWindow(app, windowId: windowId)
        }

        // Resolve target window purely from CGWindowList (ZERO AX tree crawl).
        let candidates = WindowCapture.candidates(pid: app.pid)
        guard let capture = WindowCapture.resolve(
            candidates: candidates,
            titleHint: nil,
            windowId: windowId,
            windowIndex: windowIndex,
            captureImage: false
        ) else {
            throw ProviderError.coded("window_not_found", "app '\(app.name)' has no on-screen window")
        }

        let snapshot = Snapshot(
            id: UUID().uuidString,
            app: app,
            windowTitle: capture.title ?? app.name,
            windowBounds: capture.bounds,
            windowId: capture.windowId,
            windowLayer: capture.layer,
            treeText: "",
            focusedElementId: nil,
            screenshot: nil,
            screenshotStatus: .skipped,
            screenshotScale: CGSize(width: 1, height: 1),
            screenshotEngine: nil,
            elements: [:],
            truncated: false,
            maxDepthReached: false
        )

        // Up-front validation of every action so malformed batches fail cleanly before mutating state.
        let validatedActions = try rawActions.enumerated().map { index, item in
            try parseBatchAction(item, index: index, windowBounds: snapshot.windowBounds)
        }

        let needsRecovery = BatchActionPlan.requiresWindowRecovery(for: validatedActions)
        if needsRecovery {
            guard accessibilityTrustedSettled() else {
                throw ProviderError.coded(
                    "permission_denied",
                    "Accessibility permission is required for TerminalX Computer Use Helper. Run `terminalx computer permissions` or open TerminalX Settings > General > Computer use, grant Accessibility to TerminalX Computer Use Helper, then retry."
                )
            }
            try recoverWindow(snapshot.app, windowId: snapshot.windowId, windowBounds: snapshot.windowBounds)
        }

        var results: [[String: Any]] = []
        results.reserveCapacity(validatedActions.count)

        for (index, action) in validatedActions.enumerated() {
            let stepStart = ProcessInfo.processInfo.systemUptime
            let executionPath: String
            switch action {
            case let .click(x, y, button, clickCount, modifiersSpec):
                let modifiers = try KeyMap.parseModifiers(modifiersSpec)
                let point = CGPoint(x: snapshot.windowBounds.minX + x, y: snapshot.windowBounds.minY + y)
                try Input.click(
                    at: point,
                    button: button,
                    count: clickCount,
                    modifiers: modifiers,
                    targetWindow: snapshot,
                    fastPath: fastPath,
                    pause: { [self] microseconds in
                        self.sleepOutsideProviderLock(microseconds: microseconds)
                    }
                )
                executionPath = "synthetic"

            case let .move(x, y, modifiersSpec):
                try ensureWindowStillAvailable(snapshot)
                let modifiers = try KeyMap.parseModifiers(modifiersSpec)
                let point = CGPoint(x: snapshot.windowBounds.minX + x, y: snapshot.windowBounds.minY + y)
                try Input.move(to: point, modifiers: modifiers)
                executionPath = "synthetic"

            case let .drag(fromX, fromY, toX, toY, steps):
                try ensureWindowStillAvailable(snapshot)
                let start = CGPoint(x: snapshot.windowBounds.minX + fromX, y: snapshot.windowBounds.minY + fromY)
                let end = CGPoint(x: snapshot.windowBounds.minX + toX, y: snapshot.windowBounds.minY + toY)
                try Input.drag(
                    pid: snapshot.app.pid,
                    from: start,
                    to: end,
                    steps: BatchActionPlan.effectiveDragSteps(requested: steps, fastPath: fastPath)
                )
                executionPath = "synthetic"

            case .typeText, .pasteText, .pressKey, .hotkey:
                executionPath = try runFencedKeyboardAction(
                    action,
                    snapshot: snapshot,
                    restoreWindow: restoreWindow || needsRecovery
                )

            case let .scroll(x, y, direction, pages):
                try ensureWindowStillAvailable(snapshot)
                let localX = x ?? Double(snapshot.windowBounds.width) / 2.0
                let localY = y ?? Double(snapshot.windowBounds.height) / 2.0
                let point = CGPoint(x: snapshot.windowBounds.minX + localX, y: snapshot.windowBounds.minY + localY)
                try Input.scroll(pid: snapshot.app.pid, at: point, direction: direction, pages: pages)
                executionPath = "synthetic"

            case let .wait(milliseconds):
                sleepOutsideProviderLock(milliseconds: milliseconds)
                executionPath = "timer"
            }

            let durationMs = roundedMilliseconds(ProcessInfo.processInfo.systemUptime - stepStart)
            results.append([
                "index": index,
                "type": action.canonicalType,
                "ok": true,
                "path": executionPath,
                "durationMs": durationMs,
            ])
        }

        var frameResult: Any = NSNull()
        if captureFrameAfter {
            let postActionUptime = ProcessInfo.processInfo.systemUptime
            do {
                frameResult = try captureFrameForResolvedTarget(
                    app: app,
                    windowId: snapshot.windowId,
                    windowIndex: nil,
                    format: frameFormat,
                    quality: frameQuality,
                    maxEdge: frameMaxEdge,
                    ifNoneMatch: nil,
                    inline: true,
                    minFreshUptime: postActionUptime
                )
            } catch let error as ProviderError where error.code == "window_not_found" {
                frameResult = try captureFrameForResolvedTarget(
                    app: app,
                    windowId: nil,
                    windowIndex: nil,
                    format: frameFormat,
                    quality: frameQuality,
                    maxEdge: frameMaxEdge,
                    ifNoneMatch: nil,
                    inline: true,
                    minFreshUptime: postActionUptime
                )
            }
        }

        return [
            "ok": true,
            "completedCount": results.count,
            "totalCount": validatedActions.count,
            "fastPath": fastPath,
            "totalMs": roundedMilliseconds(ProcessInfo.processInfo.systemUptime - batchStart),
            "targetWindowId": Int(snapshot.windowId),
            "results": results,
            "frame": frameResult,
        ]
    }

    private func parseBatchAction(
        _ raw: JSONValue,
        index: Int,
        windowBounds: CGRect
    ) throws -> ValidatedBatchAction {
        guard let object = raw.object else {
            throw ProviderError.coded("invalid_argument", "actions[\(index)] must be an object")
        }
        let rawType = try requiredString(object, "type")
        guard let kind = BatchActionKind.parse(rawType) else {
            throw ProviderError.coded("invalid_argument", "actions[\(index)] has unsupported type '\(rawType)'")
        }
        let windowWidth = Double(windowBounds.width)
        let windowHeight = Double(windowBounds.height)

        func parseModifiersField() throws -> String? {
            let modString = object["modifiers"]?.string
            let modArray: [String]?
            if let arr = object["modifiers"]?.array {
                var parsed: [String] = []
                for entry in arr {
                    guard let s = entry.string else {
                        throw ProviderError.coded("invalid_argument", "actions[\(index)].modifiers array entries must be strings")
                    }
                    parsed.append(s)
                }
                modArray = parsed
            } else {
                modArray = nil
            }
            if object["modifiers"] != nil && modString == nil && modArray == nil {
                throw ProviderError.coded("invalid_argument", "actions[\(index)].modifiers must be a string or array of strings")
            }
            switch BatchActionPlan.normalizeModifiersSpec(string: modString, array: modArray) {
            case let .success(spec):
                if let spec {
                    _ = try KeyMap.parseModifiers(spec)
                }
                return spec
            case let .failure(error):
                throw ProviderError.coded("invalid_argument", "actions[\(index)]: \(error.message)")
            }
        }

        func validateCoord(_ xKey: String, _ yKey: String) throws -> (Double, Double) {
            let x = try requiredNumber(object, xKey)
            let y = try requiredNumber(object, yKey)
            switch BatchActionPlan.validateWindowCoordinate(
                x: x,
                y: y,
                windowWidth: windowWidth,
                windowHeight: windowHeight,
                xName: xKey,
                yName: yKey
            ) {
            case .success:
                return (x, y)
            case let .failure(error):
                throw ProviderError.coded("invalid_argument", "actions[\(index)]: \(error.message)")
            }
        }

        switch kind {
        case .click:
            let (x, y) = try validateCoord("x", "y")
            let button = try mouseButton(object["mouseButton"]?.string ?? object["button"]?.string)
            let count = try positiveInteger(object["clickCount"]?.number, defaultValue: 1, name: "clickCount")
            guard count <= SyntheticMouseClickDelivery.maxClickCount else {
                throw ProviderError.coded(
                    "invalid_argument",
                    "actions[\(index)].clickCount must be at most \(SyntheticMouseClickDelivery.maxClickCount)"
                )
            }
            let modifiers = try parseModifiersField()
            return .click(x: x, y: y, button: button, clickCount: count, modifiersSpec: modifiers)

        case .doubleClick:
            let (x, y) = try validateCoord("x", "y")
            let modifiers = try parseModifiersField()
            return .click(x: x, y: y, button: .left, clickCount: 2, modifiersSpec: modifiers)

        case .tripleClick:
            let (x, y) = try validateCoord("x", "y")
            let modifiers = try parseModifiersField()
            return .click(x: x, y: y, button: .left, clickCount: 3, modifiersSpec: modifiers)

        case .rightClick:
            let (x, y) = try validateCoord("x", "y")
            let modifiers = try parseModifiersField()
            return .click(x: x, y: y, button: .right, clickCount: 1, modifiersSpec: modifiers)

        case .middleClick:
            let (x, y) = try validateCoord("x", "y")
            let modifiers = try parseModifiersField()
            return .click(x: x, y: y, button: .middle, clickCount: 1, modifiersSpec: modifiers)

        case .move:
            let (x, y) = try validateCoord("x", "y")
            let modifiers = try parseModifiersField()
            return .move(x: x, y: y, modifiersSpec: modifiers)

        case .drag:
            let (fromX, fromY) = try validateCoord("fromX", "fromY")
            let (toX, toY) = try validateCoord("toX", "toY")
            let steps: Int?
            switch BatchActionPlan.validateDragSteps(object["steps"]?.number) {
            case let .success(value):
                steps = value
            case let .failure(error):
                throw ProviderError.coded("invalid_argument", "actions[\(index)]: \(error.message)")
            }
            return .drag(fromX: fromX, fromY: fromY, toX: toX, toY: toY, steps: steps)

        case .typeText:
            let text = try requiredString(object, "text")
            return .typeText(text: text)

        case .pasteText:
            let text = try requiredString(object, "text")
            return .pasteText(text: text)

        case .pressKey:
            let key = try requiredString(object, "key")
            let modifiers = try parseModifiersField()
            let combined = BatchActionPlan.combineKeyAndModifiers(key: key, modifiersSpec: modifiers)
            _ = try KeyMap.parse(combined)
            let repeatCount: Int
            switch BatchActionPlan.validateKeyRepeat(object["repeat"]?.number) {
            case let .success(value):
                repeatCount = value
            case let .failure(error):
                throw ProviderError.coded("invalid_argument", "actions[\(index)]: \(error.message)")
            }
            return .pressKey(keySpec: combined, repeatCount: repeatCount)

        case .hotkey:
            let keySpec: String
            if let explicitKey = object["key"]?.string, !explicitKey.isEmpty {
                let modifiers = try parseModifiersField()
                keySpec = BatchActionPlan.combineKeyAndModifiers(key: explicitKey, modifiersSpec: modifiers)
            } else if let rawKeys = object["keys"]?.array {
                var parsedKeys: [String] = []
                for entry in rawKeys {
                    guard let k = entry.string else {
                        throw ProviderError.coded("invalid_argument", "actions[\(index)].keys entries must be strings")
                    }
                    parsedKeys.append(k)
                }
                switch BatchActionPlan.combineHotkeyKeys(parsedKeys) {
                case let .success(joined):
                    keySpec = joined
                case let .failure(error):
                    throw ProviderError.coded("invalid_argument", "actions[\(index)]: \(error.message)")
                }
            } else {
                throw ProviderError.coded("invalid_argument", "actions[\(index)] hotkey requires 'key' or 'keys'")
            }
            _ = try KeyMap.parse(keySpec)
            return .hotkey(keySpec: keySpec)

        case .scroll:
            let direction = try scrollDirection(try requiredString(object, "direction"))
            let pagesNumber = object["pages"]?.number ?? object["amount"]?.number
            let pages = try positiveNumber(pagesNumber, defaultValue: 1, name: "pages")
            let xVal: Double?
            let yVal: Double?
            if object["x"] != nil || object["y"] != nil {
                let (x, y) = try validateCoord("x", "y")
                xVal = x
                yVal = y
            } else {
                xVal = nil
                yVal = nil
            }
            return .scroll(x: xVal, y: yVal, direction: direction, pages: pages)

        case .wait:
            let rawMs = object["ms"]?.number ?? object["durationMs"]?.number
            switch BatchActionPlan.validateWaitMilliseconds(rawMs) {
            case let .success(ms):
                return .wait(milliseconds: ms)
            case let .failure(error):
                throw ProviderError.coded("invalid_argument", "actions[\(index)]: \(error.message)")
            }
        }
    }
}

private func frameFormatArg(_ value: String?) throws -> FrameImageFormat {
    switch FrameImageFormat.parse(value) {
    case let .success(format):
        return format
    case let .failure(error):
        throw ProviderError.coded("invalid_argument", error.message)
    }
}

private func frameQualityArg(_ value: Double?) throws -> Double {
    switch FrameCaptureCodec.validateQuality(value) {
    case let .success(quality):
        return quality
    case let .failure(error):
        throw ProviderError.coded("invalid_argument", error.message)
    }
}

private func frameMaxEdgeArg(_ value: Double?) throws -> Int {
    switch FrameCaptureCodec.validateMaxEdge(value) {
    case let .success(maxEdge):
        return maxEdge
    case let .failure(error):
        throw ProviderError.coded("invalid_argument", error.message)
    }
}

private func roundedMilliseconds(_ seconds: TimeInterval) -> Double {
    (max(0, seconds) * 100_000).rounded() / 100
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

private func effectivePermissionSettleTimeoutMs(timeoutMs: Int) -> Int {
    PermissionTrustSettling.effectiveTimeoutMs(
        requestedTimeoutMs: timeoutMs,
        processUptimeSeconds: ProcessInfo.processInfo.systemUptime - helperProcessStartUptime,
        noSettle: helperNoPermissionSettle
    )
}

private func accessibilityTrusted() -> Bool {
    AXIsProcessTrusted()
}

private func accessibilityTrustedSettled() -> Bool {
    // Fresh helper processes can receive transient TCC preflight denials before the real grant settles.
    PermissionTrustSettling.settle(
        timeoutMs: effectivePermissionSettleTimeoutMs(timeoutMs: PermissionTrustSettling.defaultTimeoutMs),
        probe: accessibilityTrusted
    ).settled
}

private func screenCaptureTrusted() -> Bool {
    CGPreflightScreenCaptureAccess()
}

private func screenCaptureTrustedSettled() -> Bool {
    PermissionTrustSettling.settle(
        timeoutMs: effectivePermissionSettleTimeoutMs(timeoutMs: 2_000),
        probe: screenCaptureTrusted
    ).settled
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

private final class ManualAccessibilityCache: @unchecked Sendable {
    private struct Key: Hashable {
        let pid: pid_t
        let launchTime: TimeInterval?
    }

    static let shared = ManualAccessibilityCache()

    private let lock = NSLock()
    private var enabled: Set<Key> = []

    func shouldEnable(for app: AppDescriptor) -> Bool {
        let key = Key(pid: app.pid, launchTime: app.app.launchDate?.timeIntervalSinceReferenceDate)
        lock.lock()
        defer { lock.unlock() }
        if enabled.contains(key) {
            return false
        }
        if enabled.count >= 64 {
            enabled = enabled.filter { pidIsLive($0.pid) }
        }
        enabled.insert(key)
        return true
    }
}

private func enableManualAccessibilityIfNeeded(_ appElement: AXUIElement, app: AppDescriptor) {
    guard app.needsManualAccessibilityMode else {
        return
    }
    guard ManualAccessibilityCache.shared.shouldEnable(for: app) else {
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
@discardableResult
private func recoverWindowImpl(
    _ app: AppDescriptor,
    windowId: CGWindowID? = nil,
    windowBounds: CGRect? = nil,
    sleepOutsideLock: (Int) -> Void
) throws -> CGWindowID? {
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
    let resolvedWindowId = windowId ?? resolvedWindow.flatMap(windowNumber)
    if isRecoveredWindowReady(
        app: app,
        running: running,
        targetWindow: resolvedWindow,
        windowId: windowId,
        windowBounds: windowBounds
    ) {
        return resolvedWindowId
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
    return resolvedWindowId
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
          elementBelongsToWindow(expected.element, targetWindow: targetWindow, capture: capture)
    else {
        return nil
    }
    reader.preloadCoreAttributes(expected.element)
    guard let role = reader.stringAttribute(expected.element, kAXRoleAttribute as String) else {
        return nil
    }
    let signatureActions = reader.actions(expected.element, role: role)
    let actionList = SnapshotRenderHeuristics.shouldQueryActions(forRole: role)
        ? signatureActions
        : reader.allActions(expected.element)
    let roleDescription = reader.stringAttribute(expected.element, kAXRoleDescriptionAttribute as String)
    let title = reader.stringAttribute(expected.element, kAXTitleAttribute as String)
    let label = reader.stringAttribute(expected.element, kAXDescriptionAttribute as String)
    let url = reader.stringAttribute(expected.element, kAXURLAttribute as String)
    let linkText = role == "AXLink" ? reader.descendantTextSnippets(expected.element, limit: 2, maxDepth: 3, parentSensitive: nil).first : nil
    let liveNode = SnapshotRenderNode(
        role: role,
        roleDescription: roleDescription,
        title: title,
        label: label,
        linkText: linkText,
        url: url,
        rawActions: signatureActions
    )
    let localFrame = reader.frame(expected.element, windowBounds: capture.bounds)
    return ElementRecord(
        index: expected.index,
        element: expected.element,
        localFrame: localFrame,
        actions: actionList,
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
    ComputerSnapshotCachePolicy.windowKey(query: query, windowId: windowId)
}

private func snapshotCanonicalWindowIdKey(_ windowId: CGWindowID) -> String {
    ComputerSnapshotCachePolicy.canonicalWindowIdKey(windowId)
}

private func snapshotWindowIndexKey(_ query: String, _ windowIndex: Int) -> String {
    ComputerSnapshotCachePolicy.windowIndexKey(query: query, windowIndex: windowIndex)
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

private struct ImmutableCFArray: @unchecked Sendable {
    let value: CFArray

    init(_ strings: [String]) {
        self.value = strings.map { $0 as CFString } as CFArray
    }
}

private enum AXBatchAttributes {
    static let frame = ImmutableCFArray([
        kAXPositionAttribute as String,
        kAXSizeAttribute as String,
    ])

    static let coreNames: [String] = [
        kAXRoleAttribute as String,
        kAXSubroleAttribute as String,
        kAXRoleDescriptionAttribute as String,
        kAXTitleAttribute as String,
        kAXDescriptionAttribute as String,
        "AXPlaceholderValue",
        "AXPlaceholder",
        kAXIdentifierAttribute as String,
        "AXDOMIdentifier",
        kAXURLAttribute as String,
        kAXSelectedAttribute as String,
        kAXExpandedAttribute as String,
        kAXEnabledAttribute as String,
    ]

    static let core = ImmutableCFArray(coreNames)

    static let sensitiveCheck = ImmutableCFArray([
        kAXRoleAttribute as String,
        kAXSubroleAttribute as String,
        kAXTitleAttribute as String,
        kAXDescriptionAttribute as String,
        "AXPlaceholderValue",
        "AXPlaceholder",
        kAXIdentifierAttribute as String,
        "AXDOMIdentifier",
        kAXParentAttribute as String,
    ])
}

private func isAXErrorValue(_ value: AnyObject) -> Bool {
    CFGetTypeID(value) == AXValueGetTypeID() &&
        AXValueGetType(unsafeDowncast(value, to: AXValue.self)) == .axError
}

private func absoluteFrame(_ element: AXUIElement) -> CGRect? {
    var valuesRef: CFArray?
    let positionValue: AnyObject
    let sizeValue: AnyObject
    if AXUIElementCopyMultipleAttributeValues(element, AXBatchAttributes.frame.value, [], &valuesRef) == .success,
       let values = valuesRef as? [AnyObject],
       values.count == 2,
       !isAXErrorValue(values[0]),
       !isAXErrorValue(values[1]) {
        positionValue = values[0]
        sizeValue = values[1]
    } else {
        var pos: CFTypeRef?
        var sz: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, kAXPositionAttribute as CFString, &pos) == .success,
              AXUIElementCopyAttributeValue(element, kAXSizeAttribute as CFString, &sz) == .success,
              let pos,
              let sz
        else {
            return nil
        }
        positionValue = pos
        sizeValue = sz
    }
    guard CFGetTypeID(positionValue) == AXValueGetTypeID(),
          CFGetTypeID(sizeValue) == AXValueGetTypeID()
    else {
        return nil
    }
    var point = CGPoint.zero
    var size = CGSize.zero
    guard AXValueGetValue(unsafeDowncast(positionValue, to: AXValue.self), .cgPoint, &point),
          AXValueGetValue(unsafeDowncast(sizeValue, to: AXValue.self), .cgSize, &size)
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

private func performAction(_ element: AXUIElement, _ action: String, knownActions: [String]? = nil) -> Bool {
    let available = knownActions ?? actions(element)
    return available.contains(where: { $0.caseInsensitiveCompare(action) == .orderedSame }) &&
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
    private var visitedNodes = 0
    private var ancestorStack: [AXUIElement] = []
    static let maxNodes = 1200
    static let maxDepth = 64
    static let maxVisitedNodes = 4_000

    init(windowBounds: CGRect, focused: AXUIElement?, compactBrowserTabs: Bool) {
        self.windowBounds = windowBounds
        self.focused = focused
        self.compactBrowserTabs = compactBrowserTabs
        self.ancestorStack.reserveCapacity(Self.maxDepth)
    }

    /// Drop everything rendered so far; nothing of the window is served.
    func withhold(reason: String) {
        lines = ["(\(reason))"]
        records = [:]
        focusedSummary = nil
        focusedElementId = nil
    }

    func render(
        _ element: AXUIElement,
        depth: Int = 0,
        parentSensitive: Bool = false,
        webAreaDepth: Int? = nil
    ) {
        guard nextIndex < Self.maxNodes, visitedNodes < Self.maxVisitedNodes else {
            truncated = true
            return
        }
        guard depth < Self.maxDepth else {
            truncated = true
            maxDepthReached = true
            return
        }
        guard !ancestorStack.contains(where: { CFEqual($0, element) }) else { return }
        visitedNodes += 1

        // Single batched Mach IPC for all non-value metadata & boolean trait attributes.
        // Security hygiene: kAXValueAttribute is omitted until !isSensitive is confirmed.
        reader.preloadCoreAttributes(element)

        let role = reader.stringAttribute(element, kAXRoleAttribute as String) ?? "AXUnknown"
        let subrole = reader.stringAttribute(element, kAXSubroleAttribute as String)
        let roleDescription = reader.stringAttribute(element, kAXRoleDescriptionAttribute as String)
        let title = reader.stringAttribute(element, kAXTitleAttribute as String)
        let label = reader.stringAttribute(element, kAXDescriptionAttribute as String)
        let placeholder = reader.placeholderString(element)
        let identifier = reader.stringAttribute(element, kAXIdentifierAttribute as String)
            ?? reader.stringAttribute(element, "AXDOMIdentifier")
        let url = reader.stringAttribute(element, kAXURLAttribute as String)

        // O(1) top-down sensitivity propagation (zero upward kAXParentAttribute IPCs).
        let isTopLevel = SensitiveFieldRedaction.topLevelAncestorRoles.contains(role)
        let selfSensitiveMetadata: Bool
        if isTopLevel || parentSensitive {
            selfSensitiveMetadata = false
        } else {
            selfSensitiveMetadata = SensitiveFieldRedaction.isSensitiveMetadata(
                role: role,
                subrole: subrole,
                title: title,
                description: label,
                placeholder: placeholder,
                identifier: identifier
            )
        }
        let isSensitiveNode = parentSensitive ||
            role == "AXSecureTextField" ||
            subrole == "AXSecureTextField" ||
            (SnapshotRenderHeuristics.shouldProbeSecureTextMetadata(role: role) && selfSensitiveMetadata)
        let childParentSensitive = !isTopLevel && (parentSensitive || selfSensitiveMetadata)

        // Fetch kAXValueAttribute ONLY after confirming !isSensitiveNode and only
        // for value-bearing roles.
        let value: String?
        if isSensitiveNode {
            value = SnapshotRenderHeuristics.shouldQueryValue(forRole: role)
                ? SensitiveFieldRedaction.redactedPlaceholder
                : nil
        } else if SnapshotRenderHeuristics.shouldQueryValue(forRole: role) {
            value = reader.valueStringWithoutSensitiveCheck(element)
        } else {
            value = nil
        }

        let rawActions = reader.actions(element, role: role)
        let rowSummary = reader.rowTextSummary(element, role: role, parentSensitive: childParentSensitive)
        let linkText = role == "AXLink"
            ? reader.descendantTextSnippets(element, limit: 2, maxDepth: 3, parentSensitive: childParentSensitive).first
            : nil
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
            childCount: 0,
            rowSummary: rowSummary
        )
        let name = SnapshotRenderHeuristics.displayName(baseNode)
        let meaningful = SnapshotRenderHeuristics.meaningfulActions(rawActions, role: role)
        let traits = reader.traitsFor(element, role: role)
        let currentWebAreaDepth: Int? = role == "AXWebArea" ? 0 : webAreaDepth.map { $0 + 1 }
        let summary = reader.genericTextSummary(
            element,
            role: role,
            name: name,
            actions: meaningful,
            traits: traits,
            parentSensitive: childParentSensitive
        )

        // Defer kAXChildrenAttribute / kAXVisibleRowsAttribute unless needed for shouldElide.
        let mayElide = (role == "AXGroup" || role == "AXUnknown") &&
            name == nil &&
            traits.isEmpty &&
            meaningful.isEmpty &&
            summary == nil
        var prefetchedChildren: [AXUIElement]? = nil
        if mayElide {
            let children = reader.primaryChildren(element, role: role, windowBounds: windowBounds)
            prefetchedChildren = children
            let elideCandidate = SnapshotRenderNode(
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
                webAreaDepth: currentWebAreaDepth
            )
            if SnapshotRenderHeuristics.shouldElide(elideCandidate) {
                ancestorStack.append(element)
                defer { ancestorStack.removeLast() }
                for child in children {
                    render(
                        child,
                        depth: depth,
                        parentSensitive: childParentSensitive,
                        webAreaDepth: currentWebAreaDepth
                    )
                }
                return
            }
        }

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
            childCount: prefetchedChildren?.count ?? 0,
            summary: summary,
            rowSummary: rowSummary,
            webAreaDepth: currentWebAreaDepth
        )

        let index = nextIndex
        nextIndex += 1
        let line = SnapshotRenderHeuristics.line(index: index, node: node)
        lines.append(String(repeating: "\t", count: depth) + line)
        // Snapshot records do not need live AXPosition/AXSize; revalidatedElementRecord
        // fetches live geometry on demand when an action targets this element.
        records[index] = ElementRecord(
            index: index,
            element: element,
            localFrame: nil,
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

        let children = prefetchedChildren ?? reader.primaryChildren(element, role: role, windowBounds: windowBounds)
        if children.isEmpty {
            return
        }

        ancestorStack.append(element)
        defer { ancestorStack.removeLast() }

        if compactBrowserTabs, let tabStripCompaction = tabStripCompaction(parent: node, children: children) {
            for (childIndex, child) in children.enumerated() where tabStripCompaction.retainedIndexes.contains(childIndex) {
                render(
                    child,
                    depth: depth + 1,
                    parentSensitive: childParentSensitive,
                    webAreaDepth: currentWebAreaDepth
                )
            }
            lines.append(
                String(repeating: "\t", count: depth + 1) +
                    "... \(tabStripCompaction.omittedCount) inactive browser tabs omitted"
            )
            return
        }
        let childLineStart = lines.count
        for child in children {
            render(
                child,
                depth: depth + 1,
                parentSensitive: childParentSensitive,
                webAreaDepth: currentWebAreaDepth
            )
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
                reader.preloadCoreAttributes(child)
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
                    value: reader.valueString(child, role: role, parentSensitive: false)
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

    private enum CachedSummaryResult {
        case absent
        case value(String)
    }

    private static let allowedPlainTextRoles: Set<String> = [
        kAXGroupRole as String,
        kAXUnknownRole as String,
        kAXStaticTextRole as String,
        "AXLink",
        "AXImage",
    ]

    private static let maxPlainTextVisitedNodes = 48
    private static let maxPlainTextSummaryChars = 220

    private final class ElementCache {
        let element: AXUIElement
        var preloadedCore = false
        var attributes: [String: CachedAttribute] = [:]
        var actions: [String]?
        var settable: [String: Bool] = [:]
        var plainTextSubtreeDisallowed = false
        var genericSummary: CachedSummaryResult?

        init(element: AXUIElement) {
            self.element = element
        }
    }

    private var elementsByHash: [CFHashCode: [ElementCache]] = [:]

    func preloadCoreAttributes(_ element: AXUIElement) {
        let cache = cache(for: element)
        guard !cache.preloadedCore else { return }
        cache.preloadedCore = true
        var valuesRef: CFArray?
        let status = AXUIElementCopyMultipleAttributeValues(
            element,
            AXBatchAttributes.core.value,
            [],
            &valuesRef
        )
        guard status == .success,
              let values = valuesRef as? [AnyObject],
              values.count == AXBatchAttributes.coreNames.count
        else {
            // Safe fallback: leave cache entries unpopulated so individual
            // copyAttribute calls fetch attributes on demand.
            return
        }
        for (index, attr) in AXBatchAttributes.coreNames.enumerated() {
            let raw = values[index]
            if isAXErrorValue(raw) {
                cache.attributes[attr] = .missing
            } else {
                cache.attributes[attr] = .found(raw)
            }
        }
    }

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

    func actions(_ element: AXUIElement, role: String) -> [String] {
        guard SnapshotRenderHeuristics.shouldQueryActions(forRole: role) else {
            return []
        }
        return allActions(element)
    }

    func allActions(_ element: AXUIElement) -> [String] {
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

    func valueStringWithoutSensitiveCheck(_ element: AXUIElement) -> String? {
        guard let value = copyAttribute(element, kAXValueAttribute as String) else {
            return nil
        }
        if CFGetTypeID(value) == CFStringGetTypeID(), let string = value as? String {
            let trimmed = string.trimmingCharacters(in: .whitespacesAndNewlines)
            return trimmed.isEmpty ? nil : trimmed
        }
        if CFGetTypeID(value) == CFURLGetTypeID(), let url = value as? URL {
            return url.absoluteString
        }
        if let number = value as? NSNumber {
            return number.stringValue
        }
        return nil
    }

    func valueString(_ element: AXUIElement, role: String, parentSensitive: Bool? = nil) -> String? {
        if isSecureTextElement(element, role: role, parentSensitive: parentSensitive) {
            return SensitiveFieldRedaction.redactedPlaceholder
        }
        return valueStringWithoutSensitiveCheck(element)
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
        traits: [String],
        parentSensitive: Bool
    ) -> String? {
        guard (role == kAXGroupRole as String || role == kAXUnknownRole as String),
              name == nil,
              actions.isEmpty,
              traits.isEmpty
        else {
            return nil
        }
        let elementCache = cache(for: element)
        if elementCache.plainTextSubtreeDisallowed {
            return nil
        }
        if let cached = elementCache.genericSummary {
            switch cached {
            case .absent:
                return nil
            case let .value(summary):
                return summary
            }
        }
        guard let texts = plainTextSubtreeSnippets(
            element,
            limit: 8,
            maxDepth: 4,
            parentSensitive: parentSensitive
        ),
            texts.count >= 2
        else {
            elementCache.genericSummary = .absent
            return nil
        }
        let summary = texts.joined(separator: " ")
        guard summary.count <= Self.maxPlainTextSummaryChars else {
            elementCache.genericSummary = .absent
            return nil
        }
        elementCache.genericSummary = .value(summary)
        return summary
    }

    func rowTextSummary(_ element: AXUIElement, role: String, parentSensitive: Bool) -> String? {
        guard ["AXRow", "AXCell", "AXOutlineRow"].contains(role) else { return nil }
        let texts = descendantTextSnippets(element, limit: 6, maxDepth: 3, parentSensitive: parentSensitive)
        guard !texts.isEmpty else { return nil }
        return texts.joined(separator: " ")
    }

    func descendantTextSnippets(
        _ element: AXUIElement,
        limit: Int,
        maxDepth: Int,
        parentSensitive: Bool?
    ) -> [String] {
        var values: [String] = []
        var seen = Set<String>()
        let rootParentSensitive = parentSensitive ?? hasSensitiveAncestor(element)

        func collect(_ node: AXUIElement, depth: Int, inheritedSensitive: Bool) {
            guard values.count < limit, depth <= maxDepth else { return }
            preloadCoreAttributes(node)
            let role = stringAttribute(node, kAXRoleAttribute as String) ?? ""
            let subrole = stringAttribute(node, kAXSubroleAttribute as String)
            let title = stringAttribute(node, kAXTitleAttribute as String)
            let description = stringAttribute(node, kAXDescriptionAttribute as String)
            let isTopLevel = SensitiveFieldRedaction.topLevelAncestorRoles.contains(role)
            let selfSensitive = !isTopLevel && !inheritedSensitive && SensitiveFieldRedaction.isSensitiveMetadata(
                role: role,
                subrole: subrole,
                title: title,
                description: description,
                placeholder: placeholderString(node),
                identifier: stringAttribute(node, kAXIdentifierAttribute as String)
                    ?? stringAttribute(node, "AXDOMIdentifier")
            )
            let nodeSensitive = inheritedSensitive ||
                role == "AXSecureTextField" ||
                subrole == "AXSecureTextField" ||
                (SnapshotRenderHeuristics.shouldProbeSecureTextMetadata(role: role) && selfSensitive)
            let nextParentSensitive = !isTopLevel && (inheritedSensitive || selfSensitive)

            if role == kAXStaticTextRole as String || role == "AXLink" {
                let valueCandidate = nodeSensitive
                    ? SensitiveFieldRedaction.redactedPlaceholder
                    : valueStringWithoutSensitiveCheck(node)
                for candidate in [valueCandidate, title, description] {
                    guard let candidate else { continue }
                    let text = preview(candidate, maxLength: 80)
                    guard !text.isEmpty, seen.insert(text).inserted else { continue }
                    values.append(text)
                    if values.count >= limit { return }
                }
            }
            for child in copyArray(node, kAXChildrenAttribute as String) ?? [] {
                collect(child, depth: depth + 1, inheritedSensitive: nextParentSensitive)
                if values.count >= limit { return }
            }
        }

        collect(element, depth: 0, inheritedSensitive: rootParentSensitive)
        return values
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
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, attribute as CFString, &value) == .success, let value else {
            cache.attributes[attribute] = .missing
            return nil
        }
        cache.attributes[attribute] = .found(value)
        return value
    }

    private func absoluteFrame(_ element: AXUIElement) -> CGRect? {
        let cache = cache(for: element)
        if cache.attributes[kAXPositionAttribute as String] == nil &&
            cache.attributes[kAXSizeAttribute as String] == nil {
            var valuesRef: CFArray?
            if AXUIElementCopyMultipleAttributeValues(element, AXBatchAttributes.frame.value, [], &valuesRef) == .success,
               let values = valuesRef as? [AnyObject],
               values.count == 2 {
                cache.attributes[kAXPositionAttribute as String] = isAXErrorValue(values[0]) ? .missing : .found(values[0])
                cache.attributes[kAXSizeAttribute as String] = isAXErrorValue(values[1]) ? .missing : .found(values[1])
            }
        }
        guard let positionValue = copyAttribute(element, kAXPositionAttribute as String),
              let sizeValue = copyAttribute(element, kAXSizeAttribute as String),
              CFGetTypeID(positionValue) == AXValueGetTypeID(),
              CFGetTypeID(sizeValue) == AXValueGetTypeID()
        else {
            return nil
        }
        var point = CGPoint.zero
        var size = CGSize.zero
        guard AXValueGetValue(unsafeDowncast(positionValue, to: AXValue.self), .cgPoint, &point),
              AXValueGetValue(unsafeDowncast(sizeValue, to: AXValue.self), .cgSize, &size)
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

    private func isSecureTextElement(_ element: AXUIElement, role: String, parentSensitive: Bool?) -> Bool {
        if parentSensitive == true {
            return true
        }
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
        if let parentSensitive {
            return parentSensitive
        }
        return hasSensitiveAncestor(element)
    }

    private func hasSensitiveAncestor(_ element: AXUIElement, maxDepth: Int = 16) -> Bool {
        var current = element
        for _ in 0..<maxDepth {
            guard let parent = copyElementAttribute(current, kAXParentAttribute as String) else {
                break
            }
            preloadCoreAttributes(parent)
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
        return unsafeDowncast(value, to: AXUIElement.self)
    }

    private enum PlainTextVisitOutcome {
        case ok
        case disallowed
        case budgetExceeded
    }

    private func plainTextSubtreeSnippets(
        _ element: AXUIElement,
        limit: Int,
        maxDepth: Int,
        parentSensitive: Bool
    ) -> [String]? {
        var sawText = false
        var values: [String] = []
        var seen = Set<String>()
        var accumulatedChars = 0
        var visitedCount = 0

        func visit(_ node: AXUIElement, depth: Int, inheritedSensitive: Bool) -> PlainTextVisitOutcome {
            guard depth <= maxDepth else { return .budgetExceeded }
            visitedCount += 1
            guard visitedCount <= Self.maxPlainTextVisitedNodes else { return .budgetExceeded }

            let nodeCache = cache(for: node)
            if nodeCache.plainTextSubtreeDisallowed {
                return .disallowed
            }

            preloadCoreAttributes(node)
            let role = stringAttribute(node, kAXRoleAttribute as String) ?? "AXUnknown"
            guard Self.allowedPlainTextRoles.contains(role) else {
                nodeCache.plainTextSubtreeDisallowed = true
                return .disallowed
            }
            guard SnapshotRenderHeuristics.meaningfulActions(actions(node, role: role), role: role).isEmpty else {
                nodeCache.plainTextSubtreeDisallowed = true
                return .disallowed
            }

            let subrole = stringAttribute(node, kAXSubroleAttribute as String)
            let title = stringAttribute(node, kAXTitleAttribute as String)
            let description = stringAttribute(node, kAXDescriptionAttribute as String)
            let isTopLevel = SensitiveFieldRedaction.topLevelAncestorRoles.contains(role)
            let selfSensitive = !isTopLevel && !inheritedSensitive && SensitiveFieldRedaction.isSensitiveMetadata(
                role: role,
                subrole: subrole,
                title: title,
                description: description,
                placeholder: placeholderString(node),
                identifier: stringAttribute(node, kAXIdentifierAttribute as String)
                    ?? stringAttribute(node, "AXDOMIdentifier")
            )
            let nodeSensitive = inheritedSensitive ||
                role == "AXSecureTextField" ||
                subrole == "AXSecureTextField" ||
                (SnapshotRenderHeuristics.shouldProbeSecureTextMetadata(role: role) && selfSensitive)
            let nextParentSensitive = !isTopLevel && (inheritedSensitive || selfSensitive)

            if role == kAXStaticTextRole as String || role == "AXLink" {
                sawText = true
                if values.count < limit {
                    let valueCandidate = nodeSensitive
                        ? SensitiveFieldRedaction.redactedPlaceholder
                        : valueStringWithoutSensitiveCheck(node)
                    for candidate in [valueCandidate, title, description] {
                        guard let candidate else { continue }
                        let text = preview(candidate, maxLength: 80)
                        guard !text.isEmpty, seen.insert(text).inserted else { continue }
                        accumulatedChars += (values.isEmpty ? 0 : 1) + text.count
                        if accumulatedChars > Self.maxPlainTextSummaryChars {
                            return .budgetExceeded
                        }
                        values.append(text)
                        if values.count >= limit { break }
                    }
                }
            }
            for child in copyArray(node, kAXChildrenAttribute as String) ?? [] {
                switch visit(child, depth: depth + 1, inheritedSensitive: nextParentSensitive) {
                case .ok:
                    continue
                case .disallowed:
                    nodeCache.plainTextSubtreeDisallowed = true
                    return .disallowed
                case .budgetExceeded:
                    return .budgetExceeded
                }
            }
            return .ok
        }

        guard visit(element, depth: 0, inheritedSensitive: parentSensitive) == .ok, sawText else {
            return nil
        }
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
    verification: [String: Any]? = nil,
    targetWindowId: CGWindowID? = nil
) -> [String: Any] {
    var metadata: [String: Any] = [
        "path": path,
        "actionName": jsonNullable(actionName),
        "fallbackReason": jsonNullable(fallbackReason),
    ]
    if let verification {
        metadata["verification"] = verification
    }
    if let targetWindowId {
        metadata["targetWindowId"] = Int(targetWindowId)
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

private func backingScaleFactor(for bounds: CGRect) -> CGFloat {
    NSScreen.screens.first(where: { $0.frame.intersects(bounds) })?.backingScaleFactor
        ?? NSScreen.main?.backingScaleFactor
        ?? 2.0
}

private final class ScreenCaptureFilterCache: @unchecked Sendable {
    private struct Entry {
        let filter: SCContentFilter
        let cachedAt: TimeInterval
    }

    static let shared = ScreenCaptureFilterCache()
    private static let ttlSeconds: TimeInterval = 15.0
    private static let maxEntries = 64

    private let lock = NSLock()
    private var entries: [CGWindowID: Entry] = [:]

    func filter(for windowId: CGWindowID) -> SCContentFilter? {
        let now = ProcessInfo.processInfo.systemUptime
        lock.lock()
        defer { lock.unlock() }
        guard let entry = entries[windowId] else { return nil }
        if now - entry.cachedAt >= Self.ttlSeconds {
            entries.removeValue(forKey: windowId)
            return nil
        }
        return entry.filter
    }

    func store(_ filter: SCContentFilter, for windowId: CGWindowID) {
        let now = ProcessInfo.processInfo.systemUptime
        lock.lock()
        defer { lock.unlock() }
        if entries.count >= Self.maxEntries {
            entries = entries.filter { now - $0.value.cachedAt < Self.ttlSeconds }
            if entries.count >= Self.maxEntries,
               let oldestKey = entries.min(by: { $0.value.cachedAt < $1.value.cachedAt })?.key {
                entries.removeValue(forKey: oldestKey)
            }
        }
        entries[windowId] = Entry(filter: filter, cachedAt: now)
    }

    func invalidate(_ windowId: CGWindowID) {
        lock.lock()
        entries.removeValue(forKey: windowId)
        lock.unlock()
    }
}

private struct UncheckedSendableBox<Value>: @unchecked Sendable {
    let value: Value
}

private struct StreamedFrame: @unchecked Sendable {
    let image: CGImage
    let frameHash: String
    let receivedAt: TimeInterval
}

/// Bounded pool of warm GPU-scaled `SCStream` sessions for sub-10ms `captureFrame`.
///
/// One-shot `SCScreenshotManager.captureImage` tears down and rebuilds a WindowServer
/// capture session on every call (~95-115 ms). Keeping a 30 fps GPU-scaled `SCStream`
/// warm while `captureFrame` is actively polling drops steady-state frame reads to ~2-5 ms
/// (and < 1 ms for `ifNoneMatch` unchanged checks), while auto-stopping idle streams after
/// `idleTtlSeconds` so no Screen Recording session lingers when the agent stops.
private final class ScreenCaptureStreamPool: @unchecked Sendable {
    private final class Entry: NSObject, SCStreamOutput, SCStreamDelegate, @unchecked Sendable {
        let windowId: CGWindowID
        let width: Int
        let height: Int
        let sampleQueue: DispatchQueue
        var stream: SCStream?

        private let stateLock = NSLock()
        private var latestFrame: StreamedFrame?
        private var waiters: [(minUptime: TimeInterval, sem: DispatchSemaphore)] = []
        private var stopped = false
        var lastAccessedAt: TimeInterval = ProcessInfo.processInfo.systemUptime
        private let onDidStop: (CGWindowID) -> Void

        init(windowId: CGWindowID, width: Int, height: Int, onDidStop: @escaping (CGWindowID) -> Void) {
            self.windowId = windowId
            self.width = width
            self.height = height
            self.sampleQueue = DispatchQueue(label: "terminalx.cu.scstream.\(windowId)", qos: .userInteractive)
            self.onDidStop = onDidStop
            super.init()
        }

        var isStopped: Bool {
            stateLock.lock()
            defer { stateLock.unlock() }
            return stopped
        }

        func touch() {
            stateLock.lock()
            lastAccessedAt = ProcessInfo.processInfo.systemUptime
            stateLock.unlock()
        }

        func currentLastAccessedAt() -> TimeInterval {
            stateLock.lock()
            defer { stateLock.unlock() }
            return lastAccessedAt
        }

        func latest(minFreshUptime: TimeInterval?, waitTimeoutSeconds: TimeInterval) -> StreamedFrame? {
            stateLock.lock()
            lastAccessedAt = ProcessInfo.processInfo.systemUptime
            if stopped {
                stateLock.unlock()
                return nil
            }
            if let existing = latestFrame {
                if let minFreshUptime, existing.receivedAt < minFreshUptime {
                    let sem = DispatchSemaphore(value: 0)
                    waiters.append((minUptime: minFreshUptime, sem: sem))
                    stateLock.unlock()
                    _ = sem.wait(timeout: .now() + waitTimeoutSeconds)
                    stateLock.lock()
                    let refreshed = latestFrame
                    stateLock.unlock()
                    return refreshed
                }
                stateLock.unlock()
                return existing
            }
            let sem = DispatchSemaphore(value: 0)
            waiters.append((minUptime: 0, sem: sem))
            stateLock.unlock()
            _ = sem.wait(timeout: .now() + waitTimeoutSeconds)
            stateLock.lock()
            let frame = latestFrame
            stateLock.unlock()
            return frame
        }

        func stop() {
            stateLock.lock()
            if stopped {
                stateLock.unlock()
                return
            }
            stopped = true
            let streamToStop = stream
            stream = nil
            let pending = waiters
            waiters.removeAll()
            stateLock.unlock()
            for waiter in pending {
                waiter.sem.signal()
            }
            if let streamToStop {
                let boxed = UncheckedSendableBox(value: streamToStop)
                Task.detached {
                    try? await boxed.value.stopCapture()
                }
            }
        }

        func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
            guard type == .screen,
                  let pixelBuffer = CMSampleBufferGetImageBuffer(sampleBuffer)
            else {
                return
            }
            CVPixelBufferLockBaseAddress(pixelBuffer, .readOnly)
            let width = CVPixelBufferGetWidth(pixelBuffer)
            let height = CVPixelBufferGetHeight(pixelBuffer)
            let bytesPerRow = CVPixelBufferGetBytesPerRow(pixelBuffer)
            guard let baseAddress = CVPixelBufferGetBaseAddress(pixelBuffer) else {
                CVPixelBufferUnlockBaseAddress(pixelBuffer, .readOnly)
                return
            }
            let byteCount = height * bytesPerRow
            let hashValue = FrameCaptureCodec.fnv1a64(
                pixels: UnsafeRawBufferPointer(start: baseAddress, count: byteCount),
                width: width,
                height: height,
                bytesPerRow: bytesPerRow,
                bytesPerPixel: 4
            )
            let hashString = FrameCaptureCodec.formatHash(hashValue)
            let pixelData = Data(bytes: baseAddress, count: byteCount)
            CVPixelBufferUnlockBaseAddress(pixelBuffer, .readOnly)

            guard let provider = CGDataProvider(data: pixelData as CFData) else { return }
            let bitmapInfo = CGBitmapInfo(
                rawValue: CGImageAlphaInfo.noneSkipFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue
            )
            guard let cgImage = CGImage(
                width: width,
                height: height,
                bitsPerComponent: 8,
                bitsPerPixel: 32,
                bytesPerRow: bytesPerRow,
                space: CGColorSpaceCreateDeviceRGB(),
                bitmapInfo: bitmapInfo,
                provider: provider,
                decode: nil,
                shouldInterpolate: false,
                intent: .defaultIntent
            ) else {
                return
            }
            let now = ProcessInfo.processInfo.systemUptime
            let frame = StreamedFrame(image: cgImage, frameHash: hashString, receivedAt: now)
            var satisfied: [DispatchSemaphore] = []
            stateLock.lock()
            latestFrame = frame
            if !waiters.isEmpty {
                var remaining: [(minUptime: TimeInterval, sem: DispatchSemaphore)] = []
                for waiter in waiters {
                    if now >= waiter.minUptime {
                        satisfied.append(waiter.sem)
                    } else {
                        remaining.append(waiter)
                    }
                }
                waiters = remaining
            }
            stateLock.unlock()
            for sem in satisfied {
                sem.signal()
            }
        }

        func stream(_ stream: SCStream, didStopWithError error: Error) {
            stateLock.lock()
            stopped = true
            self.stream = nil
            let pending = waiters
            waiters.removeAll()
            stateLock.unlock()
            for waiter in pending {
                waiter.sem.signal()
            }
            onDidStop(windowId)
        }
    }

    static let shared = ScreenCaptureStreamPool()
    private static let idleTtlSeconds: TimeInterval = 8.0
    private static let permissionCacheTtlSeconds: TimeInterval = 2.0
    private static let maxStreams = 4
    private static let firstFrameTimeoutSeconds: TimeInterval = 1.5
    private static let postActionFreshWaitSeconds: TimeInterval = 0.04

    private let lock = NSLock()
    private var entries: [CGWindowID: Entry] = [:]
    private var lastPermissionVerifiedAt: TimeInterval?
    private var sweepTimer: DispatchSourceTimer?

    func hasRecentlyVerifiedPermission() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        guard let verifiedAt = lastPermissionVerifiedAt else { return false }
        return ProcessInfo.processInfo.systemUptime - verifiedAt < Self.permissionCacheTtlSeconds
    }

    func notePermissionVerified() {
        lock.lock()
        lastPermissionVerifiedAt = ProcessInfo.processInfo.systemUptime
        lock.unlock()
    }

    func captureFrame(
        windowId: CGWindowID,
        bounds: CGRect,
        backingScale: CGFloat,
        maxEdge: Double,
        minFreshUptime: TimeInterval?
    ) -> StreamedFrame? {
        let nativeWidth = max(1, Int((bounds.width * backingScale).rounded(.up)))
        let nativeHeight = max(1, Int((bounds.height * backingScale).rounded(.up)))
        let initialScale = ScreenshotScalePolicy.initialScale(
            width: nativeWidth,
            height: nativeHeight,
            maxEdge: maxEdge
        )
        let targetDims = ScreenshotScalePolicy.scaledDimensions(
            originalWidth: nativeWidth,
            originalHeight: nativeHeight,
            scale: initialScale
        )

        var existing: Entry?
        var evicted: Entry?
        lock.lock()
        if let entry = entries[windowId] {
            if !entry.isStopped && entry.width == targetDims.width && entry.height == targetDims.height {
                existing = entry
            } else {
                entries.removeValue(forKey: windowId)
                evicted = entry
            }
        }
        lock.unlock()
        evicted?.stop()

        if let existing {
            let waitTimeout = minFreshUptime != nil ? Self.postActionFreshWaitSeconds : Self.firstFrameTimeoutSeconds
            if let frame = existing.latest(minFreshUptime: minFreshUptime, waitTimeoutSeconds: waitTimeout) {
                return frame
            }
            invalidate(windowId)
        }

        guard let entry = startStream(windowId: windowId, width: targetDims.width, height: targetDims.height) else {
            return nil
        }
        if let frame = entry.latest(minFreshUptime: nil, waitTimeoutSeconds: Self.firstFrameTimeoutSeconds) {
            return frame
        }
        invalidate(windowId)
        return nil
    }

    func invalidate(_ windowId: CGWindowID) {
        lock.lock()
        let removed = entries.removeValue(forKey: windowId)
        lock.unlock()
        removed?.stop()
    }

    func stopAll() {
        lock.lock()
        let allEntries = Array(entries.values)
        entries.removeAll()
        sweepTimer?.cancel()
        sweepTimer = nil
        lock.unlock()
        for entry in allEntries {
            entry.stop()
        }
    }

    private func startStream(windowId: CGWindowID, width: Int, height: Int) -> Entry? {
        let filter: SCContentFilter? = try? BlockingAsync.run(timeout: 2.0) {
            if let cached = ScreenCaptureFilterCache.shared.filter(for: windowId) {
                return cached
            }
            let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true)
            guard let window = content.windows.first(where: { $0.windowID == windowId }) else {
                return nil
            }
            let fresh = SCContentFilter(desktopIndependentWindow: window)
            ScreenCaptureFilterCache.shared.store(fresh, for: windowId)
            return fresh
        }
        guard let filter else { return nil }

        let configuration = SCStreamConfiguration()
        configuration.width = size_t(width)
        configuration.height = size_t(height)
        configuration.scalesToFit = true
        configuration.preservesAspectRatio = true
        configuration.showsCursor = false
        configuration.ignoreShadowsSingleWindow = true
        configuration.ignoreGlobalClipSingleWindow = true
        configuration.pixelFormat = kCVPixelFormatType_32BGRA
        configuration.minimumFrameInterval = CMTime(value: 1, timescale: 30)
        configuration.queueDepth = 2

        let entry = Entry(windowId: windowId, width: width, height: height) { [weak self] stoppedWindowId in
            self?.removeStoppedEntry(windowId: stoppedWindowId)
        }
        let stream = SCStream(filter: filter, configuration: configuration, delegate: entry)
        do {
            try stream.addStreamOutput(entry, type: .screen, sampleHandlerQueue: entry.sampleQueue)
        } catch {
            return nil
        }
        entry.stream = stream

        let boxedStream = UncheckedSendableBox(value: stream)
        let started: Bool = (try? BlockingAsync.run(timeout: 2.0) {
            try await boxedStream.value.startCapture()
            return true
        }) ?? false
        guard started else {
            ScreenCaptureFilterCache.shared.invalidate(windowId)
            entry.stop()
            return nil
        }

        var toStop: [Entry] = []
        lock.lock()
        let now = ProcessInfo.processInfo.systemUptime
        for (id, candidate) in entries where now - candidate.currentLastAccessedAt() >= Self.idleTtlSeconds || candidate.isStopped {
            entries.removeValue(forKey: id)
            toStop.append(candidate)
        }
        while entries.count >= Self.maxStreams,
              let oldest = entries.min(by: { $0.value.currentLastAccessedAt() < $1.value.currentLastAccessedAt() }) {
            entries.removeValue(forKey: oldest.key)
            toStop.append(oldest.value)
        }
        entries[windowId] = entry
        ensureSweepTimerLocked()
        lock.unlock()
        for old in toStop {
            old.stop()
        }
        return entry
    }

    private func removeStoppedEntry(windowId: CGWindowID) {
        lock.lock()
        if let entry = entries[windowId], entry.isStopped {
            entries.removeValue(forKey: windowId)
        }
        lock.unlock()
    }

    private func ensureSweepTimerLocked() {
        guard sweepTimer == nil else { return }
        let timer = DispatchSource.makeTimerSource(queue: DispatchQueue.global(qos: .utility))
        timer.schedule(deadline: .now() + 3.0, repeating: 3.0)
        timer.setEventHandler { [weak self] in
            self?.sweepIdleStreams()
        }
        sweepTimer = timer
        timer.resume()
    }

    private func sweepIdleStreams() {
        let now = ProcessInfo.processInfo.systemUptime
        var expired: [Entry] = []
        lock.lock()
        for (id, entry) in entries where now - entry.currentLastAccessedAt() >= Self.idleTtlSeconds || entry.isStopped {
            entries.removeValue(forKey: id)
            expired.append(entry)
        }
        if entries.isEmpty {
            sweepTimer?.cancel()
            sweepTimer = nil
        }
        lock.unlock()
        for entry in expired {
            entry.stop()
        }
    }
}

private struct CompletedScreenshot: @unchecked Sendable {
    let payload: ScreenshotPayload?
    let engine: String?
}

private final class AsyncScreenshotCapture: @unchecked Sendable {
    private let group = DispatchGroup()
    private var result: CompletedScreenshot?

    static func start(
        windowId: CGWindowID,
        bounds: CGRect,
        backingScale: CGFloat
    ) -> AsyncScreenshotCapture {
        let capture = AsyncScreenshotCapture()
        capture.group.enter()
        DispatchQueue.global(qos: .userInitiated).async {
            defer { capture.group.leave() }
            autoreleasepool {
                guard let image = WindowCapture.captureImage(
                    windowId: windowId,
                    bounds: bounds,
                    backingScale: backingScale
                ) else {
                    capture.result = CompletedScreenshot(payload: nil, engine: nil)
                    return
                }
                let payload = WindowCapture.encodeScreenshotPayload(image: image.image, bounds: bounds)
                capture.result = CompletedScreenshot(payload: payload, engine: image.engine)
            }
        }
        return capture
    }

    func wait() -> CompletedScreenshot? {
        group.wait()
        return result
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
        guard let image else { return nil }
        return Self.encodeScreenshotPayload(image: image.image, bounds: bounds)
    }

    static func encodeScreenshotPayload(image: CGImage, bounds: CGRect) -> ScreenshotPayload? {
        guard let bounded = boundedPngData(image) else { return nil }
        return ScreenshotPayload(
            data: bounded.data.base64EncodedString(),
            width: bounded.width,
            height: bounded.height,
            scale: Double(bounded.width) / max(Double(bounds.width), 1)
        )
    }

    static func captureImage(
        windowId: CGWindowID,
        bounds: CGRect,
        backingScale: CGFloat? = nil,
        maxEdge: Double = ScreenshotScalePolicy.maxInitialEdge,
        preferScreenCaptureKit: Bool = false
    ) -> CapturedImage? {
        let scale = backingScale ?? backingScaleFactor(for: bounds)
        if (preferScreenCaptureKit || ProcessInfo.processInfo.environment["TERMINALX_COMPUTER_USE_SCK_SCREENSHOTS"] == "1"),
           let image = captureImageWithScreenCaptureKit(
               windowId: windowId,
               bounds: bounds,
               backingScale: scale,
               maxEdge: maxEdge
           ) {
            return CapturedImage(image: image, engine: "screenCaptureKit")
        }
        if let image = CGWindowListCreateImage(.null, [.optionIncludingWindow], windowId, [.boundsIgnoreFraming, .bestResolution]) {
            return CapturedImage(image: image, engine: "cgWindowList")
        }
        return nil
    }

    private static func captureImageWithScreenCaptureKit(
        windowId: CGWindowID,
        bounds: CGRect,
        backingScale: CGFloat,
        maxEdge: Double = ScreenshotScalePolicy.maxInitialEdge
    ) -> CGImage? {
        let nativeWidth = max(1, Int((bounds.width * backingScale).rounded(.up)))
        let nativeHeight = max(1, Int((bounds.height * backingScale).rounded(.up)))
        let initialScale = ScreenshotScalePolicy.initialScale(
            width: nativeWidth,
            height: nativeHeight,
            maxEdge: maxEdge
        )
        let targetDims = ScreenshotScalePolicy.scaledDimensions(
            originalWidth: nativeWidth,
            originalHeight: nativeHeight,
            scale: initialScale
        )
        return try? BlockingAsync.run(timeout: 3) {
            let configuration = SCStreamConfiguration()
            // Ask ScreenCaptureKit to scale directly on the GPU to maxEdge <= 1280
            // so CPU never allocates/downscales a 4K/2x Retina full-res bitmap.
            configuration.width = size_t(targetDims.width)
            configuration.height = size_t(targetDims.height)
            configuration.scalesToFit = true
            configuration.preservesAspectRatio = true
            configuration.showsCursor = false
            configuration.ignoreShadowsSingleWindow = true
            configuration.ignoreGlobalClipSingleWindow = true

            if let cachedFilter = ScreenCaptureFilterCache.shared.filter(for: windowId) {
                if let image = try? await SCScreenshotManager.captureImage(
                    contentFilter: cachedFilter,
                    configuration: configuration
                ) {
                    return image
                }
                ScreenCaptureFilterCache.shared.invalidate(windowId)
            }

            let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true)
            guard let window = content.windows.first(where: { $0.windowID == windowId }) else {
                return nil
            }
            let filter = SCContentFilter(desktopIndependentWindow: window)
            ScreenCaptureFilterCache.shared.store(filter, for: windowId)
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

private func encodePngData(_ image: CGImage) -> Data? {
    let data = NSMutableData()
    guard let destination = CGImageDestinationCreateWithData(data as CFMutableData, "public.png" as CFString, 1, nil) else {
        return nil
    }
    CGImageDestinationAddImage(destination, image, nil)
    guard CGImageDestinationFinalize(destination) else {
        return nil
    }
    return data as Data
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
            guard let data = encodePngData(image) else { return nil }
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
    guard let data = encodePngData(resized) else {
        return nil
    }
    return BoundedPNG(data: data, width: width, height: height)
}

private enum Input {
    static func click(
        at point: CGPoint,
        button: MouseButtonSelection,
        count: Int,
        modifiers: [KeyModifier],
        targetWindow: Snapshot,
        fastPath: Bool = false,
        pause: (UInt32) -> Void = { _ = usleep($0) }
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
                fastPath: fastPath,
                currentObservation: {
                    currentSyntheticClickRecipient(snapshot: targetWindow, point: point)
                },
                makeEvent: { step in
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
                    event.flags = flags
                    let clickState = SyntheticMouseClickDelivery.clickState(for: step)
                    if clickState > 0 {
                        event.setIntegerValueField(.mouseEventClickState, value: clickState)
                    }
                    return event
                },
                post: { $0.post(tap: .cghidEventTap) },
                pause: pause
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
        event.location = point
        event.postToPid(pid)
    }

    static func move(to point: CGPoint, modifiers: [KeyModifier]) throws {
        guard let source = CGEventSource(stateID: .combinedSessionState) else {
            throw ProviderError.coded("accessibility_error", "failed to create event source")
        }
        let flags = modifiers.reduce(into: CGEventFlags()) { result, modifier in
            result.insert(modifier.flag)
        }
        guard let event = CGEvent(
            mouseEventSource: source,
            mouseType: .mouseMoved,
            mouseCursorPosition: point,
            mouseButton: .left
        ) else {
            throw ProviderError.coded("accessibility_error", "failed to create mouse move event")
        }
        event.flags = flags
        event.post(tap: .cghidEventTap)
    }

    static func drag(pid: pid_t, from start: CGPoint, to end: CGPoint, steps: Int = 10) throws {
        guard let source = CGEventSource(stateID: .combinedSessionState) else {
            throw ProviderError.coded("accessibility_error", "failed to create event source")
        }
        let stepCount = max(1, steps)
        try mouse(.mouseMoved, source: source, point: start, button: .left, pid: pid)
        try mouse(.leftMouseDown, source: source, point: start, button: .left, pid: pid)
        for step in 1...stepCount {
            let progress = CGFloat(step) / CGFloat(stepCount)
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

    static func typeText(_ text: String, pid: pid_t, fence: () throws -> Void) throws {
        var throttle = KeyboardInputSafety.TypingFenceThrottle()
        for unit in text.utf16 {
            if throttle.shouldCheckFence(now: ProcessInfo.processInfo.systemUptime) {
                try fence()
            }
            var char = unit
            guard let down = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: true),
                  let up = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: false)
            else {
                throw ProviderError.coded("accessibility_error", "failed to create keyboard event")
            }
            down.keyboardSetUnicodeString(stringLength: 1, unicodeString: &char)
            up.keyboardSetUnicodeString(stringLength: 1, unicodeString: &char)
            down.post(tap: .cghidEventTap)
            up.post(tap: .cghidEventTap)
        }
    }

    static func pressKey(_ key: String, pid: pid_t, fence: () throws -> Void) throws {
        let parsed = try KeyMap.parse(key)
        try fence()
        var flags = CGEventFlags()
        var pressedModifiers: [KeyModifier] = []
        defer {
            for modifier in pressedModifiers.reversed() {
                flags.remove(modifier.flag)
                try? keyEvent(modifier.keyCode, down: false, flags: flags, pid: pid)
            }
        }
        for modifier in parsed.modifiers {
            flags.insert(modifier.flag)
            try keyEvent(modifier.keyCode, down: true, flags: flags, pid: pid)
            pressedModifiers.append(modifier)
        }
        // Why: holding the modifiers took time; look once more before the key
        // that makes the chord act.
        try fence()
        try keyEvent(parsed.keyCode, down: true, flags: flags, pid: pid)
        try keyEvent(parsed.keyCode, down: false, flags: flags, pid: pid)
    }

    static func pasteText(_ text: String, pid: pid_t, fence: () throws -> Void) throws {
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
        try pressKey("cmd+v", pid: pid, fence: fence)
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
        event.flags = flags
        event.postToPid(pid)
    }

    private static func keyEvent(_ keyCode: CGKeyCode, down: Bool, flags: CGEventFlags, pid: pid_t) throws {
        guard let event = CGEvent(keyboardEventSource: nil, virtualKey: keyCode, keyDown: down) else {
            throw ProviderError.coded("accessibility_error", "failed to create key event")
        }
        event.flags = flags
        event.post(tap: .cghidEventTap)
    }
}

private func stringFromBatchValue(_ value: AnyObject) -> String? {
    guard !isAXErrorValue(value), CFGetTypeID(value) == CFStringGetTypeID() else {
        return nil
    }
    return value as? String
}

private func isSensitiveElement(_ element: AXUIElement, maxAncestorDepth: Int = 16) -> Bool {
    var current: AXUIElement? = element
    for depth in 0...maxAncestorDepth {
        guard let node = current else { break }
        var valuesRef: CFArray?
        let role: String
        let subrole: String?
        let title: String?
        let description: String?
        let placeholder: String?
        let identifier: String?
        let parent: AXUIElement?

        if AXUIElementCopyMultipleAttributeValues(node, AXBatchAttributes.sensitiveCheck.value, [], &valuesRef) == .success,
           let values = valuesRef as? [AnyObject],
           values.count == 9 {
            role = stringFromBatchValue(values[0]) ?? ""
            subrole = stringFromBatchValue(values[1])
            title = stringFromBatchValue(values[2])
            description = stringFromBatchValue(values[3])
            placeholder = stringFromBatchValue(values[4]) ?? stringFromBatchValue(values[5])
            identifier = stringFromBatchValue(values[6]) ?? stringFromBatchValue(values[7])
            let rawParent = values[8]
            if !isAXErrorValue(rawParent), CFGetTypeID(rawParent) == AXUIElementGetTypeID() {
                parent = unsafeDowncast(rawParent, to: AXUIElement.self)
            } else {
                parent = nil
            }
        } else {
            role = rawStringAttribute(node, kAXRoleAttribute as String) ?? ""
            subrole = rawStringAttribute(node, kAXSubroleAttribute as String)
            title = rawStringAttribute(node, kAXTitleAttribute as String)
            description = rawStringAttribute(node, kAXDescriptionAttribute as String)
            placeholder = rawStringAttribute(node, "AXPlaceholderValue")
                ?? rawStringAttribute(node, "AXPlaceholder")
            identifier = rawStringAttribute(node, kAXIdentifierAttribute as String)
                ?? rawStringAttribute(node, "AXDOMIdentifier")
            if let parentValue = rawAttributeValue(node, kAXParentAttribute as String),
               CFGetTypeID(parentValue) == AXUIElementGetTypeID() {
                parent = unsafeDowncast(parentValue, to: AXUIElement.self)
            } else {
                parent = nil
            }
        }
        if depth > 0 && SensitiveFieldRedaction.topLevelAncestorRoles.contains(role) {
            break
        }
        if SensitiveFieldRedaction.isSensitiveMetadata(
            role: role,
            subrole: subrole,
            title: title,
            description: description,
            placeholder: placeholder,
            identifier: identifier
        ) {
            return true
        }
        current = parent
    }
    return false
}

private enum TextInput {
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
            isSensitive: false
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
            isSensitive: false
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
        let parts = spec.split(separator: "+").map {
            String($0).trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        }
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
        "3": 20, "4": 21, "6": 22, "5": 23, "=": 24, "equal": 24, "plus": 24, "9": 25,
        "7": 26, "-": 27, "minus": 27, "8": 28, "0": 29, "]": 30, "o": 31, "u": 32,
        "[": 33, "i": 34, "p": 35, "return": 36, "enter": 36, "l": 37, "j": 38, "'": 39,
        "k": 40, ";": 41, "\\": 42, ",": 43, "/": 44, "n": 45, "m": 46, ".": 47,
        "tab": 48, "space": 49, "spacebar": 49, "`": 50, "backspace": 51, "back_space": 51,
        "delete": 51, "del": 51, "escape": 53, "esc": 53, "left": 123, "arrowleft": 123,
        "right": 124, "arrowright": 124, "down": 125, "arrowdown": 125, "up": 126,
        "arrowup": 126, "insert": 114, "home": 115, "pageup": 116, "page_up": 116,
        "pgup": 116, "forwarddelete": 117, "forward_delete": 117, "end": 119,
        "pagedown": 121, "page_down": 121, "pgdn": 121, "f1": 122, "f2": 120, "f3": 99,
        "f4": 118, "f5": 96, "f6": 97, "f7": 98, "f8": 100, "f9": 101, "f10": 109,
        "f11": 103, "f12": 111,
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
    }

    func start() {
        Thread.detachNewThread { [weak self] in
            self?.acceptLoop()
        }
    }

    func stop() {
        isStopped = true
        ScreenCaptureStreamPool.shared.stopAll()
        provider.hideIndicator()
        if socketFd >= 0 {
            close(socketFd)
            socketFd = -1
        }
        // Why: the parent owns the private temp directory cleanup; the helper
        // must not unlink arbitrary caller-supplied paths on shutdown.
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
        defer {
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
                writeJSON(response, to: fd)
                return .next
            }
            if loopAction == .close {
                return
            }
        }
    }

    private func disconnectSession(_ connectionID: AgentSessionConnectionID) {
        sessionLock.lock()
        let shouldTerminate = sessionOwnership.disconnect(connectionID)
        sessionLock.unlock()
        if shouldTerminate {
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
        ScreenCaptureStreamPool.shared.stopAll()
        provider.hideIndicator()
        DispatchQueue.main.async {
            NSApp.terminate(nil)
        }
        return ["id": request.id, "ok": true, "result": ["ok": true]]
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
} else if arguments.first == "show-indicator" || arguments.first == "--show-indicator" {
    MainActor.assumeIsolated {
        runTargetIndicatorOverlay(arguments: Array(arguments.dropFirst()))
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
