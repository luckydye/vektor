//! The job engine for JavaScript hosts, as WebAssembly. It only keeps track of runs; the scripts
//! run on runners.

#[path = "../../exec/src/run.rs"]
mod run;

use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context, Poll};

use async_trait::async_trait;
use js_sys::{Function, Promise, Uint8Array, JSON};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::Value as Json;
use vektor_jobs as jobs;
use wasm_bindgen::prelude::*;
use wasm_bindgen_futures::{spawn_local, JsFuture};

use run::{HostRequest, JobSource, Link, RunEvent};

type Js<T> = Result<T, JsValue>;

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(js_namespace = crypto, js_name = getRandomValues)]
    fn get_random_values(into: &Uint8Array);
}

#[no_mangle]
unsafe extern "Rust" fn __getrandom_v03_custom(
    address: *mut u8,
    length: usize,
) -> Result<(), getrandom::Error> {
    let random = Uint8Array::new_with_length(length as u32);
    get_random_values(&random);
    random.copy_to(std::slice::from_raw_parts_mut(address, length));
    Ok(())
}

fn to_js(value: &impl Serialize) -> Js<JsValue> {
    let text = serde_json::to_string(value).map_err(|error| js_sys::Error::new(&error.to_string()))?;
    JSON::parse(&text)
}

fn from_js<T: DeserializeOwned>(value: &JsValue) -> Js<T> {
    let text = String::from(JSON::stringify(value)?);
    Ok(serde_json::from_str(&text).map_err(|error| js_sys::Error::new(&error.to_string()))?)
}

struct JsLink {
    ask: Function,
    tell: Function,
}

// One isolate is one thread.
unsafe impl Send for JsLink {}
unsafe impl Sync for JsLink {}

struct Answer(JsFuture);
unsafe impl Send for Answer {}

impl Future for Answer {
    type Output = jobs::Result<Json>;

    fn poll(mut self: Pin<&mut Self>, context: &mut Context<'_>) -> Poll<Self::Output> {
        Pin::new(&mut self.0).poll(context).map(|answer| answer.and_then(|answer| from_js(&answer)).map_err(failed))
    }
}

fn failed(error: JsValue) -> jobs::Error {
    match error.dyn_ref::<js_sys::Error>() {
        Some(error) => jobs::Error::new(String::from(error.message())),
        None => jobs::Error::new(format!("{error:?}")),
    }
}

impl JsLink {
    fn send(&self, request: &HostRequest) -> Js<Answer> {
        let asked = self.ask.call1(&JsValue::NULL, &to_js(request)?)?;
        Ok(Answer(asked.dyn_into::<Promise>()?.into()))
    }
}

#[async_trait]
impl Link for JsLink {
    async fn ask(&self, request: HostRequest) -> jobs::Result<Json> {
        let answer = self.send(&request).map_err(failed)?;
        answer.await
    }

    fn tell(&self, event: RunEvent) {
        let told = to_js(&event).and_then(|event| self.tell.call1(&JsValue::NULL, &event));
        if let Err(error) = told {
            wasm_bindgen::throw_val(error);
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct EngineSettings {
    max_concurrent_jobs: usize,
    globals: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct EngineStats {
    active: usize,
    waiting: usize,
    queued_total: u64,
    succeeded_total: u64,
    failed_total: u64,
}

#[wasm_bindgen]
pub struct RunControl(jobs::Control);

#[wasm_bindgen]
impl RunControl {
    pub fn cancel(&self) {
        self.0.cancel();
    }

    pub fn touch(&self) {
        self.0.touch();
    }
}

#[wasm_bindgen]
pub struct JobEngine(jobs::Engine);

#[wasm_bindgen]
impl JobEngine {
    #[wasm_bindgen(constructor)]
    pub fn new(settings: JsValue) -> Js<JobEngine> {
        let EngineSettings { max_concurrent_jobs, globals } = from_js(&settings)?;
        let options = jobs::EngineOptions { max_concurrent_jobs, globals, ..Default::default() };
        Ok(Self(jobs::Engine::new(options)))
    }

    pub fn stats(&self) -> Js<JsValue> {
        let stats = self.0.stats();
        to_js(&EngineStats {
            active: stats.active,
            waiting: stats.waiting,
            queued_total: stats.queued_total,
            succeeded_total: stats.succeeded_total,
            failed_total: stats.failed_total,
        })
    }

    pub fn run(&self, source: JsValue, ask: Function, tell: Function) -> Js<RunControl> {
        self.start(from_js(&source)?, None, ask, tell)
    }

    #[wasm_bindgen(js_name = runWorkflow)]
    pub fn run_workflow(
        &self,
        source: JsValue,
        resume: JsValue,
        ask: Function,
        tell: Function,
    ) -> Js<RunControl> {
        self.start(from_js(&source)?, Some(from_js(&resume)?), ask, tell)
    }

    /// Runs something on a runner that is not a job; `source.inputs` is the request to send.
    #[wasm_bindgen(js_name = runRemote)]
    pub fn run_remote(&self, source: JsValue, ask: Function, tell: Function) -> Js<RunControl> {
        let source: JobSource = from_js(&source)?;
        let callback_url = source
            .callback_url
            .clone()
            .ok_or_else(|| js_sys::Error::new("a remote run needs a callbackUrl"))?;
        let control = jobs::Control::default();
        let link = Arc::new(JsLink { ask, tell });
        spawn_local(run::run_remote(self.0.clone(), source, callback_url, link, control.clone()));
        Ok(RunControl(control))
    }

    /// `null` when there is no such run or the token is not its own.
    pub async fn answer(&self, run_id: String, token: String, name: String, args: JsValue) -> Js<JsValue> {
        let args: Vec<Json> = from_js(&args)?;
        to_js(&self.0.clone().answer(&run_id, &token, &name, args).await)
    }
}

impl JobEngine {
    fn start(&self, source: JobSource, resume: Option<Json>, ask: Function, tell: Function) -> Js<RunControl> {
        let control = jobs::Control::default();
        let link = Arc::new(JsLink { ask, tell });
        spawn_local(run::run(self.0.clone(), source, resume, link, control.clone()));
        Ok(RunControl(control))
    }
}
