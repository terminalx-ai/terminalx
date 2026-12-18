import XCTest

final class LiveStreamAndTakeoverSourceSafetyTests: XCTestCase {
    func testEntrypointStampsSyntheticMarkerAndKeepsProtocolV1AdditiveMethods() throws {
        let mainSource = try executableSource(named: "main.swift")

        // Protocol v1 compatibility preserved while reporting new capabilities.
        XCTAssertTrue(mainSource.contains("private let providerProtocolVersion = 1"))
        XCTAssertTrue(mainSource.contains("\"liveStream\": true"))
        XCTAssertTrue(mainSource.contains("\"physicalTakeover\": true"))
        XCTAssertTrue(mainSource.contains("\"captureExclusion\": true"))
        XCTAssertTrue(mainSource.contains("\"backgroundMode\": true"))

        // Additive protocol methods wired.
        for method in ["startStream", "stopStream", "latestFrame", "abort", "setMode", "streamStatus", "capabilities"] {
            XCTAssertTrue(mainSource.contains("case \"\(method)\":"), "missing method \(method)")
        }

        // Synthetic CGEvent creation stamps TerminalXSyntheticEventMarker.
        XCTAssertGreaterThanOrEqual(
            mainSource.components(separatedBy: "TerminalXSyntheticEventMarker").count - 1,
            5
        )

        // Lock-free abort is intercepted in handleRequest BEFORE lock.lock().
        let handleStart = try XCTUnwrap(mainSource.range(of: "private func handleRequest("))
        let handleBody = mainSource[handleStart.lowerBound...]
        let abortCheck = try XCTUnwrap(handleBody.range(of: "if request.method == \"abort\""))
        let lockCall = try XCTUnwrap(handleBody.range(of: "lock.lock()"))
        XCTAssertLessThan(abortCheck.lowerBound, lockCall.lowerBound)
    }

    func testTakeoverTapUsesPassiveListenOnlyMode() throws {
        let tapSource = try executableSource(named: "PhysicalTakeoverTap.swift")
        XCTAssertTrue(tapSource.contains("CGEvent.tapCreate("))
        XCTAssertTrue(tapSource.contains("options: .listenOnly"))
        XCTAssertTrue(tapSource.contains("TerminalXSyntheticEventMarker"))
    }

    func testScreenStreamControllerExcludesOverlayWindowsAndNeverPromptsTCC() throws {
        let streamSource = try executableSource(named: "ScreenStreamController.swift")
        XCTAssertTrue(streamSource.contains("SCContentFilter(display: display, excludingWindows: excludedWindows)"))
        XCTAssertTrue(streamSource.contains("ScreenStreamPolicy.shouldExcludeWindow("))
        XCTAssertTrue(streamSource.contains("CGPreflightScreenCaptureAccess()"))
        XCTAssertFalse(streamSource.contains("CGRequestScreenCaptureAccess"))
    }

    private func executableSource(named filename: String) throws -> String {
        let testFile = URL(fileURLWithPath: #filePath)
        let packageRoot = testFile
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
        let path = packageRoot
            .appendingPathComponent("Sources")
            .appendingPathComponent("TerminalXComputerUseMacOS")
            .appendingPathComponent(filename)
        return try String(contentsOf: path, encoding: .utf8)
    }
}
