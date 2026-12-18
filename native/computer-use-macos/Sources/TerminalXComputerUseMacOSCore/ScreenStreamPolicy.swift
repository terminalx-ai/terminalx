import Foundation

/// Capture scope for the continuous `SCStream` screen capture pipeline.
public enum ScreenStreamCaptureScope: String, CaseIterable, Equatable, Sendable {
    /// Privacy default: capture only the active / targeted application window.
    case activeWindow = "activeWindow"
    /// Full display capture with TerminalX / HUD / overlay windows excluded.
    case display = "display"

    public static func parse(_ raw: String?) -> ScreenStreamCaptureScope? {
        guard let raw else { return nil }
        switch raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "activewindow", "active_window", "active-window", "window":
            return .activeWindow
        case "display", "fulldisplay", "full_display", "full-display", "screen":
            return .display
        default:
            return nil
        }
    }
}

/// Immutable configuration for `ScreenStreamController`, `AdaptiveFramePacer`,
/// `FrameDiffGate`, and `StreamFrameRingBuffer`.
public struct ScreenStreamConfiguration: Equatable, Sendable {
    public static let defaultIdleFps: Double = 1.0
    public static let defaultActiveFps: Double = 4.0
    public static let defaultActiveCooldownMs: Int64 = 1_500
    public static let defaultMaxLongEdge: Int = 1_280
    public static let defaultJpegQuality: Double = 0.8
    public static let defaultRingBufferCapacity: Int = 8
    public static let defaultDiffThreshold: Double = 0.015
    public static let defaultHammingThreshold: Int = 2

    public let scope: ScreenStreamCaptureScope
    public let idleFps: Double
    public let activeFps: Double
    public let activeCooldownMs: Int64
    public let maxLongEdge: Int
    public let jpegQuality: Double
    public let ringBufferCapacity: Int
    public let diffThreshold: Double
    public let hammingThreshold: Int
    public let maxStaticSkipMs: Int64?

    public init(
        scope: ScreenStreamCaptureScope = .activeWindow,
        idleFps: Double = defaultIdleFps,
        activeFps: Double = defaultActiveFps,
        activeCooldownMs: Int64 = defaultActiveCooldownMs,
        maxLongEdge: Int = defaultMaxLongEdge,
        jpegQuality: Double = defaultJpegQuality,
        ringBufferCapacity: Int = defaultRingBufferCapacity,
        diffThreshold: Double = defaultDiffThreshold,
        hammingThreshold: Int = defaultHammingThreshold,
        maxStaticSkipMs: Int64? = nil
    ) {
        self.scope = scope
        let clampedIdle = Self.clamp(idleFps, min: 0.2, max: 30.0, fallback: Self.defaultIdleFps)
        let clampedActive = Self.clamp(activeFps, min: clampedIdle, max: 30.0, fallback: max(clampedIdle, Self.defaultActiveFps))
        self.idleFps = clampedIdle
        self.activeFps = clampedActive
        self.activeCooldownMs = max(0, activeCooldownMs)
        self.maxLongEdge = max(64, min(4_096, maxLongEdge))
        self.jpegQuality = Self.clamp(jpegQuality, min: 0.1, max: 1.0, fallback: Self.defaultJpegQuality)
        self.ringBufferCapacity = max(1, min(64, ringBufferCapacity))
        self.diffThreshold = Self.clamp(diffThreshold, min: 0.0, max: 1.0, fallback: Self.defaultDiffThreshold)
        self.hammingThreshold = max(0, min(64, hammingThreshold))
        self.maxStaticSkipMs = maxStaticSkipMs.map { max(1, $0) }
    }

    private static func clamp(_ value: Double, min lower: Double, max upper: Double, fallback: Double) -> Double {
        guard value.isFinite else { return fallback }
        return Swift.min(upper, Swift.max(lower, value))
    }
}

/// Pure sizing & capture-exclusion rules for continuous `SCStream` capture.
public enum ScreenStreamPolicy {
    public static let defaultMaxLongEdge: Int = ScreenStreamConfiguration.defaultMaxLongEdge

