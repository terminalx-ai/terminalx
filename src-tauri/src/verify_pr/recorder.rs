//! Walkthrough frame capture, ffmpeg video assembly, and deterministic storyboard fallback.
//!
//! Run artifacts live in a private owner-only directory (`0o700` on Unix, owner-only
//! DACL on Windows) with bounded retention cleanup. When `ffmpeg` is absent or
//! encoding fails on a minimal host/VM, assembly falls back cleanly to a
//! deterministic storyboard JSON manifest + contact sheet manifest without
//! failing the verification run.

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
const MAX_FRAME_BYTES: usize = 16 * 1024 * 1024;
const FFMPEG_TIMEOUT: Duration = Duration::from_secs(90);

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
    pub storyboard_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub contact_sheet_path: Option<String>,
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
        };
        self.frames.push(frame.clone());
        Ok(frame)
    }

    /// Finalize recording artifacts: always writes `storyboard.json` and
    /// `contact-sheet.json`; attempts `ffmpeg` video assembly when `record_video`
    /// is true and an `ffmpeg` binary is available, gracefully falling back to
    /// the storyboard bundle if unavailable or encoding fails.
    pub fn finalize(
        &self,
        record_video: bool,
        ffmpeg_binary: Option<&Path>,
    ) -> Result<WalkthroughArtifact> {
        let storyboard_path = self.run_dir.join("storyboard.json");
        let contact_sheet_path = self.run_dir.join("contact-sheet.json");

        let storyboard = StoryboardManifest {
            version: 1,
            run_id: self.run_id.clone(),
            frame_duration_ms: 1500,
            frame_count: self.frames.len(),
            frames: self
                .frames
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
                })
                .collect(),
        };
        write_private_file(&storyboard_path, &serde_json::to_vec_pretty(&storyboard)?)?;

        let columns = 3usize.min(self.frames.len().max(1));
        let rows = if self.frames.is_empty() {
            0
        } else {
            self.frames.len().div_ceil(columns)
        };
        let contact_sheet = ContactSheetManifest {
            version: 1,
            run_id: self.run_id.clone(),
            columns,
            rows,
            tiles: self
                .frames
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
                storyboard_path: Some(storyboard_path.display().to_string()),
                contact_sheet_path: Some(contact_sheet_path.display().to_string()),
                frames: self.frames.clone(),
                fallback_reason: None,
            });
        }

        if self.frames.is_empty() {
            return Ok(WalkthroughArtifact {
                mode: WalkthroughMode::StoryboardFallback,
                artifact_dir: self.run_dir.display().to_string(),
                video_path: None,
                video_mime: None,
                storyboard_path: Some(storyboard_path.display().to_string()),
                contact_sheet_path: Some(contact_sheet_path.display().to_string()),
                frames: Vec::new(),
                fallback_reason: Some("No frames were captured during this run.".to_string()),
            });
        }

        let Some(ffmpeg_path) = ffmpeg_binary else {
            return Ok(WalkthroughArtifact {
                mode: WalkthroughMode::StoryboardFallback,
                artifact_dir: self.run_dir.display().to_string(),
                video_path: None,
                video_mime: None,
                storyboard_path: Some(storyboard_path.display().to_string()),
                contact_sheet_path: Some(contact_sheet_path.display().to_string()),
                frames: self.frames.clone(),
                fallback_reason: Some(
                    "ffmpeg is not installed; saved deterministic storyboard manifest instead."
                        .to_string(),
                ),
            });
        };

        match self.assemble_video_with_ffmpeg(ffmpeg_path) {
            Ok((video_path, video_mime)) => Ok(WalkthroughArtifact {
                mode: WalkthroughMode::Video,
                artifact_dir: self.run_dir.display().to_string(),
                video_path: Some(video_path.display().to_string()),
                video_mime: Some(video_mime.to_string()),
                storyboard_path: Some(storyboard_path.display().to_string()),
                contact_sheet_path: Some(contact_sheet_path.display().to_string()),
                frames: self.frames.clone(),
                fallback_reason: None,
            }),
            Err(err) => Ok(WalkthroughArtifact {
                mode: WalkthroughMode::StoryboardFallback,
                artifact_dir: self.run_dir.display().to_string(),
                video_path: None,
                video_mime: None,
                storyboard_path: Some(storyboard_path.display().to_string()),
                contact_sheet_path: Some(contact_sheet_path.display().to_string()),
                frames: self.frames.clone(),
                fallback_reason: Some(format!(
                    "ffmpeg video assembly fell back to storyboard manifest: {err:#}"
                )),
            }),
        }
    }

    fn assemble_video_with_ffmpeg(&self, ffmpeg_path: &Path) -> Result<(PathBuf, &'static str)> {
        let concat_path = self.run_dir.join("concat.txt");
        let mut concat_body = String::new();
        for frame in &self.frames {
            // Paths inside `frames/` are sanitized ASCII filenames, never containing single quotes.
            concat_body.push_str(&format!("file '{}'\n", frame.relative_path));
            concat_body.push_str("duration 1.5\n");
        }
        // ffmpeg concat demuxer requires repeating the last frame entry without duration.
        if let Some(last) = self.frames.last() {
            concat_body.push_str(&format!("file '{}'\n", last.relative_path));
        }
        write_private_file(&concat_path, concat_body.as_bytes())?;

        let mp4_path = self.run_dir.join("walkthrough.mp4");
        let mp4_args = [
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
            "-pix_fmt",
            "yuv420p",
            "-vf",
            "scale=trunc(iw/2)*2:trunc(ih/2)*2",
            "walkthrough.mp4",
        ];
        if run_ffmpeg(ffmpeg_path, &self.run_dir, &mp4_args).is_ok()
            && mp4_path.metadata().is_ok_and(|m| m.is_file() && m.len() > 0)
        {
            return Ok((mp4_path, "video/mp4"));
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
        if webm_path.metadata().is_ok_and(|m| m.is_file() && m.len() > 0) {
            return Ok((webm_path, "video/webm"));
        }
        Err(anyhow!("ffmpeg exited without producing a non-empty video file"))
    }
}

fn run_ffmpeg(ffmpeg_path: &Path, cwd: &Path, args: &[&str]) -> Result<()> {
    let mut cmd = Command::new(ffmpeg_path);
    cmd.current_dir(cwd)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        // Discard stderr so ffmpeg can never deadlock on a full pipe buffer while polling try_wait.
        .stderr(Stdio::null());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    let mut child = cmd.spawn().context("spawn ffmpeg")?;
    let deadline = Instant::now() + FFMPEG_TIMEOUT;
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
            bail!("ffmpeg timed out after {} seconds", FFMPEG_TIMEOUT.as_secs());
        }
        std::thread::sleep(Duration::from_millis(25));
    };
    if !status.success() {
        bail!("ffmpeg exited with status {:?}", status.code());
    }
    Ok(())
}
