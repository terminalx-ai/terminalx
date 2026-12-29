//! Full-Duplex Voice Mode & Local ONNX STT/VAD Engine (PRO-617).
//!
//! Provides:
//! 1. Local ONNX model catalog & SHA-256 manifest verifier for `silero_vad.onnx` and
//!    `sherpa-onnx` offline STT / TTS bundles (validating safe local paths, checksums,
//!    and readiness states without storing multi-MB model weights in git).
//! 2. Deterministic PCM energy / neural-probability VAD endpointing state machine
//!    (`VadEndpointDetector`) with speech onset confirmation, hangover silence window,
//!    minimum utterance duration filtering, and full-duplex barge-in detection.
//! 3. Voice-only `speak` tool sanitizer & sentence chunker (`format_for_speech`) that
//!    converts markdown, fenced code blocks, URLs, and deep file paths into concise
//!    spoken summaries.
//!
//! Adapted and modified in pure Rust for TerminalX from Paseo's local-first
//! voice architecture patterns (`getpaseo/paseo`, Apache-2.0; see
//! THIRD-PARTY-NOTICES.md) and Silero/sherpa-onnx conventions. Compiles cleanly
//! in both desktop (`desktop` feature) and headless `terminalx-serve`
//! (`--no-default-features`) workspace builds.

use std::collections::{BTreeMap, HashMap};
use std::fs::File;
use std::io::{BufReader, Read, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::OnceLock;
use std::time::{Duration, Instant, SystemTime};

use parking_lot::Mutex;
use regex::Regex;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

/// Default audio sample rate expected by Silero VAD and sherpa-onnx models (16 kHz mono PCM16).
pub const DEFAULT_VOICE_SAMPLE_RATE_HZ: u32 = 16_000;
/// Default Silero VAD analysis window size in samples (512 samples = 32 ms at 16 kHz).
pub const DEFAULT_VAD_WINDOW_SAMPLES: usize = 512;
/// Default neural speech probability threshold.
pub const DEFAULT_SPEECH_PROB_THRESHOLD: f32 = 0.50;
/// Default normalized PCM RMS threshold when running energy-based VAD.
pub const DEFAULT_SPEECH_RMS_THRESHOLD: f32 = 0.018;
/// Elevated probability threshold during agent TTS playback to prevent echo false triggers.
pub const DEFAULT_BARGE_IN_PROB_THRESHOLD: f32 = 0.65;
/// Elevated RMS threshold during agent TTS playback to reduce acoustic echo barge-in.
pub const DEFAULT_BARGE_IN_RMS_THRESHOLD: f32 = 0.032;
/// Default onset confirmation duration (ms) for normal user speech.
pub const DEFAULT_CONFIRM_MS: u32 = 160;
/// Default onset confirmation duration (ms) for barge-in interruption while agent speaks.
pub const DEFAULT_BARGE_IN_CONFIRM_MS: u32 = 128;
/// Default hangover silence duration (ms) before finalizing an utterance.
pub const DEFAULT_HANGOVER_SILENCE_MS: u32 = 700;
/// Default minimum utterance duration (ms); shorter bursts are discarded as noise.
pub const DEFAULT_MIN_UTTERANCE_MS: u32 = 250;
/// Default maximum characters per spoken TTS chunk.
pub const DEFAULT_MAX_SPEECH_CHUNK_CHARS: usize = 220;
/// Default maximum total characters spoken for a single agent turn.
pub const DEFAULT_MAX_SPEECH_TOTAL_CHARS: usize = 1_200;

/// Optional manifest file inside the local voice models directory mapping
/// `modelId -> { relativeFilePath -> expectedSha256Hex }`.
pub const VOICE_MANIFEST_FILENAME: &str = "manifest.json";
/// Hard upper bound on `manifest.json` size (1 MiB) to prevent unbounded reads.
pub const MAX_VOICE_MANIFEST_BYTES: u64 = 1024 * 1024;

// ---------------------------------------------------------------------------
// 1. Local ONNX Model Catalog & SHA-256 Manifest Verifier
// ---------------------------------------------------------------------------

/// Functional role of a local ONNX speech model bundle.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum VoiceModelKind {
    Vad,
    SttOffline,
    Tts,
}

/// Underlying ONNX runtime family used to load a model bundle.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum VoiceEngineFamily {
    SileroVad,
    Transducer,
    Whisper,
    Kokoro,
    Vits,
}

/// Specification for a single file expected inside a local model directory.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceModelFileSpec {
    /// Path relative to the model's extracted directory (no `..`, no leading `/`).
    pub relative_path: String,
    /// Optional pinned lowercase hex SHA-256 checksum.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_sha256: Option<String>,
    /// Minimum plausible file size in bytes (rejects empty / truncated downloads).
    pub min_size_bytes: u64,
    /// Whether this file is required for the model bundle to be usable.
    pub required: bool,
}

/// Catalog entry describing an installable local ONNX VAD / STT / TTS model bundle.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceModelCatalogEntry {
    pub id: String,
    pub label: String,
    pub description: String,
    pub kind: VoiceModelKind,
    pub family: VoiceEngineFamily,
    pub languages: Vec<String>,
    pub download_size_bytes: u64,
    pub extracted_dir: String,
    pub files: Vec<VoiceModelFileSpec>,
    pub default_for_role: bool,
}

/// Optional on-disk JSON manifest specifying expected SHA-256 digests per model file.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceModelManifest {
    #[serde(default)]
    pub version: u32,
    /// Map of `model_id -> { relative_path -> lowercase_hex_sha256 }`.
    #[serde(default)]
    pub checksums: BTreeMap<String, BTreeMap<String, String>>,
}

/// Verification outcome for a single model artifact file.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum VoiceFileVerificationState {
    Verified {
        sha256: String,
        size_bytes: u64,
    },
    Missing {
        expected_path: String,
    },
    ChecksumMismatch {
        expected_sha256: String,
        actual_sha256: String,
        size_bytes: u64,
    },
    TooSmall {
        min_size_bytes: u64,
        actual_size_bytes: u64,
    },
    UnsafePath {
        reason: String,
    },
    IoError {
        message: String,
    },
}

/// Detailed verification report for one file in a model bundle.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceFileCheckReport {
    pub relative_path: String,
    pub required: bool,
    pub state: VoiceFileVerificationState,
}

/// Aggregate installation and verification readiness for a catalog model.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum VoiceModelReadiness {
    Ready,
    NotInstalled,
    Incomplete,
    Corrupted,
    InvalidPath,
}

/// Verification status for a single local model bundle.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceModelStatus {
    pub id: String,
    pub label: String,
    pub kind: VoiceModelKind,
    pub family: VoiceEngineFamily,
    pub readiness: VoiceModelReadiness,
    pub model_dir: String,
    pub files: Vec<VoiceFileCheckReport>,
    pub missing_files: Vec<String>,
    pub corrupted_files: Vec<String>,
}

/// Overall local ONNX voice stack readiness snapshot.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceRuntimeReadiness {
    pub models_root: String,
    pub local_onnx_ready: bool,
    pub vad_ready: bool,
    pub stt_ready: bool,
    pub tts_ready: bool,
    #[serde(default)]
    pub runner_available: bool,
    pub active_vad_model_id: Option<String>,
    pub active_stt_model_id: Option<String>,
    pub active_tts_model_id: Option<String>,
    pub models: Vec<VoiceModelStatus>,
}

/// Errors produced when validating local model relative paths.
#[derive(Clone, Debug, PartialEq, Eq, thiserror::Error)]
pub enum VoicePathError {
    #[error("model relative path must not be empty")]
    EmptyPath,
    #[error("model relative path contains invalid NUL byte")]
    ContainsNul,
    #[error("model relative path must not be absolute or rooted: {0}")]
    AbsolutePath(String),
    #[error("model relative path must not traverse parent directories: {0}")]
    ParentTraversal(String),
    #[error("resolved model path escapes models root: {0}")]
    EscapesRoot(String),
}

/// Built-in local ONNX catalog covering Silero VAD and sherpa-onnx STT/TTS bundles.
///
/// Individual `VoiceModelFileSpec` entries intentionally leave `expected_sha256: None` because
/// upstream download URLs are not pinned in this catalog; callers downloading assets via
/// [`download_and_verify_model_asset`] must supply a verified 64-character SHA-256 digest via
/// `expectedSha256` or pre-populate it in `<models_root>/manifest.json`.
pub fn default_voice_model_catalog() -> Vec<VoiceModelCatalogEntry> {
    vec![
        VoiceModelCatalogEntry {
            id: "silero-vad-v5".into(),
            label: "Silero VAD v5".into(),
            description: "Low-latency local voice activity detection for speech endpointing and barge-in.".into(),
            kind: VoiceModelKind::Vad,
            family: VoiceEngineFamily::SileroVad,
            languages: vec!["universal".into()],
            download_size_bytes: 2_327_524,
            extracted_dir: "silero-vad-v5".into(),
            files: vec![VoiceModelFileSpec {
                relative_path: "silero_vad.onnx".into(),
                expected_sha256: None,
                min_size_bytes: 1_024,
                required: true,
            }],
            default_for_role: true,
        },
        VoiceModelCatalogEntry {
            id: "parakeet-tdt-0.6b-v2-int8".into(),
            label: "Parakeet TDT 0.6B v2 (INT8)".into(),
            description: "Fast local English sherpa-onnx transducer STT optimized for CPU execution.".into(),
            kind: VoiceModelKind::SttOffline,
            family: VoiceEngineFamily::Transducer,
            languages: vec!["en".into()],
            download_size_bytes: 472_000_000,
            extracted_dir: "sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8".into(),
            files: vec![
                VoiceModelFileSpec {
                    relative_path: "encoder.int8.onnx".into(),
                    expected_sha256: None,
                    min_size_bytes: 1_024,
                    required: true,
                },
                VoiceModelFileSpec {
                    relative_path: "decoder.int8.onnx".into(),
                    expected_sha256: None,
                    min_size_bytes: 1_024,
                    required: true,
                },
                VoiceModelFileSpec {
                    relative_path: "joiner.int8.onnx".into(),
                    expected_sha256: None,
                    min_size_bytes: 1_024,
                    required: true,
                },
                VoiceModelFileSpec {
                    relative_path: "tokens.txt".into(),
                    expected_sha256: None,
                    min_size_bytes: 16,
                    required: true,
                },
            ],
            default_for_role: true,
        },
        VoiceModelCatalogEntry {
            id: "parakeet-tdt-0.6b-v3-int8".into(),
            label: "Parakeet TDT 0.6B v3 Multilingual (INT8)".into(),
            description: "Local sherpa-onnx transducer STT supporting 25 European languages.".into(),
            kind: VoiceModelKind::SttOffline,
            family: VoiceEngineFamily::Transducer,
            languages: vec![
                "bg", "hr", "cs", "da", "nl", "en", "et", "fi", "fr", "de", "el", "hu", "it",
                "lv", "lt", "mt", "pl", "pt", "ro", "sk", "sl", "es", "sv", "ru", "uk",
            ]
            .into_iter()
            .map(String::from)
            .collect(),
            download_size_bytes: 485_000_000,
            extracted_dir: "sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8".into(),
            files: vec![
                VoiceModelFileSpec {
                    relative_path: "encoder.int8.onnx".into(),
                    expected_sha256: None,
                    min_size_bytes: 1_024,
                    required: true,
                },
                VoiceModelFileSpec {
                    relative_path: "decoder.int8.onnx".into(),
                    expected_sha256: None,
                    min_size_bytes: 1_024,
                    required: true,
                },
                VoiceModelFileSpec {
                    relative_path: "joiner.int8.onnx".into(),
                    expected_sha256: None,
                    min_size_bytes: 1_024,
                    required: true,
                },
                VoiceModelFileSpec {
                    relative_path: "tokens.txt".into(),
                    expected_sha256: None,
                    min_size_bytes: 16,
                    required: true,
                },
            ],
            default_for_role: false,
        },
        VoiceModelCatalogEntry {
            id: "whisper-base-int8".into(),
            label: "Whisper Base Multilingual (INT8)".into(),
            description: "Compact sherpa-onnx Whisper STT bundle for broad multilingual transcription.".into(),
            kind: VoiceModelKind::SttOffline,
            family: VoiceEngineFamily::Whisper,
            languages: vec!["en", "es", "fr", "de", "it", "pt", "ja", "ko", "zh", "hi", "ar"]
                .into_iter()
                .map(String::from)
                .collect(),
            download_size_bytes: 110_000_000,
            extracted_dir: "sherpa-onnx-whisper-base".into(),
            files: vec![
                VoiceModelFileSpec {
                    relative_path: "base-encoder.int8.onnx".into(),
                    expected_sha256: None,
                    min_size_bytes: 1_024,
                    required: true,
                },
                VoiceModelFileSpec {
                    relative_path: "base-decoder.int8.onnx".into(),
                    expected_sha256: None,
                    min_size_bytes: 1_024,
                    required: true,
                },
                VoiceModelFileSpec {
                    relative_path: "base-tokens.txt".into(),
                    expected_sha256: None,
                    min_size_bytes: 16,
                    required: true,
                },
            ],
            default_for_role: false,
        },
        VoiceModelCatalogEntry {
            id: "kokoro-en-v0_19".into(),
            label: "Kokoro English v0.19".into(),
            description: "Local ONNX neural speech synthesis for low-latency agent voice replies.".into(),
            kind: VoiceModelKind::Tts,
            family: VoiceEngineFamily::Kokoro,
            languages: vec!["en".into()],
            download_size_bytes: 315_000_000,
            extracted_dir: "kokoro-en-v0_19".into(),
            files: vec![
                VoiceModelFileSpec {
                    relative_path: "model.onnx".into(),
                    expected_sha256: None,
                    min_size_bytes: 1_024,
                    required: true,
                },
                VoiceModelFileSpec {
                    relative_path: "voices.bin".into(),
                    expected_sha256: None,
                    min_size_bytes: 256,
                    required: true,
                },
                VoiceModelFileSpec {
                    relative_path: "tokens.txt".into(),
                    expected_sha256: None,
                    min_size_bytes: 16,
                    required: true,
                },
            ],
            default_for_role: true,
        },
    ]
}

