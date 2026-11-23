//! Validation and format detection for IELTS question documents (PDF, DOCX, TXT).

use crate::errors::StorageError;
use crate::models::documents::DocumentFormat;
use std::path::Path;

/// Magic bytes constants
const PDF_MAGIC: &[u8] = b"%PDF-";
const ZIP_MAGIC: &[u8] = &[0x50, 0x4B, 0x03, 0x04]; // PK\x03\x04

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

    let ext = filename_hint
        .and_then(|name| Path::new(name).extension())
        .and_then(|ext| ext.to_str())
        .map(|s| s.to_ascii_lowercase());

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
        } else if ext.as_deref() == Some("docx") {
            return Err(StorageError::InvalidDocument(
                "File has .docx extension and ZIP header, but does not contain valid Word OpenXML package entries ([Content_Types].xml or word/).".into(),
            ));
        }
    } else if ext.as_deref() == Some("docx") {
        return Err(StorageError::InvalidDocument(
            "File has .docx extension but lacks valid PK ZIP magic bytes header.".into(),
        ));
    }

    // 3. Plain Text Detection (UTF-8, no binary null bytes)
    if let Ok(text) = std::str::from_utf8(data) {
        let check_len = data.len().min(8192);
        if !data[..check_len].contains(&0) {
            if ext.as_deref() == Some("txt") || ext.is_none() {
                let lines = text.lines().count();
                let estimated_pages = (lines / 45).max(1);
                return Ok((DocumentFormat::Txt, "text/plain", Some(estimated_pages)));
            }
        }
    }

    // If extension is txt but UTF-8 failed or contained binary nulls
    if ext.as_deref() == Some("txt") {
        return Err(StorageError::InvalidDocument(
            "File has .txt extension but is not valid UTF-8 plain text or contains binary null bytes.".into(),
        ));
    }

    let hint_str = filename_hint.unwrap_or("unknown");
    Err(StorageError::InvalidDocument(format!(
        "Unsupported document format for '{}'. Only PDF (.pdf), Word (.docx), and plain text (.txt) files are supported for IELTS question materials.",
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
            if c.is_ascii_alphanumeric() || c == '.' || c == '-' || c == '_' {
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

        // Skip whitespace
        let mut idx = abs_pos;
        while idx < data.len() && (data[idx] == b' ' || data[idx] == b'\t' || data[idx] == b'\r' || data[idx] == b'\n') {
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
                return Some(num);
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
        while idx < data.len() && (data[idx] == b' ' || data[idx] == b'\t' || data[idx] == b'\r' || data[idx] == b'\n') {
            idx += 1;
        }

        if idx + 5 <= data.len() && &data[idx..idx + 5] == b"/Page" {
            // Check that it's NOT /Pages
            if idx + 6 > data.len() || data[idx + 5] != b's' {
                count += 1;
            }
        }
    }

    count
}

fn find_subsequence(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack.windows(needle.len()).position(|window| window == needle)
}
