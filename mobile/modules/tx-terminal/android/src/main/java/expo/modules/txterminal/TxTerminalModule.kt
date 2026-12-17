// MIT License — Adapted for TerminalX Mobile from Orca (`stablyai/orca`, Copyright (c) 2026 Lovecast Inc., MIT License; see THIRD-PARTY-NOTICES.md).
package expo.modules.txterminal

import android.content.Context
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.viewevent.EventDispatcher
import expo.modules.kotlin.views.ExpoView

class TxTerminalView(context: Context, appContext: AppContext) : ExpoView(context, appContext) {
  val onInput by EventDispatcher()
  val onResize by EventDispatcher()
  val onCapture by EventDispatcher()
  val onPaste by EventDispatcher()

  var terminalKey: String = ""
  var fontSize: Double = 13.0
  var fontFamily: String = "monospace"
  var readOnly: Boolean = false
  var autoFocus: Boolean = false
  var backgroundColorHex: String = "#171719"
  var foregroundColorHex: String = "#e6e6e6"

  private val bufferLock = Any()
  private val outputBuffer = StringBuilder()

  fun writeOutput(data: String, reset: Boolean) {
    synchronized(bufferLock) {
      if (reset) {
        outputBuffer.setLength(0)
      }
      outputBuffer.append(data)
    }
  }

  fun resetInputField() {
    // Hook for Android InputConnection / libghostty-vt JNI reset.
  }

  fun captureVisibleOutput(): String {
    val snapshot = synchronized(bufferLock) { outputBuffer.toString() }
    onCapture(mapOf("text" to snapshot))
    return snapshot
  }
}

class TxTerminalModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("TxTerminalSurface")

    Constants(
      "engine" to "libghostty-vt",
      "hardwareKeyRevision" to 1,
      "outputRevision" to 1,
    )

    View(TxTerminalView::class) {
      AsyncFunction("writeOutput") { view: TxTerminalView, data: String, reset: Boolean ->
        view.writeOutput(data, reset)
      }

      AsyncFunction("resetInput") { view: TxTerminalView ->
        view.resetInputField()
      }

      AsyncFunction("captureVisible") { view: TxTerminalView ->
        view.captureVisibleOutput()
      }

      Prop("terminalKey") { view: TxTerminalView, value: String ->
        view.terminalKey = value
      }

      Prop("fontSize") { view: TxTerminalView, value: Double ->
        view.fontSize = value
      }

      Prop("fontFamily") { view: TxTerminalView, value: String ->
        view.fontFamily = value
      }

      Prop("readOnly") { view: TxTerminalView, value: Boolean ->
        view.readOnly = value
      }

      Prop("autoFocus") { view: TxTerminalView, value: Boolean ->
        view.autoFocus = value
      }

      Prop("backgroundColor") { view: TxTerminalView, value: String ->
        view.backgroundColorHex = value
      }

      Prop("foregroundColor") { view: TxTerminalView, value: String ->
        view.foregroundColorHex = value
      }

      Events("onInput", "onResize", "onCapture", "onPaste")
    }
  }
}
