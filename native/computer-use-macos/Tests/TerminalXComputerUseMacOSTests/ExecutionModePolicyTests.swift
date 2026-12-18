import XCTest
@testable import TerminalXComputerUseMacOSCore

final class ExecutionModePolicyTests: XCTestCase {
    func testExecutionModeParsing() {
        XCTAssertEqual(ExecutionMode.parse("dryRun"), .dryRun)
        XCTAssertEqual(ExecutionMode.parse("dry_run"), .dryRun)
        XCTAssertEqual(ExecutionMode.parse("dry-run"), .dryRun)
        XCTAssertEqual(ExecutionMode.parse("guide"), .guide)
        XCTAssertEqual(ExecutionMode.parse("show_me"), .guide)
        XCTAssertEqual(ExecutionMode.parse("background"), .background)
        XCTAssertEqual(ExecutionMode.parse("drive"), .drive)
        XCTAssertNil(ExecutionMode.parse("turbo"))
    }

    func testBackgroundModeAllowsNonFocusStealingAXAndPostToPidOnly() {
        let allowed: [ActionDeliveryChannel] = [
            .axPress,
            .axConfirm,
            .axOpen,
            .axShowMenu,
            .axSecondaryAction,
            .axSetValue,
            .axReplaceSelection,
            .axSelectAll,
            .axScrollByPage,
            .postToPid,
        ]
        for channel in allowed {
            XCTAssertTrue(ExecutionModePolicy.isBackgroundSafe(channel), "\(channel)")
            XCTAssertEqual(
                ExecutionModePolicy.evaluate(mode: .background, channel: channel, action: "test"),
                .allow
            )
        }

        let forbidden: [ActionDeliveryChannel] = [
            .foregroundActivate,
            .hidMouseClick,
            .hidKeyboard,
            .hidClipboardPaste,
        ]
        for channel in forbidden {
            XCTAssertFalse(ExecutionModePolicy.isBackgroundSafe(channel), "\(channel)")
            let decision = ExecutionModePolicy.evaluate(mode: .background, channel: channel, action: "click")
            if case let .reject(code, _) = decision {
                XCTAssertEqual(code, ExecutionModePolicy.backgroundViolationErrorCode)
                XCTAssertEqual(code, "background_mode_violation")
            } else {
                XCTFail("Expected background_mode_violation for \(channel)")
            }
        }

        XCTAssertTrue(ExecutionModePolicy.isBackgroundSafeOperationName("AXPress"))
        XCTAssertTrue(ExecutionModePolicy.isBackgroundSafeOperationName("AXSetValue"))
        XCTAssertTrue(ExecutionModePolicy.isBackgroundSafeOperationName("AXReplaceSelection"))
        XCTAssertTrue(ExecutionModePolicy.isBackgroundSafeOperationName("AXScrollDownByPage"))
        XCTAssertTrue(ExecutionModePolicy.isBackgroundSafeOperationName("postToPid"))
        XCTAssertFalse(ExecutionModePolicy.isBackgroundSafeOperationName("hidMouseClick"))
    }

    func testDryRunGuideAndDriveModeDecisions() {
        for channel in ActionDeliveryChannel.allCases {
            XCTAssertEqual(
                ExecutionModePolicy.evaluate(mode: .dryRun, channel: channel, action: "click"),
                .dryRunPreview
            )
            XCTAssertEqual(
                ExecutionModePolicy.evaluate(mode: .drive, channel: channel, action: "click"),
                .allow
            )
            if case let .reject(code, _) = ExecutionModePolicy.evaluate(mode: .guide, channel: channel, action: "click") {
                XCTAssertEqual(code, ExecutionModePolicy.guideModeViolationErrorCode)
            } else {
                XCTFail("Guide mode must reject OS input dispatch for \(channel)")
            }
        }

        XCTAssertTrue(ExecutionModePolicy.shouldActivateTargetWindow(mode: .drive))
        XCTAssertFalse(ExecutionModePolicy.shouldActivateTargetWindow(mode: .background))
        XCTAssertFalse(ExecutionModePolicy.shouldActivateTargetWindow(mode: .dryRun))
        XCTAssertFalse(ExecutionModePolicy.shouldActivateTargetWindow(mode: .guide))

        XCTAssertTrue(ExecutionModePolicy.shouldMonitorPhysicalTakeover(mode: .drive))
        XCTAssertFalse(ExecutionModePolicy.shouldMonitorPhysicalTakeover(mode: .background))
        XCTAssertFalse(ExecutionModePolicy.shouldMonitorPhysicalTakeover(mode: .dryRun))
        XCTAssertFalse(ExecutionModePolicy.shouldMonitorPhysicalTakeover(mode: .guide))
    }