/// Resolves the default directory where TerminalX stores downloaded local ONNX voice models.
pub fn default_voice_models_root() -> PathBuf {
    if let Ok(env_dir) = std::env::var("TERMINALX_VOICE_MODELS_DIR") {
        let trimmed = env_dir.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    if let Some(local_data) = dirs::data_local_dir() {
        return local_data.join("terminalx").join("models").join("local-speech");
    }
    if let Some(home) = dirs::home_dir() {
        return home.join(".terminalx").join("models").join("local-speech");
    }
    PathBuf::from(".terminalx/models/local-speech")
}

/// Validates and joins a model-relative path beneath `root`, rejecting absolute paths,
/// NUL bytes, parent directory traversal (`..`), and symlink escapes outside `root`.
pub fn resolve_safe_model_path(root: &Path, relative_path: &str) -> Result<PathBuf, VoicePathError> {
    let trimmed = relative_path.trim();
    if trimmed.is_empty() {
        return Err(VoicePathError::EmptyPath);
    }
    if trimmed.contains('\0') {
        return Err(VoicePathError::ContainsNul);
    }
    // Reject Windows-style drive letters or UNC paths even on Unix hosts.
    if trimmed.starts_with('/') || trimmed.starts_with('\\') || trimmed.contains(":\\") {
        return Err(VoicePathError::AbsolutePath(trimmed.to_string()));
    }

    let rel = Path::new(trimmed);
    let mut normalized = PathBuf::new();
    for component in rel.components() {
        match component {
            Component::Normal(part) => normalized.push(part),
            Component::CurDir => {}
            Component::ParentDir => {
                return Err(VoicePathError::ParentTraversal(trimmed.to_string()));
            }
            Component::RootDir | Component::Prefix(_) => {
                return Err(VoicePathError::AbsolutePath(trimmed.to_string()));
            }
        }
    }

    if normalized.as_os_str().is_empty() {
        return Err(VoicePathError::EmptyPath);
    }

    let joined = root.join(&normalized);

    // If both root and target exist on disk, canonicalize to prevent symlink escapes.
    if root.exists() && joined.exists() {
        let canonical_root = root
            .canonicalize()
            .map_err(|_| VoicePathError::EscapesRoot(trimmed.to_string()))?;
        let canonical_target = joined
            .canonicalize()
            .map_err(|_| VoicePathError::EscapesRoot(trimmed.to_string()))?;
        if !canonical_target.starts_with(&canonical_root) {
            return Err(VoicePathError::EscapesRoot(trimmed.to_string()));
        }
        return Ok(canonical_target);
    }

    Ok(joined)
}

/// Computes a lowercase hexadecimal SHA-256 digest of an in-memory byte slice.
pub fn sha256_bytes(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    encode_hex_lower(&hasher.finalize())
}

/// Streams a file from disk and computes its lowercase hexadecimal SHA-256 digest and byte length.
pub fn sha256_file(path: &Path) -> Result<(String, u64), std::io::Error> {
    let file = File::open(path)?;
    let mut reader = BufReader::new(file);
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    let mut total_bytes = 0u64;
    loop {
        let read = reader.read(&mut buf)?;
        if read == 0 {
            break;
        }
        hasher.update(&buf[..read]);
        total_bytes = total_bytes.saturating_add(read as u64);
    }
    Ok((encode_hex_lower(&hasher.finalize()), total_bytes))
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct CachedFileDigest {
    len: u64,
    modified: Option<SystemTime>,
    #[cfg(unix)]
    dev: u64,
    #[cfg(unix)]
    ino: u64,
    sha256: String,
}

const MAX_SHA256_CACHE_ENTRIES: usize = 256;

fn file_sha256_cache() -> &'static Mutex<HashMap<PathBuf, CachedFileDigest>> {
    static CACHE: OnceLock<Mutex<HashMap<PathBuf, CachedFileDigest>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn invalidate_file_sha256_cache(path: &Path) {
    let mut cache = file_sha256_cache().lock();
    cache.remove(path);
    if let Ok(canonical) = path.canonicalize() {
        cache.remove(&canonical);
    }
}

/// Computes a file's SHA-256 digest using a metadata-keyed `(path, len, mtime, inode)` cache
/// so repeated readiness checks and utterances do not re-hash multi-hundred-MB ONNX weights.
pub fn sha256_file_cached(path: &Path) -> Result<(String, u64), std::io::Error> {
    let meta = std::fs::metadata(path)?;
    let len = meta.len();
    let modified = meta.modified().ok();
    #[cfg(unix)]
    let (dev, ino) = {
        use std::os::unix::fs::MetadataExt;
        (meta.dev(), meta.ino())
    };
    let key = path.canonicalize().unwrap_or_else(|_| path.to_path_buf());

    {
        let cache = file_sha256_cache().lock();
        if let Some(entry) = cache.get(&key) {
            let same_identity = {
                #[cfg(unix)]
                {
                    entry.dev == dev && entry.ino == ino
                }
                #[cfg(not(unix))]
                {
                    true
                }
            };
            if entry.len == len && entry.modified == modified && same_identity {
                return Ok((entry.sha256.clone(), len));
            }
        }
    }

    let (digest, total_bytes) = sha256_file(path)?;
    let mut cache = file_sha256_cache().lock();
    if cache.len() >= MAX_SHA256_CACHE_ENTRIES {
        cache.clear();
    }
    cache.insert(
        key,
        CachedFileDigest {
            len: total_bytes,
            modified,
            #[cfg(unix)]
            dev,
            #[cfg(unix)]
            ino,
            sha256: digest.clone(),
        },
    );
    Ok((digest, total_bytes))
}

fn encode_hex_lower(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{byte:02x}");
    }
    out
}

/// Validates whether a hex string is a well-formed 64-character SHA-256 digest.
pub fn is_valid_sha256_hex(digest: &str) -> bool {
    let trimmed = digest.trim();
    trimmed.len() == 64 && trimmed.bytes().all(|b| b.is_ascii_hexdigit())
}

/// Loads `manifest.json` from `models_root` if present, confined inside `models_root`,
/// not a symlink, regular file within [`MAX_VOICE_MANIFEST_BYTES`], and valid JSON.
pub fn load_voice_manifest(models_root: &Path) -> Option<VoiceModelManifest> {
    if !models_root.exists() {
        return None;
    }
    let raw_path = models_root.join(VOICE_MANIFEST_FILENAME);
    let symlink_meta = std::fs::symlink_metadata(&raw_path).ok()?;
    if symlink_meta.file_type().is_symlink() || !symlink_meta.is_file() {
        return None;
    }
    if symlink_meta.len() > MAX_VOICE_MANIFEST_BYTES {
        return None;
    }

    let confined = resolve_safe_model_path(models_root, VOICE_MANIFEST_FILENAME).ok()?;

    #[cfg(unix)]
    let file = {
        use std::os::unix::fs::OpenOptionsExt;
        std::fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NONBLOCK | libc::O_NOFOLLOW)
            .open(&confined)
            .ok()?
    };
    #[cfg(not(unix))]
    let file = File::open(&confined).ok()?;

    let meta = file.metadata().ok()?;
    if !meta.is_file() || meta.len() > MAX_VOICE_MANIFEST_BYTES {
        return None;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if meta.dev() != symlink_meta.dev() || meta.ino() != symlink_meta.ino() {
            return None;
        }
    }

    let mut bytes = Vec::with_capacity((meta.len() as usize).min(64 * 1024));
    let mut reader = file.take(MAX_VOICE_MANIFEST_BYTES.saturating_add(1));
    reader.read_to_end(&mut bytes).ok()?;
    if (bytes.len() as u64) > MAX_VOICE_MANIFEST_BYTES {
        return None;
    }
    let raw = String::from_utf8(bytes).ok()?;
    serde_json::from_str::<VoiceModelManifest>(&raw).ok()
}

/// Verifies every file of a single catalog model against safe path rules, minimum size,
/// and optional expected SHA-256 checksums (from the catalog entry or manifest overrides).
pub fn verify_model_manifest(
    models_root: &Path,
    entry: &VoiceModelCatalogEntry,
    checksum_overrides: Option<&BTreeMap<String, String>>,
) -> VoiceModelStatus {
    let model_dir = match resolve_safe_model_path(models_root, &entry.extracted_dir) {
        Ok(dir) => dir,
        Err(err) => {
            return VoiceModelStatus {
                id: entry.id.clone(),
                label: entry.label.clone(),
                kind: entry.kind,
                family: entry.family,
                readiness: VoiceModelReadiness::InvalidPath,
                model_dir: models_root.join(&entry.extracted_dir).display().to_string(),
                files: vec![VoiceFileCheckReport {
                    relative_path: entry.extracted_dir.clone(),
                    required: true,
                    state: VoiceFileVerificationState::UnsafePath {
                        reason: err.to_string(),
                    },
                }],
                missing_files: Vec::new(),
                corrupted_files: vec![entry.extracted_dir.clone()],
            };
        }
    };

    let mut reports = Vec::with_capacity(entry.files.len());
    let mut missing_files = Vec::new();
    let mut corrupted_files = Vec::new();
    let mut required_total = 0usize;
    let mut required_present = 0usize;
    let mut has_invalid_path = false;

    for spec in &entry.files {
        if spec.required {
            required_total += 1;
        }

        let target = match resolve_safe_model_path(&model_dir, &spec.relative_path) {
            Ok(path) => path,
            Err(err) => {
                if spec.required {
                    has_invalid_path = true;
                    corrupted_files.push(spec.relative_path.clone());
                }
                reports.push(VoiceFileCheckReport {
                    relative_path: spec.relative_path.clone(),
                    required: spec.required,
                    state: VoiceFileVerificationState::UnsafePath {
                        reason: err.to_string(),
                    },
                });
                continue;
            }
        };

        if !target.exists() {
            if spec.required {
                missing_files.push(spec.relative_path.clone());
            }
            reports.push(VoiceFileCheckReport {
                relative_path: spec.relative_path.clone(),
                required: spec.required,
                state: VoiceFileVerificationState::Missing {
                    expected_path: target.display().to_string(),
                },
            });
            continue;
        }

        if spec.required {
            required_present += 1;
        }

        let expected_sha = checksum_overrides
            .and_then(|map| map.get(&spec.relative_path))
            .or(spec.expected_sha256.as_ref())
            .map(|s| s.trim().to_ascii_lowercase());

        match sha256_file_cached(&target) {
            Ok((actual_sha256, size_bytes)) => {
                if size_bytes < spec.min_size_bytes {
                    if spec.required {
                        corrupted_files.push(spec.relative_path.clone());
                    }
                    reports.push(VoiceFileCheckReport {
                        relative_path: spec.relative_path.clone(),
                        required: spec.required,
                        state: VoiceFileVerificationState::TooSmall {
                            min_size_bytes: spec.min_size_bytes,
                            actual_size_bytes: size_bytes,
                        },
                    });
                } else if let Some(expected) = expected_sha {
                    if !is_valid_sha256_hex(&expected) || actual_sha256 != expected {
                        if spec.required {
                            corrupted_files.push(spec.relative_path.clone());
                        }
                        reports.push(VoiceFileCheckReport {
                            relative_path: spec.relative_path.clone(),
                            required: spec.required,
                            state: VoiceFileVerificationState::ChecksumMismatch {
                                expected_sha256: expected,
                                actual_sha256,
                                size_bytes,
                            },
                        });
                    } else {
                        reports.push(VoiceFileCheckReport {
                            relative_path: spec.relative_path.clone(),
                            required: spec.required,
                            state: VoiceFileVerificationState::Verified {
                                sha256: actual_sha256,
                                size_bytes,
                            },
                        });
                    }
                } else {
                    reports.push(VoiceFileCheckReport {
                        relative_path: spec.relative_path.clone(),
                        required: spec.required,
                        state: VoiceFileVerificationState::Verified {
                            sha256: actual_sha256,
                            size_bytes,
                        },
                    });
                }
            }
            Err(err) => {
                if spec.required {
                    corrupted_files.push(spec.relative_path.clone());
                }
                reports.push(VoiceFileCheckReport {
                    relative_path: spec.relative_path.clone(),
                    required: spec.required,
                    state: VoiceFileVerificationState::IoError {
                        message: err.to_string(),
                    },
                });
            }
        }
    }

    let readiness = if has_invalid_path {
        VoiceModelReadiness::InvalidPath
    } else if !corrupted_files.is_empty() {
        VoiceModelReadiness::Corrupted
    } else if missing_files.is_empty() {
        VoiceModelReadiness::Ready
    } else if required_present == 0 && required_total > 0 {
        VoiceModelReadiness::NotInstalled
    } else {
        VoiceModelReadiness::Incomplete
    };

    VoiceModelStatus {
        id: entry.id.clone(),
        label: entry.label.clone(),
        kind: entry.kind,
        family: entry.family,
        readiness,
        model_dir: model_dir.display().to_string(),
        files: reports,
        missing_files,
        corrupted_files,
    }
}

/// Inspects the entire local voice model directory and computes aggregate ONNX weight readiness.
pub fn inspect_voice_models(
    models_root: &Path,
    catalog: &[VoiceModelCatalogEntry],
    manifest_override: Option<&VoiceModelManifest>,
) -> VoiceRuntimeReadiness {
    inspect_voice_models_internal(models_root, catalog, manifest_override, None)
}

/// Inspects local voice model weights AND checks whether the `sherpa-onnx-offline` runtime binary
/// is available, so `local_onnx_ready` is true only when both verified weights and runtime exist.
pub fn inspect_voice_runtime(
    models_root: &Path,
    catalog: &[VoiceModelCatalogEntry],
    manifest_override: Option<&VoiceModelManifest>,
    runner_override: Option<&Path>,
) -> VoiceRuntimeReadiness {
    let runner_available = resolve_sherpa_onnx_runner(runner_override).is_some();
    inspect_voice_models_internal(models_root, catalog, manifest_override, Some(runner_available))
}

fn inspect_voice_models_internal(
    models_root: &Path,
    catalog: &[VoiceModelCatalogEntry],
    manifest_override: Option<&VoiceModelManifest>,
    runner_check: Option<bool>,
) -> VoiceRuntimeReadiness {
    let disk_manifest = if manifest_override.is_none() {
        load_voice_manifest(models_root)
    } else {
        None
    };
    let manifest = manifest_override.or(disk_manifest.as_ref());

    let models: Vec<VoiceModelStatus> = catalog
        .iter()
        .map(|entry| {
            let overrides = manifest.and_then(|m| m.checksums.get(&entry.id));
            verify_model_manifest(models_root, entry, overrides)
        })
        .collect();

    let active_vad_model_id = pick_ready_model(&models, catalog, VoiceModelKind::Vad);
    let active_stt_model_id = pick_ready_model(&models, catalog, VoiceModelKind::SttOffline);
    let active_tts_model_id = pick_ready_model(&models, catalog, VoiceModelKind::Tts);

    let vad_ready = active_vad_model_id.is_some();
    let stt_ready = active_stt_model_id.is_some();
    let tts_ready = active_tts_model_id.is_some();
    let (local_onnx_ready, runner_available) = match runner_check {
        Some(avail) => (vad_ready && stt_ready && avail, avail),
        None => (vad_ready && stt_ready, false),
    };

    VoiceRuntimeReadiness {
        models_root: models_root.display().to_string(),
        local_onnx_ready,
        vad_ready,
        stt_ready,
        tts_ready,
        runner_available,
        active_vad_model_id,
        active_stt_model_id,
        active_tts_model_id,
        models,
    }
}

fn pick_ready_model(
    statuses: &[VoiceModelStatus],
    catalog: &[VoiceModelCatalogEntry],
    kind: VoiceModelKind,
) -> Option<String> {
    // Prefer a ready default-for-role model first, then any ready model of the requested kind.
    statuses
        .iter()
        .find(|status| {
            status.kind == kind
                && status.readiness == VoiceModelReadiness::Ready
                && catalog
                    .iter()
                    .any(|entry| entry.id == status.id && entry.default_for_role)
        })
        .or_else(|| {
            statuses
                .iter()
                .find(|status| status.kind == kind && status.readiness == VoiceModelReadiness::Ready)
        })
        .map(|status| status.id.clone())
}

// ---------------------------------------------------------------------------
// 2. Deterministic PCM Energy / Probability VAD Endpointing & Barge-In
// ---------------------------------------------------------------------------

/// Tuning parameters for deterministic voice activity endpointing and barge-in detection.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VadConfig {
    pub sample_rate_hz: u32,
    pub window_samples: usize,
    pub speech_prob_threshold: f32,
    pub speech_rms_threshold: f32,
    pub barge_in_prob_threshold: f32,
    pub barge_in_rms_threshold: f32,
    pub confirm_ms: u32,
    pub barge_in_confirm_ms: u32,
    pub hangover_silence_ms: u32,
    pub min_utterance_ms: u32,
}

impl Default for VadConfig {
    fn default() -> Self {
        Self {
            sample_rate_hz: DEFAULT_VOICE_SAMPLE_RATE_HZ,
            window_samples: DEFAULT_VAD_WINDOW_SAMPLES,
            speech_prob_threshold: DEFAULT_SPEECH_PROB_THRESHOLD,
            speech_rms_threshold: DEFAULT_SPEECH_RMS_THRESHOLD,
            barge_in_prob_threshold: DEFAULT_BARGE_IN_PROB_THRESHOLD,
            barge_in_rms_threshold: DEFAULT_BARGE_IN_RMS_THRESHOLD,
            confirm_ms: DEFAULT_CONFIRM_MS,
            barge_in_confirm_ms: DEFAULT_BARGE_IN_CONFIRM_MS,
            hangover_silence_ms: DEFAULT_HANGOVER_SILENCE_MS,
            min_utterance_ms: DEFAULT_MIN_UTTERANCE_MS,
        }
    }
}

/// Current phase of the VAD endpointing state machine.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum VadPhase {
    Idle,
    Confirming,
    Speaking,
    Hangover,
}

