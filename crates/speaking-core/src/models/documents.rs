use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DocumentFormat {
    Pdf,
    Docx,
    Txt,
    Unknown,
}

impl std::fmt::Display for DocumentFormat {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Pdf => write!(f, "pdf"),
            Self::Docx => write!(f, "docx"),
            Self::Txt => write!(f, "txt"),
            Self::Unknown => write!(f, "unknown"),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct DocumentMetadata {
    pub id: Uuid,
    pub session_id: Option<Uuid>,
    pub original_filename: String,
    pub stored_filename: String,
    pub mime_type: String,
    pub format: DocumentFormat,
    pub file_size_bytes: u64,
    pub file_hash: String,
    pub page_count: Option<usize>,
    pub created_at: DateTime<Utc>,
}

/// Visual or text annotation on a specific page of an IELTS question document (e.g. PDF highlighter/freetext).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct DocumentAnnotation {
    pub id: Uuid,
    pub document_id: Uuid,
    pub page_number: usize,
    pub annotation_type: String,
    pub data_json: String,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

/// Client input payload for creating or updating a document annotation.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct DocumentAnnotationInput {
    pub id: Option<Uuid>,
    pub document_id: Uuid,
    pub page_number: usize,
    pub annotation_type: String,
    pub data_json: String,
}

/// Tracked version revision of a document (created on save/edit).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct DocumentRevision {
    pub id: Uuid,
    pub document_id: Uuid,
    pub revision_number: u32,
    pub file_hash: String,
    pub file_size_bytes: u64,
    pub summary: Option<String>,
    pub created_at: DateTime<Utc>,
}

/// Structured IELTS Cue Card prompt extracted or created for speaking practice.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct CueCardPrompt {
    pub id: Uuid,
    pub document_id: Option<Uuid>,
    pub session_id: Option<Uuid>,
    pub part: u8,
    pub topic: String,
    pub cue_questions: Vec<String>,
    pub preparation_notes: Option<String>,
    pub candidate_notes: Option<String>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