    /// Window title / label fragments identifying TerminalX overlay and HUD surfaces
    /// that must always be excluded from `SCContentFilter`.
    public static let excludedWindowTitleFragments: [String] = [
        "computer-overlay",
        "computer-hud",
        "terminalx overlay",
        "terminalx hud",
        "dive bar",
    ]

    /// Bundle ID prefixes identifying TerminalX apps whose HUD/overlay windows
    /// should be excluded from display capture.
    public static let excludedBundleIdPrefixes: [String] = [
        "com.terminalx.",
    ]

    /// Owner names identifying TerminalX and its computer-use helper.
    public static let excludedOwnerNameFragments: [String] = [
        "terminalx",
        "terminal-x",
        "terminal x",
        "raccoon",
    ]

    /// Computes aspect-preserving downscaled pixel dimensions capped at `maxLongEdge`.
    /// Never upscales images whose longest edge is already `<= maxLongEdge`.
    public static func targetDimensions(
        sourceWidth: Int,
        sourceHeight: Int,
        maxLongEdge: Int = defaultMaxLongEdge
    ) -> (width: Int, height: Int) {
        let clampedMax = max(1, maxLongEdge)
        guard sourceWidth > 0, sourceHeight > 0 else {
            return (1, 1)
        }
        let longest = max(sourceWidth, sourceHeight)
        if longest <= clampedMax {
            return (sourceWidth, sourceHeight)
        }
        let scale = Double(clampedMax) / Double(longest)
        let scaledWidth = min(clampedMax, max(1, Int((Double(sourceWidth) * scale).rounded())))
        let scaledHeight = min(clampedMax, max(1, Int((Double(sourceHeight) * scale).rounded())))
        return (scaledWidth, scaledHeight)
    }

    /// Returns `true` when an `SCWindow` must be excluded from `SCContentFilter`
    /// to prevent capturing TerminalX's own HUD/overlay windows, the helper
    /// process itself, or blocked password managers.
    public static func shouldExcludeWindow(
        ownerPid: Int32?,
        ownerBundleId: String?,
        ownerName: String?,
        windowTitle: String?,
        helperOwnerPid: Int32?,
        helperPid: Int32
    ) -> Bool {
        if let ownerPid {
            if ownerPid == helperPid {
                return true
            }
            if let helperOwnerPid, ownerPid == helperOwnerPid {
                return true
            }
        }
        if let bundle = ownerBundleId?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
           !bundle.isEmpty {
            if bundle == OwnAppProtection.releaseAppBundleId ||
                OwnAppProtection.isBlockedBundleId(bundle) ||
                excludedBundleIdPrefixes.contains(where: { bundle.hasPrefix($0) }) {
                return true
            }
        }
        if let title = windowTitle?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
           !title.isEmpty,
           excludedWindowTitleFragments.contains(where: { title.contains($0) }) {
            return true
        }
        if let name = ownerName?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
           !name.isEmpty,
           excludedOwnerNameFragments.contains(where: { name.contains($0) }) {
            return true
        }
        return false
    }
}

/// Adaptive FPS pacer transitioning smoothly between `idleFps` (default 1 FPS)
/// and `activeFps` (default 4 FPS, 3–5 FPS range) during motion or actions.
public struct AdaptiveFramePacer: Sendable {
    public let idleFps: Double
    public let activeFps: Double
    public let activeCooldownMs: Int64

    private var lastEmittedTimestampMs: Int64?
    private var lastMotionTimestampMs: Int64?

    public init(
        idleFps: Double = ScreenStreamConfiguration.defaultIdleFps,
        activeFps: Double = ScreenStreamConfiguration.defaultActiveFps,
        activeCooldownMs: Int64 = ScreenStreamConfiguration.defaultActiveCooldownMs
    ) {
        let clampedIdle = idleFps.isFinite ? max(0.2, min(30.0, idleFps)) : ScreenStreamConfiguration.defaultIdleFps
        let clampedActive = activeFps.isFinite ? max(clampedIdle, min(30.0, activeFps)) : max(clampedIdle, ScreenStreamConfiguration.defaultActiveFps)
        self.idleFps = clampedIdle
        self.activeFps = clampedActive
        self.activeCooldownMs = max(0, activeCooldownMs)
    }

