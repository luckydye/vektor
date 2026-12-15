//! What the app tells the page, what the page may ask of it, which URLs stay in the app and the
//! browser sign-in.

use serde::Deserialize;
use sha2::{Digest, Sha256};
use url::{Origin, Url};

/// Reports the colours of the page's top and bottom pixel rows so the chrome above and below can
/// blend into them. The layers under each row are composited on a canvas, which also resolves any
/// CSS colour syntax.
pub const CHROME_COLOR_SCRIPT: &str = r##"
{
  const context = new OffscreenCanvas(1, 1).getContext("2d", { willReadFrequently: true });
  let last = "";
  const colorAt = (y) => {
    context.globalAlpha = 1;
    context.fillStyle = "#fff";
    context.fillRect(0, 0, 1, 1);
    for (const element of document.elementsFromPoint(innerWidth / 2, y).reverse()) {
      const style = getComputedStyle(element);
      context.globalAlpha = Number(style.opacity);
      context.fillStyle = style.backgroundColor;
      context.fillRect(0, 0, 1, 1);
    }
    const [r, g, b] = context.getImageData(0, 0, 1, 1).data;
    return [r, g, b];
  };
  const sample = () => {
    const top = colorAt(0);
    const bottom = colorAt(innerHeight - 1);
    const colors = `${top}/${bottom}`;
    if (colors !== last) {
      last = colors;
      window.ipc.postMessage(JSON.stringify({ type: "chromeColor", top, bottom }));
    }
  };
  // Keeps sampling briefly after each change so fades (e.g. dialog backdrops) are followed.
  let until = 0;
  let frame = 0;
  const tick = (now) => {
    sample();
    frame = now < until ? requestAnimationFrame(tick) : 0;
  };
  const schedule = () => {
    until = performance.now() + 400;
    frame ||= requestAnimationFrame(tick);
  };
  new MutationObserver(schedule).observe(document, { subtree: true, childList: true, attributes: true });
  matchMedia("(prefers-color-scheme: dark)").addEventListener("change", schedule);
  addEventListener("resize", schedule);
  schedule();
}
"##;

/// The page's location provider. The webviews have no background-capable provider of their own.
/// Fixes arrive from the native side through `__vektorLocationFix`; a background preference lives
/// in the page's storage and is carried with every subscription.
pub const LOCATION_SCRIPT: &str = r#"
{
  if (!window.vektorLocation) {
    const STORAGE_KEY = "vektor:backgroundLocation";
    const watches = new Map();
    const gets = new Map();
    let next = 0;
    let background = false;
    try { background = localStorage.getItem(STORAGE_KEY) === "true"; } catch {}
    const send = (type, data) => {
      window.ipc.postMessage(JSON.stringify({ type, ...data }));
    };
    const setBackground = (enabled, notify) => {
      background = Boolean(enabled);
      try { localStorage.setItem(STORAGE_KEY, String(background)); } catch {}
      if (notify) {
        window.dispatchEvent(new CustomEvent("vektor-location-background", { detail: background }));
      }
    };
    const asPosition = (fix) => ({
      coords: fix.coords,
      timestamp: typeof fix.timestamp === "number" ? fix.timestamp : Date.now(),
    });
    window.__vektorLocationFix = (fix) => {
      const position = asPosition(typeof fix === "string" ? JSON.parse(fix) : fix);
      for (const entry of watches.values()) entry.success(position);
      for (const [id, entry] of gets) {
        gets.delete(id);
        entry.success(position);
        send("locationClear", { id });
      }
    };
    window.__vektorLocationFixAll = (fixes) => {
      for (const fix of fixes) window.__vektorLocationFix(fix);
    };
    window.__vektorLocationError = (error) => {
      const failure = typeof error === "string" ? JSON.parse(error) : error;
      for (const entry of watches.values()) entry.error?.(failure);
      for (const [id, entry] of gets) {
        gets.delete(id);
        entry.error?.(failure);
        send("locationClear", { id });
      }
    };
    window.__vektorLocationBackground = (enabled) => setBackground(enabled, true);
    Object.defineProperty(window, "vektorLocation", {
      value: Object.freeze({
        get background() { return background; },
        setBackground: (enabled) => {
          setBackground(enabled, true);
          send("locationBackground", { enabled: background });
        },
        getCurrentPosition: (success, error, options) => {
          const id = next++;
          gets.set(id, { success, error });
          send("locationGet", {
            id,
            enableHighAccuracy: options?.enableHighAccuracy ?? false,
            background,
          });
        },
        watchPosition: (success, error, options) => {
          const id = next++;
          watches.set(id, { success, error });
          send("locationWatch", {
            id,
            enableHighAccuracy: options?.enableHighAccuracy ?? false,
            background,
          });
          return id;
        },
        clearWatch: (id) => {
          if (!watches.delete(id)) return;
          send("locationClear", { id });
        },
      }),
    });
    window.dispatchEvent(new CustomEvent("vektor-location-ready"));
  }
}
"#;

