//! Files attached to a message (PRO-290), besides its images.
//!
//! Each `store` call copies the files it is given into one new folder of the
//! session's attachments folder, `$TERMINALX_HOME/attachments/<session>/<six
//! base36 characters>/<name>`, which goes with the session
//! (`session_ops::remove_session_entries`). A message then carries the stored
//! [`FileRef`]s: the chat shows them as chips, and the agent is handed their
//! absolute paths in a block after the text the person typed
//! ([`with_block`]). A CLI's own record of the prompt holds that block, which
//! its decoder takes off again ([`split_block`]) so the chat shows the text as
//! it was typed and the files as files.
//!
//! The rules are those of `src/lib/attachmentRules.ts`, enforced again here
//! so a client that skips them is still refused: at most
//! [`MAX_FILES_PER_MESSAGE`] files, none over [`MAX_ATTACHMENT_BYTES`], and
//! none with a name TerminalX uses for its own files
//! (`src/lib/reservedAttachmentNames.json`, the one list both sides read).

use crate::paths::Canonical;
use std::{
    collections::HashSet,
    io::ErrorKind,
    path::{Path, PathBuf},
    sync::LazyLock,
};

use anyhow::{anyhow, bail, ensure, Context, Result};
use serde::{Deserialize, Serialize};

use crate::{events::FileRef, store};

/// At most this many files (images included) go with one message.
pub const MAX_FILES_PER_MESSAGE: usize = 10;
/// A file larger than this is refused.
pub const MAX_ATTACHMENT_BYTES: u64 = 25 * 1024 * 1024;
/// The line that opens the list of attached paths in the agent's prompt.
pub const BLOCK_HEADER: &str = "Attached files:";

static RESERVED: LazyLock<HashSet<String>> = LazyLock::new(|| {
    let names: Vec<String> = serde_json::from_str(include_str!("../../src/lib/reservedAttachmentNames.json"))
        .expect("valid reserved attachment names");
    names.into_iter().map(|name| name.to_lowercase()).collect()
});

/// A file for a message before it is stored: a path on this computer, or the
/// base64 bytes of a browser `File`. Exactly one of `path` and `data`.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileInput {
    pub name: String,
    #[serde(default)]
    pub path: Option<String>,
    #[serde(default)]
    pub data: Option<String>,
    #[serde(default)]
    pub media_type: Option<String>,
}

/// What `inspect` learns about a path before it is attached.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FileFacts {
    pub path: String,
    pub name: String,
    pub size: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub media_type: Option<String>,
    /// Not a regular file (a folder, a socket) or unreadable: never attached.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub unreadable: bool,
    /// When `unreadable` is true, distinguishes a real directory (`Some(true)`,
    /// which local tabs may mention via `@path`) from a missing or unreadable
    /// non-directory file (`Some(false)`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_dir: Option<bool>,
}

/// The last segment of a name or path, by either separator.
fn base_name(name: &str) -> &str {
    name.rsplit(['/', '\\']).next().unwrap_or(name)
}

/// A name TerminalX uses for its own session and project files, in any letter case.
pub fn is_reserved(name: &str) -> bool {
    RESERVED.contains(&base_name(name).to_lowercase())
}

/// The name a file is stored under: its last path segment, never empty,
/// `.` or `..`, and with no control characters.
fn sanitized(name: &str) -> Result<String> {
    let base: String = base_name(name).chars().filter(|c| !c.is_control()).collect();
    let base = base.trim().to_string();
    ensure!(!base.is_empty() && base != "." && base != "..", "“{name}” is not a file name that can be attached.");
    Ok(base)
}

/// `name`, or `name (2).ext`, `name (3).ext`… when one call already used it.
/// Compared without case, as the Mac's file system does.
fn unique(name: &str, used: &mut HashSet<String>) -> String {
    let (stem, ext) = match name.rfind('.') {
        Some(dot) if dot > 0 => (&name[..dot], &name[dot..]),
        _ => (name, ""),
    };
    let mut candidate = name.to_string();
    let mut n = 2;
    while !used.insert(candidate.to_lowercase()) {
        candidate = format!("{stem} ({n}){ext}");
        n += 1;
    }
    candidate
}

fn media_type_of(path: &Path) -> Option<String> {
    crate::media_types::media_type(path).map(|m| m.mime.clone())
}

/// A session id names one folder under attachments/ and nothing else.
fn session_folder(session_id: &str) -> Result<PathBuf> {
    ensure!(
        !session_id.is_empty() && session_id != "." && session_id != ".." && !session_id.contains(['/', '\\', '\0']),
        "That is not a session."
    );
    let dir = store::attachments_dir(session_id)?;
    dir.canonical().with_context(|| format!("open the attachments folder {}", dir.display()))
}

