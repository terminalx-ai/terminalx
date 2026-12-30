//! AES-256-GCM double-buffered encrypted terminal snapshots.
//!
//! Each `(session_id, pane_id)` pair alternates writes atomically between two
//! on-disk slots (`<key>.snap.a` and `<key>.snap.b`) using `fsync` + atomic
//! rename. Each snapshot carries:
//! - A random 96-bit AES-GCM nonce generated from `OsRng`.
//! - Associated Authenticated Data (AAD) bound to `(session_id, pane_id, generation)`.
//! - A monotonically increasing `generation` counter.
//!
//! If a mid-write crash, VM suspend, or disk corruption damages the latest slot,
//! loading automatically verifies and recovers the previous valid authenticated
//! generation from the sibling slot.

use aes_gcm::aead::{Aead, AeadCore, KeyInit, OsRng as AeadOsRng, Payload};
use aes_gcm::{Aes256Gcm, Key, Nonce};
use hkdf::Hkdf;
use rand_core::{OsRng, RngCore};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs::{self, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use thiserror::Error;
use zeroize::{Zeroize, ZeroizeOnDrop, Zeroizing};

const SNAPSHOT_MAGIC: &[u8; 8] = b"TXSNAP01";
const SNAPSHOT_AAD_DOMAIN: &[u8] = b"terminalx-snapshot-v1";
const NONCE_LEN: usize = 12;
const HEADER_LEN: usize = 8 + 8 + NONCE_LEN + 4; // magic + generation + nonce + ciphertext_len
const MAX_SNAPSHOT_CIPHERTEXT_BYTES: usize = 32 * 1024 * 1024;
const KEY_HKDF_INFO: &[u8] = b"terminalx-terminal-snapshot-key-v1";

/// 256-bit AES-GCM key for terminal snapshot encryption, zeroized on drop.
#[derive(Clone, Zeroize, ZeroizeOnDrop)]
pub struct SnapshotKey([u8; 32]);

impl SnapshotKey {
    /// Wrap a raw 32-byte key.
    pub fn from_bytes(bytes: [u8; 32]) -> Self {
        Self(bytes)
    }

    /// Generate a fresh random 256-bit key using the OS CSPRNG.
    pub fn generate() -> Self {
        let key = Zeroizing::new(Aes256Gcm::generate_key(&mut AeadOsRng));
        Self((*key).into())
    }

    /// Derive a 256-bit snapshot key from input key material and optional salt via HKDF-SHA256.
    pub fn derive(ikm: &[u8], salt: Option<&[u8]>) -> Self {
        let hk = Hkdf::<Sha256>::new(salt, ikm);
        let mut okm = Zeroizing::new(Key::<Aes256Gcm>::default());
        hk.expand(KEY_HKDF_INFO, okm.as_mut_slice())
            .expect("32-byte HKDF-SHA256 output is always valid");
        Self((*okm).into())
    }

    /// Read or initialize an owner-only 32-byte key file on disk.
    pub fn load_or_create(path: &Path) -> Result<Self, SnapshotError> {
        if let Ok(bytes) = fs::read(path) {
            if bytes.len() == 32 {
                let mut key = [0u8; 32];
                key.copy_from_slice(&bytes);
                return Ok(Self(key));
            }
            return Err(SnapshotError::InvalidKeyFile(format!(
                "expected 32 key bytes at {}, found {}",
                path.display(),
                bytes.len()
            )));
        }
        if let Some(parent) = path.parent() {
            ensure_private_dir(parent)?;
        }
        let key = Self::generate();
        atomic_write_private(path, &key.0)?;
        Ok(key)
    }

    pub fn as_bytes(&self) -> &[u8; 32] {
        &self.0
    }
}

/// Errors returned by [`TerminalSnapshotStore`].
#[derive(Debug, Error)]
pub enum SnapshotError {
    #[error("invalid snapshot identifier: {0}")]
    InvalidId(String),
    #[error("snapshot I/O error: {0}")]
    Io(#[from] io::Error),
    #[error("snapshot serialization error: {0}")]
    Serialization(String),
    #[error("snapshot encryption failed")]
    EncryptionFailed,
    #[error("snapshot authentication failed or all slots corrupted")]
    AuthenticationFailed,
    #[error("invalid snapshot key file: {0}")]
    InvalidKeyFile(String),
}

/// Terminal state captured in an encrypted snapshot.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalSnapshotPayload {
    pub schema_version: u32,
    pub session_id: String,
    pub pane_id: String,
    pub generation: u64,
    pub cols: u16,
    pub rows: u16,
    pub cursor_row: u16,
    pub cursor_col: u16,
    pub cursor_visible: bool,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub screen_lines: Vec<String>,
    #[serde(default)]
    pub scrollback_lines: Vec<String>,
    #[serde(default)]
    pub snapshot_ansi: Option<String>,
    #[serde(default)]
    pub rehydrate_sequences: Option<String>,
    pub saved_at_ms: u64,
}

impl TerminalSnapshotPayload {
    /// Extract replayable ANSI/plain-text scrollback bytes suitable for seeding
    /// a reopened shell terminal's scrollback buffer and headless emulator.
    pub fn restore_bytes(&self) -> Vec<u8> {
        if let Some(ansi) = &self.snapshot_ansi {
            if !ansi.trim().is_empty() {
                let mut bytes = ansi.as_bytes().to_vec();
                if !bytes.ends_with(b"\n") {
                    bytes.extend_from_slice(b"\r\n");
                }
                return bytes;
            }
        }
        let mut combined = String::new();
        for line in self.scrollback_lines.iter().chain(self.screen_lines.iter()) {
            combined.push_str(line);
            combined.push_str("\r\n");
        }
        combined.into_bytes()
    }
}

/// Which double-buffer slot holds a given snapshot.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SnapshotSlot {
    A,
    B,
}