/// Events emitted by [`VadEndpointDetector`] as audio frames are processed.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum VadEvent {
    SpeechStarted {
        timestamp_ms: u64,
        barge_in: bool,
        rms: f32,
        probability: f32,
    },
    BargeInDetected {
        timestamp_ms: u64,
        rms: f32,
        probability: f32,
    },
    UtteranceEnded {
        started_at_ms: u64,
        ended_at_ms: u64,
        duration_ms: u64,
        accepted: bool,
    },
    SpeechDiscarded {
        timestamp_ms: u64,
        duration_ms: u64,
        reason: String,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum InternalVadState {
    Idle,
    Confirming {
        onset_ms: u64,
        barge_in_candidate: bool,
    },
    Speaking {
        speech_started_ms: u64,
        barge_in_emitted: bool,
    },
    Hangover {
        speech_started_ms: u64,
        silence_started_ms: u64,
        barge_in_emitted: bool,
    },
}

/// Computes normalized root-mean-square energy in `[0.0, 1.0]` for signed 16-bit PCM audio.
pub fn pcm16_rms(samples: &[i16]) -> f32 {
    if samples.is_empty() {
        return 0.0;
    }
    let sum_sq: f64 = samples
        .iter()
        .map(|&sample| {
            let norm = (sample as f64) / 32_768.0;
            norm * norm
        })
        .sum();
    (sum_sq / (samples.len() as f64)).sqrt().clamp(0.0, 1.0) as f32
}

/// Decodes little-endian signed 16-bit PCM bytes into `i16` samples (ignoring any trailing odd byte).
pub fn pcm16le_bytes_to_samples(bytes: &[u8]) -> Vec<i16> {
    bytes
        .as_chunks::<2>()
        .0
        .iter()
        .map(|&pair| i16::from_le_bytes(pair))
        .collect()
}

/// Deterministic VAD endpointing and full-duplex barge-in detector.
#[derive(Clone, Debug)]
pub struct VadEndpointDetector {
    config: VadConfig,
    state: InternalVadState,
    agent_speaking: bool,
    timestamp_ms: u64,
    pending_samples: Vec<i16>,
}

impl VadEndpointDetector {
    pub fn new(config: VadConfig) -> Self {
        Self {
            config,
            state: InternalVadState::Idle,
            agent_speaking: false,
            timestamp_ms: 0,
            pending_samples: Vec::new(),
        }
    }

    pub fn config(&self) -> &VadConfig {
        &self.config
    }

    pub fn phase(&self) -> VadPhase {
        match self.state {
            InternalVadState::Idle => VadPhase::Idle,
            InternalVadState::Confirming { .. } => VadPhase::Confirming,
            InternalVadState::Speaking { .. } => VadPhase::Speaking,
            InternalVadState::Hangover { .. } => VadPhase::Hangover,
        }
    }

    pub fn timestamp_ms(&self) -> u64 {
        self.timestamp_ms
    }

    pub fn is_agent_speaking(&self) -> bool {
        self.agent_speaking
    }

    /// Updates whether the agent is currently playing TTS output.
    /// When `true`, elevated barge-in thresholds apply and confirmed user speech triggers
    /// [`VadEvent::BargeInDetected`] so TTS playback can be immediately cancelled.
    pub fn set_agent_speaking(&mut self, speaking: bool) {
        self.agent_speaking = speaking;
    }

    /// Resets the endpointing state machine and buffered PCM samples back to idle.
    pub fn reset(&mut self) {
        self.state = InternalVadState::Idle;
        self.pending_samples.clear();
    }

    /// Processes signed 16-bit PCM audio in `config.window_samples` windows.
    pub fn process_pcm16(
        &mut self,
        samples: &[i16],
        speech_probability: Option<f32>,
    ) -> Vec<VadEvent> {
        if samples.is_empty() {
            return Vec::new();
        }
        let window_size = self.config.window_samples.max(1);
        let sample_rate = self.config.sample_rate_hz.max(1) as u64;
        let frame_ms = ((window_size as u64) * 1_000 / sample_rate).max(1);

        self.pending_samples.extend_from_slice(samples);
        let mut events = Vec::new();
        while self.pending_samples.len() >= window_size {
            let chunk: Vec<i16> = self.pending_samples.drain(..window_size).collect();
            let rms = pcm16_rms(&chunk);
            events.extend(self.process_frame(frame_ms, rms, speech_probability));
        }
        events
    }

    /// Advances the VAD state machine by one analyzed audio frame of `frame_ms` duration.
    pub fn process_frame(
        &mut self,
        frame_ms: u64,
        rms: f32,
        speech_probability: Option<f32>,
    ) -> Vec<VadEvent> {
        let clamped_rms = rms.clamp(0.0, 1.0);
        let clamped_prob = speech_probability.map(|p| p.clamp(0.0, 1.0));
        let prev_ts = self.timestamp_ms;
        self.timestamp_ms = self.timestamp_ms.saturating_add(frame_ms);
        let now = self.timestamp_ms;

        let prob_threshold = if self.agent_speaking {
            self.config.barge_in_prob_threshold
        } else {
            self.config.speech_prob_threshold
        };
        let rms_threshold = if self.agent_speaking {
            self.config.barge_in_rms_threshold
        } else {
            self.config.speech_rms_threshold
        };

        let is_speech = match clamped_prob {
            Some(prob) => prob >= prob_threshold,
            None => clamped_rms >= rms_threshold,
        };
        let reported_prob = clamped_prob.unwrap_or_else(|| {
            if rms_threshold <= f32::EPSILON {
                if clamped_rms > 0.0 { 1.0 } else { 0.0 }
            } else {
                (clamped_rms / rms_threshold).clamp(0.0, 1.0)
            }
        });

        let mut events = Vec::new();

        match self.state {
            InternalVadState::Idle => {
                if is_speech {
                    let required_confirm = self.required_confirm_ms() as u64;
                    if frame_ms >= required_confirm {
                        let barge_in = self.agent_speaking;
                        self.state = InternalVadState::Speaking {
                            speech_started_ms: prev_ts,
                            barge_in_emitted: barge_in,
                        };
                        if barge_in {
                            events.push(VadEvent::BargeInDetected {
                                timestamp_ms: now,
                                rms: clamped_rms,
                                probability: reported_prob,
                            });
                        }
                        events.push(VadEvent::SpeechStarted {
                            timestamp_ms: now,
                            barge_in,
                            rms: clamped_rms,
                            probability: reported_prob,
                        });
                    } else {
                        self.state = InternalVadState::Confirming {
                            onset_ms: prev_ts,
                            barge_in_candidate: self.agent_speaking,
                        };
                    }
                }
            }

            InternalVadState::Confirming {
                onset_ms,
                barge_in_candidate,
            } => {
                if !is_speech {
                    self.state = InternalVadState::Idle;
                } else {
                    let barge_in = barge_in_candidate || self.agent_speaking;
                    let required_confirm = if barge_in {
                        self.config.barge_in_confirm_ms as u64
                    } else {
                        self.config.confirm_ms as u64
                    };
                    if now.saturating_sub(onset_ms) >= required_confirm {
                        self.state = InternalVadState::Speaking {
                            speech_started_ms: onset_ms,
                            barge_in_emitted: barge_in,
                        };
                        if barge_in {
                            events.push(VadEvent::BargeInDetected {
                                timestamp_ms: now,
                                rms: clamped_rms,
                                probability: reported_prob,
                            });
                        }
                        events.push(VadEvent::SpeechStarted {
                            timestamp_ms: now,
                            barge_in,
                            rms: clamped_rms,
                            probability: reported_prob,
                        });
                    }
                }
            }

            InternalVadState::Speaking {
                speech_started_ms,
                barge_in_emitted,
            } => {
                if !is_speech {
                    if self.config.hangover_silence_ms == 0 {
                        events.extend(self.finalize_utterance(speech_started_ms, prev_ts, now));
                    } else {
                        self.state = InternalVadState::Hangover {
                            speech_started_ms,
                            silence_started_ms: prev_ts,
                            barge_in_emitted,
                        };
                    }
                } else if self.agent_speaking && !barge_in_emitted {
                    self.state = InternalVadState::Speaking {
                        speech_started_ms,
                        barge_in_emitted: true,
                    };
                    events.push(VadEvent::BargeInDetected {
                        timestamp_ms: now,
                        rms: clamped_rms,
                        probability: reported_prob,
                    });
                }
            }

            InternalVadState::Hangover {
                speech_started_ms,
                silence_started_ms,
                barge_in_emitted,
            } => {
                if is_speech {
                    let mut emitted = barge_in_emitted;
                    if self.agent_speaking && !emitted {
                        emitted = true;
                        events.push(VadEvent::BargeInDetected {
                            timestamp_ms: now,
                            rms: clamped_rms,
                            probability: reported_prob,
                        });
                    }
                    self.state = InternalVadState::Speaking {
                        speech_started_ms,
                        barge_in_emitted: emitted,
                    };
                } else if now.saturating_sub(silence_started_ms)
                    >= self.config.hangover_silence_ms as u64
                {
                    events.extend(self.finalize_utterance(speech_started_ms, silence_started_ms, now));
                }
            }
        }

        events
    }

    /// Forces endpointing for any in-flight utterance (e.g. push-to-talk release or mute).
    pub fn flush(&mut self) -> Vec<VadEvent> {
        self.pending_samples.clear();
        let now = self.timestamp_ms;
        match self.state {
            InternalVadState::Idle => Vec::new(),
            InternalVadState::Confirming { onset_ms, .. } => {
                self.state = InternalVadState::Idle;
                let duration_ms = now.saturating_sub(onset_ms);
                vec![VadEvent::SpeechDiscarded {
                    timestamp_ms: now,
                    duration_ms,
                    reason: "unconfirmed_on_flush".into(),
                }]
            }
            InternalVadState::Speaking { speech_started_ms, .. } => {
                self.finalize_utterance(speech_started_ms, now, now)
            }
            InternalVadState::Hangover {
                speech_started_ms,
                silence_started_ms,
                ..
            } => self.finalize_utterance(speech_started_ms, silence_started_ms, now),
        }
    }

    fn required_confirm_ms(&self) -> u32 {
        if self.agent_speaking {
            self.config.barge_in_confirm_ms
        } else {
            self.config.confirm_ms
        }
    }

    fn finalize_utterance(
        &mut self,
        speech_started_ms: u64,
        ended_at_ms: u64,
        now_ms: u64,
    ) -> Vec<VadEvent> {
        self.state = InternalVadState::Idle;
        let duration_ms = ended_at_ms.saturating_sub(speech_started_ms);
        let accepted = duration_ms >= self.config.min_utterance_ms as u64;
        let mut events = vec![VadEvent::UtteranceEnded {
            started_at_ms: speech_started_ms,
            ended_at_ms,
            duration_ms,
            accepted,
        }];
        if !accepted {
            events.push(VadEvent::SpeechDiscarded {
                timestamp_ms: now_ms,
                duration_ms,
                reason: "below_min_utterance_duration".into(),
            });
        }
        events
    }
}

// ---------------------------------------------------------------------------
// 3. Voice-Only `speak` Tool Sanitizer & Chunker
// ---------------------------------------------------------------------------

/// Options controlling how markdown / technical output is prepared for spoken TTS.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpeechFormatOptions {
    pub max_chunk_chars: usize,
    pub max_total_chars: usize,
    pub code_block_placeholder: String,
}

impl Default for SpeechFormatOptions {
    fn default() -> Self {
        Self {
            max_chunk_chars: DEFAULT_MAX_SPEECH_CHUNK_CHARS,
            max_total_chars: DEFAULT_MAX_SPEECH_TOTAL_CHARS,
            code_block_placeholder: "Code snippet omitted.".into(),
        }
    }
}

/// Sanitized spoken text and sentence-bounded TTS chunks produced by [`format_for_speech`].
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FormattedSpeechOutput {
    pub spoken_text: String,
    pub chunks: Vec<String>,
    pub omitted_code_blocks: usize,
    pub replaced_urls: usize,
    pub replaced_paths: usize,
    pub truncated: bool,
}

fn fenced_code_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?s)```([a-zA-Z0-9_+-]*)\r?\n.*?```|```.*?```").unwrap())
}

fn md_image_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"!\[([^\]]*)\]\([^)]+\)").unwrap())
}

fn md_link_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"\[([^\]]+)\]\((https?://[^)\s]+|[^)\s]+)\)").unwrap())
}

fn bare_url_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"https?://[^\s<>)\]]+").unwrap())
}

fn file_path_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    // Matches Unix/Windows paths with at least two segments (e.g. `/Users/dev/foo.rs:12`,
    // `src-tauri/src/voice_duplex.rs`, `C:\repo\src\app.ts`).
    RE.get_or_init(|| {
        Regex::new(r"(?P<prefix>^|[\s(])(?P<path>(?:[A-Za-z]:\\|/|~/|\./|\.\./)?(?:[A-Za-z0-9._@-]+[/\\])+[A-Za-z0-9._@-]+(?::\d+(?::\d+)?)?)")
            .unwrap()
    })
}

fn inline_code_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"`([^`]+)`").unwrap())
}

fn html_tag_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"</?[A-Za-z][^>]*>").unwrap())
}

fn markdown_table_sep_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?m)^\s*\|?[\s:-]+\|[\s|:-]*$").unwrap())
}

fn heading_or_quote_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?m)^\s*(?:#{1,6}\s+|>\s*|[-*+]\s+|\d+\.\s+)").unwrap())
}

fn horizontal_rule_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?m)^\s*(?:---+|\*\*\*+|___+)\s*$").unwrap())
}

fn emphasis_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(\*\*|__|~~)").unwrap())
}

fn whitespace_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"\s+").unwrap())
}

/// Sanitizes markdown, fenced code blocks, URLs, and deep file paths into natural,
/// concise spoken text split into low-latency TTS chunks.
pub fn format_for_speech(input: &str, options: &SpeechFormatOptions) -> FormattedSpeechOutput {
    if input.trim().is_empty() {
        return FormattedSpeechOutput {
            spoken_text: String::new(),
            chunks: Vec::new(),
            omitted_code_blocks: 0,
            replaced_urls: 0,
            replaced_paths: 0,
            truncated: false,
        };
    }

    let mut omitted_code_blocks = 0usize;
    let mut replaced_urls = 0usize;
    let mut replaced_paths = 0usize;

    // 1. Replace fenced code blocks with crisp spoken placeholders.
    let placeholder = options.code_block_placeholder.trim();
    let without_code = fenced_code_regex().replace_all(input, |caps: &regex::Captures| {
        omitted_code_blocks += 1;
        let lang = caps.get(1).map(|m| m.as_str().trim()).unwrap_or("");
        if placeholder.is_empty() {
            String::from(" ")
        } else if !lang.is_empty() && placeholder == "Code snippet omitted." {
            format!(" {} code snippet omitted. ", format_language_tag(lang))
        } else {
            format!(" {placeholder} ")
        }
    });

    // 2. Replace markdown images and links while keeping human-readable labels.
    let without_images = md_image_regex().replace_all(&without_code, |caps: &regex::Captures| {
        let alt = caps.get(1).map(|m| m.as_str().trim()).unwrap_or("");
        if alt.is_empty() {
            String::from(" ")
        } else {
            format!(" {alt} ")
        }
    });

    let without_md_links = md_link_regex().replace_all(&without_images, |caps: &regex::Captures| {
        let target = caps.get(2).map(|m| m.as_str()).unwrap_or("");
        if target.starts_with("http://") || target.starts_with("https://") {
            replaced_urls += 1;
        }
        let label = caps.get(1).map(|m| m.as_str().trim()).unwrap_or("");
        format!(" {label} ")
    });

    // 3. Replace bare URLs with concise spoken host summaries.
    let without_urls = bare_url_regex().replace_all(&without_md_links, |caps: &regex::Captures| {
        replaced_urls += 1;
        let raw_url = caps.get(0).map(|m| m.as_str()).unwrap_or("");
        match url::Url::parse(raw_url).ok().and_then(|u| u.host_str().map(String::from)) {
            Some(host) => format!("link to {host}"),
            None => String::from("a link"),
        }
    });

    // 4. Strip inline code backticks (preserving short code tokens for path/text cleanup).
    let without_inline_code = inline_code_regex().replace_all(&without_urls, "$1");

    // 5. Shorten multi-segment file paths to their readable filename.
    let without_paths = file_path_regex().replace_all(&without_inline_code, |caps: &regex::Captures| {
        let prefix = caps.name("prefix").map(|m| m.as_str()).unwrap_or("");
        let raw_path = caps.name("path").map(|m| m.as_str()).unwrap_or("");
        // Preserve trailing punctuation that isn't part of a path.
        let trimmed_path = raw_path.trim_end_matches(['.', ',', ';', ')', ']']);
        let trailing = &raw_path[trimmed_path.len()..];
        if let Some(short) = summarize_file_path(trimmed_path) {
            replaced_paths += 1;
            format!("{prefix}{short}{trailing}")
        } else {
            format!("{prefix}{raw_path}")
        }
    });

    // 6. Strip remaining markdown block/inline formatting & HTML tags.
    let without_tables = markdown_table_sep_regex().replace_all(&without_paths, " ");
    let without_rules = horizontal_rule_regex().replace_all(&without_tables, " ");
    let without_prefixes = heading_or_quote_regex().replace_all(&without_rules, "");
    let without_html = html_tag_regex().replace_all(&without_prefixes, " ");
    let without_emphasis = emphasis_regex().replace_all(&without_html, "");
    let without_pipes = without_emphasis.replace('|', ", ");
    let without_single_stars = strip_single_markdown_stars(&without_pipes);

    // Normalize line breaks into sentence boundaries where appropriate, then collapse spaces.
    let mut normalized_lines = Vec::new();
    for line in without_single_stars.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        normalized_lines.push(trimmed.to_string());
    }
    let joined = join_spoken_lines(&normalized_lines);
    let collapsed = whitespace_regex().replace_all(joined.trim(), " ").into_owned();
    let cleaned = collapsed
        .replace(" .", ".")
        .replace(" ,", ",")
        .replace(" !", "!")
        .replace(" ?", "?")
        .replace("..", ".");

    let max_total = options.max_total_chars.max(1);
    let (spoken_text, truncated) = truncate_spoken_text(&cleaned, max_total);
    let max_chunk = options.max_chunk_chars.max(20);
    let chunks = chunk_spoken_text(&spoken_text, max_chunk);

    FormattedSpeechOutput {
        spoken_text,
        chunks,
        omitted_code_blocks,
        replaced_urls,
        replaced_paths,
        truncated,
    }
}