/// The name a file sent from another computer is stored under (PRO-407),
/// checked as [`store`] checks it: its last segment, not a name TerminalX
/// uses for its own files.
pub fn admissible_name(name: &str) -> Result<String> {
    let name = sanitized(name)?;
    if is_reserved(&name) { return Err(reserved(&name)); }
    Ok(name)
}

/// One part of a file, read for an upload to another computer (PRO-407).
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FilePart {
    /// Base64 of at most [`READ_PART_BYTES`] bytes from the offset asked for.
    pub data: String,
    /// How many bytes `data` holds.
    pub bytes: u64,
    /// The whole file's size, as it is now.
    pub size: u64,
}

/// What one part read for an upload holds: 384 KiB, as one `session.attach` part takes.
pub const READ_PART_BYTES: u64 = 384 * 1024;

/// Root-confined part reader for Tauri IPC: only registered
/// workspace/attachment roots or explicitly OS-dropped files may be read.
/// Refused as [`store`] refuses it: not a regular file, or over [`MAX_ATTACHMENT_BYTES`].
pub fn read_part_confined(path: &str, offset: u64) -> Result<FilePart> {
    let name = sanitized(path)?;
    let (_, file) = crate::files::open_confined_read_in(Path::new(path), &crate::files::allowed_read_roots(), true, false)
        .with_context(|| format!("{name} can’t be read."))?;
    read_part_from_file(&name, file, offset)
}

fn read_part_from_file(name: &str, mut file: std::fs::File, offset: u64) -> Result<FilePart> {
    use std::io::{Read, Seek, SeekFrom};
    let meta = file.metadata().with_context(|| format!("{name} can’t be read."))?;
    ensure!(meta.is_file(), "{name} is not a file that can be attached.");
    if meta.len() > MAX_ATTACHMENT_BYTES { return Err(too_large(name)); }
    let mut bytes = Vec::new();
    if offset < meta.len() {
        file.seek(SeekFrom::Start(offset)).with_context(|| format!("{name} can’t be read."))?;
        file.take(READ_PART_BYTES).read_to_end(&mut bytes).with_context(|| format!("{name} can’t be read."))?;
    }
    use base64::Engine as _;
    Ok(FilePart { data: base64::engine::general_purpose::STANDARD.encode(&bytes), bytes: bytes.len() as u64, size: meta.len() })
}

/// Six lowercase base36 characters.
fn folder_name() -> String {
    const DIGITS: &[u8; 36] = b"0123456789abcdefghijklmnopqrstuvwxyz";
    let mut n = u128::from_le_bytes(*uuid::Uuid::new_v4().as_bytes());
    (0..6).map(|_| { let digit = DIGITS[(n % 36) as usize] as char; n /= 36; digit }).collect()
}

/// One new folder in `dir`, never one an earlier call made.
fn new_folder(dir: &Path) -> Result<PathBuf> {
    for _ in 0..64 {
        let folder = dir.join(folder_name());
        match std::fs::create_dir(&folder) {
            Ok(()) => return Ok(folder),
            Err(error) if error.kind() == ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(error).with_context(|| format!("create {}", folder.display())),
        }
    }
    bail!("Could not make a new attachments folder in {}.", dir.display())
}

/// Where one file's bytes come from, once it has passed the rules.
/// Keeping the already-opened `File` closes the symlink TOCTOU gap between
/// validation and copy.
enum Source {
    File(std::fs::File),
    Bytes(Vec<u8>),
}

fn too_large(name: &str) -> anyhow::Error {
    anyhow!("{name} is larger than {} MB. Files that large can’t be attached.", MAX_ATTACHMENT_BYTES / 1024 / 1024)
}

fn reserved(name: &str) -> anyhow::Error {
    anyhow!("{name} is a name TerminalX uses for session files. Rename it and attach it again.")
}

/// Check one file against the rules, and open its handle immediately (`O_NOFOLLOW`)
/// so a concurrent symlink swap cannot redirect the copy.
fn admit_input(file: &FileInput, allowed_roots: Option<&[PathBuf]>) -> Result<(String, Source, u64)> {
    let name = sanitized(&file.name)?;
    if is_reserved(&name) { return Err(reserved(&name)); }
    match (&file.path, &file.data) {
        (Some(path), None) => {
            let opened = if let Some(roots) = allowed_roots {
                crate::files::open_confined_read_in(Path::new(path), roots, true, false)
                    .with_context(|| format!("{name} can’t be read."))?
                    .1
            } else {
                let canonical = Path::new(path).canonical().with_context(|| format!("{name} can’t be read."))?;
                let parent = canonical.parent().ok_or_else(|| anyhow!("{name} can’t be read."))?;
                crate::workspace_file::open(parent, &canonical).with_context(|| format!("{name} can’t be read."))?
            };
            let meta = opened.metadata().with_context(|| format!("{name} can’t be read."))?;
            ensure!(meta.is_file(), "{name} is not a file that can be attached.");
            if meta.len() > MAX_ATTACHMENT_BYTES { return Err(too_large(&name)); }
            Ok((name, Source::File(opened), meta.len()))
        }
        (None, Some(data)) => {
            // Base64 is a third larger than the bytes: refuse before decoding.
            if (data.len() as u64 / 4) * 3 > MAX_ATTACHMENT_BYTES + 3 { return Err(too_large(&name)); }
            use base64::Engine as _;
            let bytes = base64::engine::general_purpose::STANDARD.decode(data.trim()).with_context(|| format!("{name} did not arrive whole."))?;
            if bytes.len() as u64 > MAX_ATTACHMENT_BYTES { return Err(too_large(&name)); }
            let size = bytes.len() as u64;
            Ok((name, Source::Bytes(bytes), size))
        }
        _ => bail!("{name}: give either a path or the file’s bytes, not both or neither."),
    }
}

