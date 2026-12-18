import XCTest
@testable import TerminalXComputerUseMacOSCore

final class PhysicalTakeoverMonitorTests: XCTestCase {
    func testSyntheticEventsAreIgnoredAndUpdateMouseAnchor() {
        var detector = PhysicalTakeoverDetector(jitterThresholdPoints: 12.0)

        let syntheticMove = PhysicalInputEvent(
            kind: .mouseMoved(PhysicalTakeoverPoint(x: 500, y: 400)),
            eventSourceUserData: TerminalXSyntheticEventMarker,
            timestampMs: 1_000
        )
        XCTAssertTrue(syntheticMove.isSynthetic)
        XCTAssertEqual(detector.evaluate(syntheticMove), .ignore)
        XCTAssertEqual(detector.currentMouseAnchor, PhysicalTakeoverPoint(x: 500, y: 400))

        // Synthetic click and synthetic key presses are also ignored.
        let syntheticClick = PhysicalInputEvent(
            kind: .mouseDown(PhysicalTakeoverPoint(x: 505, y: 405)),
            eventSourceUserData: TerminalXSyntheticEventMarker,
            timestampMs: 1_010
        )
        XCTAssertEqual(detector.evaluate(syntheticClick), .ignore)

        let syntheticKey = PhysicalInputEvent(
            kind: .keyDown(keyCode: PhysicalTakeoverDetector.escapeKeyCode),
            eventSourceUserData: TerminalXSyntheticEventMarker,
            timestampMs: 1_020
        )
        XCTAssertEqual(detector.evaluate(syntheticKey), .ignore)

        // Small physical jitter from the updated synthetic anchor stays ignored.
        let smallJitter = PhysicalInputEvent(
            kind: .mouseMoved(PhysicalTakeoverPoint(x: 510, y: 408)),
            eventSourceUserData: 0,
            timestampMs: 1_030
        )
        XCTAssertEqual(detector.evaluate(smallJitter), .ignore)

        // Physical move exceeding 12.0 pt from synthetic anchor triggers immediately.
        let realMove = PhysicalInputEvent(
            kind: .mouseMoved(PhysicalTakeoverPoint(x: 525, y: 405)),
            eventSourceUserData: 0,
            timestampMs: 1_040
        )
        XCTAssertEqual(detector.evaluate(realMove), .trigger(reason: .mouseMoved, timestampMs: 1_040))
    }

    func testMouseJitterThresholdBoundary() {
        var detector = PhysicalTakeoverDetector(
            jitterThresholdPoints: 12.0,
            initialMouseAnchor: PhysicalTakeoverPoint(x: 100, y: 100)
        )

        // Exactly 12.0 pt does not exceed the threshold.
        let exact = PhysicalInputEvent(
            kind: .mouseMoved(PhysicalTakeoverPoint(x: 112.0, y: 100.0)),
            eventSourceUserData: 0,
            timestampMs: 100
        )
        XCTAssertEqual(detector.evaluate(exact), .ignore)

        // Diagonal 3-4-5 triangle with distance 12.5 pt exceeds 12.0 pt.
        let exceeded = PhysicalInputEvent(
            kind: .mouseMoved(PhysicalTakeoverPoint(x: 107.5, y: 110.0)),
            eventSourceUserData: 0,
            timestampMs: 110
        )
        XCTAssertEqual(detector.evaluate(exceeded), .trigger(reason: .mouseMoved, timestampMs: 110))
    }

    func testFirstPhysicalMoveSetsAnchorWhenNoInitialAnchorExists() {
        var detector = PhysicalTakeoverDetector(jitterThresholdPoints: 12.0)
        let first = PhysicalInputEvent(
            kind: .mouseMoved(PhysicalTakeoverPoint(x: 200, y: 200)),
            eventSourceUserData: 0,
            timestampMs: 10
        )
        XCTAssertEqual(detector.evaluate(first), .ignore)
        XCTAssertEqual(detector.currentMouseAnchor, PhysicalTakeoverPoint(x: 200, y: 200))

        let second = PhysicalInputEvent(
            kind: .mouseMoved(PhysicalTakeoverPoint(x: 220, y: 200)),
            eventSourceUserData: 0,
            timestampMs: 20
        )
        XCTAssertEqual(detector.evaluate(second), .trigger(reason: .mouseMoved, timestampMs: 20))
    }