/// The page's Android assistant bridge. Native invocation, role and speech events arrive through
/// the `__vektorAssistant*` functions; the page drives the system through `window.ipc.postMessage`.
pub const ASSISTANT_SCRIPT: &str = r#"
{
  if (!window.vektorAssistant) {
    let pendingInvocation = null;
    let status = null;
    const send = (type, data = {}) => {
      window.ipc.postMessage(JSON.stringify({ type, ...data }));
    };
    window.__vektorAssistantInvoked = (source) => {
      pendingInvocation = { source };
      window.dispatchEvent(new CustomEvent("vektor-assistant-invoke", { detail: pendingInvocation }));
    };
    window.__vektorAssistantStatus = (next) => {
      status = next;
      window.dispatchEvent(new CustomEvent("vektor-assistant-status", { detail: status }));
    };
    window.__vektorAssistantSpeaking = (speaking) => {
      window.dispatchEvent(new CustomEvent("vektor-assistant-speaking", { detail: Boolean(speaking) }));
    };
    window.__vektorAssistantRecognition = (event) => {
      window.dispatchEvent(new CustomEvent("vektor-assistant-recognition", { detail: event }));
    };
    Object.defineProperty(window, "vektorAssistant", {
      value: Object.freeze({
        get status() { return status; },
        takeInvocation: () => {
          const invocation = pendingInvocation;
          pendingInvocation = null;
          return invocation;
        },
        refreshStatus: () => send("assistantStatus"),
        requestRole: () => send("assistantRequestRole"),
        startAudio: () => send("assistantAudio", { active: true }),
        stopAudio: () => send("assistantAudio", { active: false }),
        speak: (text) => send("assistantSpeak", { text: String(text ?? "") }),
        stopSpeaking: () => send("assistantStopSpeaking"),
        listen: () => send("assistantListen"),
        stopListening: () => send("assistantStopListening"),
      }),
    });
    window.dispatchEvent(new CustomEvent("vektor-assistant-ready"));
  }
}
"#;

/// Events `VektorActivity.assistant` sends to the page.
#[derive(Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum AssistantEvent {
    Invoked { source: String },
    Status { available: bool, held: bool },
    Speaking { speaking: bool },
    /// `state` is `recording`, `transcribing`, `transcript`, `empty` or `error`.
    Recognition { state: String, text: Option<String> },
}

/// The script call that delivers an `AssistantEvent` to the page.
pub fn assistant_event_script(event: &AssistantEvent) -> String {
    match event {
        AssistantEvent::Invoked { source } => format!(
            "window.__vektorAssistantInvoked && window.__vektorAssistantInvoked({});",
            serde_json::to_string(source).expect("a string is always JSON-encodable")
        ),
        AssistantEvent::Status { available, held } => format!(
            "window.__vektorAssistantStatus && window.__vektorAssistantStatus({{ available: {available}, held: {held} }});"
        ),
        AssistantEvent::Speaking { speaking } => format!(
            "window.__vektorAssistantSpeaking && window.__vektorAssistantSpeaking({speaking});"
        ),
        AssistantEvent::Recognition { state, text } => format!(
            "window.__vektorAssistantRecognition && window.__vektorAssistantRecognition({});",
            serde_json::json!({ "state": state, "text": text })
        ),
    }
}

