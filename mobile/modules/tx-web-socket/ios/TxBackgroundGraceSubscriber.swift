// MIT License — Ported and adapted for TerminalX Mobile from MIT-licensed open-source reference code.
import ExpoModulesCore
import UIKit

/// Requests a short (~30s) iOS background execution grace window when the app resigns active
/// so in-flight WebSocket frames and brief app switches do not immediately tear down connections.
public final class TxBackgroundGraceSubscriber: ExpoAppDelegateSubscriber {
  private var task = UIBackgroundTaskIdentifier.invalid

  public func applicationWillResignActive(_ application: UIApplication) {
    guard task == .invalid else { return }
    task = application.beginBackgroundTask(withName: "TerminalX connection grace") { [weak self] in
      self?.endTask(application)
    }
  }

  public func applicationDidBecomeActive(_ application: UIApplication) {
    endTask(application)
  }

  private func endTask(_ application: UIApplication) {
    guard task != .invalid else { return }
    application.endBackgroundTask(task)
    task = .invalid
  }
}
