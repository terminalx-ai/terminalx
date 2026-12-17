// MIT License — Adapted for TerminalX Mobile from Orca (`stablyai/orca`, Copyright (c) 2026 Lovecast Inc., MIT License; see THIRD-PARTY-NOTICES.md).
import ExpoModulesCore
import UIKit

/// Native UIKit host view for the `libghostty-vt` terminal viewport.
/// Buffers ANSI output imperatively via `writeOutput(_:reset:)` so large bursts
/// never thrash Fabric prop serialization.
public final class TxTerminalView: ExpoView {
  let onInput = EventDispatcher()
  let onResize = EventDispatcher()
  let onCapture = EventDispatcher()
  let onPaste = EventDispatcher()

  var terminalKey: String = ""
  var initialBuffer: String = "" {
    didSet { pendingInitialBuffer = initialBuffer }
  }
  var fontSize: CGFloat = 13
  var fontFamily: String = "Menlo"
  var readOnly: Bool = false
  var autoFocus: Bool = false
  var backgroundColorHex: String = "#171719"
  var foregroundColorHex: String = "#e6e6e6"

  private var pendingInitialBuffer: String?
  private var outputBuffer: String = ""
  private let lock = NSLock()

  public required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    clipsToBounds = true
  }

  func writeOutput(_ data: String, reset: Bool) {
    lock.lock()
    if reset {
      outputBuffer = data
    } else {
      outputBuffer.append(data)
    }
    lock.unlock()
  }

  func resetInputField() {
    // Hook for native UITextInput/libghostty-vt IME composition reset.
  }

  func applyPendingBuffer() {
    guard let pending = pendingInitialBuffer else { return }
    pendingInitialBuffer = nil
    if !pending.isEmpty {
      writeOutput(pending, reset: true)
    }
  }

  func captureVisibleOutput() -> String {
    lock.lock()
    let snapshot = outputBuffer
    lock.unlock()
    onCapture(["text": snapshot])
    return snapshot
  }
}
