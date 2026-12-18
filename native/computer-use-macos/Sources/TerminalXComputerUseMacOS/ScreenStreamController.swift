import CoreGraphics
import CoreImage
import CoreMedia
import CoreVideo
import Foundation
import ImageIO
import Metal
import os
import ScreenCaptureKit
import TerminalXComputerUseMacOSCore

/// Continuous ScreenCaptureKit (`SCStream`) capture controller with GPU-backed
/// CoreImage/Metal downscale to JPEG, adaptive FPS pacing, pixel-diff / hash
/// static-frame gating, and explicit `SCContentFilter` exclusion of TerminalX /
/// `computer-overlay` / `computer-hud` windows.
final class ScreenStreamController: NSObject, SCStreamOutput, SCStreamDelegate, @unchecked Sendable {
    struct StartOptions: Sendable {
        let configuration: ScreenStreamConfiguration
        let targetWindowId: CGWindowID?
        let targetDisplayId: CGDirectDisplayID?
        let helperOwnerPid: pid_t?
        let helperPid: pid_t
    }

    struct StatusSnapshot: Sendable {
        let running: Bool
        let configuration: ScreenStreamConfiguration
        let activeWindowId: UInt32?
        let activeDisplayId: UInt32?
        let excludedWindowCount: Int
        let currentTargetFps: Double
        let bufferedFrames: Int
        let latestFrameSeq: UInt64
        let totalFramesCaptured: UInt64
        let totalFramesDroppedStatic: UInt64
        let lastError: String?

        func toJSONDictionary() -> [String: Any] {
            [
                "running": running,
                "scope": configuration.scope.rawValue,
                "windowId": activeWindowId.map { Int($0) } ?? NSNull(),
                "displayId": activeDisplayId.map { Int($0) } ?? NSNull(),
                "excludedWindowCount": excludedWindowCount,
                "idleFps": configuration.idleFps,
                "activeFps": configuration.activeFps,
                "currentTargetFps": currentTargetFps,
                "maxLongEdge": configuration.maxLongEdge,
                "jpegQuality": configuration.jpegQuality,
                "ringBufferCapacity": configuration.ringBufferCapacity,
                "bufferedFrames": bufferedFrames,
                "latestFrameSeq": Int64(bitPattern: latestFrameSeq),
                "totalFramesCaptured": Int64(bitPattern: totalFramesCaptured),
                "totalFramesDroppedStatic": Int64(bitPattern: totalFramesDroppedStatic),
                "lastError": lastError ?? NSNull(),
            ]
        }
    }

    private struct StartedStream: @unchecked Sendable {
        let stream: SCStream
        let windowId: UInt32?
        let displayId: UInt32?
        let excludedCount: Int
    }

    private struct StreamBox: @unchecked Sendable {
        let stream: SCStream
    }

    private struct State {
        var running = false
        var configuration = ScreenStreamConfiguration()
        var pacer = AdaptiveFramePacer()
        var diffGate = FrameDiffGate()
        var ringBuffer = StreamFrameRingBuffer()
        var activeWindowId: UInt32?
        var activeDisplayId: UInt32?
        var excludedWindowCount: Int = 0
        var lastError: String?
        var stream: SCStream?
    }

    private let stateLock = NSLock()
    private var state = State()
    private let sampleQueue = DispatchQueue(
        label: "com.terminalx.computer-use.screen-stream",
        qos: .userInitiated
    )
    private let ciContext: CIContext
    private let rgbColorSpace = CGColorSpaceCreateDeviceRGB()
    private let grayColorSpace = CGColorSpaceCreateDeviceGray()
    private static let thumbnailEdge = 16

    private func withStateLock<T>(_ body: (inout State) -> T) -> T {
        stateLock.lock()
        defer { stateLock.unlock() }
        return body(&state)
    }

    override init() {
        if let device = MTLCreateSystemDefaultDevice() {
            self.ciContext = CIContext(
                mtlDevice: device,
                options: [
                    .cacheIntermediates: false,
                    .priorityRequestLow: false,
                ]
            )
        } else {
            self.ciContext = CIContext(options: [.cacheIntermediates: false])
        }
        super.init()
    }

