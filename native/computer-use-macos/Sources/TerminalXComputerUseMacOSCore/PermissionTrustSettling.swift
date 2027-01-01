import Foundation

public enum PermissionTrustSettling {
    public struct Outcome: Equatable {
        public let settled: Bool
        public let attempts: Int
        public let waitedMs: Int

        public init(settled: Bool, attempts: Int, waitedMs: Int) {
            self.settled = settled
            self.attempts = attempts
            self.waitedMs = waitedMs
        }
    }

    public static let defaultTimeoutMs = 1_500
    public static let defaultIntervalMs = 100
    public static let defaultStartupGraceWindowSeconds: TimeInterval = 3.0

    /// Gates permission settling retries to the process startup grace window
    /// (first 3s after launch) so persistent denials after startup fail fast
    /// instead of burning 1.5-2s on every probe. Passing `noSettle: true`
    /// disables retries immediately.
    public static func effectiveTimeoutMs(
        requestedTimeoutMs: Int,
        processUptimeSeconds: TimeInterval,
        graceWindowSeconds: TimeInterval = defaultStartupGraceWindowSeconds,
        noSettle: Bool = false
    ) -> Int {
        guard !noSettle, requestedTimeoutMs > 0, processUptimeSeconds < graceWindowSeconds else {
            return 0
        }
        let remainingMs = Int(((graceWindowSeconds - max(0, processUptimeSeconds)) * 1_000).rounded(.down))
        return max(0, min(requestedTimeoutMs, remainingMs))
    }

    public static func settle(
        timeoutMs: Int = defaultTimeoutMs,
        intervalMs: Int = defaultIntervalMs,
        sleepMs: (Int) -> Void = { interval in
            Thread.sleep(forTimeInterval: TimeInterval(interval) / 1_000)
        },
        probe: () -> Bool
    ) -> Outcome {
        precondition(timeoutMs >= 0, "timeoutMs must not be negative")
        precondition(intervalMs > 0, "intervalMs must be positive")
        var attempts = 0
        var waitedMs = 0
        while true {
            attempts += 1
            if probe() {
                return Outcome(settled: true, attempts: attempts, waitedMs: waitedMs)
            }
            if waitedMs >= timeoutMs {
                return Outcome(settled: false, attempts: attempts, waitedMs: waitedMs)
            }
            let interval = min(intervalMs, timeoutMs - waitedMs)
            sleepMs(interval)
            waitedMs += interval
        }
    }
}
