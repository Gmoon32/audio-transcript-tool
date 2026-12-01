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
    assert_eq!(sanitize_filename("..."), "document");
    assert_eq!(sanitize_filename("...hidden.txt"), "file...hidden.txt");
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

fn build_objstm_pdf(
    entries: &[(u64, &str)],
    extra_objects: &[(u64, &str)],
    revisions: usize,
) -> Vec<u8> {
    use flate2::{write::ZlibEncoder, Compression};
    use std::io::Write;

    let mut header = String::new();
    let mut body = String::new();
    for (idx, (obj_num, obj_body)) in entries.iter().enumerate() {
        if idx > 0 {
            header.push(' ');
        }
        header.push_str(&format!("{} {}", obj_num, body.len()));
        body.push_str(obj_body);
    }
    header.push(' ');
    let first = header.len();
    let mut raw_stream = Vec::with_capacity(first + body.len());
    raw_stream.extend_from_slice(header.as_bytes());
    raw_stream.extend_from_slice(body.as_bytes());

    let mut encoder = ZlibEncoder::new(Vec::new(), Compression::default());
    encoder.write_all(&raw_stream).expect("compress objstm");
    let compressed = encoder.finish().expect("finish objstm");

    let mut pdf = Vec::new();
    pdf.extend_from_slice(b"%PDF-1.5\n");
    pdf.extend_from_slice(
        format!(
            "99 0 obj\n<< /Type /ObjStm /N {} /First {} /Filter /FlateDecode /Length {} >>\nstream\n",
            entries.len(),
            first,
            compressed.len()
        )
        .as_bytes(),
    );
    pdf.extend_from_slice(&compressed);
    pdf.extend_from_slice(b"\nendstream\nendobj\n");

    for _rev in 0..revisions {
        for (obj_num, obj_body) in extra_objects {
            pdf.extend_from_slice(format!("{} 0 obj\n{}\nendobj\n", obj_num, obj_body).as_bytes());
        }
        pdf.extend_from_slice(b"trailer\n<< /Root 75 0 R >>\n%%EOF\n");
    }

    pdf
}

