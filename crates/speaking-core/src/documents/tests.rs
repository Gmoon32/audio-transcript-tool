//! Unit and integration tests for IELTS question document validation, safe storage, and session association.

use crate::documents::validator::sanitize_filename;
use crate::documents::DocumentManager;
use crate::models::documents::{DocumentAnnotationInput, DocumentFormat};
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
        "IELTS_Topic_2__Cue_Cards___Prompts_(2026).pdf"
    );
    assert_eq!(
        sanitize_filename("CÁCH TRẢ LỜI SPEAKING.docx"),
        "CÁCH_TRẢ_LỜI_SPEAKING.docx"
    );
    assert_eq!(
        sanitize_filename("TRỌNG LỄ (10).docx"),
        "TRỌNG_LỄ_(10).docx"
    );
    assert_eq!(
        sanitize_filename("../../TRỌNG LỄ.docx"),
        "TRỌNG_LỄ.docx"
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

    // 6. Oversized document exceeding 50MB limit
    assert!(crate::documents::validator::detect_and_validate(&vec![0u8; 51 * 1024 * 1024], Some("large.pdf")).is_err());
}

#[test]
fn test_prohibited_and_spoofed_file_filtering() {
    let dir = tempdir().expect("tempdir");
    let manager = DocumentManager::new(dir.path());

    // 1. Prohibited extension: .exe
    let exe_err = manager.import_document_bytes("installer.exe", b"MZ_fake_exe", None);
    assert!(exe_err.is_err(), "installer.exe must be rejected");
    assert!(exe_err.unwrap_err().to_string().contains("prohibited extension"));

    // 2. Prohibited extension: .iso
    let iso_err = manager.import_document_bytes("disc.iso", b"fake_iso", None);
    assert!(iso_err.is_err(), "disc.iso must be rejected");

    // 3. Prohibited extension: .zip
    let zip_err = manager.import_document_bytes("files.zip", &[0x50, 0x4B, 0x03, 0x04], None);
    assert!(zip_err.is_err(), "files.zip must be rejected");

    // 4. Prohibited extension: .dll
    let dll_err = manager.import_document_bytes("payload.dll", b"MZ_payload", None);
    assert!(dll_err.is_err(), "payload.dll must be rejected");

    // 5. Prohibited extension: .bin
    let bin_err = manager.import_document_bytes("firmware.bin", &[0x00, 0x01, 0x02], None);
    assert!(bin_err.is_err(), "firmware.bin must be rejected");

    // 6. Spoofed executable renamed as PDF: starts with MZ
    let spoofed_pdf = b"MZ\x90\x00\x03\x00\x00\x00fake_windows_pe_header";
    let spoofed_pdf_err = manager.import_document_bytes("cheat_sheet.pdf", spoofed_pdf, None);
    assert!(spoofed_pdf_err.is_err(), "spoofed .pdf starting with MZ must be rejected");
    assert!(spoofed_pdf_err.unwrap_err().to_string().contains("MZ header"));

    // 7. Spoofed ELF binary renamed as DOCX: starts with \x7FELF
    let spoofed_docx = b"\x7FELF\x02\x01\x01\x00fake_linux_elf";
    let spoofed_docx_err = manager.import_document_bytes("vocab_list.docx", spoofed_docx, None);
    assert!(spoofed_docx_err.is_err(), "spoofed .docx starting with ELF must be rejected");
    assert!(spoofed_docx_err.unwrap_err().to_string().contains("Linux ELF"));

    // 8. Generic ZIP archive (not docx) renamed as .docx
    let generic_zip = &[0x50, 0x4B, 0x03, 0x04, 0x0A, 0x00, 0x00, 0x00, 0x66, 0x61, 0x6B, 0x65];
    let zip_docx_err = manager.import_document_bytes("questions.docx", generic_zip, None);
    assert!(zip_docx_err.is_err(), "generic zip renamed as docx must be rejected");
    assert!(zip_docx_err.unwrap_err().to_string().contains("generic ZIP archive"));

    // 9. Valid Markdown file (.md) is allowed as text format
    let md_content = b"# IELTS Speaking Part 1\n\n- What is your hometown?\n- Do you like it?\n";
    let md_meta = manager.import_document_bytes("part1_prompts.md", md_content, None);
    assert!(md_meta.is_ok(), "valid .md document should be imported successfully");
    let doc = md_meta.unwrap();
    assert_eq!(doc.format, DocumentFormat::Txt);
    assert_eq!(doc.mime_type, "text/markdown");
}

