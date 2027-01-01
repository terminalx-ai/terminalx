import TerminalXComputerUseMacOSCore
import XCTest

final class ComputerSnapshotCachePolicyTests: XCTestCase {
    func testDoesNotExpireFreshSnapshotsAtTheAgeBoundary() {
        let createdAt = Date(timeIntervalSince1970: 100)
        let now = createdAt.addingTimeInterval(ComputerSnapshotCachePolicy.maxAge)

        XCTAssertFalse(ComputerSnapshotCachePolicy.isExpired(createdAt: createdAt, now: now))
    }

    func testExpiresSnapshotsOlderThanTheAgeLimit() {
        let createdAt = Date(timeIntervalSince1970: 100)
        let now = createdAt.addingTimeInterval(ComputerSnapshotCachePolicy.maxAge + 0.001)

        XCTAssertTrue(ComputerSnapshotCachePolicy.isExpired(createdAt: createdAt, now: now))
    }

    func testPrunesWhenCacheExceedsEntryLimit() {
        XCTAssertTrue(
            ComputerSnapshotCachePolicy.shouldPrune(
                entryCount: ComputerSnapshotCachePolicy.maxEntries + 1,
                createdAt: Date(),
                now: Date()
            )
        )
    }

    func testCanonicalWindowIndexKeysAreScopedByPidToPreventCrossAppPoisoning() {
        let chromeKey = ComputerSnapshotCachePolicy.canonicalWindowIndexKey(pid: 1001, windowIndex: 0)
        let finderKey = ComputerSnapshotCachePolicy.canonicalWindowIndexKey(pid: 2002, windowIndex: 0)

        XCTAssertNotEqual(chromeKey, finderKey)
        XCTAssertEqual(chromeKey, "pid:1001#window-index:0")
        XCTAssertEqual(finderKey, "pid:2002#window-index:0")

        let chromeQueryKey = ComputerSnapshotCachePolicy.windowIndexKey(query: "Google Chrome", windowIndex: 0)
        let finderQueryKey = ComputerSnapshotCachePolicy.windowIndexKey(query: "Finder", windowIndex: 0)
        XCTAssertNotEqual(chromeQueryKey, finderQueryKey)
    }
}
