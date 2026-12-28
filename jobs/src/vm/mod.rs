//! One script, one Boa context, one thread. The host talks to it over a channel.

pub mod marshal;
pub mod sync_eval;
mod web;

use std::collections::{HashMap, VecDeque};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::time::{Duration, Instant};

use boa_engine::{
    builtins::promise::{PromiseState, ResolvingFunctions},
    js_string,
    object::builtins::{JsPromise, JsUint8Array},
    property::Attribute,
    vm::RuntimeLimits,
    Context, JsNativeError, JsValue, NativeFunction, Source,
};
use boa_gc::{Finalize, Gc, GcRefCell, Trace};
use serde_json::Value as Json;

use self::marshal::{js_to_json, json_to_js, read_bytes};
use crate::bytes::{base64_decode, base64_encode};

const TEXT_CODECS: &str = include_str!("text_codecs.js");

const DEFAULT_TIMEOUT_MS: u64 = 15 * 60 * 1000;
const DEFAULT_LOOP_ITERATION_LIMIT: u64 = 50_000_000;
const DEFAULT_STACK_SIZE: usize = 16 * 1024 * 1024;


pub enum VmCommand {
    Resolve { call_id: String, value: Json },
    ResolveBytes { call_id: String, bytes: Vec<u8> },
    Reject { call_id: String, message: String },
    Touch,
    Abort,
}

pub enum VmEventKind {
    Log { message: String },
    Call {
        call_id: String,
        name: String,
        args: Json,
        bytes: Option<Vec<u8>>,
    },
    Done { output: Json },
    Error { message: String },
}

pub struct VmConfig {
    pub timeout_ms: u64,
    pub loop_iteration_limit: u64,
    pub stack_size: usize,
}

impl Default for VmConfig {
    fn default() -> Self {
        Self {
            timeout_ms: DEFAULT_TIMEOUT_MS,
            loop_iteration_limit: DEFAULT_LOOP_ITERATION_LIMIT,
            stack_size: DEFAULT_STACK_SIZE,
        }
    }
}


/// Starts the script on its own thread. `emit` answers whether the host still listens.
pub fn spawn(
    prelude: String,
    code: String,
    inputs: Json,
    config: VmConfig,
    emit: impl Fn(VmEventKind) -> bool + Send + 'static,
) -> std::io::Result<Sender<VmCommand>> {
    let (commands, received) = mpsc::channel();
    std::thread::Builder::new()
        .name("vektor-jobs-vm".to_string())
        .stack_size(config.stack_size)
        .spawn(move || run_vm(prelude, code, inputs, config, received, emit))?;
    Ok(commands)
}


#[derive(Trace, Finalize)]
struct PendingCall {
    call_id: String,
    name: String,
    args_json: String,
    bytes: Option<Vec<u8>>,
    resolvers: Option<ResolvingFunctions>,
}


pub struct Vm {
    context: Context,
    top_promise: Option<JsPromise>,
    logs: Gc<GcRefCell<VecDeque<String>>>,
    pending: Gc<GcRefCell<VecDeque<PendingCall>>>,
    in_flight: HashMap<String, ResolvingFunctions>,
}

#[cfg(not(target_family = "wasm"))]
fn new_context() -> Result<Context, String> {
    Ok(Context::default())
}

/// WebAssembly has no clock of its own, so the module's host provides one.
#[cfg(target_family = "wasm")]
fn new_context() -> Result<Context, String> {
    #[link(wasm_import_module = "env")]
    extern "C" {
        fn now() -> f64;
    }
    struct HostClock;
    impl boa_engine::context::time::Clock for HostClock {
        fn now(&self) -> boa_engine::context::time::JsInstant {
            let ms = self.system_time_millis() as u64;
            boa_engine::context::time::JsInstant::new(ms / 1000, (ms % 1000) as u32 * 1_000_000)
        }
        fn system_time_millis(&self) -> i64 {
            unsafe { now() as i64 }
        }
    }
    let builder = Context::builder().clock(std::rc::Rc::new(HostClock));
    builder.build().map_err(|error| error.to_string())
}