/// Copy `files` into one new folder of the session's attachments folder.
/// All or nothing: one file refused refuses the call, and nothing is left.
pub fn store(session_id: &str, files: &[FileInput]) -> Result<Vec<FileRef>> {
    store_with_roots(session_id, files, None)
}

/// Root-confined variant of [`store`] for Tauri IPC: path-based inputs must live
/// inside registered workspace/attachment roots or explicitly OS-dropped files.
pub fn store_confined(session_id: &str, files: &[FileInput]) -> Result<Vec<FileRef>> {
    let roots = crate::files::allowed_read_roots();
    store_with_roots(session_id, files, Some(&roots))
}

#[cfg(test)]
pub fn store_in_roots(session_id: &str, files: &[FileInput], allowed_roots: &[PathBuf]) -> Result<Vec<FileRef>> {
    store_with_roots(session_id, files, Some(allowed_roots))
}

fn store_with_roots(session_id: &str, files: &[FileInput], allowed_roots: Option<&[PathBuf]>) -> Result<Vec<FileRef>> {
    use std::io::{Read, Write};
    ensure!(files.len() <= MAX_FILES_PER_MESSAGE, "At most {MAX_FILES_PER_MESSAGE} files go with one message.");
    if files.is_empty() { return Ok(Vec::new()); }
    let admitted = files.iter().map(|f| admit_input(f, allowed_roots)).collect::<Result<Vec<_>>>()?;
    let folder = new_folder(&session_folder(session_id)?)?;
    let written = (|| {
        let mut used = HashSet::new();
        let mut refs = Vec::with_capacity(admitted.len());
        for ((name, source, expected_size), input) in admitted.into_iter().zip(files) {
            let name = unique(&name, &mut used);
            let to = folder.join(&name);
            let actual_size = match source {
                Source::File(from) => {
                    let mut out = open_new_attachment_file(&to).with_context(|| format!("create {name}"))?;
                    let copied = std::io::copy(&mut from.take(MAX_ATTACHMENT_BYTES + 1), &mut out)
                        .with_context(|| format!("copy {name}"))?;
                    if copied > MAX_ATTACHMENT_BYTES {
                        return Err(too_large(&name));
                    }
                    copied
                }
                Source::Bytes(bytes) => {
                    let mut out = open_new_attachment_file(&to).with_context(|| format!("write {name}"))?;
                    out.write_all(&bytes).with_context(|| format!("write {name}"))?;
                    expected_size
                }
            };
            let media_type = input.media_type.clone().filter(|m| !m.is_empty()).or_else(|| media_type_of(&to));
            refs.push(FileRef { path: to.to_string_lossy().into_owned(), name, media_type, size: Some(actual_size) });
        }
        Ok(refs)
    })();
    if written.is_err() { let _ = std::fs::remove_dir_all(&folder); }
    written
}

fn open_new_attachment_file(to: &Path) -> std::io::Result<std::fs::File> {
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.custom_flags(libc::O_NOFOLLOW);
    }
    opts.open(to)
}

/// Size and media type of each path, in the order given. One bad path is
/// marked `unreadable`; it never fails the rest.
#[cfg(test)]
pub fn inspect(paths: &[String]) -> Vec<FileFacts> {
    inspect_with_roots(paths, None)
}

/// Root-confined variant of [`inspect`] for Tauri IPC: paths outside registered
/// workspace/attachment roots (and not explicitly OS-dropped) report `unreadable`.
pub fn inspect_confined(paths: &[String]) -> Vec<FileFacts> {
    let roots = crate::files::allowed_read_roots();
    inspect_with_roots(paths, Some(&roots))
}

