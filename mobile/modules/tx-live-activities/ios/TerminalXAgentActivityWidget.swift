// MIT License — TerminalX Mobile WidgetKit Live Activity views (Lock Screen & Dynamic Island).
// Renders Onyx dark/light surfaces and semantic status states (`working`, `needs_approval`,
// `needs_answer`, `done`, `error`, `stale`) matching `TxAgentActivityAttributes`.
import Foundation

#if canImport(ActivityKit) && canImport(WidgetKit) && canImport(SwiftUI)
import ActivityKit
import SwiftUI
import WidgetKit

// MARK: - Onyx Dark / Light Design Tokens

@available(iOS 16.1, *)
private struct TxOnyxActivityPalette {
  let background: Color
  let surface: Color
  let pillBackground: Color
  let ink: Color
  let muted: Color
  let hairline: Color
  let info: Color
  let warning: Color
  let success: Color
  let danger: Color
  let neutral: Color

  static func forScheme(_ scheme: ColorScheme) -> TxOnyxActivityPalette {
    if scheme == .light {
      return TxOnyxActivityPalette(
        background: Color(txHex: "#f8f7f4"),
        surface: Color(txHex: "#ffffff"),
        pillBackground: Color(txHex: "#f2f0ec"),
        ink: Color(txHex: "#29282b"),
        muted: Color(txHex: "#706d70"),
        hairline: Color(txHex: "#29282b").opacity(0.12),
        info: Color(txHex: "#1e40af"),
        warning: Color(txHex: "#78350f"),
        success: Color(txHex: "#14532d"),
        danger: Color(txHex: "#991b1b"),
        neutral: Color(txHex: "#706d70")
      )
    }
    return TxOnyxActivityPalette(
      background: Color(txHex: "#111113"),
      surface: Color(txHex: "#1a1a1d"),
      pillBackground: Color(txHex: "#212124"),
      ink: Color(txHex: "#f2f2f3"),
      muted: Color(txHex: "#a0a0a6"),
      hairline: Color.white.opacity(0.10),
      info: Color(txHex: "#5b8def"),
      warning: Color(txHex: "#d6a744"),
      success: Color(txHex: "#55b979"),
      danger: Color(txHex: "#db695f"),
      neutral: Color(txHex: "#a0a0a6")
    )
  }

  func accent(for state: TxAgentActivityAttributes.ContentState, scheme: ColorScheme) -> Color {
    if state.privacyMode == "nothing" {
      return neutral
    }
    if scheme == .dark, let custom = Color(txOptionalHex: state.accentColorHex) {
      return custom
    }
    switch state.visualState {
    case .working:
      return info
    case .needsApproval, .needsAnswer:
      return warning
    case .done:
      return success
    case .error:
      return danger
    case .stale:
      return neutral
    }
  }
}

@available(iOS 16.1, *)
private extension Color {
  init(txHex hex: String) {
    self = Color(txOptionalHex: hex) ?? Color(red: 0.357, green: 0.553, blue: 0.937)
  }

  init?(txOptionalHex hex: String) {
    let trimmed = hex.trimmingCharacters(in: .whitespacesAndNewlines)
      .replacingOccurrences(of: "#", with: "")
    guard trimmed.count == 6, let value = UInt64(trimmed, radix: 16) else {
      return nil
    }
    let r = Double((value >> 16) & 0xFF) / 255.0
    let g = Double((value >> 8) & 0xFF) / 255.0
    let b = Double(value & 0xFF) / 255.0
    self.init(red: r, green: g, blue: b)
  }
}

// MARK: - Lock Screen / Banner View

@available(iOS 16.1, *)
public struct TerminalXLockScreenActivityView: View {
  @Environment(\.colorScheme) private var colorScheme
  public let context: ActivityViewContext<TxAgentActivityAttributes>

  public init(context: ActivityViewContext<TxAgentActivityAttributes>) {
    self.context = context
  }

  private var state: TxAgentActivityAttributes.ContentState {
    context.state
  }

  private var palette: TxOnyxActivityPalette {
    TxOnyxActivityPalette.forScheme(colorScheme)
  }

  private var accent: Color {
    palette.accent(for: state, scheme: colorScheme)
  }

