//! Walkthrough frame capture, idle-trimmed captioned video assembly, optional
//! local on-device speech narration, and deterministic storyboard fallback.
//!
//! Run artifacts live in a private owner-only directory (`0o700` on Unix, owner-only
//! DACL on Windows) with bounded retention cleanup. Long empty pauses between
//! verification milestones are trimmed into tight captioned segments so output
//! stays compact under 4 MB for PR attachment. When `ffmpeg` or local TTS is
//! absent, assembly falls back cleanly to caption-only or storyboard bundles
//! without failing the verification run or requiring any external API key.

use std::collections::HashSet;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant, SystemTime};

use anyhow::{anyhow, bail, Context, Result};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

pub const DEFAULT_MAX_RETAINED_RUNS: usize = 25;
pub const MAX_DEMO_VIDEO_BYTES: u64 = 4 * 1024 * 1024;
const MAX_FRAME_BYTES: usize = 16 * 1024 * 1024;
const FFMPEG_TIMEOUT: Duration = Duration::from_secs(90);
const TTS_TIMEOUT: Duration = Duration::from_secs(30);
const MIN_SEGMENT_DURATION_MS: u64 = 1_500;
const MAX_SEGMENT_DURATION_MS: u64 = 4_000;
const CHARS_PER_SECOND_READING_RATE: u64 = 16;
const MAX_NARRATION_SCRIPT_CHARS: usize = 2_000;

/// Supported walkthrough frame image encodings.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FrameFormat {
    Png,
    Jpeg,
}

impl FrameFormat {
    pub fn extension(self) -> &'static str {
        match self {
            Self::Png => "png",
            Self::Jpeg => "jpg",
        }
    }

    pub fn mime_type(self) -> &'static str {
        match self {
            Self::Png => "image/png",
            Self::Jpeg => "image/jpeg",
        }
    }
}

/// Final recording artifact mode produced for a run.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum WalkthroughMode {
    Video,
    StoryboardFallback,
    Disabled,
}

/// Narration output produced alongside a walkthrough demo.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum NarrationMode {
    #[default]
    CaptionsOnly,
    CaptionsAndSpeech,
    None,
}

/// One timestamped frame captured at a verification milestone.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WalkthroughFrame {
    pub index: usize,
    pub milestone: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub step_id: Option<String>,
    pub captured_at: String,
    pub format: FrameFormat,
    pub file_name: String,
    pub relative_path: String,
    pub absolute_path: String,
    pub byte_size: usize,
    pub sha256: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub caption: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub offset_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
}

