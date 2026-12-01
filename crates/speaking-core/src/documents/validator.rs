//! Validation and format detection for IELTS question documents (PDF, DOCX, TXT).

use crate::errors::StorageError;
use crate::models::documents::DocumentFormat;
use flate2::read::ZlibDecoder;
use std::collections::HashMap;
use std::io::Read;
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
    "app", "pkg", "dylib", "command",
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
    if data.len() >= 4
        && matches!(
            &data[..4],
            [0xFE, 0xED, 0xFA, 0xCE]
                | [0xCE, 0xFA, 0xED, 0xFE]
                | [0xFE, 0xED, 0xFA, 0xCF]
                | [0xCF, 0xFA, 0xED, 0xFE]
                | [0xCA, 0xFE, 0xBA, 0xBE]
                | [0xBE, 0xBA, 0xFE, 0xCA]
        )
    {
        return Err(StorageError::InvalidDocument(
            "File contains macOS Mach-O executable binary data. Executable files are strictly prohibited."
                .into(),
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

fn is_combining_mark(c: char) -> bool {
    matches!(
        c,
        '\u{0300}'..='\u{036F}'
            | '\u{1DC0}'..='\u{1DFF}'
            | '\u{20D0}'..='\u{20FF}'
            | '\u{FE20}'..='\u{FE2F}'
    )
}

fn is_windows_reserved_name(stem: &str) -> bool {
    let upper = stem.to_ascii_uppercase();
    matches!(
        upper.as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    )
}

/// Sanitizes a filename to protect against path traversal, Windows device/trailing-dot pitfalls,
/// and forbidden filesystem characters while preserving macOS APFS NFD combining diacritics.
pub fn sanitize_filename(original: &str) -> String {
    // Normalize both Windows backslashes and Unix slashes so directory components are cleanly separated across all platforms
    let normalized = original.replace('\\', "/");
    let base = Path::new(&normalized)
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "document".to_string());

    // Strip trailing dots and spaces before char mapping so trailing spaces do not turn into '_'
    let trimmed_base = base.trim_end_matches(|c| c == '.' || c == ' ');

    let mut sanitized: String = trimmed_base
        .chars()
        .map(|c| {
            if c.is_alphanumeric()
                || is_combining_mark(c)
                || c == '.'
                || c == '-'
                || c == '_'
                || c == '('
                || c == ')'
            {
                c
            } else {
                '_'
            }
        })
        .collect();

    // Prevent hidden files (starting with dot), relative traversal markers, or empty filenames
    if sanitized == ".." || sanitized == "." || sanitized.is_empty() {
        sanitized = "document".to_string();
    } else if sanitized.starts_with('.') {
        sanitized = format!("file{}", sanitized);
    }

    sanitized = sanitized.trim_end_matches(|c| c == '.' || c == ' ').to_string();
    if sanitized.is_empty() {
        sanitized = "document".to_string();
    }

    // Prefix Windows reserved device names (with or without extensions) with '_'
    let head = sanitized.split('.').next().unwrap_or("");
    if is_windows_reserved_name(head) {
        sanitized = format!("_{}", sanitized);
    }

    // Cap length at 96 UTF-8 bytes while preserving extension and valid char boundaries
    if sanitized.len() > 96 {
        if let Some(dot_idx) = sanitized.rfind('.') {
            let ext = &sanitized[dot_idx..];
            let stem_slice = &sanitized[..dot_idx];
            let max_stem_bytes = 96usize.saturating_sub(ext.len()).min(90);
            let stem = truncate_utf8_bytes(stem_slice, max_stem_bytes);
            if stem.is_empty() {
                sanitized = format!("doc{}", truncate_utf8_bytes(ext, 93));
            } else {
                sanitized = format!("{}{}", stem, ext);
            }
        } else {
            sanitized = truncate_utf8_bytes(&sanitized, 96).to_string();
        }
        sanitized = sanitized.trim_end_matches(|c| c == '.' || c == ' ').to_string();
        if sanitized.is_empty() {
            sanitized = "document".to_string();
        }
    }

    sanitized
}

/// Truncates a UTF-8 string slice to at most `max_bytes` bytes without ever splitting a character.
fn truncate_utf8_bytes(s: &str, max_bytes: usize) -> &str {
    if s.len() <= max_bytes {
        return s;
    }
    let mut end = 0;
    for (idx, ch) in s.char_indices() {
        let next = idx + ch.len_utf8();
        if next > max_bytes {
            break;
        }
        end = next;
    }
    &s[..end]
}

/// Inspects bytes of a ZIP archive for DOCX / OpenXML markers.
fn is_valid_docx_archive(data: &[u8]) -> bool {
    // Require both "[Content_Types].xml" and "word/" so spoofed .xlsx/.pptx archives are rejected.
    let content_types = b"[Content_Types].xml";
    let word_folder = b"word/";

    find_subsequence(data, content_types).is_some() && find_subsequence(data, word_folder).is_some()
}

const MAX_PDF_PAGE_COUNT: usize = 100_000;
const MAX_OBJSTM_DECOMPRESSED_BYTES: usize = 4 * 1024 * 1024;
const MAX_TOTAL_OBJSTM_DECOMPRESSED_BYTES: usize = 32 * 1024 * 1024;

#[derive(Default)]
struct PdfPageIndex {
    latest_root_obj: Option<u64>,
    latest_catalog_obj: Option<u64>,
    catalog_pages_ref: HashMap<u64, u64>,
    pages_nodes: HashMap<u64, (Option<usize>, bool)>,
    latest_root_pages_obj: Option<u64>,
    is_page_object: HashMap<u64, bool>,
    total_objstm_bytes: usize,
}

/// Estimates PDF page count by resolving `/Catalog` -> `/Pages` `/Count` (including inside
/// `FlateDecode` `/Type /ObjStm` streams) and deduplicating `/Type /Page` objects across
/// incremental revisions.
fn estimate_pdf_page_count(data: &[u8]) -> Option<usize> {
    let mut index = PdfPageIndex::default();
    scan_pdf_objects(data, &mut index);

    // 1. Prefer the active `/Catalog`'s referenced `/Pages` tree root `/Count`.
    if let Some(catalog_id) = index.latest_root_obj.or(index.latest_catalog_obj) {
        if let Some(&pages_id) = index.catalog_pages_ref.get(&catalog_id) {
            if let Some(&(Some(count), _)) = index.pages_nodes.get(&pages_id) {
                if count > 0 && count < MAX_PDF_PAGE_COUNT {
                    return Some(count);
                }
            }
        }
    }

    // 2. Next, check any root `/Type /Pages` node (one without `/Parent`).
    if let Some(root_pages_id) = index.latest_root_pages_obj {
        if let Some(&(Some(count), false)) = index.pages_nodes.get(&root_pages_id) {
            if count > 0 && count < MAX_PDF_PAGE_COUNT {
                return Some(count);
            }
        }
    }

    // 3. Fallback: count unique `/Type /Page` object IDs across all revisions.
    let unique_page_count = index.is_page_object.values().filter(|&&is_page| is_page).count();
    if unique_page_count > 0 && unique_page_count < MAX_PDF_PAGE_COUNT {
        return Some(unique_page_count);
    }

    // 4. Last-resort fallback for minimal synthetic PDFs lacking standard object structure.
    if let Some(count) = search_pdf_count_field(data) {
        if count > 0 && count < MAX_PDF_PAGE_COUNT {
            return Some(count);
        }
    }

    Some(1)
}

fn scan_pdf_objects(data: &[u8], index: &mut PdfPageIndex) {
    let mut pos = 0usize;
    while pos < data.len() {
        // Skip PDF comments
        if data[pos] == b'%' {
            while pos < data.len() && data[pos] != b'\r' && data[pos] != b'\n' {
                pos += 1;
            }
            continue;
        }

        // Check for `trailer << ... >>` outside indirect objects
        if starts_with_keyword_at(data, pos, b"trailer") {
            let after_kw = skip_pdf_ws_and_comments(data, pos + b"trailer".len());
            if let Some((dict_end, dict_slice)) = parse_pdf_dict_slice(data, after_kw) {
                record_trailer_dict(dict_slice, index);
                pos = dict_end;
                continue;
            }
        }

        // Check for `<obj_num> <gen_num> obj`
        if let Some((obj_num, after_obj_kw)) = parse_indirect_obj_header(data, pos) {
            let val_pos = skip_pdf_ws_and_comments(data, after_obj_kw);
            if let Some((dict_end, dict_slice)) = parse_pdf_dict_slice(data, val_pos) {
                record_pdf_dict(obj_num, dict_slice, index);
                let after_dict = skip_pdf_ws_and_comments(data, dict_end);
                if starts_with_keyword_at(data, after_dict, b"stream") {
                    if let Some((stream_body, after_endstream)) =
                        extract_pdf_stream_body(data, after_dict, dict_slice)
                    {
                        maybe_scan_objstm(dict_slice, stream_body, index);
                        pos = after_endstream;
                        continue;
                    }
                }
                pos = dict_end;
                continue;
            }
            pos = after_obj_kw;
            continue;
        }

        pos += 1;
    }
}

fn starts_with_keyword_at(data: &[u8], pos: usize, kw: &[u8]) -> bool {
    if pos + kw.len() > data.len() || &data[pos..pos + kw.len()] != kw {
        return false;
    }
    let prev_ok = pos == 0 || is_pdf_delimiter_or_whitespace(data[pos - 1]);
    let next_ok = pos + kw.len() == data.len() || is_pdf_delimiter_or_whitespace(data[pos + kw.len()]);
    prev_ok && next_ok
}

fn parse_indirect_obj_header(data: &[u8], pos: usize) -> Option<(u64, usize)> {
    if pos >= data.len() || !data[pos].is_ascii_digit() {
        return None;
    }
    if pos > 0 && !is_pdf_delimiter_or_whitespace(data[pos - 1]) {
        return None;
    }

    let (obj_num, mut idx) = parse_u64_at(data, pos)?;
    if idx >= data.len() || !is_pdf_whitespace(data[idx]) {
        return None;
    }
    while idx < data.len() && is_pdf_whitespace(data[idx]) {
        idx += 1;
    }

    let (_gen_num, mut idx2) = parse_u64_at(data, idx)?;
    if idx2 >= data.len() || !is_pdf_whitespace(data[idx2]) {
        return None;
    }
    while idx2 < data.len() && is_pdf_whitespace(data[idx2]) {
        idx2 += 1;
    }

    if idx2 + 3 <= data.len()
        && &data[idx2..idx2 + 3] == b"obj"
        && (idx2 + 3 == data.len() || is_pdf_delimiter_or_whitespace(data[idx2 + 3]))
    {
        Some((obj_num, idx2 + 3))
    } else {
        None
    }
}

fn parse_u64_at(data: &[u8], pos: usize) -> Option<(u64, usize)> {
    let mut idx = pos;
    if idx >= data.len() || !data[idx].is_ascii_digit() {
        return None;
    }
    let mut val = 0u64;
    while idx < data.len() && data[idx].is_ascii_digit() {
        val = val
            .checked_mul(10)?
            .checked_add((data[idx] - b'0') as u64)?;
        idx += 1;
    }
    Some((val, idx))
}

fn skip_pdf_ws_and_comments(data: &[u8], mut pos: usize) -> usize {
    while pos < data.len() {
        if is_pdf_whitespace(data[pos]) {
            pos += 1;
        } else if data[pos] == b'%' {
            while pos < data.len() && data[pos] != b'\r' && data[pos] != b'\n' {
                pos += 1;
            }
        } else {
            break;
        }
    }
    pos
}

/// Parses a balanced `<< ... >>` PDF dictionary starting at `pos`, respecting nested dicts and `( ... )` strings.
fn parse_pdf_dict_slice(data: &[u8], pos: usize) -> Option<(usize, &[u8])> {
    if pos + 2 > data.len() || &data[pos..pos + 2] != b"<<" {
        return None;
    }
    let mut idx = pos + 2;
    let mut depth = 1usize;

    while idx < data.len() && depth > 0 {
        match data[idx] {
            b'(' => {
                idx = skip_pdf_literal_string(data, idx);
            }
            b'%' => {
                while idx < data.len() && data[idx] != b'\r' && data[idx] != b'\n' {
                    idx += 1;
                }
            }
            b'<' if idx + 1 < data.len() && data[idx + 1] == b'<' => {
                depth += 1;
                idx += 2;
            }
            b'>' if idx + 1 < data.len() && data[idx + 1] == b'>' => {
                depth -= 1;
                idx += 2;
                if depth == 0 {
                    return Some((idx, &data[pos..idx]));
                }
            }
            _ => idx += 1,
        }
    }

    None
}

fn skip_pdf_literal_string(data: &[u8], mut idx: usize) -> usize {
    // Assumes data[idx] == b'('
    idx += 1;
    let mut paren_depth = 1usize;
    while idx < data.len() && paren_depth > 0 {
        match data[idx] {
            b'\\' => {
                idx = (idx + 2).min(data.len());
            }
            b'(' => {
                paren_depth += 1;
                idx += 1;
            }
            b')' => {
                paren_depth -= 1;
                idx += 1;
            }
            _ => idx += 1,
        }
    }
    idx
}

fn skip_pdf_array(data: &[u8], mut idx: usize) -> usize {
    // Assumes data[idx] == b'['
    idx += 1;
    let mut depth = 1usize;
    while idx < data.len() && depth > 0 {
        match data[idx] {
            b'(' => idx = skip_pdf_literal_string(data, idx),
            b'[' => {
                depth += 1;
                idx += 1;
            }
            b']' => {
                depth -= 1;
                idx += 1;
            }
            _ => idx += 1,
        }
    }
    idx
}

fn skip_pdf_hex_string(data: &[u8], mut idx: usize) -> usize {
    // Assumes data[idx] == b'<' (not `<<`)
    idx += 1;
    while idx < data.len() && data[idx] != b'>' {
        idx += 1;
    }
    if idx < data.len() {
        idx + 1
    } else {
        idx
    }
}

/// Iterates top-level `(key, raw_value_slice)` pairs inside a `<< ... >>` PDF dictionary.
fn parse_dict_entries(dict: &[u8]) -> Vec<(&[u8], &[u8])> {
    let mut entries = Vec::new();
    if dict.len() < 4 || &dict[..2] != b"<<" || &dict[dict.len() - 2..] != b">>" {
        return entries;
    }
    let body = &dict[2..dict.len() - 2];
    let mut idx = 0usize;

    while idx < body.len() {
        idx = skip_pdf_ws_and_comments(body, idx);
        if idx >= body.len() {
            break;
        }
        if body[idx] != b'/' {
            idx += 1;
            continue;
        }
        let key_start = idx + 1;
        let mut key_end = key_start;
        while key_end < body.len() && !is_pdf_delimiter_or_whitespace(body[key_end]) {
            key_end += 1;
        }
        let key = &body[key_start..key_end];
        idx = skip_pdf_ws_and_comments(body, key_end);
        if idx >= body.len() {
            break;
        }

        let val_start = idx;
        let val_end = match body[idx] {
            b'<' if idx + 1 < body.len() && body[idx + 1] == b'<' => {
                parse_pdf_dict_slice(body, idx).map_or(body.len(), |(end, _)| end)
            }
            b'<' => skip_pdf_hex_string(body, idx),
            b'[' => skip_pdf_array(body, idx),
            b'(' => skip_pdf_literal_string(body, idx),
            b'/' => {
                let mut e = idx + 1;
                while e < body.len() && !is_pdf_delimiter_or_whitespace(body[e]) {
                    e += 1;
                }
                e
            }
            _ => {
                // Scalar value or indirect reference `<obj> <gen> R`
                let mut e = idx;
                while e < body.len() && !is_pdf_delimiter_or_whitespace(body[e]) {
                    e += 1;
                }
                // Check if followed by `<gen> R`
                let p1 = skip_pdf_ws_and_comments(body, e);
                if let Some((_gen, e2)) = parse_u64_at(body, p1) {
                    let p2 = skip_pdf_ws_and_comments(body, e2);
                    if p2 < body.len()
                        && body[p2] == b'R'
                        && (p2 + 1 == body.len() || is_pdf_delimiter_or_whitespace(body[p2 + 1]))
                    {
                        e = p2 + 1;
                    }
                }
                e
            }
        };

        entries.push((key, &body[val_start..val_end]));
        idx = val_end;
    }

    entries
}

fn parse_pdf_name_value(val: &[u8]) -> Option<&[u8]> {
    if !val.starts_with(b"/") {
        return None;
    }
    let mut end = 1usize;
    while end < val.len() && !is_pdf_delimiter_or_whitespace(val[end]) {
        end += 1;
    }
    Some(&val[1..end])
}

fn parse_pdf_direct_uint(val: &[u8]) -> Option<usize> {
    let (num, end) = parse_u64_at(val, 0)?;
    if skip_pdf_ws_and_comments(val, end) == val.len() {
        usize::try_from(num).ok()
    } else {
        None
    }
}

fn parse_pdf_obj_ref(val: &[u8]) -> Option<u64> {
    let (obj_num, after_obj) = parse_u64_at(val, 0)?;
    let gen_start = skip_pdf_ws_and_comments(val, after_obj);
    if gen_start == after_obj {
        return None;
    }
    let (_gen, after_gen) = parse_u64_at(val, gen_start)?;
    let r_pos = skip_pdf_ws_and_comments(val, after_gen);
    if r_pos == after_gen || r_pos >= val.len() || val[r_pos] != b'R' {
        return None;
    }
    if skip_pdf_ws_and_comments(val, r_pos + 1) == val.len() {
        Some(obj_num)
    } else {
        None
    }
}

fn record_trailer_dict(dict: &[u8], index: &mut PdfPageIndex) {
    for (k, v) in parse_dict_entries(dict) {
        if k == b"Root" {
            if let Some(root_id) = parse_pdf_obj_ref(v) {
                index.latest_root_obj = Some(root_id);
            }
        }
    }
}

fn record_pdf_dict(obj_num: u64, dict: &[u8], index: &mut PdfPageIndex) {
    let entries = parse_dict_entries(dict);
    let mut obj_type: Option<&[u8]> = None;
    let mut root_ref: Option<u64> = None;
    let mut pages_ref: Option<u64> = None;
    let mut count_val: Option<usize> = None;
    let mut has_parent = false;

    for (k, v) in &entries {
        match *k {
            b"Type" => obj_type = parse_pdf_name_value(v),
            b"Root" => root_ref = parse_pdf_obj_ref(v),
            b"Pages" => pages_ref = parse_pdf_obj_ref(v),
            b"Count" => count_val = parse_pdf_direct_uint(v),
            b"Parent" => has_parent = true,
            _ => {}
        }
    }

    if obj_type == Some(b"XRef") {
        if let Some(root_id) = root_ref {
            index.latest_root_obj = Some(root_id);
        }
    }

    match obj_type {
        Some(b"Catalog") => {
            index.latest_catalog_obj = Some(obj_num);
            if let Some(pid) = pages_ref {
                index.catalog_pages_ref.insert(obj_num, pid);
            }
            index.is_page_object.insert(obj_num, false);
        }
        Some(b"Pages") => {
            index.pages_nodes.insert(obj_num, (count_val, has_parent));
            if !has_parent {
                index.latest_root_pages_obj = Some(obj_num);
            }
            index.is_page_object.insert(obj_num, false);
        }
        Some(b"Page") => {
            index.is_page_object.insert(obj_num, true);
        }
        _ => {
            index.is_page_object.insert(obj_num, false);
        }
    }
}

fn extract_pdf_stream_body<'a>(
    data: &'a [u8],
    stream_kw_pos: usize,
    dict: &[u8],
) -> Option<(&'a [u8], usize)> {
    let mut start = stream_kw_pos + b"stream".len();
    if start < data.len() && data[start] == b'\r' {
        start += 1;
    }
    if start < data.len() && data[start] == b'\n' {
        start += 1;
    }

    // Prefer exact `/Length <int>` jump when available so binary data cannot mimic `endstream`.
    let declared_len = parse_dict_entries(dict)
        .into_iter()
        .find(|(k, _)| *k == b"Length")
        .and_then(|(_, v)| parse_pdf_direct_uint(v));

    if let Some(len) = declared_len {
        if let Some(end) = start.checked_add(len) {
            if end <= data.len() {
                let mut probe = end;
                while probe < data.len() && matches!(data[probe], b'\r' | b'\n' | b' ') {
                    probe += 1;
                }
                if starts_with_keyword_at(data, probe, b"endstream") {
                    return Some((&data[start..end], probe + b"endstream".len()));
                }
            }
        }
    }

    // Fallback when `/Length` is an indirect reference or slightly off: scan for `endstream`.
    let marker = b"endstream";
    let mut search = start;
    while let Some(rel) = find_subsequence(&data[search..], marker) {
        let abs = search + rel;
        if starts_with_keyword_at(data, abs, marker) {
            let mut end = abs;
            if end > start && data[end - 1] == b'\n' {
                end -= 1;
            }
            if end > start && data[end - 1] == b'\r' {
                end -= 1;
            }
            return Some((&data[start..end], abs + marker.len()));
        }
        search = abs + marker.len();
    }

    None
}

fn maybe_scan_objstm(dict: &[u8], stream_body: &[u8], index: &mut PdfPageIndex) {
    let entries = parse_dict_entries(dict);
    let mut is_objstm = false;
    let mut first: Option<usize> = None;
    let mut count: Option<usize> = None;
    let mut filter_val: Option<&[u8]> = None;
    let mut has_decode_parms = false;

    for (k, v) in entries {
        match k {
            b"Type" => is_objstm = parse_pdf_name_value(v) == Some(b"ObjStm"),
            b"First" => first = parse_pdf_direct_uint(v),
            b"N" => count = parse_pdf_direct_uint(v),
            b"Filter" => filter_val = Some(v),
            b"DecodeParms" => has_decode_parms = true,
            _ => {}
        }
    }

    if !is_objstm || has_decode_parms {
        return;
    }
    let (Some(first), Some(n)) = (first, count) else {
        return;
    };
    if n == 0 || n > MAX_PDF_PAGE_COUNT * 4 {
        return;
    }

    let is_flate = match filter_val {
        None => false,
        Some(v) => {
            if let Some(name) = parse_pdf_name_value(v) {
                if name == b"FlateDecode" || name == b"Fl" {
                    true
                } else {
                    return;
                }
            } else if v.starts_with(b"[") && v.ends_with(b"]") {
                let inner = skip_pdf_ws_and_comments(&v[1..v.len() - 1], 0);
                let inner_slice = &v[1 + inner..v.len() - 1];
                if let Some(name) = parse_pdf_name_value(inner_slice) {
                    if name == b"FlateDecode" || name == b"Fl" {
                        // Ensure single filter inside array
                        let after = 1 + inner + 1 + name.len();
                        let rest = skip_pdf_ws_and_comments(v, after);
                        if rest + 1 != v.len() {
                            return;
                        }
                        true
                    } else {
                        return;
                    }
                } else {
                    return;
                }
            } else {
                return;
            }
        }
    };

    let decoded_buf: Vec<u8>;
    let raw: &[u8] = if is_flate {
        let remaining_budget = MAX_TOTAL_OBJSTM_DECOMPRESSED_BYTES.saturating_sub(index.total_objstm_bytes);
        let cap = MAX_OBJSTM_DECOMPRESSED_BYTES.min(remaining_budget);
        if cap == 0 {
            return;
        }
        let mut decoder = ZlibDecoder::new(stream_body).take((cap + 1) as u64);
        let mut out = Vec::new();
        if decoder.read_to_end(&mut out).is_err() || out.len() > cap {
            return;
        }
        index.total_objstm_bytes += out.len();
        decoded_buf = out;
        &decoded_buf
    } else {
        stream_body
    };

    if first > raw.len() {
        return;
    }

    // Parse N `(obj_num, rel_offset)` pairs in header `&raw[..first]`
    let mut pairs: Vec<(u64, usize)> = Vec::with_capacity(n);
    let mut hpos = 0usize;
    let header = &raw[..first];
    while pairs.len() < n {
        hpos = skip_pdf_ws_and_comments(header, hpos);
        let Some((obj_num, after_obj)) = parse_u64_at(header, hpos) else {
            break;
        };
        let off_start = skip_pdf_ws_and_comments(header, after_obj);
        let Some((rel_off, after_off)) = parse_u64_at(header, off_start) else {
            break;
        };
        if let Ok(off_usize) = usize::try_from(rel_off) {
            pairs.push((obj_num, off_usize));
        }
        hpos = after_off;
    }

    for i in 0..pairs.len() {
        let (obj_num, rel_off) = pairs[i];
        let obj_start = first.saturating_add(rel_off);
        if obj_start >= raw.len() {
            continue;
        }
        let val_pos = skip_pdf_ws_and_comments(raw, obj_start);
        if let Some((_end, dict_slice)) = parse_pdf_dict_slice(raw, val_pos) {
            record_pdf_dict(obj_num, dict_slice, index);
        } else {
            // Non-dictionary object overrides any prior definition of `obj_num`
            index.is_page_object.insert(obj_num, false);
        }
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
                if num > 0 && num < MAX_PDF_PAGE_COUNT {
                    return Some(num);
                }
            }
        }
    }

    None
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_sanitize_filename_long_vietnamese_nfc_and_nfd_no_panic() {
        // Reproduces >100-char Vietnamese NFC filename where byte index 90 lands mid-char ('ố')
        let long_nfc = "ĐỀ THI THỬ IELTS LISTENING QUÝ IV NĂM 2026 SỐ 11 — CÁC BÀI TẬP NGHE NÂNG CAO CÓ ĐÁP ÁN CHI TIẾT SỐ 01.docx";
        assert!(long_nfc.len() > 96);
        let sanitized_nfc = sanitize_filename(long_nfc);
        assert!(sanitized_nfc.len() <= 96, "sanitized NFC len {} > 96", sanitized_nfc.len());
        assert!(sanitized_nfc.ends_with(".docx"), "extension lost: {}", sanitized_nfc);
        assert!(sanitized_nfc.is_char_boundary(sanitized_nfc.len()));

        // NFD decomposed Vietnamese filename (combining diacritics like U+0301, U+0302, U+0323)
        let long_nfd = "IELTS LISTENING QUY\u{0301} IV 2026 TEST 11 — BA\u{0300}I TA\u{0323}\u{0302}P LUYE\u{0323}\u{0302}N NGHE HO\u{0323}C THUA\u{0323}\u{0302}T NA\u{0302}NG CAO SO\u{0302}\u{0301} 11.docx";
        assert!(long_nfd.len() > 96);
        let sanitized_nfd = sanitize_filename(long_nfd);
        assert!(sanitized_nfd.len() <= 96, "sanitized NFD len {} > 96", sanitized_nfd.len());
        assert!(sanitized_nfd.ends_with(".docx"), "extension lost: {}", sanitized_nfd);

        // Long Vietnamese filename WITHOUT extension (previously panicked at sanitized.truncate(96))
        let long_no_ext = "ĐỀ THI THỬ IELTS LISTENING QUÝ IV NĂM 2026 SỐ 11 CÁC BÀI TẬP NGHE NÂNG CAO CÓ ĐÁP ÁN CHI TIẾT SỐ 01";
        assert!(long_no_ext.len() > 96);
        let sanitized_no_ext = sanitize_filename(long_no_ext);
        assert!(sanitized_no_ext.len() <= 96);
        assert!(!sanitized_no_ext.is_empty());
    }
}
