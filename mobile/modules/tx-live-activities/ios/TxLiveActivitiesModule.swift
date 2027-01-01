// MIT License — TerminalX Mobile ActivityKit Live Activities Expo module.
import ExpoModulesCore
import Foundation

#if canImport(ActivityKit)
import ActivityKit
#endif

public final class TxLiveActivitiesModule: Module {
  private var activeSessionOnScreen: String?

  #if canImport(ActivityKit)
  @available(iOS 16.1, *)
  private func buildContentState(
    payload: [String: Any],
    fallbackHostName: String
  ) -> (state: TxAgentActivityAttributes.ContentState, safeHostName: String)? {
    guard let status = payload["status"] as? String,
          let title = payload["title"] as? String
    else { return nil }

    let visualState = TxAgentVisualState(status: status)
    let detail = payload["detail"] as? String ?? ""
    let privacyMode = payload["privacyMode"] as? String ?? "everything"
    let redacted = payload["redacted"] as? Bool ?? (privacyMode != "everything")
    let shortChip = payload["shortChip"] as? String ?? (privacyMode == "nothing" ? (visualState == .done ? "Done" : "Active") : visualState.defaultShortChip)
    let allowInlineActions = payload["allowInlineActions"] as? Bool ?? false
    let accentColorHex = payload["accentColorHex"] as? String ?? "#7db0ff"
    let rawHostName = payload["hostName"] as? String ?? fallbackHostName
    let safeHostName = privacyMode == "everything" ? rawHostName : "TerminalX"
    let progress = payload["progress"] as? Double
    let updatedAtMs = payload["updatedAtMs"] as? Double ?? (Date().timeIntervalSince1970 * 1000.0)

    let rows = (payload["rows"] as? [[String: Any]])?.compactMap { row -> TxAgentActivityAttributes.Row? in
      guard let sessionId = row["sessionId"] as? String,
            let title = row["title"] as? String,
            let status = row["status"] as? String,
            let sinceMs = row["sinceMs"] as? Double
      else { return nil }
      return TxAgentActivityAttributes.Row(sessionId: sessionId, title: title, status: status, sinceMs: sinceMs)
    }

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
      updatedAtMs: updatedAtMs,
      sessionId: payload["sessionId"] as? String,
      name: privacyMode == "nothing" ? nil : payload["sessionTitle"] as? String,
      project: privacyMode == "everything" ? payload["projectName"] as? String : nil,
      waiting: payload["waiting"] as? Int,
      working: payload["working"] as? Int,
      sinceMs: payload["sinceMs"] as? Double,
      // Names are what this level leaves out, whatever was sent.
      rows: privacyMode == "nothing" ? nil : rows
    )
    return (state, safeHostName)
  }

  /// From then on the system itself marks the activity as out of date, with the app closed and no network.
  private func staleDate(_ payload: [String: Any]) -> Date? {
    (payload["staleAtMs"] as? Double).map { Date(timeIntervalSince1970: $0 / 1000.0) }
  }
  #endif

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

    Function("showsAllSessions") { () -> Bool in
      true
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
              let built = self.buildContentState(payload: payload, fallbackHostName: hostName)
        else { return nil }

        let attributes = TxAgentActivityAttributes(sessionId: sessionId, hostName: built.safeHostName)
        if #available(iOS 16.2, *) {
          let content = ActivityContent(state: built.state, staleDate: self.staleDate(payload))
          do {
            let activity = try Activity<TxAgentActivityAttributes>.request(
              attributes: attributes,
              content: content,
              pushType: .token
            )
            return activity.id
          } catch {
            // Fall back to local-only Live Activities on simulators and builds without push entitlement.
            let activity = try Activity<TxAgentActivityAttributes>.request(
              attributes: attributes,
              content: content,
              pushType: nil
            )
            return activity.id
          }
        } else {
          do {
            let activity = try Activity<TxAgentActivityAttributes>.request(
              attributes: attributes,
              contentState: built.state,
              pushType: .token
            )
            return activity.id
          } catch {
            let activity = try Activity<TxAgentActivityAttributes>.request(
              attributes: attributes,
              contentState: built.state,
              pushType: nil
            )
            return activity.id
          }
        }
      }
      #endif
      return nil
    }

    AsyncFunction("updateActivity") { (activityId: String, payload: [String: Any]) -> Bool in
      #if canImport(ActivityKit)
      if #available(iOS 16.1, *) {
        guard let activity = Activity<TxAgentActivityAttributes>.activities.first(where: { $0.id == activityId }),
              let built = self.buildContentState(payload: payload, fallbackHostName: activity.attributes.hostName)
        else { return false }

        if #available(iOS 16.2, *) {
          let content = ActivityContent(state: built.state, staleDate: self.staleDate(payload))
          await activity.update(content)
        } else {
          await activity.update(using: built.state)
        }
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
        if #available(iOS 16.2, *) {
          await activity.end(nil, dismissalPolicy: policy)
        } else {
          await activity.end(dismissalPolicy: policy)
        }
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
          if #available(iOS 16.2, *) {
            await activity.end(nil, dismissalPolicy: .immediate)
          } else {
            await activity.end(dismissalPolicy: .immediate)
          }
        }
        return activities.count
      }
      #endif
      return 0
    }
  }
}
