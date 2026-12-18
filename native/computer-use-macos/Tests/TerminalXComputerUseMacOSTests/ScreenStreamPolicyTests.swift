import XCTest
@testable import TerminalXComputerUseMacOSCore

final class ScreenStreamPolicyTests: XCTestCase {
    func testTargetDimensionsDownscaleToMaxLongEdgeWithoutUpscaling() {
        // 4K Retina landscape -> 1280 x 720
        let landscape = ScreenStreamPolicy.targetDimensions(sourceWidth: 3840, sourceHeight: 2160, maxLongEdge: 1280)
        XCTAssertEqual(landscape.width, 1280)
        XCTAssertEqual(landscape.height, 720)

        // Portrait window -> 720 x 1280
        let portrait = ScreenStreamPolicy.targetDimensions(sourceWidth: 1440, sourceHeight: 2560, maxLongEdge: 1280)
        XCTAssertEqual(portrait.width, 720)
        XCTAssertEqual(portrait.height, 1280)

        // Already smaller than 1280 -> unchanged
        let small = ScreenStreamPolicy.targetDimensions(sourceWidth: 800, sourceHeight: 600, maxLongEdge: 1280)
        XCTAssertEqual(small.width, 800)
        XCTAssertEqual(small.height, 600)

        // Degenerate input clamps safely to 1x1
        let zero = ScreenStreamPolicy.targetDimensions(sourceWidth: 0, sourceHeight: -10, maxLongEdge: 1280)
        XCTAssertEqual(zero.width, 1)
        XCTAssertEqual(zero.height, 1)
    }

    func testWindowExclusionBlocksTerminalXHudOverlayAndPasswordManagers() {
        // Helper's own window
        XCTAssertTrue(ScreenStreamPolicy.shouldExcludeWindow(
            ownerPid: 42,
            ownerBundleId: "com.example.other",
            ownerName: "Helper",
            windowTitle: "Helper",
            helperOwnerPid: 100,
            helperPid: 42
        ))

        // Authenticated TerminalX owner PID
        XCTAssertTrue(ScreenStreamPolicy.shouldExcludeWindow(
            ownerPid: 100,
            ownerBundleId: "com.dev.local",
            ownerName: "DevHost",
            windowTitle: "Main",
            helperOwnerPid: 100,
            helperPid: 42
        ))

        // Overlay and HUD windows by title
        XCTAssertTrue(ScreenStreamPolicy.shouldExcludeWindow(
            ownerPid: 200,
            ownerBundleId: "com.other.app",
            ownerName: "Other",
            windowTitle: "computer-overlay",
            helperOwnerPid: 100,
            helperPid: 42
        ))
        XCTAssertTrue(ScreenStreamPolicy.shouldExcludeWindow(
            ownerPid: 200,
            ownerBundleId: "com.other.app",
            ownerName: "Other",
            windowTitle: "TerminalX computer-hud",
            helperOwnerPid: 100,
            helperPid: 42
        ))

        // TerminalX bundle & password manager bundle
        XCTAssertTrue(ScreenStreamPolicy.shouldExcludeWindow(
            ownerPid: 201,
            ownerBundleId: "com.terminalx.next",
            ownerName: "TerminalX",
            windowTitle: "Workspace",
            helperOwnerPid: 100,
            helperPid: 42
        ))
        XCTAssertTrue(ScreenStreamPolicy.shouldExcludeWindow(
            ownerPid: 202,
            ownerBundleId: "com.1password.1password",
            ownerName: "1Password",
            windowTitle: "Vault",
            helperOwnerPid: 100,
            helperPid: 42
        ))

        // Ordinary third-party app window is allowed
        XCTAssertFalse(ScreenStreamPolicy.shouldExcludeWindow(
            ownerPid: 300,
            ownerBundleId: "com.apple.Safari",
            ownerName: "Safari",
            windowTitle: "Apple",
            helperOwnerPid: 100,
            helperPid: 42
        ))
    }

    func testAdaptiveFramePacerTransitionsBetweenIdleAndActiveFps() {
        var pacer = AdaptiveFramePacer(idleFps: 1.0, activeFps: 4.0, activeCooldownMs: 1_500)

        // Initially idle (1 FPS => 1000ms interval), first frame always accepted.
        XCTAssertEqual(pacer.currentTargetFps(at: 1_000), 1.0)
        XCTAssertTrue(pacer.shouldAcceptFrame(at: 1_000))
        pacer.recordEmittedFrame(at: 1_000, hadMotion: false)

        // While idle, frame at +500ms is rejected, frame at +1000ms is accepted.
        XCTAssertFalse(pacer.shouldAcceptFrame(at: 1_500))
        XCTAssertTrue(pacer.shouldAcceptFrame(at: 2_000))

        // Motion ramps immediately to 4 FPS (250ms interval).
        pacer.recordEmittedFrame(at: 2_000, hadMotion: true)
        XCTAssertEqual(pacer.currentTargetFps(at: 2_250), 4.0)
        XCTAssertFalse(pacer.shouldAcceptFrame(at: 2_200))
        XCTAssertTrue(pacer.shouldAcceptFrame(at: 2_250))

        // After activeCooldownMs (1500ms) without new motion, drops back to 1 FPS.
        pacer.recordEmittedFrame(at: 2_250, hadMotion: false)
        XCTAssertEqual(pacer.currentTargetFps(at: 3_501), 1.0)

        // Explicit activity signal ramps back to 4 FPS immediately.
        pacer.signalActivity(at: 3_600)
        XCTAssertEqual(pacer.currentTargetFps(at: 3_700), 4.0)
    }