    func testPhysicalMouseClickAndKeyPressRespectDriveMode() {
        var detector = PhysicalTakeoverDetector()

        let click = PhysicalInputEvent(
            kind: .mouseDown(PhysicalTakeoverPoint(x: 50, y: 50)),
            eventSourceUserData: 0,
            timestampMs: 500
        )
        XCTAssertEqual(detector.evaluate(click, isDriveModeActive: false), .ignore)
        XCTAssertEqual(detector.evaluate(click, isDriveModeActive: true), .trigger(reason: .mouseClick, timestampMs: 500))

        let keyA = PhysicalInputEvent(
            kind: .keyDown(keyCode: 0),
            eventSourceUserData: 0,
            timestampMs: 550
        )
        XCTAssertEqual(detector.evaluate(keyA, isDriveModeActive: false), .ignore)
        XCTAssertEqual(detector.evaluate(keyA, isDriveModeActive: true), .trigger(reason: .keyPress, timestampMs: 550))
    }

    func testDoubleEscapeWithinWindowTriggersInBothDriveAndPassiveModes() {
        var detector = PhysicalTakeoverDetector(doubleEscapeWindowMs: 400, keyPolicy: .doubleEscapeOnly)

        let esc1 = PhysicalInputEvent(
            kind: .keyDown(keyCode: PhysicalTakeoverDetector.escapeKeyCode),
            eventSourceUserData: 0,
            timestampMs: 1_000
        )
        let esc2AtBoundary = PhysicalInputEvent(
            kind: .keyDown(keyCode: PhysicalTakeoverDetector.escapeKeyCode),
            eventSourceUserData: 0,
            timestampMs: 1_400
        )
        XCTAssertEqual(detector.evaluate(esc1, isDriveModeActive: false), .ignore)
        XCTAssertEqual(
            detector.evaluate(esc2AtBoundary, isDriveModeActive: false),
            .trigger(reason: .doubleEscape, timestampMs: 1_400)
        )

        // Outside 400ms window does not trigger double-Esc.
        let esc3 = PhysicalInputEvent(
            kind: .keyDown(keyCode: PhysicalTakeoverDetector.escapeKeyCode),
            eventSourceUserData: 0,
            timestampMs: 2_000
        )
        let esc4TooLate = PhysicalInputEvent(
            kind: .keyDown(keyCode: PhysicalTakeoverDetector.escapeKeyCode),
            eventSourceUserData: 0,
            timestampMs: 2_401
        )
        XCTAssertEqual(detector.evaluate(esc3, isDriveModeActive: true), .ignore)
        XCTAssertEqual(detector.evaluate(esc4TooLate, isDriveModeActive: true), .ignore)

        // Rapid follow-up after esc4 does trigger double-Esc.
        let esc5Fast = PhysicalInputEvent(
            kind: .keyDown(keyCode: PhysicalTakeoverDetector.escapeKeyCode),
            eventSourceUserData: 0,
            timestampMs: 2_600
        )
        XCTAssertEqual(
            detector.evaluate(esc5Fast, isDriveModeActive: true),
            .trigger(reason: .doubleEscape, timestampMs: 2_600)
        )
    }

    func testTakeoverStateAtomicAbortModifierTrackingAndNotificationJSON() throws {
        let state = PhysicalTakeoverState()
        state.setDriveModeActive(true, anchorPoint: PhysicalTakeoverPoint(x: 10, y: 10))
        XCTAssertFalse(state.isAborted)

        state.noteModifierPressed(55) // Command
        state.noteModifierPressed(56) // Shift
        state.noteModifierPressed(55) // Duplicate ignored

        let triggerEvent = PhysicalInputEvent(
            kind: .mouseDown(PhysicalTakeoverPoint(x: 10, y: 10)),
            eventSourceUserData: 0,
            timestampMs: 9_876
        )
        let takeover = state.handleEvent(triggerEvent)
        XCTAssertEqual(takeover, TakeoverEvent(reason: .mouseClick, timestampMs: 9_876))
        XCTAssertTrue(state.isAborted)

        // Subsequent non-double-Esc events do not emit duplicate notifications while aborted.
        let secondClick = PhysicalInputEvent(
            kind: .mouseDown(PhysicalTakeoverPoint(x: 20, y: 20)),
            eventSourceUserData: 0,
            timestampMs: 9_900
        )
        XCTAssertNil(state.handleEvent(secondClick))

        // Held modifiers drain in reverse press order.
        XCTAssertEqual(state.drainHeldModifierKeyCodes(), [56, 55])
        XCTAssertEqual(state.drainHeldModifierKeyCodes(), [])

        // Notification JSON matches out-of-band UDS contract.
        let data = try XCTUnwrap(takeover?.notificationJSONData())
        let json = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        XCTAssertEqual(json["event"] as? String, "user_takeover")
        XCTAssertEqual(json["reason"] as? String, "mouse_click")
        XCTAssertEqual(json["timestampMs"] as? Int64, 9_876)

        state.reset()
        XCTAssertFalse(state.isAborted)
        XCTAssertNil(state.lastEvent)
    }
}
