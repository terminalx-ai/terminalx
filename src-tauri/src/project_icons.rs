//! Repository favicon detection and phone-safe project icon encoding (PRO-185).

use std::io::Read;
use std::path::{Path, PathBuf};

use anyhow::Result;
use base64::Engine as _;
use serde::Serialize;

const MAX_FAVICON_BYTES: u64 = 512 * 1024;
const MAX_PHONE_LOGO_BYTES: u64 = 64 * 1024;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DetectedFavicon {
    pub relative_path: String,
    pub path: String,
    pub mime_type: String,
    pub data_url: String,
}

/// Candidate repository-relative favicon paths, in priority order.
const CANDIDATE_DIRS_AND_STEMS: &[(&str, &str)] = &[
    ("public", "favicon"),
    ("public", "icon"),
    ("app", "icon"),
    ("app", "favicon"),
    ("src/app", "icon"),
    ("src/app", "favicon"),
    ("static", "favicon"),
    ("assets", "favicon"),
    ("assets", "icon"),
    ("", "favicon"),
];

const CANDIDATE_EXTS: &[&str] = &["svg", "png", "ico", "webp", "jpg", "jpeg", "gif"];

const EXTRA_CANDIDATES: &[&str] = &[
    "public/apple-touch-icon.png",
    "src-tauri/icons/icon.png",
    "src-tauri/icons/32x32.png",
];

pub fn mime_for_ext(ext: &str) -> Option<&'static str> {
    match ext {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "webp" => Some("image/webp"),
        "gif" => Some("image/gif"),
        "ico" => Some("image/x-icon"),
        "svg" => Some("image/svg+xml"),
        _ => None,
    }
}

/// Reject active SVG content (scripts, inline event handlers, foreignObject, javascript: URIs).
pub fn is_safe_svg(bytes: &[u8]) -> bool {
    let Ok(text) = std::str::from_utf8(bytes) else {
        return false;
    };
    let lower = text.to_ascii_lowercase();
    if !lower.contains("<svg") {
        return false;
    }
    if lower.contains("<script")
        || lower.contains("javascript:")
        || lower.contains("<foreignobject")
        || lower.contains("data:text/html")
    {
        return false;
    }
    // Reject inline on* event handler attributes such as onload=, onclick=, onerror=.
    let bytes_lower = lower.as_bytes();
    for i in 0..bytes_lower.len().saturating_sub(4) {
        if (bytes_lower[i].is_ascii_whitespace() || bytes_lower[i] == b'<')
            && bytes_lower[i + 1] == b'o'
            && bytes_lower[i + 2] == b'n'
            && bytes_lower[i + 3].is_ascii_alphabetic()
        {
            let rest = &lower[i + 3..];
            let name_len = rest.bytes().take_while(|b| b.is_ascii_alphabetic()).count();
            let after = rest[name_len..].trim_start();
            if after.starts_with('=') {
                return false;
            }
        }
    }
    true
}

fn candidate_list() -> Vec<String> {
    let mut out = Vec::new();
    for (dir, stem) in CANDIDATE_DIRS_AND_STEMS {
        for ext in CANDIDATE_EXTS {
            if dir.is_empty() {
                out.push(format!("{stem}.{ext}"));
            } else {
                out.push(format!("{dir}/{stem}.{ext}"));
            }
        }
    }
    for extra in EXTRA_CANDIDATES {
        out.push((*extra).to_string());
    }
    out
}

/// Detect favicons inside `project_root`. Symlinks escaping `project_root`,
/// non-regular files, oversized files, and unsafe SVGs are skipped.
pub fn detect_favicons(project_root: &Path) -> Result<Vec<DetectedFavicon>> {
    let canonical_root = crate::paths::canonicalize(project_root)?;
    let mut found = Vec::new();
    let mut seen = std::collections::HashSet::<PathBuf>::new();

    for rel in candidate_list() {
        let candidate = canonical_root.join(&rel);
        let Ok(canonical) = crate::paths::canonicalize(&candidate) else {
            continue;
        };
        if !canonical.starts_with(&canonical_root) || !seen.insert(canonical.clone()) {
            continue;
        }
        let Some(ext) = canonical
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.to_ascii_lowercase())
        else {
            continue;
        };
        let Some(mime) = mime_for_ext(&ext) else {
            continue;
        };
        let Ok(mut file) = crate::workspace_file::open(&canonical_root, &canonical) else {
            continue;
        };
        let Ok(meta) = file.metadata() else {
            continue;
        };
        if !meta.is_file() || meta.len() == 0 || meta.len() > MAX_FAVICON_BYTES {
            continue;
        }
        let mut bytes = Vec::with_capacity(meta.len() as usize);
        if file.by_ref().take(MAX_FAVICON_BYTES + 1).read_to_end(&mut bytes).is_err() {
            continue;
        }
        if bytes.is_empty() || bytes.len() as u64 > MAX_FAVICON_BYTES {
            continue;
        }
        if ext == "svg" && !is_safe_svg(&bytes) {
            continue;
        }
        let encoded = base64::engine::general_purpose::STANDARD.encode(&bytes);
        found.push(DetectedFavicon {
            relative_path: rel,
            path: canonical.to_string_lossy().into_owned(),
            mime_type: mime.to_string(),
            data_url: format!("data:{mime};base64,{encoded}"),
        });
    }

    Ok(found)
}

