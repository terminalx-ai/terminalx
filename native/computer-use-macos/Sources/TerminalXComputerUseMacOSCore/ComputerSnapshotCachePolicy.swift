import Foundation

public enum ComputerSnapshotCachePolicy {
    public static let maxEntries = 32
    public static let maxAge: TimeInterval = 2 * 60

    public static func isExpired(createdAt: Date, now: Date = Date()) -> Bool {
        now.timeIntervalSince(createdAt) > maxAge
    }

    public static func shouldPrune(entryCount: Int, createdAt: Date, now: Date = Date()) -> Bool {
        entryCount > maxEntries || isExpired(createdAt: createdAt, now: now)
    }

    public static func windowKey(query: String, windowId: UInt32) -> String {
        "\(query.lowercased())#window:\(Int(windowId))"
    }

    public static func canonicalWindowIdKey(_ windowId: UInt32) -> String {
        "window-id:\(Int(windowId))"
    }

    public static func windowIndexKey(query: String, windowIndex: Int) -> String {
        "\(query.lowercased())#windowIndex:\(windowIndex)"
    }

    /// Scoped by app PID so two apps targeting `windowIndex: 0` never poison
    /// each other's cached snapshot entries.
    public static func canonicalWindowIndexKey(pid: Int32, windowIndex: Int) -> String {
        "pid:\(pid)#window-index:\(windowIndex)"
    }

    public static func namespacedKey(namespace: String, key: String) -> String {
        "\(namespace):\(key.lowercased())"
    }

    public static func isExplicitNamespace(_ namespace: String) -> Bool {
        namespace != "default"
    }
}
