//! Android entry point and the page in Android's WebView. `android-activity` loads the library
//! and calls `android_main` on its native thread, which runs the app until the activity is
//! destroyed. The WebView lives in `VektorActivity.java`; the app drives it from here and hears
//! back through the activity's native methods.

use std::sync::{Mutex, OnceLock};
use std::sync::atomic::{AtomicBool, Ordering};

use crate::shell::{
    ASSISTANT_SCRIPT, AssistantEvent, CHROME_COLOR_SCRIPT, LOCATION_SCRIPT, app_info,
    is_internal,
};
use futures::channel::mpsc::UnboundedSender;
use gpui::{Bounds, Pixels, Window};
use gpui_android::android::host;
use gpui_android::android::jni as platform;
use gpui_android::android_activity::AndroidApp;
use jni::errors::ThrowRuntimeExAndDefault;
use jni::objects::{JClass, JObject, JString, JValue};
use jni::refs::Reference as _;
use jni::sys::{jint, jlong};
use jni::{EnvUnowned, jni_sig, jni_str};
use serde::Deserialize;
use url::{Origin, Url};

use crate::PageEvent;

/// Set once the app runs in this process (see `android_main`).
static STARTED: AtomicBool = AtomicBool::new(false);
/// Where the activity's native methods deliver; set when the page is shown.
static EVENTS: OnceLock<UnboundedSender<PageEvent>> = OnceLock::new();
/// The host the page shows; it changes when the user switches hosts (`hostChanged`).
static ORIGIN: Mutex<Option<Origin>> = Mutex::new(None);

#[unsafe(no_mangle)]
fn android_main(app: AndroidApp) {
    android_logger::init_once(
        android_logger::Config::default()
            .with_max_level(log::LevelFilter::Info)
            .with_tag("vektor"),
    );
    // Android may recreate the activity in this process (a configuration or asset change apps
    // cannot handle themselves, common right after an install) and call `android_main` again.
    // GPUI runs once per process: the first run relaunches the app in a fresh process instead.
    if STARTED.swap(true, Ordering::SeqCst) {
        return;
    }
    // Panics go to logcat instead of aborting silently.
    platform::install_panic_hook();
    platform::init_platform(&app);
    let shared = platform::shared_platform().expect("the platform was just initialised");
    // `run` blocks in the platform's event loop until the activity ends.
    crate::run(gpui::Application::with_platform(shared.into_rc()));
    // The activity is gone. Unless the app was closed, it is being recreated: launch it anew, in
    // the fresh process that ending this one leaves for it.
    if !activity_is_finishing() {
        relaunch();
    }
    // `_exit`, not `exit`: static destructors would run under Android's still-running render
    // threads and abort.
    // SAFETY: ends the process; nothing runs afterwards.
    unsafe { libc::_exit(0) }
}

/// Runs `f` with the activity, a `VektorActivity`.
fn with_activity(f: impl FnOnce(&mut jni::Env, &JObject) -> jni::errors::Result<()>) {
    platform::with_env(|env| {
        let activity = platform::activity(env)?;
        f(env, &activity).map_err(|e| e.to_string())
    })
    .expect("failed to call the activity");
}

/// Whether the activity was closed for good rather than recreated.
fn activity_is_finishing() -> bool {
    platform::with_env(|env| {
        let activity = platform::activity(env)?;
        env.call_method(&activity, jni_str!("isFinishing"), jni_sig!("()Z"), &[])
            .and_then(|v| v.z())
            .map_err(|e| e.to_string())
    })
    .expect("failed to ask whether the activity is finishing")
}