#[test]
fn test_spoofed_xlsx_and_pptx_renamed_to_docx_are_rejected() {
    let dir = tempdir().expect("tempdir");
    let manager = DocumentManager::new(dir.path());

    // Spoofed Excel workbook (.xlsx) renamed to .docx: has [Content_Types].xml and xl/ but NOT word/
    let mut xlsx_bytes = Vec::new();
    xlsx_bytes.extend_from_slice(&[0x50, 0x4B, 0x03, 0x04]);
    xlsx_bytes.extend_from_slice(b"header_[Content_Types].xml_xl/workbook.xml_data");
    let xlsx_err = manager.import_document_bytes("budget.docx", &xlsx_bytes, None);
    assert!(xlsx_err.is_err(), "spoofed .xlsx renamed to .docx must be rejected");

    // Spoofed PowerPoint (.pptx) renamed to .docx: has [Content_Types].xml and ppt/ but NOT word/
    let mut pptx_bytes = Vec::new();
    pptx_bytes.extend_from_slice(&[0x50, 0x4B, 0x03, 0x04]);
    pptx_bytes.extend_from_slice(b"header_[Content_Types].xml_ppt/presentation.xml_data");
    let pptx_err = manager.import_document_bytes("slides.docx", &pptx_bytes, None);
    assert!(pptx_err.is_err(), "spoofed .pptx renamed to .docx must be rejected");

    // Archive with word/ folder but missing [Content_Types].xml must also be rejected
    let mut partial_zip = Vec::new();
    partial_zip.extend_from_slice(&[0x50, 0x4B, 0x03, 0x04]);
    partial_zip.extend_from_slice(b"header_word/document.xml_no_content_types");
    let partial_err = manager.import_document_bytes("partial.docx", &partial_zip, None);
    assert!(partial_err.is_err(), "zip missing [Content_Types].xml must be rejected");
}

