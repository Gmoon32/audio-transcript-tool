//! Validation and format detection for IELTS question documents (PDF, DOCX, TXT).

use crate::errors::StorageError;
use crate::models::documents::DocumentFormat;
use std::path::Path;

/// Magic bytes constants
const PDF_MAGIC: &[u8] = b"%PDF-";
const ZIP_MAGIC: &[u8] = &[0x50, 0x4B, 0x03, 0x04]; // PK\x03\x04

/// Maximum allowed document file size (50 MB) to prevent out-of-memory DoS.
pub const MAX_DOCUMENT_SIZE_BYTES: usize = 50 * 1024 * 1024;

/// Allowed file extensions for IELTS question materials.
pub const ALLOWED_EXTENSIONS: &[&str] = &["pdf", "docx", "txt", "text", "md"];

/// Dangerous or prohibited extensions explicitly blocked with clear error messaging.
pub const DANGEROUS_EXTENSIONS: &[&str] = &[
    "exe", "iso", "zip", "dll", "bin", "dmg", "tar", "gz", "7z", "rar", "sys",
    "bat", "cmd", "sh", "apk", "msi", "com", "vbs", "ps1", "jar",
];

/// Validates that a file extension is in the allowed whitelist and not dangerous.
pub fn validate_extension(ext: &str, filename_hint: &str) -> Result<(), StorageError> {
    let ext_lower = ext.to_ascii_lowercase();
    if ALLOWED_EXTENSIONS.contains(&ext_lower.as_str()) {
        return Ok(());
    }

    if DANGEROUS_EXTENSIONS.contains(&ext_lower.as_str()) {
        return Err(StorageError::InvalidDocument(format!(
            "File '{}' has prohibited extension '.{}'. Executable, archive, or disk image files (.exe, .iso, .zip, .dll, .bin) are strictly blocked.",
            filename_hint, ext_lower
        )));
    }

    Err(StorageError::InvalidDocument(format!(
        "Unsupported document extension '.{}' for '{}'. Only PDF (.pdf), Word (.docx), and plain text (.txt, .md) files are supported for IELTS question materials.",
        ext_lower, filename_hint
    )))
}

/// Validates document bytes, detects format, extracts page count when possible, and returns MIME type.
pub fn detect_and_validate(
    data: &[u8],
    filename_hint: Option<&str>,
) -> Result<(DocumentFormat, &'static str, Option<usize>), StorageError> {
    if data.is_empty() {
        return Err(StorageError::InvalidDocument(
            "Document file is empty (0 bytes). IELTS question materials must contain content.".into(),
        ));
    }

    if data.len() > MAX_DOCUMENT_SIZE_BYTES {
        return Err(StorageError::InvalidDocument(format!(
            "Document exceeds maximum allowed size of 50 MB (got {:.2} MB).",
            data.len() as f64 / (1024.0 * 1024.0)
        )));
    }

    let hint_str = filename_hint.unwrap_or("document");
    let ext = filename_hint
        .and_then(|name| Path::new(name).extension())
        .and_then(|ext| ext.to_str())
        .map(|s| s.to_ascii_lowercase());

    // 0. Validate extension whitelist if an extension is present
    if let Some(ref e) = ext {
        validate_extension(e, hint_str)?;
    }

    // 0. Inspect magic bytes for dangerous / prohibited binary files
    if data.starts_with(b"MZ") {
        return Err(StorageError::InvalidDocument(
            "File contains Windows executable (MZ header) binary data. Executable files (.exe, .dll) are strictly prohibited."
                .into(),
        ));
    }
    if data.starts_with(b"\x7FELF") {
        return Err(StorageError::InvalidDocument(
            "File contains Linux ELF executable binary data. Executable files are strictly prohibited.".into(),
        ));
    }
    if data.starts_with(&[0x37, 0x7A, 0xBC, 0xAF]) {
        return Err(StorageError::InvalidDocument(
            "File is a 7-Zip compressed archive (.7z). Compressed archives cannot be viewed directly; please extract PDF or Word documents first.".into(),
        ));
    }
    if data.starts_with(b"Rar!") {
        return Err(StorageError::InvalidDocument(
            "File is a RAR compressed archive (.rar). Compressed archives cannot be viewed directly; please extract PDF or Word documents first.".into(),
        ));
    }
    if data.len() > 0x8005 && &data[0x8001..0x8006] == b"CD001" {
        return Err(StorageError::InvalidDocument(
            "File is an optical disk image (.iso). Disk images are strictly prohibited.".into(),
        ));
    }

    // 1. PDF Detection
    if data.starts_with(PDF_MAGIC) {
        let pages = estimate_pdf_page_count(data);
        return Ok((DocumentFormat::Pdf, "application/pdf", pages));
    } else if ext.as_deref() == Some("pdf") {
        return Err(StorageError::InvalidDocument(
            "File has .pdf extension but lacks valid '%PDF-' magic bytes header.".into(),
        ));
    }

    // 2. DOCX Detection (ZIP container with OpenXML document structure)
    if data.starts_with(ZIP_MAGIC) {
        if is_valid_docx_archive(data) {
            return Ok((
                DocumentFormat::Docx,
                "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
                None,
            ));
        } else {
            return Err(StorageError::InvalidDocument(
                "File is a generic ZIP archive, not a valid Word OpenXML (.docx) document. Please extract your IELTS question materials first.".into(),
            ));
        }
    } else if ext.as_deref() == Some("docx") {
        return Err(StorageError::InvalidDocument(
            "File has .docx extension but lacks valid PK ZIP magic bytes header.".into(),
        ));
    }

    // 3. Plain Text / Markdown Detection (UTF-8, no binary null bytes)
    if let Ok(text) = std::str::from_utf8(data) {
        let check_len = data.len().min(8192);
        if !data[..check_len].contains(&0) {
            let is_text_ext = matches!(ext.as_deref(), Some("txt") | Some("text") | Some("md") | None);
            if is_text_ext {
                let lines = text.lines().count();
                let estimated_pages = (lines / 45).max(1);
                let mime = if ext.as_deref() == Some("md") {
                    "text/markdown"
                } else {
                    "text/plain"
                };
                return Ok((DocumentFormat::Txt, mime, Some(estimated_pages)));
            }
        }
    }

    // If extension was txt, text, or md but UTF-8 failed or contained binary nulls
    if matches!(ext.as_deref(), Some("txt") | Some("text") | Some("md")) {
        return Err(StorageError::InvalidDocument(format!(
            "File '{}' has text extension but is not valid UTF-8 plain text or contains binary null bytes.",
            hint_str
        )));
    }

    Err(StorageError::InvalidDocument(format!(
        "Unsupported document format for '{}'. Only PDF (.pdf), Word (.docx), and plain text (.txt, .md) files are supported for IELTS question materials.",
        hint_str
    )))
}

