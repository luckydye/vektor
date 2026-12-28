use std::collections::HashSet;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use serde_json::{json, Map, Value};
#[cfg(feature = "local")]
use tokio::sync::mpsc;
use tokio::sync::{Notify, Semaphore};
#[cfg(feature = "local")]
use tokio::task::JoinSet;
use tokio_util::sync::CancellationToken;

use crate::bytes::object;
use crate::remote::{RemoteRuns, RemoteTask, Runner};
#[cfg(feature = "local")]
use crate::scratch::Scratch;
#[cfg(feature = "local")]
use crate::vm::{self, VmCommand, VmConfig, VmEventKind};
use crate::workflow::Steps;
use crate::{functions, prelude, Error, Host, Result};

pub const DEFAULT_TIMEOUT: Duration = Duration::from_secs(15 * 60);

pub struct EngineOptions {
    /// Workflow scripts do not count, as they mostly wait for the jobs they started.
    pub max_concurrent_jobs: usize,
    /// Command line tools a script may run in its scratch directory.
    pub tools: HashSet<String>,
    /// JavaScript `(call, request) => ({ ... })` naming the host's own functions for scripts.
    pub globals: String,
}

impl Default for EngineOptions {
    fn default() -> Self {
        Self { max_concurrent_jobs: 5, tools: HashSet::new(), globals: "() => ({})".to_string() }
    }
}

#[derive(Clone)]
pub enum Placement {
    /// In the sandbox of this process.
    #[cfg(feature = "local")]
    Local,
    Remote { runner: Arc<dyn Runner>, callback_url: String },
}

pub struct Job {
    pub script: String,
    pub inputs: Map<String, Value>,
    pub host: Arc<dyn Host>,
    /// How long the run may stay silent; a log line starts it anew.
    pub timeout: Duration,
    pub placement: Placement,
}

impl Job {
    #[cfg(feature = "local")]
    pub fn new(script: impl Into<String>, inputs: Map<String, Value>, host: Arc<dyn Host>) -> Self {
        Self { script: script.into(), inputs, host, timeout: DEFAULT_TIMEOUT, placement: Placement::Local }
    }
}

/// The caller's hold on a run in progress.
#[derive(Clone, Default)]
pub struct Control {
    pub(crate) cancelled: CancellationToken,
    pub(crate) touched: Arc<Notify>,
}

impl Control {
    pub fn cancel(&self) {
        self.cancelled.cancel();
    }

    /// Starts the run's timeout anew.
    pub fn touch(&self) {
        self.touched.notify_one();
    }