fn inspect_with_roots(paths: &[String], allowed_roots: Option<&[PathBuf]>) -> Vec<FileFacts> {
    paths.iter().map(|path| {
        let staged = crate::files::resolve_staged_drop_path(Path::new(path));
        let effective_path = staged
            .as_ref()
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_else(|| path.clone());
        let p = Path::new(&effective_path);
        let name = base_name(&effective_path).to_string();
        let opened = match allowed_roots {
            Some(roots) => crate::files::open_confined_read_in(p, roots, true, false).ok().map(|(_, f)| f),
            None => std::fs::File::open(p).ok(),
        };
        let meta = opened.and_then(|f| f.metadata().ok()).filter(|meta| meta.is_file());
        let readable = meta.is_some();
        let media_type = if readable { media_type_of(p) } else { None };
        let is_dir = if readable {
            None
        } else {
            Some(std::fs::metadata(p).is_ok_and(|m| m.is_dir()))
        };
        FileFacts {
            path: effective_path,
            name,
            size: meta.as_ref().map_or(0, |meta| meta.len()),
            media_type,
            unreadable: !readable,
            is_dir,
        }
    }).collect()
}

/// The canonical folder every session's attachments are under.
fn attachments_root() -> Result<PathBuf> {
    let root = store::root()?.join("attachments");
    std::fs::create_dir_all(&root)?;
    Ok(root.canonical()?)
}

/// Write a copy of a stored attachment to `to`, which the person chose in a
/// save dialog (so it may replace a file there). `path` must be inside an
/// attachments folder.
pub fn save_copy(path: &str, to: &str) -> Result<()> {
    let root = attachments_root()?;
    let from = Path::new(path).canonical().with_context(|| format!("{} is no longer on this computer.", base_name(path)))?;
    ensure!(from.starts_with(&root), "Only an attached file can be saved from here.");
    let mut src = crate::workspace_file::open(&root, &from).with_context(|| format!("{} is no longer on this computer.", base_name(path)))?;
    ensure!(src.metadata()?.is_file(), "{} is not a file.", base_name(path));
    let mut dst = crate::files::open_export_destination(Path::new(to)).with_context(|| format!("save a copy to {to}"))?;
    std::io::copy(&mut src, &mut dst).with_context(|| format!("save a copy to {to}"))?;
    Ok(())
}

/// The stored files a message is about to carry, checked to be this
/// session's and still there. `images` count toward the limit too.
pub(crate) fn admit_refs(session_id: &str, files: &[FileRef], images: usize) -> Result<Vec<FileRef>> {
    if files.is_empty() { return Ok(Vec::new()); }
    ensure!(files.len() + images <= MAX_FILES_PER_MESSAGE, "At most {MAX_FILES_PER_MESSAGE} files go with one message.");
    let folder = session_folder(session_id)?;
    files.iter().map(|file| {
        let shown = if file.name.is_empty() { base_name(&file.path) } else { &file.name };
        let path = Path::new(&file.path).canonical().with_context(|| format!("{shown} is no longer in this session’s attachments."))?;
        ensure!(path.starts_with(&folder) && path != folder, "{shown} is not one of this session’s attachments.");
        let meta = std::fs::metadata(&path)?;
        ensure!(meta.is_file(), "{shown} is not a file.");
        if is_reserved(base_name(&path.to_string_lossy())) { return Err(reserved(shown)); }
        let name = if file.name.is_empty() { base_name(&path.to_string_lossy()).to_string() } else { file.name.clone() };
        let media_type = file.media_type.clone().or_else(|| media_type_of(&path));
        Ok(FileRef { path: path.to_string_lossy().into_owned(), name, media_type, size: Some(meta.len()) })
    }).collect()
}

/// The prompt the agent is handed: `text`, a blank line, then the block of
/// attached paths, one per line. With no text it is only the block.
pub fn with_block(text: &str, files: &[FileRef]) -> String {
    if files.is_empty() { return text.to_string(); }
    let mut out = String::new();
    if !text.trim().is_empty() {
        out.push_str(text.trim_end());
        out.push_str("\n\n");
    }
    out.push_str(BLOCK_HEADER);
    for file in files {
        out.push('\n');
        out.push_str(&file.path);
    }
    out
}

