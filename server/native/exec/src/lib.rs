#![deny(clippy::all)]

mod engine;
mod module;
mod run;

use std::collections::HashMap;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::mpsc::Sender;
use std::sync::{LazyLock, Mutex};

use napi::bindgen_prelude::*;
use napi::threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode};
use napi_derive::napi;
use serde_json::Value as Json;
use vektor_jobs::vm::sync_eval::{eval_sync, SyncGlobals};
use vektor_jobs::vm::{spawn, VmCommand, VmConfig, VmEventKind};

#[napi(object)]
pub struct JsExecGlobals {
    pub argv: Vec<String>,
    pub cwd: String,
    pub env: Vec<Vec<String>>,
    pub platform: String,
    pub version: String,
}

#[napi(object)]
pub struct JsExecOptions {
    pub timeout_ms: Option<u32>,
    pub filename: Option<String>,
}

#[napi(object)]
pub struct JsExecResult {
    pub stdout: String,
    pub stderr: String,
    pub exit_code: i32,
}

#[napi]
pub fn eval_js_sync(
    code: String,
    globals: JsExecGlobals,
    options: Option<JsExecOptions>,
) -> JsExecResult {
    let timeout_ms = options
        .as_ref()
        .and_then(|o| o.timeout_ms)
        .unwrap_or(10_000) as u64;
    let filename = options
        .and_then(|o| o.filename)
        .unwrap_or_else(|| "js-exec".to_string());

    let sg = SyncGlobals {
        argv: globals.argv,
        cwd: globals.cwd,
        env: globals
            .env
            .into_iter()
            .filter_map(|pair| {
                if pair.len() == 2 {
                    Some((pair[0].clone(), pair[1].clone()))
                } else {
                    None
                }
            })
            .collect(),
        platform: globals.platform,
        version: globals.version,
    };

    let result = eval_sync(code, sg, None, timeout_ms, filename);

    JsExecResult {
        stdout: result.stdout,
        stderr: result.stderr,
        exit_code: result.exit_code,
    }
}

#[napi]
pub fn parse_js_module(source: String) -> Result<Json> {
    module::parse(&source).map_err(Error::from_reason)
}

#[napi(object)]
pub struct VmOptions {
    pub timeout_ms: Option<u32>,
    pub loop_iteration_limit: Option<u32>,
    pub stack_size_mb: Option<u32>,
}

#[napi(object)]
pub struct VmEvent {
    pub r#type: String,
    pub call_id: Option<String>,
    pub name: Option<String>,
    pub args: Option<Json>,
    pub bytes: Option<Buffer>,
    pub message: Option<String>,
    pub output: Option<Json>,
}

impl From<VmEventKind> for VmEvent {
    fn from(event: VmEventKind) -> Self {
        let mut base = VmEvent {
            r#type: String::new(),
            call_id: None,
            name: None,
            args: None,
            bytes: None,
            message: None,
            output: None,
        };
        match event {
            VmEventKind::Log { message } => {
                base.r#type = "log".to_string();
                base.message = Some(message);
            }
            VmEventKind::Call {
                call_id,
                name,
                args,
                bytes,
            } => {
                base.r#type = "call".to_string();
                base.call_id = Some(call_id);
                base.name = Some(name);
                base.args = Some(args);
                base.bytes = bytes.map(Buffer::from);
            }
            VmEventKind::Done { output } => {
                base.r#type = "done".to_string();
                base.output = Some(output);
            }
            VmEventKind::Error { message } => {
                base.r#type = "error".to_string();
                base.message = Some(message);
            }
        }
        base
    }
}

#[napi]
pub fn vm_create(
    prelude: String,
    code: String,
    inputs: Json,
    options: Option<VmOptions>,
    on_event: ThreadsafeFunction<VmEvent, (), VmEvent, Status, false>,
) -> Result<u32> {
    let options = options.unwrap_or(VmOptions {
        timeout_ms: None,
        loop_iteration_limit: None,
        stack_size_mb: None,
    });
    let defaults = VmConfig::default();
    let config = VmConfig {
        timeout_ms: options.timeout_ms.map(u64::from).unwrap_or(defaults.timeout_ms),
        loop_iteration_limit: options
            .loop_iteration_limit
            .map(u64::from)
            .unwrap_or(defaults.loop_iteration_limit),
        stack_size: options
            .stack_size_mb
            .map(|mb| mb.max(1) as usize * 1024 * 1024)
            .unwrap_or(defaults.stack_size),
    };

    static NEXT: AtomicU32 = AtomicU32::new(1);
    let id = NEXT.fetch_add(1, Ordering::Relaxed);
    // Held until the VM is registered, so that its end cannot be missed.
    let mut vms = VMS.lock().expect("VM registry poisoned");
    let commands = spawn(prelude, code, inputs, config, move |event| {
        let ended = matches!(event, VmEventKind::Done { .. } | VmEventKind::Error { .. });
        let listening = on_event.call(event.into(), ThreadsafeFunctionCallMode::NonBlocking) == Status::Ok;
        if ended || !listening {
            VMS.lock().expect("VM registry poisoned").remove(&id);
        }
        listening
    })
    .map_err(|error| Error::from_reason(format!("could not start VM thread: {error}")))?;
    vms.insert(id, commands);
    Ok(id)
}

static VMS: LazyLock<Mutex<HashMap<u32, Sender<VmCommand>>>> = LazyLock::new(Mutex::default);

fn send_command(id: u32, command: VmCommand) {
    if let Some(vm) = VMS.lock().expect("VM registry poisoned").get(&id) {
        // A VM that just ended no longer reads its commands.
        let _ = vm.send(command);
    }
}

#[napi]
pub fn vm_resolve(id: u32, call_id: String, value: Json) {
    send_command(id, VmCommand::Resolve { call_id, value });
}

#[napi]
pub fn vm_resolve_bytes(id: u32, call_id: String, bytes: Buffer) {
    send_command(
        id,
        VmCommand::ResolveBytes {
            call_id,
            bytes: bytes.as_ref().to_vec(),
        },
    );
}

#[napi]
pub fn vm_reject(id: u32, call_id: String, message: String) {
    send_command(id, VmCommand::Reject { call_id, message });
}

#[napi]
pub fn vm_touch(id: u32) {
    send_command(id, VmCommand::Touch);
}

#[napi]
pub fn vm_destroy(id: u32) {
    send_command(id, VmCommand::Abort);
}
