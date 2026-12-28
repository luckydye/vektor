//! A module without generated glue, so that every script gets an instance, and memory, of its own.
//! Text goes in through `allocate` and comes back as an address and a length in one number.

#[path = "../../exec/src/module.rs"]
mod module;

use std::cell::RefCell;

use serde_json::{json, Value};
use vektor_jobs::vm::{Vm, VmConfig, VmEventKind};
use vektor_jobs::{functions, prelude};

#[link(wasm_import_module = "env")]
extern "C" {
    fn random(address: *mut u8, length: usize);
}

#[no_mangle]
unsafe extern "Rust" fn __getrandom_v03_custom(
    address: *mut u8,
    length: usize,
) -> Result<(), getrandom::Error> {
    random(address, length);
    Ok(())
}

thread_local! {
    static SCRIPT: RefCell<Option<Vm>> = const { RefCell::new(None) };
}

#[no_mangle]
pub extern "C" fn allocate(length: usize) -> *mut u8 {
    Box::into_raw(vec![0u8; length].into_boxed_slice()).cast()
}

/// Takes back memory from `allocate` or from an answer.
unsafe fn take(address: *mut u8, length: usize) -> Vec<u8> {
    Box::from_raw(std::ptr::slice_from_raw_parts_mut(address, length)).into_vec()
}

#[no_mangle]
pub unsafe extern "C" fn release(address: *mut u8, length: usize) {
    drop(take(address, length));
}

fn give(value: Value) -> u64 {
    let text = value.to_string().into_bytes().into_boxed_slice();
    let length = text.len() as u64;
    ((Box::into_raw(text).cast::<u8>() as u64) << 32) | length
}

unsafe fn json_input(address: *mut u8, length: usize) -> Value {
    serde_json::from_slice(&take(address, length)).expect("the host sends JSON")
}

fn text(value: &Value) -> &str {
    value.as_str().unwrap_or_default()
}

fn events(events: Vec<VmEventKind>) -> Value {
    let event = |event| match event {
        VmEventKind::Log { message } => json!({ "type": "log", "message": message }),
        VmEventKind::Call { call_id, name, args, bytes } => {
            let mut args = match args {
                Value::Array(args) => args,
                _ => Vec::new(),
            };
            args.extend(bytes.map(|bytes| vektor_jobs::wrap_bytes(&bytes)));
            json!({ "type": "call", "callId": call_id, "name": name, "args": args })
        }
        VmEventKind::Done { output } => json!({ "type": "done", "output": output }),
        VmEventKind::Error { message } => json!({ "type": "error", "message": message }),
    };
    events.into_iter().map(event).collect()
}

/// Starts `{ prelude, code, inputs }` and answers what happened until it waits for the host.
#[no_mangle]
pub unsafe extern "C" fn start(address: *mut u8, length: usize) -> u64 {
    let input = json_input(address, length);
    let config = VmConfig::default();
    let started = Vm::new(text(&input["prelude"]), text(&input["code"]), &input["inputs"], &config);
    give(events(match started {
        Err(message) => vec![VmEventKind::Error { message }],
        Ok(mut vm) => {
            let happened = vm.advance();
            SCRIPT.set(Some(vm));
            happened
        }
    }))
}

fn with_script(run: impl FnOnce(&mut Vm) -> Vec<VmEventKind>) -> u64 {
    SCRIPT.with_borrow_mut(|vm| give(events(run(vm.as_mut().expect("no script has started")))))
}

/// Takes `{ callId, value }` or `{ callId, error }` for a call, and answers what happened next.
#[no_mangle]
pub unsafe extern "C" fn answer(address: *mut u8, length: usize) -> u64 {
    let mut input = json_input(address, length);
    with_script(|vm| {
        let call_id = text(&input["callId"]).to_string();
        match input["error"].as_str() {
            Some(message) => vm.reject(&call_id, message),
            None => vm.resolve(&call_id, input["value"].take()),
        }
        vm.advance()
    })
}

/// Lets the script clean up, and ends it with the message.
#[no_mangle]
pub unsafe extern "C" fn abort(address: *mut u8, length: usize) -> u64 {
    let message = json_input(address, length);
    with_script(|vm| vm.abort(text(&message).to_string()))
}

/// What puts a job's functions on the global object; the input is the host's own ones.
#[no_mangle]
pub unsafe extern "C" fn job_prelude(address: *mut u8, length: usize) -> u64 {
    give(json!(prelude::sandbox(text(&json_input(address, length)))))
}

/// Calls `{ name, args }` of the engine's own functions; null when it is not one of them.
#[no_mangle]
pub unsafe extern "C" fn compute(address: *mut u8, length: usize) -> u64 {
    let input = json_input(address, length);
    let args = input["args"].as_array().map(Vec::as_slice).unwrap_or_default();
    give(match functions::computing(text(&input["name"])).map(|function| function(args)) {
        None => Value::Null,
        Some(Ok(value)) => json!({ "value": value }),
        Some(Err(error)) => json!({ "error": error.0 }),
    })
}

/// The module or `{ error }`.
#[no_mangle]
pub unsafe extern "C" fn parse_module(address: *mut u8, length: usize) -> u64 {
    let source = json_input(address, length);
    give(module::parse(text(&source)).unwrap_or_else(|error| json!({ "error": error })))
}
