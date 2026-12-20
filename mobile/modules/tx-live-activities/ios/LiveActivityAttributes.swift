// MIT License — TerminalX Mobile shared ActivityKit Live Activities attributes.
// Shared between the Expo native module (`TxLiveActivitiesModule.swift`) and the
// WidgetKit Live Activity extension (`TerminalXAgentActivityWidget.swift`).
import Foundation

#if canImport(ActivityKit)
import ActivityKit

@available(iOS 16.1, *)
public enum TxAgentVisualState: String, Codable, Hashable, Sendable {
  case working
  case needsApproval
  case needsAnswer
  case done
  case error
  case stale

  public init(status: String) {
    switch status.lowercased() {
    case "starting", "running", "working":
      self = .working
    case "waiting_for_approval", "needs_approval":
      self = .needsApproval
    case "waiting_for_input", "needs_answer":
      self = .needsAnswer
    case "completed", "done":
      self = .done
    case "failed", "error":
      self = .error
    default:
      self = .stale
    }
  }

  public var symbolName: String {
    switch self {
    case .working:
      return "terminal.fill"
    case .needsApproval:
      return "hand.raised.fill"
    case .needsAnswer:
      return "questionmark.bubble.fill"
    case .done:
      return "checkmark.circle.fill"
    case .error:
      return "exclamationmark.triangle.fill"
    case .stale:
      return "pause.circle.fill"
    }
  }

  public var defaultShortChip: String {
    switch self {
    case .working:
      return "Working"
    case .needsApproval:
      return "Approve"
    case .needsAnswer:
      return "Answer"
    case .done:
      return "Done"
    case .error:
      return "Failed"
    case .stale:
      return "Idle"
    }
  }

  public var accessibilityLabel: String {
    switch self {
    case .working:
      return "Agent working"
    case .needsApproval:
      return "Approval required"
    case .needsAnswer:
      return "Answer required"
    case .done:
      return "Turn complete"
    case .error:
      return "Turn failed"
    case .stale:
      return "Agent idle"
    }
  }
}

@available(iOS 16.1, *)
public struct TxAgentActivityAttributes: ActivityAttributes {
  public struct ContentState: Codable, Hashable, Sendable {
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

    public var visualState: TxAgentVisualState {
      TxAgentVisualState(status: status)
    }

    public var clampedProgress: Double? {
      guard let value = progress, value.isFinite else { return nil }
      return min(max(value, 0.0), 1.0)
    }

    public var updatedDate: Date {
      Date(timeIntervalSince1970: updatedAtMs / 1000.0)
    }
  }

  public var sessionId: String
  public var hostName: String

  public init(sessionId: String, hostName: String) {
    self.sessionId = sessionId
    self.hostName = hostName
  }

  public func deepLinkURL(action: String? = nil) -> URL? {
    let encodedId = sessionId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? sessionId
    var components = URLComponents()
    components.scheme = "terminalx"
    components.host = "session"
    components.path = "/\(encodedId)"
    if let action, !action.isEmpty {
      components.queryItems = [URLQueryItem(name: "action", value: action)]
    }
    return components.url
  }
}
#endif