/// A prompt as the agent got it, split back into the text the person typed
/// and the files attached to it: the last block of [`with_block`]'s shape
/// (the header alone on its line, at the start, after a blank line, or after
/// nothing but the image labels a CLI puts in front of a prompt with no text,
/// then one absolute path per line up to a blank line or the end). Anything
/// after the block, such as context the app appended, stays in the text; the
/// image labels stay too, for whatever takes them off an image's prompt.
pub fn split_block(text: &str) -> (String, Vec<FileRef>) {
    let mut starts: Vec<usize> = text.match_indices(BLOCK_HEADER).map(|(at, _)| at).collect();
    starts.reverse();
    for at in starts {
        let before = &text[..at];
        let labels_only = only_image_labels(before);
        if !(before.is_empty() || before.ends_with("\n\n") || labels_only) { continue; }
        let after = &text[at + BLOCK_HEADER.len()..];
        let Some(after) = after.strip_prefix('\n') else { continue };
        let (block, rest) = match after.find("\n\n") {
            Some(end) => (&after[..end], &after[end + 2..]),
            None => (after.trim_end_matches('\n'), ""),
        };
        let paths: Vec<&str> = block.split('\n').collect();
        if paths.is_empty() || !paths.iter().all(|p| !p.is_empty() && Path::new(p).is_absolute()) { continue; }
        let files = paths.into_iter().map(|path| {
            let p = Path::new(path);
            FileRef {
                path: path.to_string(),
                name: base_name(path).to_string(),
                media_type: media_type_of(p),
                size: std::fs::metadata(p).ok().filter(|meta| meta.is_file()).map(|meta| meta.len()),
            }
        }).collect();
        let typed = if labels_only { before.trim_end() } else { before.strip_suffix("\n\n").unwrap_or(before) };
        let text = match (typed.is_empty(), rest.is_empty()) {
            (_, true) => typed.to_string(),
            (true, false) => rest.to_string(),
            (false, false) => format!("{typed}\n\n{rest}"),
        };
        return (text, files);
    }
    (text.to_string(), Vec::new())
}

/// Whether `text` is one or more of the labels Claude Code (`[Image #1]`) and
/// Codex (`[Image #1] `) record for pasted images, and nothing else.
fn only_image_labels(text: &str) -> bool {
    let mut rest = text.trim_start();
    let mut labels = 0;
    while let Some(after) = rest.strip_prefix("[Image #") {
        let digits = after.bytes().take_while(u8::is_ascii_digit).count();
        let Some(after) = after[digits..].strip_prefix(']').filter(|_| digits > 0) else { return false };
        labels += 1;
        rest = after.trim_start();
    }
    labels > 0 && rest.is_empty()
}

#[cfg(test)]
mod tests {
    use crate::paths::Canonical;
    use super::*;
    use base64::Engine as _;

    fn bytes(name: &str, data: &[u8]) -> FileInput {
        FileInput { name: name.into(), path: None, data: Some(base64::engine::general_purpose::STANDARD.encode(data)), media_type: None }
    }

    fn at(name: &str, path: &Path) -> FileInput {
        FileInput { name: name.into(), path: Some(path.to_string_lossy().into_owned()), data: None, media_type: None }
    }

    fn folder_of(file: &FileRef) -> PathBuf {
        Path::new(&file.path).parent().unwrap().to_path_buf()
    }

    #[test]
    fn a_path_and_base64_bytes_are_stored_in_one_new_folder() {
        let _home = store::temp_home();
        let outside = tempfile::tempdir().unwrap();
        let picked = outside.path().join("pr-template.md");
        std::fs::write(&picked, "# Summary\n").unwrap();

        let stored = store("s1", &[at("pr-template.md", &picked), bytes("notes.txt", b"pasted")]).unwrap();

        assert_eq!(stored.len(), 2);
        let folder = folder_of(&stored[0]);
        assert_eq!(folder_of(&stored[1]), folder, "one call, one folder");
        assert_eq!(folder.parent().unwrap(), store::attachments_dir("s1").unwrap().canonical().unwrap());
        let leaf = folder.file_name().unwrap().to_str().unwrap();
        assert_eq!(leaf.len(), 6);
        assert!(leaf.chars().all(|c| c.is_ascii_digit() || c.is_ascii_lowercase()), "{leaf}");
        assert_eq!(stored[0].name, "pr-template.md");
        assert_eq!(std::fs::read_to_string(&stored[0].path).unwrap(), "# Summary\n");
        assert_eq!(stored[0].size, Some(10));
        assert_eq!(std::fs::read(&stored[1].path).unwrap(), b"pasted");
        assert_eq!(stored[1].size, Some(6));
        assert!(Path::new(&stored[0].path).is_absolute());

        let again = store("s1", &[bytes("notes.txt", b"later")]).unwrap();
        assert_ne!(folder_of(&again[0]), folder, "each call makes a new folder");
        assert_eq!(std::fs::read(&stored[1].path).unwrap(), b"pasted", "an earlier file is never replaced");
    }

    #[test]
    fn a_name_is_its_last_segment_and_a_repeat_gets_a_number() {
        let _home = store::temp_home();
        let stored = store("s1", &[bytes("../../etc/report.csv", b"a"), bytes("C:\\Users\\x\\report.csv", b"b"), bytes("REPORT.csv", b"c"), bytes("README", b"d"), bytes("README", b"e")]).unwrap();
        let names: Vec<_> = stored.iter().map(|f| f.name.as_str()).collect();
        assert_eq!(names, ["report.csv", "report (2).csv", "REPORT (3).csv", "README", "README (2)"]);
        let folder = folder_of(&stored[0]);
        assert!(stored.iter().all(|f| folder_of(f) == folder), "nothing escapes the new folder");
        assert_eq!(stored[0].media_type, media_type_of(Path::new("report.csv")), "the media type is the extension's");

        for bad in ["", "..", ".", "dir/", "  "] {
            assert!(store("s1", &[bytes(bad, b"x")]).is_err(), "{bad:?} is refused");
        }
    }

