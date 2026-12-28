//! A run of the job engine as JavaScript sees it, whichever binding it goes through. One callback
//! answers every question the engine has, one hears what happens; `scope` says whether the workflow
//! or which of its jobs is meant.

use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use serde_json::{json, Map, Value as Json};
use vektor_jobs as jobs;

#[cfg_attr(not(target_family = "wasm"), napi_derive::napi(object))]
#[cfg_attr(target_family = "wasm", derive(serde::Deserialize, serde::Serialize), serde(rename_all = "camelCase"))]
pub struct JobSource {
    pub scope: String,
    pub script: String,
    pub inputs: Json,
    pub timeout_ms: Option<u32>,
    /// Set to run on a runner, which the host picks when asked to `send`.
    pub callback_url: Option<String>,
}

#[cfg_attr(not(target_family = "wasm"), napi_derive::napi(object))]
#[cfg_attr(target_family = "wasm", derive(serde::Deserialize, serde::Serialize), serde(rename_all = "camelCase"))]
pub struct HostRequest {
    /// `call`, `publish`, `send` or `resolve`.
    pub kind: String,
    pub scope: String,
    pub name: String,
    pub args: Vec<Json>,
}

#[cfg_attr(not(target_family = "wasm"), napi_derive::napi(object))]
#[cfg_attr(target_family = "wasm", derive(serde::Deserialize, serde::Serialize), serde(rename_all = "camelCase"))]
pub struct RunEvent {
    /// `log`, `released` or `ended`.
    pub r#type: String,
    pub scope: String,
    pub message: Option<String>,
    pub with_result: Option<bool>,
    pub output: Option<Json>,
    pub error: Option<String>,
    pub steps: Option<Json>,
    pub dropped_steps: Option<u32>,
}

impl RunEvent {
    fn new(kind: &str, scope: &str) -> Self {
        Self {
            r#type: kind.to_string(),
            scope: scope.to_string(),
            message: None,
            with_result: None,
            output: None,
            error: None,
            steps: None,
            dropped_steps: None,
        }
    }

    fn ended(scope: &str, result: jobs::Result<Json>) -> Self {
        let mut event = Self::new("ended", scope);
        match result {
            Ok(output) => event.output = Some(output),
            Err(error) => event.error = Some(error.0),
        }
        event
    }
}

/// How a binding reaches the JavaScript that started a run.
#[async_trait]
pub trait Link: Send + Sync + 'static {
    /// Answers `{ value }` or `{ error }`.
    async fn ask(&self, request: HostRequest) -> jobs::Result<Json>;
    fn tell(&self, event: RunEvent);
}

pub struct JsHost<L> {
    pub link: Arc<L>,
    pub scope: String,
}

impl<L: Link> JsHost<L> {
    fn scoped(&self, scope: String) -> Self {
        Self { link: self.link.clone(), scope }
    }

    async fn ask(&self, kind: &str, name: &str, args: Vec<Json>) -> jobs::Result<Json> {
        let request = HostRequest {
            kind: kind.to_string(),
            scope: self.scope.clone(),
            name: name.to_string(),
            args,
        };
        let answer = self.link.ask(request).await?;
        let Json::Object(mut answer) = answer else {
            return Err(jobs::Error::new("the host gave no answer"));
        };
        match answer.remove("error") {
            Some(Json::String(message)) => Err(jobs::Error(message)),
            _ => Ok(answer.remove("value").unwrap_or_default()),
        }
    }

    fn job(&self, source: JobSource) -> jobs::Result<jobs::Job> {
        let host = Arc::new(self.scoped(source.scope));
        let placement = match source.callback_url {
            Some(callback_url) => jobs::Placement::Remote { runner: host.clone(), callback_url },
            #[cfg(not(target_family = "wasm"))]
            None => jobs::Placement::Local,
            #[cfg(target_family = "wasm")]
            None => return Err(jobs::Error::new("a job needs a runner here")),
        };
        Ok(jobs::Job {
            script: source.script,
            inputs: object(source.inputs),
            host,
            timeout: timeout(source.timeout_ms),
            placement,
        })
    }
}