/// Encode a stored project logo as a small data URL for paired phones,
/// keeping local filesystem paths off the wire.
pub fn logo_data_url_for_phone(logo_path: &Path) -> Option<String> {
    let ext = logo_path
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())?;
    let mime = mime_for_ext(&ext)?;
    let meta = std::fs::metadata(logo_path).ok()?;
    if !meta.is_file() || meta.len() == 0 || meta.len() > MAX_PHONE_LOGO_BYTES {
        return None;
    }
    let bytes = std::fs::read(logo_path).ok()?;
    if bytes.is_empty() || bytes.len() as u64 > MAX_PHONE_LOGO_BYTES {
        return None;
    }
    if ext == "svg" && !is_safe_svg(&bytes) {
        return None;
    }
    let encoded = base64::engine::general_purpose::STANDARD.encode(&bytes);
    Some(format!("data:{mime};base64,{encoded}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    const TINY_PNG: &[u8] = &[
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
    ];
    const SAFE_SVG: &[u8] = br#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6"/></svg>"#;
    const UNSAFE_SVG: &[u8] = br#"<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><script>evil()</script></svg>"#;

    #[test]
    fn detects_favicons_in_standard_locations_in_priority_order() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        std::fs::create_dir_all(root.join("public")).unwrap();
        std::fs::create_dir_all(root.join("app")).unwrap();
        std::fs::create_dir_all(root.join("src/app")).unwrap();

        std::fs::write(root.join("public/favicon.png"), TINY_PNG).unwrap();
        std::fs::write(root.join("app/icon.svg"), SAFE_SVG).unwrap();
        std::fs::write(root.join("src/app/favicon.ico"), b"\x00\x00\x01\x00").unwrap();
        std::fs::write(root.join("favicon.ico"), b"\x00\x00\x01\x00").unwrap();

        let detected = detect_favicons(root).unwrap();
        let rels: Vec<&str> = detected.iter().map(|f| f.relative_path.as_str()).collect();
        assert_eq!(rels, vec!["public/favicon.png", "app/icon.svg", "src/app/favicon.ico", "favicon.ico"]);
        assert_eq!(detected[0].mime_type, "image/png");
        assert!(detected[0].data_url.starts_with("data:image/png;base64,"));
        assert_eq!(detected[1].mime_type, "image/svg+xml");
        assert!(detected[1].data_url.starts_with("data:image/svg+xml;base64,"));
    }

    #[test]
    fn skips_unsafe_svgs_empty_files_and_symlinks_outside_repo() {
        let dir = tempfile::tempdir().unwrap();
        let repo = dir.path().join("repo");
        let outside = dir.path().join("secret.png");
        std::fs::create_dir_all(repo.join("public")).unwrap();
        std::fs::write(&outside, TINY_PNG).unwrap();
        std::fs::write(repo.join("public/favicon.svg"), UNSAFE_SVG).unwrap();
        std::fs::write(repo.join("public/icon.png"), b"").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(&outside, repo.join("public/favicon.png")).unwrap();

        let detected = detect_favicons(&repo).unwrap();
        assert!(detected.is_empty(), "expected unsafe/empty/escaped favicons to be skipped: {detected:?}");
    }

    #[test]
    fn encodes_small_logos_for_phone_and_skips_oversized_ones() {
        let dir = tempfile::tempdir().unwrap();
        let small = dir.path().join("small.png");
        let large = dir.path().join("large.png");
        std::fs::write(&small, TINY_PNG).unwrap();
        std::fs::write(&large, vec![0u8; (MAX_PHONE_LOGO_BYTES + 10) as usize]).unwrap();

        let encoded = logo_data_url_for_phone(&small).unwrap();
        assert!(encoded.starts_with("data:image/png;base64,"));
        assert!(logo_data_url_for_phone(&large).is_none());
    }
}
