/**
 * TypeScript bridge for the `TxPushCrypto` iOS native module.
 *
 * Manages the per-device Curve25519 push decryption key and Lock Screen
 * display preference in the shared Keychain Access Group read by
 * `TerminalXNotificationService`. Degrades to a safe no-op on non-iOS
 * platforms, Expo Go, and unit tests.
 */
import { requireOptionalNativeModule } from "expo";

export type PushLockScreenShow = "everything" | "sessionName" | "nothing";

export interface TxPushCryptoNativeModule {
  getOrCreatePublicKey(): Promise<string | null>;
  syncLockScreenShow(mode: PushLockScreenShow): Promise<boolean>;
}

export function getTxPushCryptoModule(): TxPushCryptoNativeModule | null {
  try {
    return requireOptionalNativeModule<TxPushCryptoNativeModule>("TxPushCrypto");
  } catch {
    return null;
  }
}

export async function getOrCreatePushPublicKey(
  nativeModule?: TxPushCryptoNativeModule | null,
): Promise<string | null> {
  const mod = nativeModule !== undefined ? nativeModule : getTxPushCryptoModule();
  if (!mod) return null;
  try {
    const key = await mod.getOrCreatePublicKey();
    return typeof key === "string" && key.trim().length > 0 ? key.trim() : null;
  } catch {
    return null;
  }
}

export async function syncPushLockScreenShow(
  mode: PushLockScreenShow,
  nativeModule?: TxPushCryptoNativeModule | null,
): Promise<boolean> {
  const mod = nativeModule !== undefined ? nativeModule : getTxPushCryptoModule();
  if (!mod) return false;
  try {
    return await mod.syncLockScreenShow(mode);
  } catch {
    return false;
  }
}