impl SnapshotSlot {
    fn extension(self) -> &'static str {
        match self {
            Self::A => "snap.a",
            Self::B => "snap.b",
        }
    }

    fn opposite(self) -> Self {
        match self {
            Self::A => Self::B,
            Self::B => Self::A,
        }
    }
}

/// Summary returned after writing a snapshot.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedSnapshotReceipt {
    pub session_id: String,
    pub pane_id: String,
    pub generation: u64,
    pub slot: SnapshotSlot,
    pub bytes_written: usize,
}

/// Decrypted snapshot paired with the slot it was recovered from.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoadedTerminalSnapshot {
    pub payload: TerminalSnapshotPayload,
    pub slot: SnapshotSlot,
    /// True when the sibling slot existed on disk but failed integrity/auth checks.
    pub recovered_from_fallback: bool,
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct SlotFileSig {
    len: u64,
    modified_ns: u128,
    #[cfg(unix)]
    dev: u64,
    #[cfg(unix)]
    ino: u64,
}

#[derive(Clone, Copy)]
struct CachedLatestSlot {
    generation: u64,
    slot: SnapshotSlot,
    sig_a: Option<SlotFileSig>,
    sig_b: Option<SlotFileSig>,
}

fn slot_file_sig(path: &Path) -> Option<SlotFileSig> {
    let meta = fs::metadata(path).ok()?;
    let modified_ns = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    #[cfg(unix)]
    let (dev, ino) = {
        use std::os::unix::fs::MetadataExt;
        (meta.dev(), meta.ino())
    };
    Some(SlotFileSig {
        len: meta.len(),
        modified_ns,
        #[cfg(unix)]
        dev,
        #[cfg(unix)]
        ino,
    })
}

type LatestSlotCache = HashMap<(String, String), CachedLatestSlot>;

/// Double-buffered AES-256-GCM encrypted terminal snapshot store.
#[derive(Clone)]
pub struct TerminalSnapshotStore {
    root: PathBuf,
    key: SnapshotKey,
    /// Process-local cache of the latest verified `(generation, slot)` guarded by
    /// both on-disk slot file signatures so external writes, separate store
    /// instances, deletes, or truncations immediately trigger a full re-probe.
    latest_slots: Arc<Mutex<LatestSlotCache>>,
}

impl TerminalSnapshotStore {
    /// Open the default encrypted snapshot store rooted under `<store_root>/terminal-snapshots`.
    pub fn open_default() -> Result<Self, SnapshotError> {
        let root = crate::store::root()
            .map_err(|e| SnapshotError::Io(io::Error::other(e.to_string())))?
            .join("terminal-snapshots");
        let dir = crate::store::ensure_dir(root)
            .map_err(|e| SnapshotError::Io(io::Error::other(e.to_string())))?;
        let key = SnapshotKey::load_or_create(&dir.join("snapshot.key"))?;
        Self::new(dir, key)
    }