/// Start the app's launcher activity in a new task.
fn relaunch() {
    // `Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TASK`.
    const NEW_CLEAR_TASK: i32 = 0x1000_0000 | 0x0000_8000;
    with_activity(|env, activity| {
        let context = env
            .call_method(
                activity,
                jni_str!("getApplicationContext"),
                jni_sig!("()Landroid/content/Context;"),
                &[],
            )?
            .l()?;
        let package = env
            .call_method(
                &context,
                jni_str!("getPackageName"),
                jni_sig!("()Ljava/lang/String;"),
                &[],
            )?
            .l()?;
        let manager = env
            .call_method(
                &context,
                jni_str!("getPackageManager"),
                jni_sig!("()Landroid/content/pm/PackageManager;"),
                &[],
            )?
            .l()?;
        let intent = env
            .call_method(
                &manager,
                jni_str!("getLaunchIntentForPackage"),
                jni_sig!("(Ljava/lang/String;)Landroid/content/Intent;"),
                &[JValue::Object(&package)],
            )?
            .l()?;
        env.call_method(
            &intent,
            jni_str!("addFlags"),
            jni_sig!("(I)Landroid/content/Intent;"),
            &[JValue::Int(NEW_CLEAR_TASK)],
        )?;
        env.call_method(
            &context,
            jni_str!("startActivity"),
            jni_sig!("(Landroid/content/Intent;)V"),
            &[JValue::Object(&intent)],
        )?;
        Ok(())
    });
}

/// The page, in the WebView `VektorActivity` holds. There is one per process.
#[derive(Clone)]
pub struct Page;

impl Page {
    pub fn new(url: &Url, events: UnboundedSender<PageEvent>, _: &Window) -> Self {
        assert!(EVENTS.set(events).is_ok(), "the page was already shown");
        *ORIGIN.lock().expect("poisoned") = Some(url.origin());
        register_natives();
        // The WebView cannot run a script before the page's own; this one only follows the page,
        // so it runs once each document has loaded.
        let script = format!(
            "if (!window.__vektorChrome) {{ window.__vektorChrome = true; {CHROME_COLOR_SCRIPT} }}\n{LOCATION_SCRIPT}\n{ASSISTANT_SCRIPT}"
        );
        let app = app_info(env!("CARGO_PKG_VERSION"));
        with_activity(|env, activity| {
            let url = env.new_string(url.as_str())?;
            let app = env.new_string(&app)?;
            let script = env.new_string(&script)?;
            env.call_method(
                activity,
                jni_str!("showPage"),
                jni_sig!("(Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;)V"),
                &[
                    JValue::Object(&url),
                    JValue::Object(&app),
                    JValue::Object(&script),
                ],
            )?;
            Ok(())
        });
        Self
    }

    /// Places the page at `bounds`, in the window's logical pixels.
    pub fn place(&self, bounds: Bounds<Pixels>, scale: f32) {
        let [x, y, width, height] = [
            bounds.origin.x,
            bounds.origin.y,
            bounds.size.width,
            bounds.size.height,
        ]
        .map(|value| (f32::from(value) * scale).round() as i32);
        with_activity(|env, activity| {
            env.call_method(
                activity,
                jni_str!("placePage"),
                jni_sig!("(IIII)V"),
                &[
                    JValue::Int(x),
                    JValue::Int(y),
                    JValue::Int(width),
                    JValue::Int(height),
                ],
            )?;
            Ok(())
        });
    }

    pub fn load(&self, url: &str) {
        call_with_string(jni_str!("loadPage"), url);
    }

    pub fn evaluate(&self, script: &str) {
        call_with_string(jni_str!("evaluate"), script);
    }

    /// Native state for the page; Android's WebView reports nothing back to ignore.
    pub fn evaluate_quietly(&self, script: &str) {
        self.evaluate(script);
    }

    /// Status bar and navigation bar content that reads on a light or a dark page, which GPUI
    /// paints under both bars (the window is edge to edge).
    pub fn style_system_bars(light: bool) {
        let style = match light {
            true => gpui_android::StatusBarContentStyle::Dark,
            false => gpui_android::StatusBarContentStyle::Light,
        };
        gpui_android::set_system_chrome(&gpui_android::SystemChromeStyle {
            status_bar_color: None,
            status_bar_style: style,
            navigation_bar_color: None,
        });
    }
}

/// Calls the activity's `void method(String)`.
fn call_with_string(method: &jni::strings::JNIStr, value: &str) {
    with_activity(|env, activity| {
        let value = env.new_string(value)?;
        env.call_method(
            activity,
            method,
            jni_sig!("(Ljava/lang/String;)V"),
            &[JValue::Object(&value)],
        )?;
        Ok(())
    });
}