#[test]
fn test_pdf_page_count_objstm_and_incremental_revisions() {
    use crate::documents::validator::detect_and_validate;

    // 1. Compressed FlateDecode ObjStm containing /Pages /Count 12 + child /Pages nodes + /Outlines /Count 3,
    // plus 12 /Type /Page objects written twice across 2 incremental revisions.
    let mut extra_objects: Vec<(u64, String)> = vec![
        (74, "<< /Type /Outlines /Count 3 >>".to_string()),
        (75, "<< /Type /Catalog /Pages 68 0 R /Outlines 74 0 R >>".to_string()),
    ];
    for id in 10u64..22 {
        extra_objects.push((id, "<< /Type /Page /Parent 69 0 R >>".to_string()));
    }
    let extra_refs: Vec<(u64, &str)> = extra_objects
        .iter()
        .map(|(id, s)| (*id, s.as_str()))
        .collect();

    let pdf_objstm = build_objstm_pdf(
        &[
            (69, "<< /Type /Pages /Count 5 /Parent 68 0 R /Kids [10 0 R 11 0 R 12 0 R 13 0 R 14 0 R] >>"),
            (70, "<< /Type /Pages /Count 7 /Parent 68 0 R /Kids [15 0 R 16 0 R 17 0 R 18 0 R 19 0 R 20 0 R 21 0 R] >>"),
            (68, "<< /Type /Pages /Count 12 /Kids [69 0 R 70 0 R] >>"),
        ],
        &extra_refs,
        2,
    );

    let (fmt, _mime, pages) =
        detect_and_validate(&pdf_objstm, Some("compressed-revisions.pdf")).expect("validate pdf");
    assert_eq!(fmt, DocumentFormat::Pdf);
    assert_eq!(
        pages,
        Some(12),
        "must resolve /Catalog -> /Pages /Count 12 inside FlateDecode ObjStm without double-counting incremental revisions"
    );

    // 2. Incremental revision without /Count field: deduplicate /Type /Page by object number
    let mut no_count_pdf = Vec::new();
    no_count_pdf.extend_from_slice(b"%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n");
    for _rev in 0..2 {
        for page_id in 3..=6 {
            no_count_pdf.extend_from_slice(
                format!("{} 0 obj\n<< /Type /Page /Parent 2 0 R >>\nendobj\n", page_id).as_bytes(),
            );
        }
        no_count_pdf.extend_from_slice(b"trailer\n<< /Root 1 0 R >>\n%%EOF\n");
    }
    let (_, _, no_count_pages) =
        detect_and_validate(&no_count_pdf, Some("no-count-revisions.pdf")).expect("validate");
    assert_eq!(
        no_count_pages,
        Some(4),
        "must deduplicate /Type /Page object numbers across incremental revisions"
    );

    // 3. Real extra-time-question-paper.pdf (if present in scratch fixtures) must report 12 pages, not 24
    let real_pdf_path = std::path::Path::new(
        r"C:\Users\Admin\.gemini\antigravity-cli\brain\99f37c87-8d99-40b6-9c8a-1f56b0269f9f\scratch\ielts-listening-test\extra-time-question-paper.pdf",
    );
    if real_pdf_path.exists() {
        let dir = tempdir().expect("tempdir");
        let manager = DocumentManager::new(dir.path());
        let meta = manager
            .import_document(real_pdf_path, None)
            .expect("import extra-time-question-paper.pdf");
        assert_eq!(
            meta.page_count,
            Some(12),
            "extra-time-question-paper.pdf has 12 pages (not 24)"
        );
    }

    // 4. Incremental revision updating /Pages /Count 12 -> 13 and ignoring fake `/Type /Page` in stream body
    let mut updated_rev_pdf = pdf_objstm.clone();
    let content_stream = b"90 0 obj\n<< /Length 31 >>\nstream\nBT /Type /Page /Count 99 ET\nendstream\nendobj\n";
    updated_rev_pdf.extend_from_slice(content_stream);
    updated_rev_pdf.extend_from_slice(
        b"68 0 obj\n<< /Type /Pages /Count 13 /Kids [69 0 R 70 0 R] >>\nendobj\ntrailer\n<< /Root 75 0 R >>\n%%EOF\n",
    );
    let (_, _, updated_pages) =
        detect_and_validate(&updated_rev_pdf, Some("updated-rev.pdf")).expect("validate");
    assert_eq!(
        updated_pages,
        Some(13),
        "latest incremental revision /Pages /Count 13 must override earlier 12 and ignore stream payload text"
    );

    // 5. Corrupt FlateDecode ObjStm must not panic or fail validation; falls back cleanly to Page objects
    let corrupt_objstm_pdf = b"%PDF-1.5\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n99 0 obj\n<< /Type /ObjStm /N 1 /First 4 /Filter /FlateDecode /Length 8 >>\nstream\nNOT_ZLIB\nendstream\nendobj\n3 0 obj\n<< /Type /Page >>\nendobj\n4 0 obj\n<< /Type /Page >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n";
    let (_, _, corrupt_fallback_pages) =
        detect_and_validate(corrupt_objstm_pdf, Some("corrupt-objstm.pdf")).expect("validate");
    assert_eq!(corrupt_fallback_pages, Some(2));
}

#[test]
fn test_sanitize_filename_preserves_nfd_combining_marks_and_hardens_windows_names() {
    // 1. Preserve macOS APFS NFD combining diacritics across all 4 combining ranges
    assert_eq!(
        sanitize_filename("QUY\u{0301}_BA\u{0300}I_TA\u{0323}\u{0302}P.docx"),
        "QUY\u{0301}_BA\u{0300}I_TA\u{0323}\u{0302}P.docx"
    );
    assert_eq!(
        sanitize_filename("ext\u{1DC0}_sym\u{20D0}_half\u{FE20}.txt"),
        "ext\u{1DC0}_sym\u{20D0}_half\u{FE20}.txt"
    );

    // 2. Strip trailing dots and spaces
    assert_eq!(sanitize_filename("report.pdf..."), "report.pdf");
    assert_eq!(sanitize_filename("notes.txt   "), "notes.txt");
    assert_eq!(sanitize_filename("draft. . "), "draft");

    // 3. Prefix Windows reserved device names with '_'
    assert_eq!(sanitize_filename("CON"), "_CON");
    assert_eq!(sanitize_filename("con.txt"), "_con.txt");
    assert_eq!(sanitize_filename("PRN.pdf"), "_PRN.pdf");
    assert_eq!(sanitize_filename("AUX"), "_AUX");
    assert_eq!(sanitize_filename("NUL. "), "_NUL");
    assert_eq!(sanitize_filename("com1.docx"), "_com1.docx");
    assert_eq!(sanitize_filename("COM9"), "_COM9");
    assert_eq!(sanitize_filename("lpt1.md"), "_lpt1.md");
    assert_eq!(sanitize_filename("LPT9.tar.gz"), "_LPT9.tar.gz");
    assert_eq!(sanitize_filename("console.txt"), "console.txt");
}