    /// Create a snapshot store rooted at `root` using the provided 256-bit key.
    pub fn new(root: impl Into<PathBuf>, key: SnapshotKey) -> Result<Self, SnapshotError> {
        let root = root.into();
        ensure_private_dir(&root)?;
        Ok(Self {
            root,
            key,
            latest_slots: Arc::new(Mutex::new(HashMap::new())),
        })
    }

    /// Return the on-disk paths for slot A and slot B of `(session_id, pane_id)`.
    pub fn slot_paths(
        &self,
        session_id: &str,
        pane_id: &str,
    ) -> Result<(PathBuf, PathBuf), SnapshotError> {
        let stem = snapshot_stem(session_id, pane_id)?;
        Ok((
            self.root.join(format!("{stem}.{}", SnapshotSlot::A.extension())),
            self.root.join(format!("{stem}.{}", SnapshotSlot::B.extension())),
        ))
    }

    /// Encrypt and atomically write a new generation into the alternate double-buffer slot.
    ///
    /// If `payload.generation` is `0`, the store automatically assigns `latest_valid_generation + 1`.
    /// The write always targets the slot opposite the currently valid latest generation so that
    /// an interrupted write can never destroy the previous valid snapshot.
    pub fn save(
        &self,
        mut payload: TerminalSnapshotPayload,
    ) -> Result<SavedSnapshotReceipt, SnapshotError> {
        validate_id(&payload.session_id, "session_id")?;
        validate_id(&payload.pane_id, "pane_id")?;

        let (path_a, path_b) = self.slot_paths(&payload.session_id, &payload.pane_id)?;
        let cur_sig_a = slot_file_sig(&path_a);
        let cur_sig_b = slot_file_sig(&path_b);
        let cache_key = (payload.session_id.clone(), payload.pane_id.clone());
        let cached_latest = self
            .latest_slots
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&cache_key)
            .copied()
            .filter(|entry| {
                let latest_still_present = match entry.slot {
                    SnapshotSlot::A => cur_sig_a.is_some(),
                    SnapshotSlot::B => cur_sig_b.is_some(),
                };
                latest_still_present && entry.sig_a == cur_sig_a && entry.sig_b == cur_sig_b
            });

        let latest_on_disk = match cached_latest {
            Some(entry) => Some((entry.generation, entry.slot)),
            None => self
                .probe_valid_slots(&payload.session_id, &payload.pane_id)?
                .latest()
                .map(|(slot, existing_payload)| (existing_payload.generation, slot)),
        };

        let (next_generation, target_slot) = match latest_on_disk {
            Some((latest_gen, latest_slot)) => {
                let gen = if payload.generation > latest_gen {
                    payload.generation
                } else {
                    latest_gen.saturating_add(1)
                };
                (gen, latest_slot.opposite())
            }
            None => {
                let gen = if payload.generation == 0 {
                    1
                } else {
                    payload.generation
                };
                let slot = if gen % 2 == 0 {
                    SnapshotSlot::A
                } else {
                    SnapshotSlot::B
                };
                (gen, slot)
            }
        };
        payload.generation = next_generation;

        let envelope = encrypt_envelope(&self.key, &payload)?;
        let target_path = match target_slot {
            SnapshotSlot::A => &path_a,
            SnapshotSlot::B => &path_b,
        };
        atomic_write_private(target_path, &envelope)?;

        let written_sig = slot_file_sig(target_path);
        let (new_sig_a, new_sig_b) = match target_slot {
            SnapshotSlot::A => (written_sig, cur_sig_b),
            SnapshotSlot::B => (cur_sig_a, written_sig),
        };
        self.latest_slots.lock().unwrap_or_else(|e| e.into_inner()).insert(
            cache_key,
            CachedLatestSlot {
                generation: next_generation,
                slot: target_slot,
                sig_a: new_sig_a,
                sig_b: new_sig_b,
            },
        );