impl Vm {
    pub fn new(prelude: &str, code: &str, inputs: &Json, config: &VmConfig) -> Result<Self, String> {
        let logs: Gc<GcRefCell<VecDeque<String>>> = Gc::new(GcRefCell::new(VecDeque::new()));
        let pending: Gc<GcRefCell<VecDeque<PendingCall>>> =
            Gc::new(GcRefCell::new(VecDeque::new()));
        let counter: Gc<GcRefCell<u64>> = Gc::new(GcRefCell::new(0));

        let mut context = new_context()?;

        web::register(&mut context)?;

        let mut limits = RuntimeLimits::default();
        limits.set_loop_iteration_limit(config.loop_iteration_limit);
        context.set_runtime_limits(limits);

        let pending_cap = pending.clone();
        let counter_cap = counter.clone();
        let host_call = unsafe {
            NativeFunction::from_closure_with_captures(
                |_, args, (pending, counter), context| {
                    let Some(name) = args.first() else {
                        return Err(JsNativeError::typ()
                            .with_message("__hostCall(name, ...args) requires a capability name")
                            .into());
                    };
                    let name = name.to_string(context)?.to_std_string_escaped();

                    let mut call_args = Vec::with_capacity(args.len().saturating_sub(1));
                    for arg in args.iter().skip(1) {
                        call_args.push(
                            js_to_json(arg, context)
                                .map_err(|e| JsNativeError::typ().with_message(e.to_string()))?,
                        );
                    }
                    let args_json = serde_json::to_string(&Json::Array(call_args))
                        .unwrap_or_else(|_| "[]".to_string());

                    let call_id = {
                        let mut c = counter.borrow_mut();
                        *c += 1;
                        format!("c{}", *c)
                    };

                    let (promise, resolvers) = JsPromise::new_pending(context);
                    pending.borrow_mut().push_back(PendingCall {
                        call_id,
                        name,
                        args_json,
                        bytes: None,
                        resolvers: Some(resolvers),
                    });
                    Ok(promise.into())
                },
                (pending_cap, counter_cap),
            )
        };
        context
            .register_global_callable(js_string!("__hostCall"), 1, host_call)
            .map_err(|e| e.to_string())?;

        let pending_bytes_cap = pending.clone();
        let counter_bytes_cap = counter.clone();
        let host_call_bytes = unsafe {
            NativeFunction::from_closure_with_captures(
                |_, args, (pending, counter), context| {
                    let Some(name) = args.first() else {
                        return Err(JsNativeError::typ()
                            .with_message(
                                "__hostCallBytes(name, bytes, ...args) requires a capability name",
                            )
                            .into());
                    };
                    let name = name.to_string(context)?.to_std_string_escaped();

                    let Some(bytes_object) = args.get(1).and_then(JsValue::as_object) else {
                        return Err(JsNativeError::typ()
                            .with_message("__hostCallBytes requires a Uint8Array")
                            .into());
                    };
                    let Some(bytes) = read_bytes(&bytes_object, context) else {
                        return Err(JsNativeError::typ()
                            .with_message("__hostCallBytes requires a Uint8Array")
                            .into());
                    };

                    let mut call_args = Vec::with_capacity(args.len().saturating_sub(2));
                    for arg in args.iter().skip(2) {
                        call_args.push(
                            js_to_json(arg, context)
                                .map_err(|e| JsNativeError::typ().with_message(e.to_string()))?,
                        );
                    }
                    let args_json = serde_json::to_string(&Json::Array(call_args))
                        .unwrap_or_else(|_| "[]".to_string());

                    let call_id = {
                        let mut c = counter.borrow_mut();
                        *c += 1;
                        format!("c{}", *c)
                    };

                    let (promise, resolvers) = JsPromise::new_pending(context);
                    pending.borrow_mut().push_back(PendingCall {
                        call_id,
                        name,
                        args_json,
                        bytes: Some(bytes),
                        resolvers: Some(resolvers),
                    });
                    Ok(promise.into())
                },
                (pending_bytes_cap, counter_bytes_cap),
            )
        };
        context
            .register_global_callable(js_string!("__hostCallBytes"), 2, host_call_bytes)
            .map_err(|e| e.to_string())?;

        let logs_cap = logs.clone();
        let log_fn = unsafe {
            NativeFunction::from_closure_with_captures(
                |_, args, logs, context| {
                    let parts: Vec<String> = args
                        .iter()
                        .map(|v| {
                            v.to_string(context)
                                .map(|s| s.to_std_string_escaped())
                                .unwrap_or_default()
                        })
                        .collect();
                    logs.borrow_mut().push_back(parts.join(" "));
                    Ok(JsValue::undefined())
                },
                logs_cap,
            )
        };
        context
            .register_global_callable(js_string!("__log"), 1, log_fn)
            .map_err(|e| e.to_string())?;

        context
            .register_global_callable(
                js_string!("__utf8Decode"),
                1,
                NativeFunction::from_fn_ptr(|_, args, context| {
                    let Some(object) = args.first().and_then(JsValue::as_object) else {
                        return Ok(JsValue::new(js_string!("")));
                    };
                    let bytes = read_bytes(&object, context).unwrap_or_default();
                    let text = String::from_utf8_lossy(&bytes);
                    Ok(JsValue::new(js_string!(text.as_ref())))
                }),
            )
            .map_err(|e| e.to_string())?;

        context
            .register_global_callable(
                js_string!("__utf8Encode"),
                1,
                NativeFunction::from_fn_ptr(|_, args, context| {
                    let text = match args.first() {
                        Some(value) => value.to_string(context)?.to_std_string_lossy(),
                        None => String::new(),
                    };
                    let array = JsUint8Array::from_iter(text.into_bytes(), context)?;
                    Ok(array.into())
                }),
            )
            .map_err(|e| e.to_string())?;

        context
            .register_global_callable(
                js_string!("__b64Encode"),
                1,
                NativeFunction::from_fn_ptr(|_, args, context| {
                    let text = match args.first() {
                        Some(value) => value.to_string(context)?,
                        None => return Ok(JsValue::new(js_string!(""))),
                    };
                    let mut bytes = Vec::with_capacity(text.len());
                    for unit in text.iter() {
                        if unit > 0xFF {
                            return Err(JsNativeError::typ()
                                .with_message(
                                    "btoa: the string contains characters outside the Latin-1 range",
                                )
                                .into());
                        }
                        bytes.push(unit as u8);
                    }
                    Ok(JsValue::new(js_string!(base64_encode(&bytes).as_str())))
                }),
            )
            .map_err(|e| e.to_string())?;

        context
            .register_global_callable(
                js_string!("__b64Decode"),
                1,
                NativeFunction::from_fn_ptr(|_, args, context| {
                    let text = match args.first() {
                        Some(value) => value.to_string(context)?.to_std_string_lossy(),
                        None => return Ok(JsValue::new(js_string!(""))),
                    };
                    let Some(bytes) = base64_decode(&text) else {
                        return Err(JsNativeError::typ()
                            .with_message("atob: the string is not correctly base64 encoded")
                            .into());
                    };
                    let units: Vec<u16> = bytes.into_iter().map(u16::from).collect();
                    Ok(JsValue::new(boa_engine::JsString::from(units.as_slice())))
                }),
            )
            .map_err(|e| e.to_string())?;

        let input = json_to_js(inputs, &mut context).map_err(|e| e.to_string())?;
        context
            .register_global_property(js_string!("input"), input, Attribute::all())
            .map_err(|e| e.to_string())?;

        context
            .eval(Source::from_bytes(TEXT_CODECS.as_bytes()))
            .map_err(|e| format!("text codecs failed: {e}"))?;
        context
            .eval(Source::from_bytes(prelude.as_bytes()))
            .map_err(|e| format!("prelude failed: {e}"))?;

        let wrapped = format!("(async () => {{\n{code}\n}})()");
        let top_promise = match context.eval(Source::from_bytes(wrapped.as_bytes())) {
            Err(e) => return Err(e.to_string()),
            Ok(value) => value
                .as_object()
                .and_then(|o| JsPromise::from_object(o.clone()).ok()),
        };

        Ok(Self {
            context,
            top_promise,
            logs,
            pending,
            in_flight: HashMap::new(),
        })
    }

