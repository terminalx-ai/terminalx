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

  /// The state in a word, beside the mark. The same words as on the desktop.
  public var word: String {
    switch self {
    case .working:
      return "Working"
    case .needsApproval, .needsAnswer:
      return "Needs you"
    case .done:
      return "Done"
    case .error:
      return "Failed"
    case .stale:
      return "Idle"
    }
  }

  public var waits: Bool {
    self == .needsApproval || self == .needsAnswer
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
  /// One session beside others.
  public struct Row: Codable, Hashable, Sendable {
    public var sessionId: String
    public var title: String
    public var status: String
    public var sinceMs: Double

    public init(sessionId: String, title: String, status: String, sinceMs: Double) {
      self.sessionId = sessionId
      self.title = title
      self.status = status
      self.sinceMs = sinceMs
    }

    public var visualState: TxAgentVisualState {
      TxAgentVisualState(status: status)
    }

    public var sinceDate: Date {
      Date(timeIntervalSince1970: sinceMs / 1000.0)
    }
  }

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
    // Added later, so each may be missing from an update made by an older app.
    /// The session the card is about. It changes while the activity lives, as its attributes cannot.
    public var sessionId: String?
    /// Its name, where the title also says its state.
    public var name: String?
    public var project: String?
    public var waiting: Int?
    public var working: Int?
    public var sinceMs: Double?
    public var rows: [Row]?

    public init(
      status: String,
      title: String,
      detail: String,
      shortChip: String = "Working",
      hostLabel: String = "TerminalX",
      privacyMode: String = "everything",
      redacted: Bool = false,
      allowInlineActions: Bool = false,
      accentColorHex: String = "#7db0ff",
      progress: Double?,
      updatedAtMs: Double,
      sessionId: String? = nil,
      name: String? = nil,
      project: String? = nil,
      waiting: Int? = nil,
      working: Int? = nil,
      sinceMs: Double? = nil,
      rows: [Row]? = nil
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
      self.sessionId = sessionId
      self.name = name
      self.project = project
      self.waiting = waiting
      self.working = working
      self.sinceMs = sinceMs
      self.rows = rows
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

    public var sinceDate: Date? {
      sinceMs.map { Date(timeIntervalSince1970: $0 / 1000.0) }
    }

    /// How many sessions the leading state is about, when that is worth a number.
    public var count: Int? {
      let many = visualState.waits ? waiting : visualState == .working ? working : nil
      guard let many, many > 1 else { return nil }
      return many
    }
  }

  public var sessionId: String
  public var hostName: String

  public init(sessionId: String, hostName: String) {
    self.sessionId = sessionId
    self.hostName = hostName
  }

  /// Opens a session in the app. Without one it is the session the activity was started for.
  public static func link(to sessionId: String, action: String? = nil) -> URL? {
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

  public func deepLinkURL(action: String? = nil) -> URL? {
    Self.link(to: sessionId, action: action)
  }
}
#endif
