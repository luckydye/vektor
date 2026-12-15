//! The system assistant overlay's sheet, drawn by GPUI in `AssistantSession.java`'s `SurfaceView`.
//! The session runs in the `:assistant` process with GPUI in host mode (`gpui_android::host`):
//! Java owns the surface and the turn (listen, ask the bot, speak) and sends each state here.

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::Duration;

use futures::StreamExt as _;
use futures::channel::mpsc::{self, UnboundedSender};
use gpui::{
    Animation, AnimationExt as _, App, Context, FontWeight, Hsla, SharedString, Window,
    WindowOptions, div, prelude::*, px,
};
use gpui_android::android::host::{self, HostId};
use gpui_android::android::jni as platform;
use jni::errors::ThrowRuntimeExAndDefault;
use jni::objects::{JClass, JFloatArray, JIntArray, JObject, JString};
use jni::sys::{jfloat, jint, jlong};
use jni::EnvUnowned;
use serde::Deserialize;

use crate::tokens::{FONT, RADIUS_PANEL, Tokens, icon_button};

/// One assistant turn as `AssistantSession.update` describes it.
#[derive(Clone, Default, Deserialize)]
pub struct Turn {
    /// `idle`, `starting`, `listening`, `transcribing`, `thinking`, `speaking`, `done` or `error`.
    pub phase: String,
    pub bot: String,
    pub transcript: String,
    pub reply: String,
    pub message: String,
}

/// Each session's latest turn, and how to wake its sheet. A turn may arrive before GPUI has
/// opened the sheet's window, which then starts from it.
struct Sheet {
    turn: Turn,
    wake: Option<UnboundedSender<()>>,
}

static SHEETS: Mutex<Option<HashMap<HostId, Sheet>>> = Mutex::new(None);

fn with_sheets<T>(f: impl FnOnce(&mut HashMap<HostId, Sheet>) -> T) -> T {
    f(SHEETS.lock().expect("poisoned").get_or_insert_with(HashMap::new))
}

fn latest(id: HostId) -> Turn {
    with_sheets(|sheets| sheets.get(&id).map(|sheet| sheet.turn.clone()).unwrap_or_default())
}

pub struct AssistantSheet {
    id: HostId,
    turn: Turn,
    _pump: gpui::Task<()>,
}

impl AssistantSheet {
    fn open(id: HostId, cx: &mut App) {
        let (wake, mut woken) = mpsc::unbounded();
        with_sheets(|sheets| {
            sheets
                .entry(id)
                .or_insert_with(|| Sheet { turn: Turn::default(), wake: None })
                .wake = Some(wake);
        });
        cx.open_window(WindowOptions::default(), |_, cx| {
            cx.new(|cx| {
                let pump = cx.spawn(async move |this, cx| {
                    while woken.next().await.is_some() {
                        let updated = this.update(cx, |this: &mut Self, cx: &mut Context<Self>| {
                            this.turn = latest(this.id);
                            cx.notify();
                        });
                        if updated.is_err() {
                            break;
                        }
                    }
                });
                Self { id, turn: latest(id), _pump: pump }
            })
        })
        .expect("failed to open the assistant sheet");
    }
}

fn label(turn: &Turn) -> String {
    match turn.phase.as_str() {
        "listening" => "Listening…".into(),
        "transcribing" => "One moment…".into(),
        "thinking" => "Thinking…".into(),
        "speaking" => "Speaking…".into(),
        "error" => "Tap the mic to try again".into(),
        "done" if !turn.bot.is_empty() => format!("Ask {} again", turn.bot),
        "done" => "Ask again".into(),
        _ => "Starting…".into(),
    }
}

/// Phases where the assistant is busy: the pill glows in the accent colour.
fn is_busy(phase: &str) -> bool {
    matches!(phase, "starting" | "listening" | "transcribing" | "thinking" | "speaking")
}

/// Four bars that move with the voice while listening or speaking, and rest otherwise.
fn waveform(phase: &str, tokens: &Tokens) -> impl IntoElement {
    let moving = matches!(phase, "listening" | "speaking");
    let color = tokens.accent;
    div()
        .size(px(40.))
        .flex_none()
        .rounded_full()
        .bg(tokens.accent_soft)
        .flex()
        .items_center()
        .justify_center()
        .gap(px(3.))
        .children((0..4).map(move |index| {
            let bar = div().w(px(3.)).h(px(5.)).rounded_full().bg(color);
            match moving {
                true => bar
                    .with_animation(
                        SharedString::from(format!("bar-{index}")),
                        Animation::new(Duration::from_millis(900)).repeat(),
                        move |bar, delta| {
                            let wave = ((delta + index as f32 * 0.23) * std::f32::consts::TAU).sin();
                            bar.h(px(5. + 11. * wave.abs()))
                        },
                    )
                    .into_any_element(),
                false => bar.into_any_element(),
            }
        }))
}