fn send(event: PageEvent) {
    // The window is gone when nobody receives; nothing is left to act on the event then.
    let _ = EVENTS
        .get()
        .expect("the page is shown")
        .unbounded_send(event);
}

/// `VektorActivity.leaves(String url)`, called on Android's UI thread.
extern "system" fn leaves<'local>(
    mut env: EnvUnowned<'local>,
    _: JClass<'local>,
    url: JString<'local>,
) -> bool {
    env.with_env(|env| -> jni::errors::Result<bool> {
        let url = url.try_to_string(env)?;
        let origin = ORIGIN.lock().expect("poisoned").clone().expect("the page is shown");
        if is_internal(&origin, &url) {
            return Ok(false);
        }
        send(PageEvent::OpenExternal(url));
        Ok(true)
    })
    .resolve::<ThrowRuntimeExAndDefault>()
}

/// `VektorActivity.hostChanged(String origin)`, called on Android's UI thread before the page
/// loads another host.
extern "system" fn host_changed<'local>(
    mut env: EnvUnowned<'local>,
    _: JClass<'local>,
    origin: JString<'local>,
) {
    env.with_env(|env| -> jni::errors::Result<()> {
        let origin = origin.try_to_string(env)?;
        let url = Url::parse(&origin).unwrap_or_else(|error| panic!("bad host {origin}: {error}"));
        *ORIGIN.lock().expect("poisoned") = Some(url.origin());
        send(PageEvent::HostChanged(url));
        Ok(())
    })
    .resolve::<ThrowRuntimeExAndDefault>()
}

/// `VektorActivity.message(String json)`, called on the WebView's JavaScript bridge thread.
extern "system" fn message<'local>(
    mut env: EnvUnowned<'local>,
    _: JClass<'local>,
    json: JString<'local>,
) {
    env.with_env(|env| -> jni::errors::Result<()> {
        // The page is untrusted: anything that does not parse is dropped. The bridge also reaches
        // the page's frames, which can at worst recolour the bars or start a sign-in.
        if let Ok(message) = serde_json::from_str(&json.try_to_string(env)?) {
            send(PageEvent::Message(message));
        }
        Ok(())
    })
    .resolve::<ThrowRuntimeExAndDefault>()
}

/// `VektorActivity.opened(String link)`, called on Android's UI thread.
extern "system" fn opened<'local>(
    mut env: EnvUnowned<'local>,
    _: JClass<'local>,
    link: JString<'local>,
) {
    env.with_env(|env| -> jni::errors::Result<()> {
        send(PageEvent::Opened(link.try_to_string(env)?));
        Ok(())
    })
    .resolve::<ThrowRuntimeExAndDefault>()
}

/// `VektorActivity.assistant(String json)`, called on Android's UI thread.
extern "system" fn assistant<'local>(
    mut env: EnvUnowned<'local>,
    _: JClass<'local>,
    json: JString<'local>,
) {
    env.with_env(|env| -> jni::errors::Result<()> {
        if let Ok(event) = serde_json::from_str(&json.try_to_string(env)?) {
            send(PageEvent::Assistant(event));
        }
        Ok(())
    })
    .resolve::<ThrowRuntimeExAndDefault>()
}

/// `VektorActivity.openPicker(String problem)`: the page asked for the host picker, or (with the
/// load error as `problem`) the host could not be reached.
extern "system" fn open_picker<'local>(
    mut env: EnvUnowned<'local>,
    _: JClass<'local>,
    problem: JString<'local>,
) {
    env.with_env(|env| -> jni::errors::Result<()> {
        let problem = match problem.is_null() {
            true => None,
            false => Some(problem.try_to_string(env)?),
        };
        send(PageEvent::OpenHostPicker(problem));
        Ok(())
    })
    .resolve::<ThrowRuntimeExAndDefault>()
}

/// `VektorActivity.closePicker()`: Back while the host picker is open.
extern "system" fn close_picker<'local>(_: EnvUnowned<'local>, _: JClass<'local>) {
    send(PageEvent::CloseHostPicker);
}