/// Final walkthrough recording or storyboard bundle for a verification run.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WalkthroughArtifact {
    pub mode: WalkthroughMode,
    pub artifact_dir: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub video_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub video_mime: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub video_byte_size: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub storyboard_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub contact_sheet_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub captions_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub audio_path: Option<String>,
    #[serde(default)]
    pub has_audio_track: bool,
    #[serde(default)]
    pub narration_mode: NarrationMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
    #[serde(default)]
    pub trimmed_idle_ms: u64,
    pub frames: Vec<WalkthroughFrame>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fallback_reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoryboardManifest {
    version: u32,
    run_id: String,
    frame_duration_ms: u64,
    duration_ms: u64,
    trimmed_idle_ms: u64,
    frame_count: usize,
    frames: Vec<StoryboardEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoryboardEntry {
    index: usize,
    milestone: String,
    label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    step_id: Option<String>,
    captured_at: String,
    relative_path: String,
    mime_type: String,
    byte_size: usize,
    sha256: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    caption: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    offset_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    duration_ms: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ContactSheetManifest {
    version: u32,
    run_id: String,
    columns: usize,
    rows: usize,
    tiles: Vec<ContactSheetTile>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ContactSheetTile {
    index: usize,
    col: usize,
    row: usize,
    label: String,
    relative_path: String,
}

/// Detect an on-device local speech synthesis tool (`say` on macOS, `espeak-ng` or
/// `espeak` on Linux). Never calls remote services or reads API keys.
pub fn detect_local_tts_binary() -> Option<PathBuf> {
    #[cfg(target_os = "macos")]
    {
        crate::binpath::resolve("say")
    }
    #[cfg(target_os = "linux")]
    {
        crate::binpath::resolve("espeak-ng").or_else(|| crate::binpath::resolve("espeak"))
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        None
    }
}

/// Create a private owner-only directory (`0o700` on Unix) refusing symlinks.
pub fn ensure_private_dir(path: &Path) -> Result<()> {
    if let Ok(meta) = fs::symlink_metadata(path) {
        if meta.file_type().is_symlink() || !meta.is_dir() {
            bail!("Refusing non-directory or symlink path for verification artifacts.");
        }
    } else {
        fs::create_dir_all(path)
            .with_context(|| format!("create artifact directory {}", path.display()))?;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o700))
            .with_context(|| format!("set 0o700 permissions on {}", path.display()))?;
    }
    #[cfg(windows)]
    {
        crate::private_fs::create_dir(path, "verify-pr artifact directory")?;
    }
    Ok(())
}

fn write_private_file(path: &Path, bytes: &[u8]) -> Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        let mut file = fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
            .open(path)
            .with_context(|| format!("write artifact file {}", path.display()))?;
        file.write_all(bytes)?;
        file.sync_all()?;
        Ok(())
    }
    #[cfg(windows)]
    {
        let mut file = crate::private_fs::create_file(path, true)
            .with_context(|| format!("write artifact file {}", path.display()))?;
        file.write_all(bytes)?;
        file.sync_all()?;
        Ok(())
    }
    #[cfg(not(any(unix, windows)))]
    {
        let mut file = fs::File::create(path)?;
        file.write_all(bytes)?;
        Ok(())
    }
}

fn sanitize_slug(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len().min(48));
    let mut prev_dash = false;
    for ch in raw.chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
            prev_dash = false;
        } else if !prev_dash && !out.is_empty() {
            out.push('-');
            prev_dash = true;
        }
        if out.len() >= 48 {
            break;
        }
    }
    let trimmed = out.trim_end_matches('-');
    if trimmed.is_empty() {
        "frame".to_string()
    } else {
        trimmed.to_string()
    }
}

fn default_caption_for(milestone: &str, label: &str) -> String {
    let clean_label = label.trim();
    if clean_label.contains(' ') {
        return clean_label.to_string();
    }
    let clean_milestone = milestone.trim();
    if !clean_milestone.is_empty() {
        return clean_milestone.to_string();
    }
    clean_label.to_string()
}

fn segment_duration_for_caption(caption: &str) -> u64 {
    let chars = caption.trim().chars().count() as u64;
    let reading_ms = chars.saturating_mul(1_000) / CHARS_PER_SECOND_READING_RATE;
    reading_ms.clamp(MIN_SEGMENT_DURATION_MS, MAX_SEGMENT_DURATION_MS)
}

/// Assemble a tight milestone timeline from captured frames, trimming long idle
/// pauses between wall-clock capture timestamps.
fn compute_trimmed_timeline(frames: &[WalkthroughFrame]) -> (Vec<WalkthroughFrame>, u64, u64) {
    let mut timed = Vec::with_capacity(frames.len());
    let mut cursor_ms = 0u64;
    let mut trimmed_idle_ms = 0u64;

    let parsed_times: Vec<Option<chrono::DateTime<chrono::FixedOffset>>> = frames
        .iter()
        .map(|f| chrono::DateTime::parse_from_rfc3339(f.captured_at.trim()).ok())
        .collect();

    for (idx, frame) in frames.iter().enumerate() {
        let caption_text = frame
            .caption
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| default_caption_for(&frame.milestone, &frame.label));
        let seg_ms = segment_duration_for_caption(&caption_text);

        if let (Some(Some(cur_ts)), Some(Some(next_ts))) =
            (parsed_times.get(idx), parsed_times.get(idx + 1))
        {
            let raw_gap_ms = next_ts
                .signed_duration_since(*cur_ts)
                .num_milliseconds()
                .max(0) as u64;
            if raw_gap_ms > seg_ms {
                trimmed_idle_ms = trimmed_idle_ms.saturating_add(raw_gap_ms - seg_ms);
            }
        }

        let mut updated = frame.clone();
        updated.caption = Some(caption_text);
        updated.offset_ms = Some(cursor_ms);
        updated.duration_ms = Some(seg_ms);
        cursor_ms = cursor_ms.saturating_add(seg_ms);
        timed.push(updated);
    }

    (timed, cursor_ms, trimmed_idle_ms)
}