        Ok(SavedSnapshotReceipt {
            session_id: payload.session_id,
            pane_id: payload.pane_id,
            generation: next_generation,
            slot: target_slot,
            bytes_written: envelope.len(),
        })
    }

    /// Load and authenticate the highest valid generation across `.snap.a` and `.snap.b`.
    ///
    /// - Returns `Ok(None)` when neither slot exists on disk.
    /// - If both slots exist and one is corrupt/truncated/tampered while the other is valid,
    ///   recovers the valid slot with `recovered_from_fallback = true`.
    /// - If slot files exist on disk but every existing slot fails authentication/decryption,
    ///   returns `Err(SnapshotError::AuthenticationFailed)`.
    pub fn load(
        &self,
        session_id: &str,
        pane_id: &str,
    ) -> Result<Option<LoadedTerminalSnapshot>, SnapshotError> {
        validate_id(session_id, "session_id")?;
        validate_id(pane_id, "pane_id")?;

        // Snapshot both on-disk slot signatures BEFORE probing so any concurrent
        // write that lands during `probe_valid_slots` leaves a signature mismatch
        // rather than pairing an older generation with newer post-write metadata.
        let (path_a, path_b) = self.slot_paths(session_id, pane_id)?;
        let pre_sig_a = slot_file_sig(&path_a);
        let pre_sig_b = slot_file_sig(&path_b);
        let probe = self.probe_valid_slots(session_id, pane_id)?;
        let cache_key = (session_id.to_string(), pane_id.to_string());
        match probe.latest() {
            Some((slot, payload)) => {
                self.latest_slots.lock().unwrap_or_else(|e| e.into_inner()).insert(
                    cache_key,
                    CachedLatestSlot {
                        generation: payload.generation,
                        slot,
                        sig_a: pre_sig_a,
                        sig_b: pre_sig_b,
                    },
                );
                Ok(Some(LoadedTerminalSnapshot {
                    payload: payload.clone(),
                    slot,
                    recovered_from_fallback: probe.had_corrupt_slot,
                }))
            }
            None if probe.any_file_existed => {
                self.latest_slots
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .remove(&cache_key);
                Err(SnapshotError::AuthenticationFailed)
            }
            None => {
                self.latest_slots
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .remove(&cache_key);
                Ok(None)
            }
        }
    }

    /// Delete both double-buffered snapshot files (and any stray temp files) for `(session_id, pane_id)`.
    pub fn delete(&self, session_id: &str, pane_id: &str) -> Result<bool, SnapshotError> {
        validate_id(session_id, "session_id")?;
        validate_id(pane_id, "pane_id")?;
        self.latest_slots
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&(session_id.to_string(), pane_id.to_string()));
        let (path_a, path_b) = self.slot_paths(session_id, pane_id)?;
        let mut removed = false;
        for path in [path_a, path_b] {
            match fs::remove_file(&path) {
                Ok(()) => removed = true,
                Err(err) if err.kind() == io::ErrorKind::NotFound => {}
                Err(err) => return Err(SnapshotError::Io(err)),
            }
        }
        // Clean up any abandoned `.tmp.` artifacts matching this stem.
        let stem = snapshot_stem(session_id, pane_id)?;
        let prefix = format!("{stem}.");
        if let Ok(entries) = fs::read_dir(&self.root) {
            for entry in entries.flatten() {
                if let Some(name) = entry.file_name().to_str() {
                    if name.starts_with(&prefix) && name.contains(".tmp.") {
                        let _ = fs::remove_file(entry.path());
                    }
                }
            }
        }
        Ok(removed)
    }

    fn probe_valid_slots(
        &self,
        session_id: &str,
        pane_id: &str,
    ) -> Result<SlotProbe, SnapshotError> {
        let (path_a, path_b) = self.slot_paths(session_id, pane_id)?;
        let mut probe = SlotProbe::default();

        for (slot, path) in [(SnapshotSlot::A, path_a), (SnapshotSlot::B, path_b)] {
            match fs::read(&path) {
                Ok(bytes) => {
                    probe.any_file_existed = true;
                    match decrypt_envelope(&self.key, session_id, pane_id, &bytes) {
                        Ok(payload) => probe.valid.push((slot, payload)),
                        Err(_) => probe.had_corrupt_slot = true,
                    }
                }
                Err(err) if err.kind() == io::ErrorKind::NotFound => {}
                Err(_) => {
                    probe.any_file_existed = true;
                    probe.had_corrupt_slot = true;
                }
            }
        }
        Ok(probe)
    }
}

