// MIT License — Shared E2EE push notification cryptography & Keychain storage
// compiled into both the `TxPushCrypto` Expo module and the
// `TerminalXNotificationService` Notification Service Extension.

import CryptoKit
import Foundation
import Security

public struct TxDecryptedPushPayload: Decodable {
  public let v: Int
  public let title: String
  public let body: String
  public let kind: String
  public let sessionTitle: String?
  public let machineName: String?
}

public struct TxFormattedPushContent {
  public let title: String
  public let subtitle: String?
  public let body: String
}

public enum TxPushCryptoCore {
  private static let keychainService = "com.terminalx.next.mobile.push-e2ee"
  private static let privateKeyAccount = "push-private-key-v1"
  private static let lockScreenAccount = "lock-screen-show-v1"
  private static let infoPlistGroupKey = "TerminalXPushKeychainGroup"
  private static let envelopeVersion: UInt8 = 1
  private static let hkdfInfo = Data("terminalx-push-e2ee/v1".utf8)
  private static let minWireLength = 1 + 32 + 12 + 16

  private static func resolvedAccessGroup() -> String? {
    guard
      let raw = Bundle.main.object(forInfoDictionaryKey: infoPlistGroupKey) as? String
    else {
      return nil
    }
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.isEmpty || trimmed.contains("$(") {
      return nil
    }
    return trimmed
  }

  private static func baseQuery(account: String) -> [String: Any] {
    var query: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: keychainService,
      kSecAttrAccount as String: account,
    ]
    if let group = resolvedAccessGroup() {
      query[kSecAttrAccessGroup as String] = group
    }
    return query
  }

  private static func readKeychainData(account: String) -> Data? {
    var query = baseQuery(account: account)
    query[kSecReturnData as String] = kCFBooleanTrue
    query[kSecMatchLimit as String] = kSecMatchLimitOne
    var result: AnyObject?
    let status = SecItemCopyMatching(query as CFDictionary, &result)
    guard status == errSecSuccess, let data = result as? Data else {
      return nil
    }
    return data
  }

  @discardableResult
  private static func writeKeychainData(_ data: Data, account: String) -> Bool {
    let query = baseQuery(account: account)
    SecItemDelete(query as CFDictionary)
    var addQuery = query
    addQuery[kSecValueData as String] = data
    addQuery[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
    return SecItemAdd(addQuery as CFDictionary, nil) == errSecSuccess
  }

  public static func loadPrivateKey() -> Curve25519.KeyAgreement.PrivateKey? {
    guard let raw = readKeychainData(account: privateKeyAccount), raw.count == 32 else {
      return nil
    }
    return try? Curve25519.KeyAgreement.PrivateKey(rawRepresentation: raw)
  }

  public static func loadOrCreatePrivateKey() -> Curve25519.KeyAgreement.PrivateKey? {
    if let existing = loadPrivateKey() {
      return existing
    }
    let created = Curve25519.KeyAgreement.PrivateKey()
    guard writeKeychainData(created.rawRepresentation, account: privateKeyAccount) else {
      return nil
    }
    return created
  }

  public static func getOrCreatePublicKeyBase64() -> String? {
    guard let key = loadOrCreatePrivateKey() else {
      return nil
    }
    return key.publicKey.rawRepresentation.base64EncodedString()
  }

  @discardableResult
  public static func saveLockScreenShow(_ mode: String) -> Bool {
    let normalized: String
    switch mode {
    case "everything", "sessionName", "nothing":
      normalized = mode
    default:
      normalized = "sessionName"
    }
    return writeKeychainData(Data(normalized.utf8), account: lockScreenAccount)
  }

  public static func loadLockScreenShow() -> String {
    guard
      let data = readKeychainData(account: lockScreenAccount),
      let value = String(data: data, encoding: .utf8)
    else {
      return "sessionName"
    }
    switch value {
    case "everything", "sessionName", "nothing":
      return value
    default:
      return "sessionName"
    }
  }

  public static func decryptEnvelope(
    _ envelopeBase64: String,
    privateKey: Curve25519.KeyAgreement.PrivateKey
  ) -> TxDecryptedPushPayload? {
    guard let wire = Data(base64Encoded: envelopeBase64.trimmingCharacters(in: .whitespacesAndNewlines)) else {
      return nil
    }
    guard wire.count >= minWireLength, wire[wire.startIndex] == envelopeVersion else {
      return nil
    }

    let ephStart = wire.index(wire.startIndex, offsetBy: 1)
    let ephEnd = wire.index(ephStart, offsetBy: 32)
    let combinedStart = ephEnd

    let ephBytes = Data(wire[ephStart..<ephEnd])
    let combined = Data(wire[combinedStart..<wire.endIndex])

    do {
      let ephPub = try Curve25519.KeyAgreement.PublicKey(rawRepresentation: ephBytes)
      let shared = try privateKey.sharedSecretFromKeyAgreement(with: ephPub)

      var salt = Data(capacity: 64)
      salt.append(ephPub.rawRepresentation)
      salt.append(privateKey.publicKey.rawRepresentation)

      let symmetricKey = shared.hkdfDerivedSymmetricKey(
        using: SHA256.self,
        salt: salt,
        sharedInfo: hkdfInfo,
        outputByteCount: 32
      )

      let sealedBox = try AES.GCM.SealedBox(combined: combined)
      let plaintext = try AES.GCM.open(sealedBox, using: symmetricKey, authenticating: hkdfInfo)
      let decoded = try JSONDecoder().decode(TxDecryptedPushPayload.self, from: plaintext)
      guard decoded.v == 1 else {
        return nil
      }
      return decoded
    } catch {
      return nil
    }
  }

  private static func genericText(for kind: String) -> (title: String, body: String) {
    switch kind {
    case "question":
      return ("An agent needs your answer", "Open TerminalX to see the question.")
    case "approval":
      return ("An agent needs approval", "Open TerminalX to see the request.")
    case "finished":
      return ("An agent finished", "Open TerminalX to see the result.")
    case "failed":
      return ("An agent stopped on an error", "Open TerminalX to see what happened.")
    case "usage_limit":
      return ("An agent reached a usage limit", "Open TerminalX to see when it can go on.")
    case "pr_checks_failed":
      return ("A pull request's checks failed", "Open TerminalX to see the checks.")
    case "pr_merged":
      return ("A pull request was merged", "Open TerminalX to see it.")
    default:
      return ("TerminalX", "Open TerminalX to see what happened.")
    }
  }

  public static func format(
    _ payload: TxDecryptedPushPayload,
    lockScreenShow: String
  ) -> TxFormattedPushContent {
    let generic = genericText(for: payload.kind)
    let trimmedTitle = payload.title.trimmingCharacters(in: .whitespacesAndNewlines)
    let trimmedBody = payload.body.trimmingCharacters(in: .whitespacesAndNewlines)
    let trimmedMachine = payload.machineName?.trimmingCharacters(in: .whitespacesAndNewlines)

    switch lockScreenShow {
    case "everything":
      return TxFormattedPushContent(
        title: trimmedTitle.isEmpty ? generic.title : trimmedTitle,
        subtitle: (trimmedMachine?.isEmpty == false) ? trimmedMachine : nil,
        body: trimmedBody.isEmpty ? generic.body : trimmedBody
      )
    case "sessionName":
      return TxFormattedPushContent(
        title: trimmedTitle.isEmpty ? generic.title : trimmedTitle,
        subtitle: nil,
        body: generic.body
      )
    default:
      return TxFormattedPushContent(
        title: generic.title,
        subtitle: nil,
        body: generic.body
      )
    }
  }
}