/// A microphone drawn from shapes: capsule, cradle and stand.
fn mic_icon(color: Hsla) -> impl IntoElement {
    div()
        .flex()
        .flex_col()
        .items_center()
        .child(div().w(px(8.)).h(px(12.)).rounded_full().bg(color))
        .child(
            div()
                .mt(px(1.))
                .w(px(13.))
                .h(px(6.))
                .border_b(px(1.5))
                .border_l(px(1.5))
                .border_r(px(1.5))
                .border_color(color)
                .rounded_b(px(7.)),
        )
        .child(div().w(px(1.5)).h(px(3.)).bg(color))
}

impl Render for AssistantSheet {
    fn render(&mut self, window: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        let tokens = Tokens::for_appearance(window.appearance());
        let turn = &self.turn;
        let phase = turn.phase.as_str();

        let caption = (!turn.transcript.is_empty() || !turn.reply.is_empty() || phase == "error")
            .then(|| {
                div()
                    .id("caption")
                    .max_h(px(280.))
                    .overflow_y_scroll()
                    .rounded(px(RADIUS_PANEL))
                    .bg(tokens.surface)
                    .border_1()
                    .border_color(tokens.line)
                    .shadow(tokens.elevation(0.))
                    .px(px(16.))
                    .py(px(14.))
                    .flex()
                    .flex_col()
                    .gap(px(8.))
                    .on_click(|_, _, cx| cx.stop_propagation())
                    .when(!turn.transcript.is_empty(), |caption| {
                        caption.child(
                            div()
                                .italic()
                                .text_size(px(17.))
                                .line_height(px(24.))
                                .text_color(tokens.ink)
                                .child(turn.transcript.clone()),
                        )
                    })
                    .when(phase == "error", |caption| {
                        caption.child(
                            div()
                                .text_size(px(15.))
                                .line_height(px(22.))
                                .text_color(tokens.danger_text)
                                .child(turn.message.clone()),
                        )
                    })
                    .when(phase != "error" && !turn.reply.is_empty(), |caption| {
                        caption.child(
                            div()
                                .text_size(px(15.))
                                .line_height(px(22.))
                                .text_color(tokens.ink_muted)
                                .child(turn.reply.clone()),
                        )
                    })
            });

        let bar = div()
            .h(px(56.))
            .w_full()
            .rounded_full()
            .bg(tokens.surface)
            .border_1()
            .border_color(tokens.line)
            .shadow(tokens.elevation(0.))
            .flex()
            .items_center()
            .gap(px(4.))
            .pl(px(7.))
            .pr(px(6.))
            .child(waveform(phase, &tokens))
            .child(
                div()
                    .flex_1()
                    .px(px(8.))
                    .text_size(px(15.))
                    .font_weight(FontWeight::MEDIUM)
                    .text_color(tokens.ink_subtle)
                    .child(label(turn)),
            )
            .child(
                icon_button("again", &tokens)
                    .on_click(|_, _, cx| {
                        cx.stop_propagation();
                        listen_again();
                    })
                    .child(mic_icon(tokens.ink)),
            )
            .child(
                icon_button("close", &tokens)
                    .on_click(|_, _, cx| {
                        cx.stop_propagation();
                        cx.hide();
                    })
                    .child(
                        div()
                            .text_size(px(22.))
                            .line_height(px(22.))
                            .text_color(tokens.ink_subtle)
                            .child("×"),
                    ),
            );
        let bar = match is_busy(phase) {
            // The accent glow breathes while the assistant listens, thinks or speaks.
            true => {
                let breathe = tokens.elevation(1.);
                bar.with_animation(
                    "breathe",
                    Animation::new(Duration::from_millis(1800)).repeat(),
                    move |bar, delta| {
                        let glow = 0.35 + 0.65 * (1. - (2. * delta - 1.).abs());
                        let mut shadows = breathe.clone();
                        if let Some(accent) = shadows.last_mut() {
                            accent.color = accent.color.opacity(glow);
                        }
                        bar.shadow(shadows)
                    },
                )
                .into_any_element()
            }
            false => bar.into_any_element(),
        };

        div()
            .id("overlay")
            .size_full()
            .flex()
            .flex_col()
            .justify_end()
            .font_family(FONT)
            // A tap anywhere but the caption and the bar dismisses, as with the system's own.
            .on_click(|_, _, cx| cx.hide())
            .child(
                div()
                    .w_full()
                    .flex()
                    .flex_col()
                    .gap(px(10.))
                    .px(px(20.))
                    // The surface already ends above the navigation bar (`AssistantSession`).
                    .pb(px(12.))
                    .children(caption)
                    .child(bar),
            )
    }
}

/// The mic button: `AssistantSession.Host.listenAgain`, through GPUI's host object.
fn listen_again() {
    platform::with_env(|env| {
        let host = platform::activity(env)?;
        env.call_method(&host, jni::jni_str!("listenAgain"), jni::jni_sig!("()V"), &[])
            .map_err(|error| error.to_string())?;
        Ok(())
    })
    .expect("failed to ask the assistant session to listen again");
}

