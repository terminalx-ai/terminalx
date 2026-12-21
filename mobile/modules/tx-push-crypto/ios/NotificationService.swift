// MIT License — TerminalX iOS Notification Service Extension.
//
// Decrypts per-device E2EE push notification envelopes (`userInfo["e2ee"]`)
// on-device using the Curve25519 key stored in the shared Keychain Access
// Group (`kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`) so rich titles
// and descriptions display even while the app is closed and the screen is
// locked, without ever exposing plaintext to TerminalX servers or APNs.

import Foundation
import UserNotifications

final class NotificationService: UNNotificationServiceExtension {
  private var contentHandler: ((UNNotificationContent) -> Void)?
  private var bestAttemptContent: UNMutableNotificationContent?

  override func didReceive(
    _ request: UNNotificationRequest,
    withContentHandler contentHandler: @escaping (UNNotificationContent) -> Void
  ) {
    self.contentHandler = contentHandler
    guard let mutable = request.content.mutableCopy() as? UNMutableNotificationContent else {
      contentHandler(request.content)
      return
    }
    self.bestAttemptContent = mutable

    if
      let envelope = mutable.userInfo["e2ee"] as? String,
      !envelope.isEmpty,
      let privateKey = TxPushCryptoCore.loadPrivateKey(),
      let decrypted = TxPushCryptoCore.decryptEnvelope(envelope, privateKey: privateKey)
    {
      let lockScreenShow = TxPushCryptoCore.loadLockScreenShow()
      let formatted = TxPushCryptoCore.format(decrypted, lockScreenShow: lockScreenShow)
      mutable.title = formatted.title
      if let subtitle = formatted.subtitle {
        mutable.subtitle = subtitle
      }
      mutable.body = formatted.body
    }

    contentHandler(mutable)
  }

  override func serviceExtensionTimeWillExpire() {
    if let contentHandler, let bestAttemptContent {
      contentHandler(bestAttemptContent)
    }
  }
}
