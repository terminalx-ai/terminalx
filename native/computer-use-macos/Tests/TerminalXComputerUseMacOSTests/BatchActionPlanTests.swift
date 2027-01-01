import XCTest
@testable import TerminalXComputerUseMacOSCore

final class BatchActionPlanTests: XCTestCase {
    func testBatchActionKindParsesCanonicalCamelCaseAndSnakeCaseAliases() {
        XCTAssertEqual(BatchActionKind.parse("click"), .click)
        XCTAssertEqual(BatchActionKind.parse("doubleClick"), .doubleClick)
        XCTAssertEqual(BatchActionKind.parse("double_click"), .doubleClick)
        XCTAssertEqual(BatchActionKind.parse("rightClick"), .rightClick)
        XCTAssertEqual(BatchActionKind.parse("right_click"), .rightClick)
        XCTAssertEqual(BatchActionKind.parse("middleClick"), .middleClick)
        XCTAssertEqual(BatchActionKind.parse("middle_click"), .middleClick)
        XCTAssertEqual(BatchActionKind.parse("tripleClick"), .tripleClick)
        XCTAssertEqual(BatchActionKind.parse("triple_click"), .tripleClick)
        XCTAssertEqual(BatchActionKind.parse("move"), .move)
        XCTAssertEqual(BatchActionKind.parse("hover"), .move)
        XCTAssertEqual(BatchActionKind.parse("drag"), .drag)
        XCTAssertEqual(BatchActionKind.parse("typeText"), .typeText)
        XCTAssertEqual(BatchActionKind.parse("type"), .typeText)
        XCTAssertEqual(BatchActionKind.parse("pasteText"), .pasteText)
        XCTAssertEqual(BatchActionKind.parse("paste"), .pasteText)
        XCTAssertEqual(BatchActionKind.parse("pressKey"), .pressKey)
        XCTAssertEqual(BatchActionKind.parse("key"), .pressKey)
        XCTAssertEqual(BatchActionKind.parse("hotkey"), .hotkey)
        XCTAssertEqual(BatchActionKind.parse("scroll"), .scroll)
        XCTAssertEqual(BatchActionKind.parse("wait"), .wait)
        XCTAssertNil(BatchActionKind.parse("unknownAction"))
    }

    func testBatchActionCountBounds() {
        XCTAssertNil(try? BatchActionPlan.validateActionCount(0).get())
        XCTAssertNotNil(try? BatchActionPlan.validateActionCount(1).get())
        XCTAssertNotNil(try? BatchActionPlan.validateActionCount(BatchActionPlan.maxBatchActions).get())
        XCTAssertNil(try? BatchActionPlan.validateActionCount(BatchActionPlan.maxBatchActions + 1).get())
    }

    func testWaitMillisecondsAreBoundedAndRejectInvalidValues() {
        XCTAssertEqual(BatchActionPlan.validateWaitMilliseconds(0), .success(0))
        XCTAssertEqual(BatchActionPlan.validateWaitMilliseconds(250), .success(250))
        XCTAssertEqual(
            BatchActionPlan.validateWaitMilliseconds(Double(BatchActionPlan.maxWaitMilliseconds)),
            .success(BatchActionPlan.maxWaitMilliseconds)
        )
        XCTAssertNil(try? BatchActionPlan.validateWaitMilliseconds(nil).get())
        XCTAssertNil(try? BatchActionPlan.validateWaitMilliseconds(-1).get())
        XCTAssertNil(try? BatchActionPlan.validateWaitMilliseconds(Double(BatchActionPlan.maxWaitMilliseconds + 1)).get())
        XCTAssertNil(try? BatchActionPlan.validateWaitMilliseconds(12.5).get())
        XCTAssertNil(try? BatchActionPlan.validateWaitMilliseconds(.nan).get())
    }

    func testKeyRepeatAndDragStepsValidationAndFastPathDefault() {
        XCTAssertEqual(BatchActionPlan.validateKeyRepeat(nil), .success(1))
        XCTAssertEqual(BatchActionPlan.validateKeyRepeat(5), .success(5))
        XCTAssertNil(try? BatchActionPlan.validateKeyRepeat(0).get())
        XCTAssertNil(try? BatchActionPlan.validateKeyRepeat(Double(BatchActionPlan.maxKeyRepeat + 1)).get())

        XCTAssertEqual(BatchActionPlan.validateDragSteps(nil), .success(nil))
        XCTAssertEqual(BatchActionPlan.validateDragSteps(8), .success(8))
        XCTAssertNil(try? BatchActionPlan.validateDragSteps(0).get())
        XCTAssertNil(try? BatchActionPlan.validateDragSteps(Double(BatchActionPlan.maxDragSteps + 1)).get())

        XCTAssertEqual(BatchActionPlan.effectiveDragSteps(requested: nil, fastPath: false), BatchActionPlan.defaultDragSteps)
        XCTAssertEqual(BatchActionPlan.effectiveDragSteps(requested: nil, fastPath: true), BatchActionPlan.fastDragSteps)
        XCTAssertEqual(BatchActionPlan.effectiveDragSteps(requested: 12, fastPath: true), 12)
    }

