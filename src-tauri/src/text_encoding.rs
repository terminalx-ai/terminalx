//! Text files that are not UTF-8, for the file editor: what they are encoded in, and the way back.
//!
//! A file is only given to the editor when its text turns back into exactly the bytes it was read from. So a save
//! changes what was typed and nothing else, even where the encoding was guessed.

use anyhow::Result;
use encoding_rs::{EncoderResult, Encoding};

const UTF_16LE: &str = "UTF-16LE";
const UTF_16BE: &str = "UTF-16BE";
/// Asked for by a person who wants the file in UTF-8 from now on.
pub const UTF_8: &str = "UTF-8";
/// The window offers UTF-8 when a refused save says this (`src/lib/workspaceFiles.ts`).
const CANNOT_HOLD: &str = "cannot be written in this file's encoding";

#[derive(Debug, PartialEq, Eq)]
pub struct Decoded {
    /// With the byte order mark as its first character, where the file has one.
    pub text: String,
    pub encoding: &'static str,
}

/// Enough non-ASCII bytes for `chardetng` to identify an encoding without scanning a 50 MB file whole.
const DETECT_SAMPLE: usize = 64 * 1024;
/// Bound per-iteration encoder growth so large files do not upfront-reserve 2x-4x their length.
const ENCODE_RESERVE_STEP: usize = 1024 * 1024;

/// The text of `bytes` that are not UTF-8. None when they are not text, or would not come back the same.
pub fn decode(bytes: &[u8]) -> Option<Decoded> {
    if let Some(encoding) = utf16_of(bytes) {
        let text = utf16_text(bytes, encoding)?;
        // Valid even-length UTF-16 without lone surrogates round-trips bijectively to its bytes.
        return (!text.contains('\0')).then_some(Decoded { text, encoding });
    }
    if damaged_utf8(bytes) {
        return None;
    }
    let first_non_ascii = bytes.iter().position(|&b| b >= 0x80)?;
    let start = first_non_ascii.saturating_sub(256);
    let end = (start + DETECT_SAMPLE).min(bytes.len());
    let mut detector = chardetng::EncodingDetector::new(chardetng::Iso2022JpDetection::Deny);
    detector.feed(&bytes[start..end], true);
    let encoding = detector.guess(None, chardetng::Utf8Detection::Deny);
    if encoding.name() == "x-user-defined" {
        return None;
    }
    let text = encoding.decode_without_bom_handling_and_without_replacement(bytes)?.into_owned();
    let decoded = Decoded { text, encoding: encoding.name() };
    let same = !decoded.text.contains('\0') && encode(&decoded.text, decoded.encoding).is_ok_and(|back| back == bytes);
    same.then_some(decoded)
}

/// Whether this is UTF-8 with some bytes that are not. Any single-byte encoding would take it, with wrong letters.
/// Text in another encoding has a UTF-8 letter by chance only, and many more bytes that are none.
fn damaged_utf8(bytes: &[u8]) -> bool {
    let (mut letters, mut broken) = (0usize, 0usize);
    for chunk in bytes.utf8_chunks() {
        letters += chunk.valid().chars().filter(|c| !c.is_ascii()).count();
        broken += usize::from(!chunk.invalid().is_empty());
    }
    letters > 0 && letters >= broken
}

/// Whether `bytes` are text in `encoding`, and come back the same from it.
pub fn holds(bytes: &[u8], encoding: &str) -> bool {
    match encoding {
        // Any two bytes are a UTF-16 character, so only the mark tells; validate without allocating a String.
        UTF_16LE | UTF_16BE => {
            if utf16_of(bytes) != Some(encoding) {
                return false;
            }
            let (pairs, []) = bytes.as_chunks::<2>() else { return false };
            let units = pairs.iter().map(|pair| if encoding == UTF_16LE { u16::from_le_bytes(*pair) } else { u16::from_be_bytes(*pair) });
            char::decode_utf16(units).all(|ch| ch.is_ok_and(|c| c != '\0'))
        }
        _ => {
            let Some(known) = Encoding::for_label(encoding.as_bytes()).filter(|e| e.output_encoding() == *e && e.name() != "x-user-defined") else {
                return false;
            };
            known
                .decode_without_bom_handling_and_without_replacement(bytes)
                .is_some_and(|text| !text.contains('\0') && encode(&text, encoding).is_ok_and(|back| back == bytes))
        }
    }
}

/// `text` in `encoding`, or an error that names the first character it has no place for.
pub fn encode(text: &str, encoding: &str) -> Result<Vec<u8>> {
    match encoding {
        UTF_16LE => {
            let mut out = Vec::with_capacity(text.len().saturating_mul(2));
            for unit in text.encode_utf16() {
                out.extend_from_slice(&unit.to_le_bytes());
            }
            return Ok(out);
        }
        UTF_16BE => {
            let mut out = Vec::with_capacity(text.len().saturating_mul(2));
            for unit in text.encode_utf16() {
                out.extend_from_slice(&unit.to_be_bytes());
            }
            return Ok(out);
        }
        _ => {}
    }
    let known = Encoding::for_label(encoding.as_bytes()).filter(|e| e.output_encoding() == *e && e.name() != "x-user-defined");
    let known = known.ok_or_else(|| anyhow::anyhow!("TerminalX cannot write the encoding {encoding}."))?;
    let mut encoder = known.new_encoder();
    let mut out = Vec::with_capacity(text.len());
    let mut rest = text;
    loop {
        let room = encoder
            .max_buffer_length_from_utf8_without_replacement(rest.len())
            .unwrap_or(rest.len())
            .clamp(16, ENCODE_RESERVE_STEP);
        out.reserve(room);
        let (result, read) = encoder.encode_from_utf8_to_vec_without_replacement(rest, &mut out, true);
        rest = &rest[read..];
        match result {
            EncoderResult::InputEmpty => return Ok(out),
            EncoderResult::OutputFull => {}
            EncoderResult::Unmappable(character) => anyhow::bail!("“{character}” {CANNOT_HOLD}, {}, so it was not saved.", known.name()),
        }
    }
}

