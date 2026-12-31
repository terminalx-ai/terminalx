// MIT License — TerminalX Mobile WidgetKit Live Activity views (Lock Screen & Dynamic Island).
// One activity stands for every session, led by what needs the person most (`live-activity-group.ts`).
// The system owns the island's shape and movement; what is in it is drawn here, with the app's own
// four-dot mark, words and colours. Nothing here can move by itself except a clock.
import Foundation

#if canImport(ActivityKit) && canImport(WidgetKit) && canImport(SwiftUI)
import ActivityKit
import SwiftUI
import WidgetKit

// MARK: - Colours

/// The app's colours in the dark (`src/ui/theme.tsx`): the island is black, and the card on the Lock Screen is too.
@available(iOS 16.1, *)
private enum TxInk {
  static let strong = Color.white
  static let muted = Color.white.opacity(0.70)
  static let control = Color.white.opacity(0.13)
  static let quiet = Color(red: 0.67, green: 0.67, blue: 0.67)

  static func tone(_ state: TxAgentVisualState) -> Color {
    switch state {
    case .working:
      return Color(red: 0.490, green: 0.690, blue: 1.0)
    case .needsApproval, .needsAnswer:
      return Color(red: 0.949, green: 0.725, blue: 0.353)
    case .done:
      return Color(red: 0.384, green: 0.851, blue: 0.569)
    case .error:
      return Color(red: 1.0, green: 0.478, blue: 0.478)
    case .stale:
      return quiet
    }
  }
}

// MARK: - What it says

/// The activity as it is to be drawn now. Past its date nothing in it is claimed to be true any more.
@available(iOS 16.1, *)
private struct TxGlance {
  let state: TxAgentActivityAttributes.ContentState
  let isOld: Bool
  let sessionId: String

  init(_ context: ActivityViewContext<TxAgentActivityAttributes>) {
    state = context.state
    if #available(iOS 16.2, *) {
      // What is over stays true. Only work and requests can have gone on without the phone hearing of it.
      isOld = context.isStale && (context.state.visualState == .working || context.state.visualState.waits)
    } else {
      isOld = false
    }
    sessionId = context.state.sessionId ?? context.attributes.sessionId
  }

  var visual: TxAgentVisualState {
    isOld ? .stale : state.visualState
  }

  var word: String {
    if isOld { return "Not updated" }
    if state.visualState == .working, let count = state.count { return "\(count) working" }
    return state.visualState.word
  }

  /// The other side of the camera: how many more there are.
  var note: String? {
    if isOld { return nil }
    if state.visualState.waits {
      if let count = state.count { return "1 of \(count)" }
      if let working = state.working, working > 0 { return "\(working) working" }
    }
    return nil
  }

  /// A clock the system counts on by itself: no update from us, and none missed.
  var clock: Date? {
    !isOld && state.visualState == .working && state.count == nil ? state.sinceDate : nil
  }

  /// Several sessions and none that asks: the list says more than one name.
  var rows: [TxAgentActivityAttributes.Row] {
    guard let rows = state.rows, rows.count > 1, !state.visualState.waits || isOld else { return [] }
    return Array(rows.prefix(3))
  }

  /// The session's name alone: the word beside the mark already says its state.
  var title: String {
    state.name ?? state.title
  }

  /// Opens the session, which is all it does: the whole request is there to read before it is answered.
  var button: String? {
    guard !isOld, state.allowInlineActions, !state.redacted else { return nil }
    switch state.visualState {
    case .needsApproval:
      return "Review"
    case .needsAnswer:
      return "Answer"
    default:
      return nil
    }
  }

  var link: URL? {
    TxAgentActivityAttributes.link(to: sessionId)
  }

  var spoken: String {
    [word, note, title, state.detail].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: ". ")
  }
}

// MARK: - Parts

/// Four dots in a plus, as everywhere in the app; a tick when the work is done.
@available(iOS 16.1, *)
private struct TxMark: View {
  let state: TxAgentVisualState
  var size: CGFloat = 16
  var tint: Color?

  var body: some View {
    let color = tint ?? TxInk.tone(state)
    ZStack {
      if state == .done {
        TxTick()
          .stroke(color, style: StrokeStyle(lineWidth: size * 0.12, lineCap: .round, lineJoin: .round))
      } else {
        ForEach(0..<4, id: \.self) { arm in
          Circle()
            .fill(color)
            .frame(width: size * 0.2375, height: size * 0.2375)
            .offset(y: -size * 0.325)
            .rotationEffect(.degrees(Double(arm) * 90))
        }
      }
    }
    .frame(width: size, height: size)
    .accessibilityHidden(true)
  }
}

