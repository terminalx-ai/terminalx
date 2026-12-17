// MIT License — Adapted for TerminalX Mobile from Orca (`stablyai/orca`, Copyright (c) 2026 Lovecast Inc., MIT License; see THIRD-PARTY-NOTICES.md).
import ExpoModulesCore

public final class TxTerminalModule: Module {
  public func definition() -> ModuleDefinition {
    Name("TxTerminalSurface")

    Constants([
      "engine": "libghostty-vt",
      "hardwareKeyRevision": 1,
      "outputRevision": 1,
    ])

    View(TxTerminalView.self) {
      AsyncFunction("writeOutput") { (view: TxTerminalView, data: String, reset: Bool) in
        view.writeOutput(data, reset: reset)
      }

      AsyncFunction("resetInput") { (view: TxTerminalView) in
        view.resetInputField()
      }

      AsyncFunction("captureVisible") { (view: TxTerminalView) -> String in
        view.captureVisibleOutput()
      }

      Prop("terminalKey") { (view: TxTerminalView, terminalKey: String) in
        view.terminalKey = terminalKey
      }

      Prop("initialBuffer") { (view: TxTerminalView, initialBuffer: String) in
        view.initialBuffer = initialBuffer
      }

      Prop("fontSize") { (view: TxTerminalView, fontSize: Double) in
        view.fontSize = CGFloat(fontSize)
      }

      Prop("fontFamily") { (view: TxTerminalView, fontFamily: String) in
        view.fontFamily = fontFamily
      }

      Prop("readOnly") { (view: TxTerminalView, readOnly: Bool) in
        view.readOnly = readOnly
      }

      Prop("autoFocus") { (view: TxTerminalView, autoFocus: Bool) in
        view.autoFocus = autoFocus
      }

      Prop("backgroundColor") { (view: TxTerminalView, backgroundColor: String) in
        view.backgroundColorHex = backgroundColor
      }

      Prop("foregroundColor") { (view: TxTerminalView, foregroundColor: String) in
        view.foregroundColorHex = foregroundColor
      }

      Events("onInput", "onResize", "onCapture", "onPaste")

      OnViewDidUpdateProps { (view: TxTerminalView) in
        view.applyPendingBuffer()
      }
    }
  }
}