fn format_language_tag(lang: &str) -> String {
    match lang.to_ascii_lowercase().as_str() {
        "rs" | "rust" => "Rust".into(),
        "ts" | "tsx" | "typescript" => "TypeScript".into(),
        "js" | "jsx" | "javascript" => "JavaScript".into(),
        "py" | "python" => "Python".into(),
        "sh" | "bash" | "zsh" | "shell" => "Shell".into(),
        "json" => "JSON".into(),
        "yaml" | "yml" => "YAML".into(),
        "sql" => "SQL".into(),
        other => other.to_string(),
    }
}

fn summarize_file_path(path: &str) -> Option<String> {
    // Strip optional `:line` or `:line:col` suffix.
    let without_line = path.split(':').next().unwrap_or(path);
    let segments: Vec<&str> = without_line
        .split(['/', '\\'])
        .filter(|s| !s.is_empty() && *s != "." && *s != ".." && *s != "~")
        .collect();
    if segments.len() < 2 {
        return None;
    }
    let last = *segments.last()?;
    if last.is_empty() {
        return None;
    }
    Some(last.to_string())
}

fn strip_single_markdown_stars(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let chars: Vec<char> = input.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        if chars[i] == '*' {
            // Skip markdown italic markers around words.
            i += 1;
            continue;
        }
        out.push(chars[i]);
        i += 1;
    }
    out
}

fn join_spoken_lines(lines: &[String]) -> String {
    let mut out = String::new();
    for (idx, line) in lines.iter().enumerate() {
        if idx > 0 {
            let prev_ends_sentence = out
                .chars()
                .last()
                .is_some_and(|c| matches!(c, '.' | '!' | '?' | ':' | ';'));
            if prev_ends_sentence {
                out.push(' ');
            } else {
                out.push_str(". ");
            }
        }
        out.push_str(line);
    }
    out
}

fn truncate_spoken_text(text: &str, max_chars: usize) -> (String, bool) {
    if text.chars().count() <= max_chars {
        return (text.to_string(), false);
    }
    let budget = max_chars.saturating_sub(3);
    let mut slice: String = text.chars().take(budget).collect();
    if let Some(last_sentence) = slice.rfind(['.', '!', '?']) {
        if last_sentence >= budget / 2 {
            slice.truncate(last_sentence + 1);
            return (slice.trim().to_string(), true);
        }
    }
    if let Some(last_space) = slice.rfind(' ') {
        if last_space > 0 {
            slice.truncate(last_space);
        }
    }
    let trimmed = slice.trim_end_matches(|c: char| c.is_whitespace() || c == ',');
    (format!("{trimmed}..."), true)
}

fn chunk_spoken_text(text: &str, max_chunk_chars: usize) -> Vec<String> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }

    let sentences = split_sentences(trimmed);
    let mut chunks = Vec::new();
    let mut current = String::new();

    for sentence in sentences {
        let sentence_len = sentence.chars().count();
        if sentence_len > max_chunk_chars {
            if !current.is_empty() {
                chunks.push(std::mem::take(&mut current));
            }
            chunks.extend(split_long_sentence(&sentence, max_chunk_chars));
            continue;
        }

        let current_len = current.chars().count();
        let projected = if current.is_empty() {
            sentence_len
        } else {
            current_len + 1 + sentence_len
        };

        if projected <= max_chunk_chars {
            if !current.is_empty() {
                current.push(' ');
            }
            current.push_str(&sentence);
        } else {
            if !current.is_empty() {
                chunks.push(std::mem::take(&mut current));
            }
            current.push_str(&sentence);
        }
    }

    if !current.is_empty() {
        chunks.push(current);
    }

    chunks
}

fn split_sentences(text: &str) -> Vec<String> {
    let mut sentences = Vec::new();
    let mut current = String::new();
    let chars: Vec<char> = text.chars().collect();
    let mut i = 0;

    while i < chars.len() {
        let ch = chars[i];
        current.push(ch);
        let is_terminal = matches!(ch, '.' | '!' | '?');
        let next_is_boundary = i + 1 >= chars.len() || chars[i + 1].is_whitespace();
        if is_terminal && next_is_boundary {
            let candidate = current.trim();
            if !candidate.is_empty() {
                sentences.push(candidate.to_string());
            }
            current.clear();
        }
        i += 1;
    }

    let remainder = current.trim();
    if !remainder.is_empty() {
        sentences.push(remainder.to_string());
    }
    sentences
}

fn split_long_sentence(sentence: &str, max_chunk_chars: usize) -> Vec<String> {
    let mut out = Vec::new();
    let mut current = String::new();

    for word in sentence.split_whitespace() {
        let word_len = word.chars().count();
        if word_len > max_chunk_chars {
            if !current.is_empty() {
                out.push(std::mem::take(&mut current));
            }
            let chars: Vec<char> = word.chars().collect();
            for part in chars.chunks(max_chunk_chars) {
                out.push(part.iter().collect());
            }
            continue;
        }

        let projected = if current.is_empty() {
            word_len
        } else {
            current.chars().count() + 1 + word_len
        };
        if projected <= max_chunk_chars {
            if !current.is_empty() {
                current.push(' ');
            }
            current.push_str(word);
        } else {
            if !current.is_empty() {
                out.push(std::mem::take(&mut current));
            }
            current.push_str(word);
        }
    }

    if !current.is_empty() {
        out.push(current);
    }
    out
}

// ---------------------------------------------------------------------------
// 3b. Local ONNX Model Setup, Verified Asset Download & Audio Bridge
// ---------------------------------------------------------------------------

/// Tauri event channel emitted during local ONNX model asset downloads.
pub const VOICE_DOWNLOAD_PROGRESS_EVENT: &str = "voice:model-download-progress";

/// Maximum accepted raw audio payload per utterance bridge call (20 MiB).
pub const MAX_VOICE_AUDIO_BYTES: usize = 20 * 1024 * 1024;

/// Maximum accepted base64-encoded audio payload length before decoding.
pub const MAX_VOICE_AUDIO_BASE64_BYTES: usize = (MAX_VOICE_AUDIO_BYTES / 3 + 2) * 4;

/// Hard upper bound on a single downloaded ONNX model asset (1 GiB).
pub const MAX_MODEL_ASSET_DOWNLOAD_BYTES: u64 = 1024 * 1024 * 1024;

/// Maximum HTTP redirect hops followed during model asset download.
pub const MAX_MODEL_DOWNLOAD_REDIRECTS: usize = 5;

/// Default connect timeout for model asset downloads.
pub const VOICE_DOWNLOAD_CONNECT_TIMEOUT: Duration = Duration::from_secs(15);

/// Default read timeout for model asset downloads.
pub const VOICE_DOWNLOAD_READ_TIMEOUT: Duration = Duration::from_secs(60);

/// Default timeout for `sherpa-onnx-offline` subprocess transcription.
pub const DEFAULT_SHERPA_TIMEOUT: Duration = Duration::from_secs(30);

/// Minimum interval between non-terminal download progress IPC events.
const PROGRESS_EMIT_MIN_INTERVAL: Duration = Duration::from_millis(100);

/// Minimum byte delta between non-terminal download progress IPC events.
const PROGRESS_EMIT_MIN_BYTES: u64 = 512 * 1024;

/// Explicit allowlist of trusted HTTPS hosts for downloading ONNX voice model weights.
pub const ALLOWED_VOICE_MODEL_HOSTS: &[&str] = &[
    "github.com",
    "objects.githubusercontent.com",
    "release-assets.githubusercontent.com",
    "huggingface.co",
    "cdn-lfs.huggingface.co",
    "cdn-lfs-us-1.huggingface.co",
    "cdn-lfs-eu-1.huggingface.co",
];

fn manifest_write_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

/// Returns TerminalX's managed local voice models root (`<store::root()>/voice-models`).
pub fn managed_voice_models_root() -> Result<PathBuf, String> {
    crate::store::root()
        .map(|root| root.join("voice-models"))
        .map_err(|err| format!("failed to resolve managed voice models root: {err}"))
}

/// Confines any optional IPC `models_dir` parameter strictly inside `managed_root`
/// (rejecting `..`, NUL bytes, arbitrary absolute paths, and symlink escapes).
pub fn resolve_confined_models_root(
    managed_root: &Path,
    models_dir: Option<&str>,
) -> Result<PathBuf, String> {
    let Some(raw) = models_dir.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(managed_root.to_path_buf());
    };
    if raw.contains('\0') {
        return Err("modelsDir contains invalid NUL byte".into());
    }
    let candidate = Path::new(raw);
    if candidate.is_absolute() || raw.starts_with('/') || raw.starts_with('\\') || raw.contains(":\\")
    {
        for component in candidate.components() {
            if matches!(component, Component::ParentDir) {
                return Err("modelsDir must not contain parent traversal (`..`)".into());
            }
        }
        // Only permit an absolute path if it is identical to or strictly inside `managed_root`.
        let canonical_root = managed_root
            .canonicalize()
            .unwrap_or_else(|_| managed_root.to_path_buf());
        let canonical_candidate = if candidate.exists() {
            candidate
                .canonicalize()
                .map_err(|err| format!("invalid modelsDir path: {err}"))?
        } else {
            // Walk up to the nearest existing ancestor to catch symlink escapes before creation.
            let mut ancestor = candidate;
            let mut suffix = Vec::new();
            while !ancestor.exists() {
                if let Some(name) = ancestor.file_name() {
                    suffix.push(name.to_os_string());
                } else {
                    break;
                }
                match ancestor.parent() {
                    Some(parent) => ancestor = parent,
                    None => break,
                }
            }
            let mut rebuilt = ancestor
                .canonicalize()
                .unwrap_or_else(|_| ancestor.to_path_buf());
            for part in suffix.into_iter().rev() {
                rebuilt.push(part);
            }
            rebuilt
        };
        if canonical_candidate == canonical_root || canonical_candidate.starts_with(&canonical_root)
        {
            return Ok(canonical_candidate);
        }
        return Err(format!(
            "modelsDir `{raw}` escapes TerminalX's managed voice models directory"
        ));
    }
    resolve_safe_model_path(managed_root, raw).map_err(|err| err.to_string())
}

/// Resolves an optional IPC `models_dir` strictly inside `<store::root()>/voice-models`.
pub fn resolve_managed_models_root(models_dir: Option<&str>) -> Result<PathBuf, String> {
    let managed_root = managed_voice_models_root()?;
    resolve_confined_models_root(&managed_root, models_dir)
}

/// Result of preparing the local ONNX voice models root and manifest file.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceModelSetupResult {
    pub models_root: String,
    pub created_dirs: Vec<String>,
    pub manifest_path: String,
    pub readiness: VoiceRuntimeReadiness,
}

/// Progress update emitted while downloading and verifying a local ONNX model file.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceModelDownloadProgress {
    pub model_id: String,
    pub file_path: String,
    pub received_bytes: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total_bytes: Option<u64>,
    pub done: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// Result of processing a PCM16/WAV utterance through local VAD and optional local ONNX STT.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceUtteranceBridgeResult {
    pub engine: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub transcript: Option<String>,
    pub fallback_to_browser: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fallback_reason: Option<String>,
    pub speech_detected: bool,
    pub barge_in_detected: bool,
    pub rms_level: f32,
    pub duration_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub active_stt_model_id: Option<String>,
    pub vad_events: Vec<VadEvent>,
}

/// Ensures `models_root`, each catalog model's subdirectory, and an initial `manifest.json`
/// exist on disk, returning the freshly inspected [`VoiceRuntimeReadiness`].
pub fn prepare_voice_models_dir(
    models_root: &Path,
    catalog: &[VoiceModelCatalogEntry],
) -> Result<VoiceModelSetupResult, String> {
    std::fs::create_dir_all(models_root).map_err(|err| {
        format!(
            "failed to create local voice models directory `{}`: {err}",
            models_root.display()
        )
    })?;

    let mut created_dirs = Vec::new();
    for entry in catalog {
        let model_dir = resolve_safe_model_path(models_root, &entry.extracted_dir)
            .map_err(|err| err.to_string())?;
        if !model_dir.exists() {
            std::fs::create_dir_all(&model_dir).map_err(|err| {
                format!(
                    "failed to create model directory `{}`: {err}",
                    model_dir.display()
                )
            })?;
            created_dirs.push(model_dir.display().to_string());
        }
    }

    let manifest_path = models_root.join(VOICE_MANIFEST_FILENAME);
    {
        let _guard = manifest_write_lock().lock();
        if !manifest_path.exists() {
            let manifest = VoiceModelManifest {
                version: 1,
                checksums: BTreeMap::new(),
            };
            write_voice_manifest_atomic(models_root, &manifest)?;
        }
    }

    let readiness = inspect_voice_runtime(models_root, catalog, None, None);
    Ok(VoiceModelSetupResult {
        models_root: models_root.display().to_string(),
        created_dirs,
        manifest_path: manifest_path.display().to_string(),
        readiness,
    })
}

fn write_voice_manifest_atomic(
    models_root: &Path,
    manifest: &VoiceModelManifest,
) -> Result<(), String> {
    let encoded = serde_json::to_string_pretty(manifest)
        .map_err(|err| format!("failed to serialize voice manifest: {err}"))?;
    let mut temp = tempfile::Builder::new()
        .prefix(".voice-manifest-")
        .suffix(".tmp")
        .tempfile_in(models_root)
        .map_err(|err| format!("failed to create temporary voice manifest: {err}"))?;
    temp.write_all(encoded.as_bytes())
        .and_then(|_| temp.flush())
        .map_err(|err| format!("failed to write temporary voice manifest: {err}"))?;
    let manifest_path = models_root.join(VOICE_MANIFEST_FILENAME);
    temp.persist(&manifest_path)
        .map_err(|err| format!("failed to persist voice manifest `{}`: {}", manifest_path.display(), err.error))?;
    Ok(())
}

/// Validates a model asset download URL strictly: `https://` only, no embedded credentials,
/// standard port 443 only, no IP literals/localhost/private hosts, and exact match on
/// [`ALLOWED_VOICE_MODEL_HOSTS`].
pub fn validate_model_download_url(raw_url: &str) -> Result<url::Url, String> {
    let parsed = url::Url::parse(raw_url.trim())
        .map_err(|err| format!("invalid model download URL: {err}"))?;
    if parsed.scheme() != "https" {
        return Err(format!(
            "model download URL scheme `{}` is disallowed; only `https` is permitted",
            parsed.scheme()
        ));
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("model download URL must not contain embedded credentials".into());
    }
    if let Some(port) = parsed.port() {
        if port != 443 {
            return Err(format!(
                "model download URL port `{port}` is disallowed; only standard HTTPS port 443 is permitted"
            ));
        }
    }
    let domain = match parsed.host() {
        Some(url::Host::Domain(d)) => d.trim_end_matches('.').to_ascii_lowercase(),
        Some(url::Host::Ipv4(ip)) => {
            return Err(format!(
                "model download URL IPv4 host `{ip}` is disallowed; use a trusted HTTPS model host"
            ));
        }
        Some(url::Host::Ipv6(ip)) => {
            return Err(format!(
                "model download URL IPv6 host `{ip}` is disallowed; use a trusted HTTPS model host"
            ));
        }
        None => return Err("model download URL must include a host".into()),
    };
    if domain == "localhost"
        || domain.ends_with(".localhost")
        || domain.ends_with(".local")
        || domain.ends_with(".internal")
    {
        return Err(format!(
            "model download URL host `{domain}` is disallowed (local/internal host)"
        ));
    }
    if !ALLOWED_VOICE_MODEL_HOSTS.contains(&domain.as_str()) {
        return Err(format!(
            "model download URL host `{domain}` is not in the trusted model host allowlist"
        ));
    }
    Ok(parsed)
}

#[derive(Clone, Copy)]
enum DownloadUrlPolicy {
    StrictHttpsAllowlist,
    #[cfg(test)]
    TestLoopbackOnly,
}

impl DownloadUrlPolicy {
    fn validate(&self, raw_url: &str) -> Result<url::Url, String> {
        match self {
            Self::StrictHttpsAllowlist => validate_model_download_url(raw_url),
            #[cfg(test)]
            Self::TestLoopbackOnly => {
                let parsed = url::Url::parse(raw_url.trim())
                    .map_err(|err| format!("invalid test URL: {err}"))?;
                let host = parsed
                    .host_str()
                    .ok_or_else(|| "test URL missing host".to_string())?;
                if parsed.scheme() == "http" && matches!(host, "127.0.0.1" | "[::1]" | "::1") {
                    Ok(parsed)
                } else {
                    validate_model_download_url(raw_url)
                }
            }
        }
    }
}