  public var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      headerRow
      contentBlock
      progressSection
      inlineActionsSection
    }
    .padding(.horizontal, 16)
    .padding(.vertical, 14)
    .background(palette.background)
    .accessibilityElement(children: .combine)
  }

  private var headerRow: some View {
    HStack(spacing: 8) {
      ZStack {
        Circle()
          .fill(accent.opacity(colorScheme == .light ? 0.14 : 0.20))
          .frame(width: 24, height: 24)
        Image(systemName: state.visualState.symbolName)
          .font(.system(size: 11, weight: .semibold))
          .foregroundStyle(accent)
      }

      Text(state.hostLabel)
        .font(.caption.weight(.semibold))
        .foregroundStyle(palette.muted)
        .lineLimit(1)

      Spacer(minLength: 8)

      statusChip
    }
  }

  private var statusChip: some View {
    HStack(spacing: 4) {
      Circle()
        .fill(accent)
        .frame(width: 6, height: 6)
      Text(state.shortChip)
        .font(.caption2.weight(.semibold))
        .foregroundStyle(accent)
        .lineLimit(1)
    }
    .padding(.horizontal, 8)
    .padding(.vertical, 4)
    .background(
      Capsule(style: .continuous)
        .fill(accent.opacity(colorScheme == .light ? 0.12 : 0.18))
    )
    .overlay(
      Capsule(style: .continuous)
        .strokeBorder(accent.opacity(0.28), lineWidth: 0.75)
    )
  }

  private var contentBlock: some View {
    VStack(alignment: .leading, spacing: 4) {
      Text(state.title)
        .font(.subheadline.weight(.semibold))
        .foregroundStyle(palette.ink)
        .lineLimit(1)

      if !state.detail.isEmpty {
        Text(state.detail)
          .font(state.redacted ? .caption : .caption.monospaced())
          .foregroundStyle(palette.muted)
          .lineLimit(2)
      }
    }
  }

  @ViewBuilder
  private var progressSection: some View {
    if !state.redacted && (state.visualState == .working || state.visualState == .done) {
      if let clamped = state.clampedProgress {
        HStack(spacing: 8) {
          ProgressView(value: clamped, total: 1.0)
            .progressViewStyle(.linear)
            .tint(accent)
          Text("\(Int((clamped * 100.0).rounded()))%")
            .font(.caption2.monospacedDigit().weight(.medium))
            .foregroundStyle(palette.muted)
        }
      } else if state.visualState == .working {
        GeometryReader { proxy in
          ZStack(alignment: .leading) {
            Capsule(style: .continuous)
              .fill(palette.pillBackground)
              .frame(height: 4)
            Capsule(style: .continuous)
              .fill(accent)
              .frame(width: max(28, proxy.size.width * 0.36), height: 4)
          }
        }
        .frame(height: 4)
      }
    }
  }

  @ViewBuilder
  private var inlineActionsSection: some View {
    if state.allowInlineActions && !state.redacted {
      if state.visualState == .needsApproval {
        HStack(spacing: 8) {
          if let approveURL = context.attributes.deepLinkURL(action: "approve") {
            Link(destination: approveURL) {
              Label("Review & Allow", systemImage: "checkmark.shield.fill")
                .font(.caption.weight(.semibold))
                .foregroundStyle(colorScheme == .light ? Color.white : Color(txHex: "#1a1204"))
                .frame(maxWidth: .infinity)
                .padding(.vertical, 7)
                .background(
                  RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .fill(accent)
                )
            }
          }
          if let denyURL = context.attributes.deepLinkURL(action: "deny") {
            Link(destination: denyURL) {
              Text("Deny")
                .font(.caption.weight(.semibold))
                .foregroundStyle(palette.ink)
                .padding(.horizontal, 14)
                .padding(.vertical, 7)
                .background(
                  RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .fill(palette.pillBackground)
                )
                .overlay(
                  RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .strokeBorder(palette.hairline, lineWidth: 0.75)
                )
            }
          }
        }
      } else if state.visualState == .needsAnswer, let openURL = context.attributes.deepLinkURL(action: "answer") {
        Link(destination: openURL) {
          Label("Answer in TerminalX", systemImage: "bubble.left.and.text.bubble.right.fill")
            .font(.caption.weight(.semibold))
            .foregroundStyle(palette.ink)
            .frame(maxWidth: .infinity)
            .padding(.vertical, 7)
            .background(
              RoundedRectangle(cornerRadius: 8, style: .continuous)
                .fill(palette.pillBackground)
            )
            .overlay(
              RoundedRectangle(cornerRadius: 8, style: .continuous)
                .strokeBorder(accent.opacity(0.45), lineWidth: 0.75)
            )
        }
      }
    }
  }
}

// MARK: - Dynamic Island Helpers

@available(iOS 16.1, *)
private struct TerminalXIslandExpandedBottomView: View {
  let context: ActivityViewContext<TxAgentActivityAttributes>
  let accent: Color

