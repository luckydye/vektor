use serde_json::{json, Map, Value};

use super::workflow_artifacts::{
    read_workflow_artifact, workflow_artifact_key, write_workflow_artifact, WorkflowArtifactKind,
};
use crate::db::SpaceStore;
use crate::secrets::{decrypt_secret, encrypt_secret, EncryptedSecret, SecretsKey};
use crate::Result;
use crate::wire;

pub type WorkflowStepCache = Map<String, Value>;

#[derive(Debug, Clone, PartialEq, Default)]
pub struct WorkflowResumeState {
    pub inputs: Map<String, Value>,
    pub steps: WorkflowStepCache,
}

pub const MAX_STEP_BYTES: usize = 256 * 1024;
pub const MAX_CACHE_BYTES: usize = 8 * 1024 * 1024;

pub fn step_cache_key(extension_id: &str, job_id: &str, inputs: &Map<String, Value>) -> String {
    let canonical =
        wire::stringify(&json!([extension_id, job_id, wire::stringify_sorted(&Value::Object(inputs.clone()))]));
    crate::digest::sha256_hex(canonical)
}

pub fn coerce_step_cache(value: &Value) -> WorkflowStepCache {
    let mut out = Map::new();
    if let Some(entries) = value.as_object() {
        for (key, entry) in entries {
            if entry.is_object() {
                out.insert(key.clone(), entry.clone());
            }
        }
    }
    out
}

#[derive(Debug, Clone, Default)]
pub struct StepCacheWriter {
    steps: Map<String, Value>,
    bytes: usize,
    dropped: usize,
}

impl StepCacheWriter {
    pub fn new(seed: &WorkflowStepCache) -> Self {
        let mut writer = Self::default();
        for (key, value) in seed {
            writer.record(key, value.clone());
        }
        writer
    }

    pub fn record(&mut self, key: &str, value: Value) {
        if self.steps.contains_key(key) {
            return;
        }
        let size = wire::stringify(&value).len();
        if size > MAX_STEP_BYTES || self.bytes + size > MAX_CACHE_BYTES {
            self.dropped += 1;
            return;
        }
        self.steps.insert(key.to_owned(), value);
        self.bytes += size;
    }

    pub fn snapshot(&self) -> WorkflowStepCache {
        self.steps.clone()
    }

    pub fn dropped_steps(&self) -> usize {
        self.dropped
    }
}

pub fn seal_resume_state(key: &SecretsKey, state: &WorkflowResumeState) -> Result<Value> {
    let plain = wire::stringify(&json!({
        "inputs": Value::Object(state.inputs.clone()),
        "steps": Value::Object(state.steps.clone()),
    }));
    let sealed = encrypt_secret(key, &plain)?;
    Ok(json!({
        "v": 1,
        "ciphertext": sealed.ciphertext,
        "iv": sealed.iv,
        "authTag": sealed.auth_tag,
    }))
}

pub fn open_resume_state(key: &SecretsKey, value: &Value) -> Option<WorkflowResumeState> {
    let record = value.as_object()?;
    if record.get("v") != Some(&json!(1)) {
        return None;
    }
    let ciphertext = record.get("ciphertext")?.as_str()?;
    let iv = record.get("iv")?.as_str()?;
    let auth_tag = record.get("authTag")?.as_str()?;

    let enc = EncryptedSecret {
        ciphertext: ciphertext.to_owned(),
        iv: iv.to_owned(),
        auth_tag: auth_tag.to_owned(),
    };
    let plain = decrypt_secret(key, &enc).ok()?;
    let parsed: Value = serde_json::from_str(&plain).ok()?;
    let parsed = parsed.as_object()?;
    let inputs = match parsed.get("inputs") {
        Some(Value::Object(inputs)) => inputs.clone(),
        _ => Map::new(),
    };
    let steps = parsed.get("steps").map(coerce_step_cache).unwrap_or_default();
    Some(WorkflowResumeState { inputs, steps })
}

pub async fn write_run_resume_state(s: &SpaceStore, run_id: &str, state: &WorkflowResumeState) -> Result<()> {
    let sealed = seal_resume_state(s.deps().secrets_key()?, state)?;
    write_workflow_artifact(s, run_id, WorkflowArtifactKind::Resume, &sealed).await?;
    Ok(())
}

pub async fn read_run_resume_state(
    s: &SpaceStore,
    run_id: &str,
) -> Result<Option<WorkflowResumeState>> {
    let key = s.deps().secrets_key()?;
    let value = read_workflow_artifact::<Value>(
        s,
        &workflow_artifact_key(run_id, WorkflowArtifactKind::Resume),
    )
    .await?;
    Ok(value.and_then(|value| open_resume_state(key, &value)))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn obj(v: Value) -> Map<String, Value> {
        v.as_object().unwrap().clone()
    }

    #[test]
    fn step_keys_ignore_key_order() {
        let a = step_cache_key("ext", "job", &obj(json!({ "x": 1, "y": [1, 2] })));
        let b = step_cache_key("ext", "job", &obj(json!({ "y": [1, 2], "x": 1 })));
        let c = step_cache_key("ext", "other", &obj(json!({ "x": 1, "y": [1, 2] })));
        assert_eq!(a, b);
        assert_ne!(a, c);
        assert_eq!(a.len(), 64);
    }

    #[test]
    fn coerces_untrusted_caches() {
        let cache = coerce_step_cache(&json!({ "a": { "v": 1 }, "b": [1], "c": "s", "d": null }));
        assert_eq!(cache.len(), 1);
        assert!(cache.contains_key("a"));
        assert!(coerce_step_cache(&json!([1])).is_empty());
        assert!(coerce_step_cache(&json!(null)).is_empty());
    }

    #[test]
    fn writer_enforces_budget_and_dedupes() {
        let mut writer = StepCacheWriter::default();
        writer.record("a", json!({ "ok": true }));
        writer.record("a", json!({ "ok": false }));
        assert_eq!(writer.snapshot()["a"], json!({ "ok": true }));
        let big = "x".repeat(MAX_STEP_BYTES + 1);
        writer.record("big", json!({ "v": big }));
        assert_eq!(writer.dropped_steps(), 1);
        assert_eq!(writer.snapshot().len(), 1);

        let mut seed = Map::new();
        seed.insert("s".to_owned(), json!({ "n": 1 }));
        let carried = StepCacheWriter::new(&seed);
        assert_eq!(carried.snapshot().len(), 1);
    }

    #[test]
    fn resume_state_round_trips_encrypted() {
        let key = SecretsKey::from_auth_secret("auth-secret").unwrap();
        let state = WorkflowResumeState {
            inputs: obj(json!({ "token": "raw-secret" })),
            steps: obj(json!({ "k": { "out": 1 } })),
        };
        let sealed = seal_resume_state(&key, &state).unwrap();
        assert_eq!(sealed["v"], json!(1));
        assert!(!sealed.to_string().contains("raw-secret"));
        assert_eq!(open_resume_state(&key, &sealed), Some(state));

        let other = SecretsKey::from_auth_secret("different").unwrap();
        assert_eq!(open_resume_state(&other, &sealed), None);
        assert_eq!(open_resume_state(&key, &json!({ "v": 2 })), None);
        assert_eq!(open_resume_state(&key, &json!("nope")), None);
    }
}
