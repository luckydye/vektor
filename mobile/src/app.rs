//! The window: on Android the page fills the safe area and the system bars around it take on the
//! colours of the page's edges next to them; on iOS the page fills the whole screen.

use crate::shell::{
    PageMessage, SignIn, assistant_event_script, may_open_externally, sign_in_code,
};
use futures::StreamExt as _;
use futures::channel::mpsc::{UnboundedReceiver, UnboundedSender};
use gpui::{
    AnyElement, App, Bounds, Context, Subscription, Task, Window, WindowBounds, WindowOptions, canvas, div,
    prelude::*, px, rgb, size,
};
#[cfg(target_os = "android")]
use gpui::Entity;

#[cfg(target_os = "android")]
use crate::host_picker::{Close, HostPicker};
use url::Url;

use crate::{Page, PageEvent};

/// Window size when the touch UI runs on a desktop during development.
pub const DEVELOPMENT_WINDOW: (f32, f32) = (393., 852.);

pub struct MobileApp {
    pub page: Page,
    pub url: Url,
    /// Colour of the page's top edge, which the status bar takes on.
    pub chrome: u32,
    /// The browser sign-in in progress.
    pub sign_in: Option<SignIn>,
    /// The host picker, shown instead of the page while open (Android).
    #[cfg(target_os = "android")]
    pub picker: Option<(Entity<HostPicker>, Subscription)>,
    /// Whether the system bars are styled for a light screen, once styled.
    pub light_bars: Option<bool>,
    /// GPUI tells observers of a light/dark switch but does not redraw by itself.
    pub _appearance: Subscription,
    pub _events: Task<()>,
}

impl MobileApp {
    pub fn open_window(
        url: Url,
        events: UnboundedSender<PageEvent>,
        receiver: UnboundedReceiver<PageEvent>,
        cx: &mut App,
    ) {
        let options = match cfg!(any(target_os = "ios", target_os = "android")) {
            true => WindowOptions::default(),
            false => {
                let (width, height) = DEVELOPMENT_WINDOW;
                WindowOptions {
                    window_bounds: Some(WindowBounds::Windowed(Bounds::centered(
                        None,
                        size(px(width), px(height)),
                        cx,
                    ))),
                    ..Default::default()
                }
            }
        };
        cx.open_window(options, |window, cx| {
            cx.new(|cx| MobileApp::new(url, events, receiver, window, cx))
        })
        .expect("failed to open main window");
    }

    pub fn new(
        url: Url,
        events: UnboundedSender<PageEvent>,
        mut receiver: UnboundedReceiver<PageEvent>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        let page = Page::new(&url, events, window);
        let pump = cx.spawn(async move |this, cx| {
            while let Some(event) = receiver.next().await {
                if this.update(cx, |this, cx| this.handle(event, cx)).is_err() {
                    break;
                }
            }
        });
        Self {
            page,
            url,
            chrome: 0xffffff,
            sign_in: None,
            #[cfg(target_os = "android")]
            picker: None,
            light_bars: None,
            _appearance: cx.observe_window_appearance(window, |_, _, cx| cx.notify()),
            _events: pump,
        }
    }

    pub fn handle(&mut self, event: PageEvent, cx: &mut Context<Self>) {
        match event {
            PageEvent::Message(PageMessage::ChromeColor { top }) => {
                let [r, g, b] = top;
                self.chrome = u32::from_be_bytes([0, r, g, b]);
                cx.notify();
            }
            PageEvent::Message(PageMessage::BrowserSignIn) => {
                let (sign_in, url) = SignIn::start(&self.url);
                self.sign_in = Some(sign_in);
                open_external(url.as_str(), cx);
            }
            PageEvent::Message(PageMessage::LocationGet {
                id,
                enable_high_accuracy,
                background,
            }) => crate::location::get(id, enable_high_accuracy, background, cx),
            PageEvent::Message(PageMessage::LocationWatch {
                id,
                enable_high_accuracy,
                background,
            }) => crate::location::watch(id, enable_high_accuracy, background, cx),
            PageEvent::Message(PageMessage::LocationClear { id }) => {
                crate::location::clear(id, cx)
            }
            PageEvent::Message(PageMessage::LocationBackground { enabled }) => {
                crate::location::set_background(enabled, cx)
            }
            PageEvent::Message(PageMessage::AssistantStatus) => {
                crate::assistant::refresh_status(cx)
            }
            PageEvent::Message(PageMessage::AssistantRequestRole) => {
                crate::assistant::request_role(cx)
            }
            PageEvent::Message(PageMessage::AssistantAudio { active }) => {
                crate::assistant::set_audio(active, cx)
            }
            PageEvent::Message(PageMessage::AssistantSpeak { text }) => {
                crate::assistant::speak(&text, cx)
            }
            PageEvent::Message(PageMessage::AssistantStopSpeaking) => {
                crate::assistant::stop_speaking(cx)
            }
            PageEvent::Message(PageMessage::AssistantListen) => crate::assistant::listen(cx),
            PageEvent::Message(PageMessage::AssistantStopListening) => {
                crate::assistant::stop_listening(cx)
            }
            PageEvent::Evaluate(script) => self.page.evaluate_quietly(&script),
            PageEvent::Assistant(event) => {
                self.page.evaluate_quietly(&assistant_event_script(&event))
            }
            PageEvent::Navigate(url) => self.page.load(&url),
            PageEvent::OpenExternal(url) => open_external(&url, cx),
            PageEvent::LeftOrigin(url) => {
                open_external(&url, cx);
                self.page.evaluate("history.back()");
            }
            PageEvent::Opened(link) => self.complete_sign_in(&link),
            // Browser sign-ins go to the host shown now; one in progress belonged to the old one.
            PageEvent::HostChanged(url) => {
                self.url = url;
                self.sign_in = None;
            }
            #[cfg(target_os = "android")]
            PageEvent::OpenHostPicker(problem) => self.open_picker(problem, cx),
            #[cfg(target_os = "android")]
            PageEvent::CloseHostPicker => self.close_picker(cx),
            #[cfg(not(target_os = "android"))]
            PageEvent::OpenHostPicker(_) | PageEvent::CloseHostPicker => {
                unreachable!("only Android has a host picker")
            }
        }
    }

