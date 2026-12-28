//! The job engine for JavaScript hosts, on Node-API.

use std::sync::Arc;

use async_trait::async_trait;
use napi::bindgen_prelude::*;
use napi::threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode};
use napi_derive::napi;
use serde_json::Value as Json;
use vektor_jobs as jobs;

use crate::run::{self, HostRequest, JobSource, Link, RunEvent};

/// Answers `{ value }` or `{ error }` and never rejects.
type Ask = ThreadsafeFunction<HostRequest, Promise<Json>, HostRequest, Status, false>;
type Tell = ThreadsafeFunction<RunEvent, (), RunEvent, Status, false>;

struct JsLink {
    ask: Ask,
    tell: Tell,
}

#[async_trait]
impl Link for JsLink {
    async fn ask(&self, request: HostRequest) -> jobs::Result<Json> {
        let failed = |error: Error| jobs::Error::new(error.reason.to_string());
        self.ask.call_async(request).await.map_err(failed)?.await.map_err(failed)
    }

    fn tell(&self, event: RunEvent) {
        self.tell.call(event, ThreadsafeFunctionCallMode::NonBlocking);
    }
}

#[napi(object)]
pub struct EngineSettings {
    pub max_concurrent_jobs: u32,
    pub tools: Vec<String>,
    pub globals: String,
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
        self.start(source, None, ask, tell)
    }

    #[napi]
    pub fn run_workflow(&self, source: JobSource, resume: Json, ask: Ask, tell: Tell) -> RunControl {
        self.start(source, Some(resume), ask, tell)
    }

    /// Runs something on a runner that is not a job; `source.inputs` is the request to send.
    #[napi]
    pub fn run_remote(&self, source: JobSource, ask: Ask, tell: Tell) -> Result<RunControl> {
        let callback_url = source
            .callback_url
            .clone()
            .ok_or_else(|| Error::from_reason("a remote run needs a callbackUrl"))?;
        let control = jobs::Control::default();
        let link = Arc::new(JsLink { ask, tell });
        spawn(run::run_remote(self.engine.clone(), source, callback_url, link, control.clone()));
        Ok(RunControl { control })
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

    fn start(&self, source: JobSource, resume: Option<Json>, ask: Ask, tell: Tell) -> RunControl {
        let control = jobs::Control::default();
        let link = Arc::new(JsLink { ask, tell });
        spawn(run::run(self.engine.clone(), source, resume, link, control.clone()));
        RunControl { control }
    }
}