#[derive(Default)]
struct SlotProbe {
    valid: Vec<(SnapshotSlot, TerminalSnapshotPayload)>,
    any_file_existed: bool,
    had_corrupt_slot: bool,
}

impl SlotProbe {
    fn latest(&self) -> Option<(SnapshotSlot, &TerminalSnapshotPayload)> {
        self.valid
            .iter()
            .max_by_key(|(_, payload)| payload.generation)
            .map(|(slot, payload)| (*slot, payload))
    }
}

fn validate_id(id: &str, field: &str) -> Result<(), SnapshotError> {
    if id.is_empty() || id.len() > 256 || id.contains('\0') {
        return Err(SnapshotError::InvalidId(format!(
            "{field} must be non-empty, <= 256 bytes, and contain no NUL"
        )));
    }
    Ok(())
}

/// Deterministic, path-traversal-proof file stem derived via SHA-256 of `(session_id, pane_id)`.
fn snapshot_stem(session_id: &str, pane_id: &str) -> Result<String, SnapshotError> {
    validate_id(session_id, "session_id")?;
    validate_id(pane_id, "pane_id")?;
    let mut hasher = Sha256::new();
    hasher.update(SNAPSHOT_AAD_DOMAIN);
    hasher.update(b"\0");
    hasher.update(session_id.as_bytes());
    hasher.update(b"\0");
    hasher.update(pane_id.as_bytes());
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(32);
    for byte in &digest[..16] {
        use std::fmt::Write as _;
        let _ = write!(hex, "{byte:02x}");
    }
    Ok(hex)
}

fn build_aad(session_id: &str, pane_id: &str, generation: u64) -> Vec<u8> {
    let mut aad =
        Vec::with_capacity(SNAPSHOT_AAD_DOMAIN.len() + session_id.len() + pane_id.len() + 12);
    aad.extend_from_slice(SNAPSHOT_AAD_DOMAIN);
    aad.push(0);
    aad.extend_from_slice(session_id.as_bytes());
    aad.push(0);
    aad.extend_from_slice(pane_id.as_bytes());
    aad.push(0);
    aad.extend_from_slice(&generation.to_be_bytes());
    aad
}

fn encrypt_envelope(
    key: &SnapshotKey,
    payload: &TerminalSnapshotPayload,
) -> Result<Vec<u8>, SnapshotError> {
    let plaintext = serde_json::to_vec(payload)
        .map_err(|e| SnapshotError::Serialization(e.to_string()))?;

    let nonce = Aes256Gcm::generate_nonce(&mut AeadOsRng);
    let aad = build_aad(&payload.session_id, &payload.pane_id, payload.generation);

    let cipher = Aes256Gcm::new_from_slice(key.as_bytes())
        .map_err(|_| SnapshotError::EncryptionFailed)?;
    let ciphertext = cipher
        .encrypt(
            &nonce,
            Payload {
                msg: &plaintext,
                aad: &aad,
            },
        )
        .map_err(|_| SnapshotError::EncryptionFailed)?;

    if ciphertext.len() > MAX_SNAPSHOT_CIPHERTEXT_BYTES {
        return Err(SnapshotError::EncryptionFailed);
    }

    let mut out = Vec::with_capacity(HEADER_LEN + ciphertext.len());
    out.extend_from_slice(SNAPSHOT_MAGIC);
    out.extend_from_slice(&payload.generation.to_be_bytes());
    out.extend_from_slice(nonce.as_slice());
    out.extend_from_slice(&(ciphertext.len() as u32).to_be_bytes());
    out.extend_from_slice(&ciphertext);
    Ok(out)
}