    func start(options: StartOptions) throws -> StatusSnapshot {
        // Never trigger an interactive TCC prompt at runtime; require prior grant.
        guard CGPreflightScreenCaptureAccess() else {
            throw ProviderError.coded(
                "permission_denied",
                "Screen Recording permission is required for continuous live streaming in TerminalX Computer Use Helper."
            )
        }

        stop()

        let started = try runBlockingAsync(timeout: 5.0) { () -> StartedStream in
            let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
            let (filter, resolvedWindowId, resolvedDisplayId, excludedCount, sourceSize) =
                try self.buildContentFilter(content: content, options: options)

            let streamConfig = SCStreamConfiguration()
            let targetDims = ScreenStreamPolicy.targetDimensions(
                sourceWidth: Int(sourceSize.width.rounded(.up)),
                sourceHeight: Int(sourceSize.height.rounded(.up)),
                maxLongEdge: options.configuration.maxLongEdge
            )
            streamConfig.width = size_t(targetDims.width)
            streamConfig.height = size_t(targetDims.height)
            streamConfig.scalesToFit = true
            streamConfig.preservesAspectRatio = true
            streamConfig.showsCursor = false
            streamConfig.pixelFormat = kCVPixelFormatType_32BGRA
            streamConfig.queueDepth = 3
            let captureRate = max(1, Int32(options.configuration.activeFps.rounded(.up)))
            streamConfig.minimumFrameInterval = CMTime(value: 1, timescale: captureRate)
            if options.configuration.scope == .activeWindow {
                streamConfig.ignoreShadowsSingleWindow = true
                streamConfig.ignoreGlobalClipSingleWindow = true
            }

            let stream = SCStream(filter: filter, configuration: streamConfig, delegate: self)
            try stream.addStreamOutput(self, type: .screen, sampleHandlerQueue: self.sampleQueue)
            try await stream.startCapture()
            return StartedStream(
                stream: stream,
                windowId: resolvedWindowId,
                displayId: resolvedDisplayId,
                excludedCount: excludedCount
            )
        }

        withStateLock { state in
            state.configuration = options.configuration
            state.pacer = AdaptiveFramePacer(configuration: options.configuration)
            state.diffGate = FrameDiffGate(configuration: options.configuration)
            state.ringBuffer = StreamFrameRingBuffer(capacity: options.configuration.ringBufferCapacity)
            state.activeWindowId = started.windowId
            state.activeDisplayId = started.displayId
            state.excludedWindowCount = started.excludedCount
            state.lastError = nil
            state.stream = started.stream
            state.running = true
        }

        return status()
    }

    func stop() {
        let existingStream: StreamBox? = withStateLock { state in
            let stream = state.stream.map(StreamBox.init)
            state.stream = nil
            state.running = false
            return stream
        }
        guard let existingStream else { return }
        _ = try? runBlockingAsync(timeout: 2.0) {
            try await existingStream.stream.stopCapture()
        }
    }

    func signalActivity() {
        let nowMs = currentTimestampMs()
        withStateLock { state in
            state.pacer.signalActivity(at: nowMs)
        }
    }

    func latestFrame(afterSeq: UInt64? = nil) -> (frame: EncodedStreamFrame?, latestSeq: UInt64, running: Bool) {
        withStateLock { state in
            let latest = state.ringBuffer.latest
            let latestSeq = state.ringBuffer.latestFrameSeq
            let running = state.running
            if let afterSeq, let latest, latest.frameSeq <= afterSeq {
                return (nil, latestSeq, running)
            }
            return (latest, latestSeq, running)
        }
    }

    func status() -> StatusSnapshot {
        let nowMs = currentTimestampMs()
        return withStateLock { state in
            StatusSnapshot(
                running: state.running,
                configuration: state.configuration,
                activeWindowId: state.activeWindowId,
                activeDisplayId: state.activeDisplayId,
                excludedWindowCount: state.excludedWindowCount,
                currentTargetFps: state.pacer.currentTargetFps(at: nowMs),
                bufferedFrames: state.ringBuffer.count,
                latestFrameSeq: state.ringBuffer.latestFrameSeq,
                totalFramesCaptured: state.ringBuffer.totalPushed,
                totalFramesDroppedStatic: state.ringBuffer.totalDroppedStatic,
                lastError: state.lastError
            )
        }
    }

    // MARK: - SCStreamOutput

    func stream(
        _ stream: SCStream,
        didOutputSampleBuffer sampleBuffer: CMSampleBuffer,
        of type: SCStreamOutputType
    ) {
        guard type == .screen else { return }
        guard CMSampleBufferIsValid(sampleBuffer) else { return }
        guard let attachments = CMSampleBufferGetSampleAttachmentsArray(
            sampleBuffer,
            createIfNecessary: false
        ) as? [[SCStreamFrameInfo: Any]],
            let statusRaw = attachments.first?[.status] as? Int,
            let frameStatus = SCFrameStatus(rawValue: statusRaw),
            frameStatus == .complete
        else {
            return
        }
        guard let pixelBuffer = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }

        let nowMs = currentTimestampMs()
        let gateCheck: (shouldProcess: Bool, config: ScreenStreamConfiguration, windowId: UInt32?, displayId: UInt32?) =
            withStateLock { state in
                guard state.running, state.pacer.shouldAcceptFrame(at: nowMs) else {
                    return (false, state.configuration, state.activeWindowId, state.activeDisplayId)
                }
                return (true, state.configuration, state.activeWindowId, state.activeDisplayId)
            }
        guard gateCheck.shouldProcess else { return }

        autoreleasepool {
            let ciImage = CIImage(cvPixelBuffer: pixelBuffer)
            guard let thumbnail = makeLumaThumbnail(from: ciImage) else { return }

            let diffDecision: FrameDiffGate.Decision = withStateLock { state in
                let decision = state.diffGate.evaluate(thumbnail: thumbnail, timestampMs: nowMs)
                if case .drop = decision {
                    state.ringBuffer.recordDroppedStatic()
                }
                return decision
            }

            guard case let .accept(diffScore, _, hash, reason) = diffDecision else {
                return
            }

            guard let encoded = encodeDownscaledJPEG(
                from: ciImage,
                maxLongEdge: gateCheck.config.maxLongEdge,
                quality: gateCheck.config.jpegQuality
            ) else {
                return
            }

            withStateLock { state in
                guard state.running else { return }
                let hadMotion = reason == .motionDetected || reason == .initialFrame
                state.pacer.recordEmittedFrame(at: nowMs, hadMotion: hadMotion)
                state.ringBuffer.push(
                    timestampMs: nowMs,
                    windowId: gateCheck.windowId,
                    displayId: gateCheck.displayId,
                    width: encoded.width,
                    height: encoded.height,
                    jpegData: encoded.data,
                    diffScore: diffScore,
                    thumbnailHash: hash,
                    captureScope: gateCheck.config.scope
                )
            }
        }
    }

    // MARK: - SCStreamDelegate

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        withStateLock { state in
            state.running = false
            state.stream = nil
            state.lastError = error.localizedDescription
        }
    }

    // MARK: - Helpers

    private func buildContentFilter(
        content: SCShareableContent,
        options: StartOptions
    ) throws -> (SCContentFilter, UInt32?, UInt32?, Int, CGSize) {
        let excludedWindows = content.windows.filter { window in
            ScreenStreamPolicy.shouldExcludeWindow(
                ownerPid: window.owningApplication?.processID,
                ownerBundleId: window.owningApplication?.bundleIdentifier,
                ownerName: window.owningApplication?.applicationName,
                windowTitle: window.title,
                helperOwnerPid: options.helperOwnerPid,
                helperPid: options.helperPid
            )
        }

        switch options.configuration.scope {
        case .activeWindow:
            let eligibleWindows = content.windows.filter { window in
                !ScreenStreamPolicy.shouldExcludeWindow(
                    ownerPid: window.owningApplication?.processID,
                    ownerBundleId: window.owningApplication?.bundleIdentifier,
                    ownerName: window.owningApplication?.applicationName,
                    windowTitle: window.title,
                    helperOwnerPid: options.helperOwnerPid,
                    helperPid: options.helperPid
                ) && window.isOnScreen && window.windowLayer == 0 && window.frame.width >= 48 && window.frame.height >= 48
            }

            let targetWindow: SCWindow?
            if let requestedId = options.targetWindowId {
                targetWindow = eligibleWindows.first { $0.windowID == requestedId }
            } else {
                targetWindow = eligibleWindows.first
            }

            guard let window = targetWindow else {
                throw ProviderError.coded(
                    "window_not_found",
                    "no eligible non-excluded on-screen window available for activeWindow stream capture"
                )
            }
            let filter = SCContentFilter(desktopIndependentWindow: window)
            let scale = backingScaleFactor(for: window.frame)
            let sourceSize = CGSize(
                width: max(1, window.frame.width * scale),
                height: max(1, window.frame.height * scale)
            )
            return (filter, window.windowID, nil, excludedWindows.count, sourceSize)

        case .display:
            let targetDisplay: SCDisplay?
            if let requestedDisplayId = options.targetDisplayId {
                targetDisplay = content.displays.first { $0.displayID == requestedDisplayId }
            } else {
                let mainId = CGMainDisplayID()
                targetDisplay = content.displays.first { $0.displayID == mainId } ?? content.displays.first
            }
            guard let display = targetDisplay else {
                throw ProviderError.coded("window_not_found", "no shareable display found for display stream capture")
            }
            let filter = SCContentFilter(display: display, excludingWindows: excludedWindows)
            let scale = backingScaleFactor(for: display.frame)
            let sourceSize = CGSize(
                width: max(1, CGFloat(display.width) * scale),
                height: max(1, CGFloat(display.height) * scale)
            )
            return (filter, nil, display.displayID, excludedWindows.count, sourceSize)
        }
    }

    private func makeLumaThumbnail(from image: CIImage) -> FrameThumbnail? {
        let extent = image.extent
        guard extent.width > 0, extent.height > 0 else { return nil }
        let edge = Self.thumbnailEdge
        let scaleX = CGFloat(edge) / extent.width
        let scaleY = CGFloat(edge) / extent.height
        let normalized = image
            .transformed(by: CGAffineTransform(translationX: -extent.origin.x, y: -extent.origin.y))
            .transformed(by: CGAffineTransform(scaleX: scaleX, y: scaleY))
        var luma = [UInt8](repeating: 0, count: edge * edge)
        ciContext.render(
            normalized,
            toBitmap: &luma,
            rowBytes: edge,
            bounds: CGRect(x: 0, y: 0, width: edge, height: edge),
            format: .L8,
            colorSpace: grayColorSpace
        )
        return FrameThumbnail(width: edge, height: edge, luma: luma)
    }

    private func encodeDownscaledJPEG(
        from image: CIImage,
        maxLongEdge: Int,
        quality: Double
    ) -> (data: Data, width: Int, height: Int)? {
        let extent = image.extent
        let srcWidth = max(1, Int(extent.width.rounded()))
        let srcHeight = max(1, Int(extent.height.rounded()))
        let dims = ScreenStreamPolicy.targetDimensions(
            sourceWidth: srcWidth,
            sourceHeight: srcHeight,
            maxLongEdge: maxLongEdge
        )

        var outputImage = image.transformed(
            by: CGAffineTransform(translationX: -extent.origin.x, y: -extent.origin.y)
        )
        if dims.width != srcWidth || dims.height != srcHeight {
            let scaleX = CGFloat(dims.width) / extent.width
            let scaleY = CGFloat(dims.height) / extent.height
            outputImage = outputImage
                .transformed(by: CGAffineTransform(scaleX: scaleX, y: scaleY))
                .cropped(to: CGRect(x: 0, y: 0, width: dims.width, height: dims.height))
        }

        let options: [CIImageRepresentationOption: Any] = [
            CIImageRepresentationOption(rawValue: kCGImageDestinationLossyCompressionQuality as String): quality,
        ]
        guard let data = ciContext.jpegRepresentation(
            of: outputImage,
            colorSpace: rgbColorSpace,
            options: options
        ) else {
            return nil
        }
        return (data, dims.width, dims.height)
    }

    private func backingScaleFactor(for bounds: CGRect) -> CGFloat {
        // Avoid calling AppKit MainActor APIs off-main; infer from CGDisplayMode.
        var displayCount: UInt32 = 0
        var displayId = CGMainDisplayID()
        if CGGetDisplaysWithRect(bounds, 1, &displayId, &displayCount) == .success, displayCount > 0 {
            if let mode = CGDisplayCopyDisplayMode(displayId), mode.width > 0 {
                return max(1.0, CGFloat(mode.pixelWidth) / CGFloat(mode.width))
            }
        }
        return 2.0
    }

    private func currentTimestampMs() -> Int64 {
        Int64((Date().timeIntervalSince1970 * 1_000.0).rounded())
    }
}

private final class StreamAsyncBox<T>: @unchecked Sendable {
    var result: Result<T, Error>?
}

private func runBlockingAsync<T: Sendable>(
    timeout: TimeInterval,
    operation: @escaping @Sendable () async throws -> T
) throws -> T {
    let semaphore = DispatchSemaphore(value: 0)
    let box = StreamAsyncBox<T>()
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
        throw ProviderError.coded("action_timeout", "screen stream operation timed out")
    }
    guard let result = box.result else {
        throw ProviderError.coded("accessibility_error", "screen stream operation returned no result")
    }
    return try result.get()
}