    /// Runs the script until it waits for the host or ends, which the last event then says.
    pub fn advance(&mut self) -> Vec<VmEventKind> {
        let _ = self.context.run_jobs();
        let mut events = self.take_logs();
        while let Some(call) = self.take_call() {
            events.push(call);
        }
        events.extend(self.outcome());
        events
    }

    /// Lets the script clean up, and ends it with `message`.
    pub fn abort(&mut self, message: String) -> Vec<VmEventKind> {
        self.reject_all(&message);
        let _ = self.context.run_jobs();
        let mut events = self.take_logs();
        events.push(VmEventKind::Error { message });
        events
    }

    fn outcome(&mut self) -> Option<VmEventKind> {
        let Some(promise) = self.top_promise.clone() else {
            return Some(VmEventKind::Done { output: Json::Null });
        };
        match promise.state() {
            PromiseState::Fulfilled(value) => Some(match js_to_json(&value, &mut self.context) {
                Ok(output) => VmEventKind::Done { output },
                Err(error) => VmEventKind::Error {
                    message: format!("could not read script result: {error}"),
                },
            }),
            PromiseState::Rejected(reason) => {
                let message = describe_rejection(&reason, &mut self.context);
                Some(VmEventKind::Error { message })
            }
            PromiseState::Pending if self.in_flight.is_empty() => Some(VmEventKind::Error {
                message: "script awaited a value that never resolves".to_string(),
            }),
            PromiseState::Pending => None,
        }
    }