/// Sanitizes a filename to protect against path traversal and forbidden filesystem characters.
pub fn sanitize_filename(original: &str) -> String {
    // Normalize both Windows backslashes and Unix slashes so directory components are cleanly separated across all platforms
    let normalized = original.replace('\\', "/");
    let base = Path::new(&normalized)
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "document".to_string());

    let mut sanitized: String = base
        .chars()
        .map(|c| {
            if c.is_alphanumeric() || c == '.' || c == '-' || c == '_' || c == '(' || c == ')' {
                c
            } else {
                '_'
            }
        })
        .collect();

    // Prevent hidden files (starting with dot), relative traversal markers, or empty filenames
    if sanitized == ".." || sanitized == "." {
        sanitized = "document".to_string();
    } else if sanitized.starts_with('.') {
        sanitized = format!("file{}", sanitized);
    }
    if sanitized.is_empty() {
        sanitized = "document".to_string();
    }

    // Cap length at 96 characters while preserving extension
    if sanitized.len() > 96 {
        if let Some(dot_idx) = sanitized.rfind('.') {
            let ext = &sanitized[dot_idx..];
            let stem = &sanitized[..dot_idx.min(90)];
            sanitized = format!("{}{}", stem, ext);
        } else {
            sanitized.truncate(96);
        }
    }

    sanitized
}

/// Inspects bytes of a ZIP archive for DOCX / OpenXML markers.
fn is_valid_docx_archive(data: &[u8]) -> bool {
    // Search for "[Content_Types].xml" or "word/" in the archive
    let content_types = b"[Content_Types].xml";
    let word_folder = b"word/";

    find_subsequence(data, content_types).is_some() || find_subsequence(data, word_folder).is_some()
}

/// Estimates PDF page count by searching for `/Count` in `/Pages` or counting `/Type /Page` tokens.
fn estimate_pdf_page_count(data: &[u8]) -> Option<usize> {
    // Search for "/Count N" in catalog
    if let Some(count) = search_pdf_count_field(data) {
        if count > 0 && count < 100_000 {
            return Some(count);
        }
    }

    // Fallback: count occurrences of `/Type /Page` (excluding `/Type /Pages`)
    let count = count_pdf_page_objects(data);
    if count > 0 {
        Some(count)
    } else {
        Some(1)
    }
}

fn search_pdf_count_field(data: &[u8]) -> Option<usize> {
    let count_marker = b"/Count";
    let mut offset = 0;

    while let Some(pos) = find_subsequence(&data[offset..], count_marker) {
        let abs_pos = offset + pos + count_marker.len();
        offset = abs_pos;

        // Ensure /Count is a distinct PDF name token (not e.g. /Counter)
        if abs_pos < data.len() && !is_pdf_delimiter_or_whitespace(data[abs_pos]) {
            continue;
        }

        // Skip whitespace
        let mut idx = abs_pos;
        while idx < data.len() && is_pdf_whitespace(data[idx]) {
            idx += 1;
        }

        // Read digits
        let mut digits = String::new();
        while idx < data.len() && data[idx].is_ascii_digit() {
            digits.push(data[idx] as char);
            idx += 1;
        }

        if !digits.is_empty() {
            if let Ok(num) = digits.parse::<usize>() {
                if num > 0 && num < 100_000 {
                    return Some(num);
                }
            }
        }
    }

    None
}

fn count_pdf_page_objects(data: &[u8]) -> usize {
    let mut count = 0;
    let mut offset = 0;
    let target = b"/Type";

    while let Some(pos) = find_subsequence(&data[offset..], target) {
        let mut idx = offset + pos + target.len();
        offset = idx;

        // Skip whitespace
        while idx < data.len() && is_pdf_whitespace(data[idx]) {
            idx += 1;
        }

        if idx + 5 <= data.len() && &data[idx..idx + 5] == b"/Page" {
            // Check that it's strictly /Page, not /Pages, /PageMode, /PageLayout, etc.
            // In PDF syntax, name tokens terminate at delimiter or whitespace.
            if idx + 5 == data.len() || is_pdf_delimiter_or_whitespace(data[idx + 5]) {
                count += 1;
            }
        }
    }

    count
}

#[inline]
fn is_pdf_whitespace(b: u8) -> bool {
    matches!(b, b' ' | b'\t' | b'\r' | b'\n' | 0x0C | 0x00)
}

#[inline]
fn is_pdf_delimiter_or_whitespace(b: u8) -> bool {
    is_pdf_whitespace(b) || matches!(b, b'/' | b'<' | b'>' | b'[' | b']' | b'(' | b')' | b'{' | b'}')
}

fn find_subsequence(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack.windows(needle.len()).position(|window| window == needle)
}
