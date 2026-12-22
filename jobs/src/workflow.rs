//! A script that runs jobs, and can later pick up where it stopped.

use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};

use crate::bytes::{object, text};
use crate::engine::{Control, Engine, Job};
use crate::functions::hex;
use crate::{Error, Host, Result};

const MAX_STEP_BYTES: usize = 256 * 1024;
const MAX_KEPT_BYTES: usize = 8 * 1024 * 1024;

/// Finds the jobs a workflow asks for by name.
#[async_trait]
pub trait Jobs: Send + Sync {
    /// The job's log lines go to the workflow, not to the host of the returned job.
    async fn resolve(&self, package: &str, job: &str, inputs: Map<String, Value>) -> Result<Job>;
}

pub struct Workflow {
    pub script: Job,
    pub jobs: Arc<dyn Jobs>,
    /// The `steps` of the run to resume; a step found here is not run again.
    pub resume: Map<String, Value>,
}

pub struct Outcome {
    pub result: Result<Map<String, Value>>,
    /// Outputs of the finished steps, for a later run to resume from.
    pub steps: Map<String, Value>,
    /// How many steps were too large to keep and run again on resume.
    pub dropped_steps: usize,
}

impl Engine {
    pub async fn run_workflow(&self, workflow: Workflow, control: &Control) -> Outcome {
        let Workflow { mut script, jobs, resume } = workflow;
        let mut kept = Kept::default();
        for (key, outputs) in &resume {
            kept.keep(key, outputs);
        }
        let host: Arc<dyn Host> =
            Arc::new(WorkflowHost { host: script.host.clone(), control: control.clone() });
        let steps = Arc::new(Steps {
            jobs,
            resume,
            kept: Mutex::new(kept),
            host: host.clone(),
            control: control.clone(),
        });
        script.host = host;
        let result = self.execute(script, Some(steps.clone()), control).await;
        let kept = std::mem::take(&mut *steps.kept.lock().expect("steps poisoned"));
        Outcome { result, steps: kept.steps, dropped_steps: kept.dropped }
    }
}

/// Any line, a step's included, shows that the workflow is alive.
struct WorkflowHost {
    host: Arc<dyn Host>,
    control: Control,
}

#[async_trait]
impl Host for WorkflowHost {
    async fn call(&self, name: &str, args: Vec<Value>) -> Result<Value> {
        self.host.call(name, args).await
    }

    fn log(&self, line: &str) {
        self.host.log(line);
        self.control.touch();
    }

    async fn publish(&self, outputs: Map<String, Value>) -> Result<Map<String, Value>> {
        self.host.publish(outputs).await
    }
}

struct StepHost {
    name: String,
    host: Arc<dyn Host>,
    workflow: Arc<dyn Host>,
}

#[async_trait]
impl Host for StepHost {
    async fn call(&self, name: &str, args: Vec<Value>) -> Result<Value> {
        self.host.call(name, args).await
    }

    fn log(&self, line: &str) {
        self.workflow.log(&format!("[{}] {line}", self.name));
    }

    async fn publish(&self, outputs: Map<String, Value>) -> Result<Map<String, Value>> {
        self.host.publish(outputs).await
    }
}

#[derive(Default)]
struct Kept {
    steps: Map<String, Value>,
    bytes: usize,
    dropped: usize,
}

impl Kept {
    fn keep(&mut self, key: &str, outputs: &Value) {
        if self.steps.contains_key(key) {
            return;
        }
        let size = outputs.to_string().len();
        if size > MAX_STEP_BYTES || self.bytes + size > MAX_KEPT_BYTES {
            self.dropped += 1;
            return;
        }
        self.bytes += size;
        self.steps.insert(key.to_string(), outputs.clone());
    }
}

pub(crate) struct Steps {
    jobs: Arc<dyn Jobs>,
    resume: Map<String, Value>,
    kept: Mutex<Kept>,
    host: Arc<dyn Host>,
    control: Control,
}

impl Steps {
    pub async fn run(&self, engine: &Engine, args: Vec<Value>) -> Result<Value> {
        let (package, job) = (text(args.first()), text(args.get(1)));
        if package.is_empty() || job.is_empty() {
            return Err(Error::new("runJob(extensionId, jobId, inputs?) requires an extension and job id"));
        }
        let inputs = object(args.into_iter().nth(2));
        let name = format!("{package}/{job}");
        let key = step_key(&package, &job, &inputs);
        if let Some(outputs) = self.resume.get(&key) {
            self.host.log(&format!("[{name}] resume: replayed cached result (skipped)"));
            return Ok(outputs.clone());
        }

        let mut resolved = self.jobs.resolve(&package, &job, inputs).await?;
        resolved.host =
            Arc::new(StepHost { name, host: resolved.host, workflow: self.host.clone() });
        let outputs = engine.run(resolved, &self.control.child()).await?;
        let outputs =
            Value::Object(outputs.into_iter().map(|(name, value)| (name, plain(value))).collect());
        self.kept.lock().expect("steps poisoned").keep(&key, &outputs);
        Ok(outputs)
    }
}

/// A typed output `{ type, url | value }` as the next step wants it: just the URL or the text.
fn plain(output: Value) -> Value {
    let field = match output.get("type").and_then(Value::as_str) {
        Some("file" | "blob") => "url",
        Some("text") => "value",
        _ => return output,
    };
    output.get(field).cloned().unwrap_or_default()
}

fn step_key(package: &str, job: &str, inputs: &Map<String, Value>) -> String {
    let mut canonical = String::new();
    write_canonical(&Value::Object(inputs.clone()), &mut canonical);
    hex(&Sha256::digest(json!([package, job, canonical]).to_string()))
}

/// JSON with sorted keys and numbers as JavaScript prints them, so equal inputs share a key.
fn write_canonical(value: &Value, out: &mut String) {
    match value {
        Value::Object(object) => {
            let mut entries: Vec<_> = object.iter().collect();
            entries.sort_by_key(|(key, _)| *key);
            out.push('{');
            for (index, (key, value)) in entries.into_iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                out.push_str(&json!(key).to_string());
                out.push(':');
                write_canonical(value, out);
            }
            out.push('}');
        }
        Value::Array(items) => {
            out.push('[');
            for (index, item) in items.iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                write_canonical(item, out);
            }
            out.push(']');
        }
        Value::Number(number) => match number.as_f64() {
            Some(float) if float.fract() == 0.0 && float.abs() < 1e21 => {
                out.push_str(&format!("{}", float as i128));
            }
            _ => out.push_str(&number.to_string()),
        },
        other => out.push_str(&other.to_string()),
    }
}