    /// Shows the host picker instead of the page; opened again, it shows the new `problem`.
    #[cfg(target_os = "android")]
    pub fn open_picker(&mut self, problem: Option<String>, cx: &mut Context<Self>) {
        if let Some((picker, _)) = &self.picker {
            picker.update(cx, |picker, cx| picker.set_problem(problem, cx));
            return;
        }
        crate::android::show_host_picker(true);
        let picker = cx.new(|cx| HostPicker::new(problem, cx));
        let closed = cx.subscribe(&picker, |this, _, _: &Close, cx| this.close_picker(cx));
        self.picker = Some((picker, closed));
        cx.notify();
    }

    #[cfg(target_os = "android")]
    pub fn close_picker(&mut self, cx: &mut Context<Self>) {
        if self.picker.take().is_some() {
            crate::android::show_host_picker(false);
            cx.notify();
        }
    }

    /// `vektor-desktop://auth?code=…` from the browser. Links this app did not ask for find no
    /// sign-in in progress and are ignored.
    pub fn complete_sign_in(&mut self, link: &str) {
        let Some(code) = sign_in_code(link) else {
            return;
        };
        let Some(sign_in) = self.sign_in.take() else {
            return;
        };
        self.page.load(sign_in.complete(&self.url, &code).as_str());
    }
}

pub fn is_light(color: u32) -> bool {
    let [_, r, g, b] = color.to_be_bytes();
    0.2126 * f32::from(r) + 0.7152 * f32::from(g) + 0.0722 * f32::from(b) > 127.5
}

pub fn open_external(url: &str, cx: &App) {
    if may_open_externally(url) {
        cx.open_url(url);
    }
}

impl Render for MobileApp {
    fn render(&mut self, window: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        #[cfg(target_os = "android")]
        if let Some(picker) = self.picker.as_ref().map(|(picker, _)| picker.clone()) {
            self.style_system_bars(crate::tokens::Tokens::for_appearance(window.appearance()).light);
            return picker.into_any_element();
        }
        self.style_system_bars(is_light(self.chrome));
        self.render_page(window)
    }
}

impl MobileApp {
    pub fn style_system_bars(&mut self, light: bool) {
        if self.light_bars != Some(light) {
            Page::style_system_bars(light);
            self.light_bars = Some(light);
        }
    }

    pub fn render_page(&self, window: &Window) -> AnyElement {
        // On iOS the page runs under the system bars and keeps clear of them with CSS
        // `env(safe-area-inset-*)`, so its own drawers and tab bar reach the screen edges. On
        // Android it does so under the navigation bar (with `--safe-area-bottom`, which
        // `VektorActivity` sets), and starts below the status bar.
        let safe = match cfg!(target_os = "ios") {
            true => Default::default(),
            false => window.insets().safe_area,
        };
        let page = self.page.clone();
        div()
            .size_full()
            .flex()
            .flex_col()
            .bg(rgb(self.chrome))
            .pt(safe.top)
            .pr(safe.right)
            .pl(safe.left)
            .child(
                // The native webview sits on top of this area and follows its layout bounds.
                canvas(
                    move |bounds, window, _| page.place(bounds, window.scale_factor()),
                    |_, _, _, _| {},
                )
                .flex_1()
                .w_full(),
            )
            .into_any_element()
    }
}