    func testFrameDiffGateDropsStaticFramesAndAcceptsMotionOrPeriodicKeyframe() {
        var gate = FrameDiffGate(diffThreshold: 0.02, hammingThreshold: 3, maxStaticSkipMs: 5_000)

        let staticA = FrameThumbnail(width: 8, height: 8, luma: Array(repeating: 100, count: 64))
        let staticB = FrameThumbnail(width: 8, height: 8, luma: Array(repeating: 101, count: 64)) // diff ~0.004 < 0.02

        // First frame accepted as initialFrame.
        if case let .accept(_, _, _, reason) = gate.evaluate(thumbnail: staticA, timestampMs: 1_000) {
            XCTAssertEqual(reason, .initialFrame)
        } else {
            XCTFail("Expected initial frame to be accepted")
        }

        // Identical frame dropped.
        if case .drop = gate.evaluate(thumbnail: staticA, timestampMs: 1_500) {
            // expected
        } else {
            XCTFail("Expected identical frame to be dropped")
        }

        // Sub-threshold minor luma noise dropped.
        if case .drop = gate.evaluate(thumbnail: staticB, timestampMs: 2_000) {
            // expected
        } else {
            XCTFail("Expected sub-threshold frame to be dropped")
        }

        // Periodic keyframe refresh accepted after maxStaticSkipMs.
        if case let .accept(_, _, _, reason) = gate.evaluate(thumbnail: staticA, timestampMs: 6_000) {
            XCTAssertEqual(reason, .keyframeRefresh)
        } else {
            XCTFail("Expected periodic keyframe refresh after maxStaticSkipMs")
        }

        // High-contrast motion pattern accepted as motionDetected.
        let motionPixels = (0..<64).map { UInt8($0 < 32 ? 20 : 230) }
        let motionThumb = FrameThumbnail(width: 8, height: 8, luma: motionPixels)
        if case let .accept(diffScore, _, _, reason) = gate.evaluate(thumbnail: motionThumb, timestampMs: 6_250) {
            XCTAssertEqual(reason, .motionDetected)
            XCTAssertGreaterThan(diffScore, 0.3)
        } else {
            XCTFail("Expected motion frame to be accepted")
        }
    }

    func testStreamFrameRingBufferMaintainsMonotonicSeqAndEvictsOldest() {
        var buffer = StreamFrameRingBuffer(capacity: 3)
        XCTAssertNil(buffer.latest)
        XCTAssertEqual(buffer.latestFrameSeq, 0)

        for i in 1...5 {
            let pushed = buffer.push(
                timestampMs: Int64(i * 1_000),
                windowId: 77,
                width: 1280,
                height: 720,
                jpegData: Data([UInt8(i)]),
                diffScore: 0.1,
                thumbnailHash: UInt64(i),
                captureScope: .activeWindow
            )
            XCTAssertEqual(pushed.frameSeq, UInt64(i))
        }

        buffer.recordDroppedStatic()
        buffer.recordDroppedStatic()

        XCTAssertEqual(buffer.count, 3)
        XCTAssertEqual(buffer.totalPushed, 5)
        XCTAssertEqual(buffer.totalDroppedStatic, 2)
        XCTAssertEqual(buffer.latest?.frameSeq, 5)
        XCTAssertEqual(buffer.latest?.windowId, 77)
        XCTAssertEqual(buffer.latest?.timestampMs, 5_000)
        XCTAssertEqual(buffer.orderedFrames().map(\.frameSeq), [3, 4, 5])
        XCTAssertEqual(buffer.frames(afterSeq: 3).map(\.frameSeq), [4, 5])
        XCTAssertNil(buffer.frame(seq: 2))
        XCTAssertEqual(buffer.frame(seq: 4)?.jpegData, Data([4]))

        // Clearing preserves monotonic sequence numbering.
        buffer.clear()
        XCTAssertEqual(buffer.count, 0)
        let afterClear = buffer.push(
            timestampMs: 9_000,
            windowId: 77,
            width: 1280,
            height: 720,
            jpegData: Data([9]),
            diffScore: 1.0,
            thumbnailHash: 9,
            captureScope: .activeWindow
        )
        XCTAssertEqual(afterClear.frameSeq, 6)
    }

    func testScopeParsingAndConfigurationClamping() {
        XCTAssertEqual(ScreenStreamCaptureScope.parse("activeWindow"), .activeWindow)
        XCTAssertEqual(ScreenStreamCaptureScope.parse("active_window"), .activeWindow)
        XCTAssertEqual(ScreenStreamCaptureScope.parse("display"), .display)
        XCTAssertEqual(ScreenStreamCaptureScope.parse("full_display"), .display)
        XCTAssertNil(ScreenStreamCaptureScope.parse("unknown"))

        let config = ScreenStreamConfiguration(
            scope: .display,
            idleFps: 0.01,
            activeFps: 0.1,
            maxLongEdge: 99_999,
            jpegQuality: 5.0,
            ringBufferCapacity: 0,
            diffThreshold: -1.0
        )
        XCTAssertEqual(config.idleFps, 0.2)
        XCTAssertGreaterThanOrEqual(config.activeFps, config.idleFps)
        XCTAssertEqual(config.maxLongEdge, 4_096)
        XCTAssertEqual(config.jpegQuality, 1.0)
        XCTAssertEqual(config.ringBufferCapacity, 1)
        XCTAssertEqual(config.diffThreshold, 0.0)
    }
}