fn fetch_validated_model_response(
    initial_url: url::Url,
    policy: DownloadUrlPolicy,
) -> Result<ureq::Response, String> {
    let agent = ureq::AgentBuilder::new()
        .redirects(0)
        .timeout_connect(VOICE_DOWNLOAD_CONNECT_TIMEOUT)
        .timeout_read(VOICE_DOWNLOAD_READ_TIMEOUT)
        .build();

    let mut current_url = initial_url;
    for hop in 0..=MAX_MODEL_DOWNLOAD_REDIRECTS {
        let response = agent
            .get(current_url.as_str())
            .call()
            .map_err(|err| format!("HTTP download error: {err}"))?;
        let status = response.status();
        if matches!(status, 301 | 302 | 303 | 307 | 308) {
            if hop == MAX_MODEL_DOWNLOAD_REDIRECTS {
                return Err(format!(
                    "download exceeded maximum of {MAX_MODEL_DOWNLOAD_REDIRECTS} redirects"
                ));
            }
            let location = response
                .header("location")
                .ok_or_else(|| format!("redirect status {status} missing Location header"))?;
            let next_url = current_url
                .join(location)
                .map_err(|err| format!("invalid redirect Location `{location}`: {err}"))?;
            current_url = policy.validate(next_url.as_str()).map_err(|err| {
                format!("redirect target rejected by security policy: {err}")
            })?;
            continue;
        }
        if status != 200 {
            return Err(format!("unexpected HTTP status {status}"));
        }
        return Ok(response);
    }
    Err("download redirect loop terminated unexpectedly".into())
}

/// Downloads a catalog model asset into a unique staging temp file, requires and verifies a
/// pinned SHA-256 checksum and size bounds, atomically renames it into place, updates
/// `manifest.json` under a lock, and returns the re-verified [`VoiceModelStatus`].
#[allow(clippy::too_many_arguments)]
pub fn download_and_verify_model_asset<F>(
    models_root: &Path,
    catalog: &[VoiceModelCatalogEntry],
    model_id: &str,
    relative_path: &str,
    raw_url: &str,
    expected_sha256: Option<&str>,
    on_progress: F,
) -> Result<VoiceModelStatus, String>
where
    F: FnMut(VoiceModelDownloadProgress),
{
    download_and_verify_model_asset_with_policy(
        models_root,
        catalog,
        model_id,
        relative_path,
        raw_url,
        expected_sha256,
        DownloadUrlPolicy::StrictHttpsAllowlist,
        MAX_MODEL_ASSET_DOWNLOAD_BYTES,
        on_progress,
    )
}

#[allow(clippy::too_many_arguments)]
fn download_and_verify_model_asset_with_policy<F>(
    models_root: &Path,
    catalog: &[VoiceModelCatalogEntry],
    model_id: &str,
    relative_path: &str,
    raw_url: &str,
    expected_sha256: Option<&str>,
    url_policy: DownloadUrlPolicy,
    hard_max_bytes: u64,
    mut on_progress: F,
) -> Result<VoiceModelStatus, String>
where
    F: FnMut(VoiceModelDownloadProgress),
{
    let entry = catalog
        .iter()
        .find(|item| item.id == model_id)
        .ok_or_else(|| format!("unknown local voice model `{model_id}`"))?;
    let spec = entry
        .files
        .iter()
        .find(|file| file.relative_path == relative_path)
        .ok_or_else(|| {
            format!("model `{model_id}` does not declare asset `{relative_path}`")
        })?;

    let parsed_url = url_policy.validate(raw_url)?;
    let manifest_sha = load_voice_manifest(models_root)
        .and_then(|manifest| {
            manifest
                .checksums
                .get(&entry.id)
                .and_then(|files| files.get(&spec.relative_path))
                .cloned()
        })
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty());
    let pinned_sha = expected_sha256
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty())
        .or(manifest_sha)
        .or_else(|| {
            spec.expected_sha256
                .as_ref()
                .map(|s| s.trim().to_ascii_lowercase())
                .filter(|s| !s.is_empty())
        })
        .ok_or_else(|| {
            "a pinned 64-character SHA-256 checksum (`expectedSha256` or `manifest.json` entry) is required to download and verify model assets"
                .to_string()
        })?;
    if !is_valid_sha256_hex(&pinned_sha) {
        return Err("expectedSha256 must be a valid 64-character hex digest".into());
    }

    let max_bytes = entry
        .download_size_bytes
        .saturating_mul(2)
        .max(16 * 1024 * 1024)
        .min(hard_max_bytes);

    std::fs::create_dir_all(models_root)
        .map_err(|err| format!("failed to create models root: {err}"))?;
    let model_dir = resolve_safe_model_path(models_root, &entry.extracted_dir)
        .map_err(|err| err.to_string())?;
    std::fs::create_dir_all(&model_dir)
        .map_err(|err| format!("failed to create model directory: {err}"))?;
    let target_path = resolve_safe_model_path(&model_dir, &spec.relative_path)
        .map_err(|err| err.to_string())?;
    let parent_dir = target_path
        .parent()
        .ok_or_else(|| "resolved target path has no parent directory".to_string())?;
    std::fs::create_dir_all(parent_dir)
        .map_err(|err| format!("failed to create parent directory: {err}"))?;

    fn emit_download_error<F: FnMut(VoiceModelDownloadProgress)>(
        on_progress: &mut F,
        model_id: &str,
        relative_path: &str,
        received_bytes: u64,
        total_bytes: Option<u64>,
        msg: String,
    ) -> String {
        on_progress(VoiceModelDownloadProgress {
            model_id: model_id.to_string(),
            file_path: relative_path.to_string(),
            received_bytes,
            total_bytes,
            done: true,
            error: Some(msg.clone()),
        });
        msg
    }

    let response = fetch_validated_model_response(parsed_url, url_policy).map_err(|err| {
        emit_download_error(
            &mut on_progress,
            model_id,
            relative_path,
            0,
            None,
            format!("download failed for `{relative_path}`: {err}"),
        )
    })?;

    let total_bytes = response
        .header("content-length")
        .and_then(|v| v.parse::<u64>().ok());
    if let Some(declared) = total_bytes {
        if declared > max_bytes {
            return Err(emit_download_error(
                &mut on_progress,
                model_id,
                relative_path,
                0,
                total_bytes,
                format!(
                    "remote asset `{relative_path}` declares {declared} bytes, exceeding maximum allowed {max_bytes} bytes"
                ),
            ));
        }
    }

    let mut staging = tempfile::Builder::new()
        .prefix(".voice-dl-")
        .suffix(".part")
        .tempfile_in(parent_dir)
        .map_err(|err| {
            emit_download_error(
                &mut on_progress,
                model_id,
                relative_path,
                0,
                total_bytes,
                format!(
                    "failed to create staging file in `{}`: {err}",
                    parent_dir.display()
                ),
            )
        })?;

    let mut reader = response.into_reader();
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    let mut received: u64 = 0;
    let mut last_emitted_at = Instant::now();
    let mut last_emitted_bytes: u64 = 0;

    loop {
        let n = reader.read(&mut buf).map_err(|err| {
            emit_download_error(
                &mut on_progress,
                model_id,
                relative_path,
                received,
                total_bytes,
                format!("stream read error for `{relative_path}`: {err}"),
            )
        })?;
        if n == 0 {
            break;
        }
        received = received.saturating_add(n as u64);
        if received > max_bytes {
            return Err(emit_download_error(
                &mut on_progress,
                model_id,
                relative_path,
                received,
                total_bytes,
                format!(
                    "downloaded asset `{relative_path}` exceeded maximum allowed size of {max_bytes} bytes"
                ),
            ));
        }
        staging.write_all(&buf[..n]).map_err(|err| {
            emit_download_error(
                &mut on_progress,
                model_id,
                relative_path,
                received,
                total_bytes,
                format!("disk write error for `{relative_path}`: {err}"),
            )
        })?;
        hasher.update(&buf[..n]);

        let now = Instant::now();
        if received.saturating_sub(last_emitted_bytes) >= PROGRESS_EMIT_MIN_BYTES
            || now.duration_since(last_emitted_at) >= PROGRESS_EMIT_MIN_INTERVAL
        {
            last_emitted_at = now;
            last_emitted_bytes = received;
            on_progress(VoiceModelDownloadProgress {
                model_id: model_id.to_string(),
                file_path: relative_path.to_string(),
                received_bytes: received,
                total_bytes,
                done: false,
                error: None,
            });
        }
    }
    staging.flush().map_err(|err| {
        emit_download_error(
            &mut on_progress,
            model_id,
            relative_path,
            received,
            total_bytes,
            format!("flush error for `{relative_path}`: {err}"),
        )
    })?;

    if received < spec.min_size_bytes {
        return Err(emit_download_error(
            &mut on_progress,
            model_id,
            relative_path,
            received,
            total_bytes,
            format!(
                "downloaded file `{relative_path}` is too small ({received} bytes < minimum {} bytes)",
                spec.min_size_bytes
            ),
        ));
    }

    let actual_sha = encode_hex_lower(&hasher.finalize());
    if actual_sha != pinned_sha {
        return Err(emit_download_error(
            &mut on_progress,
            model_id,
            relative_path,
            received,
            total_bytes,
            format!(
                "SHA-256 mismatch for `{relative_path}`: expected {pinned_sha}, got {actual_sha}"
            ),
        ));
    }

    // Atomically replace target_path without pre-deleting an existing verified file.
    staging.persist(&target_path).map_err(|err| {
        emit_download_error(
            &mut on_progress,
            model_id,
            relative_path,
            received,
            total_bytes,
            format!("failed to move verified asset into place: {}", err.error),
        )
    })?;
    invalidate_file_sha256_cache(&target_path);

    // Record the verified digest in manifest.json atomically under a process lock.
    let updated_overrides = {
        let _guard = manifest_write_lock().lock();
        let mut manifest = load_voice_manifest(models_root).unwrap_or(VoiceModelManifest {
            version: 1,
            checksums: BTreeMap::new(),
        });
        if manifest.version == 0 {
            manifest.version = 1;
        }
        manifest
            .checksums
            .entry(entry.id.clone())
            .or_default()
            .insert(spec.relative_path.clone(), actual_sha);
        write_voice_manifest_atomic(models_root, &manifest).map_err(|err| {
            emit_download_error(
                &mut on_progress,
                model_id,
                relative_path,
                received,
                total_bytes,
                err,
            )
        })?;
        manifest.checksums.get(&entry.id).cloned()
    };

    on_progress(VoiceModelDownloadProgress {
        model_id: model_id.to_string(),
        file_path: relative_path.to_string(),
        received_bytes: received,
        total_bytes,
        done: true,
        error: None,
    });

    Ok(verify_model_manifest(
        models_root,
        entry,
        updated_overrides.as_ref(),
    ))
}

/// Decodes either a RIFF/WAVE PCM16 buffer or raw little-endian PCM16 mono bytes into `i16`
/// samples and the effective sample rate in Hz.
pub fn decode_pcm16_or_wav(
    bytes: &[u8],
    fallback_sample_rate_hz: u32,
) -> Result<(Vec<i16>, u32), String> {
    if bytes.is_empty() {
        return Err("audio payload cannot be empty".into());
    }
    if bytes.len() > MAX_VOICE_AUDIO_BYTES {
        return Err(format!(
            "audio payload exceeds maximum size of {MAX_VOICE_AUDIO_BYTES} bytes"
        ));
    }

    if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WAVE" {
        let mut pos = 12usize;
        let mut channels: u16 = 1;
        let mut sample_rate: u32 = fallback_sample_rate_hz.max(8_000);
        let mut bits_per_sample: u16 = 16;
        let mut audio_format: u16 = 1;
        let mut data_slice: Option<&[u8]> = None;

        while pos + 8 <= bytes.len() {
            let chunk_id = &bytes[pos..pos + 4];
            let chunk_size = u32::from_le_bytes([
                bytes[pos + 4],
                bytes[pos + 5],
                bytes[pos + 6],
                bytes[pos + 7],
            ]) as usize;
            let chunk_start = pos + 8;
            let chunk_end = chunk_start.saturating_add(chunk_size).min(bytes.len());

            if chunk_id == b"fmt " && chunk_end.saturating_sub(chunk_start) >= 16 {
                audio_format = u16::from_le_bytes([bytes[chunk_start], bytes[chunk_start + 1]]);
                channels = u16::from_le_bytes([bytes[chunk_start + 2], bytes[chunk_start + 3]]);
                sample_rate = u32::from_le_bytes([
                    bytes[chunk_start + 4],
                    bytes[chunk_start + 5],
                    bytes[chunk_start + 6],
                    bytes[chunk_start + 7],
                ]);
                bits_per_sample =
                    u16::from_le_bytes([bytes[chunk_start + 14], bytes[chunk_start + 15]]);
            } else if chunk_id == b"data" {
                data_slice = Some(&bytes[chunk_start..chunk_end]);
                break;
            }

            // RIFF chunks are 2-byte aligned.
            let padded = chunk_size + (chunk_size & 1);
            pos = chunk_start.saturating_add(padded);
        }

        if audio_format != 1 || bits_per_sample != 16 {
            return Err(format!(
                "unsupported WAV encoding (format={audio_format}, bits={bits_per_sample}); expected 16-bit PCM"
            ));
        }
        let pcm_bytes = data_slice.ok_or_else(|| "WAV file missing `data` chunk".to_string())?;
        let raw_samples: Vec<i16> = pcm_bytes
            .as_chunks::<2>()
            .0
            .iter()
            .map(|&chunk| i16::from_le_bytes(chunk))
            .collect();
        let mono = if channels <= 1 {
            raw_samples
        } else {
            let ch = channels as usize;
            raw_samples
                .chunks(ch)
                .map(|frame| {
                    let sum: i32 = frame.iter().map(|&s| i32::from(s)).sum();
                    (sum / frame.len() as i32) as i16
                })
                .collect()
        };
        return Ok((mono, sample_rate.max(8_000)));
    }

    if !bytes.len().is_multiple_of(2) {
        return Err("raw PCM16 audio payload must have an even byte length".into());
    }
    let samples = bytes
        .as_chunks::<2>()
        .0
        .iter()
        .map(|&chunk| i16::from_le_bytes(chunk))
        .collect();
    Ok((samples, fallback_sample_rate_hz.max(8_000)))
}

/// Encodes mono 16-bit PCM samples as a standard 44-byte header RIFF/WAVE buffer.
pub fn encode_wav_pcm16_mono(samples: &[i16], sample_rate_hz: u32) -> Vec<u8> {
    let data_bytes = (samples.len() * 2) as u32;
    let byte_rate = sample_rate_hz.saturating_mul(2);
    let mut out = Vec::with_capacity(44 + data_bytes as usize);
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&(36u32.saturating_add(data_bytes)).to_le_bytes());
    out.extend_from_slice(b"WAVE");
    out.extend_from_slice(b"fmt ");
    out.extend_from_slice(&16u32.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes()); // PCM
    out.extend_from_slice(&1u16.to_le_bytes()); // mono
    out.extend_from_slice(&sample_rate_hz.to_le_bytes());
    out.extend_from_slice(&byte_rate.to_le_bytes());
    out.extend_from_slice(&2u16.to_le_bytes()); // block align
    out.extend_from_slice(&16u16.to_le_bytes()); // bits per sample
    out.extend_from_slice(b"data");
    out.extend_from_slice(&data_bytes.to_le_bytes());
    for &sample in samples {
        out.extend_from_slice(&sample.to_le_bytes());
    }
    out
}

/// Builds safe argv flags for running a local `sherpa-onnx-offline` binary against a verified
/// STT catalog entry and temporary WAV utterance file.
pub fn build_sherpa_onnx_cli_args(
    entry: &VoiceModelCatalogEntry,
    model_dir: &Path,
    wav_path: &Path,
) -> Result<Vec<String>, String> {
    let wav_str = wav_path.display().to_string();
    match entry.family {
        VoiceEngineFamily::Transducer => {
            let encoder = resolve_safe_model_path(model_dir, "encoder.int8.onnx")
                .map_err(|e| e.to_string())?;
            let decoder = resolve_safe_model_path(model_dir, "decoder.int8.onnx")
                .map_err(|e| e.to_string())?;
            let joiner = resolve_safe_model_path(model_dir, "joiner.int8.onnx")
                .map_err(|e| e.to_string())?;
            let tokens =
                resolve_safe_model_path(model_dir, "tokens.txt").map_err(|e| e.to_string())?;
            Ok(vec![
                "--model-type=nemo_transducer".to_string(),
                format!("--tokens={}", tokens.display()),
                format!("--encoder={}", encoder.display()),
                format!("--decoder={}", decoder.display()),
                format!("--joiner={}", joiner.display()),
                wav_str,
            ])
        }
        VoiceEngineFamily::Whisper => {
            let encoder = resolve_safe_model_path(model_dir, "base-encoder.int8.onnx")
                .map_err(|e| e.to_string())?;
            let decoder = resolve_safe_model_path(model_dir, "base-decoder.int8.onnx")
                .map_err(|e| e.to_string())?;
            let tokens = resolve_safe_model_path(model_dir, "base-tokens.txt")
                .map_err(|e| e.to_string())?;
            Ok(vec![
                format!("--tokens={}", tokens.display()),
                format!("--whisper-encoder={}", encoder.display()),
                format!("--whisper-decoder={}", decoder.display()),
                wav_str,
            ])
        }
        other => Err(format!(
            "model family `{other:?}` is not an offline STT model"
        )),
    }
}