fn decrypt_envelope(
    key: &SnapshotKey,
    expected_session_id: &str,
    expected_pane_id: &str,
    bytes: &[u8],
) -> Result<TerminalSnapshotPayload, SnapshotError> {
    if bytes.len() < HEADER_LEN {
        return Err(SnapshotError::AuthenticationFailed);
    }
    if &bytes[..8] != SNAPSHOT_MAGIC {
        return Err(SnapshotError::AuthenticationFailed);
    }
    let mut gen_bytes = [0u8; 8];
    gen_bytes.copy_from_slice(&bytes[8..16]);
    let header_generation = u64::from_be_bytes(gen_bytes);

    let nonce_bytes = &bytes[16..16 + NONCE_LEN];
    let mut len_bytes = [0u8; 4];
    len_bytes.copy_from_slice(&bytes[28..32]);
    let ct_len = u32::from_be_bytes(len_bytes) as usize;
    if ct_len == 0 || ct_len > MAX_SNAPSHOT_CIPHERTEXT_BYTES || bytes.len() != HEADER_LEN + ct_len {
        return Err(SnapshotError::AuthenticationFailed);
    }

    let ciphertext = &bytes[HEADER_LEN..];
    let aad = build_aad(expected_session_id, expected_pane_id, header_generation);
    let cipher = Aes256Gcm::new_from_slice(key.as_bytes())
        .map_err(|_| SnapshotError::AuthenticationFailed)?;
    let plaintext = cipher
        .decrypt(
            Nonce::from_slice(nonce_bytes),
            Payload {
                msg: ciphertext,
                aad: &aad,
            },
        )
        .map_err(|_| SnapshotError::AuthenticationFailed)?;

    let payload: TerminalSnapshotPayload = serde_json::from_slice(&plaintext)
        .map_err(|_| SnapshotError::AuthenticationFailed)?;

    // Defense-in-depth: confirm inner metadata matches the authenticated AAD header.
    if payload.session_id != expected_session_id
        || payload.pane_id != expected_pane_id
        || payload.generation != header_generation
    {
        return Err(SnapshotError::AuthenticationFailed);
    }

    Ok(payload)
}

fn ensure_private_dir(path: &Path) -> io::Result<()> {
    fs::create_dir_all(path)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o700));
    }
    Ok(())
}