fn format_vtt_timestamp(ms: u64) -> String {
    let total_secs = ms / 1_000;
    let millis = ms % 1_000;
    let hours = total_secs / 3_600;
    let mins = (total_secs % 3_600) / 60;
    let secs = total_secs % 60;
    format!("{hours:02}:{mins:02}:{secs:02}.{millis:03}")
}

fn write_captions_vtt(path: &Path, frames: &[WalkthroughFrame]) -> Result<()> {
    let mut vtt = String::from("WEBVTT\n\n");
    for (idx, frame) in frames.iter().enumerate() {
        let start_ms = frame.offset_ms.unwrap_or(0);
        let dur_ms = frame.duration_ms.unwrap_or(MIN_SEGMENT_DURATION_MS);
        let end_ms = start_ms.saturating_add(dur_ms);
        let caption = frame
            .caption
            .as_deref()
            .unwrap_or(&frame.label)
            .replace(['\r', '\n'], " ");
        let clean = caption.trim();
        if clean.is_empty() {
            continue;
        }
        vtt.push_str(&format!(
            "{}\n{} --> {}\n{}\n\n",
            idx + 1,
            format_vtt_timestamp(start_ms),
            format_vtt_timestamp(end_ms),
            clean
        ));
    }
    write_private_file(path, vtt.as_bytes())
}

fn build_narration_script(frames: &[WalkthroughFrame]) -> String {
    let mut parts: Vec<String> = Vec::new();
    let mut total_chars = 0usize;
    for frame in frames {
        let raw = frame.caption.as_deref().unwrap_or(&frame.label);
        let clean: String = raw
            .chars()
            .map(|c| if c.is_control() { ' ' } else { c })
            .collect::<String>()
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ");
        if clean.is_empty() {
            continue;
        }
        let next_len = total_chars + clean.len() + 2;
        if next_len > MAX_NARRATION_SCRIPT_CHARS {
            break;
        }
        total_chars = next_len;
        parts.push(clean);
    }
    parts.join(". ")
}

/// Remove the oldest run directories under `runs_root`, retaining at most `max_runs`.
/// Never follows symlinks.
pub fn prune_old_runs(runs_root: &Path, max_runs: usize) -> Result<usize> {
    prune_old_runs_preserving(runs_root, max_runs, &HashSet::new())
}

/// Remove the oldest completed run directories under `runs_root`, retaining at most
/// `max_runs` total directories while NEVER removing any directory whose name is
/// listed in `active_run_ids`. Never follows symlinks.
pub fn prune_old_runs_preserving(
    runs_root: &Path,
    max_runs: usize,
    active_run_ids: &HashSet<String>,
) -> Result<usize> {
    if !runs_root.is_dir() {
        return Ok(0);
    }
    let mut protected_count = 0usize;
    let mut prunable: Vec<(SystemTime, PathBuf)> = Vec::new();
    for entry in fs::read_dir(runs_root)? {
        let entry = match entry {
            Ok(e) => e,
            Err(_) => continue,
        };
        let path = entry.path();
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if meta.file_type().is_symlink() || !meta.is_dir() {
            continue;
        }
        if let Some(name) = path.file_name().and_then(|n| n.to_str()) {
            if active_run_ids.contains(name) {
                protected_count += 1;
                continue;
            }
        }
        let mtime = meta.modified().unwrap_or(SystemTime::UNIX_EPOCH);
        prunable.push((mtime, path));
    }
    let retain_prunable = max_runs.saturating_sub(protected_count);
    if prunable.len() <= retain_prunable {
        return Ok(0);
    }
    // Sort newest first; remove everything past `retain_prunable`.
    prunable.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| b.1.cmp(&a.1)));
    let mut removed = 0;
    for (_, old_dir) in prunable.into_iter().skip(retain_prunable) {
        if fs::remove_dir_all(&old_dir).is_ok() {
            removed += 1;
        }
    }
    Ok(removed)
}