/// `VektorActivity.ime(long session, int kind, String text, int start, int end)`: an update from
/// the soft keyboard (`InputProxy`), applied to GPUI's focused text input on its next frame.
extern "system" fn ime<'local>(
    mut env: EnvUnowned<'local>,
    _: JClass<'local>,
    session: jlong,
    kind: jint,
    text: JString<'local>,
    start: jint,
    end: jint,
) {
    env.with_env(|env| -> jni::errors::Result<()> {
        host::ime_event(
            session as u64,
            kind,
            text.try_to_string(env)?,
            start as usize,
            end as usize,
        );
        Ok(())
    })
    .resolve::<ThrowRuntimeExAndDefault>()
}

/// The hosts the app can show, as `HostStore.toJson` lists them.
#[derive(Deserialize)]
pub struct Hosts {
    pub hosts: Vec<String>,
    pub current: String,
}

pub fn hosts() -> Hosts {
    let mut json = String::new();
    with_activity(|env, activity| {
        let value = env
            .call_method(activity, jni_str!("hostList"), jni_sig!("()Ljava/lang/String;"), &[])?
            .l()?;
        json = env.cast_local::<JString>(value)?.try_to_string(env)?;
        Ok(())
    });
    serde_json::from_str(&json).unwrap_or_else(|error| panic!("bad host list {json}: {error}"))
}

/// Shows `origin`, a known host; the one shown already reloads.
pub fn choose_host(origin: &str) {
    call_with_string(jni_str!("chooseHost"), origin);
}

/// Adds and shows the host `address` names, or says why it cannot.
pub fn add_host(address: &str) -> Result<(), String> {
    let mut problem = None;
    with_activity(|env, activity| {
        let address = env.new_string(address)?;
        let value = env
            .call_method(
                activity,
                jni_str!("addHost"),
                jni_sig!("(Ljava/lang/String;)Ljava/lang/String;"),
                &[JValue::Object(&address)],
            )?
            .l()?;
        let value = env.cast_local::<JString>(value)?;
        if !value.is_null() {
            problem = Some(value.try_to_string(env)?);
        }
        Ok(())
    });
    problem.map_or(Ok(()), Err)
}

/// Forgets `origin`, which is neither shown nor built in.
pub fn remove_host(origin: &str) {
    call_with_string(jni_str!("removeHost"), origin);
}

/// Hides the page while GPUI draws the host picker over the window, and the soft keyboard then
/// types into the picker; shows the page again when it closes.
pub fn show_host_picker(shown: bool) {
    with_activity(|env, activity| {
        env.call_method(
            activity,
            jni_str!("showHostPicker"),
            jni_sig!("(Z)V"),
            &[JValue::Bool(shown)],
        )?;
        Ok(())
    });
}

pub fn location_init(_: UnboundedSender<PageEvent>, _: &mut gpui::App) {}

pub fn location_watch(id: u64, high_accuracy: bool, background: bool, _: &gpui::App) {
    with_activity(|env, activity| {
        env.call_method(
            activity,
            jni_str!("locationWatch"),
            jni_sig!("(IZZ)V"),
            &[
                JValue::Int(id as i32),
                JValue::Bool(high_accuracy),
                JValue::Bool(background),
            ],
        )?;
        Ok(())
    });
}

pub fn location_get(id: u64, high_accuracy: bool, background: bool, _: &gpui::App) {
    with_activity(|env, activity| {
        env.call_method(
            activity,
            jni_str!("locationGet"),
            jni_sig!("(IZZ)V"),
            &[
                JValue::Int(id as i32),
                JValue::Bool(high_accuracy),
                JValue::Bool(background),
            ],
        )?;
        Ok(())
    });
}

pub fn location_clear(id: u64, _: &gpui::App) {
    with_activity(|env, activity| {
        env.call_method(
            activity,
            jni_str!("locationClear"),
            jni_sig!("(I)V"),
            &[JValue::Int(id as i32)],
        )?;
        Ok(())
    });
}

pub fn location_set_background(enabled: bool, _: &gpui::App) {
    with_activity(|env, activity| {
        env.call_method(
            activity,
            jni_str!("locationBackground"),
            jni_sig!("(Z)V"),
            &[JValue::Bool(enabled)],
        )?;
        Ok(())
    });
}

