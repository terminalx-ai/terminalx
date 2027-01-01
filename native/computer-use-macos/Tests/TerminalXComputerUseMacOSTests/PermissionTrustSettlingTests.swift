import Testing
@testable import TerminalXComputerUseMacOSCore

@Suite("PermissionTrustSettling")
struct PermissionTrustSettlingTests {
    @Test("already-trusted probe returns immediately")
    func immediateSuccess() {
        var sleeps: [Int] = []
        let outcome = PermissionTrustSettling.settle(
            sleepMs: { sleeps.append($0) },
            probe: { true }
        )

        #expect(outcome == .init(settled: true, attempts: 1, waitedMs: 0))
        #expect(sleeps.isEmpty)
    }

    @Test("transient denial settles after retries")
    func lateGrant() {
        var calls = 0
        var sleeps: [Int] = []
        let outcome = PermissionTrustSettling.settle(
            sleepMs: { sleeps.append($0) },
            probe: {
                calls += 1
                return calls >= 4
            }
        )

        #expect(outcome == .init(settled: true, attempts: 4, waitedMs: 300))
        #expect(sleeps == [100, 100, 100])
    }

    @Test("persistent denial stops at the timeout")
    func neverGranted() {
        let outcome = PermissionTrustSettling.settle(
            timeoutMs: 1_000,
            intervalMs: 300,
            sleepMs: { _ in },
            probe: { false }
        )

        #expect(outcome == .init(settled: false, attempts: 5, waitedMs: 1_000))
    }

    @Test("final interval is clamped to the timeout")
    func clampsFinalInterval() {
        var sleeps: [Int] = []
        let outcome = PermissionTrustSettling.settle(
            timeoutMs: 250,
            intervalMs: 100,
            sleepMs: { sleeps.append($0) },
            probe: { false }
        )

        #expect(sleeps == [100, 100, 50])
        #expect(outcome == .init(settled: false, attempts: 4, waitedMs: 250))
    }

    @Test("startup grace window gates retries after launch and honors noSettle")
    func startupGraceWindowGating() {
        // Fresh launch within 3s grace window keeps requested timeout (clamped to remaining grace).
        #expect(PermissionTrustSettling.effectiveTimeoutMs(
            requestedTimeoutMs: 1_500,
            processUptimeSeconds: 0.2
        ) == 1_500)
        #expect(PermissionTrustSettling.effectiveTimeoutMs(
            requestedTimeoutMs: 2_000,
            processUptimeSeconds: 2.75
        ) == 250)

        // Past startup grace window fails fast (0ms timeout, 1 probe).
        #expect(PermissionTrustSettling.effectiveTimeoutMs(
            requestedTimeoutMs: 2_000,
            processUptimeSeconds: 3.0
        ) == 0)
        #expect(PermissionTrustSettling.effectiveTimeoutMs(
            requestedTimeoutMs: 1_500,
            processUptimeSeconds: 45.0
        ) == 0)

        // Explicit --no-settle always fails fast even at t=0.
        #expect(PermissionTrustSettling.effectiveTimeoutMs(
            requestedTimeoutMs: 2_000,
            processUptimeSeconds: 0.0,
            noSettle: true
        ) == 0)
    }
}