    public init(configuration: ScreenStreamConfiguration) {
        self.init(
            idleFps: configuration.idleFps,
            activeFps: configuration.activeFps,
            activeCooldownMs: configuration.activeCooldownMs
        )
    }

    public func isActive(at timestampMs: Int64) -> Bool {
        guard let lastMotionTimestampMs else { return false }
        let elapsed = timestampMs - lastMotionTimestampMs
        return elapsed >= 0 && elapsed <= activeCooldownMs
    }

    public func currentTargetFps(at timestampMs: Int64) -> Double {
        isActive(at: timestampMs) ? activeFps : idleFps
    }

    public func minIntervalMs(at timestampMs: Int64) -> Int64 {
        let fps = max(0.1, currentTargetFps(at: timestampMs))
        return max(1, Int64((1_000.0 / fps).rounded()))
    }

    public func shouldAcceptFrame(at timestampMs: Int64) -> Bool {
        guard let lastEmittedTimestampMs else { return true }
        let elapsed = timestampMs - lastEmittedTimestampMs
        if elapsed < 0 {
            return false
        }
        return elapsed >= minIntervalMs(at: timestampMs)
    }

    public mutating func recordEmittedFrame(at timestampMs: Int64, hadMotion: Bool) {
        lastEmittedTimestampMs = timestampMs
        if hadMotion {
            lastMotionTimestampMs = timestampMs
        }
    }

    /// Ramps immediately into active FPS (e.g., right after an action executes).
    public mutating func signalActivity(at timestampMs: Int64) {
        lastMotionTimestampMs = timestampMs
    }

    public mutating func reset() {
        lastEmittedTimestampMs = nil
        lastMotionTimestampMs = nil
    }
}

/// Compact grayscale thumbnail used by `FrameDiffGate` for fast pixel-diff and
/// 64-bit perceptual thumbnail hash comparisons.
public struct FrameThumbnail: Equatable, Sendable {
    public let width: Int
    public let height: Int
    public let luma: [UInt8]

    public init(width: Int, height: Int, luma: [UInt8]) {
        self.width = max(0, width)
        self.height = max(0, height)
        self.luma = luma
    }

    /// Computes a 64-bit average-luma perceptual hash over an 8×8 grid sampled
    /// from the thumbnail.
    public func averageHash64() -> UInt64 {
        guard width > 0, height > 0, luma.count >= width * height else {
            return 0
        }
        var samples = [UInt32](repeating: 0, count: 64)
        var sum: UInt32 = 0
        for row in 0..<8 {
            let srcY = min(height - 1, (row * height) / 8)
            let rowOffset = srcY * width
            for col in 0..<8 {
                let srcX = min(width - 1, (col * width) / 8)
                let val = UInt32(luma[rowOffset + srcX])
                samples[row * 8 + col] = val
                sum += val
            }
        }
        let mean = sum / 64
        var hash: UInt64 = 0
        for index in 0..<64 {
            if samples[index] >= mean {
                hash |= (UInt64(1) << UInt64(index))
            }
        }
        return hash
    }

    public static func hammingDistance(_ lhs: UInt64, _ rhs: UInt64) -> Int {
        (lhs ^ rhs).nonzeroBitCount
    }

    /// Normalized mean absolute pixel difference in `[0.0, 1.0]`.
    public static func normalizedPixelDiff(_ lhs: FrameThumbnail, _ rhs: FrameThumbnail) -> Double {
        guard lhs.width == rhs.width,
              lhs.height == rhs.height,
              lhs.luma.count == rhs.luma.count
        else {
            return 1.0
        }
        guard !lhs.luma.isEmpty else { return 0.0 }
        var totalDiff: Int = 0
        for index in 0..<lhs.luma.count {
            totalDiff += abs(Int(lhs.luma[index]) - Int(rhs.luma[index]))
        }
        return Double(totalDiff) / (Double(lhs.luma.count) * 255.0)
    }
}

