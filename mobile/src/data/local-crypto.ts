import * as SecureStore from "expo-secure-store";
import { b64, IV_LEN, KEY_LEN, open, seal, unb64 } from "../cloud/crypto";
import { secureRandom } from "../transport/random";
import { nativeOpen, nativeSeal } from "./native-seal";

/**
 * Device-bound AES-256-GCM encryption for local-host data cached in `AsyncStorage`
 * (transcript chunks, saved session summaries, and unsent prompt drafts; S-48).
 *
 * The 256-bit key lives only in `SecureStore` under `AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY`,
 * so app-container backups or post-sign-out storage dumps cannot read cached local
 * conversations or drafts, while background wakes (grace window, remote notifications,
 * iOS prewarming) after first unlock do not fail with `errSecInteractionNotAllowed`.
 */
export const LOCAL_STORAGE_KEY = "terminalx.local.storage.key.v1";
const afterFirstUnlockThisDeviceOnly = (): SecureStore.KeychainAccessibilityConstant | undefined =>
  "AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY" in SecureStore
    ? SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY
    : undefined;
const SECURE_OPTIONS: SecureStore.SecureStoreOptions = {
  keychainAccessible: afterFirstUnlockThisDeviceOnly() ?? SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
};
const encoder = new TextEncoder();
const decoder = new TextDecoder();

let cachedKey: Uint8Array | null = null;
let keyInFlight: Promise<Uint8Array> | null = null;
let clearInFlight: Promise<void> | null = null;
let keyGeneration = 0;
let migratedAccessibility = false;

interface SealedEnvelope {
  v: 1;
  enc: "aes-256-gcm";
  iv: string;
  ct: string;
}

function aadFor(purpose: string): Uint8Array {
  return encoder.encode(JSON.stringify(["terminalx-local/1", purpose]));
}

export async function getLocalStorageKey(): Promise<Uint8Array> {
  if (cachedKey) return cachedKey;
  if (keyInFlight) return keyInFlight;
  const started = keyGeneration;
  const waitForClear = clearInFlight;
  const run = (async () => {
    if (waitForClear) await waitForClear;
    if (keyGeneration !== started) {
      // A newer clearLocalStorageKey() superseded this read while waiting: do not touch Keychain.
      return secureRandom.bytes(KEY_LEN);
    }
    // Do not swallow transient Keychain errors (e.g. device locked before first unlock)
    // as "key missing", which would rotate and overwrite the key and break local caches.
    const existing = await SecureStore.getItemAsync(LOCAL_STORAGE_KEY, SECURE_OPTIONS);
    if (existing) {
      try {
        const decoded = unb64(existing);
        if (decoded.length === KEY_LEN) {
          // Existing installs created this key under `WHEN_UNLOCKED_THIS_DEVICE_ONLY`.
          // Re-writing the same value with `AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY` atomically
          // updates `kSecAttrAccessible` in place via `SecItemUpdate` so later background
          // wakes do not fail with `errSecInteractionNotAllowed`.
          if (keyGeneration === started && !migratedAccessibility && afterFirstUnlockThisDeviceOnly() !== undefined) {
            try {
              await SecureStore.setItemAsync(LOCAL_STORAGE_KEY, existing, SECURE_OPTIONS);
              if (keyGeneration === started) migratedAccessibility = true;
            } catch {
              // Best-effort upgrade: still return the valid key and retry on a future launch.
            }
          }
          if (keyGeneration === started) cachedKey = decoded;
          return decoded;
        }
      } catch {
        // Damaged key entry: rotate to a fresh device-bound key below.
      }
    }
    const created = secureRandom.bytes(KEY_LEN);
    if (keyGeneration === started) {
      await SecureStore.setItemAsync(LOCAL_STORAGE_KEY, b64(created), SECURE_OPTIONS);
      if (keyGeneration === started) {
        migratedAccessibility = true;
        cachedKey = created;
      }
    }
    return created;
  })().finally(() => {
    if (keyInFlight === run) keyInFlight = null;
  });
  keyInFlight = run;
  return run;
}

/** Deletes the device-bound key from SecureStore and clears the in-memory cache (called on sign-out). */
export async function clearLocalStorageKey(): Promise<void> {
  keyGeneration++;
  cachedKey = null;
  migratedAccessibility = false;
  const previousClear = clearInFlight;
  const previousKey = keyInFlight;
  keyInFlight = null;
  const run = (async () => {
    // Wait for any earlier clear and any in-flight Keychain read/write to settle before
    // deleting so a racing migration or key creation cannot resurrect a pre-sign-out key.
    if (previousClear) await previousClear;
    if (previousKey) await previousKey.catch(() => undefined);
    await SecureStore.deleteItemAsync(LOCAL_STORAGE_KEY, SECURE_OPTIONS).catch(() => undefined);
  })().finally(() => {
    if (clearInFlight === run) clearInFlight = null;
  });
  clearInFlight = run;
  return run;
}