    #[test]
    fn a_reserved_name_is_refused_in_any_case() {
        let _home = store::temp_home();
        for name in ["terminalx.json", "TerminalX.JSON", "nested/terminalx-root-mirror.lock", "TERMINALX-CLAUDE-USAGE.json"] {
            let error = store("s1", &[bytes("fine.txt", b"ok"), bytes(name, b"{}")]).unwrap_err().to_string();
            assert!(error.contains("a name TerminalX uses"), "{name}: {error}");
        }
        assert!(!is_reserved("terminalx.copy.json"));
        let left: Vec<_> = std::fs::read_dir(store::attachments_dir("s1").unwrap()).unwrap().collect();
        assert!(left.is_empty(), "a refused call leaves no folder behind");
    }

    #[test]
    fn an_eleventh_file_is_refused() {
        let _home = store::temp_home();
        let ten: Vec<_> = (0..10).map(|i| bytes(&format!("f{i}.txt"), b"x")).collect();
        assert_eq!(store("s1", &ten).unwrap().len(), 10);
        let eleven: Vec<_> = (0..11).map(|i| bytes(&format!("f{i}.txt"), b"x")).collect();
        assert!(store("s1", &eleven).unwrap_err().to_string().contains("At most 10 files"));
    }

    #[test]
    fn an_oversized_file_is_refused_by_name() {
        let _home = store::temp_home();
        let outside = tempfile::tempdir().unwrap();
        let big = outside.path().join("dump.bin");
        let file = std::fs::File::create(&big).unwrap();
        file.set_len(MAX_ATTACHMENT_BYTES + 1).unwrap();
        let error = store("s1", &[at("dump.bin", &big)]).unwrap_err().to_string();
        assert!(error.contains("dump.bin") && error.contains("25 MB"), "{error}");

        let exactly = outside.path().join("edge.bin");
        std::fs::File::create(&exactly).unwrap().set_len(MAX_ATTACHMENT_BYTES).unwrap();
        assert_eq!(store("s1", &[at("edge.bin", &exactly)]).unwrap()[0].size, Some(MAX_ATTACHMENT_BYTES));

        let encoded = bytes("big.bin", &vec![0u8; MAX_ATTACHMENT_BYTES as usize + 1]);
        assert!(store("s1", &[encoded]).unwrap_err().to_string().contains("big.bin"));
    }

    #[test]
    fn a_path_must_be_a_regular_file_and_exactly_one_source_is_given() {
        let _home = store::temp_home();
        let outside = tempfile::tempdir().unwrap();
        assert!(store("s1", &[at("folder", outside.path())]).is_err());
        assert!(store("s1", &[at("gone.txt", &outside.path().join("gone.txt"))]).is_err());
        let both = FileInput { name: "x.txt".into(), path: Some("/tmp/x".into()), data: Some("eA==".into()), media_type: None };
        assert!(store("s1", &[both]).is_err());
        let neither = FileInput { name: "x.txt".into(), path: None, data: None, media_type: None };
        assert!(store("s1", &[neither]).is_err());
        assert!(store("../escape", &[bytes("x.txt", b"x")]).is_err());
    }

    #[test]
    fn inspect_reports_each_path_in_order_without_failing_the_rest() {
        let dir = tempfile::tempdir().unwrap();
        let pdf = dir.path().join("spec.pdf");
        std::fs::write(&pdf, b"%PDF-1.7").unwrap();
        let paths = vec![pdf.to_string_lossy().into_owned(), dir.path().to_string_lossy().into_owned(), dir.path().join("missing.txt").to_string_lossy().into_owned()];
        let facts = inspect(&paths);
        assert_eq!(facts.len(), 3);
        assert_eq!((facts[0].name.as_str(), facts[0].size, facts[0].unreadable), ("spec.pdf", 8, false));
        assert_eq!(facts[0].media_type, media_type_of(&pdf));
        assert!(facts[1].unreadable, "a folder is never attached");
        assert_eq!(facts[1].is_dir, Some(true), "a folder reports is_dir = Some(true)");
        assert!(facts[2].unreadable);
        assert_eq!(facts[2].is_dir, Some(false), "a missing file reports is_dir = Some(false)");
        assert_eq!(facts[2].path, paths[2]);
        let json = serde_json::to_value(&facts[0]).unwrap();
        assert!(json.get("unreadable").is_none() && json.get("isDir").is_none() && json["size"] == 8);
    }