/// Gates continuous stream frames using normalized pixel-diff and 64-bit
/// thumbnail perceptual hash distance so static frames are dropped before
/// expensive JPEG encoding or downstream model streaming.
public struct FrameDiffGate: Sendable {
    public enum AcceptReason: String, Equatable, Sendable {
        case initialFrame = "initial_frame"
        case motionDetected = "motion_detected"
        case keyframeRefresh = "keyframe_refresh"
    }

    public enum Decision: Equatable, Sendable {
        case accept(diffScore: Double, hashDistance: Int, hash: UInt64, reason: AcceptReason)
        case drop(diffScore: Double, hashDistance: Int, hash: UInt64)
    }

    public let diffThreshold: Double
    public let hammingThreshold: Int
    public let maxStaticSkipMs: Int64?

    private var lastAcceptedThumbnail: FrameThumbnail?
    private var lastAcceptedHash: UInt64?
    private var lastAcceptedTimestampMs: Int64?

    public init(
        diffThreshold: Double = ScreenStreamConfiguration.defaultDiffThreshold,
        hammingThreshold: Int = ScreenStreamConfiguration.defaultHammingThreshold,
        maxStaticSkipMs: Int64? = nil
    ) {
        self.diffThreshold = diffThreshold.isFinite ? max(0.0, min(1.0, diffThreshold)) : ScreenStreamConfiguration.defaultDiffThreshold
        self.hammingThreshold = max(0, min(64, hammingThreshold))
        self.maxStaticSkipMs = maxStaticSkipMs.map { max(1, $0) }
    }

    public init(configuration: ScreenStreamConfiguration) {
        self.init(
            diffThreshold: configuration.diffThreshold,
            hammingThreshold: configuration.hammingThreshold,
            maxStaticSkipMs: configuration.maxStaticSkipMs
        )
    }

    public mutating func evaluate(
        thumbnail: FrameThumbnail,
        timestampMs: Int64
    ) -> Decision {
        let hash = thumbnail.averageHash64()
        guard let previous = lastAcceptedThumbnail,
              let previousHash = lastAcceptedHash,
              let previousTimestamp = lastAcceptedTimestampMs
        else {
            lastAcceptedThumbnail = thumbnail
            lastAcceptedHash = hash
            lastAcceptedTimestampMs = timestampMs
            return .accept(diffScore: 1.0, hashDistance: 64, hash: hash, reason: .initialFrame)
        }

        let diff = FrameThumbnail.normalizedPixelDiff(previous, thumbnail)
        let distance = FrameThumbnail.hammingDistance(previousHash, hash)

        if diff >= diffThreshold || (hammingThreshold > 0 && distance >= hammingThreshold) {
            lastAcceptedThumbnail = thumbnail
            lastAcceptedHash = hash
            lastAcceptedTimestampMs = timestampMs
            return .accept(diffScore: diff, hashDistance: distance, hash: hash, reason: .motionDetected)
        }

        if let maxStaticSkipMs, (timestampMs - previousTimestamp) >= maxStaticSkipMs {
            lastAcceptedThumbnail = thumbnail
            lastAcceptedHash = hash
            lastAcceptedTimestampMs = timestampMs
            return .accept(diffScore: diff, hashDistance: distance, hash: hash, reason: .keyframeRefresh)
        }

        return .drop(diffScore: diff, hashDistance: distance, hash: hash)
    }

    public mutating func reset() {
        lastAcceptedThumbnail = nil
        lastAcceptedHash = nil
        lastAcceptedTimestampMs = nil
    }
}

/// One encoded JPEG frame stored in `StreamFrameRingBuffer`.
public struct EncodedStreamFrame: Equatable, Sendable {
    public let frameSeq: UInt64
    public let timestampMs: Int64
    public let windowId: UInt32?
    public let displayId: UInt32?
    public let width: Int
    public let height: Int
    public let jpegData: Data
    public let diffScore: Double
    public let thumbnailHash: UInt64
    public let captureScope: ScreenStreamCaptureScope

