// MIT License — Expo native module exposing E2EE push key generation and
// Lock Screen privacy preference sync to TerminalX Mobile.

import ExpoModulesCore

public final class TxPushCryptoModule: Module {
  public func definition() -> ModuleDefinition {
    Name("TxPushCrypto")

    AsyncFunction("getOrCreatePublicKey") { () -> String? in
      return TxPushCryptoCore.getOrCreatePublicKeyBase64()
    }

    AsyncFunction("syncLockScreenShow") { (mode: String) -> Bool in
      return TxPushCryptoCore.saveLockScreenShow(mode)
    }
  }
}