    fn take_logs(&mut self) -> Vec<VmEventKind> {
        self.logs.borrow_mut().drain(..).map(|message| VmEventKind::Log { message }).collect()
    }

    fn take_call(&mut self) -> Option<VmEventKind> {
        let mut call = self.pending.borrow_mut().pop_front()?;
        let args = serde_json::from_str(&call.args_json).unwrap_or(Json::Array(Vec::new()));
        let bytes = call.bytes.take();
        if let Some(resolvers) = call.resolvers.take() {
            self.in_flight.insert(call.call_id.clone(), resolvers);
        }
        Some(VmEventKind::Call {
            call_id: call.call_id.clone(),
            name: call.name.clone(),
            args,
            bytes,
        })
    }

    pub fn resolve(&mut self, call_id: &str, value: Json) {
        let Some(resolvers) = self.in_flight.remove(call_id) else {
            return;
        };
        match json_to_js(&value, &mut self.context) {
            Ok(js) => {
                let _ = resolvers
                    .resolve
                    .call(&JsValue::undefined(), &[js], &mut self.context);
            }
            Err(error) => self.reject(call_id, &error.to_string()),
        }
    }

    fn resolve_bytes(&mut self, call_id: &str, bytes: Vec<u8>) {
        let Some(resolvers) = self.in_flight.remove(call_id) else {
            return;
        };
        match JsUint8Array::from_iter(bytes, &mut self.context) {
            Ok(array) => {
                let _ = resolvers
                    .resolve
                    .call(&JsValue::undefined(), &[array.into()], &mut self.context);
            }
            Err(error) => self.reject(call_id, &error.to_string()),
        }
    }

    pub fn reject(&mut self, call_id: &str, message: &str) {
        let resolvers = match self.in_flight.remove(call_id) {
            Some(resolvers) => resolvers,
            None => return,
        };
        let error = JsNativeError::error()
            .with_message(message.to_owned())
            .into_opaque(&mut self.context);
        let _ = resolvers
            .reject
            .call(&JsValue::undefined(), &[error.into()], &mut self.context);
    }

    fn reject_all(&mut self, message: &str) {
        for call_id in self.in_flight.keys().cloned().collect::<Vec<_>>() {
            self.reject(&call_id, message);
        }
    }
}