/// UTF-16 is told by its byte order mark. The little-endian one also begins UTF-32, which has two more zeros.
fn utf16_of(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(&[0xFF, 0xFE]) && !bytes.starts_with(&[0xFF, 0xFE, 0, 0]) {
        Some(UTF_16LE)
    } else if bytes.starts_with(&[0xFE, 0xFF]) {
        Some(UTF_16BE)
    } else {
        None
    }
}

/// Whether zero bytes in the file are part of its text.
pub fn is_utf16(bytes: &[u8]) -> bool {
    utf16_of(bytes).is_some()
}

fn utf16_text(bytes: &[u8], encoding: &str) -> Option<String> {
    let (pairs, []) = bytes.as_chunks::<2>() else { return None };
    let units = pairs.iter().map(|pair| if encoding == UTF_16LE { u16::from_le_bytes(*pair) } else { u16::from_be_bytes(*pair) });
    let mut out = String::with_capacity(bytes.len());
    for ch in char::decode_utf16(units) {
        out.push(ch.ok()?);
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn there_and_back(bytes: &[u8]) -> Decoded {
        let decoded = decode(bytes).expect("text");
        assert_eq!(encode(&decoded.text, decoded.encoding).unwrap(), bytes);
        assert!(holds(bytes, decoded.encoding));
        decoded
    }

    #[test]
    fn a_western_file_is_read_with_its_letters_and_comes_back_byte_for_byte() {
        let bytes = b"name;city\r\nJos\xE9;M\xE1laga prefers caf\xE9\r\nBj\xF6rn;Malm\xF6 cr\xE8me br\xFBl\xE9e\r\n";
        let decoded = there_and_back(bytes);
        assert_eq!(decoded.encoding, "windows-1252");
        assert!(decoded.text.contains("José;Málaga prefers café"), "{}", decoded.text);
        assert!(decoded.text.contains("\r\n"));
    }

    #[test]
    fn japanese_chinese_and_russian_files_are_told_apart() {
        let japanese = "これは日本語のテキストです。ファイルを保存します。ありがとうございます。\n";
        let chinese = "这是一个中文文本文件，用来测试编码的检测。谢谢你的帮助。\n";
        let russian = "Это обычный русский текст, который нужно сохранить без ошибок.\n";
        for (text, label) in [(japanese, "Shift_JIS"), (japanese, "EUC-JP"), (chinese, "GBK"), (russian, "windows-1251"), (russian, "KOI8-U")] {
            let decoded = there_and_back(&encode(text, label).unwrap());
            assert_eq!((decoded.text.as_str(), decoded.encoding), (text, label));
        }
    }

    #[test]
    fn utf_16_keeps_its_byte_order_and_its_mark() {
        for (label, first) in [(UTF_16LE, [0xFF, 0xFE]), (UTF_16BE, [0xFE, 0xFF])] {
            let bytes = encode("\u{FEFF}Größe 😀\r\n", label).unwrap();
            assert_eq!(bytes[..2], first);
            assert!(is_utf16(&bytes));
            assert_eq!(there_and_back(&bytes), Decoded { text: "\u{FEFF}Größe 😀\r\n".into(), encoding: label });
        }
    }

    #[test]
    fn a_damaged_utf_8_file_is_not_taken_for_another_encoding() {
        for bytes in [&b"Jos\xC3\xA9;M\xC3\xA1laga\nBj\xF6rn\n"[..], b"caf\xC3\xA9 \xFF\n", b"\xE6\x97\xA5\xE6\x9C\xAC\xE8\xAA\x9E \xE6\x97\n"] {
            assert_eq!(decode(bytes), None, "{bytes:?}");
        }
    }

    #[test]
    fn what_would_not_come_back_the_same_is_not_text() {
        // Half a UTF-16 character, a lone surrogate, UTF-32, and zero bytes in the middle of a file.
        for bytes in [&b"\xFF\xFEa"[..], b"\xFF\xFE\x00\xD8", b"\xFF\xFE\x00\x00a\x00\x00\x00", b"caf\xE9\x00\x01\x02"] {
            assert_eq!(decode(bytes), None, "{bytes:?}");
        }
        assert!(!holds(b"caf\xE9", "Shift_JIS"));
        assert!(!holds(b"a", "no-such-encoding"));
        assert!(!holds(b"caf\xE9", UTF_16LE) && !holds(b"\xFE\xFF\x00a", UTF_16LE));
        // Binary bytes with NULs and x-user-defined are never accepted by holds().
        assert!(!holds(b"bin\x00ary\x80", "ibm866"));
        assert!(!holds(b"bin\x00ary\x80", "windows-1252"));
        assert!(!holds(b"hello", "x-user-defined"));
        assert!(!holds(b"\xFF\xFE\x00\x00a\x00", UTF_16LE));
        assert!(encode("a", "x-user-defined").is_err());
    }

    #[test]
    fn a_character_the_encoding_has_no_place_for_is_named_and_nothing_is_replaced() {
        let error = encode("naïve 日", "windows-1252").unwrap_err().to_string();
        assert!(error.starts_with("“日”") && error.contains(CANNOT_HOLD) && error.contains("windows-1252"), "{error}");
        assert_eq!(encode("naïve €", "windows-1252").unwrap(), b"na\xEFve \x80");
        assert_eq!(encode("日", UTF_8).unwrap(), "日".as_bytes());
        assert!(encode("a", "x-user-unknown").is_err());
    }
}