@available(iOS 16.1, *)
private struct TxTick: Shape {
  func path(in rect: CGRect) -> Path {
    var path = Path()
    path.move(to: CGPoint(x: rect.width * 0.2125, y: rect.height * 0.5375))
    path.addLine(to: CGPoint(x: rect.width * 0.4, y: rect.height * 0.725))
    path.addLine(to: CGPoint(x: rect.width * 0.7875, y: rect.height * 0.2875))
    return path
  }
}

/// What stands at the end of the first line: a number, a clock, or when it was last true.
@available(iOS 16.1, *)
private struct TxNote: View {
  let glance: TxGlance

  var body: some View {
    Group {
      if glance.isOld {
        Text("since ") + Text(glance.state.updatedDate, style: .time)
      } else if let clock = glance.clock {
        Text(clock, style: .timer)
          .multilineTextAlignment(.trailing)
      } else if let note = glance.note {
        Text(note)
      }
    }
    .font(.footnote)
    .monospacedDigit()
    .foregroundStyle(TxInk.muted)
    .lineLimit(1)
  }
}

@available(iOS 16.1, *)
private struct TxRows: View {
  let glance: TxGlance
  let isDimmed: Bool

  var body: some View {
    VStack(spacing: 10) {
      ForEach(glance.rows, id: \.sessionId) { row in
        let state: TxAgentVisualState = glance.isOld ? .stale : row.visualState
        if let link = TxAgentActivityAttributes.link(to: row.sessionId) {
          Link(destination: link) {
            HStack(spacing: 10) {
              Circle()
                .fill(isDimmed ? TxInk.quiet : TxInk.tone(state))
                .frame(width: 6, height: 6)
              Text(row.title)
                .font(.subheadline.weight(.medium))
                .foregroundStyle(isDimmed ? TxInk.quiet : TxInk.strong)
                .lineLimit(1)
              Spacer(minLength: 8)
              if !glance.isOld && row.visualState == .working {
                Text(row.sinceDate, style: .timer)
                  .font(.footnote)
                  .monospacedDigit()
                  .multilineTextAlignment(.trailing)
                  .foregroundStyle(TxInk.muted)
                  .frame(maxWidth: 72, alignment: .trailing)
              } else {
                Text(glance.isOld ? "Was \(row.visualState.word.lowercased())" : row.visualState.word)
                  .font(.footnote)
                  .foregroundStyle(TxInk.muted)
                  .lineLimit(1)
              }
            }
          }
        }
      }
    }
  }
}

@available(iOS 16.1, *)
private struct TxOpenButton: View {
  let label: String
  let link: URL
  let isDimmed: Bool
  var fills = true

  var body: some View {
    Link(destination: link) {
      Text(label)
        .font(.subheadline.weight(.semibold))
        .foregroundStyle(isDimmed ? TxInk.quiet : Color.black)
        .lineLimit(1)
        .padding(.horizontal, 20)
        .frame(maxWidth: fills ? .infinity : nil, minHeight: 36)
        .background(
          Capsule(style: .continuous)
            .fill(isDimmed ? Color.clear : Color.white)
        )
        .overlay(
          Capsule(style: .continuous)
            .strokeBorder(TxInk.quiet.opacity(isDimmed ? 0.5 : 0), lineWidth: 1)
        )
    }
  }
}

/// What is under the first line, the same in the island and on the Lock Screen.
@available(iOS 16.1, *)
private struct TxBody: View {
  let glance: TxGlance
  var isDimmed = false

  private var words: some View {
    VStack(alignment: .leading, spacing: 2) {
      HStack(alignment: .firstTextBaseline, spacing: 8) {
        Text(glance.title)
          .font(.subheadline.weight(.semibold))
          .foregroundStyle(isDimmed ? TxInk.quiet : TxInk.strong)
          .lineLimit(1)
        if let project = glance.state.project {
          Spacer(minLength: 0)
          Text(project)
            .font(.footnote)
            .foregroundStyle(TxInk.muted)
            .lineLimit(1)
        }
      }
      if !glance.isOld && !glance.state.detail.isEmpty {
        Text(glance.state.detail)
          .font(glance.state.visualState == .needsApproval && !glance.state.redacted ? .footnote.monospaced() : .footnote)
          .foregroundStyle(TxInk.muted)
          .lineLimit(2)
      }
    }
    .frame(maxWidth: .infinity, alignment: .leading)
  }