    public init(
        frameSeq: UInt64,
        timestampMs: Int64,
        windowId: UInt32?,
        displayId: UInt32?,
        width: Int,
        height: Int,
        jpegData: Data,
        diffScore: Double,
        thumbnailHash: UInt64,
        captureScope: ScreenStreamCaptureScope
    ) {
        self.frameSeq = frameSeq
        self.timestampMs = timestampMs
        self.windowId = windowId
        self.displayId = displayId
        self.width = width
        self.height = height
        self.jpegData = jpegData
        self.diffScore = diffScore
        self.thumbnailHash = thumbnailHash
        self.captureScope = captureScope
    }
}

/// Bounded ring buffer storing the latest `capacity` encoded JPEG frames with
/// strictly monotonic `frameSeq`, `timestampMs`, and `windowId`.
public struct StreamFrameRingBuffer: Sendable {
    public let capacity: Int

    private var storage: [EncodedStreamFrame?]
    private var writeIndex: Int = 0
    private var storedCount: Int = 0
    private var nextSeq: UInt64 = 1
    public private(set) var totalPushed: UInt64 = 0
    public private(set) var totalDroppedStatic: UInt64 = 0

    public init(capacity: Int = ScreenStreamConfiguration.defaultRingBufferCapacity) {
        let clamped = max(1, capacity)
        self.capacity = clamped
        self.storage = Array(repeating: nil, count: clamped)
    }

    public var count: Int {
        storedCount
    }

    public var latestFrameSeq: UInt64 {
        latest?.frameSeq ?? 0
    }

    public var latest: EncodedStreamFrame? {
        guard storedCount > 0 else { return nil }
        let lastIndex = (writeIndex - 1 + capacity) % capacity
        return storage[lastIndex]
    }

    @discardableResult
    public mutating func push(
        timestampMs: Int64,
        windowId: UInt32?,
        displayId: UInt32? = nil,
        width: Int,
        height: Int,
        jpegData: Data,
        diffScore: Double,
        thumbnailHash: UInt64,
        captureScope: ScreenStreamCaptureScope
    ) -> EncodedStreamFrame {
        let seq = nextSeq
        nextSeq &+= 1
        let frame = EncodedStreamFrame(
            frameSeq: seq,
            timestampMs: timestampMs,
            windowId: windowId,
            displayId: displayId,
            width: width,
            height: height,
            jpegData: jpegData,
            diffScore: diffScore,
            thumbnailHash: thumbnailHash,
            captureScope: captureScope
        )
        storage[writeIndex] = frame
        writeIndex = (writeIndex + 1) % capacity
        if storedCount < capacity {
            storedCount += 1
        }
        totalPushed += 1
        return frame
    }

    public mutating func recordDroppedStatic() {
        totalDroppedStatic += 1
    }

    /// Returns buffered frames in ascending `frameSeq` order.
    public func orderedFrames() -> [EncodedStreamFrame] {
        guard storedCount > 0 else { return [] }
        let start = (writeIndex - storedCount + capacity) % capacity
        var result: [EncodedStreamFrame] = []
        result.reserveCapacity(storedCount)
        for offset in 0..<storedCount {
            if let frame = storage[(start + offset) % capacity] {
                result.append(frame)
            }
        }
        return result
    }

    /// Returns buffered frames with `frameSeq > afterSeq` in ascending order.
    public func frames(afterSeq: UInt64) -> [EncodedStreamFrame] {
        orderedFrames().filter { $0.frameSeq > afterSeq }
    }

    /// Looks up a buffered frame by exact sequence number.
    public func frame(seq: UInt64) -> EncodedStreamFrame? {
        orderedFrames().first { $0.frameSeq == seq }
    }

    /// Clears stored frames while preserving monotonic sequence numbering.
    public mutating func clear() {
        storage = Array(repeating: nil, count: capacity)
        writeIndex = 0
        storedCount = 0
    }
}
