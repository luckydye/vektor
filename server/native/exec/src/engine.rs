//! The job engine for JavaScript hosts. One callback answers every question the engine has, one
//! hears what happens; `scope` says whether the workflow or which of its jobs is meant.

use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use napi::bindgen_prelude::*;
use napi::threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode};
use napi_derive::napi;
use serde_json::{json, Map, Value as Json};
use vektor_jobs as jobs;

#[napi(object)]
pub struct EngineSettings {
    pub max_concurrent_jobs: u32,
    pub tools: Vec<String>,
    pub globals: String,
}

#[napi(object)]
pub struct JobSource {
    pub scope: String,
    pub script: String,
    pub inputs: Json,
    pub timeout_ms: Option<u32>,
    /// Set to run on a runner, which the host picks when asked to `send`.
    pub callback_url: Option<String>,
}

#[napi(object)]
pub struct HostRequest {
    /// `call`, `publish`, `send` or `resolve`.
    pub kind: String,
    pub scope: String,
    pub name: String,
    pub args: Vec<Json>,
}

#[napi(object)]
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

/// Answers `{ value }` or `{ error }` and never rejects.
type Ask = ThreadsafeFunction<HostRequest, Promise<Json>, HostRequest, Status, false>;
type Tell = ThreadsafeFunction<RunEvent, (), RunEvent, Status, false>;

#[derive(Clone)]
struct JsHost {
    ask: Arc<Ask>,
    tell: Arc<Tell>,
    scope: String,
}

impl JsHost {
    async fn ask(&self, kind: &str, name: &str, args: Vec<Json>) -> jobs::Result<Json> {
        let request = HostRequest {
            kind: kind.to_string(),
            scope: self.scope.clone(),
            name: name.to_string(),
            args,
        };
        let failed = |error: Error| jobs::Error::new(error.reason.to_string());
        let answer = self.ask.call_async(request).await.map_err(failed)?.await.map_err(failed)?;
        let Json::Object(mut answer) = answer else {
            return Err(jobs::Error::new("the host gave no answer"));
        };
        match answer.remove("error") {
            Some(Json::String(message)) => Err(jobs::Error(message)),
            _ => Ok(answer.remove("value").unwrap_or_default()),
        }
    }

    fn tell(&self, event: RunEvent) {
        self.tell.call(event, ThreadsafeFunctionCallMode::NonBlocking);
    }

    fn job(&self, source: JobSource) -> jobs::Job {
        let host = Arc::new(Self { scope: source.scope, ..self.clone() });
        let mut job = jobs::Job::new(source.script, object(source.inputs), host.clone());
        if let Some(ms) = source.timeout_ms {
            job.timeout = Duration::from_millis(ms.into());
        }
        if let Some(callback_url) = source.callback_url {
            job.placement = jobs::Placement::Remote { runner: host, callback_url };
        }
        job
    }
}

fn object(value: Json) -> Map<String, Json> {
    match value {
        Json::Object(object) => object,
        _ => Map::new(),
    }
}

#[async_trait]
impl jobs::Host for JsHost {
    async fn call(&self, name: &str, args: Vec<Json>) -> jobs::Result<Json> {
        self.ask("call", name, args).await
    }

    fn log(&self, line: &str) {
        self.tell(RunEvent { message: Some(line.to_string()), ..RunEvent::new("log", &self.scope) });
    }

    async fn publish(&self, outputs: Map<String, Json>) -> jobs::Result<Map<String, Json>> {
        Ok(object(self.ask("publish", "", vec![Json::Object(outputs)]).await?))
    }
}

#[async_trait]
impl jobs::Runner for JsHost {
    async fn send(&self, request: Json) -> jobs::Result<()> {
        self.ask("send", "", vec![request]).await.map(drop)
    }

    fn released(&self, with_result: bool) {
        self.tell(RunEvent { with_result: Some(with_result), ..RunEvent::new("released", &self.scope) });
    }
}

#[async_trait]
impl jobs::Jobs for JsHost {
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
        Ok(self.job(resolved))
    }
}

#[napi]
pub struct JobEngine {
    engine: jobs::Engine,
}