    #[test]
    fn ephemeral_macos_screenshot_drop_is_staged_before_temp_file_disappears() {
        let _home = store::temp_home();
        let tmp = tempfile::tempdir().unwrap();
        let drop_dir = tmp.path().join("TemporaryItems").join("NSIRD_screencaptureui_ZlPDCk");
        std::fs::create_dir_all(&drop_dir).unwrap();
        let shot = drop_dir.join("Screenshot 2026-12-07 at 2.46.11 PM.png");
        let png_bytes = b"\x89PNG\r\n\x1a\nfake-png-bytes";
        std::fs::write(&shot, png_bytes).unwrap();

        // Simulate WindowEvent::DragDrop::Drop staging before macOS deletes the temp file.
        crate::files::allow_explicit_paths(std::slice::from_ref(&shot));
        std::fs::remove_file(&shot).unwrap();
        assert!(!shot.exists(), "original ephemeral screenshot path is gone");

        let facts = inspect_confined(&[shot.to_string_lossy().into_owned()]);
        assert_eq!(facts.len(), 1);
        assert!(!facts[0].unreadable, "staged screenshot drop must remain readable after OS removes temp file");
        assert_eq!(facts[0].media_type.as_deref(), Some("image/png"));
        assert_eq!(facts[0].size, png_bytes.len() as u64);
        assert_ne!(facts[0].path, shot.to_string_lossy());
        assert_eq!(std::fs::read(&facts[0].path).unwrap(), png_bytes);
    }

    #[test]
    fn a_copy_is_saved_only_from_an_attachments_folder() {
        let _home = store::temp_home();
        let stored = store("s1", &[bytes("log.txt", b"line")]).unwrap();
        let out = tempfile::tempdir().unwrap();
        let to = out.path().join("saved.txt");
        std::fs::write(&to, "old").unwrap();
        save_copy(&stored[0].path, &to.to_string_lossy()).unwrap();
        assert_eq!(std::fs::read_to_string(&to).unwrap(), "line", "the chosen file is replaced");

        let elsewhere = out.path().join("secret.txt");
        std::fs::write(&elsewhere, "no").unwrap();
        assert!(save_copy(&elsewhere.to_string_lossy(), &out.path().join("x").to_string_lossy()).is_err());
        let sneaky = format!("{}/../../../{}", folder_of(&stored[0]).display(), elsewhere.display());
        assert!(save_copy(&sneaky, &out.path().join("y").to_string_lossy()).is_err());
    }

    #[test]
    fn a_message_may_only_carry_its_own_sessions_files() {
        let _home = store::temp_home();
        let mine = store("s1", &[bytes("a.md", b"a")]).unwrap();
        let theirs = store("s2", &[bytes("b.md", b"b")]).unwrap();
        assert_eq!(admit_refs("s1", &mine, 0).unwrap()[0].path, mine[0].path);
        assert!(admit_refs("s1", &theirs, 0).unwrap_err().to_string().contains("not one of this session’s attachments"));

        let outside = tempfile::tempdir().unwrap();
        let loose = outside.path().join("a.md");
        std::fs::write(&loose, "a").unwrap();
        let loose = FileRef { path: loose.to_string_lossy().into_owned(), name: "a.md".into(), media_type: None, size: None };
        assert!(admit_refs("s1", &[loose], 0).is_err());
        let climbing = FileRef { path: format!("{}/../../s2/{}", folder_of(&mine[0]).display(), Path::new(&theirs[0].path).strip_prefix(store::attachments_dir("s2").unwrap().canonical().unwrap()).unwrap().display()), ..mine[0].clone() };
        assert!(admit_refs("s1", &[climbing], 0).is_err(), "a path that climbs out is judged where it lands");
        std::fs::remove_file(&mine[0].path).unwrap();
        assert!(admit_refs("s1", &mine, 0).is_err(), "a file that is gone is refused");

        let ten = store("s1", &(0..10).map(|i| bytes(&format!("{i}.txt"), b"x")).collect::<Vec<_>>()).unwrap();
        assert!(admit_refs("s1", &ten, 1).unwrap_err().to_string().contains("At most 10"), "images count toward the ten");
    }

