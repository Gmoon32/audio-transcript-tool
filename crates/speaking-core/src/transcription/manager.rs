use std::fs;
use std::path::{Path, PathBuf};
use whisper_rs::{install_logging_hooks, WhisperContext, WhisperContextParameters};

use crate::errors::TranscriptionError;
use crate::models::transcription::{ModelConfig, ModelKind};
use crate::transcription::engine::{TranscriptionEngine, WhisperEngine};

/// Discovers, validates, and loads local Whisper models for offline CPU speech recognition.
#[derive(Debug, Clone)]
pub struct ModelManager {
    pub models_dir: PathBuf,
}

impl ModelManager {
    /// Initializes a `ModelManager` targeting the specified directory for model weights.
    pub fn new<P: AsRef<Path>>(models_dir: P) -> Self {
        Self {
            models_dir: models_dir.as_ref().to_path_buf(),
        }
    }

    /// Returns the models directory path.
    pub fn models_dir(&self) -> &Path {
        &self.models_dir
    }

    /// Ensures the models directory exists, creating parent directories if needed.
    pub fn ensure_models_dir(&self) -> Result<(), TranscriptionError> {
        if !self.models_dir.exists() {
            fs::create_dir_all(&self.models_dir).map_err(|e| {
                TranscriptionError::Internal(format!(
                    "Failed to create models directory at {}: {}",
                    self.models_dir.display(),
                    e
                ))
            })?;
        }
        Ok(())
    }

    /// Returns the standard canonical filename for a given model kind.
    pub fn standard_model_filename(kind: &ModelKind) -> &'static str {
        match kind {
            ModelKind::TinyEn => "ggml-tiny.en.bin",
            ModelKind::BaseEn => "ggml-base.en.bin",
            ModelKind::SmallEn => "ggml-small.en.bin",
            ModelKind::MediumEn => "ggml-medium.en.bin",
            ModelKind::Custom(_) => "custom.bin",
        }
    }

    /// Returns list of acceptable filenames for a given model kind.
    fn candidate_filenames(kind: &ModelKind) -> Vec<String> {
        match kind {
            ModelKind::TinyEn => vec![
                "ggml-tiny.en.bin".to_string(),
                "tiny.en.bin".to_string(),
                "ggml-tiny.bin".to_string(),
                "tiny.bin".to_string(),
            ],
            ModelKind::BaseEn => vec![
                "ggml-base.en.bin".to_string(),
                "base.en.bin".to_string(),
                "ggml-base.bin".to_string(),
                "base.bin".to_string(),
            ],
            ModelKind::SmallEn => vec![
                "ggml-small.en.bin".to_string(),
                "small.en.bin".to_string(),
            ],
            ModelKind::MediumEn => vec![
                "ggml-medium.en.bin".to_string(),
                "medium.en.bin".to_string(),
            ],
            ModelKind::Custom(ref name) => {
                if name.ends_with(".bin") {
                    vec![name.clone()]
                } else {
                    vec![format!("{}.bin", name), name.clone()]
                }
            }
        }
    }

    /// Searches `models_dir` for an existing file matching the requested model kind.
    pub fn find_model_file(&self, kind: &ModelKind) -> Option<PathBuf> {
        let candidates = Self::candidate_filenames(kind);
        for candidate in candidates {
            let candidate_path = self.models_dir.join(&candidate);
            if candidate_path.is_file() {
                return Some(candidate_path);
            }
        }
        None
    }

    /// Returns true if the model file is downloaded and present on local disk.
    pub fn is_model_available(&self, kind: &ModelKind) -> bool {
        self.find_model_file(kind).is_some()
    }

    /// Discovers all available and supported Whisper models in `models_dir`.
    pub fn list_available_models(&self) -> Vec<ModelConfig> {
        let mut results = Vec::new();

        // 1. Standard IELTS models
        let standard_kinds = [
            ModelKind::TinyEn,
            ModelKind::BaseEn,
            ModelKind::SmallEn,
            ModelKind::MediumEn,
        ];

        for kind in standard_kinds {
            if let Some(path) = self.find_model_file(&kind) {
                let size = fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
                results.push(ModelConfig {
                    kind,
                    model_path: path.to_string_lossy().to_string(),
                    is_downloaded: true,
                    file_size_bytes: size,
                });
            } else {
                let default_path = self.models_dir.join(Self::standard_model_filename(&kind));
                results.push(ModelConfig {
                    kind,
                    model_path: default_path.to_string_lossy().to_string(),
                    is_downloaded: false,
                    file_size_bytes: 0,
                });
            }
        }

        // 2. Discover any additional custom `.bin` files in models_dir
        if let Ok(entries) = fs::read_dir(&self.models_dir) {
            for entry in entries.flatten() {
                let path = entry.path();
                if path.is_file() {
                    let file_name = path
                        .file_name()
                        .and_then(|n| n.to_str())
                        .unwrap_or_default();
                    if file_name.ends_with(".bin") {
                        // Check if already covered by standard kinds
                        let already_added = results.iter().any(|c| {
                            Path::new(&c.model_path)
                                .file_name()
                                .and_then(|n| n.to_str())
                                == Some(file_name)
                        });

                        if !already_added {
                            let size = fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
                            results.push(ModelConfig {
                                kind: ModelKind::Custom(file_name.to_string()),
                                model_path: path.to_string_lossy().to_string(),
                                is_downloaded: true,
                                file_size_bytes: size,
                            });
                        }
                    }
                }
            }
        }

        results
    }

    /// Loads a Whisper model from `models_dir` for offline CPU transcription.
    pub fn load_model(&self, kind: ModelKind) -> Result<Box<dyn TranscriptionEngine>, TranscriptionError> {
        let path = self.find_model_file(&kind).ok_or_else(|| {
            let expected_path = self.models_dir.join(Self::standard_model_filename(&kind));
            TranscriptionError::ModelNotFound(format!(
                "Whisper model '{}' not found. Expected file at: {}",
                kind,
                expected_path.display()
            ))
        })?;

        self.load_model_from_file(path, Some(kind))
    }

    /// Loads a Whisper model directly from an explicit file path.
    pub fn load_model_from_file<P: AsRef<Path>>(
        &self,
        path: P,
        kind: Option<ModelKind>,
    ) -> Result<Box<dyn TranscriptionEngine>, TranscriptionError> {
        let path_ref = path.as_ref();
        if !path_ref.is_file() {
            return Err(TranscriptionError::ModelNotFound(format!(
                "Model file not found at: {}",
                path_ref.display()
            )));
        }

        // Suppress C++ runtime stdout spam
        install_logging_hooks();

        // Configure parameters strictly for offline CPU execution
        let mut params = WhisperContextParameters::default();
        params.use_gpu = false;

        let context = WhisperContext::new_with_params(path_ref, params).map_err(|e| {
            TranscriptionError::ModelLoadError(format!(
                "Failed to initialize Whisper model from {}: {}",
                path_ref.display(),
                e
            ))
        })?;

        let model_kind = kind.unwrap_or_else(|| {
            let filename = path_ref
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("custom.bin");
            if filename.contains("tiny.en") || filename.contains("tiny") {
                ModelKind::TinyEn
            } else if filename.contains("base.en") || filename.contains("base") {
                ModelKind::BaseEn
            } else if filename.contains("small.en") || filename.contains("small") {
                ModelKind::SmallEn
            } else if filename.contains("medium.en") || filename.contains("medium") {
                ModelKind::MediumEn
            } else {
                ModelKind::Custom(filename.to_string())
            }
        });

        let engine = WhisperEngine::new(context, model_kind);
        Ok(Box::new(engine))
    }
}
