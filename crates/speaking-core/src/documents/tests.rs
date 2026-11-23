//! Unit and integration tests for IELTS question document validation, safe storage, and session association.

use crate::documents::validator::sanitize_filename;
use crate::documents::DocumentManager;
use crate::models::documents::DocumentFormat;
use crate::storage::Database;
use std::io::Write;
use std::sync::Arc;
use tempfile::{tempdir, NamedTempFile};
use uuid::Uuid;

#[test]
fn test_filename_sanitization_and_path_traversal_prevention() {
    assert_eq!(sanitize_filename("clean_file.pdf"), "clean_file.pdf");
    assert_eq!(
        sanitize_filename("../../etc/passwd.txt"),
        "passwd.txt"
    );
    assert_eq!(
        sanitize_filename("..\\..\\Windows\\System32\\cmd.exe.docx"),
        "cmd.exe.docx"
    );
    assert_eq!(
        sanitize_filename("IELTS Topic 2: Cue Cards & Prompts (2026).pdf"),
        "IELTS_Topic_2__Cue_Cards___Prompts__2026_.pdf"
    );
    assert_eq!(sanitize_filename(".hidden.txt"), "file.hidden.txt");
    assert_eq!(sanitize_filename(""), "document");
}

#[test]
fn test_txt_document_import_and_lifecycle() {
    let dir = tempdir().expect("tempdir");
    let manager = DocumentManager::new(dir.path());

    let txt_content = "IELTS Speaking Part 2 Topic:\nDescribe a time when you helped someone.\nYou should say:\n- Who you helped\n- How you helped them\n- Why you helped them\nAnd explain how you felt about helping them.\n";
    let metadata = manager
        .import_document_bytes("part2_topic.txt", txt_content.as_bytes(), None)
        .expect("import txt bytes");

    assert_eq!(metadata.original_filename, "part2_topic.txt");
    assert_eq!(metadata.format, DocumentFormat::Txt);
    assert_eq!(metadata.mime_type, "text/plain");
    assert!(metadata.file_size_bytes > 0);
    assert!(!metadata.file_hash.is_empty());
    assert_eq!(metadata.page_count, Some(1));

    // Verify retrieval
    let retrieved = manager.get_document_metadata(metadata.id).expect("get metadata");
    assert_eq!(retrieved.id, metadata.id);
    assert_eq!(retrieved.file_hash, metadata.file_hash);

    let path = manager.get_document_path(metadata.id).expect("get path");
    assert!(path.exists());

    let bytes = manager.read_document_bytes(metadata.id).expect("read bytes");
    assert_eq!(bytes, txt_content.as_bytes());

    // Verify deletion
    manager.delete_document(metadata.id).expect("delete doc");
    assert!(!path.exists(), "file should be deleted from disk");
    assert!(manager.get_document_metadata(metadata.id).is_err());
}

#[test]
fn test_pdf_document_import_and_page_counting() {
    let dir = tempdir().expect("tempdir");
    let manager = DocumentManager::new(dir.path());

    // Minimal valid synthetic PDF with /Count 3
    let pdf_content = b"%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Count 3 /Kids [3 0 R 4 0 R 5 0 R] >>\nendobj\n3 0 obj\n<< /Type /Page >>\nendobj\n4 0 obj\n<< /Type /Page >>\nendobj\n5 0 obj\n<< /Type /Page >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF";

    let mut temp = NamedTempFile::new().expect("temp file");
    temp.write_all(pdf_content).expect("write pdf");
    let temp_path = temp.path();

    let session_id = Uuid::new_v4();
    let meta = manager
        .import_document(temp_path, Some(session_id))
        .expect("import pdf");

    assert_eq!(meta.format, DocumentFormat::Pdf);
    assert_eq!(meta.mime_type, "application/pdf");
    assert_eq!(meta.page_count, Some(3));
    assert_eq!(meta.session_id, Some(session_id));

    // Check session association in database
    let docs = manager.list_documents_for_session(session_id).expect("list session docs");
    assert_eq!(docs.len(), 1);
    assert_eq!(docs[0].id, meta.id);

    // Disassociate session
    manager.disassociate_session(meta.id, session_id).expect("disassociate");
    let docs_after = manager.list_documents_for_session(session_id).expect("list after");
    assert_eq!(docs_after.len(), 0);

    // Re-associate
    manager.associate_session(meta.id, session_id).expect("re-associate");
    let docs_re = manager.list_documents_for_session(session_id).expect("list re");
    assert_eq!(docs_re.len(), 1);
}

