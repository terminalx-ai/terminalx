// Verify a Tauri updater artifact's minisign signature (<artifact>.sig) against the public key in
// src-tauri/tauri.conf.json, the way an installed app does before it installs an update.
// Uses Node's built-in node:crypto Ed25519 verification with zero third-party dependencies and
// streams prehashed ('ED') artifacts through a single reused 1 MiB buffer for O(1) peak RSS.
// Usage, from the repository root: node scripts/release/verify-updater.mjs <path to TerminalX.app.tar.gz>
import { closeSync, openSync, readFileSync, readSync } from 'node:fs';
import { createHash, createPublicKey, verify } from 'node:crypto';

// RFC 8410 DER SubjectPublicKeyInfo prefix for a 32-byte raw Ed25519 public key.
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const CHUNK_BYTES = 1 << 20;

const artifact = process.argv[2];
if (!artifact) throw new Error('Provide the artifact path');

const config = JSON.parse(readFileSync('src-tauri/tauri.conf.json', 'utf8'));
const publicLines = Buffer.from(config.plugins.updater.pubkey, 'base64').toString('utf8').trim().split('\n');
const publicKey = Buffer.from(publicLines[1] ?? '', 'base64');
const lines = Buffer.from(readFileSync(`${artifact}.sig`, 'utf8').trim(), 'base64').toString('utf8').trim().split('\n');
const signature = Buffer.from(lines[1] ?? '', 'base64');
if (publicKey.length !== 42 || signature.length !== 74) throw new Error('Invalid key/signature format');
if (!publicKey.subarray(2, 10).equals(signature.subarray(2, 10))) throw new Error('Signing key ID mismatch');

const algorithm = signature.subarray(0, 2).toString();
if (!['Ed', 'ED'].includes(algorithm)) throw new Error(`Unknown signature algorithm: ${algorithm}`);

const keyObject = createPublicKey({
  key: Buffer.concat([ED25519_SPKI_PREFIX, publicKey.subarray(10)]),
  format: 'der',
  type: 'spki',
});

// Reuse a single 1 MiB buffer for prehashed ('ED') artifacts so BLAKE2b-512 and SHA-256 are
// computed in one pass with constant memory and zero per-chunk Buffer allocations.
const sha256 = createHash('sha256');
const blake2b = algorithm === 'ED' ? createHash('blake2b512') : null;
const legacyChunks = algorithm === 'Ed' ? [] : null;
const buffer = Buffer.allocUnsafe(CHUNK_BYTES);
const fd = openSync(artifact, 'r');
try {
  while (true) {
    const bytesRead = readSync(fd, buffer, 0, buffer.length, null);
    if (bytesRead === 0) break;
    const view = bytesRead === buffer.length ? buffer : buffer.subarray(0, bytesRead);
    sha256.update(view);
    if (blake2b) blake2b.update(view);
    else legacyChunks.push(Buffer.from(view));
  }
} finally {
  closeSync(fd);
}

const message = blake2b ? blake2b.digest() : Buffer.concat(legacyChunks);
const sha256Hex = sha256.digest('hex');

const rawSignature = signature.subarray(10);
if (!verify(null, message, keyObject, rawSignature)) throw new Error('Artifact signature is invalid');
if (!lines[2] || !lines[2].startsWith('trusted comment: ')) throw new Error('Missing trusted comment');
const comment = Buffer.from(lines[2].slice('trusted comment: '.length));
const globalSignature = Buffer.from(lines[3] ?? '', 'base64');
if (!verify(null, Buffer.concat([rawSignature, comment]), keyObject, globalSignature)) {
  throw new Error('Trusted comment signature is invalid');
}

console.log(JSON.stringify({
  artifact,
  algorithm,
  signatureVerified: true,
  trustedCommentVerified: true,
  sha256: sha256Hex,
}, null, 2));