#[test]
fn test_rejects_macho_magic_bytes_and_macos_extensions() {
    let dir = tempdir().expect("tempdir");
    let manager = DocumentManager::new(dir.path());

    // macOS dangerous extensions
    for ext in ["app", "pkg", "dylib", "command", "APP", "Dylib"] {
        let filename = format!("payload.{}", ext);
        let err = manager
            .import_document_bytes(&filename, b"arbitrary content", None)
            .expect_err(&format!("extension .{} must be rejected", ext));
        assert!(
            err.to_string().contains("prohibited extension"),
            "expected prohibited extension error for {}, got: {}",
            filename,
            err
        );
    }

    // Mach-O 32/64/Fat magic bytes disguised as .pdf or .txt
    let macho_headers: [&[u8]; 6] = [
        &[0xFE, 0xED, 0xFA, 0xCE, 0x00, 0x00, 0x00, 0x0C],
        &[0xCE, 0xFA, 0xED, 0xFE, 0x07, 0x00, 0x00, 0x01],
        &[0xFE, 0xED, 0xFA, 0xCF, 0x00, 0x00, 0x00, 0x0C],
        &[0xCF, 0xFA, 0xED, 0xFE, 0x07, 0x00, 0x00, 0x01],
        &[0xCA, 0xFE, 0xBA, 0xBE, 0x00, 0x00, 0x00, 0x02],
        &[0xBE, 0xBA, 0xFE, 0xCA, 0x02, 0x00, 0x00, 0x00],
    ];
    for (idx, magic) in macho_headers.iter().enumerate() {
        let err = manager
            .import_document_bytes(&format!("spoofed_{}.pdf", idx), magic, None)
            .expect_err("Mach-O binary spoofed as .pdf must be rejected");
        assert!(
            err.to_string().contains("Mach-O"),
            "expected Mach-O rejection message, got: {}",
            err
        );
    }
}

#[test]
fn test_get_document_path_and_delete_document_fail_closed_when_canonicalize_fails() {
    let dir = tempdir().expect("tempdir");
    let storage_dir = dir.path().join("nested").join("storage");
    let manager = DocumentManager::new(&storage_dir);

    let meta = manager
        .import_document_bytes("safe.txt", b"hello world", None)
        .expect("import");

    // 1. Tamper stored_filename to point to an existing file outside sandbox
    let outside_file = dir.path().join("outside.txt");
    std::fs::write(&outside_file, b"must not be deleted").expect("write outside");

    let mut tampered = meta.clone();
    tampered.stored_filename = "../../outside.txt".to_string();
    manager
        .database()
        .save_document_metadata(&tampered)
        .expect("save tampered metadata");

    assert!(
        manager.get_document_path(meta.id).is_err(),
        "get_document_path must fail closed for sandbox escape"
    );
    assert!(
        manager.delete_document(meta.id).is_err(),
        "delete_document must fail closed for sandbox escape"
    );
    assert!(
        outside_file.exists(),
        "delete_document must NEVER delete a file outside the sandbox"
    );

    // 2. Restore normal metadata, then remove documents_dir so docs_dir.canonicalize() fails
    manager
        .database()
        .save_document_metadata(&meta)
        .expect("restore valid metadata");
    std::fs::remove_dir_all(manager.documents_dir()).expect("remove documents_dir");

    assert!(
        manager.get_document_path(meta.id).is_err(),
        "get_document_path must fail closed when canonicalize() fails"
    );
    assert!(
        manager.delete_document(meta.id).is_err(),
        "delete_document must fail closed when docs_dir.canonicalize() fails"
    );
}
