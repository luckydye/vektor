//! Runs that happen on another machine. The runner gets a request and calls back for everything
//! it cannot do itself, its logs and its result included.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use serde_json::{json, Map, Value};
use subtle::ConstantTimeEq;
use tokio::sync::oneshot;
use tokio::time::Instant;

use crate::engine::Control;
use crate::functions::hex;
use crate::{bytes, Error, Host, Result};

/// The way to a runner.
#[async_trait]
pub trait Runner: Send + Sync {
    /// Delivers the request; the result arrives through [`crate::Engine::answer`].
    async fn send(&self, request: Value) -> Result<()>;

    /// The run is over. Without a result the runner may still be working on it and should stop.
    fn released(&self, with_result: bool);
}

pub struct RemoteTask {
    pub request: Map<String, Value>,
    pub runner: Arc<dyn Runner>,
    /// Calls go to `<callback_url>/<run id>/call`.
    pub callback_url: String,
    pub host: Arc<dyn Host>,
    /// How long the runner may stay silent; every call starts it anew.
    pub timeout: Duration,
}

struct LiveRun {
    token: String,
    host: Arc<dyn Host>,
    control: Control,
    result: Mutex<Option<oneshot::Sender<Value>>>,
}

#[derive(Default)]
pub struct RemoteRuns(Mutex<HashMap<String, Arc<LiveRun>>>);

/// Ends the run on every way out, a dropped future included.
struct Lease<'a> {
    runs: &'a RemoteRuns,
    id: String,
    runner: Arc<dyn Runner>,
    with_result: bool,
}

impl Drop for Lease<'_> {
    fn drop(&mut self) {
        self.runs.0.lock().expect("remote runs poisoned").remove(&self.id);
        self.runner.released(self.with_result);
    }
}

fn random_hex(bytes: usize) -> Result<String> {
    let mut random = vec![0; bytes];
    getrandom::fill(&mut random).map_err(|error| Error::new(format!("no entropy: {error}")))?;
    Ok(hex(&random))
}

impl RemoteRuns {
    pub async fn run(&self, task: RemoteTask, control: &Control) -> Result<Value> {
        let RemoteTask { mut request, runner, callback_url, host, timeout } = task;
        let (id, token) = (random_hex(16)?, random_hex(32)?);
        request.insert("runId".into(), json!(id));
        request.insert(
            "host".into(),
            json!({ "url": format!("{callback_url}/{id}/call"), "token": token }),
        );

        let (finish, mut finished) = oneshot::channel();
        let run = LiveRun { token, host, control: control.clone(), result: Mutex::new(Some(finish)) };
        self.0.lock().expect("remote runs poisoned").insert(id.clone(), Arc::new(run));
        let mut lease = Lease { runs: self, id, runner: runner.clone(), with_result: false };

        let mut sending = runner.send(Value::Object(request));
        let mut sent = false;
        let deadline = tokio::time::sleep(timeout);
        tokio::pin!(deadline);
        loop {
            tokio::select! {
                biased;
                _ = control.cancelled.cancelled() => return Err(Error::cancelled()),
                result = &mut finished => {
                    lease.with_result = true;
                    return result.map_err(|_| Error::new("the run ended without a result"));
                }
                _ = control.touched.notified() => deadline.as_mut().reset(Instant::now() + timeout),
                _ = &mut deadline => {
                    return Err(Error::new(format!("timed out after {}ms", timeout.as_millis())));
                }
                delivery = &mut sending, if !sent => {
                    delivery?;
                    sent = true;
                }
            }
        }
    }

    pub async fn answer(&self, run_id: &str, token: &str, name: &str, args: Vec<Value>) -> Option<Value> {
        let run = self.0.lock().expect("remote runs poisoned").get(run_id).cloned()?;
        if !bool::from(run.token.as_bytes().ct_eq(token.as_bytes())) {
            return None;
        }
        run.control.touch();
        let answer = match name {
            "touch" => Ok(Value::Null),
            "log" => {
                run.host.log(&bytes::text(args.first()));
                Ok(Value::Null)
            }
            "result" => run.finish(args.into_iter().next()),
            _ => tokio::select! {
                _ = run.control.cancelled.cancelled() => Err(Error::cancelled()),
                answer = run.host.call(name, args) => answer,
            },
        };
        run.control.touch();
        Some(match answer {
            Ok(value) => json!({ "value": value }),
            Err(Error(message)) => json!({ "error": message }),
        })
    }
}

impl LiveRun {
    fn finish(&self, result: Option<Value>) -> Result<Value> {
        let Some(result @ Value::Object(_)) = result else {
            return Err(Error::new("result takes an object"));
        };
        // Only the first result counts, which makes it safe for a runner to retry.
        if let Some(finish) = self.result.lock().expect("result poisoned").take() {
            let _ = finish.send(result);
        }
        Ok(Value::Null)
    }
}