    /// Cancelled along with this one, but with a timeout of its own.
    pub(crate) fn child(&self) -> Self {
        Self { cancelled: self.cancelled.child_token(), touched: Arc::default() }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Stats {
    pub active: usize,
    pub waiting: usize,
    pub queued_total: u64,
    pub succeeded_total: u64,
    pub failed_total: u64,
}

struct Inner {
    options: EngineOptions,
    slots: Semaphore,
    waiting: AtomicUsize,
    queued: AtomicU64,
    succeeded: AtomicU64,
    failed: AtomicU64,
    remote: RemoteRuns,
}

#[derive(Clone)]
pub struct Engine(Arc<Inner>);

impl Engine {
    pub fn new(options: EngineOptions) -> Self {
        Self(Arc::new(Inner {
            slots: Semaphore::new(options.max_concurrent_jobs),
            options,
            waiting: AtomicUsize::new(0),
            queued: AtomicU64::new(0),
            succeeded: AtomicU64::new(0),
            failed: AtomicU64::new(0),
            remote: RemoteRuns::default(),
        }))
    }

    pub fn stats(&self) -> Stats {
        Stats {
            active: self.0.options.max_concurrent_jobs - self.0.slots.available_permits(),
            waiting: self.0.waiting.load(Ordering::Relaxed),
            queued_total: self.0.queued.load(Ordering::Relaxed),
            succeeded_total: self.0.succeeded.load(Ordering::Relaxed),
            failed_total: self.0.failed.load(Ordering::Relaxed),
        }
    }

    /// Runs one job once a slot is free, and returns its outputs.
    pub async fn run(&self, job: Job, control: &Control) -> Result<Map<String, Value>> {
        self.0.queued.fetch_add(1, Ordering::Relaxed);
        let outcome = self.run_in_slot(job, control).await;
        let counter = if outcome.is_ok() { &self.0.succeeded } else { &self.0.failed };
        counter.fetch_add(1, Ordering::Relaxed);
        outcome
    }

    async fn run_in_slot(&self, job: Job, control: &Control) -> Result<Map<String, Value>> {
        let waiting = Waiting::new(&self.0.waiting);
        let _slot = tokio::select! {
            biased;
            _ = control.cancelled.cancelled() => return Err(Error::new("Job cancelled")),
            slot = self.0.slots.acquire() => slot.map_err(|_| Error::new("the engine is closed"))?,
        };
        drop(waiting);
        self.execute(job, None, control).await
    }

    /// Runs something on a runner that is not a job, such as an agent's turn. `task.request` is
    /// sent with the run's id and the address for its calls, and the runner's result is returned.
    pub async fn run_remote(&self, task: RemoteTask, control: &Control) -> Result<Value> {
        self.0.remote.run(task, control).await
    }

    /// Passes on a call a runner made to a run's callback URL. `None` when there is no such run
    /// or the token is not its own; otherwise `{ value }` or `{ error }`.
    pub async fn answer(&self, run_id: &str, token: &str, name: &str, args: Vec<Value>) -> Option<Value> {
        self.0.remote.answer(run_id, token, name, args).await
    }

    pub(crate) async fn execute(
        &self,
        job: Job,
        steps: Option<Arc<Steps>>,
        control: &Control,
    ) -> Result<Map<String, Value>> {
        if control.cancelled.is_cancelled() {
            return Err(Error::cancelled());
        }
        let Job { script, inputs, host, timeout, placement } = job;
        let guest = Arc::new(Guest {
            engine: self.clone(),
            host: host.clone(),
            #[cfg(feature = "local")]
            scratch: match placement {
                Placement::Local => Some(Scratch::new()?),
                Placement::Remote { .. } => None,
            },
            steps,
            declared: Mutex::new(None),
        });
        let returned = match placement {
            #[cfg(feature = "local")]
            Placement::Local => {
                self.run_in_sandbox(script, Value::Object(inputs), timeout, &guest, control).await?
            }
            Placement::Remote { runner, callback_url } => {
                let request = object(Some(json!({
                    "kind": "job",
                    "script": script,
                    "inputs": inputs,
                    "prelude": prelude::runner(&self.0.options.globals),
                })));
                let task = RemoteTask { request, runner, callback_url, host: guest.clone(), timeout };
                let mut result = object(Some(self.0.remote.run(task, control).await?));
                match result.remove("error") {
                    None => result.remove("output").unwrap_or_default(),
                    Some(Value::String(message)) => return Err(Error(message)),
                    Some(other) => return Err(Error(other.to_string())),
                }
            }
        };
        let declared = guest.declared.lock().expect("outputs poisoned").take();
        match declared {
            Some(outputs) => Ok(outputs),
            None => host.publish(object(Some(returned))).await,
        }
    }

    #[cfg(feature = "local")]
    async fn run_in_sandbox(
        &self,
        script: String,
        inputs: Value,
        timeout: Duration,
        guest: &Arc<Guest>,
        control: &Control,
    ) -> Result<Value> {
        let (emit, mut events) = mpsc::unbounded_channel();
        let config = VmConfig { timeout_ms: timeout.as_millis() as u64, ..VmConfig::default() };
        let prelude = prelude::sandbox(&self.0.options.globals);
        let vm = vm::spawn(prelude, script, inputs, config, move |event| emit.send(event).is_ok())?;
        // The VM reports its own end, so a command it no longer reads can be dropped.
        let tell = |command| drop(vm.send(command));

        let mut calls: JoinSet<()> = JoinSet::new();
        let mut cancelling = false;
        loop {
            tokio::select! {
                _ = control.cancelled.cancelled(), if !cancelling => {
                    cancelling = true;
                    calls.abort_all();
                    tell(VmCommand::Abort);
                }
                _ = control.touched.notified() => tell(VmCommand::Touch),
                Some(finished) = calls.join_next() => {
                    if let Err(error) = finished {
                        if error.is_panic() {
                            return Err(Error::new(format!("a host function panicked: {error}")));
                        }
                    }
                }
                event = events.recv() => match event {
                    None => return Err(Error::new("the script's sandbox crashed")),
                    Some(VmEventKind::Done { output }) => return Ok(output),
                    Some(VmEventKind::Error { message }) => return Err(Error(message)),
                    Some(VmEventKind::Log { message }) => {
                        guest.host.log(&message);
                        tell(VmCommand::Touch);
                    }
                    Some(VmEventKind::Call { call_id, name, args, .. }) if !cancelling => {
                        let (guest, vm) = (guest.clone(), vm.clone());
                        calls.spawn(async move {
                            let args = match args { Value::Array(args) => args, _ => Vec::new() };
                            let _ = vm.send(match guest.call(&name, args).await {
                                Ok(value) => VmCommand::Resolve { call_id, value },
                                Err(Error(message)) => VmCommand::Reject { call_id, message },
                            });
                        });
                    }
                    Some(VmEventKind::Call { .. }) => {}
                },
            }
        }
    }
}

struct Waiting<'a>(&'a AtomicUsize);

impl<'a> Waiting<'a> {
    fn new(count: &'a AtomicUsize) -> Self {
        count.fetch_add(1, Ordering::Relaxed);
        Self(count)
    }
}

impl Drop for Waiting<'_> {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::Relaxed);
    }
}

/// Everything a script can reach: the engine's functions first, then the host's.
struct Guest {
    engine: Engine,
    host: Arc<dyn Host>,
    /// Missing for a run elsewhere, whose runner brings its own disk and network.
    #[cfg(feature = "local")]
    scratch: Option<Scratch>,
    steps: Option<Arc<Steps>>,
    declared: Mutex<Option<Map<String, Value>>>,
}

#[async_trait]
impl Host for Guest {
    async fn call(&self, name: &str, args: Vec<Value>) -> Result<Value> {
        match (name, &self.steps) {
            ("output", _) => {
                let outputs = self.host.publish(object(args.into_iter().next())).await?;
                *self.declared.lock().expect("outputs poisoned") = Some(outputs);
                return Ok(Value::Null);
            }
            ("runJob", Some(steps)) => return steps.run(&self.engine, args).await,
            _ => {}
        }
        if let Some(answer) = functions::call(name, &args).await {
            return answer;
        }
        #[cfg(feature = "local")]
        if let Some(scratch) = &self.scratch {
            return match scratch.call(&self.engine.0.options.tools, name, &args).await {
                Some(answer) => answer,
                None => self.host.call(name, args).await,
            };
        }
        if name == "exec" || name == "fetch" || name.starts_with("scratch") {
            return Err(Error::new(format!("\"{name}\" is not available in this job")));
        }
        self.host.call(name, args).await
    }

    fn log(&self, line: &str) {
        self.host.log(line);
    }
}