    #[cfg(unix)]
    #[test]
    fn the_block_follows_the_text_and_comes_off_again() {
        let file = |path: &str| FileRef { path: path.into(), name: base_name(path).into(), media_type: None, size: None };
        let files = [file("/h/attachments/s/k3f9qa/pr-template.md"), file("/h/attachments/s/k3f9qa/notes (2).txt")];
        let agent = with_block("Review this", &files);
        assert_eq!(agent, "Review this\n\nAttached files:\n/h/attachments/s/k3f9qa/pr-template.md\n/h/attachments/s/k3f9qa/notes (2).txt");
        assert_eq!(with_block("", &files), "Attached files:\n/h/attachments/s/k3f9qa/pr-template.md\n/h/attachments/s/k3f9qa/notes (2).txt");
        assert_eq!(with_block("plain", &[]), "plain");

        let (text, back) = split_block(&agent);
        assert_eq!(text, "Review this");
        assert_eq!(back.iter().map(|f| (f.path.as_str(), f.name.as_str())).collect::<Vec<_>>(),
            [("/h/attachments/s/k3f9qa/pr-template.md", "pr-template.md"), ("/h/attachments/s/k3f9qa/notes (2).txt", "notes (2).txt")]);
        assert_eq!(split_block(&with_block("", &files)).0, "");
        // Context the app appends after the block stays with the text.
        let (text, back) = split_block(&format!("{agent}\n\nThe user reverted a.txt."));
        assert_eq!((text.as_str(), back.len()), ("Review this\n\nThe user reverted a.txt.", 2));
        // An image sent with the files and no text: the CLI puts its label in
        // front of the block (Claude Code with no space, Codex with one).
        let block = with_block("", &files);
        for recorded in [format!("[Image #1]{block}"), format!("[Image #1] {block}"), format!("[Image #2] [Image #3] {block}")] {
            let (text, back) = split_block(&recorded);
            assert_eq!((text.as_str(), back.len()), (recorded[..recorded.find(BLOCK_HEADER).unwrap()].trim_end(), 2), "{recorded:?}");
        }
        // The person's own words are left alone.
        for typed in ["Attached files: none", "see\nAttached files:\n/a", "Attached files:\nnot a path", "Attached files:\n", "[Image #]Attached files:\n/a", "[Image #1] see Attached files:\n/a"] {
            assert_eq!(split_block(typed), (typed.to_string(), Vec::new()), "{typed:?}");
        }
    }

    #[test]
    fn a_cli_transcript_gives_back_the_typed_text_and_the_files() {
        use crate::events::Payload;
        let _home = store::temp_home();
        let stored = store("s1", &[bytes("pr-template.md", b"# Summary\n")]).unwrap();
        let prompt = with_block("Use this template", &stored);
        let content = serde_json::to_string(&prompt).unwrap();
        let claude = format!(r#"{{"parentUuid":null,"isSidechain":false,"type":"user","uuid":"u-1","userType":"external","cwd":"/w","sessionId":"s","origin":{{"kind":"human"}},"message":{{"role":"user","content":{content}}}}}"#);
        let codex = format!(r#"{{"type":"event_msg","payload":{{"type":"item_completed","item":{{"type":"UserMessage","id":"user-1","content":[{{"type":"text","text":{content},"text_elements":[]}}]}}}}}}"#);
        for (cli, decoded) in [
            ("claude", { let mut out = Vec::new(); crate::harness::claude::transcript::decode_line(&claude, &HashSet::new(), &mut out); out }),
            ("codex", { let mut out = Vec::new(); crate::harness::codex::rollout::decode_line(&codex, &HashSet::new(), &mut out); out }),
        ] {
            let Some(Payload::UserMessage { text, files, .. }) = decoded.into_iter().find(|p| matches!(p, Payload::UserMessage { .. })) else { panic!("{cli}: no prompt") };
            assert_eq!(text, "Use this template", "{cli}");
            assert_eq!(files.len(), 1, "{cli}");
            assert_eq!((files[0].path.as_str(), files[0].name.as_str(), files[0].size), (stored[0].path.as_str(), "pr-template.md", Some(10)), "{cli}");
        }
    }

    #[test]
    fn confined_attachment_store_rejects_outside_paths_and_symlinks() {
        let _home = store::temp_home();
        let workspace = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let ws_root = workspace.path().canonical().unwrap();
        let allowed_file = workspace.path().join("notes.txt");
        let secret_file = outside.path().join("id_rsa");
        std::fs::write(&allowed_file, b"hello").unwrap();
        std::fs::write(&secret_file, b"PRIVATE KEY").unwrap();

        let stored = store_in_roots("s1", &[at("notes.txt", &allowed_file)], std::slice::from_ref(&ws_root)).unwrap();
        assert_eq!(stored.len(), 1);
        assert_eq!(std::fs::read(&stored[0].path).unwrap(), b"hello");

        assert!(store_in_roots("s1", &[at("id_rsa", &secret_file)], std::slice::from_ref(&ws_root)).is_err());

        #[cfg(unix)]
        {
            let link = workspace.path().join("escape.txt");
            std::os::unix::fs::symlink(&secret_file, &link).unwrap();
            assert!(store_in_roots("s1", &[at("escape.txt", &link)], &[ws_root]).is_err());
        }

        // save_copy refuses writing into TERMINALX_HOME.
        let internal = store::root().unwrap().join("settings.json");
        assert!(save_copy(&stored[0].path, &internal.to_string_lossy()).is_err());
        let approvals = store::root().unwrap().join("custom-agent-trust.json");
        assert!(save_copy(&stored[0].path, &approvals.to_string_lossy()).is_err());
    }
}