fn run_vm(
    prelude: String,
    code: String,
    inputs: Json,
    config: VmConfig,
    cmd_rx: Receiver<VmCommand>,
    emit: impl Fn(VmEventKind) -> bool,
) {
    let mut deadline = Instant::now() + Duration::from_millis(config.timeout_ms);

    let mut vm = match Vm::new(&prelude, &code, &inputs, &config) {
        Ok(vm) => vm,
        Err(message) => {
            emit(VmEventKind::Error { message });
            return;
        }
    };

    loop {
        match drain_commands(&mut vm, &cmd_rx) {
            Drain::Ok { touched } => {
                if touched {
                    deadline = Instant::now() + Duration::from_millis(config.timeout_ms);
                }
            }
            Drain::Aborted => {
                unwind_and_fail(&mut vm, &emit, "cancelled".to_string());
                return;
            }
            Drain::HostGone => return,
        }

        for event in vm.advance() {
            let ended = matches!(event, VmEventKind::Done { .. } | VmEventKind::Error { .. });
            if !emit(event) || ended {
                return;
            }
        }

        let remaining = deadline.saturating_duration_since(Instant::now());
        // A command that is already there would hide that the time is up.
        let received = match remaining.is_zero() {
            true => Err(RecvTimeoutError::Timeout),
            false => cmd_rx.recv_timeout(remaining),
        };
        match received {
            Ok(command) => match apply(&mut vm, command) {
                CommandEffect::Continue => {}
                CommandEffect::Touched => {
                    deadline = Instant::now() + Duration::from_millis(config.timeout_ms);
                }
                CommandEffect::Aborted => {
                    unwind_and_fail(&mut vm, &emit, "cancelled".to_string());
                    return;
                }
            },
            Err(RecvTimeoutError::Timeout) => {
                let message = format!("timed out after {}ms", config.timeout_ms);
                unwind_and_fail(&mut vm, &emit, message);
                return;
            }
            Err(RecvTimeoutError::Disconnected) => return,
        }
    }
}

fn unwind_and_fail(vm: &mut Vm, emit: &impl Fn(VmEventKind) -> bool, message: String) {
    for event in vm.abort(message) {
        if !emit(event) {
            return;
        }
    }
}

enum Drain {
    Ok { touched: bool },
    Aborted,
    HostGone,
}

fn drain_commands(vm: &mut Vm, cmd_rx: &Receiver<VmCommand>) -> Drain {
    let mut touched = false;
    loop {
        match cmd_rx.try_recv() {
            Ok(command) => match apply(vm, command) {
                CommandEffect::Continue => {}
                CommandEffect::Touched => touched = true,
                CommandEffect::Aborted => return Drain::Aborted,
            },
            Err(mpsc::TryRecvError::Empty) => return Drain::Ok { touched },
            Err(mpsc::TryRecvError::Disconnected) => return Drain::HostGone,
        }
    }
}

enum CommandEffect {
    Continue,
    Touched,
    Aborted,
}

fn apply(vm: &mut Vm, command: VmCommand) -> CommandEffect {
    match command {
        VmCommand::Resolve { call_id, value } => {
            vm.resolve(&call_id, value);
            CommandEffect::Continue
        }
        VmCommand::ResolveBytes { call_id, bytes } => {
            vm.resolve_bytes(&call_id, bytes);
            CommandEffect::Continue
        }
        VmCommand::Reject { call_id, message } => {
            vm.reject(&call_id, &message);
            CommandEffect::Continue
        }
        VmCommand::Touch => CommandEffect::Touched,
        VmCommand::Abort => CommandEffect::Aborted,
    }
}