/// Write `bytes` to a sibling temp file with owner-only permissions, `fsync` it,
/// atomically rename into `target`, and best-effort `fsync` the parent directory.
fn atomic_write_private(target: &Path, bytes: &[u8]) -> io::Result<()> {
    let parent = target.parent().ok_or_else(|| {
        io::Error::new(io::ErrorKind::InvalidInput, "snapshot target has no parent")
    })?;
    let file_name = target
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "invalid snapshot filename"))?;

    let mut suffix_bytes = [0u8; 8];
    OsRng.fill_bytes(&mut suffix_bytes);
    let suffix = u64::from_ne_bytes(suffix_bytes);
    let tmp_path = parent.join(format!("{file_name}.tmp.{suffix:016x}"));

    let write_result = (|| -> io::Result<()> {
        let mut opts = OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut file = opts.open(&tmp_path)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        Ok(())
    })();

    if let Err(err) = write_result {
        let _ = fs::remove_file(&tmp_path);
        return Err(err);
    }

    if let Err(err) = fs::rename(&tmp_path, target) {
        let _ = fs::remove_file(&tmp_path);
        return Err(err);
    }

    #[cfg(unix)]
    if let Ok(dir) = fs::File::open(parent) {
        let _ = dir.sync_all();
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::terminal_host::emulator::{AlacrittyEmulator, TerminalGridEmulator};

    fn make_payload(session: &str, pane: &str, line: &str) -> TerminalSnapshotPayload {
        TerminalSnapshotPayload {
            schema_version: 1,
            session_id: session.to_string(),
            pane_id: pane.to_string(),
            generation: 0,
            cols: 80,
            rows: 24,
            cursor_row: 3,
            cursor_col: 12,
            cursor_visible: true,
            cwd: Some("/workspace/app".to_string()),
            title: Some("cargo test".to_string()),
            screen_lines: vec![line.to_string()],
            scrollback_lines: vec!["older line".to_string()],
            snapshot_ansi: Some(format!("{line}\r\n")),
            rehydrate_sequences: Some("\x1b[?2004h".to_string()),
            saved_at_ms: 1_700_000_000_000,
        }
    }

    #[test]
    fn double_buffered_writes_alternate_slots_and_recover_latest() {
        let dir = tempfile::tempdir().unwrap();
        let store = TerminalSnapshotStore::new(dir.path(), SnapshotKey::generate()).unwrap();

        let r1 = store.save(make_payload("sess-1", "pane-1", "gen-1")).unwrap();
        assert_eq!(r1.generation, 1);

        let r2 = store.save(make_payload("sess-1", "pane-1", "gen-2")).unwrap();
        assert_eq!(r2.generation, 2);
        assert_ne!(r1.slot, r2.slot);

        let r3 = store.save(make_payload("sess-1", "pane-1", "gen-3")).unwrap();
        assert_eq!(r3.generation, 3);
        assert_eq!(r3.slot, r1.slot);

        let loaded = store.load("sess-1", "pane-1").unwrap().expect("snapshot");
        assert_eq!(loaded.payload.generation, 3);
        assert_eq!(loaded.payload.screen_lines, vec!["gen-3"]);
        assert_eq!(loaded.slot, r3.slot);
        assert!(!loaded.recovered_from_fallback);
    }

    #[test]
    fn corrupt_or_truncated_latest_slot_falls_back_to_previous_valid_generation() {
        let dir = tempfile::tempdir().unwrap();
        let store = TerminalSnapshotStore::new(dir.path(), SnapshotKey::generate()).unwrap();

        let r1 = store.save(make_payload("sess-fb", "pane-1", "good-gen-1")).unwrap();
        let r2 = store.save(make_payload("sess-fb", "pane-1", "corrupted-gen-2")).unwrap();
        let (path_a, path_b) = store.slot_paths("sess-fb", "pane-1").unwrap();
        let latest_path = match r2.slot {
            SnapshotSlot::A => path_a,
            SnapshotSlot::B => path_b,
        };

        // Simulate mid-write power loss by truncating the latest slot.
        let raw = fs::read(&latest_path).unwrap();
        fs::write(&latest_path, &raw[..raw.len() / 2]).unwrap();

        let loaded = store.load("sess-fb", "pane-1").unwrap().expect("fallback");
        assert_eq!(loaded.payload.generation, 1);
        assert_eq!(loaded.payload.screen_lines, vec!["good-gen-1"]);
        assert_eq!(loaded.slot, r1.slot);
        assert!(loaded.recovered_from_fallback);
    }

    #[test]
    fn rejects_ciphertext_tamper_aad_mismatch_and_wrong_key() {
        let dir = tempfile::tempdir().unwrap();
        let key = SnapshotKey::generate();
        let store = TerminalSnapshotStore::new(dir.path(), key.clone()).unwrap();

        let receipt = store.save(make_payload("sess-sec", "pane-a", "secret-output")).unwrap();
        let (path_a, path_b) = store.slot_paths("sess-sec", "pane-a").unwrap();
        let slot_path = match receipt.slot {
            SnapshotSlot::A => path_a.clone(),
            SnapshotSlot::B => path_b.clone(),
        };

        // 1. Plaintext must not appear in ciphertext on disk.
        let on_disk = fs::read(&slot_path).unwrap();
        assert!(!on_disk.windows(13).any(|w| w == b"secret-output"));

        // 2. Wrong key fails authentication.
        let wrong_key_store =
            TerminalSnapshotStore::new(dir.path(), SnapshotKey::generate()).unwrap();
        assert!(matches!(
            wrong_key_store.load("sess-sec", "pane-a"),
            Err(SnapshotError::AuthenticationFailed)
        ));

        // 3. Copying valid ciphertext into another (session_id, pane_id) slot fails AAD check.
        let (other_a, _) = store.slot_paths("sess-other", "pane-a").unwrap();
        fs::write(&other_a, &on_disk).unwrap();
        assert!(matches!(
            store.load("sess-other", "pane-a"),
            Err(SnapshotError::AuthenticationFailed)
        ));

        // 4. Flipping a header generation byte fails AAD check.
        let mut tampered_header = on_disk.clone();
        tampered_header[15] ^= 0x01;
        fs::write(&slot_path, &tampered_header).unwrap();
        assert!(matches!(
            store.load("sess-sec", "pane-a"),
            Err(SnapshotError::AuthenticationFailed)
        ));

        // 5. Flipping a ciphertext/tag byte fails GCM authentication.
        let mut tampered_ct = on_disk;
        let last = tampered_ct.len() - 1;
        tampered_ct[last] ^= 0x80;
        fs::write(&slot_path, &tampered_ct).unwrap();
        assert!(matches!(
            store.load("sess-sec", "pane-a"),
            Err(SnapshotError::AuthenticationFailed)
        ));
    }

    #[test]
    fn delete_removes_both_slots_and_emulator_roundtrips_through_store() {
        let dir = tempfile::tempdir().unwrap();
        let store = TerminalSnapshotStore::new(
            dir.path(),
            SnapshotKey::derive(b"workspace-master-secret", Some(b"salt-v1")),
        )
        .unwrap();

        let mut emu = AlacrittyEmulator::new(60, 12, Some("/repo".into()));
        emu.feed(b"\x1b]2;Dev Shell\x07hello encrypted snapshot\r\n$ ");
        let payload = emu.to_snapshot_payload("sess-emu", "pane-term", 0, Some(50), 1_700_000_001);

        store.save(payload).unwrap();
        let loaded = store.load("sess-emu", "pane-term").unwrap().unwrap();
        assert_eq!(loaded.payload.title.as_deref(), Some("Dev Shell"));
        assert_eq!(loaded.payload.cwd.as_deref(), Some("/repo"));
        assert_eq!(loaded.payload.screen_lines, vec!["hello encrypted snapshot", "$"]);

        assert!(store.delete("sess-emu", "pane-term").unwrap());
        assert!(store.load("sess-emu", "pane-term").unwrap().is_none());
        assert!(!store.delete("sess-emu", "pane-term").unwrap());

        // Saving again after delete must reset generation to 1 instead of reusing stale cache.
        let fresh = store
            .save(make_payload("sess-emu", "pane-term", "fresh-after-delete"))
            .unwrap();
        assert_eq!(fresh.generation, 1);
    }

    #[test]
    fn save_reprobes_when_another_store_instance_writes_or_corrupts_a_slot() {
        let dir = tempfile::tempdir().unwrap();
        let key = SnapshotKey::generate();
        let store1 = TerminalSnapshotStore::new(dir.path(), key.clone()).unwrap();
        let store2 = TerminalSnapshotStore::new(dir.path(), key).unwrap();

        // store1 writes gen 1, then a separate store instance writes gen 2 and gen 3.
        let r1 = store1.save(make_payload("sess-ext", "pane-1", "gen-1")).unwrap();
        assert_eq!(r1.generation, 1);
        let r2 = store2.save(make_payload("sess-ext", "pane-1", "gen-2")).unwrap();
        assert_eq!(r2.generation, 2);
        let r3 = store2.save(make_payload("sess-ext", "pane-1", "gen-3")).unwrap();
        assert_eq!(r3.generation, 3);

        // store1's next save must detect the changed disk signatures and advance to gen 4 (not regress to 2).
        let r4 = store1.save(make_payload("sess-ext", "pane-1", "gen-4")).unwrap();
        assert_eq!(r4.generation, 4);
        assert_ne!(r4.slot, r3.slot);
        let loaded = store1.load("sess-ext", "pane-1").unwrap().unwrap();
        assert_eq!(loaded.payload.generation, 4);
        assert_eq!(loaded.payload.screen_lines, vec!["gen-4"]);

        // Truncating the latest slot (gen 4) must force store1 to re-probe and overwrite the corrupt slot,
        // keeping the previous valid fallback (gen 3) intact during the write.
        let (path_a, path_b) = store1.slot_paths("sess-ext", "pane-1").unwrap();
        let latest_path = match r4.slot {
            SnapshotSlot::A => path_a,
            SnapshotSlot::B => path_b,
        };
        let raw = fs::read(&latest_path).unwrap();
        fs::write(&latest_path, &raw[..raw.len() / 2]).unwrap();

        let r5 = store1.save(make_payload("sess-ext", "pane-1", "gen-5-after-corrupt")).unwrap();
        assert_eq!(r5.generation, 4);
        assert_eq!(r5.slot, r4.slot, "must overwrite the damaged slot rather than the valid fallback");
        let recovered = store1.load("sess-ext", "pane-1").unwrap().unwrap();
        assert_eq!(recovered.payload.screen_lines, vec!["gen-5-after-corrupt"]);
        assert!(!recovered.recovered_from_fallback);
    }
}