/** Resets only the in-memory key cache (for tests simulating app restart). */
export function resetLocalStorageKeyCacheForTests(): void {
  keyGeneration++;
  cachedKey = null;
  keyInFlight = null;
  clearInFlight = null;
  migratedAccessibility = false;
}

export function isSealedLocalEnvelope(raw: string): boolean {
  if (!raw.startsWith("{")) return false;
  try {
    const parsed = JSON.parse(raw) as Partial<SealedEnvelope> | null;
    return !!parsed && parsed.v === 1 && parsed.enc === "aes-256-gcm" && typeof parsed.iv === "string" && typeof parsed.ct === "string";
  } catch {
    return false;
  }
}

export function sealLocalStringWithKey(key: Uint8Array, plaintext: string, purpose: string): string {
  const iv = secureRandom.bytes(IV_LEN);
  const { iv: ivB64, ciphertext } = seal(key, iv, encoder.encode(plaintext), aadFor(purpose));
  const envelope: SealedEnvelope = { v: 1, enc: "aes-256-gcm", iv: ivB64, ct: ciphertext };
  return JSON.stringify(envelope);
}

/** Shorter than this, going to the phone's own module and back takes longer than doing it here. */
const NATIVE_FROM = 4_096;

/** As `sealLocalStringWithKey`, off the JavaScript thread where the value is long, and written the same: an older build reads it. */
export async function sealLongStringWithKey(key: Uint8Array, plaintext: string, purpose: string): Promise<string> {
  if (plaintext.length < NATIVE_FROM) return sealLocalStringWithKey(key, plaintext, purpose);
  const iv = secureRandom.bytes(IV_LEN);
  const ct = await nativeSeal(key, iv, encoder.encode(plaintext), aadFor(purpose));
  if (ct === null) return sealLocalStringWithKey(key, plaintext, purpose);
  const envelope: SealedEnvelope = { v: 1, enc: "aes-256-gcm", iv: b64(iv), ct: ct.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "") };
  return JSON.stringify(envelope);
}

/** As `openLocalStringWithKey`, off the JavaScript thread where the value is long. */
export async function openLongStringWithKey(key: Uint8Array, raw: string, purpose: string): Promise<string | null> {
  if (raw.length < NATIVE_FROM) return openLocalStringWithKey(key, raw, purpose);
  const envelope = sealedEnvelope(raw);
  if (!envelope) return null;
  const opened = await nativeOpen(key, unb64(envelope.iv), standardBase64(envelope.ct), aadFor(purpose));
  return opened ? decoder.decode(opened) : openLocalStringWithKey(key, raw, purpose);
}

/** The module takes base64 as it is commonly written; what this app saves is the URL's kind, without its padding. */
function standardBase64(text: string): string {
  const standard = /[-_]/.test(text) ? text.replace(/-/g, "+").replace(/_/g, "/") : text;
  return standard.length % 4 ? standard + "=".repeat(4 - (standard.length % 4)) : standard;
}

export async function sealLocalString(plaintext: string, purpose: string): Promise<string> {
  const key = await getLocalStorageKey();
  return sealLocalStringWithKey(key, plaintext, purpose);
}

function sealedEnvelope(raw: string): SealedEnvelope | null {
  if (!raw.startsWith("{")) return null;
  let envelope: Partial<SealedEnvelope> | null;
  try {
    envelope = JSON.parse(raw) as Partial<SealedEnvelope> | null;
  } catch {
    return null;
  }
  if (!envelope || envelope.v !== 1 || envelope.enc !== "aes-256-gcm" || typeof envelope.iv !== "string" || typeof envelope.ct !== "string") {
    return null;
  }
  return envelope as SealedEnvelope;
}

export function openLocalStringWithKey(key: Uint8Array, raw: string, purpose: string): string | null {
  const envelope = sealedEnvelope(raw);
  if (!envelope) return null;
  try {
    const decrypted = open(key, envelope.iv, envelope.ct, aadFor(purpose));
    return decoder.decode(decrypted);
  } catch {
    return null;
  }
}

export async function openLocalString(raw: string, purpose: string): Promise<string | null> {
  if (!isSealedLocalEnvelope(raw)) return null;
  const key = await getLocalStorageKey();
  return openLocalStringWithKey(key, raw, purpose);
}