fn resolve_sherpa_onnx_runner(runner_override: Option<&Path>) -> Option<PathBuf> {
    if let Some(path) = runner_override {
        return Some(path.to_path_buf());
    }
    if let Ok(env_bin) = std::env::var("TERMINALX_SHERPA_ONNX_BIN") {
        let trimmed = env_bin.trim();
        if !trimmed.is_empty() {
            return Some(PathBuf::from(trimmed));
        }
    }
    crate::binpath::resolve("sherpa-onnx-offline")
}

fn is_sherpa_diagnostic_line(trimmed: &str) -> bool {
    if trimmed.is_empty() {
        return true;
    }
    if trimmed
        .chars()
        .all(|c| matches!(c, '-' | '=' | '_' | '*' | ' '))
    {
        return true;
    }
    if trimmed.starts_with('{') || trimmed.starts_with('[') {
        return true;
    }
    let lower = trimmed.to_ascii_lowercase();
    lower.ends_with(".wav")
        || lower.starts_with("elapsed seconds")
        || lower.starts_with("audio duration")
        || lower.starts_with("real time factor")
        || lower.starts_with("rtf")
        || lower.starts_with("num_threads")
        || lower.starts_with("creating recognizer")
        || lower.starts_with("started")
        || lower == "done!"
        || lower.starts_with("decoding")
}

/// Parses transcript text from `sherpa-onnx-offline` stdout.
///
/// Prefers JSON objects carrying a `"text"` field (returning `None` for empty `{"text": ""}`
/// instead of leaking raw JSON), and ignores diagnostic/separator lines so non-speech output
/// is never auto-submitted as a prompt.
pub fn parse_sherpa_runner_transcript(stdout: &str) -> Option<String> {
    // Pass 1: Look for JSON result lines emitted by `sherpa-onnx-offline`.
    for line in stdout.lines().rev() {
        let trimmed = line.trim();
        if !trimmed.starts_with('{') {
            continue;
        }
        if let Ok(serde_json::Value::Object(map)) = serde_json::from_str::<serde_json::Value>(trimmed)
        {
            if let Some(text) = map.get("text").and_then(|v| v.as_str()) {
                let cleaned = text.trim();
                return if cleaned.is_empty() {
                    None
                } else {
                    Some(cleaned.to_string())
                };
            }
        }
    }

    // Pass 2: Fall back to plain-text runner output, skipping diagnostics and separators.
    for line in stdout.lines().rev() {
        let trimmed = line.trim();
        if is_sherpa_diagnostic_line(trimmed) {
            continue;
        }
        return Some(trimmed.to_string());
    }
    None
}

const MAX_RUNNER_PIPE_BYTES: usize = 2 * 1024 * 1024;

fn read_runner_pipe<R: Read + Send + 'static>(mut reader: R) -> std::thread::JoinHandle<Vec<u8>> {
    std::thread::spawn(move || {
        let mut buf = Vec::new();
        let mut chunk = [0u8; 8 * 1024];
        loop {
            match reader.read(&mut chunk) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    let remaining = MAX_RUNNER_PIPE_BYTES.saturating_sub(buf.len());
                    if remaining > 0 {
                        buf.extend_from_slice(&chunk[..n.min(remaining)]);
                    }
                }
            }
        }
        buf
    })
}

fn run_runner_with_timeout(
    cmd: &mut std::process::Command,
    timeout: Duration,
) -> Result<std::process::Output, std::io::Error> {
    let mut child = cmd.spawn()?;
    let stdout_handle = child.stdout.take().map(read_runner_pipe);
    let stderr_handle = child.stderr.take().map(read_runner_pipe);

    let deadline = Instant::now() + timeout;
    let status = loop {
        if let Some(status) = child.try_wait()? {
            break status;
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            if let Some(h) = stdout_handle {
                let _ = h.join();
            }
            if let Some(h) = stderr_handle {
                let _ = h.join();
            }
            return Err(std::io::Error::new(
                std::io::ErrorKind::TimedOut,
                format!("local ONNX runner timed out after {}s", timeout.as_secs()),
            ));
        }
        std::thread::sleep(Duration::from_millis(15));
    };

    let stdout = stdout_handle
        .and_then(|h| h.join().ok())
        .unwrap_or_default();
    let stderr = stderr_handle
        .and_then(|h| h.join().ok())
        .unwrap_or_default();

    Ok(std::process::Output {
        status,
        stdout,
        stderr,
    })
}

/// Processes a PCM16 or WAV utterance chunk through the Rust VAD endpoint detector and, when
/// verified local ONNX STT models and runtime binary are present, runs local transcription.
/// Otherwise returns an honest fallback directive for browser `SpeechRecognition`.
pub fn process_voice_utterance_audio(
    models_root: &Path,
    catalog: &[VoiceModelCatalogEntry],
    audio_bytes: &[u8],
    sample_rate_hz: u32,
    agent_speaking: bool,
    runner_override: Option<&Path>,
) -> Result<VoiceUtteranceBridgeResult, String> {
    process_voice_utterance_audio_with_timeout(
        models_root,
        catalog,
        audio_bytes,
        sample_rate_hz,
        agent_speaking,
        runner_override,
        DEFAULT_SHERPA_TIMEOUT,
    )
}

fn process_voice_utterance_audio_with_timeout(
    models_root: &Path,
    catalog: &[VoiceModelCatalogEntry],
    audio_bytes: &[u8],
    sample_rate_hz: u32,
    agent_speaking: bool,
    runner_override: Option<&Path>,
    runner_timeout: Duration,
) -> Result<VoiceUtteranceBridgeResult, String> {
    let (samples, effective_rate) = decode_pcm16_or_wav(audio_bytes, sample_rate_hz)?;
    let rms_level = pcm16_rms(&samples).clamp(0.0, 1.0);
    let duration_ms = if effective_rate == 0 {
        0
    } else {
        (samples.len() as u64).saturating_mul(1_000) / effective_rate as u64
    };

    let config = VadConfig {
        sample_rate_hz: effective_rate,
        ..VadConfig::default()
    };
    let mut detector = VadEndpointDetector::new(config);
    detector.set_agent_speaking(agent_speaking);
    let mut vad_events = detector.process_pcm16(&samples, None);
    vad_events.extend(detector.flush());

    let speech_detected = vad_events.iter().any(|ev| {
        matches!(
            ev,
            VadEvent::SpeechStarted { .. }
                | VadEvent::BargeInDetected { .. }
                | VadEvent::UtteranceEnded { accepted: true, .. }
        )
    });
    let barge_in_detected = vad_events
        .iter()
        .any(|ev| matches!(ev, VadEvent::BargeInDetected { .. }));

    let readiness = inspect_voice_runtime(models_root, catalog, None, runner_override);
    let active_stt_id = readiness.active_stt_model_id.clone();

    if !readiness.stt_ready {
        return Ok(VoiceUtteranceBridgeResult {
            engine: "os-speech".into(),
            transcript: None,
            fallback_to_browser: true,
            fallback_reason: Some(format!(
                "Local ONNX STT models are not installed in {}; using browser speech recognition fallback.",
                readiness.models_root
            )),
            speech_detected,
            barge_in_detected,
            rms_level,
            duration_ms,
            active_stt_model_id: active_stt_id,
            vad_events,
        });
    }

    let Some(runner_bin) = resolve_sherpa_onnx_runner(runner_override) else {
        return Ok(VoiceUtteranceBridgeResult {
            engine: "os-speech".into(),
            transcript: None,
            fallback_to_browser: true,
            fallback_reason: Some(
                "Local ONNX STT weights are verified, but `sherpa-onnx-offline` runtime binary was not found on PATH; using browser speech recognition fallback.".into(),
            ),
            speech_detected,
            barge_in_detected,
            rms_level,
            duration_ms,
            active_stt_model_id: active_stt_id,
            vad_events,
        });
    };

    let Some(stt_id) = active_stt_id.as_deref() else {
        return Ok(VoiceUtteranceBridgeResult {
            engine: "os-speech".into(),
            transcript: None,
            fallback_to_browser: true,
            fallback_reason: Some("No active local ONNX STT model selected.".into()),
            speech_detected,
            barge_in_detected,
            rms_level,
            duration_ms,
            active_stt_model_id: None,
            vad_events,
        });
    };

    let entry = catalog
        .iter()
        .find(|item| item.id == stt_id)
        .ok_or_else(|| format!("active STT model `{stt_id}` missing from catalog"))?;
    let model_dir = resolve_safe_model_path(models_root, &entry.extracted_dir)
        .map_err(|err| err.to_string())?;

    let mut temp_wav = tempfile::Builder::new()
        .prefix("terminalx-voice-")
        .suffix(".wav")
        .tempfile()
        .map_err(|err| format!("failed to create temporary WAV buffer: {err}"))?;
    let wav_bytes = encode_wav_pcm16_mono(&samples, effective_rate);
    temp_wav
        .write_all(&wav_bytes)
        .and_then(|_| temp_wav.flush())
        .map_err(|err| format!("failed to write temporary WAV buffer: {err}"))?;

    let cli_args = build_sherpa_onnx_cli_args(entry, &model_dir, temp_wav.path())?;
    let mut cmd = std::process::Command::new(&runner_bin);
    cmd.args(&cli_args)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let output = match run_runner_with_timeout(&mut cmd, runner_timeout) {
        Ok(out) => out,
        Err(err) => {
            return Ok(VoiceUtteranceBridgeResult {
                engine: "os-speech".into(),
                transcript: None,
                fallback_to_browser: true,
                fallback_reason: Some(format!(
                    "Failed to run local ONNX runner `{}` ({err}); falling back to browser speech recognition.",
                    runner_bin.display()
                )),
                speech_detected,
                barge_in_detected,
                rms_level,
                duration_ms,
                active_stt_model_id: active_stt_id,
                vad_events,
            });
        }
    };

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Ok(VoiceUtteranceBridgeResult {
            engine: "os-speech".into(),
            transcript: None,
            fallback_to_browser: true,
            fallback_reason: Some(if stderr.is_empty() {
                format!(
                    "Local ONNX runner exited with status {}; falling back to browser speech recognition.",
                    output.status
                )
            } else {
                format!("Local ONNX runner failed: {stderr}")
            }),
            speech_detected,
            barge_in_detected,
            rms_level,
            duration_ms,
            active_stt_model_id: active_stt_id,
            vad_events,
        });
    }

    let stdout = String::from_utf8_lossy(&output.stdout);
    let transcript = parse_sherpa_runner_transcript(&stdout);
    Ok(VoiceUtteranceBridgeResult {
        engine: "local-onnx".into(),
        transcript,
        fallback_to_browser: false,
        fallback_reason: None,
        speech_detected,
        barge_in_detected,
        rms_level,
        duration_ms,
        active_stt_model_id: active_stt_id,
        vad_events,
    })
}

// ---------------------------------------------------------------------------
// 4. Desktop Tauri IPC Commands (`#[cfg(feature = "desktop")]`)
// ---------------------------------------------------------------------------

#[cfg(feature = "desktop")]
pub mod commands {
    use base64::Engine as _;
    use tauri::Emitter;

    use super::{
        default_voice_model_catalog, download_and_verify_model_asset, format_for_speech,
        inspect_voice_runtime, prepare_voice_models_dir, process_voice_utterance_audio,
        resolve_managed_models_root, FormattedSpeechOutput, SpeechFormatOptions,
        VoiceModelCatalogEntry, VoiceModelSetupResult, VoiceModelStatus, VoiceRuntimeReadiness,
        VoiceUtteranceBridgeResult, DEFAULT_VOICE_SAMPLE_RATE_HZ, MAX_VOICE_AUDIO_BASE64_BYTES,
        MAX_VOICE_AUDIO_BYTES, VOICE_DOWNLOAD_PROGRESS_EVENT,
    };

    /// Returns the built-in catalog of supported local ONNX VAD, STT, and TTS model bundles.
    #[tauri::command]
    pub fn voice_model_catalog() -> Vec<VoiceModelCatalogEntry> {
        default_voice_model_catalog()
    }

    /// Inspects local ONNX VAD/STT/TTS model installation, SHA-256 verification status,
    /// and runtime binary availability off the main thread.
    #[tauri::command]
    pub async fn voice_model_status(
        models_dir: Option<String>,
    ) -> Result<VoiceRuntimeReadiness, String> {
        let root = resolve_managed_models_root(models_dir.as_deref())?;
        tokio::task::spawn_blocking(move || {
            let catalog = default_voice_model_catalog();
            inspect_voice_runtime(&root, &catalog, None, None)
        })
        .await
        .map_err(|err| format!("voice model inspection task failed: {err}"))
    }

    /// Creates the managed local ONNX models root, per-model folders, and initial `manifest.json`
    /// off the main thread, returning the updated runtime readiness snapshot.
    #[tauri::command]
    pub async fn prepare_voice_models_directory(
        models_dir: Option<String>,
    ) -> Result<VoiceModelSetupResult, String> {
        let root = resolve_managed_models_root(models_dir.as_deref())?;
        tokio::task::spawn_blocking(move || {
            let catalog = default_voice_model_catalog();
            prepare_voice_models_dir(&root, &catalog)
        })
        .await
        .map_err(|err| format!("voice model directory setup task failed: {err}"))?
    }

    /// Downloads and SHA-256 verifies a single local ONNX model asset from an allowlisted HTTPS
    /// host into TerminalX's managed models directory, emitting throttled progress updates on
    /// `voice:model-download-progress`.
    #[tauri::command]
    pub async fn download_voice_model_asset(
        app: tauri::AppHandle,
        model_id: String,
        relative_path: String,
        url: String,
        expected_sha256: Option<String>,
        models_dir: Option<String>,
    ) -> Result<VoiceModelStatus, String> {
        let root = resolve_managed_models_root(models_dir.as_deref())?;
        tokio::task::spawn_blocking(move || {
            let catalog = default_voice_model_catalog();
            download_and_verify_model_asset(
                &root,
                &catalog,
                &model_id,
                &relative_path,
                &url,
                expected_sha256.as_deref(),
                |progress| {
                    let _ = app.emit(VOICE_DOWNLOAD_PROGRESS_EVENT, &progress);
                },
            )
        })
        .await
        .map_err(|err| format!("voice model download task failed: {err}"))?
    }

    /// Processes a base64-encoded PCM16 or WAV utterance through local VAD and optional
    /// local ONNX STT, returning an honest fallback directive when local weights/runtime
    /// are unavailable.
    #[tauri::command]
    pub async fn transcribe_voice_utterance(
        audio_base64: String,
        sample_rate_hz: Option<u32>,
        agent_speaking: Option<bool>,
        models_dir: Option<String>,
    ) -> Result<VoiceUtteranceBridgeResult, String> {
        let root = resolve_managed_models_root(models_dir.as_deref())?;
        let rate = sample_rate_hz.unwrap_or(DEFAULT_VOICE_SAMPLE_RATE_HZ);
        let speaking = agent_speaking.unwrap_or(false);
        tokio::task::spawn_blocking(move || {
            let trimmed = audio_base64.trim();
            if trimmed.len() > MAX_VOICE_AUDIO_BASE64_BYTES {
                return Err(format!(
                    "audio payload exceeds maximum size of {MAX_VOICE_AUDIO_BYTES} bytes"
                ));
            }
            let decoded = base64::engine::general_purpose::STANDARD
                .decode(trimmed)
                .map_err(|err| format!("invalid base64 audio payload: {err}"))?;
            let catalog = default_voice_model_catalog();
            process_voice_utterance_audio(&root, &catalog, &decoded, rate, speaking, None)
        })
        .await
        .map_err(|err| format!("voice utterance bridge task failed: {err}"))?
    }