  private var state: TxAgentActivityAttributes.ContentState {
    context.state
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 6) {
      Text(state.title)
        .font(.subheadline.weight(.semibold))
        .foregroundStyle(Color(txHex: "#f2f2f3"))
        .lineLimit(1)

      if !state.detail.isEmpty {
        Text(state.detail)
          .font(state.redacted ? .caption : .caption.monospaced())
          .foregroundStyle(Color(txHex: "#a0a0a6"))
          .lineLimit(2)
      }

      if !state.redacted, let clamped = state.clampedProgress,
         state.visualState == .working || state.visualState == .done {
        ProgressView(value: clamped, total: 1.0)
          .progressViewStyle(.linear)
          .tint(accent)
      }

      if state.allowInlineActions && !state.redacted {
        if state.visualState == .needsApproval {
          HStack(spacing: 8) {
            if let approveURL = context.attributes.deepLinkURL(action: "approve") {
              Link(destination: approveURL) {
                Text("Allow")
                  .font(.caption2.weight(.semibold))
                  .foregroundStyle(Color(txHex: "#1a1204"))
                  .frame(maxWidth: .infinity)
                  .padding(.vertical, 5)
                  .background(Capsule(style: .continuous).fill(accent))
              }
            }
            if let denyURL = context.attributes.deepLinkURL(action: "deny") {
              Link(destination: denyURL) {
                Text("Deny")
                  .font(.caption2.weight(.semibold))
                  .foregroundStyle(Color(txHex: "#f2f2f3"))
                  .frame(maxWidth: .infinity)
                  .padding(.vertical, 5)
                  .background(Capsule(style: .continuous).fill(Color(txHex: "#212124")))
              }
            }
          }
          .padding(.top, 2)
        } else if state.visualState == .needsAnswer,
                  let answerURL = context.attributes.deepLinkURL(action: "answer") {
          Link(destination: answerURL) {
            Text("Answer")
              .font(.caption2.weight(.semibold))
              .foregroundStyle(Color(txHex: "#1a1204"))
              .frame(maxWidth: .infinity)
              .padding(.vertical, 5)
              .background(Capsule(style: .continuous).fill(accent))
          }
          .padding(.top, 2)
        }
      }
    }
  }
}

// MARK: - WidgetKit ActivityConfiguration

@available(iOS 16.1, *)
public struct TerminalXAgentActivityWidget: Widget {
  public init() {}

  public var body: some WidgetConfiguration {
    ActivityConfiguration(for: TxAgentActivityAttributes.self) { context in
      let darkPalette = TxOnyxActivityPalette.forScheme(.dark)
      let darkAccent = darkPalette.accent(for: context.state, scheme: .dark)
      TerminalXLockScreenActivityView(context: context)
        .activityBackgroundTint(darkPalette.background)
        .activitySystemActionForegroundColor(darkAccent)
        .widgetURL(context.attributes.deepLinkURL())
    } dynamicIsland: { context in
      let state = context.state
      let darkPalette = TxOnyxActivityPalette.forScheme(.dark)
      let accent = darkPalette.accent(for: state, scheme: .dark)
      let compactLabel: String = {
        if !state.redacted, state.visualState == .working, let progress = state.clampedProgress {
          return "\(Int((progress * 100.0).rounded()))%"
        }
        return state.shortChip
      }()

      return DynamicIsland {
        DynamicIslandExpandedRegion(.leading) {
          HStack(spacing: 6) {
            Image(systemName: state.visualState.symbolName)
              .font(.system(size: 13, weight: .semibold))
              .foregroundStyle(accent)
            Text(state.hostLabel)
              .font(.caption2.weight(.semibold))
              .foregroundStyle(darkPalette.muted)
              .lineLimit(1)
          }
          .padding(.leading, 4)
        }

        DynamicIslandExpandedRegion(.trailing) {
          Text(compactLabel)
            .font(.caption2.weight(.semibold))
            .foregroundStyle(accent)
            .padding(.horizontal, 8)
            .padding(.vertical, 3)
            .background(Capsule(style: .continuous).fill(accent.opacity(0.18)))
            .padding(.trailing, 4)
        }

        DynamicIslandExpandedRegion(.bottom) {
          TerminalXIslandExpandedBottomView(context: context, accent: accent)
            .padding(.horizontal, 4)
            .padding(.bottom, 4)
        }
      } compactLeading: {
        Image(systemName: state.visualState.symbolName)
          .font(.system(size: 12, weight: .semibold))
          .foregroundStyle(accent)
          .accessibilityLabel(state.visualState.accessibilityLabel)
      } compactTrailing: {
        Text(compactLabel)
          .font(.caption2.weight(.semibold))
          .foregroundStyle(accent)
          .lineLimit(1)
      } minimal: {
        Image(systemName: state.visualState.symbolName)
          .font(.system(size: 12, weight: .semibold))
          .foregroundStyle(accent)
          .accessibilityLabel(state.visualState.accessibilityLabel)
      }
      .widgetURL(context.attributes.deepLinkURL())
      .keylineTint(accent)
    }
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