#[test]
fn test_docx_document_import_and_validation() {
    let dir = tempdir().expect("tempdir");
    let manager = DocumentManager::new(dir.path());

    // Synthetic DOCX containing PK zip magic and [Content_Types].xml marker
    let mut docx_bytes = Vec::new();
    docx_bytes.extend_from_slice(&[0x50, 0x4B, 0x03, 0x04]); // PK\x03\x04
    docx_bytes.extend_from_slice(b"fake_zip_headers_[Content_Types].xml_word/document.xml_data");

    let meta = manager
        .import_document_bytes("IELTS_Questions.docx", &docx_bytes, None)
        .expect("import docx");

    assert_eq!(meta.format, DocumentFormat::Docx);
    assert_eq!(
        meta.mime_type,
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
    );
    assert_eq!(meta.original_filename, "IELTS_Questions.docx");
}

#[test]
fn test_corrupt_and_unsupported_document_rejection() {
    let dir = tempdir().expect("tempdir");
    let manager = DocumentManager::new(dir.path());

    // 1. Empty file
    let empty_err = manager.import_document_bytes("empty.pdf", &[], None);
    assert!(empty_err.is_err(), "empty document should fail");

    // 2. Fake PDF (wrong magic bytes)
    let fake_pdf = b"NOT_A_PDF_FILE_HEADER";
    let fake_pdf_err = manager.import_document_bytes("fake.pdf", fake_pdf, None);
    assert!(fake_pdf_err.is_err(), "fake pdf should fail");

    // 3. Fake DOCX (wrong magic bytes)
    let fake_docx = b"NOT_A_ZIP_HEADER";
    let fake_docx_err = manager.import_document_bytes("fake.docx", fake_docx, None);
    assert!(fake_docx_err.is_err(), "fake docx should fail");

    // 4. Binary file pretending to be TXT (contains null bytes)
    let binary_txt = &[0x48, 0x65, 0x6C, 0x6C, 0x6F, 0x00, 0xFF, 0xFE];
    let binary_err = manager.import_document_bytes("binary.txt", binary_txt, None);
    assert!(binary_err.is_err(), "binary file with null bytes should fail");

    // 5. Unsupported file type (e.g. .mp3 or .exe)
    let mp3_bytes = &[0xFF, 0xFB, 0x90, 0x64];
    let mp3_err = manager.import_document_bytes("song.mp3", mp3_bytes, None);
    assert!(mp3_err.is_err(), "unsupported extension should fail");
}

#[test]
fn test_document_manager_with_shared_database() {
    let dir = tempdir().expect("tempdir");
    let db = Arc::new(Database::open_in_memory().expect("in-memory db"));
    let manager = DocumentManager::with_database(dir.path(), db.clone());

    let txt_data = b"Sample IELTS prompt question";
    let meta = manager
        .import_document_bytes("prompt.txt", txt_data, None)
        .expect("import");

    // Document must be directly readable from the shared Database
    let from_db = db.get_document_metadata(meta.id).expect("fetch from db");
    assert_eq!(from_db.id, meta.id);
    assert_eq!(from_db.original_filename, "prompt.txt");
}

#[test]
fn test_cross_platform_path_traversal_sanitization() {
    assert_eq!(sanitize_filename(".."), "document");
    assert_eq!(sanitize_filename("."), "document");
    assert_eq!(sanitize_filename("..."), "file...");
    assert_eq!(
        sanitize_filename("dir1/dir2\\..\\..\\secret.pdf"),
        "secret.pdf"
    );
    assert_eq!(
        sanitize_filename("/var/root/../../etc/shadow.txt"),
        "shadow.txt"
    );
}

#[test]
fn test_sandbox_path_traversal_prevention_on_read() {
    let dir = tempdir().expect("tempdir");
    let manager = DocumentManager::new(dir.path());

    // Import a normal document
    let meta = manager
        .import_document_bytes("normal.txt", b"safe content", None)
        .expect("import");

    // Artificially modify database entry to point outside the sandbox directory
    let tampered_meta = crate::models::documents::DocumentMetadata {
        id: meta.id,
        session_id: None,
        original_filename: "tampered.txt".to_string(),
        stored_filename: "../../outside.txt".to_string(),
        mime_type: "text/plain".to_string(),
        format: DocumentFormat::Txt,
        file_size_bytes: 12,
        file_hash: "fakehash".to_string(),
        page_count: Some(1),
        created_at: chrono::Utc::now(),
    };
    manager.database().save_document_metadata(&tampered_meta).expect("save tampered");

    // Reading or getting path for the tampered document should fail (NotFound or InvalidDocument)
    let path_res = manager.get_document_path(meta.id);
    assert!(path_res.is_err(), "path traversal should be blocked");
}