fn timeout(ms: Option<u32>) -> Duration {
    ms.map_or(jobs::DEFAULT_TIMEOUT, |ms| Duration::from_millis(ms.into()))
}

fn object(value: Json) -> Map<String, Json> {
    match value {
        Json::Object(object) => object,
        _ => Map::new(),
    }
}

#[async_trait]
impl<L: Link> jobs::Host for JsHost<L> {
    async fn call(&self, name: &str, args: Vec<Json>) -> jobs::Result<Json> {
        self.ask("call", name, args).await
    }

    fn log(&self, line: &str) {
        self.link.tell(RunEvent { message: Some(line.to_string()), ..RunEvent::new("log", &self.scope) });
    }

    async fn publish(&self, outputs: Map<String, Json>) -> jobs::Result<Map<String, Json>> {
        Ok(object(self.ask("publish", "", vec![Json::Object(outputs)]).await?))
    }
}

#[async_trait]
impl<L: Link> jobs::Runner for JsHost<L> {
    async fn send(&self, request: Json) -> jobs::Result<()> {
        self.ask("send", "", vec![request]).await.map(drop)
    }

    fn released(&self, with_result: bool) {
        self.link.tell(RunEvent { with_result: Some(with_result), ..RunEvent::new("released", &self.scope) });
    }
}

#[async_trait]
impl<L: Link> jobs::Jobs for JsHost<L> {
    async fn resolve(&self, package: &str, job: &str, inputs: Map<String, Json>) -> jobs::Result<jobs::Job> {
        let args = vec![json!(package), json!(job), Json::Object(inputs)];
        let mut source = object(self.ask("resolve", "", args).await?);
        let mut text = |name: &str| match source.remove(name) {
            Some(Json::String(text)) => Some(text),
            _ => None,
        };
        let missing = |name: &str| jobs::Error::new(format!("a resolved job needs its {name}"));
        let resolved = JobSource {
            scope: text("scope").ok_or_else(|| missing("scope"))?,
            script: text("script").ok_or_else(|| missing("script"))?,
            callback_url: text("callbackUrl"),
            timeout_ms: source.get("timeoutMs").and_then(Json::as_u64).map(|ms| ms as u32),
            inputs: source.remove("inputs").unwrap_or_default(),
        };
        self.job(resolved)
    }
}

/// Runs the job, or the workflow when there is a state to resume from, and tells how it ended.
pub async fn run<L: Link>(
    engine: jobs::Engine,
    source: JobSource,
    resume: Option<Json>,
    link: Arc<L>,
    control: jobs::Control,
) {
    let scope = source.scope.clone();
    let host = JsHost { link: link.clone(), scope: scope.clone() };
    link.tell(match (host.job(source), resume) {
        (Err(error), _) => RunEvent::ended(&scope, Err(error)),
        (Ok(job), None) => {
            RunEvent::ended(&scope, engine.run(job, &control).await.map(Json::Object))
        }
        (Ok(script), Some(resume)) => {
            let workflow =
                jobs::Workflow { script, jobs: Arc::new(host), resume: object(resume) };
            let outcome = engine.run_workflow(workflow, &control).await;
            RunEvent {
                steps: Some(Json::Object(outcome.steps)),
                dropped_steps: Some(outcome.dropped_steps as u32),
                ..RunEvent::ended(&scope, outcome.result.map(Json::Object))
            }
        }
    });
}

/// Has a runner do something that is not a job; `source.inputs` is the request to send.
pub async fn run_remote<L: Link>(
    engine: jobs::Engine,
    source: JobSource,
    callback_url: String,
    link: Arc<L>,
    control: jobs::Control,
) {
    let host = Arc::new(JsHost { link: link.clone(), scope: source.scope.clone() });
    let task = jobs::RemoteTask {
        request: object(source.inputs),
        runner: host.clone(),
        callback_url,
        host,
        timeout: timeout(source.timeout_ms),
    };
    link.tell(RunEvent::ended(&source.scope, engine.run_remote(task, &control).await));
}