    func testDryRunPreviewGeometrySerialization() {
        let preview = DryRunPreviewGeometry(
            action: "click",
            appName: "Safari",
            windowId: 123,
            windowBounds: PreviewRect(x: 100, y: 200, width: 1200, height: 800),
            targetPoint: PreviewPoint(x: 350, y: 450),
            localPoint: PreviewPoint(x: 250, y: 250),
            targetFrame: PreviewRect(x: 200, y: 230, width: 100, height: 40),
            elementIndex: 7,
            plannedChannel: .axPress
        )
        let dict = preview.toJSONDictionary()
        XCTAssertEqual(dict["action"] as? String, "click")
        XCTAssertEqual(dict["appName"] as? String, "Safari")
        XCTAssertEqual(dict["windowId"] as? Int, 123)
        XCTAssertEqual(dict["elementIndex"] as? Int, 7)
        XCTAssertEqual(dict["plannedChannel"] as? String, "AXPress")
        XCTAssertEqual(dict["dispatched"] as? Bool, false)
    }

    func testPostActionOSVerificationCapturesDeltasAndRedactsSensitiveFields() {
        let before = OSVerificationSnapshot(
            focusedAppPid: 500,
            focusedAppBundleId: "com.apple.TextEdit",
            focusedWindowId: 10,
            focusedWindowBounds: PreviewRect(x: 0, y: 0, width: 800, height: 600),
            focusedElementSignature: "AXTextArea|Doc|",
            targetValuePreview: "hello",
            timestampMs: 1_000
        )
        let after = OSVerificationSnapshot(
            focusedAppPid: 500,
            focusedAppBundleId: "com.apple.TextEdit",
            focusedWindowId: 10,
            focusedWindowBounds: PreviewRect(x: 0, y: 0, width: 820, height: 600),
            focusedElementSignature: "AXTextArea|Doc|",
            targetValuePreview: "hello world",
            timestampMs: 1_008
        )

        let verification = PostActionOSVerification.compare(before: before, after: after, isSensitive: false)
        XCTAssertEqual(verification.elapsedMs, 8)
        XCTAssertTrue(verification.withinBudget)
        XCTAssertFalse(verification.appFocusChanged)
        XCTAssertFalse(verification.windowFocusChanged)
        XCTAssertTrue(verification.windowBoundsChanged)
        XCTAssertFalse(verification.focusedElementChanged)
        XCTAssertTrue(verification.valueChanged)
        XCTAssertEqual(verification.valueBeforePreview, "hello")
        XCTAssertEqual(verification.valueAfterPreview, "hello world")

        // Sensitive fields must never leak raw previews.
        let sensitive = PostActionOSVerification.compare(before: before, after: after, isSensitive: true)
        XCTAssertNil(sensitive.valueBeforePreview)
        XCTAssertNil(sensitive.valueAfterPreview)
        let dict = sensitive.toJSONDictionary()
        XCTAssertEqual(dict["redacted"] as? Bool, true)
        XCTAssertEqual(dict["valueBeforePreview"] as? String, SensitiveFieldRedaction.redactedPlaceholder)
        XCTAssertEqual(dict["valueAfterPreview"] as? String, SensitiveFieldRedaction.redactedPlaceholder)
    }
}