#[test]
fn test_save_document_bytes_enforces_size_limit_and_sandbox() {
    let dir = tempdir().expect("tempdir");
    let manager = DocumentManager::new(dir.path());

    let meta = manager
        .import_document_bytes("notes.txt", b"initial safe text", None)
        .expect("import");

    // 1. Oversized save (> 50 MB) must be rejected
    let oversized = vec![b'a'; crate::documents::validator::MAX_DOCUMENT_SIZE_BYTES + 1];
    let size_err = manager.save_document_bytes(meta.id, &oversized, Some("too big"));
    assert!(size_err.is_err(), "save_document_bytes must reject payloads > 50 MB");

    // 2. Tampered stored_filename escaping sandbox must be blocked before writing
    let mut tampered = meta.clone();
    tampered.stored_filename = "../../escaped_save.txt".to_string();
    manager.database().save_document_metadata(&tampered).expect("save tampered meta");

    let sandbox_err = manager.save_document_bytes(meta.id, b"evil overwrite", Some("escape"));
    assert!(sandbox_err.is_err(), "save_document_bytes must block sandbox traversal");

    // Verify no leftover .tmp files exist in documents_dir
    let leftover_tmps: Vec<_> = std::fs::read_dir(manager.documents_dir())
        .expect("read docs dir")
        .flatten()
        .filter(|e| e.path().extension().and_then(|x| x.to_str()) == Some("tmp"))
        .collect();
    assert!(leftover_tmps.is_empty(), "No .tmp files should remain after failed save");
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

#[test]
fn test_read_and_save_document_text_with_revisions() {
    let dir = tempdir().expect("tempdir");
    let manager = DocumentManager::new(dir.path());

    let initial_text = "IELTS Part 2 Topic:\nDescribe an interesting historic journey you took.\nYou should say:\n- Where you went\n- How you travelled\n- Why you went\nAnd explain why the journey was historic or memorable.\n";
    let meta = manager
        .import_document_bytes("journey.txt", initial_text.as_bytes(), None)
        .expect("import");

    // Test read_document_text
    let read_back = manager.read_document_text(meta.id).expect("read text");
    assert_eq!(read_back, initial_text);

    // Test save_document_text with revision
    let updated_text = format!("{}Additional note: prepare 3 key idioms.\n", initial_text);
    let updated_meta = manager
        .save_document_text(meta.id, &updated_text, Some("Added idioms note"))
        .expect("save updated text");

    assert_eq!(updated_meta.id, meta.id);
    assert_ne!(updated_meta.file_hash, meta.file_hash);

    let read_updated = manager.read_document_text(meta.id).expect("read updated");
    assert_eq!(read_updated, updated_text);

    // Verify revision entry in database
    let revisions = manager.database().get_document_revisions(meta.id).expect("revisions");
    assert_eq!(revisions.len(), 1);
    assert_eq!(revisions[0].revision_number, 1);
    assert_eq!(revisions[0].summary.as_deref(), Some("Added idioms note"));
}

#[test]
fn test_document_annotations_lifecycle() {
    let dir = tempdir().expect("tempdir");
    let manager = DocumentManager::new(dir.path());

    // Import synthetic PDF
    let pdf_content = b"%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Count 1 /Kids [3 0 R] >>\nendobj\n3 0 obj\n<< /Type /Page >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF";
    let meta = manager
        .import_document_bytes("ielts_prompt.pdf", pdf_content, None)
        .expect("import pdf");

    // Add annotations
    let input1 = DocumentAnnotationInput {
        id: None,
        document_id: meta.id,
        page_number: 1,
        annotation_type: "highlight".to_string(),
        data_json: r##"{"color":"#ffff00","quadPoints":[10,20,100,20]}"##.to_string(),
    };
    let input2 = DocumentAnnotationInput {
        id: None,
        document_id: meta.id,
        page_number: 1,
        annotation_type: "freetext".to_string(),
        data_json: r#"{"text":"Focus on fluency here!","x":50,"y":80}"#.to_string(),
    };

    let annotations = manager
        .save_document_annotations(meta.id, &[input1, input2])
        .expect("save annotations");
    assert_eq!(annotations.len(), 2);
    assert_eq!(annotations[0].annotation_type, "highlight");
    assert_eq!(annotations[1].annotation_type, "freetext");

    // Retrieve annotations
    let retrieved = manager.get_document_annotations(meta.id).expect("get annotations");
    assert_eq!(retrieved.len(), 2);

    // Delete one annotation
    let to_delete_id = retrieved[0].id;
    manager.delete_document_annotation(to_delete_id).expect("delete annotation");

    let after_delete = manager.get_document_annotations(meta.id).expect("get annotations after delete");
    assert_eq!(after_delete.len(), 1);
    assert_ne!(after_delete[0].id, to_delete_id);
}

#[test]
fn test_real_world_ielts_documents_if_available() {
    use std::path::Path;
    let ielts_dir = Path::new(r"D:\IELTS");
    if !ielts_dir.exists() {
        println!("D:\\IELTS not present, skipping real-world test.");
        return;
    }

    let dir = tempdir().expect("tempdir");
    let manager = DocumentManager::new(dir.path());

    // Recursively collect up to 15 real IELTS files
    fn collect_files(dir: &Path, files: &mut Vec<std::path::PathBuf>) {
        if let Ok(entries) = std::fs::read_dir(dir) {
            for entry in entries.flatten() {
                let path = entry.path();
                if path.is_dir() {
                    collect_files(&path, files);
                } else if let Some(ext) = path.extension().and_then(|s| s.to_str()) {
                    let ext_lower = ext.to_ascii_lowercase();
                    if ext_lower == "pdf" || ext_lower == "docx" {
                        files.push(path);
                    }
                }
            }
        }
    }

    let mut real_files = Vec::new();
    collect_files(ielts_dir, &mut real_files);
    assert!(!real_files.is_empty(), "Expected to find real IELTS files in D:\\IELTS");

    println!("Found {} real IELTS files in D:\\IELTS for validation testing.", real_files.len());

    let mut tested_count = 0;
    for file_path in real_files.iter() {
        let filename = file_path.file_name().unwrap().to_string_lossy();
        if !filename.ends_with(".pdf") {
            continue;
        }
        let meta = manager.import_document(file_path, None);
        assert!(
            meta.is_ok(),
            "Failed to import real IELTS file '{}': {:?}",
            filename,
            meta.err()
        );
        let doc = meta.unwrap();
        println!(
            "PDF: '{}' | pages: {:?} | size: {} KB",
            doc.original_filename,
            doc.page_count,
            doc.file_size_bytes / 1024
        );
        tested_count += 1;
    }
    println!("Total real PDFs tested: {}", tested_count);
    assert!(tested_count > 0);
}

#[test]
fn test_import_document_rejects_directory_path() {
    let storage_dir = tempdir().expect("storage tempdir");
    let manager = DocumentManager::new(storage_dir.path());

    // Plain folder and folder masquerading with a .pdf suffix
    let dropped_folder = storage_dir.path().join("dropped_folder");
    std::fs::create_dir_all(&dropped_folder).expect("create folder");
    let err = manager
        .import_document(&dropped_folder, None)
        .expect_err("directory must be rejected");
    assert!(
        matches!(err, crate::errors::StorageError::InvalidDocument(_)),
        "expected StorageError::InvalidDocument for directory, got: {:?}",
        err
    );

    let spoofed_folder = storage_dir.path().join("fake_exam.pdf");
    std::fs::create_dir_all(&spoofed_folder).expect("create .pdf folder");
    let err2 = manager
        .import_document(&spoofed_folder, None)
        .expect_err(".pdf directory must be rejected");
    assert!(
        matches!(err2, crate::errors::StorageError::InvalidDocument(_)),
        "expected StorageError::InvalidDocument for .pdf directory, got: {:?}",
        err2
    );
}
