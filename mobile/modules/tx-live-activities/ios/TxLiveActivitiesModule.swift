// MIT License — TerminalX Mobile ActivityKit Live Activities contract.
import ExpoModulesCore
import Foundation

#if canImport(ActivityKit)
import ActivityKit

@available(iOS 16.1, *)
public struct TxAgentActivityAttributes: ActivityAttributes {
  public struct ContentState: Codable, Hashable {
    public var status: String
    public var title: String
    public var detail: String
    public var shortChip: String
    public var hostLabel: String
    public var privacyMode: String
    public var redacted: Bool
    public var allowInlineActions: Bool
    public var accentColorHex: String
    public var progress: Double?
    public var updatedAtMs: Double

    public init(
      status: String,
      title: String,
      detail: String,
      shortChip: String = "Working",
      hostLabel: String = "TerminalX",
      privacyMode: String = "everything",
      redacted: Bool = false,
      allowInlineActions: Bool = false,
      accentColorHex: String = "#5b8def",
      progress: Double?,
      updatedAtMs: Double
    ) {
      self.status = status
      self.title = title
      self.detail = detail
      self.shortChip = shortChip
      self.hostLabel = hostLabel
      self.privacyMode = privacyMode
      self.redacted = redacted
      self.allowInlineActions = allowInlineActions
      self.accentColorHex = accentColorHex
      self.progress = progress
      self.updatedAtMs = updatedAtMs
    }
  }

  public var sessionId: String
  public var hostName: String

  public init(sessionId: String, hostName: String) {
    self.sessionId = sessionId
    self.hostName = hostName
  }
}
#endif

public final class TxLiveActivitiesModule: Module {
  private var activeSessionOnScreen: String?

  public func definition() -> ModuleDefinition {
    Name("TxLiveActivities")

    Function("areActivitiesEnabled") { () -> Bool in
      #if canImport(ActivityKit)
      if #available(iOS 16.1, *) {
        return ActivityAuthorizationInfo().areActivitiesEnabled
      }
      #endif
      return false
    }

    Function("setActiveSessionOnScreen") { (sessionId: String?) in
      self.activeSessionOnScreen = sessionId
    }

    AsyncFunction("startActivity") { (payload: [String: Any]) -> String? in
      #if canImport(ActivityKit)
      if #available(iOS 16.1, *) {
        guard ActivityAuthorizationInfo().areActivitiesEnabled,
              let sessionId = payload["sessionId"] as? String,
              let hostName = payload["hostName"] as? String,
              let status = payload["status"] as? String,
              let title = payload["title"] as? String
        else { return nil }

        let detail = payload["detail"] as? String ?? ""
        let shortChip = payload["shortChip"] as? String ?? "Working"
        let privacyMode = payload["privacyMode"] as? String ?? "everything"
        let redacted = payload["redacted"] as? Bool ?? (privacyMode != "everything")
        let allowInlineActions = payload["allowInlineActions"] as? Bool ?? false
        let accentColorHex = payload["accentColorHex"] as? String ?? "#5b8def"
        let progress = payload["progress"] as? Double
        let updatedAtMs = payload["updatedAtMs"] as? Double ?? (Date().timeIntervalSince1970 * 1000.0)
        let safeHostName = privacyMode == "everything" ? hostName : "TerminalX"
        let attributes = TxAgentActivityAttributes(sessionId: sessionId, hostName: safeHostName)
        let state = TxAgentActivityAttributes.ContentState(
          status: status,
          title: title,
          detail: detail,
          shortChip: shortChip,
          hostLabel: safeHostName,
          privacyMode: privacyMode,
          redacted: redacted,
          allowInlineActions: privacyMode == "everything" && allowInlineActions,
          accentColorHex: accentColorHex,
          progress: progress,
          updatedAtMs: updatedAtMs
        )
        let activity = try Activity<TxAgentActivityAttributes>.request(
          attributes: attributes,
          contentState: state,
          pushType: .token
        )
        return activity.id
      }
      #endif
      return nil
    }

    AsyncFunction("updateActivity") { (activityId: String, payload: [String: Any]) -> Bool in
      #if canImport(ActivityKit)
      if #available(iOS 16.1, *) {
        guard let activity = Activity<TxAgentActivityAttributes>.activities.first(where: { $0.id == activityId }),
              let status = payload["status"] as? String,
              let title = payload["title"] as? String
        else { return false }

        let detail = payload["detail"] as? String ?? ""
        let shortChip = payload["shortChip"] as? String ?? "Working"
        let privacyMode = payload["privacyMode"] as? String ?? "everything"
        let redacted = payload["redacted"] as? Bool ?? (privacyMode != "everything")
        let allowInlineActions = payload["allowInlineActions"] as? Bool ?? false
        let accentColorHex = payload["accentColorHex"] as? String ?? "#5b8def"
        let rawHostName = payload["hostName"] as? String ?? activity.attributes.hostName
        let safeHostName = privacyMode == "everything" ? rawHostName : "TerminalX"
        let progress = payload["progress"] as? Double
        let updatedAtMs = payload["updatedAtMs"] as? Double ?? (Date().timeIntervalSince1970 * 1000.0)
        let state = TxAgentActivityAttributes.ContentState(
          status: status,
          title: title,
          detail: detail,
          shortChip: shortChip,
          hostLabel: safeHostName,
          privacyMode: privacyMode,
          redacted: redacted,
          allowInlineActions: privacyMode == "everything" && allowInlineActions,
          accentColorHex: accentColorHex,
          progress: progress,
          updatedAtMs: updatedAtMs
        )
        await activity.update(using: state)
        return true
      }
      #endif
      return false
    }

    AsyncFunction("endActivity") { (activityId: String, dismissalPolicy: String) -> Bool in
      #if canImport(ActivityKit)
      if #available(iOS 16.1, *) {
        guard let activity = Activity<TxAgentActivityAttributes>.activities.first(where: { $0.id == activityId }) else {
          return false
        }
        let policy: ActivityUIDismissalPolicy = dismissalPolicy == "immediate" ? .immediate : .default
        await activity.end(dismissalPolicy: policy)
        return true
      }
      #endif
      return false
    }

    AsyncFunction("endAllActivities") { () -> Int in
      #if canImport(ActivityKit)
      if #available(iOS 16.1, *) {
        let activities = Activity<TxAgentActivityAttributes>.activities
        for activity in activities {
          await activity.end(dismissalPolicy: .immediate)
        }
        return activities.count
      }
      #endif
      return 0
    }
  }
}
