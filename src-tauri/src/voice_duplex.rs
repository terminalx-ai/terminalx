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
//! Adapted from Apache-2.0 / MIT local-first voice architecture patterns, rewritten in
//! pure Rust for TerminalX. Compiles cleanly in both desktop (`desktop` feature) and
//! headless `terminalx-serve` (`--no-default-features`) workspace builds.

use std::collections::BTreeMap;
use std::fs::File;
use std::io::{BufReader, Read};
use std::path::{Component, Path, PathBuf};
use std::sync::OnceLock;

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

/// Loads `manifest.json` from `models_root` if present and valid.
pub fn load_voice_manifest(models_root: &Path) -> Option<VoiceModelManifest> {
    let path = models_root.join(VOICE_MANIFEST_FILENAME);
    let raw = std::fs::read_to_string(path).ok()?;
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

        match sha256_file(&target) {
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

/// Inspects the entire local voice model directory and computes aggregate ONNX readiness.
pub fn inspect_voice_models(
    models_root: &Path,
    catalog: &[VoiceModelCatalogEntry],
    manifest_override: Option<&VoiceModelManifest>,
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

    VoiceRuntimeReadiness {
        models_root: models_root.display().to_string(),
        local_onnx_ready: vad_ready && stt_ready,
        vad_ready,
        stt_ready,
        tts_ready,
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
        .chunks_exact(2)
        .map(|pair| i16::from_le_bytes([pair[0], pair[1]]))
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
        let trimmed_path = raw_path.trim_end_matches(|c| matches!(c, '.' | ',' | ';' | ')' | ']'));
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
// 4. Desktop Tauri IPC Commands (`#[cfg(feature = "desktop")]`)
// ---------------------------------------------------------------------------

#[cfg(feature = "desktop")]
pub mod commands {
    use std::path::PathBuf;

    use super::{
        default_voice_model_catalog, default_voice_models_root, format_for_speech,
        inspect_voice_models, FormattedSpeechOutput, SpeechFormatOptions, VoiceRuntimeReadiness,
    };

    /// Inspects local ONNX VAD/STT/TTS model installation and SHA-256 verification status.
    #[tauri::command]
    pub fn voice_model_status(models_dir: Option<String>) -> Result<VoiceRuntimeReadiness, String> {
        let root = match models_dir {
            Some(raw) if !raw.trim().is_empty() => PathBuf::from(raw.trim()),
            _ => default_voice_models_root(),
        };
        let catalog = default_voice_model_catalog();
        Ok(inspect_voice_models(&root, &catalog, None))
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
}