/// Produce a minimal valid 1x1 PNG image for deterministic milestone capture
/// when a headless browser frame is not produced by the step itself.
pub fn minimal_valid_png_bytes() -> &'static [u8] {
    // 1x1 opaque slate-blue PNG (68 bytes).
    &[
        0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x48,
        0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00,
        0x00, 0x90, 0x77, 0x53, 0xDE, 0x00, 0x00, 0x00, 0x0C, 0x49, 0x44, 0x41, 0x54, 0x08,
        0xD7, 0x63, 0x60, 0x68, 0x98, 0x00, 0x00, 0x00, 0x3B, 0x00, 0x20, 0xE2, 0x14, 0x6E,
        0xA5, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4E, 0x44, 0xAE, 0x42, 0x60, 0x82,
    ]
}

/// Per-run frame collector and walkthrough assembler.
pub struct WalkthroughRecorder {
    run_id: String,
    run_dir: PathBuf,
    frames_dir: PathBuf,
    frames: Vec<WalkthroughFrame>,
}

impl WalkthroughRecorder {
    pub fn new(runs_root: &Path, run_id: &str) -> Result<Self> {
        if run_id.is_empty()
            || run_id.len() > 128
            || !run_id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
        {
            bail!("Invalid run_id for walkthrough recorder.");
        }
        ensure_private_dir(runs_root)?;
        let run_dir = runs_root.join(run_id);
        let frames_dir = run_dir.join("frames");
        ensure_private_dir(&run_dir)?;
        ensure_private_dir(&frames_dir)?;
        Ok(Self {
            run_id: run_id.to_string(),
            run_dir,
            frames_dir,
            frames: Vec::new(),
        })
    }

    pub fn run_dir(&self) -> &Path {
        &self.run_dir
    }

    pub fn frames(&self) -> &[WalkthroughFrame] {
        &self.frames
    }