    func testWindowCoordinateBoundsCheck() {
        XCTAssertNotNil(try? BatchActionPlan.validateWindowCoordinate(x: 0, y: 0, windowWidth: 800, windowHeight: 600).get())
        XCTAssertNotNil(try? BatchActionPlan.validateWindowCoordinate(x: 800, y: 600, windowWidth: 800, windowHeight: 600).get())
        XCTAssertNil(try? BatchActionPlan.validateWindowCoordinate(x: -1, y: 10, windowWidth: 800, windowHeight: 600).get())
        XCTAssertNil(try? BatchActionPlan.validateWindowCoordinate(x: 801, y: 10, windowWidth: 800, windowHeight: 600).get())
        XCTAssertNil(try? BatchActionPlan.validateWindowCoordinate(x: 10, y: 601, windowWidth: 800, windowHeight: 600).get())
        XCTAssertNil(try? BatchActionPlan.validateWindowCoordinate(x: .nan, y: 10, windowWidth: 800, windowHeight: 600).get())
    }

    func testModifierAndHotkeyNormalization() {
        XCTAssertEqual(BatchActionPlan.normalizeModifiersSpec(string: nil, array: nil), .success(nil))
        XCTAssertEqual(BatchActionPlan.normalizeModifiersSpec(string: "cmd+shift", array: nil), .success("cmd+shift"))
        XCTAssertEqual(BatchActionPlan.normalizeModifiersSpec(string: nil, array: ["cmd", "shift"]), .success("cmd+shift"))
        XCTAssertEqual(BatchActionPlan.normalizeModifiersSpec(string: nil, array: []), .success(nil))
        XCTAssertNil(try? BatchActionPlan.normalizeModifiersSpec(string: "  ", array: nil).get())
        XCTAssertNil(try? BatchActionPlan.normalizeModifiersSpec(string: nil, array: ["cmd", ""]).get())

        XCTAssertEqual(BatchActionPlan.combineKeyAndModifiers(key: "return", modifiersSpec: nil), "return")
        XCTAssertEqual(BatchActionPlan.combineKeyAndModifiers(key: "return", modifiersSpec: "cmd"), "cmd+return")

        XCTAssertEqual(BatchActionPlan.combineHotkeyKeys(["Control", "c"]), .success("Control+c"))
        XCTAssertNil(try? BatchActionPlan.combineHotkeyKeys([]).get())
        XCTAssertNil(try? BatchActionPlan.combineHotkeyKeys(["cmd", " "]).get())
    }

    func testValidatedBatchActionSafetyFlagsAndCanonicalTypes() {
        let waitOnly: [ValidatedBatchAction] = [.wait(milliseconds: 50)]
        XCTAssertFalse(BatchActionPlan.requiresWindowRecovery(for: waitOnly))

        let burst: [ValidatedBatchAction] = [
            .click(x: 10, y: 20, button: .left, clickCount: 2, modifiersSpec: nil),
            .typeText(text: "hello"),
            .pasteText(text: "world"),
            .pressKey(keySpec: "return", repeatCount: 1),
            .hotkey(keySpec: "cmd+l"),
        ]
        XCTAssertTrue(BatchActionPlan.requiresWindowRecovery(for: burst))
        XCTAssertEqual(burst[0].canonicalType, "doubleClick")
        XCTAssertFalse(burst[0].requiresKeyboardFocus)
        XCTAssertFalse(burst[0].requiresSecureFieldGuard)

        XCTAssertTrue(burst[1].requiresKeyboardFocus)
        XCTAssertTrue(burst[1].requiresSecureFieldGuard)
        XCTAssertTrue(burst[2].requiresKeyboardFocus)
        XCTAssertTrue(burst[2].requiresSecureFieldGuard)
        XCTAssertTrue(burst[3].requiresKeyboardFocus)
        XCTAssertFalse(burst[3].requiresSecureFieldGuard)
        XCTAssertTrue(burst[4].requiresKeyboardFocus)
        XCTAssertFalse(burst[4].requiresSecureFieldGuard)
    }
}