pub fn assistant_refresh_status(_: &gpui::App) {
    with_activity(|env, activity| {
        env.call_method(
            activity,
            jni_str!("refreshAssistantStatus"),
            jni_sig!("()V"),
            &[],
        )?;
        Ok(())
    });
}

pub fn assistant_request_role(_: &gpui::App) {
    with_activity(|env, activity| {
        env.call_method(
            activity,
            jni_str!("requestAssistantRole"),
            jni_sig!("()V"),
            &[],
        )?;
        Ok(())
    });
}

pub fn assistant_set_audio(active: bool, _: &gpui::App) {
    with_activity(|env, activity| {
        env.call_method(
            activity,
            jni_str!("setAssistantAudio"),
            jni_sig!("(Z)V"),
            &[JValue::Bool(active)],
        )?;
        Ok(())
    });
}

pub fn assistant_speak(text: &str, _: &gpui::App) {
    with_activity(|env, activity| {
        let text = env.new_string(text)?;
        env.call_method(
            activity,
            jni_str!("speak"),
            jni_sig!("(Ljava/lang/String;)V"),
            &[JValue::Object(&text)],
        )?;
        Ok(())
    });
}

pub fn assistant_stop_speaking(_: &gpui::App) {
    with_activity(|env, activity| {
        env.call_method(
            activity,
            jni_str!("stopSpeaking"),
            jni_sig!("()V"),
            &[],
        )?;
        Ok(())
    });
}

pub fn assistant_listen(_: &gpui::App) {
    with_activity(|env, activity| {
        env.call_method(activity, jni_str!("startListening"), jni_sig!("()V"), &[])?;
        Ok(())
    });
}

pub fn assistant_stop_listening(_: &gpui::App) {
    with_activity(|env, activity| {
        env.call_method(activity, jni_str!("stopListening"), jni_sig!("()V"), &[])?;
        Ok(())
    });
}

/// Binds `VektorActivity`'s native methods: the activity loads this library itself, so Java
/// cannot find them by name.
fn register_natives() {
    platform::with_env(|env| {
        let class = platform::find_app_class(env, "de.vektor.app.VektorActivity")?;
        let returns_boolean = jni_sig!("(Ljava/lang/String;)Z");
        let returns_nothing = jni_sig!("(Ljava/lang/String;)V");
        let takes_nothing = jni_sig!("()V");
        let ime_update = jni_sig!("(JILjava/lang/String;II)V");
        // SAFETY: each function has the JNI signature declared next to it.
        let methods = unsafe {
            [
                jni::NativeMethod::from_raw_parts(
                    jni_str!("leaves"),
                    returns_boolean.sig(),
                    leaves as *mut std::ffi::c_void,
                ),
                jni::NativeMethod::from_raw_parts(
                    jni_str!("message"),
                    returns_nothing.sig(),
                    message as *mut std::ffi::c_void,
                ),
                jni::NativeMethod::from_raw_parts(
                    jni_str!("opened"),
                    returns_nothing.sig(),
                    opened as *mut std::ffi::c_void,
                ),
                jni::NativeMethod::from_raw_parts(
                    jni_str!("assistant"),
                    returns_nothing.sig(),
                    assistant as *mut std::ffi::c_void,
                ),
                jni::NativeMethod::from_raw_parts(
                    jni_str!("hostChanged"),
                    returns_nothing.sig(),
                    host_changed as *mut std::ffi::c_void,
                ),
                jni::NativeMethod::from_raw_parts(
                    jni_str!("openPicker"),
                    returns_nothing.sig(),
                    open_picker as *mut std::ffi::c_void,
                ),
                jni::NativeMethod::from_raw_parts(
                    jni_str!("closePicker"),
                    takes_nothing.sig(),
                    close_picker as *mut std::ffi::c_void,
                ),
                jni::NativeMethod::from_raw_parts(
                    jni_str!("ime"),
                    ime_update.sig(),
                    ime as *mut std::ffi::c_void,
                ),
            ]
        };
        // SAFETY: as above.
        unsafe { env.register_native_methods(&class, &methods) }.map_err(|e| e.to_string())
    })
    .expect("failed to register the activity's native methods");
}