/// The app as the web UI's `window.vektorApp` describes it (`server/src/utils/nativeApp.ts`).
/// `platform` is Rust's `std::env::consts::OS`.
pub fn app_info(version: &str) -> String {
    serde_json::json!({ "version": version, "platform": std::env::consts::OS }).to_string()
}

/// Announces the app to the web UI as `window.vektorApp`, before any page script runs.
pub fn native_app_script(version: &str) -> String {
    format!(
        "Object.defineProperty(window, 'vektorApp', {{ value: Object.freeze({}) }});",
        app_info(version)
    )
}

/// Messages a page sends with `window.ipc.postMessage(JSON.stringify(message))`. Mounts are
/// desktop-only, so they don't parse here and are dropped.
#[derive(Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum PageMessage {
    /// The colour of the page's top edge, which the status bar takes on. (The page's script also
    /// sends its bottom edge, which nothing needs since the page runs to the screen's bottom.)
    ChromeColor {
        top: [u8; 3],
    },
    /// The login page wants OAuth, which only works in the system browser.
    BrowserSignIn,
    /// `window.vektorLocation`: one-shot and continuous position requests.
    LocationGet {
        id: u64,
        enable_high_accuracy: bool,
        background: bool,
    },
    LocationWatch {
        id: u64,
        enable_high_accuracy: bool,
        background: bool,
    },
    LocationClear {
        id: u64,
    },
    /// Whether watches keep running while the app is in the background.
    LocationBackground {
        enabled: bool,
    },
    /// Android assistant role state and control.
    AssistantStatus,
    AssistantRequestRole,
    AssistantAudio {
        active: bool,
    },
    AssistantSpeak {
        text: String,
    },
    AssistantStopSpeaking,
    /// On-device speech recognition for one turn; results arrive as `AssistantEvent::Recognition`.
    AssistantListen,
    AssistantStopListening,
}

pub fn is_internal(origin: &Origin, url: &str) -> bool {
    Url::parse(url).is_ok_and(|url| url.origin() == *origin)
}

/// Only web and mail links leave the app; other schemes could launch arbitrary local apps.
pub fn may_open_externally(url: &str) -> bool {
    Url::parse(url).is_ok_and(|url| matches!(url.scheme(), "http" | "https" | "mailto"))
}

/// A browser sign-in in progress. The server's `desktopAuth` plugin holds the other half of this
/// exchange; only the verifier's hash ever leaves the app.
pub struct SignIn {
    pub verifier: String,
}

impl SignIn {
    /// The sign-in and the page that starts it in the system browser.
    pub fn start(base: &Url) -> (Self, Url) {
        let verifier = hex::encode(rand::random::<[u8; 32]>());
        let challenge = hex::encode(Sha256::digest(verifier.as_bytes()));
        let mut url = base.clone();
        url.set_path("/desktop-login");
        url.set_query(Some(&format!("challenge={challenge}")));
        (Self { verifier }, url)
    }

    /// The page that trades `code` for a session in the webview.
    pub fn complete(self, base: &Url, code: &str) -> Url {
        let mut url = base.clone();
        url.set_path("/api/auth/desktop-handoff/complete");
        url.query_pairs_mut()
            .append_pair("code", code)
            .append_pair("verifier", &self.verifier);
        url
    }
}

/// The code in `vektor-desktop://auth?code=…`, which the browser hands back through the app's URL
/// scheme; `None` for any other link.
pub fn sign_in_code(link: &str) -> Option<String> {
    let link = Url::parse(link).ok()?;
    if link.scheme() != "vektor-desktop" || link.host_str() != Some("auth") {
        return None;
    }
    link.query_pairs()
        .find(|(key, _)| key == "code")
        .map(|(_, code)| code.into_owned())
}