/// Boa's `stack` lists only the frames, so the message goes in front of it.
fn describe_rejection(reason: &JsValue, context: &mut Context) -> String {
    let message = reason
        .to_string(context)
        .map(|s| s.to_std_string_escaped())
        .unwrap_or_else(|_| "script rejected".to_string());
    let stack = reason
        .as_object()
        .and_then(|object| object.get(js_string!("stack"), context).ok())
        .filter(|stack| !stack.is_undefined())
        .and_then(|stack| stack.to_string(context).ok())
        .map(|stack| stack.to_std_string_escaped());
    match stack {
        Some(stack) => format!("{message}\n{stack}").trim_end().to_string(),
        None => message,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::sync::Mutex;

    fn send(commands: &Sender<VmCommand>, command: VmCommand) {
        commands.send(command).expect("the VM is gone");
    }

    fn drive(
        code: &str,
        inputs: Json,
        answers: HashMap<String, Json>,
    ) -> (Vec<(String, String)>, Option<Json>) {
        let (commands, cmd_rx) = mpsc::channel();
        let events = Mutex::new(Vec::new());
        let output = Mutex::new(None);

        run_vm(
            String::new(),
            code.to_string(),
            inputs,
            VmConfig {
                timeout_ms: 5_000,
                loop_iteration_limit: 100_000,
                ..VmConfig::default()
            },
            cmd_rx,
            |event| {
                match event {
                    VmEventKind::Log { message } => {
                        events.lock().unwrap().push(("log".to_string(), message));
                    }
                    VmEventKind::Call {
                        call_id,
                        name,
                        args: _,
                        bytes: _,
                    } => {
                        events.lock().unwrap().push(("call".to_string(), name.clone()));
                        match answers.get(&name) {
                            Some(value) => send(
                                &commands,
                                VmCommand::Resolve {
                                    call_id,
                                    value: value.clone(),
                                },
                            ),
                            None => send(
                                &commands,
                                VmCommand::Reject {
                                    call_id,
                                    message: format!("no capability '{name}'"),
                                },
                            ),
                        }
                    }
                    VmEventKind::Done { output: out } => {
                        events.lock().unwrap().push(("done".to_string(), String::new()));
                        *output.lock().unwrap() = Some(out);
                    }
                    VmEventKind::Error { message } => {
                        events.lock().unwrap().push(("error".to_string(), message));
                    }
                }
                true
            },
        );

        (events.into_inner().unwrap(), output.into_inner().unwrap())
    }

    #[test]
    fn logs_calls_a_capability_and_returns_output() {
        let answers = HashMap::from([("runJob".to_string(), json!({ "value": 41 }))]);
        let (events, output) = drive(
            "__log(input.name); const r = await __hostCall('runJob', 'ext', 'job'); return { answer: r.value + 1 };",
            json!({ "name": "start" }),
            answers,
        );

        assert_eq!(events[0], ("log".to_string(), "start".to_string()));
        assert_eq!(events[1], ("call".to_string(), "runJob".to_string()));
        assert_eq!(events[2].0, "done");
        assert_eq!(output.unwrap()["answer"].as_f64(), Some(42.0));
    }

    #[test]
    fn unknown_capability_rejects_into_the_script() {
        let (events, _) = drive(
            "try { await __hostCall('nope'); } catch (e) { __log('caught: ' + e.message); } return {};",
            json!({}),
            HashMap::new(),
        );

        assert!(events
            .iter()
            .any(|(kind, detail)| kind == "log" && detail.contains("no capability 'nope'")));
        assert_eq!(events.last().unwrap().0, "done");
    }

    #[test]
    fn concurrent_calls_are_all_surfaced_before_blocking() {
        let answers = HashMap::from([("fetch".to_string(), json!({ "status": 200 }))]);
        let (events, output) = drive(
            "const rs = await Promise.all([__hostCall('fetch','a'), __hostCall('fetch','b'), __hostCall('fetch','c')]); return { count: rs.length };",
            json!({}),
            answers,
        );

        assert_eq!(
            events.iter().filter(|(kind, _)| kind == "call").count(),
            3,
            "all three calls should be in flight together"
        );
        assert_eq!(output.unwrap()["count"].as_f64(), Some(3.0));
    }

    #[test]
    fn a_never_settling_await_fails_instead_of_hanging() {
        let (events, _) = drive("await new Promise(() => {}); return {};", json!({}), HashMap::new());

        let (kind, message) = events.last().unwrap();
        assert_eq!(kind, "error");
        assert!(message.contains("never resolves"), "got: {message}");
    }

    #[test]
    fn a_runaway_loop_is_terminated() {
        let (events, _) = drive(
            "let i = 0; while (true) { i++; } return {};",
            json!({}),
            HashMap::new(),
        );

        assert_eq!(events.last().unwrap().0, "error");
    }

    #[test]
    fn cancellation_lets_the_script_run_its_finally_block() {
        let (commands, cmd_rx) = mpsc::channel();
        let events = Mutex::new(Vec::new());

        run_vm(
            String::new(),
            "try { await __hostCall('forever'); } finally { __log('cleanup ran'); } return {};"
                .to_string(),
            json!({}),
            VmConfig {
                timeout_ms: 5_000,
                loop_iteration_limit: 100_000,
                ..VmConfig::default()
            },
            cmd_rx,
            |event| {
                match event {
                    VmEventKind::Log { message } => {
                        events.lock().unwrap().push(("log".to_string(), message));
                    }
                    VmEventKind::Call { .. } => send(&commands, VmCommand::Abort),
                    VmEventKind::Done { .. } => {
                        events.lock().unwrap().push(("done".to_string(), String::new()));
                    }
                    VmEventKind::Error { message } => {
                        events.lock().unwrap().push(("error".to_string(), message));
                    }
                }
                true
            },
        );

        let events = events.into_inner().unwrap();
        assert_eq!(
            events,
            vec![
                ("log".to_string(), "cleanup ran".to_string()),
                ("error".to_string(), "cancelled".to_string()),
            ],
            "the finally block must run, and its log must arrive before the terminal error"
        );
    }

    #[test]
    fn thrown_errors_surface_with_a_message() {
        let (events, _) = drive("throw new Error('broken'); ", json!({}), HashMap::new());

        let (kind, message) = events.last().unwrap();
        assert_eq!(kind, "error");
        assert!(message.contains("broken"), "got: {message}");
    }

    #[test]
    fn text_codecs_round_trip_every_utf8_width() {
        for text in ["hello", "Grüße ß", "日本語", "family 👨"] {
            let bytes = marshal::base64_encode(text.as_bytes());
            let answers = HashMap::from([(
                "get".to_string(),
                json!({ marshal::BYTES_KEY: bytes }),
            )]);
            let (_, output) = drive(
                "const b = await __hostCall('get');
                 const decoded = __utf8Decode(b);
                 return { decoded, reEncoded: __utf8Encode(decoded) };",
                json!({}),
                answers,
            );

            let output = output.expect("script produced no output");
            assert_eq!(output["decoded"], json!(text));
            assert_eq!(
                output["reEncoded"][marshal::BYTES_KEY],
                json!(marshal::base64_encode(text.as_bytes())),
                "re-encode mismatch for {text}"
            );
        }
    }

    #[test]
    fn decoding_invalid_utf8_substitutes_instead_of_failing() {
        let bytes = marshal::base64_encode(&[b'a', 0xff, 0xfe, b'b']);
        let answers = HashMap::from([(
            "get".to_string(),
            json!({ marshal::BYTES_KEY: bytes }),
        )]);
        let (_, output) = drive(
            "return { text: __utf8Decode(await __hostCall('get')) };",
            json!({}),
            answers,
        );

        let text = output.expect("no output")["text"].as_str().unwrap().to_string();
        assert!(text.starts_with('a') && text.ends_with('b'), "got: {text}");
        assert!(text.contains('\u{fffd}'), "expected replacement chars, got: {text}");
    }

    #[test]
    fn decoding_a_non_byte_value_yields_an_empty_string() {
        let (_, output) = drive(
            "return { a: __utf8Decode(null), b: __utf8Decode(42) };",
            json!({}),
            HashMap::new(),
        );

        let output = output.expect("no output");
        assert_eq!(output["a"], json!(""));
        assert_eq!(output["b"], json!(""));
    }

    #[test]
    fn base64_helpers_round_trip_binary_strings() {
        let (_, output) = drive(
            "const encoded = __b64Encode('hello');
             return { encoded, decoded: __b64Decode(encoded) };",
            json!({}),
            HashMap::new(),
        );

        let output = output.expect("no output");
        assert_eq!(output["encoded"], json!("aGVsbG8="));
        assert_eq!(output["decoded"], json!("hello"));
    }

    #[test]
    fn base64_preserves_high_bytes_as_single_code_units() {
        let (_, output) = drive(
            "const decoded = __b64Decode('/w==');
             return { length: decoded.length, code: decoded.charCodeAt(0) };",
            json!({}),
            HashMap::new(),
        );

        let output = output.expect("no output");
        assert_eq!(output["length"].as_f64(), Some(1.0));
        assert_eq!(output["code"].as_f64(), Some(255.0));
    }

    #[test]
    fn encoding_a_non_latin1_string_is_rejected() {
        let (_, output) = drive(
            "try { __b64Encode('snow \\u2603'); return { threw: false }; }
             catch (e) { return { threw: true, message: e.message }; }",
            json!({}),
            HashMap::new(),
        );

        let output = output.expect("no output");
        assert_eq!(output["threw"], json!(true));
        assert!(
            output["message"].as_str().unwrap().contains("Latin-1"),
            "got: {}",
            output["message"]
        );
    }

    #[test]
    fn decoding_malformed_base64_is_rejected() {
        let (_, output) = drive(
            "try { __b64Decode('not base64!'); return { threw: false }; }
             catch (e) { return { threw: true }; }",
            json!({}),
            HashMap::new(),
        );

        assert_eq!(output.expect("no output")["threw"], json!(true));
    }

    #[test]
    fn raw_bytes_cross_the_host_call_bridge_without_base64() {
        let (commands, cmd_rx) = mpsc::channel();
        let output = Mutex::new(None);
        let seen = Mutex::new(Vec::new());

        run_vm(
            String::new(),
            r#"
            const first = await __hostCallBytes("readBytes", new Uint8Array([9, 8, 7]), "x");
            await __hostCallBytes("writeBytes", first, "y");
            return { isUint8: first instanceof Uint8Array, length: first.length, last: first[2] };
            "#
            .to_string(),
            json!({}),
            VmConfig {
                timeout_ms: 5_000,
                loop_iteration_limit: 100_000,
                ..VmConfig::default()
            },
            cmd_rx,
            |event| {
                match event {
                    VmEventKind::Call {
                        call_id,
                        name,
                        args,
                        bytes,
                    } => {
                        seen.lock().unwrap().push((name.clone(), args, bytes.clone()));
                        match name.as_str() {
                            "readBytes" => send(
                                &commands,
                                VmCommand::ResolveBytes {
                                    call_id,
                                    bytes: vec![1, 2, 3],
                                },
                            ),
                            "writeBytes" => send(
                                &commands,
                                VmCommand::Resolve {
                                    call_id,
                                    value: Json::Null,
                                },
                            ),
                            _ => panic!("unexpected capability {name}"),
                        }
                    }
                    VmEventKind::Done { output: out } => {
                        *output.lock().unwrap() = Some(out);
                    }
                    VmEventKind::Error { message } => panic!("{message}"),
                    _ => {}
                }
                true
            },
        );

        let out = output.into_inner().unwrap().expect("no output");
        assert_eq!(out["isUint8"], json!(true));
        assert_eq!(out["length"].as_f64(), Some(3.0));
        assert_eq!(out["last"].as_f64(), Some(3.0));

        let seen = seen.into_inner().unwrap();
        assert_eq!(seen[0].0, "readBytes");
        assert_eq!(seen[0].1, json!(["x"]));
        assert_eq!(seen[0].2.as_deref(), Some(&[9u8, 8, 7][..]));
        assert_eq!(seen[1].0, "writeBytes");
        assert_eq!(seen[1].1, json!(["y"]));
        assert_eq!(seen[1].2.as_deref(), Some(&[1u8, 2, 3][..]));
    }

    #[test]
    fn binary_survives_a_round_trip_through_a_host_call() {
        let bytes = marshal::base64_encode(&[0u8, 1, 2, 250]);
        let answers = HashMap::from([(
            "readFile".to_string(),
            json!({ marshal::BYTES_KEY: bytes }),
        )]);
        let (_, output) = drive(
            "const b = await __hostCall('readFile', 'x'); return { len: b.length, last: b[3] };",
            json!({}),
            answers,
        );

        let output = output.unwrap();
        assert_eq!(output["len"].as_f64(), Some(4.0));
        assert_eq!(output["last"].as_f64(), Some(250.0));
    }
}
