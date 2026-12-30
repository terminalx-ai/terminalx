import * as ExpoCrypto from "expo-crypto";

/**
 * The phone's own AES-GCM and SHA-256, off the JavaScript thread. A saved
 * conversation is megabytes, and working through it in JavaScript held the
 * whole app for a second and more each time one was opened. The algorithms are
 * those of `cloud/crypto.ts`, so either side reads what the other wrote.
 *
 * Each returns null where the phone's could not do it (a build without the
 * module, a test): the caller then does it in JavaScript.
 */
const TAG_BYTES = 16;
/** Three bytes are four characters of base64, so what follows an IV of this length starts on a character of its own. */
const IV_BYTES = 12;
const IV_CHARACTERS = 16;

const keys = new WeakMap<Uint8Array, Promise<ExpoCrypto.AESEncryptionKey>>();
function imported(key: Uint8Array): Promise<ExpoCrypto.AESEncryptionKey> {
  let known = keys.get(key);
  if (!known) keys.set(key, (known = ExpoCrypto.AESEncryptionKey.import(key)));
  return known;
}

/** `plaintext` sealed, its tag last, as base64. */
export async function nativeSeal(key: Uint8Array, iv: Uint8Array, plaintext: Uint8Array, additional: Uint8Array): Promise<string | null> {
  if (iv.length !== IV_BYTES) return null;
  try {
    const sealed = await ExpoCrypto.aesEncryptAsync(plaintext, await imported(key), { nonce: { bytes: iv }, tagLength: TAG_BYTES, additionalData: additional });
    // Not `ciphertext({ encoding: "base64" })`: the module's types name that option, its iOS and Android
    // code calls it `outputFormat`, and it answers with bytes, which would be saved as something nobody can read.
    const whole: unknown = await sealed.combined("base64");
    const characters = Math.ceil((IV_BYTES + plaintext.length + TAG_BYTES) / 3) * 4;
    return typeof whole === "string" && whole.length === characters ? whole.slice(IV_CHARACTERS) : null;
  } catch {
    keys.delete(key);
    return null;
  }
}

/** What `nativeSeal` sealed. Null also when it was changed or sealed with another key: JavaScript then says which. */
export async function nativeOpen(key: Uint8Array, iv: Uint8Array, ciphertext: string, additional: Uint8Array): Promise<Uint8Array | null> {
  try {
    const sealed = ExpoCrypto.AESSealedData.fromParts(iv, ciphertext, TAG_BYTES);
    const opened = await ExpoCrypto.aesDecryptAsync(sealed, await imported(key), { additionalData: additional });
    // Android 7 to 9 answer with room for the tag behind the text, filled with zeros.
    const padding = ciphertext.endsWith("==") ? 2 : ciphertext.endsWith("=") ? 1 : 0;
    const length = (ciphertext.length / 4) * 3 - padding - TAG_BYTES;
    return length < 0 || opened.length < length ? null : opened.subarray(0, length);
  } catch {
    keys.delete(key);
    return null;
  }
}

/** The SHA-256 of `value` as UTF-8, in lower-case hex. */
export async function nativeSha256(value: string): Promise<string | null> {
  try {
    return (await ExpoCrypto.digestStringAsync(ExpoCrypto.CryptoDigestAlgorithm.SHA256, value, { encoding: ExpoCrypto.CryptoEncoding.HEX })).toLowerCase();
  } catch {
    return null;
  }
}

/** The SHA-256 of raw `bytes`, in lower-case hex, off the JavaScript thread. */
export async function nativeSha256Bytes(bytes: Uint8Array): Promise<string | null> {
  try {
    if (typeof ExpoCrypto.digest !== "function") return null;
    const input = bytes.buffer instanceof ArrayBuffer ? (bytes as Uint8Array<ArrayBuffer>) : new Uint8Array(bytes);
    const digest = await ExpoCrypto.digest(ExpoCrypto.CryptoDigestAlgorithm.SHA256, input);
    const view = new Uint8Array(digest);
    if (view.length !== 32) return null;
    let hex = "";
    for (let i = 0; i < view.length; i++) hex += view[i].toString(16).padStart(2, "0");
    return hex;
  } catch {
    return null;
  }
}