    pub fn record_frame(
        &mut self,
        milestone: &str,
        label: &str,
        bytes: &[u8],
        format: FrameFormat,
        step_id: Option<&str>,
        captured_at: &str,
    ) -> Result<WalkthroughFrame> {
        self.record_frame_with_caption(
            milestone,
            label,
            bytes,
            format,
            step_id,
            captured_at,
            None,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn record_frame_with_caption(
        &mut self,
        milestone: &str,
        label: &str,
        bytes: &[u8],
        format: FrameFormat,
        step_id: Option<&str>,
        captured_at: &str,
        caption: Option<&str>,
    ) -> Result<WalkthroughFrame> {
        if bytes.is_empty() {
            bail!("Walkthrough frame payload cannot be empty.");
        }
        if bytes.len() > MAX_FRAME_BYTES {
            bail!("Walkthrough frame exceeds {MAX_FRAME_BYTES} byte limit.");
        }
        let index = self.frames.len() + 1;
        let slug = sanitize_slug(label);
        let file_name = format!("{index:04}-{slug}.{}", format.extension());
        let relative_path = format!("frames/{file_name}");
        let abs_path = self.frames_dir.join(&file_name);
        write_private_file(&abs_path, bytes)?;

        let mut hasher = Sha256::new();
        hasher.update(bytes);
        let sha256 = format!("{:x}", hasher.finalize());

        let clean_caption = caption
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .or_else(|| Some(default_caption_for(milestone, label)));

        let frame = WalkthroughFrame {
            index,
            milestone: milestone.to_string(),
            label: label.to_string(),
            step_id: step_id.map(str::to_string),
            captured_at: captured_at.to_string(),
            format,
            file_name,
            relative_path,
            absolute_path: abs_path.display().to_string(),
            byte_size: bytes.len(),
            sha256,
            caption: clean_caption,
            offset_ms: None,
            duration_ms: None,
        };
        self.frames.push(frame.clone());
        Ok(frame)
    }

    /// Finalize recording artifacts using caption-only narration (backwards-compatible entry point).
    pub fn finalize(
        &self,
        record_video: bool,
        ffmpeg_binary: Option<&Path>,
    ) -> Result<WalkthroughArtifact> {
        self.finalize_with_options(record_video, ffmpeg_binary, None)
    }

    /// Finalize recording artifacts: writes trimmed `storyboard.json`, `contact-sheet.json`,
    /// and `captions.vtt`; optionally synthesizes a local on-device speech track when
    /// `tts_binary` is provided (gracefully falling back to caption-only when absent);
    /// and attempts compact idle-trimmed `ffmpeg` video assembly under 4 MB when
    /// `record_video` is true and `ffmpeg_binary` is available.
    pub fn finalize_with_options(
        &self,
        record_video: bool,
        ffmpeg_binary: Option<&Path>,
        tts_binary: Option<&Path>,
    ) -> Result<WalkthroughArtifact> {
        let storyboard_path = self.run_dir.join("storyboard.json");
        let contact_sheet_path = self.run_dir.join("contact-sheet.json");
        let captions_file = self.run_dir.join("captions.vtt");

        let (timed_frames, total_duration_ms, trimmed_idle_ms) =
            compute_trimmed_timeline(&self.frames);

        let captions_path = if !timed_frames.is_empty() {
            write_captions_vtt(&captions_file, &timed_frames)?;
            Some(captions_file.display().to_string())
        } else {
            None
        };

        let storyboard = StoryboardManifest {
            version: 1,
            run_id: self.run_id.clone(),
            frame_duration_ms: MIN_SEGMENT_DURATION_MS,
            duration_ms: total_duration_ms,
            trimmed_idle_ms,
            frame_count: timed_frames.len(),
            frames: timed_frames
                .iter()
                .map(|f| StoryboardEntry {
                    index: f.index,
                    milestone: f.milestone.clone(),
                    label: f.label.clone(),
                    step_id: f.step_id.clone(),
                    captured_at: f.captured_at.clone(),
                    relative_path: f.relative_path.clone(),
                    mime_type: f.format.mime_type().to_string(),
                    byte_size: f.byte_size,
                    sha256: f.sha256.clone(),
                    caption: f.caption.clone(),
                    offset_ms: f.offset_ms,
                    duration_ms: f.duration_ms,
                })
                .collect(),
        };
        write_private_file(&storyboard_path, &serde_json::to_vec_pretty(&storyboard)?)?;

        let columns = 3usize.min(timed_frames.len().max(1));
        let rows = if timed_frames.is_empty() {
            0
        } else {
            timed_frames.len().div_ceil(columns)
        };
        let contact_sheet = ContactSheetManifest {
            version: 1,
            run_id: self.run_id.clone(),
            columns,
            rows,
            tiles: timed_frames
                .iter()
                .enumerate()
                .map(|(i, f)| ContactSheetTile {
                    index: f.index,
                    col: i % columns,
                    row: i / columns,
                    label: f.label.clone(),
                    relative_path: f.relative_path.clone(),
                })
                .collect(),
        };
        write_private_file(
            &contact_sheet_path,
            &serde_json::to_vec_pretty(&contact_sheet)?,
        )?;

        if !record_video {
            return Ok(WalkthroughArtifact {
                mode: WalkthroughMode::Disabled,
                artifact_dir: self.run_dir.display().to_string(),
                video_path: None,
                video_mime: None,
                video_byte_size: None,
                storyboard_path: Some(storyboard_path.display().to_string()),
                contact_sheet_path: Some(contact_sheet_path.display().to_string()),
                captions_path,
                audio_path: None,
                has_audio_track: false,
                narration_mode: if timed_frames.is_empty() {
                    NarrationMode::None
                } else {
                    NarrationMode::CaptionsOnly
                },
                duration_ms: if timed_frames.is_empty() {
                    None
                } else {
                    Some(total_duration_ms)
                },
                trimmed_idle_ms,
                frames: timed_frames,
                fallback_reason: None,
            });
        }

        if timed_frames.is_empty() {
            return Ok(WalkthroughArtifact {
                mode: WalkthroughMode::StoryboardFallback,
                artifact_dir: self.run_dir.display().to_string(),
                video_path: None,
                video_mime: None,
                video_byte_size: None,
                storyboard_path: Some(storyboard_path.display().to_string()),
                contact_sheet_path: Some(contact_sheet_path.display().to_string()),
                captions_path: None,
                audio_path: None,
                has_audio_track: false,
                narration_mode: NarrationMode::None,
                duration_ms: None,
                trimmed_idle_ms: 0,
                frames: Vec::new(),
                fallback_reason: Some("No frames were captured during this run.".to_string()),
            });
        }

        // Attempt optional local/on-device speech synthesis; fall back silently to caption-only.
        let narration_script = build_narration_script(&timed_frames);
        let synthesized_audio = match tts_binary {
            Some(tts) if !narration_script.is_empty() => {
                synthesize_local_speech(tts, &self.run_dir, &narration_script).ok()
            }
            _ => None,
        };
        let audio_path = synthesized_audio.as_ref().map(|p| p.display().to_string());
        let has_audio_track = synthesized_audio.is_some();
        let narration_mode = if has_audio_track {
            NarrationMode::CaptionsAndSpeech
        } else {
            NarrationMode::CaptionsOnly
        };

        let Some(ffmpeg_path) = ffmpeg_binary else {
            return Ok(WalkthroughArtifact {
                mode: WalkthroughMode::StoryboardFallback,
                artifact_dir: self.run_dir.display().to_string(),
                video_path: None,
                video_mime: None,
                video_byte_size: None,
                storyboard_path: Some(storyboard_path.display().to_string()),
                contact_sheet_path: Some(contact_sheet_path.display().to_string()),
                captions_path,
                audio_path,
                has_audio_track,
                narration_mode,
                duration_ms: Some(total_duration_ms),
                trimmed_idle_ms,
                frames: timed_frames,
                fallback_reason: Some(
                    "ffmpeg is not installed; saved deterministic storyboard manifest instead."
                        .to_string(),
                ),
            });
        };

        match self.assemble_video_with_ffmpeg(
            ffmpeg_path,
            &timed_frames,
            synthesized_audio.as_deref(),
        ) {
            Ok((video_path, video_mime, video_byte_size, muxed_audio)) => {
                let effective_audio = has_audio_track && muxed_audio;
                Ok(WalkthroughArtifact {
                    mode: WalkthroughMode::Video,
                    artifact_dir: self.run_dir.display().to_string(),
                    video_path: Some(video_path.display().to_string()),
                    video_mime: Some(video_mime.to_string()),
                    video_byte_size: Some(video_byte_size),
                    storyboard_path: Some(storyboard_path.display().to_string()),
                    contact_sheet_path: Some(contact_sheet_path.display().to_string()),
                    captions_path,
                    audio_path: if effective_audio { audio_path } else { None },
                    has_audio_track: effective_audio,
                    narration_mode: if effective_audio {
                        NarrationMode::CaptionsAndSpeech
                    } else {
                        NarrationMode::CaptionsOnly
                    },
                    duration_ms: Some(total_duration_ms),
                    trimmed_idle_ms,
                    frames: timed_frames,
                    fallback_reason: None,
                })
            }
            Err(err) => Ok(WalkthroughArtifact {
                mode: WalkthroughMode::StoryboardFallback,
                artifact_dir: self.run_dir.display().to_string(),
                video_path: None,
                video_mime: None,
                video_byte_size: None,
                storyboard_path: Some(storyboard_path.display().to_string()),
                contact_sheet_path: Some(contact_sheet_path.display().to_string()),
                captions_path,
                audio_path,
                has_audio_track,
                narration_mode,
                duration_ms: Some(total_duration_ms),
                trimmed_idle_ms,
                frames: timed_frames,
                fallback_reason: Some(format!(
                    "ffmpeg video assembly fell back to storyboard manifest: {err:#}"
                )),
            }),
        }
    }

    fn assemble_video_with_ffmpeg(
        &self,
        ffmpeg_path: &Path,
        timed_frames: &[WalkthroughFrame],
        audio_file: Option<&Path>,
    ) -> Result<(PathBuf, &'static str, u64, bool)> {
        let concat_path = self.run_dir.join("concat.txt");
        let mut concat_body = String::new();
        for frame in timed_frames {
            // Paths inside `frames/` are sanitized ASCII filenames, never containing single quotes.
            let dur_secs =
                (frame.duration_ms.unwrap_or(MIN_SEGMENT_DURATION_MS) as f64) / 1_000.0;
            concat_body.push_str(&format!("file '{}'\n", frame.relative_path));
            concat_body.push_str(&format!("duration {dur_secs:.3}\n"));
        }
        // ffmpeg concat demuxer requires repeating the last frame entry without duration.
        if let Some(last) = timed_frames.last() {
            concat_body.push_str(&format!("file '{}'\n", last.relative_path));
        }
        write_private_file(&concat_path, concat_body.as_bytes())?;

        let mp4_path = self.run_dir.join("walkthrough.mp4");
        let audio_name = audio_file
            .and_then(|p| p.file_name())
            .and_then(|n| n.to_str());

        let build_mp4_args = |crf: &str, max_width: &str, with_audio: Option<&str>| -> Vec<String> {
            let mut args = vec![
                "-y".to_string(),
                "-loglevel".to_string(),
                "error".to_string(),
                "-f".to_string(),
                "concat".to_string(),
                "-safe".to_string(),
                "0".to_string(),
                "-i".to_string(),
                "concat.txt".to_string(),
            ];
            if let Some(audio) = with_audio {
                args.push("-i".to_string());
                args.push(audio.to_string());
            }
            args.extend([
                "-vsync".to_string(),
                "vfr".to_string(),
                "-pix_fmt".to_string(),
                "yuv420p".to_string(),
                "-crf".to_string(),
                crf.to_string(),
                "-movflags".to_string(),
                "+faststart".to_string(),
                "-vf".to_string(),
                format!("scale=trunc(min({max_width}\\,iw)/2)*2:trunc(ih/2)*2"),
            ]);
            if with_audio.is_some() {
                args.extend([
                    "-c:a".to_string(),
                    "aac".to_string(),
                    "-b:a".to_string(),
                    "64k".to_string(),
                    "-shortest".to_string(),
                ]);
            }
            args.push("walkthrough.mp4".to_string());
            args
        };

        // First try compact H.264 MP4 (with optional local speech audio).
        let mut muxed_audio = false;
        let mut mp4_ok = false;
        if let Some(audio) = audio_name {
            let args = build_mp4_args("28", "1280", Some(audio));
            let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
            if run_ffmpeg(ffmpeg_path, &self.run_dir, &arg_refs).is_ok()
                && mp4_path.metadata().is_ok_and(|m| m.is_file() && m.len() > 0)
            {
                mp4_ok = true;
                muxed_audio = true;
            }
        }
        if !mp4_ok {
            let args = build_mp4_args("28", "1280", None);
            let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
            if run_ffmpeg(ffmpeg_path, &self.run_dir, &arg_refs).is_ok()
                && mp4_path.metadata().is_ok_and(|m| m.is_file() && m.len() > 0)
            {
                mp4_ok = true;
            }
        }

        // If the encoded MP4 exceeds the 4 MB PR attachment budget, re-encode more compactly.
        if mp4_ok {
            if let Ok(meta) = mp4_path.metadata() {
                if meta.len() > MAX_DEMO_VIDEO_BYTES {
                    let compact_args = build_mp4_args(
                        "34",
                        "960",
                        if muxed_audio { audio_name } else { None },
                    );
                    let arg_refs: Vec<&str> = compact_args.iter().map(String::as_str).collect();
                    let _ = run_ffmpeg(ffmpeg_path, &self.run_dir, &arg_refs);
                }
            }
            if let Ok(meta) = mp4_path.metadata() {
                if meta.is_file() && meta.len() > 0 {
                    return Ok((mp4_path, "video/mp4", meta.len(), muxed_audio));
                }
            }
        }

        let webm_path = self.run_dir.join("walkthrough.webm");
        let webm_args = [
            "-y",
            "-loglevel",
            "error",
            "-f",
            "concat",
            "-safe",
            "0",
            "-i",
            "concat.txt",
            "-vsync",
            "vfr",
            "-c:v",
            "libvpx",
            "walkthrough.webm",
        ];
        run_ffmpeg(ffmpeg_path, &self.run_dir, &webm_args)?;
        if let Ok(meta) = webm_path.metadata() {
            if meta.is_file() && meta.len() > 0 {
                return Ok((webm_path, "video/webm", meta.len(), false));
            }
        }
        Err(anyhow!("ffmpeg exited without producing a non-empty video file"))
    }
}

fn synthesize_local_speech(tts_binary: &Path, run_dir: &Path, script: &str) -> Result<PathBuf> {
    let trimmed = script.trim();
    if trimmed.is_empty() {
        bail!("Empty narration script.");
    }
    let bin_name = tts_binary
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();

    let out_path = run_dir.join("narration.wav");
    let args: Vec<String> = if bin_name == "say" {
        vec![
            "-o".to_string(),
            "narration.wav".to_string(),
            "--data-format=LEI16@22050".to_string(),
            "--".to_string(),
            trimmed.to_string(),
        ]
    } else {
        vec![
            "-w".to_string(),
            "narration.wav".to_string(),
            "--".to_string(),
            trimmed.to_string(),
        ]
    };

    let mut cmd = Command::new(tts_binary);
    cmd.current_dir(run_dir)
        .env_clear()
        .args(&args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    // Forward only safe locale/runtime env vars — never API keys or auth tokens.
    for key in ["PATH", "HOME", "LANG", "LC_ALL", "TMPDIR"] {
        if let Ok(val) = std::env::var(key) {
            cmd.env(key, val);
        }
    }
    run_bounded_command(cmd, TTS_TIMEOUT, "local speech synthesis")?;

    if out_path
        .metadata()
        .is_ok_and(|m| m.is_file() && m.len() > 0)
    {
        return Ok(out_path);
    }
    bail!("Local speech synthesis did not produce a non-empty audio file.")
}

fn run_ffmpeg(ffmpeg_path: &Path, cwd: &Path, args: &[&str]) -> Result<()> {
    let mut cmd = Command::new(ffmpeg_path);
    cmd.current_dir(cwd)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        // Discard stderr so ffmpeg can never deadlock on a full pipe buffer while polling try_wait.
        .stderr(Stdio::null());
    run_bounded_command(cmd, FFMPEG_TIMEOUT, "ffmpeg")
}

fn run_bounded_command(mut cmd: Command, timeout: Duration, label: &str) -> Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    let mut child = cmd.spawn().with_context(|| format!("spawn {label}"))?;
    let deadline = Instant::now() + timeout;
    let status = loop {
        if let Some(status) = child.try_wait()? {
            break status;
        }
        if Instant::now() >= deadline {
            #[cfg(unix)]
            {
                let pgid = child.id() as libc::pid_t;
                if pgid > 0 {
                    // SAFETY: child was spawned as leader of its own process group (`process_group(0)`)
                    // and has not been reaped yet.
                    unsafe {
                        libc::kill(-pgid, libc::SIGKILL);
                    }
                }
            }
            let _ = child.kill();
            let _ = child.wait();
            bail!("{label} timed out after {} seconds", timeout.as_secs());
        }
        std::thread::sleep(Duration::from_millis(25));
    };
    if !status.success() {
        bail!("{label} exited with status {:?}", status.code());
    }
    Ok(())
}