    /// Sanitizes raw agent reply text into natural spoken summaries and TTS-ready chunks.
    #[tauri::command]
    pub fn format_voice_speak_output(
        text: String,
        max_chunk_chars: Option<usize>,
        max_total_chars: Option<usize>,
    ) -> FormattedSpeechOutput {
        let mut options = SpeechFormatOptions::default();
        if let Some(chunk) = max_chunk_chars {
            options.max_chunk_chars = chunk;
        }
        if let Some(total) = max_total_chars {
            options.max_total_chars = total;
        }
        format_for_speech(&text, &options)
    }
}

// ---------------------------------------------------------------------------
// Unit Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tempfile::TempDir;

    #[test]
    fn safe_model_path_blocks_traversal_and_absolute_paths() {
        let dir = TempDir::new().unwrap();
        assert!(resolve_safe_model_path(dir.path(), "silero_vad.onnx").is_ok());
        assert!(resolve_safe_model_path(dir.path(), "sub/encoder.int8.onnx").is_ok());
        assert!(matches!(
            resolve_safe_model_path(dir.path(), ""),
            Err(VoicePathError::EmptyPath)
        ));
        assert!(matches!(
            resolve_safe_model_path(dir.path(), "../secret.onnx"),
            Err(VoicePathError::ParentTraversal(_))
        ));
        assert!(matches!(
            resolve_safe_model_path(dir.path(), "a/../../etc/passwd"),
            Err(VoicePathError::ParentTraversal(_))
        ));
        assert!(matches!(
            resolve_safe_model_path(dir.path(), "/etc/passwd"),
            Err(VoicePathError::AbsolutePath(_))
        ));
        assert!(matches!(
            resolve_safe_model_path(dir.path(), "C:\\Windows\\system32\\cmd.exe"),
            Err(VoicePathError::AbsolutePath(_))
        ));
        assert!(matches!(
            resolve_safe_model_path(dir.path(), "model\0.onnx"),
            Err(VoicePathError::ContainsNul)
        ));
    }

    #[test]
    fn manifest_verifier_detects_ready_missing_and_corrupted_models() {
        let root = TempDir::new().unwrap();
        let catalog = default_voice_model_catalog();

        // Initially nothing is installed.
        let initial = inspect_voice_models(root.path(), &catalog, None);
        assert!(!initial.local_onnx_ready);
        assert!(!initial.vad_ready);
        assert!(!initial.stt_ready);
        assert!(initial
            .models
            .iter()
            .all(|m| m.readiness == VoiceModelReadiness::NotInstalled));

        // Populate silero_vad.onnx and parakeet-tdt-0.6b-v2-int8 with valid payloads & checksums.
        let vad_dir = root.path().join("silero-vad-v5");
        fs::create_dir_all(&vad_dir).unwrap();
        let vad_bytes = vec![0xABu8; 2_048];
        let vad_sha = sha256_bytes(&vad_bytes);
        fs::write(vad_dir.join("silero_vad.onnx"), &vad_bytes).unwrap();

        let stt_dir = root.path().join("sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8");
        fs::create_dir_all(&stt_dir).unwrap();
        let enc = vec![0x11u8; 2_048];
        let dec = vec![0x22u8; 2_048];
        let joi = vec![0x33u8; 2_048];
        let tok = b"0 <blk>\n1 a\n2 b\n3 c\n".to_vec();
        fs::write(stt_dir.join("encoder.int8.onnx"), &enc).unwrap();
        fs::write(stt_dir.join("decoder.int8.onnx"), &dec).unwrap();
        fs::write(stt_dir.join("joiner.int8.onnx"), &joi).unwrap();
        fs::write(stt_dir.join("tokens.txt"), &tok).unwrap();

        let mut manifest = VoiceModelManifest {
            version: 1,
            checksums: BTreeMap::new(),
        };
        manifest
            .checksums
            .entry("silero-vad-v5".into())
            .or_default()
            .insert("silero_vad.onnx".into(), vad_sha.clone());
        manifest
            .checksums
            .entry("parakeet-tdt-0.6b-v2-int8".into())
            .or_default()
            .insert("encoder.int8.onnx".into(), sha256_bytes(&enc));

        let ready = inspect_voice_models(root.path(), &catalog, Some(&manifest));
        assert!(ready.local_onnx_ready);
        assert!(ready.vad_ready);
        assert!(ready.stt_ready);
        assert_eq!(ready.active_vad_model_id.as_deref(), Some("silero-vad-v5"));
        assert_eq!(
            ready.active_stt_model_id.as_deref(),
            Some("parakeet-tdt-0.6b-v2-int8")
        );

        // Corrupt expected SHA-256 checksum for silero_vad.onnx -> Corrupted readiness.
        manifest
            .checksums
            .get_mut("silero-vad-v5")
            .unwrap()
            .insert("silero_vad.onnx".into(), "0".repeat(64));
        let corrupted = inspect_voice_models(root.path(), &catalog, Some(&manifest));
        assert!(!corrupted.local_onnx_ready);
        assert!(!corrupted.vad_ready);
        let vad_status = corrupted
            .models
            .iter()
            .find(|m| m.id == "silero-vad-v5")
            .unwrap();
        assert_eq!(vad_status.readiness, VoiceModelReadiness::Corrupted);
        assert_eq!(vad_status.corrupted_files, vec!["silero_vad.onnx"]);
    }

    #[test]
    fn vad_endpoint_detector_handles_onset_hangover_min_duration_and_barge_in() {
        let config = VadConfig {
            confirm_ms: 96,
            barge_in_confirm_ms: 64,
            hangover_silence_ms: 160,
            min_utterance_ms: 128,
            ..VadConfig::default()
        };
        let mut vad = VadEndpointDetector::new(config);

        // Brief transient click (32 ms) does not trigger SpeechStarted.
        assert!(vad.process_frame(32, 0.20, Some(0.9)).is_empty());
        assert_eq!(vad.phase(), VadPhase::Confirming);
        assert!(vad.process_frame(32, 0.001, Some(0.05)).is_empty());
        assert_eq!(vad.phase(), VadPhase::Idle);

        // Sustained speech triggers SpeechStarted after 96 ms.
        assert!(vad.process_frame(32, 0.15, Some(0.8)).is_empty());
        assert!(vad.process_frame(32, 0.15, Some(0.8)).is_empty());
        let onset = vad.process_frame(32, 0.15, Some(0.85));
        assert!(matches!(
            onset.as_slice(),
            [VadEvent::SpeechStarted { barge_in: false, .. }]
        ));
        assert_eq!(vad.phase(), VadPhase::Speaking);

        // Continue speaking so duration exceeds min_utterance_ms (128 ms).
        assert!(vad.process_frame(64, 0.14, Some(0.85)).is_empty());

        // Short pause within hangover resumes speaking without endpointing.
        assert!(vad.process_frame(64, 0.002, Some(0.1)).is_empty());
        assert_eq!(vad.phase(), VadPhase::Hangover);
        assert!(vad.process_frame(32, 0.14, Some(0.85)).is_empty());
        assert_eq!(vad.phase(), VadPhase::Speaking);

        // Full hangover silence finalizes accepted utterance.
        assert!(vad.process_frame(64, 0.001, Some(0.05)).is_empty());
        assert!(vad.process_frame(64, 0.001, Some(0.05)).is_empty());
        let ended = vad.process_frame(64, 0.001, Some(0.05));
        assert!(matches!(
            ended.as_slice(),
            [VadEvent::UtteranceEnded { accepted: true, .. }]
        ));
        assert_eq!(vad.phase(), VadPhase::Idle);

        // Barge-in detection while agent is speaking TTS.
        vad.set_agent_speaking(true);
        // Low-confidence echo below barge_in_prob_threshold (0.65) is ignored.
        assert!(vad.process_frame(32, 0.02, Some(0.55)).is_empty());
        assert_eq!(vad.phase(), VadPhase::Idle);

        // Strong user speech above barge_in threshold triggers BargeInDetected + SpeechStarted.
        assert!(vad.process_frame(32, 0.18, Some(0.92)).is_empty());
        let barge = vad.process_frame(32, 0.22, Some(0.95));
        assert_eq!(barge.len(), 2);
        assert!(matches!(barge[0], VadEvent::BargeInDetected { .. }));
        assert!(matches!(
            barge[1],
            VadEvent::SpeechStarted { barge_in: true, .. }
        ));
    }

    #[test]
    fn vad_processes_pcm16_samples_and_discards_too_short_utterance() {
        let config = VadConfig {
            confirm_ms: 32,
            hangover_silence_ms: 64,
            min_utterance_ms: 200,
            ..VadConfig::default()
        };
        let mut vad = VadEndpointDetector::new(config);
        let loud = vec![10_000i16; 512];
        let quiet = vec![0i16; 512];

        let started = vad.process_pcm16(&loud, None);
        assert!(matches!(
            started.as_slice(),
            [VadEvent::SpeechStarted { barge_in: false, .. }]
        ));
        assert!(vad.process_pcm16(&quiet, None).is_empty());
        let ended = vad.process_pcm16(&quiet, None);
        assert!(matches!(
            ended.as_slice(),
            [
                VadEvent::UtteranceEnded { accepted: false, .. },
                VadEvent::SpeechDiscarded { .. }
            ]
        ));
    }

    #[test]
    fn format_for_speech_strips_code_markdown_urls_and_deep_paths() {
        let raw = r#"
## Build Status

I updated `/Users/developer/code/terminalx/src-tauri/src/voice_duplex.rs:42` and ran **all tests**.

```rust
fn main() {
    println!("secret code");
}
```

See details at [the release notes](https://example.com/docs/release) or https://status.terminalx.dev/checks.
"#;
        let result = format_for_speech(
            raw,
            &SpeechFormatOptions {
                max_chunk_chars: 110,
                max_total_chars: 600,
                ..SpeechFormatOptions::default()
            },
        );

        assert_eq!(result.omitted_code_blocks, 1);
        assert_eq!(result.replaced_urls, 2);
        assert_eq!(result.replaced_paths, 1);
        assert!(!result.truncated);
        assert!(result.spoken_text.contains("voice_duplex.rs"));
        assert!(!result.spoken_text.contains("/Users/developer"));
        assert!(!result.spoken_text.contains("```"));
        assert!(!result.spoken_text.contains("println"));
        assert!(result.spoken_text.contains("Rust code snippet omitted."));
        assert!(result.spoken_text.contains("the release notes"));
        assert!(result.spoken_text.contains("link to status.terminalx.dev"));
        assert!(result.chunks.len() >= 2);
        assert!(result.chunks.iter().all(|c| c.chars().count() <= 110));
    }

    #[test]
    fn serde_enums_serialize_struct_fields_in_camel_case() {
        let ev = VadEvent::UtteranceEnded {
            started_at_ms: 100,
            ended_at_ms: 900,
            duration_ms: 800,
            accepted: true,
        };
        let json = serde_json::to_string(&ev).unwrap();
        assert!(json.contains("\"kind\":\"utteranceEnded\""));
        assert!(json.contains("\"startedAtMs\":100"));
        assert!(json.contains("\"endedAtMs\":900"));
        assert!(json.contains("\"durationMs\":800"));

        let state = VoiceFileVerificationState::ChecksumMismatch {
            expected_sha256: "aaa".into(),
            actual_sha256: "bbb".into(),
            size_bytes: 42,
        };
        let state_json = serde_json::to_string(&state).unwrap();
        assert!(state_json.contains("\"status\":\"checksumMismatch\""));
        assert!(state_json.contains("\"expectedSha256\":\"aaa\""));
        assert!(state_json.contains("\"actualSha256\":\"bbb\""));
        assert!(state_json.contains("\"sizeBytes\":42"));
    }

    #[test]
    fn prepare_voice_models_dir_initializes_folders_and_manifest() {
        let tmp = tempfile::tempdir().unwrap();
        let catalog = default_voice_model_catalog();
        let setup = prepare_voice_models_dir(tmp.path(), &catalog).unwrap();
        assert!(Path::new(&setup.manifest_path).exists());
        assert_eq!(setup.created_dirs.len(), catalog.len());
        assert!(!setup.readiness.local_onnx_ready);
        assert!(setup
            .readiness
            .models
            .iter()
            .all(|m| m.readiness == VoiceModelReadiness::NotInstalled));
    }

    #[test]
    fn confined_models_root_blocks_arbitrary_paths_traversal_and_escapes() {
        let base = TempDir::new().unwrap();
        let managed = base.path().join("voice-models");
        fs::create_dir_all(&managed).unwrap();

        // None / blank resolves to managed root.
        assert_eq!(resolve_confined_models_root(&managed, None).unwrap(), managed);
        assert_eq!(resolve_confined_models_root(&managed, Some("   ")).unwrap(), managed);

        // Relative subdirectory inside managed root is permitted.
        let sub = resolve_confined_models_root(&managed, Some("custom-profile")).unwrap();
        assert!(sub.starts_with(&managed));

        // Exact managed root (or child inside managed root) passed back as absolute path is allowed.
        let same = resolve_confined_models_root(&managed, Some(managed.to_str().unwrap())).unwrap();
        assert_eq!(same, managed.canonicalize().unwrap());

        // Arbitrary outside absolute paths and traversal are strictly rejected.
        for bad in [
            "../outside",
            "a/../../outside",
            "/etc",
            "/tmp/evil-voice-models",
            "bad\0path",
        ] {
            assert!(
                resolve_confined_models_root(&managed, Some(bad)).is_err(),
                "expected `{bad}` to be rejected"
            );
        }
    }

    #[test]
    fn model_download_url_policy_enforces_https_allowlist_and_blocks_ssrf() {
        assert!(validate_model_download_url(
            "https://huggingface.co/csukuangfj/sherpa-onnx/resolve/main/silero_vad.onnx"
        )
        .is_ok());
        assert!(validate_model_download_url(
            "https://github.com/k2-fsa/sherpa-onnx/releases/download/v1/model.onnx"
        )
        .is_ok());

        for bad in [
            "http://github.com/k2-fsa/sherpa-onnx/model.onnx",
            "http://127.0.0.1:8080/model.onnx",
            "https://127.0.0.1/model.onnx",
            "http://localhost/model.onnx",
            "https://localhost/model.onnx",
            "https://[::1]/model.onnx",
            "https://169.254.169.254/latest/meta-data/",
            "https://10.0.0.1/model.onnx",
            "https://evil.example/model.onnx",
            "https://github.com:8443/model.onnx",
            "https://user:pass@github.com/model.onnx",
            "file:///etc/passwd",
        ] {
            assert!(
                validate_model_download_url(bad).is_err(),
                "expected URL `{bad}` to be rejected"
            );
        }
    }

    #[test]
    fn download_and_verify_model_asset_streams_verifies_sha256_blocks_redirects_and_updates_manifest() {
        use std::net::TcpListener;

        let tmp = tempfile::tempdir().unwrap();
        let catalog = default_voice_model_catalog();
        let payload = vec![0x42u8; 4096];
        let expected_sha = sha256_bytes(&payload);

        // Production API rejects HTTP/loopback/untrusted hosts and missing pinned SHA-256.
        assert!(download_and_verify_model_asset(
            tmp.path(),
            &catalog,
            "silero-vad-v5",
            "silero_vad.onnx",
            "http://127.0.0.1:1/silero_vad.onnx",
            Some(&expected_sha),
            |_| {},
        )
        .is_err());
        assert!(download_and_verify_model_asset(
            tmp.path(),
            &catalog,
            "silero-vad-v5",
            "silero_vad.onnx",
            "https://github.com/k2-fsa/sherpa-onnx/releases/download/v1/silero_vad.onnx",
            None,
            |_| {},
        )
        .is_err());

        // Serve 4 test scenarios over a local loopback HTTP listener (test-only policy):
        // 1. Redirect to disallowed external HTTP host -> rejected
        // 2. Oversized body (> cap) -> rejected with terminal error progress
        // 3. Valid body with mismatched SHA-256 -> rejected
        // 4. Valid body with matching SHA-256 -> succeeds & updates manifest.json
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let body = payload.clone();
        let handle = std::thread::spawn(move || {
            for step in 0..4 {
                if let Ok((mut stream, _)) = listener.accept() {
                    let mut req_buf = [0u8; 1024];
                    let _ = stream.read(&mut req_buf);
                    if step == 0 {
                        let resp = "HTTP/1.1 302 Found\r\nLocation: http://169.254.169.254/latest/meta-data/\r\nConnection: close\r\n\r\n";
                        let _ = stream.write_all(resp.as_bytes());
                        let _ = stream.flush();
                        continue;
                    }
                    let header = format!(
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        body.len()
                    );
                    let _ = stream.write_all(header.as_bytes());
                    let _ = stream.write_all(&body);
                    let _ = stream.flush();
                }
            }
        });

        let url = format!("http://{addr}/silero_vad.onnx");

        // 1. Disallowed redirect target is rejected.
        let mut redirect_progress = Vec::new();
        let redirect_err = download_and_verify_model_asset_with_policy(
            tmp.path(),
            &catalog,
            "silero-vad-v5",
            "silero_vad.onnx",
            &url,
            Some(&expected_sha),
            DownloadUrlPolicy::TestLoopbackOnly,
            MAX_MODEL_ASSET_DOWNLOAD_BYTES,
            |ev| redirect_progress.push(ev),
        )
        .unwrap_err();
        assert!(
            redirect_err.contains("redirect target rejected"),
            "unexpected redirect error: {redirect_err}"
        );
        assert!(redirect_progress.iter().any(|ev| ev.done && ev.error.is_some()));

        // 2. Oversized payload exceeding hard byte cap is rejected.
        let mut cap_progress = Vec::new();
        let cap_err = download_and_verify_model_asset_with_policy(
            tmp.path(),
            &catalog,
            "silero-vad-v5",
            "silero_vad.onnx",
            &url,
            Some(&expected_sha),
            DownloadUrlPolicy::TestLoopbackOnly,
            2048,
            |ev| cap_progress.push(ev),
        )
        .unwrap_err();
        assert!(cap_err.contains("exceeding maximum"), "unexpected cap error: {cap_err}");
        assert!(cap_progress.iter().any(|ev| ev.done && ev.error.is_some()));

        // 3. Mismatched SHA-256 is rejected and staging file is cleaned up.
        let wrong_sha = "0".repeat(64);
        let mismatch = download_and_verify_model_asset_with_policy(
            tmp.path(),
            &catalog,
            "silero-vad-v5",
            "silero_vad.onnx",
            &url,
            Some(&wrong_sha),
            DownloadUrlPolicy::TestLoopbackOnly,
            MAX_MODEL_ASSET_DOWNLOAD_BYTES,
            |_| {},
        );
        assert!(mismatch.is_err());

        // 4. Matching SHA-256 succeeds, marks silero-vad-v5 Ready, and persists checksum in manifest.json.
        let mut progress_events = Vec::new();
        let status = download_and_verify_model_asset_with_policy(
            tmp.path(),
            &catalog,
            "silero-vad-v5",
            "silero_vad.onnx",
            &url,
            Some(&expected_sha),
            DownloadUrlPolicy::TestLoopbackOnly,
            MAX_MODEL_ASSET_DOWNLOAD_BYTES,
            |ev| progress_events.push(ev),
        )
        .unwrap();
        handle.join().unwrap();

        assert_eq!(status.readiness, VoiceModelReadiness::Ready);
        assert!(progress_events.iter().any(|ev| ev.done && ev.error.is_none()));
        let manifest = load_voice_manifest(tmp.path()).unwrap();
        assert_eq!(
            manifest
                .checksums
                .get("silero-vad-v5")
                .and_then(|m| m.get("silero_vad.onnx"))
                .map(String::as_str),
            Some(expected_sha.as_str())
        );
    }

    #[test]
    fn parse_sherpa_runner_transcript_handles_empty_json_and_ignores_diagnostics() {
        // Empty JSON text MUST return None (never literal `{"text": ""}`).
        assert_eq!(parse_sherpa_runner_transcript(r#"{"text": ""}"#), None);
        assert_eq!(
            parse_sherpa_runner_transcript("----\n{\"text\": \"   \"}\n----\nElapsed seconds: 0.42\nReal time factor (RTF): 0.12\n"),
            None
        );

        // Extracts valid JSON transcript even when trailing diagnostic lines follow.
        assert_eq!(
            parse_sherpa_runner_transcript(
                "/tmp/terminalx-voice-1.wav\n{\"text\": \"Check deployment health\", \"timestamps\": [0.1]}\n----\nElapsed seconds: 0.31\nReal time factor (RTF): 0.09\n"
            ),
            Some("Check deployment health".into())
        );

        // Pure diagnostic/separator output yields None.
        assert_eq!(
            parse_sherpa_runner_transcript("----\nElapsed seconds: 0.5\nDone!\n"),
            None
        );

        // Plain-text runner output without JSON still parses cleanly.
        assert_eq!(
            parse_sherpa_runner_transcript("Deploy to staging\n"),
            Some("Deploy to staging".into())
        );
    }

    #[test]
    fn wav_roundtrip_and_utterance_bridge_barge_in_and_honest_fallback() {
        let tmp = tempfile::tempdir().unwrap();
        let catalog = default_voice_model_catalog();

        // Synthesize 400ms of strong 16 kHz speech tone followed by silence.
        let mut samples = Vec::with_capacity(16_000);
        for i in 0..6_400 {
            let angle = 2.0 * std::f32::consts::PI * 300.0 * (i as f32) / 16_000.0;
            samples.push((angle.sin() * 14_000.0) as i16);
        }
        samples.extend(std::iter::repeat_n(0i16, 4_800));

        let wav = encode_wav_pcm16_mono(&samples, 16_000);
        let (decoded, rate) = decode_pcm16_or_wav(&wav, 16_000).unwrap();
        assert_eq!(rate, 16_000);
        assert_eq!(decoded, samples);

        // When ONNX models are not installed, VAD still detects speech + barge-in and returns
        // an honest browser SpeechRecognition fallback directive.
        let result =
            process_voice_utterance_audio(tmp.path(), &catalog, &wav, 16_000, true, None).unwrap();
        assert_eq!(result.engine, "os-speech");
        assert!(result.fallback_to_browser);
        assert!(result.transcript.is_none());
        assert!(result.speech_detected);
        assert!(result.barge_in_detected);
        assert!(result.rms_level > 0.05);
        assert!(result
            .fallback_reason
            .as_deref()
            .unwrap_or("")
            .contains("not installed"));
    }

    #[test]
    fn sherpa_onnx_cli_args_match_transducer_and_whisper_families() {
        let tmp = tempfile::tempdir().unwrap();
        let catalog = default_voice_model_catalog();
        let wav = tmp.path().join("utt.wav");

        let transducer = catalog
            .iter()
            .find(|c| c.family == VoiceEngineFamily::Transducer)
            .unwrap();
        let t_args = build_sherpa_onnx_cli_args(transducer, tmp.path(), &wav).unwrap();
        assert!(t_args.iter().any(|a| a == "--model-type=nemo_transducer"));
        assert!(t_args.iter().any(|a| a.starts_with("--encoder=")));
        assert!(t_args.iter().any(|a| a.starts_with("--decoder=")));
        assert!(t_args.iter().any(|a| a.starts_with("--joiner=")));
        assert!(t_args.iter().any(|a| a.starts_with("--tokens=")));

        let whisper = catalog
            .iter()
            .find(|c| c.family == VoiceEngineFamily::Whisper)
            .unwrap();
        let w_args = build_sherpa_onnx_cli_args(whisper, tmp.path(), &wav).unwrap();
        assert!(w_args.iter().any(|a| a.starts_with("--whisper-encoder=")));
        assert!(w_args.iter().any(|a| a.starts_with("--whisper-decoder=")));
        assert!(w_args.iter().any(|a| a.starts_with("--tokens=")));
    }

    #[test]
    fn download_and_verify_model_asset_resolves_pinned_sha256_from_manifest_json() {
        use std::net::TcpListener;

        let tmp = tempfile::tempdir().unwrap();
        let catalog = default_voice_model_catalog();
        let payload = vec![0x5Au8; 2_048];
        let expected_sha = sha256_bytes(&payload);

        // Pre-populate manifest.json with a pinned SHA-256 for silero_vad.onnx.
        let mut manifest = VoiceModelManifest {
            version: 1,
            checksums: BTreeMap::new(),
        };
        manifest
            .checksums
            .entry("silero-vad-v5".into())
            .or_default()
            .insert("silero_vad.onnx".into(), expected_sha.clone());
        write_voice_manifest_atomic(tmp.path(), &manifest).unwrap();

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let good_body = payload.clone();
        let bad_body = vec![0x99u8; 2_048];
        let handle = std::thread::spawn(move || {
            for body in [&good_body, &bad_body] {
                if let Ok((mut stream, _)) = listener.accept() {
                    let mut req_buf = [0u8; 1024];
                    let _ = stream.read(&mut req_buf);
                    let header = format!(
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        body.len()
                    );
                    let _ = stream.write_all(header.as_bytes());
                    let _ = stream.write_all(body);
                    let _ = stream.flush();
                }
            }
        });

        let url = format!("http://{addr}/silero_vad.onnx");

        // 1. Caller omits expected_sha256 -> resolves pinned digest from manifest.json and succeeds.
        let status = download_and_verify_model_asset_with_policy(
            tmp.path(),
            &catalog,
            "silero-vad-v5",
            "silero_vad.onnx",
            &url,
            None,
            DownloadUrlPolicy::TestLoopbackOnly,
            MAX_MODEL_ASSET_DOWNLOAD_BYTES,
            |_| {},
        )
        .unwrap();
        assert_eq!(status.readiness, VoiceModelReadiness::Ready);

        // 2. Subsequent tampered download fails SHA-256 verification against manifest.json.
        let err = download_and_verify_model_asset_with_policy(
            tmp.path(),
            &catalog,
            "silero-vad-v5",
            "silero_vad.onnx",
            &url,
            None,
            DownloadUrlPolicy::TestLoopbackOnly,
            MAX_MODEL_ASSET_DOWNLOAD_BYTES,
            |_| {},
        )
        .unwrap_err();
        handle.join().unwrap();
        assert!(err.contains("SHA-256 mismatch"), "unexpected error: {err}");

        // 3. Malformed digest in manifest.json is rejected cleanly before download.
        manifest
            .checksums
            .get_mut("silero-vad-v5")
            .unwrap()
            .insert("silero_vad.onnx".into(), "not-a-valid-sha".into());
        write_voice_manifest_atomic(tmp.path(), &manifest).unwrap();
        let bad_hex_err = download_and_verify_model_asset_with_policy(
            tmp.path(),
            &catalog,
            "silero-vad-v5",
            "silero_vad.onnx",
            &url,
            None,
            DownloadUrlPolicy::TestLoopbackOnly,
            MAX_MODEL_ASSET_DOWNLOAD_BYTES,
            |_| {},
        )
        .unwrap_err();
        assert!(bad_hex_err.contains("valid 64-character hex digest"));
    }

    #[test]
    fn utterance_bridge_transcribes_with_verified_models_and_runner_and_falls_back_on_runner_error() {
        let tmp = tempfile::tempdir().unwrap();
        let catalog = default_voice_model_catalog();

        // Populate verified Silero VAD and Parakeet STT weights on disk.
        let vad_dir = tmp.path().join("silero-vad-v5");
        fs::create_dir_all(&vad_dir).unwrap();
        let vad_bytes = vec![0xABu8; 2_048];
        fs::write(vad_dir.join("silero_vad.onnx"), &vad_bytes).unwrap();

        let stt_dir = tmp.path().join("sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8");
        fs::create_dir_all(&stt_dir).unwrap();
        let enc = vec![0x11u8; 2_048];
        let dec = vec![0x22u8; 2_048];
        let joi = vec![0x33u8; 2_048];
        let tok = b"0 <blk>\n1 a\n2 b\n3 c\n".to_vec();
        fs::write(stt_dir.join("encoder.int8.onnx"), &enc).unwrap();
        fs::write(stt_dir.join("decoder.int8.onnx"), &dec).unwrap();
        fs::write(stt_dir.join("joiner.int8.onnx"), &joi).unwrap();
        fs::write(stt_dir.join("tokens.txt"), &tok).unwrap();

        // Synthesize 350 ms of 16 kHz speech tone followed by silence.
        let mut samples = Vec::with_capacity(12_000);
        for i in 0..5_600 {
            let angle = 2.0 * std::f32::consts::PI * 320.0 * (i as f32) / 16_000.0;
            samples.push((angle.sin() * 14_000.0) as i16);
        }
        samples.extend(std::iter::repeat_n(0i16, 4_800));
        let pcm_bytes: Vec<u8> = samples.iter().flat_map(|s| s.to_le_bytes()).collect();

        // Missing runner executable falls back cleanly to browser OS speech.
        let missing_runner = tmp.path().join("nonexistent-sherpa-onnx-offline");
        let fallback = process_voice_utterance_audio(
            tmp.path(),
            &catalog,
            &pcm_bytes,
            16_000,
            true,
            Some(&missing_runner),
        )
        .unwrap();
        assert_eq!(fallback.engine, "os-speech");
        assert!(fallback.fallback_to_browser);
        assert!(fallback.transcript.is_none());
        assert!(fallback.speech_detected);
        assert!(fallback.barge_in_detected);

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;

            let runner_path = tmp.path().join("mock-sherpa-onnx-offline.sh");
            fs::write(
                &runner_path,
                "#!/bin/sh\n\
                 echo '{\"text\": \"Run the local ONNX suite\"}'\n\
                 echo 'Elapsed seconds: 0.08'\n",
            )
            .unwrap();
            let mut perms = fs::metadata(&runner_path).unwrap().permissions();
            perms.set_mode(0o755);
            fs::set_permissions(&runner_path, perms).unwrap();

            let readiness = inspect_voice_runtime(tmp.path(), &catalog, None, Some(&runner_path));
            assert!(readiness.local_onnx_ready);
            assert!(readiness.runner_available);
            assert_eq!(
                readiness.active_stt_model_id.as_deref(),
                Some("parakeet-tdt-0.6b-v2-int8")
            );

            let result = process_voice_utterance_audio(
                tmp.path(),
                &catalog,
                &pcm_bytes,
                16_000,
                true,
                Some(&runner_path),
            )
            .unwrap();
            assert_eq!(result.engine, "local-onnx");
            assert!(!result.fallback_to_browser);
            assert!(result.fallback_reason.is_none());
            assert_eq!(
                result.transcript.as_deref(),
                Some("Run the local ONNX suite")
            );
            assert!(result.speech_detected);
            assert!(result.barge_in_detected);
            assert_eq!(
                result.active_stt_model_id.as_deref(),
                Some("parakeet-tdt-0.6b-v2-int8")
            );
        }
    }

    #[test]
    fn load_voice_manifest_rejects_symlinks_and_oversized_files() {
        let models_root = TempDir::new().unwrap();
        let outside_dir = TempDir::new().unwrap();
        #[cfg(unix)]
        let catalog = default_voice_model_catalog();

        let payload = vec![0x77u8; 2_048];
        let payload_sha = sha256_bytes(&payload);
        let mut outside_manifest = VoiceModelManifest {
            version: 1,
            checksums: BTreeMap::new(),
        };
        outside_manifest
            .checksums
            .entry("silero-vad-v5".into())
            .or_default()
            .insert("silero_vad.onnx".into(), payload_sha.clone());
        let outside_manifest_path = outside_dir.path().join("external-manifest.json");
        fs::write(
            &outside_manifest_path,
            serde_json::to_string_pretty(&outside_manifest).unwrap(),
        )
        .unwrap();

        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;

            // 1. Symlinked manifest.json pointing outside models_root must be rejected.
            let manifest_link = models_root.path().join(VOICE_MANIFEST_FILENAME);
            symlink(&outside_manifest_path, &manifest_link).unwrap();
            assert!(
                load_voice_manifest(models_root.path()).is_none(),
                "symlinked manifest.json escaping models_root must not be loaded"
            );

            // Download must NOT accept hashes from a symlinked manifest.json.
            let err = download_and_verify_model_asset(
                models_root.path(),
                &catalog,
                "silero-vad-v5",
                "silero_vad.onnx",
                "https://github.com/k2-fsa/sherpa-onnx/releases/download/v1/silero_vad.onnx",
                None,
                |_| {},
            )
            .unwrap_err();
            assert!(
                err.contains("SHA-256 checksum"),
                "expected missing pinned checksum error when manifest.json is a symlink, got: {err}"
            );

            // 2. Intra-root symlinked manifest.json is also rejected.
            fs::remove_file(&manifest_link).unwrap();
            let sibling = models_root.path().join("other-manifest.json");
            fs::write(
                &sibling,
                serde_json::to_string_pretty(&outside_manifest).unwrap(),
            )
            .unwrap();
            symlink(&sibling, &manifest_link).unwrap();
            assert!(
                load_voice_manifest(models_root.path()).is_none(),
                "intra-root symlinked manifest.json must not be loaded"
            );
            fs::remove_file(&manifest_link).unwrap();
        }

        // 3. Regular manifest.json exceeding MAX_VOICE_MANIFEST_BYTES must be rejected.
        let oversized_path = models_root.path().join(VOICE_MANIFEST_FILENAME);
        let pad = " ".repeat((MAX_VOICE_MANIFEST_BYTES as usize) + 64);
        fs::write(&oversized_path, format!("{{\"version\":1,\"checksums\":{{}}}}{pad}")).unwrap();
        assert!(
            load_voice_manifest(models_root.path()).is_none(),
            "oversized manifest.json exceeding MAX_VOICE_MANIFEST_BYTES must be rejected"
        );
    }
}
