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
    public var progress: Double?
    public var updatedAtMs: Double

    public init(status: String, title: String, detail: String, progress: Double?, updatedAtMs: Double) {
      self.status = status
      self.title = title
      self.detail = detail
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
        let progress = payload["progress"] as? Double
        let updatedAtMs = payload["updatedAtMs"] as? Double ?? (Date().timeIntervalSince1970 * 1000.0)
        let attributes = TxAgentActivityAttributes(sessionId: sessionId, hostName: hostName)
        let state = TxAgentActivityAttributes.ContentState(
          status: status,
          title: title,
          detail: detail,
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
        let progress = payload["progress"] as? Double
        let updatedAtMs = payload["updatedAtMs"] as? Double ?? (Date().timeIntervalSince1970 * 1000.0)
        let state = TxAgentActivityAttributes.ContentState(
          status: status,
          title: title,
          detail: detail,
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
