use std::fs;
use std::path::{Path, PathBuf};
use whisper_rs::{
    install_logging_hooks, DtwMode, DtwModelPreset, DtwParameters, WhisperContext,
    WhisperContextParameters,
};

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

    /// Loads a Whisper model from `models_dir` for offline CPU transcription with DTW enabled.
    pub fn load_model(&self, kind: ModelKind) -> Result<Box<dyn TranscriptionEngine>, TranscriptionError> {
        self.load_model_with_dtw(kind, true)
    }

    /// Loads a Whisper model from `models_dir` with configurable DTW alignment buffers.
    pub fn load_model_with_options(
        &self,
        kind: ModelKind,
        enable_dtw: bool,
    ) -> Result<Box<dyn TranscriptionEngine>, TranscriptionError> {
        self.load_model_with_dtw(kind, enable_dtw)
    }

    /// Loads a Whisper model from `models_dir` with explicit DTW control.
    pub fn load_model_with_dtw(
        &self,
        kind: ModelKind,
        enable_dtw: bool,
    ) -> Result<Box<dyn TranscriptionEngine>, TranscriptionError> {
        let path = self.find_model_file(&kind).ok_or_else(|| {
            let expected_path = self.models_dir.join(Self::standard_model_filename(&kind));
            TranscriptionError::ModelNotFound(format!(
                "Whisper model '{}' not found. Expected file at: {}",
                kind,
                expected_path.display()
            ))
        })?;

        self.load_model_from_file_with_dtw(path, Some(kind), enable_dtw)
    }

    /// Resolves the optimal Whisper DTW alignment-head preset for a given model file path
    /// and optional `ModelKind`. Uses the concrete filename first (to distinguish `.en` vs
    /// multilingual weights) and falls back to `ModelKind` or `TopMost { n_top: 2 }`.
    pub fn resolve_dtw_mode(path: &Path, kind: Option<&ModelKind>) -> DtwMode<'static> {
        let filename = path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or_default()
            .to_ascii_lowercase();

        if filename.contains("tiny.en") {
            return DtwMode::ModelPreset {
                model_preset: DtwModelPreset::TinyEn,
            };
        }
        if filename.contains("tiny") {
            return DtwMode::ModelPreset {
                model_preset: DtwModelPreset::Tiny,
            };
        }
        if filename.contains("base.en") {
            return DtwMode::ModelPreset {
                model_preset: DtwModelPreset::BaseEn,
            };
        }
        if filename.contains("base") {
            return DtwMode::ModelPreset {
                model_preset: DtwModelPreset::Base,
            };
        }
        if filename.contains("small.en") {
            return DtwMode::ModelPreset {
                model_preset: DtwModelPreset::SmallEn,
            };
        }
        if filename.contains("small") {
            return DtwMode::ModelPreset {
                model_preset: DtwModelPreset::Small,
            };
        }
        if filename.contains("medium.en") {
            return DtwMode::ModelPreset {
                model_preset: DtwModelPreset::MediumEn,
            };
        }
        if filename.contains("medium") {
            return DtwMode::ModelPreset {
                model_preset: DtwModelPreset::Medium,
            };
        }
        if filename.contains("turbo") {
            return DtwMode::ModelPreset {
                model_preset: DtwModelPreset::LargeV3Turbo,
            };
        }
        if filename.contains("large-v3") || filename.contains("large_v3") {
            return DtwMode::ModelPreset {
                model_preset: DtwModelPreset::LargeV3,
            };
        }
        if filename.contains("large-v2") || filename.contains("large_v2") {
            return DtwMode::ModelPreset {
                model_preset: DtwModelPreset::LargeV2,
            };
        }
        if filename.contains("large") {
            return DtwMode::ModelPreset {
                model_preset: DtwModelPreset::LargeV1,
            };
        }

        match kind {
            Some(ModelKind::TinyEn) => DtwMode::ModelPreset {
                model_preset: DtwModelPreset::TinyEn,
            },
            Some(ModelKind::BaseEn) => DtwMode::ModelPreset {
                model_preset: DtwModelPreset::BaseEn,
            },
            Some(ModelKind::SmallEn) => DtwMode::ModelPreset {
                model_preset: DtwModelPreset::SmallEn,
            },
            Some(ModelKind::MediumEn) => DtwMode::ModelPreset {
                model_preset: DtwModelPreset::MediumEn,
            },
            Some(ModelKind::Custom(_)) | None => DtwMode::TopMost { n_top: 2 },
        }
    }

    /// Loads a Whisper model directly from an explicit file path with DTW token timestamps enabled.
    pub fn load_model_from_file<P: AsRef<Path>>(
        &self,
        path: P,
        kind: Option<ModelKind>,
    ) -> Result<Box<dyn TranscriptionEngine>, TranscriptionError> {
        self.load_model_from_file_with_dtw(path, kind, true)
    }

    /// Loads a Whisper model directly from an explicit file path with configurable DTW support.
    pub fn load_model_from_file_with_options<P: AsRef<Path>>(
        &self,
        path: P,
        kind: Option<ModelKind>,
        enable_dtw: bool,
    ) -> Result<Box<dyn TranscriptionEngine>, TranscriptionError> {
        self.load_model_from_file_with_dtw(path, kind, enable_dtw)
    }

    /// Loads a Whisper model directly from an explicit file path with configurable DTW timestamps.
    pub fn load_model_from_file_with_dtw<P: AsRef<Path>>(
        &self,
        path: P,
        kind: Option<ModelKind>,
        enable_dtw: bool,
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

        // Helper to attempt context creation with a given DTW mode on CPU.
        // Note: bundled whisper.cpp skips DTW cross-attention QK capture when `flash_attn = true`,
        // so `flash_attn` must stay `false` whenever DTW is enabled.
        let try_init = |mode: DtwMode<'static>| {
            let mut params = WhisperContextParameters::default();
            params.use_gpu = false;
            params.flash_attn = false;
            let dtw_mem_size = if matches!(mode, DtwMode::None) {
                0
            } else {
                // Retain the default for models with many alignment heads.
                128 * 1024 * 1024
            };
            params.dtw_parameters = DtwParameters { mode, dtw_mem_size };
            WhisperContext::new_with_params(path_ref, params)
        };

        let context = if enable_dtw {
            let primary_dtw = Self::resolve_dtw_mode(path_ref, Some(&model_kind));
            // Try exact model DTW preset -> TopMost(2) fallback -> DtwMode::None fallback
            // so custom/non-standard models never fail to load while standard models get full DTW.
            try_init(primary_dtw.clone())
                .or_else(|_| {
                    if !matches!(primary_dtw, DtwMode::TopMost { .. }) {
                        try_init(DtwMode::TopMost { n_top: 2 })
                    } else {
                        try_init(DtwMode::None)
                    }
                })
                .or_else(|_| try_init(DtwMode::None))
        } else {
            try_init(DtwMode::None)
        }
        .map_err(|e| {
            TranscriptionError::ModelLoadError(format!(
                "Failed to initialize Whisper model from {}: {}",
                path_ref.display(),
                e
            ))
        })?;

        let engine = WhisperEngine::new(context, model_kind);
        Ok(Box::new(engine))
    }
}