#[napi]
pub struct RunControl {
    control: jobs::Control,
}

#[napi]
impl RunControl {
    #[napi]
    pub fn cancel(&self) {
        self.control.cancel();
    }

    #[napi]
    pub fn touch(&self) {
        self.control.touch();
    }
}

#[napi(object)]
pub struct EngineStats {
    pub active: u32,
    pub waiting: u32,
    pub queued_total: f64,
    pub succeeded_total: f64,
    pub failed_total: f64,
}

#[napi]
impl JobEngine {
    #[napi(constructor)]
    pub fn new(settings: EngineSettings) -> Self {
        Self {
            engine: jobs::Engine::new(jobs::EngineOptions {
                max_concurrent_jobs: settings.max_concurrent_jobs as usize,
                tools: settings.tools.into_iter().collect(),
                globals: settings.globals,
            }),
        }
    }

    #[napi]
    pub fn stats(&self) -> EngineStats {
        let stats = self.engine.stats();
        EngineStats {
            active: stats.active as u32,
            waiting: stats.waiting as u32,
            queued_total: stats.queued_total as f64,
            succeeded_total: stats.succeeded_total as f64,
            failed_total: stats.failed_total as f64,
        }
    }

    #[napi]
    pub fn run(&self, source: JobSource, ask: Ask, tell: Tell) -> RunControl {
        self.start(source, ask, tell, |engine, source, host, control| async move {
            let scope = source.scope.clone();
            let result = engine.run(host.job(source), &control).await;
            RunEvent::ended(&scope, result.map(Json::Object))
        })
    }

    #[napi]
    pub fn run_workflow(&self, source: JobSource, resume: Json, ask: Ask, tell: Tell) -> RunControl {
        self.start(source, ask, tell, move |engine, source, host, control| async move {
            let scope = source.scope.clone();
            let workflow = jobs::Workflow {
                script: host.job(source),
                jobs: Arc::new(host),
                resume: object(resume),
            };
            let outcome = engine.run_workflow(workflow, &control).await;
            RunEvent {
                steps: Some(Json::Object(outcome.steps)),
                dropped_steps: Some(outcome.dropped_steps as u32),
                ..RunEvent::ended(&scope, outcome.result.map(Json::Object))
            }
        })
    }

    /// Runs something on a runner that is not a job; `source.inputs` is the request to send.
    #[napi]
    pub fn run_remote(&self, source: JobSource, ask: Ask, tell: Tell) -> Result<RunControl> {
        let callback_url = source
            .callback_url
            .clone()
            .ok_or_else(|| Error::from_reason("a remote run needs a callbackUrl"))?;
        Ok(self.start(source, ask, tell, |engine, source, host, control| async move {
            let host = Arc::new(host);
            let task = jobs::RemoteTask {
                request: object(source.inputs),
                runner: host.clone(),
                callback_url,
                host,
                timeout: source
                    .timeout_ms
                    .map(|ms| Duration::from_millis(ms.into()))
                    .unwrap_or(jobs::DEFAULT_TIMEOUT),
            };
            RunEvent::ended(&source.scope, engine.run_remote(task, &control).await)
        }))
    }

    /// `null` when there is no such run or the token is not its own.
    #[napi]
    pub async fn answer(
        &self,
        run_id: String,
        token: String,
        name: String,
        args: Vec<Json>,
    ) -> Option<Json> {
        self.engine.answer(&run_id, &token, &name, args).await
    }

    fn start<F, Fut>(&self, source: JobSource, ask: Ask, tell: Tell, work: F) -> RunControl
    where
        F: FnOnce(jobs::Engine, JobSource, JsHost, jobs::Control) -> Fut,
        Fut: std::future::Future<Output = RunEvent> + Send + 'static,
    {
        let host = JsHost { ask: Arc::new(ask), tell: Arc::new(tell), scope: source.scope.clone() };
        let control = jobs::Control::default();
        let work = work(self.engine.clone(), source, host.clone(), control.clone());
        spawn(async move {
            let ended = work.await;
            host.tell(ended);
        });
        RunControl { control }
    }
}