/// `AssistantSession.nativeStart(long id, Object host)`, on the UI thread when a session is created.
#[unsafe(no_mangle)]
pub extern "system" fn Java_de_vektor_app_AssistantSession_nativeStart<'local>(
    mut env: EnvUnowned<'local>,
    _: JClass<'local>,
    id: jlong,
    host_object: JObject<'local>,
) {
    env.with_env(|env| -> jni::errors::Result<()> {
        android_logger::init_once(
            android_logger::Config::default()
                .with_max_level(log::LevelFilter::Info)
                .with_tag("vektor-assistant"),
        );
        platform::install_panic_hook();
        host::set_activity(env, id as HostId, &host_object)
            .unwrap_or_else(|error| panic!("cannot register the assistant session: {error}"));
        // The app underneath shows through around the pill.
        host::set_transparent_windows(true);
        host::on_open_window(|id, cx| AssistantSheet::open(id, cx));
        host::start(|_| {});
        Ok(())
    })
    .resolve::<ThrowRuntimeExAndDefault>()
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_de_vektor_app_AssistantSession_nativeSurfaceCreated<'local>(
    mut env: EnvUnowned<'local>,
    _: JClass<'local>,
    id: jlong,
    surface: JObject<'local>,
    scale: jfloat,
) {
    env.with_env(|env| -> jni::errors::Result<()> {
        // SAFETY: `env` is this thread's JNIEnv and `surface` an `android.view.Surface`. ndk links
        // an older jni-sys, whose pointer types are the same C types under another name.
        let window = unsafe {
            ndk::native_window::NativeWindow::from_surface(
                env.get_raw().cast(),
                surface.as_raw().cast(),
            )
        }
        .expect("the SurfaceView's Surface has no native window");
        host::surface_created(id as HostId, window, scale);
        Ok(())
    })
    .resolve::<ThrowRuntimeExAndDefault>()
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_de_vektor_app_AssistantSession_nativeSurfaceDestroyed(
    _: EnvUnowned<'_>,
    _: JClass<'_>,
    id: jlong,
) {
    host::surface_destroyed(id as HostId);
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_de_vektor_app_AssistantSession_nativeResumed(
    _: EnvUnowned<'_>,
    _: JClass<'_>,
    id: jlong,
) {
    host::resumed(id as HostId);
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_de_vektor_app_AssistantSession_nativePaused(
    _: EnvUnowned<'_>,
    _: JClass<'_>,
    id: jlong,
) {
    host::paused(id as HostId);
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_de_vektor_app_AssistantSession_nativeHostDestroyed(
    _: EnvUnowned<'_>,
    _: JClass<'_>,
    id: jlong,
) {
    with_sheets(|sheets| sheets.remove(&(id as HostId)));
    host::host_destroyed(id as HostId);
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_de_vektor_app_AssistantSession_nativeState<'local>(
    mut env: EnvUnowned<'local>,
    _: JClass<'local>,
    id: jlong,
    json: JString<'local>,
) {
    env.with_env(|env| -> jni::errors::Result<()> {
        let json = json.try_to_string(env)?;
        let turn: Turn = serde_json::from_str(&json)
            .unwrap_or_else(|error| panic!("bad assistant state {json}: {error}"));
        let wake = with_sheets(|sheets| {
            let sheet = sheets
                .entry(id as HostId)
                .or_insert_with(|| Sheet { turn: Turn::default(), wake: None });
            sheet.turn = turn;
            sheet.wake.clone()
        });
        if let Some(wake) = wake {
            let _ = wake.unbounded_send(());
        }
        Ok(())
    })
    .resolve::<ThrowRuntimeExAndDefault>()
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_de_vektor_app_AssistantSession_nativeTouch<'local>(
    mut env: EnvUnowned<'local>,
    _: JClass<'local>,
    action: jint,
    action_index: jint,
    ids: JIntArray<'local>,
    xs: JFloatArray<'local>,
    ys: JFloatArray<'local>,
) {
    env.with_env(|env| -> jni::errors::Result<()> {
        let count = ids.len(env)?;
        let mut id_values = vec![0; count];
        let mut x_values = vec![0.; count];
        let mut y_values = vec![0.; count];
        ids.get_region(env, 0, &mut id_values)?;
        xs.get_region(env, 0, &mut x_values)?;
        ys.get_region(env, 0, &mut y_values)?;
        let pointers: Vec<host::Pointer> = (0..count)
            .map(|index| host::Pointer { id: id_values[index], x: x_values[index], y: y_values[index] })
            .collect();
        host::motion_event(action as u32, action_index as usize, &pointers);
        Ok(())
    })
    .resolve::<ThrowRuntimeExAndDefault>()
}

