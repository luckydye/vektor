//! The embedding model compiled into the core: bge-small-en-v1.5, 384 dimensions, no network.

use std::sync::Arc;

use async_trait::async_trait;
use fastembed::{
    InitOptionsUserDefined, Pooling, QuantizationMode, TextEmbedding, TokenizerFiles,
    UserDefinedEmbeddingModel,
};
use tokio::sync::Mutex;

use crate::search::embedding::Embedder;
use crate::{Error, Result};

/// Stored beside every vector, so changing it re-embeds all documents.
pub const LOCAL_MODEL: &str =
    "Qdrant/bge-small-en-v1.5-onnx-Q@c32e6154d1bb7a0e47c5e745fd895e7700f44385";

/// The license texts a binary carrying the model has to ship.
pub const LOCAL_MODEL_LICENSES: [&str; 2] = [
    include_str!("../../licenses/Qdrant-bge-small-en-v1.5-onnx-Q-Apache-2.0.txt"),
    include_str!("../../licenses/BAAI-bge-small-en-v1.5-MIT.txt"),
];

/// Loads the model on the first call and embeds one batch at a time.
#[derive(Default)]
pub struct LocalEmbedder {
    pub model: Arc<Mutex<Option<TextEmbedding>>>,
}

fn load_model() -> Result<TextEmbedding> {
    let model = UserDefinedEmbeddingModel::new(
        include_bytes!("../../models/model_optimized.onnx").to_vec(),
        TokenizerFiles {
            tokenizer_file: include_bytes!("../../models/tokenizer.json").to_vec(),
            config_file: include_bytes!("../../models/config.json").to_vec(),
            special_tokens_map_file: include_bytes!("../../models/special_tokens_map.json").to_vec(),
            tokenizer_config_file: include_bytes!("../../models/tokenizer_config.json").to_vec(),
        },
    )
    .with_pooling(Pooling::Cls)
    .with_quantization(QuantizationMode::Static);
    TextEmbedding::try_new_from_user_defined(model, InitOptionsUserDefined::new())
        .map_err(|error| Error::other(format!("Loading the embedding model failed: {error}")))
}

fn normalize(vector: Vec<f32>) -> Vec<f32> {
    let magnitude = vector.iter().map(|value| value * value).sum::<f32>().sqrt();
    if magnitude == 0.0 {
        return vector;
    }
    vector.into_iter().map(|value| value / magnitude).collect()
}

#[async_trait]
impl Embedder for LocalEmbedder {
    fn model(&self) -> &str {
        LOCAL_MODEL
    }

    async fn embed(&self, texts: &[String]) -> Result<Vec<Vec<f32>>> {
        let texts = texts.to_vec();
        let mut loaded = self.model.clone().lock_owned().await;
        tokio::task::spawn_blocking(move || {
            let model = match &mut *loaded {
                Some(model) => model,
                empty => empty.insert(load_model()?),
            };
            let vectors = model
                .embed(texts, None)
                .map_err(|error| Error::other(format!("Embedding failed: {error}")))?;
            Ok(vectors.into_iter().map(normalize).collect())
        })
        .await
        .map_err(|error| Error::other(format!("Embedding failed: {error}")))?
    }
}