  var body: some View {
    if !glance.rows.isEmpty {
      TxRows(glance: glance, isDimmed: isDimmed)
    } else if let label = glance.button, let link = glance.link {
      // On an iPad and an unfolded iPhone Duo there is room for the button beside the words.
      ViewThatFits(in: .horizontal) {
        HStack(spacing: 16) {
          words
          TxOpenButton(label: label, link: link, isDimmed: isDimmed, fills: false)
            .fixedSize()
        }
        // By its ideal width a view is chosen, and that of a long line is the whole line: only the room counts here.
        .frame(minWidth: 480, idealWidth: 480, maxWidth: .infinity)
        VStack(spacing: 10) {
          words
          TxOpenButton(label: label, link: link, isDimmed: isDimmed)
        }
      }
    } else {
      words
    }
  }
}

// MARK: - Lock Screen / Banner View

@available(iOS 16.1, *)
public struct TerminalXLockScreenActivityView: View {
  /// The always-on display: no filled shapes and no colour while it is dimmed.
  @Environment(\.isLuminanceReduced) private var isDimmed
  public let context: ActivityViewContext<TxAgentActivityAttributes>

  public init(context: ActivityViewContext<TxAgentActivityAttributes>) {
    self.context = context
  }

  public var body: some View {
    let glance = TxGlance(context)
    VStack(alignment: .leading, spacing: 10) {
      HStack(spacing: 9) {
        TxMark(state: glance.visual, tint: isDimmed ? TxInk.quiet : nil)
        Text(glance.word)
          .font(.footnote.weight(.semibold))
          .foregroundStyle(isDimmed ? TxInk.quiet : TxInk.tone(glance.visual))
          .lineLimit(1)
        Spacer(minLength: 8)
        TxNote(glance: glance)
      }
      TxBody(glance: glance, isDimmed: isDimmed)
    }
    .padding(.horizontal, 18)
    .padding(.vertical, 14)
    // The system cuts what is taller than 160 points; past this size the words no longer fit in that.
    .dynamicTypeSize(...DynamicTypeSize.accessibility1)
    .accessibilityElement(children: .combine)
    .accessibilityLabel(glance.spoken)
  }
}

// MARK: - WidgetKit ActivityConfiguration

@available(iOS 16.1, *)
public struct TerminalXAgentActivityWidget: Widget {
  public init() {}

  public var body: some WidgetConfiguration {
    ActivityConfiguration(for: TxAgentActivityAttributes.self) { context in
      TerminalXLockScreenActivityView(context: context)
        .activityBackgroundTint(Color.black)
        .activitySystemActionForegroundColor(Color.white)
        .widgetURL(TxGlance(context).link)
    } dynamicIsland: { context in
      let glance = TxGlance(context)

      return DynamicIsland {
        DynamicIslandExpandedRegion(.leading) {
          HStack(spacing: 8) {
            TxMark(state: glance.visual)
            Text(glance.word)
              .font(.footnote.weight(.semibold))
              .foregroundStyle(TxInk.tone(glance.visual))
              .lineLimit(1)
          }
          .padding(.leading, 6)
        }

        DynamicIslandExpandedRegion(.trailing) {
          TxNote(glance: glance)
            .padding(.trailing, 6)
        }

        DynamicIslandExpandedRegion(.bottom) {
          TxBody(glance: glance)
            .padding(.horizontal, 6)
            .padding(.top, 4)
            .dynamicTypeSize(...DynamicTypeSize.xxLarge)
        }
      } compactLeading: {
        TxMark(state: glance.visual)
          .padding(.leading, 2)
      } compactTrailing: {
        TxCompactNumber(glance: glance)
      } minimal: {
        TxMark(state: glance.visual)
      }
      .widgetURL(glance.link)
      .keylineTint(TxInk.tone(glance.visual))
    }
  }
}

/// How many, how long, or since when: whatever says the most in the width of a few digits.
@available(iOS 16.1, *)
private struct TxCompactNumber: View {
  let glance: TxGlance

  var body: some View {
    Group {
      if glance.isOld {
        Text(glance.state.updatedDate, style: .time)
      } else if let clock = glance.clock {
        // A clock asks for room for hours it may never show.
        Text(clock, style: .timer)
          .frame(maxWidth: 48)
          .multilineTextAlignment(.trailing)
      } else if glance.state.visualState.waits {
        Text("\(max(glance.state.waiting ?? 1, 1))")
      } else if let count = glance.state.count {
        Text("\(count)")
      }
    }
    .font(.footnote.weight(.semibold))
    .monospacedDigit()
    .foregroundStyle(TxInk.tone(glance.visual))
    .lineLimit(1)
    .accessibilityLabel(glance.spoken)
  }
}

#if TERMINALX_WIDGET_EXTENSION
@main
#endif
@available(iOS 16.1, *)
public struct TerminalXLiveActivityWidgetBundle: WidgetBundle {
  public init() {}

  public var body: some Widget {
    TerminalXAgentActivityWidget()
  }
}
#endif
