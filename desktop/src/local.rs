//! The Vektor server for the spaces on this Mac: the `vektor` binary next to the app's own,
//! started when something first needs it. It has no accounts; a key made on every launch lets only
//! this app in.

use std::fs::{self, File, OpenOptions};
use std::io::{BufRead, BufReader, Write};
use std::process::{Command, Stdio};

use futures::{
    StreamExt,
    channel::mpsc::{self, UnboundedSender},
};
use gpui::{App, Global};
use url::{Position, Url};

use crate::keychain;
use crate::mounts::{Mounts, support_dir};

/// Fixed, because pages keep their drafts and settings by origin.
pub const ORIGIN: &str = "http://127.0.0.1:47835";
const PORT: &str = "47835";

/// What the server prints once it takes requests (`READY_LINE` in `server/src/server.ts`).
const READY_LINE: &[u8] = b"vektor: ready";

pub enum State {
    Stopped,
    Starting,
    Running,
    Failed(String),
}

pub struct LocalServer {
    pub state: State,
    pub key: String,
    pub states: UnboundedSender<State>,
}

impl Global for LocalServer {}

pub fn init(cx: &mut App) {
    let (states, mut receiver) = mpsc::unbounded();
    cx.set_global(LocalServer {
        state: State::Stopped,
        key: hex::encode(rand::random::<[u8; 32]>()),
        states,
    });
    cx.spawn(async move |cx| {
        while let Some(state) = receiver.next().await {
            cx.update(|cx| {
                if matches!(state, State::Running) {
                    cx.global_mut::<Mounts>().restore(ORIGIN);
                }
                cx.global_mut::<LocalServer>().state = state;
            });
        }
    })
    .detach();
}

/// Does nothing while the server is starting or running.
pub fn start(cx: &mut App) {
    if matches!(
        cx.global::<LocalServer>().state,
        State::Starting | State::Running
    ) {
        return;
    }
    let server = cx.global_mut::<LocalServer>();
    server.state = State::Starting;
    let key = server.key.clone();
    let states = server.states.clone();
    std::thread::spawn(move || {
        let error = match run(&key, &states) {
            Ok(status) => format!("The server stopped ({status}). Its log is {}.", log_path()),
            Err(error) => error,
        };
        let _ = states.unbounded_send(State::Failed(error));
    });
}

impl LocalServer {
    /// The address that lets the app in and leads on to `url`, a page of this server.
    pub fn entry(&self, url: &str) -> String {
        let page = Url::parse(url).expect("page is not a URL");
        let mut entry = Url::parse(ORIGIN).expect("origin is a URL");
        entry.set_path("/api/auth/local");
        entry
            .query_pairs_mut()
            .append_pair("key", &self.key)
            .append_pair("next", &page[Position::BeforePath..]);
        entry.into()
    }
}

fn log_path() -> String {
    support_dir().join("local/server.log").display().to_string()
}

/// Encrypts what the server stores, so it has to stay the same across launches.
fn auth_secret() -> Result<String, String> {
    let account = keychain::account(ORIGIN, "auth-secret");
    if let Some(secret) = keychain::read(&account)? {
        return Ok(secret);
    }
    let secret = hex::encode(rand::random::<[u8; 32]>());
    keychain::store(&account, &secret)?;
    Ok(secret)
}

/// Runs the server until it exits. It stops by itself when its stdin closes, which happens
/// however this app ends.
fn run(key: &str, states: &UnboundedSender<State>) -> Result<std::process::ExitStatus, String> {
    let directory = support_dir().join("local");
    fs::create_dir_all(&directory).map_err(|e| format!("Could not create its folder: {e}"))?;
    let log = open_log().map_err(|e| format!("Could not open {}: {e}", log_path()))?;
    let secret = auth_secret()?;
    let binary = std::env::current_exe()
        .map_err(|e| format!("Could not find the app: {e}"))?
        .with_file_name("vektor");

    // Settings of a development shell must not reach the server.
    let inherited = ["HOME", "PATH", "TMPDIR", "USER", "LANG"]
        .into_iter()
        .filter_map(|name| Some((name, std::env::var_os(name)?)));
    let mut server = Command::new(&binary)
        .args(["serve", "--supervised"])
        .args(["--host", "127.0.0.1", "--port", PORT])
        .env_clear()
        .envs(inherited)
        .env("VEKTOR_DATA_DIR", directory.join("data"))
        .env("VEKTOR_SITE_URL", ORIGIN)
        .env("VEKTOR_NO_AUTH", "1")
        .env("VEKTOR_NO_AUTH_KEY", key)
        .env("VEKTOR_SPACES_OVERVIEW", "0")
        .env("VEKTOR_ERROR_REPORTS", "0")
        .env("VEKTOR_JOB_FETCH_ALLOW_PRIVATE", "1")
        .env("AUTH_SECRET", secret)
        .current_dir(&directory)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(log.try_clone().map_err(|e| e.to_string())?)
        .spawn()
        .map_err(|e| format!("Could not start {}: {e}", binary.display()))?;

    let _stdin = server.stdin.take().expect("stdin is piped");
    let stdout = server.stdout.take().expect("stdout is piped");
    for line in BufReader::new(stdout).split(b'\n') {
        let mut line = line.map_err(|e| e.to_string())?;
        if line == READY_LINE {
            let _ = states.unbounded_send(State::Running);
            continue;
        }
        line.push(b'\n');
        (&log).write_all(&line).map_err(|e| e.to_string())?;
    }
    server.wait().map_err(|e| e.to_string())
}

/// The log is locked for as long as the server has it as its stderr, so this waits for the server
/// of an earlier launch to finish.
fn open_log() -> std::io::Result<File> {
    let log = OpenOptions::new()
        .create(true)
        .append(true)
        .open(log_path())?;
    log.lock()?;
    log.set_len(0)?;
    Ok(log)
}
