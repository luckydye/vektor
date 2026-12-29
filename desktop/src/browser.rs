use std::{
    path::PathBuf,
    rc::Rc,
    sync::atomic::{AtomicU64, Ordering},
    time::Duration,
};

use crate::shell::{
    CHROME_COLOR_SCRIPT, PageMessage, SignIn, TITLE_BAR_SCRIPT, may_open_externally,
    native_app_script, sign_in_code,
};
use futures::{StreamExt, channel::mpsc};
use gpui::{
    Animation, AnimationExt, AnyElement, App, Bounds, Context, DispatchPhase, FocusHandle, Global,
    IntoElement, KeyDownEvent, MouseButton, MouseMoveEvent, MouseUpEvent, Pixels, Point, Render,
    Rgba, SharedString, TitlebarOptions, Window, WindowAppearance, WindowBounds, WindowHandle,
    WindowOptions, actions, canvas, div, point, prelude::*, px, size,
};
use objc2::{class, msg_send, rc::Retained, runtime::AnyObject};
use objc2_app_kit::NSEvent;
use objc2_foundation::{NSArray, NSPoint, NSString};
use serde::{Deserialize, Serialize};
use url::Url;
use wry::http::Request;
use wry::{
    NewWindowResponse, PageLoadEvent, Rect, WebView, WebViewBuilder, WebViewExtMacOS,
    dpi::{LogicalPosition, LogicalSize},
};

use crate::{
    Paste,
    find_bar::FindBar,
    host_menu,
    host_picker::{HostPicker, Picker, Problem},
    hosts::{Hosts, is_local, label, origin_of},
    load_errors,
    local::{self, LocalServer},
    location::{self, LOCATION_SCRIPT},
    mounts::{MountConfig, Mounts, is_plain_name, mountpoint, support_dir, write},
    palette::Palette,
    tab_bar::{self, TabBar, TabLabel},
    text_input::type_into,
    titlebar::{self, Cutout, Strip, ns_window},
    tokens::Tokens,
};

actions!(
    browser,
    [
        NewTab,
        CloseTab,
        NextTab,
        PreviousTab,
        ShowHosts,
        Reload,
        ToggleDevTools,
        Find,
        FindNext,
        FindPrevious,
        DismissFind
    ]
);

/// WebKit only turns `target=_blank` into a new-window request, so modifier/middle clicks and
/// links off the page's host are rerouted through `window.open`.
const LINK_SCRIPT: &str = r#"
for (const type of ["click", "auxclick"]) {
  window.addEventListener(type, (event) => {
    if (event.defaultPrevented || event.button > 1) return;
    const anchor = event.target instanceof Element && event.target.closest("a[href]");
    // Editable documents open their own links on modifier clicks.
    if (!anchor || anchor.isContentEditable) return;
    const url = new URL(anchor.href);
    if (url.protocol !== "http:" && url.protocol !== "https:") return;
    if (url.origin === location.origin && !event.metaKey && event.button === 0) return;
    event.preventDefault();
    window.open(url.href, "_blank");
  });
}
"#;

/// macOS WebKit has no native switch for rubber-banding; every scroller opts out instead, which
/// also stops scroll chaining, as in native apps.
const OVERSCROLL_SCRIPT: &str = r#"
{
  const sheet = new CSSStyleSheet();
  sheet.replaceSync("* { overscroll-behavior: none; }");
  document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
}
"#;

/// In-page search behind the find bar. Matches are painted with the CSS Custom Highlight API so
/// the page's DOM and selection stay untouched; returns "current/total".
const FIND_SCRIPT: &str = r#"
{
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(`
    ::highlight(vektor-find) { background-color: rgb(255 214 0 / 0.4); }
    ::highlight(vektor-find-current) { background-color: rgb(255 150 0 / 0.8); }
  `);
  document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
  let last = "";
  let index = 0;
  window.__vektorFind = (query, step) => {
    const needle = query.toLowerCase();
    const ranges = [];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); needle && node; node = walker.nextNode()) {
      const parent = node.parentElement;
      if (!parent || parent.closest("script, style, noscript") || !parent.checkVisibility()) continue;
      const text = node.data.toLowerCase();
      for (let at = text.indexOf(needle); at !== -1; at = text.indexOf(needle, at + needle.length)) {
        const range = new Range();
        range.setStart(node, at);
        range.setEnd(node, at + needle.length);
        ranges.push(range);
      }
    }
    index = query === last && ranges.length ? (index + step + ranges.length) % ranges.length : 0;
    last = query;
    CSS.highlights.set("vektor-find", new Highlight(...ranges));
    CSS.highlights.set("vektor-find-current", new Highlight(...ranges.slice(index, index + 1)));
    ranges[index]?.startContainer.parentElement.scrollIntoView({ block: "center" });
    return `${ranges.length ? index + 1 : 0}/${ranges.length}`;
  };
}
"#;

/// WebKit throttles rendering and requestAnimationFrame to 60fps by default, even on 120Hz displays.
fn unlock_frame_rate(webview: &WebView) {
    let features: Retained<NSArray<AnyObject>> =
        unsafe { msg_send![class!(WKPreferences), _features] };
    let feature = features
        .iter()
        .find(|feature| {
            let key: Retained<NSString> = unsafe { msg_send![feature, key] };
            key.to_string() == "PreferPageRenderingUpdatesNear60FPSEnabled"
        })
        .expect("WebKit has no 60fps rendering feature flag");
    let preferences = unsafe { webview.webview().configuration().preferences() };
    let _: () = unsafe { msg_send![&preferences, _setEnabled: false, forFeature: &*feature] };
}

/// Webview callbacks fire outside gpui's update cycle, so they are funnelled through a channel
/// and delivered to whichever window holds the tab by then.
pub enum TabEvent {
    TitleChanged(u64, String),
    /// A link in the tab asked for a new tab: in the same window for a host of the app, in the
    /// system browser for anything else.
    OpenLink(u64, String),
    /// The tab's main frame starts to show this URL.
    Committed(u64, String),
    /// The webview could not load a page, and why; see `load_errors::view_id`.
    LoadFailed(usize, String),
    FindResult(u64, String),
    /// A message from a page of the given origin.
    Page(u64, String, PageMessage),
    /// The app's answer to something the page asked for.
    Script(u64, String),
}

pub struct TabEvents(pub mpsc::UnboundedSender<TabEvent>);

impl Global for TabEvents {}

/// Tab ids are unique across windows, so events still find a tab that moved to another window.
static NEXT_TAB_ID: AtomicU64 = AtomicU64::new(0);

/// The open windows and their tabs, restored on the next launch.
#[derive(Serialize, Deserialize, Default)]
pub struct Session {
    #[serde(default)]
    pub windows: Vec<WindowSession>,
}

#[derive(Serialize, Deserialize)]
pub struct WindowSession {
    pub tabs: Vec<String>,
    pub active: usize,
}

pub fn session_path() -> PathBuf {
    support_dir().join("session.json")
}

pub struct FindState {
    pub query: String,
    pub result: Option<SharedString>,
}

pub struct Tab {
    pub id: u64,
    pub title: SharedString,
    pub webview: Rc<WebView>,
    /// The page last asked for or loaded.
    pub url: String,
    /// `url` has not started to show yet.
    pub loading: bool,
    /// Drawn instead of the page.
    pub cover: Option<Cover>,
    /// Colour of the page's top edge, which the chrome takes on while this tab is active.
    pub chrome: u32,
    /// How wide the page's sidebar is, when the page fills the window and leaves the rest of its
    /// top to the tabs.
    pub sidebar: Option<f32>,
}

pub enum Cover {
    /// Nothing of the page has arrived yet.
    Opening,
    Hosts(Picker),
}

impl Tab {
    /// The page the tab shows, or is about to.
    pub fn address(&self) -> String {
        if self.loading {
            return self.url.clone();
        }
        // wry's `url()` panics on a nil URL.
        match unsafe { self.webview.webview().URL() } {
            Some(url) => url
                .absoluteString()
                .expect("webview URL has no string")
                .to_string(),
            None => self.url.clone(),
        }
    }

    pub fn origin(&self) -> String {
        origin_of(&self.url).expect("tab shows no host")
    }
}

pub struct Browser {
    pub tabs: Vec<Tab>,
    pub active: usize,
    /// Open while the find bar is shown.
    pub find: Option<FindState>,
    pub find_focus: FocusHandle,
    pub strip: Retained<Strip>,
    /// The host picker's address field.
    pub address_focus: FocusHandle,
    /// The browser sign-in in progress, with the tab and the host it is for.
    pub sign_in: Option<(u64, Url, SignIn)>,
    /// Set while a tab of this window is being dragged.
    pub drag: Option<TabDrag>,
}

pub struct TabDrag {
    pub id: u64,
    /// Where the pointer holds the tab, relative to the tab's top-left corner.
    pub grab: Point<Pixels>,
    /// The window the tab was torn off into; it follows the pointer until the drag ends.
    pub torn: Option<WindowHandle<Browser>>,
}

/// Where a new window's tabs come from.
pub enum TabSource {
    Url(String),
    /// A live tab moved over from another window, page state and all.
    Moved(Tab),
}

pub fn browsers(cx: &App) -> Vec<WindowHandle<Browser>> {
    cx.windows()
        .into_iter()
        .filter_map(|window| window.downcast::<Browser>())
        .collect()
}

pub fn window_options(bounds: Bounds<Pixels>, focus: bool) -> WindowOptions {
    WindowOptions {
        window_bounds: Some(WindowBounds::Windowed(bounds)),
        titlebar: Some(TitlebarOptions {
            title: Some("Vektor".into()),
            appears_transparent: true,
            traffic_light_position: Some(point(px(16.), px(17.))),
        }),
        focus,
        window_min_size: Some(size(px(480.), px(320.))),
        // macOS would move the window when a tab is dragged; the tab bar moves it instead.
        is_movable: false,
        app_owns_titlebar_drag: true,
        ..Default::default()
    }
}

pub fn open_browser(
    tabs: Vec<TabSource>,
    active: usize,
    options: WindowOptions,
    cx: &mut App,
) -> WindowHandle<Browser> {
    cx.open_window(options, |window, cx| {
        cx.new(|cx| {
            let mut browser = Browser::new(window, cx);
            for tab in tabs {
                match tab {
                    TabSource::Url(url) => browser.open_tab(&url, window, cx),
                    TabSource::Moved(tab) => browser.adopt_tab(tab, window, cx),
                }
            }
            browser.activate(active, cx);
            browser
        })
    })
    .expect("failed to open window")
}

/// Starts delivering webview callbacks to the windows holding their tabs.
pub fn route_tab_events(cx: &mut App) {
    let (events, mut receiver) = mpsc::unbounded();
    load_errors::init(events.clone());
    cx.set_global(TabEvents(events));
    cx.spawn(async move |cx| {
        while let Some(event) = receiver.next().await {
            cx.update(|cx| deliver(event, cx));
        }
    })
    .detach();
}

fn deliver(event: TabEvent, cx: &mut App) {
    let id = match &event {
        TabEvent::TitleChanged(id, _)
        | TabEvent::OpenLink(id, _)
        | TabEvent::Committed(id, _)
        | TabEvent::FindResult(id, _)
        | TabEvent::Page(id, _, _)
        | TabEvent::Script(id, _) => *id,
        TabEvent::LoadFailed(view, _) => match tab_of_view(*view, cx) {
            Some(id) => id,
            None => return,
        },
    };
    // Events can land after their tab was closed.
    let Some(browser) = browsers(cx).into_iter().find(|browser| {
        browser
            .read(cx)
            .is_ok_and(|browser| browser.tabs.iter().any(|tab| tab.id == id))
    }) else {
        return;
    };
    browser
        .update(cx, |this, window, cx| match event {
            TabEvent::TitleChanged(id, title) => this.set_title(id, title, cx),
            TabEvent::OpenLink(_, url) => match cx.global::<Hosts>().known(&url) {
                Some(_) => this.open_tab(&url, window, cx),
                None => open_external(&url, cx),
            },
            TabEvent::Committed(id, url) => this.committed(id, url, cx),
            TabEvent::LoadFailed(_, reason) => this.load_failed(id, reason, cx),
            TabEvent::FindResult(id, result) => this.set_find_result(id, &result, cx),
            TabEvent::Page(id, origin, message) => {
                this.handle_page_message(id, origin, message, cx)
            }
            TabEvent::Script(id, script) => this.evaluate(id, &script),
        })
        .expect("browser window vanished while delivering a tab event");
}

fn tab_of_view(view: usize, cx: &App) -> Option<u64> {
    browsers(cx).into_iter().find_map(|browser| {
        let browser = browser.read(cx).ok()?;
        let tab = browser
            .tabs
            .iter()
            .find(|tab| load_errors::view_id(&tab.webview) == view)?;
        Some(tab.id)
    })
}

/// Writes the session of every open window; quitting keeps the windows alive until this runs.
/// When closing the last window quit the app, that window has already been saved.
pub fn save_session(cx: &App) {
    let open = browsers(cx);
    if open.is_empty() {
        return;
    }
    let windows = open
        .iter()
        .map(|browser| browser.read(cx).expect("browser is readable").session())
        .collect();
    write(session_path(), &Session { windows });
}

impl Browser {
    pub fn new(window: &mut Window, cx: &mut Context<Self>) -> Self {
        cx.observe_global::<Mounts>(|this, cx| this.broadcast_mounts(cx))
            .detach();
        cx.observe_global::<Hosts>(|this, cx| this.broadcast_hosts(cx))
            .detach();
        cx.observe_global::<LocalServer>(|this, cx| this.follow_local_server(cx))
            .detach();
        let this = cx.weak_entity();
        window.on_window_should_close(cx, move |_, cx| {
            this.update(cx, |this, cx| this.save_if_last(cx))
                .expect("browser outlives its window");
            true
        });

        Self {
            tabs: Vec::new(),
            active: 0,
            find: None,
            find_focus: cx.focus_handle(),
            strip: Strip::new(window),
            address_focus: cx.focus_handle(),
            sign_in: None,
            drag: None,
        }
    }

    pub fn session(&self) -> WindowSession {
        WindowSession {
            tabs: self.tabs.iter().map(Tab::address).collect(),
            active: self.active,
        }
    }

    /// Closing a window forgets its tabs, unless it is the last one.
    pub fn save_if_last(&self, cx: &App) {
        if browsers(cx).len() == 1 {
            let windows = vec![self.session()];
            write(session_path(), &Session { windows });
        }
    }

    pub fn open_tab(&mut self, url: &str, window: &mut Window, cx: &mut Context<Self>) {
        let id = NEXT_TAB_ID.fetch_add(1, Ordering::Relaxed);
        let events = &cx.global::<TabEvents>().0;
        let titles = events.clone();
        let opener = events.clone();
        let loads = events.clone();
        let ipc = events.clone();
        let webview = WebViewBuilder::new()
            .with_devtools(true)
            // The window behind it is in the page's colour, where WebKit would start out white.
            .with_transparent(true)
            .with_accept_first_mouse(true)
            .with_bounds(Rect::default())
            .with_initialization_script(native_app_script(env!("CARGO_PKG_VERSION")))
            .with_initialization_script(LINK_SCRIPT)
            .with_initialization_script(OVERSCROLL_SCRIPT)
            .with_initialization_script(FIND_SCRIPT)
            .with_initialization_script(CHROME_COLOR_SCRIPT)
            .with_initialization_script(TITLE_BAR_SCRIPT)
            .with_initialization_script(LOCATION_SCRIPT)
            .with_ipc_handler(move |request: Request<String>| {
                let Some(origin) = origin_of(&request.uri().to_string()) else {
                    return;
                };
                // The page is untrusted: anything that does not parse is dropped.
                if let Ok(message) = serde_json::from_str(request.body()) {
                    let _ = ipc.unbounded_send(TabEvent::Page(id, origin, message));
                }
            })
            .with_document_title_changed_handler(move |title| {
                let _ = titles.unbounded_send(TabEvent::TitleChanged(id, title));
            })
            .with_new_window_req_handler(move |url, _| {
                let _ = opener.unbounded_send(TabEvent::OpenLink(id, url));
                NewWindowResponse::Deny
            })
            // The navigation handler also sees iframes (e.g. Figma embeds), so the hosts are
            // enforced on committed main-frame loads instead.
            .with_on_page_load_handler(move |event, url| {
                if matches!(event, PageLoadEvent::Started) {
                    let _ = loads.unbounded_send(TabEvent::Committed(id, url));
                }
            })
            .build_as_child(window)
            .expect("failed to create webview");
        unlock_frame_rate(&webview);
        load_errors::report(&webview);
        titlebar::prepare(&webview);

        self.tabs.push(Tab {
            id,
            url: url.into(),
            title: "Vektor".into(),
            webview: Rc::new(webview),
            chrome: app_color(cx.window_appearance()),
            sidebar: None,
            loading: true,
            cover: None,
        });
        self.active = self.tabs.len() - 1;
        self.go(self.active, url.into(), cx);
    }

    /// Shows a page of one of the hosts in the tab, starting the server on this Mac for its own.
    pub fn go(&mut self, index: usize, url: String, cx: &mut Context<Self>) {
        let target = if is_local(&url) {
            local::start(cx);
            let server = cx.global::<LocalServer>();
            matches!(server.state, local::State::Running).then(|| server.entry(&url))
        } else {
            Some(url.clone())
        };
        let tab = &mut self.tabs[index];
        tab.url = url;
        tab.loading = true;
        tab.cover = Some(Cover::Opening);
        tab.chrome = app_color(cx.window_appearance());
        tab.sidebar = None;
        if let Some(target) = target {
            tab.webview
                .load_url(&target)
                .expect("failed to load the page");
        }
        self.show(cx);
    }

    pub fn committed(&mut self, id: u64, url: String, cx: &mut Context<Self>) {
        let Some(origin) = cx.global::<Hosts>().known(&url) else {
            return self.return_to_host(id, &url, cx);
        };
        if let Some(tab) = self.tabs.iter_mut().find(|tab| tab.id == id) {
            // The host the tab is leaving can still finish a load.
            if tab.loading && tab.origin() != origin {
                return;
            }
            tab.url = url;
            tab.loading = false;
            let opened = matches!(tab.cover, Some(Cover::Opening));
            if opened {
                tab.cover = None;
            }
            if opened && self.tabs[self.active].id == id {
                self.show(cx);
            }
            cx.notify();
        }
    }

    pub fn load_failed(&mut self, id: u64, reason: String, cx: &mut Context<Self>) {
        if let Some(tab) = self.tabs.iter_mut().find(|tab| tab.id == id) {
            // Somebody already choosing a host needs no word on the one they may be leaving.
            if matches!(tab.cover, Some(Cover::Hosts(_))) {
                return;
            }
            tab.cover = Some(Cover::Hosts(Picker {
                problem: Some(Problem {
                    title: format!("Can't reach {}", label(&tab.origin())),
                    reason,
                }),
                ..Default::default()
            }));
            self.show(cx);
        }
    }

    /// Loads the tabs that waited for the server on this Mac, or says why it is not there.
    pub fn follow_local_server(&mut self, cx: &mut Context<Self>) {
        let failure = match &cx.global::<LocalServer>().state {
            local::State::Stopped | local::State::Starting => return,
            local::State::Running => None,
            local::State::Failed(reason) => Some(reason.clone()),
        };
        for index in 0..self.tabs.len() {
            let tab = &mut self.tabs[index];
            if !is_local(&tab.url) {
                continue;
            }
            match &failure {
                None if tab.loading => {
                    let url = tab.url.clone();
                    self.go(index, url, cx);
                }
                None => {}
                Some(reason) => {
                    tab.url = tab.address();
                    tab.loading = true;
                    tab.cover = Some(Cover::Hosts(Picker {
                        problem: Some(Problem {
                            title: "Vektor is not running on this Mac".into(),
                            reason: reason.clone(),
                        }),
                        ..Default::default()
                    }));
                }
            }
        }
        // Bringing the page to the front takes the focus, so not without a reason.
        if failure.is_some() {
            self.show(cx);
        }
    }

    pub fn open_hosts(&mut self, cx: &mut Context<Self>) {
        self.tabs[self.active].cover = Some(Cover::Hosts(Picker::default()));
        self.show(cx);
    }

    /// Closes the picker again only when there is a page behind it.
    pub fn toggle_hosts(&mut self, cx: &mut Context<Self>) {
        let tab = &self.tabs[self.active];
        match tab.cover {
            Some(Cover::Hosts(_)) if tab.loading => {}
            Some(Cover::Hosts(_)) => self.close_hosts(cx),
            _ => self.open_hosts(cx),
        }
    }

    pub fn close_hosts(&mut self, cx: &mut Context<Self>) {
        self.tabs[self.active].cover = None;
        self.show(cx);
    }

    pub fn open_host_menu(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let hosts = cx.global::<Hosts>().all();
        let origin = self.tabs[self.active].origin();
        let current = hosts
            .iter()
            .position(|host| *host == origin)
            .expect("tab is on an unknown host");
        let labels: Vec<_> = hosts.iter().map(|host| label(host)).collect();
        let ns_window = ns_window(window);
        // Outside of this update, since the window keeps drawing while the menu is open.
        cx.spawn(async move |this, cx| {
            let (x, y) = tab_bar::HOST_MENU_CORNER;
            let choice = host_menu::choose(&ns_window, NSPoint::new(x, y), &labels, current);
            this.update(cx, |this, cx| match choice {
                Some(host_menu::Choice::Manage) => this.open_hosts(cx),
                Some(host_menu::Choice::Host(index)) => {
                    let shown = index == current && !this.tabs[this.active].loading;
                    match shown {
                        true => this.close_hosts(cx),
                        false => this.choose_host(&hosts[index], cx),
                    }
                }
                None => {}
            })
            .expect("window closed under its menu");
        })
        .detach();
    }

    /// The host the active tab is on reloads.
    pub fn choose_host(&mut self, origin: &str, cx: &mut Context<Self>) {
        let tab = &self.tabs[self.active];
        let url = match tab.origin() == origin {
            true => tab.address(),
            false => format!("{origin}/"),
        };
        self.go(self.active, url, cx);
    }

    /// The active tab's open host picker.
    pub fn picker(&mut self) -> &mut Picker {
        match &mut self.tabs[self.active].cover {
            Some(Cover::Hosts(picker)) => picker,
            _ => panic!("the host picker is closed"),
        }
    }

    pub fn add_host(&mut self, cx: &mut Context<Self>) {
        let address = self.picker().address.clone();
        match cx.global_mut::<Hosts>().add(&address) {
            Ok(origin) => self.choose_host(&origin, cx),
            Err(refused) => {
                self.picker().refused = Some(refused);
                cx.notify();
            }
        }
    }

    /// The first click asks for confirmation, the second removes the host.
    pub fn remove_host(&mut self, origin: &str, cx: &mut Context<Self>) {
        let picker = self.picker();
        if picker.confirming.as_deref() == Some(origin) {
            picker.confirming = None;
            cx.global_mut::<Hosts>().remove(origin);
            cx.global_mut::<Mounts>().unmount_host(origin);
        } else {
            picker.confirming = Some(origin.to_string());
        }
        cx.notify();
    }

    pub fn edit_address(&mut self, address: String, cx: &mut Context<Self>) {
        let picker = self.picker();
        picker.address = address;
        picker.refused = None;
        cx.notify();
    }

    pub fn address_key_down(
        &mut self,
        event: &KeyDownEvent,
        _: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if event.keystroke.key == "enter" {
            self.add_host(cx);
        } else {
            let mut address = self.picker().address.clone();
            if !type_into(&mut address, event) {
                return;
            }
            self.edit_address(address, cx);
        }
        cx.stop_propagation();
    }

    /// The start page of the host the active tab is on.
    pub fn home(&self) -> String {
        format!("{}/", self.tabs[self.active].origin())
    }

    pub fn adopt_tab(&mut self, tab: Tab, window: &mut Window, cx: &mut Context<Self>) {
        tab.webview
            .reparent(Retained::as_ptr(&ns_window(window)).cast_mut())
            .expect("failed to move webview");
        self.tabs.push(tab);
        self.activate(self.tabs.len() - 1, cx);
    }

    pub fn activate(&mut self, index: usize, cx: &mut Context<Self>) {
        assert!(index < self.tabs.len(), "tab index {index} out of range");
        self.active = index;
        self.show(cx);
    }

    /// Brings the active tab's page to the front, or what covers it.
    pub fn show(&mut self, cx: &mut Context<Self>) {
        for (index, tab) in self.tabs.iter().enumerate() {
            tab.webview
                .set_visible(index == self.active && tab.cover.is_none())
                .expect("failed to toggle webview");
        }
        let tab = &self.tabs[self.active];
        if tab.cover.is_some() {
            self.find = None;
            tab.webview.focus_parent().expect("failed to focus window");
        } else {
            tab.webview.focus().expect("failed to focus webview");
        }
        if self.find.is_some() {
            self.search(0, cx);
        }
        cx.notify();
    }

    pub fn close(&mut self, index: usize, window: &mut Window, cx: &mut Context<Self>) {
        // The last tab stays until the window is gone, so that it can be saved.
        if self.tabs.len() == 1 {
            self.save_if_last(cx);
            window.remove_window();
            return;
        }
        self.remove_tab(index, cx);
    }

    /// Takes the tab out of this window, keeping the active one selected unless it is the one leaving.
    pub fn remove_tab(&mut self, index: usize, cx: &mut Context<Self>) -> Tab {
        let tab = self.tabs.remove(index);
        if !self.tabs.is_empty() {
            let active = if index < self.active {
                self.active - 1
            } else {
                self.active
            };
            self.activate(active.min(self.tabs.len() - 1), cx);
        }
        tab
    }

    pub fn start_drag(&mut self, index: usize, grab: Point<Pixels>) {
        self.drag = Some(TabDrag {
            id: self.tabs[index].id,
            grab,
            torn: None,
        });
    }

    /// Pulling a tab out of the tab bar moves it into a window of its own under the pointer.
    pub fn drag_moved(
        &mut self,
        position: Point<Pixels>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        // The pointer can still move between the drop and the next frame, which stops listening.
        let Some(drag) = self.drag.as_ref() else {
            return;
        };
        if let Some(torn) = drag.torn {
            let grab = drag.grab;
            torn.update(cx, |browser, window, _| {
                follow_pointer(grab, browser.leading(window), window)
            })
            .expect("torn-off window closed mid-drag");
            return;
        }
        let viewport = window.viewport_size();
        let in_bar = (px(-24.)..px(72.)).contains(&position.y)
            && (px(0.)..viewport.width).contains(&position.x);
        if in_bar || self.tabs.len() == 1 {
            return;
        }
        let index = self
            .tabs
            .iter()
            .position(|tab| tab.id == drag.id)
            .expect("dragged tab vanished");
        let grab = drag.grab;
        let tab = self.remove_tab(index, cx);
        // The drag goes on in the new window, so this window's preview and drop targets end here.
        cx.stop_active_drag(window);
        let bounds = Bounds::new(point(px(0.), px(0.)), window.bounds().size);
        let torn = open_browser(
            vec![TabSource::Moved(tab)],
            0,
            window_options(bounds, false),
            cx,
        );
        torn.update(cx, |browser, window, _| {
            follow_pointer(grab, browser.leading(window), window)
        })
        .expect("torn-off window closed while opening");
        self.drag
            .as_mut()
            .expect("drag ended while tearing off")
            .torn = Some(torn);
    }

    pub fn end_drag(&mut self, cx: &mut Context<Self>) {
        let drag = self.drag.take().expect("no tab is being dragged");
        if let Some(torn) = drag.torn {
            torn.update(cx, |_, window, _| window.activate_window())
                .expect("torn-off window closed mid-drag");
        }
        cx.notify();
    }

    pub fn move_tab(&mut self, from: usize, to: usize, cx: &mut Context<Self>) {
        let active = self.tabs[self.active].id;
        let tab = self.tabs.remove(from);
        self.tabs.insert(to, tab);
        self.active = self
            .tabs
            .iter()
            .position(|tab| tab.id == active)
            .expect("active tab vanished while moving");
        cx.notify();
    }

    pub fn set_title(&mut self, id: u64, title: String, cx: &mut Context<Self>) {
        // A title can arrive after its tab was closed.
        if let Some(tab) = self.tabs.iter_mut().find(|tab| tab.id == id) {
            let title = title.strip_suffix(" - Vektor").unwrap_or(&title);
            tab.title = title.to_owned().into();
            cx.notify();
        }
    }

    pub fn handle_page_message(
        &mut self,
        id: u64,
        origin: String,
        message: PageMessage,
        cx: &mut Context<Self>,
    ) {
        // Frames of other sites reach the app too.
        if cx.global::<Hosts>().known(&origin).is_none() {
            return;
        }
        match message {
            PageMessage::ChromeColor { color: [r, g, b] } => {
                self.set_chrome(id, &origin, u32::from_be_bytes([0, r, g, b]), cx)
            }
            PageMessage::TitleBar { sidebar } => self.set_sidebar(id, &origin, sidebar, cx),
            PageMessage::MountsRequest => self.broadcast_mounts_to(id, cx),
            PageMessage::Mount {
                space_id,
                space_slug,
                writable,
                token,
                token_id,
            } => {
                let token_id_ok = token_id.as_deref().is_none_or(is_plain_name);
                if !is_plain_name(&space_id)
                    || !is_plain_name(&space_slug)
                    || !token_id_ok
                    || token.is_some() != token_id.is_some()
                {
                    return;
                }
                let mounts = cx.global::<Mounts>();
                if mounts.entries.contains_key(&space_id) && !mounts.owns(&origin, &space_id) {
                    return;
                }
                cx.update_global::<Mounts, _>(|mounts, _| {
                    let config = MountConfig {
                        origin,
                        space_id,
                        space_slug,
                        writable,
                        token_id,
                    };
                    mounts.mount(config, token);
                });
            }
            PageMessage::BrowserSignIn => self.start_browser_sign_in(id, &origin, cx),
            PageMessage::TokenRevoked { token_id } => {
                cx.update_global::<Mounts, _>(|mounts, _| mounts.revoked(&origin, &token_id))
            }
            PageMessage::Unmount { space_id } => cx.update_global::<Mounts, _>(|mounts, _| {
                if mounts.owns(&origin, &space_id) {
                    mounts.unmount(&space_id);
                }
            }),
            PageMessage::HostsRequest => self.send_hosts(id, cx),
            PageMessage::SwitchHost { url } => {
                let host = cx.global::<Hosts>().known(&url);
                let index = self.tabs.iter().position(|tab| tab.id == id);
                if let (Some(host), Some(index)) = (host, index) {
                    self.go(index, format!("{host}/"), cx);
                }
            }
            PageMessage::OpenHostPicker => {
                // Only the tab in front has somebody clicking in it.
                if self.tabs[self.active].id == id {
                    self.open_hosts(cx);
                }
            }
            PageMessage::LocationRequest { id: request } => location::request(id, request, cx),
            PageMessage::RevealMount { space_id } => {
                let mounts = cx.global::<Mounts>();
                if mounts.owns(&origin, &space_id) {
                    cx.reveal_path(&mountpoint(&mounts.entries[&space_id].config));
                }
            }
        }
    }

    pub fn start_browser_sign_in(&mut self, id: u64, origin: &str, cx: &mut Context<Self>) {
        let host = Url::parse(origin).expect("origin is not a URL");
        let (sign_in, url) = SignIn::start(&host);
        self.sign_in = Some((id, host, sign_in));
        open_external(url.as_str(), cx);
    }

    /// `vektor-desktop://auth?code=…` from the browser. Links this app did not ask for find no
    /// sign-in in progress and are ignored.
    pub fn complete_sign_in(&mut self, link: &str, cx: &mut Context<Self>) {
        let Some(code) = sign_in_code(link) else {
            return;
        };
        let Some((id, host, sign_in)) = self.sign_in.take() else {
            return;
        };
        // The tab may have been closed or moved on to another host meanwhile.
        let Some(index) = self.tabs.iter().position(|tab| {
            tab.id == id && origin_of(host.as_str()).as_deref() == Some(tab.origin().as_str())
        }) else {
            return;
        };
        self.tabs[index]
            .webview
            .load_url(sign_in.complete(&host, &code).as_str())
            .expect("failed to load sign-in");
        self.activate(index, cx);
        cx.activate(true);
    }

    /// Announces the mounts of the tab's host to its page.
    pub fn mounts_script(tab: &Tab, cx: &App) -> String {
        let states = serde_json::to_string(&cx.global::<Mounts>().payload(&tab.origin()))
            .expect("mount states serialize");
        format!(
            "window.dispatchEvent(new CustomEvent('vektor-app:mounts', {{ detail: {states} }}))"
        )
    }

    pub fn broadcast_mounts(&self, cx: &Context<Self>) {
        for tab in &self.tabs {
            self.broadcast_mounts_to(tab.id, cx);
        }
    }

    pub fn broadcast_mounts_to(&self, id: u64, cx: &Context<Self>) {
        // A tab that is switching hosts still has the old host's page.
        if let Some(tab) = self.tabs.iter().find(|tab| tab.id == id && !tab.loading) {
            self.evaluate(id, &Self::mounts_script(tab, cx));
        }
    }

    pub fn broadcast_hosts(&self, cx: &Context<Self>) {
        for tab in &self.tabs {
            self.send_hosts(tab.id, cx);
        }
    }

    pub fn send_hosts(&self, id: u64, cx: &Context<Self>) {
        if let Some(tab) = self.tabs.iter().find(|tab| tab.id == id && !tab.loading) {
            let hosts = cx.global::<Hosts>().payload(&tab.origin());
            self.evaluate(
                id,
                &format!(
                    "window.dispatchEvent(new CustomEvent('vektor-app:hosts', {{ detail: {hosts} }}))"
                ),
            );
        }
    }

    pub fn evaluate(&self, id: u64, script: &str) {
        if let Some(tab) = self.tabs.iter().find(|tab| tab.id == id) {
            tab.webview
                .evaluate_script(script)
                .expect("failed to run script in page");
        }
    }

    pub fn set_chrome(&mut self, id: u64, origin: &str, color: u32, cx: &mut Context<Self>) {
        let tab = self.tabs.iter_mut().find(|tab| tab.id == id);
        // The host the tab is leaving still reports its colour.
        if let Some(tab) = tab.filter(|tab| tab.origin() == origin) {
            tab.chrome = color;
            cx.notify();
        }
    }

    pub fn set_sidebar(
        &mut self,
        id: u64,
        origin: &str,
        sidebar: Option<f32>,
        cx: &mut Context<Self>,
    ) {
        let tab = self.tabs.iter_mut().find(|tab| tab.id == id);
        if let Some(tab) = tab.filter(|tab| tab.origin() == origin) {
            tab.sidebar = sidebar;
            cx.notify();
        }
    }

    /// What is left of the tabs: the page's sidebar, or the window's buttons.
    pub fn leading(&self, window: &Window) -> Pixels {
        let tab = &self.tabs[self.active];
        match tab.sidebar.filter(|_| tab.cover.is_none()) {
            Some(sidebar) => px(sidebar),
            None if window.is_fullscreen() => px(8.),
            None => px(92.),
        }
    }

    pub fn return_to_host(&mut self, id: u64, url: &str, cx: &mut Context<Self>) {
        open_external(url, cx);
        if let Some(tab) = self.tabs.iter().find(|tab| tab.id == id) {
            tab.webview
                .evaluate_script("history.back()")
                .expect("failed to navigate back");
        }
    }

    /// Moves keyboard input from the webview to the find field.
    pub fn open_find(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.tabs[self.active].cover.is_some() {
            return;
        }
        self.find.get_or_insert(FindState {
            query: String::new(),
            result: None,
        });
        self.tabs[self.active]
            .webview
            .focus_parent()
            .expect("failed to focus find bar");
        window.focus(&self.find_focus, cx);
        self.search(0, cx);
        cx.notify();
    }

    pub fn dismiss_find(&mut self, cx: &mut Context<Self>) {
        self.find = None;
        for tab in &self.tabs {
            tab.webview
                .evaluate_script("__vektorFind('', 0)")
                .expect("failed to clear find highlights");
        }
        self.tabs[self.active]
            .webview
            .focus()
            .expect("failed to focus webview");
        cx.notify();
    }

    pub fn edit_find(&mut self, edit: impl FnOnce(&mut String), cx: &mut Context<Self>) {
        edit(&mut self.find.as_mut().expect("find bar is closed").query);
        self.search(0, cx);
        cx.notify();
    }

    /// `step` moves between matches; 0 re-runs the query in place.
    pub fn search(&self, step: i32, cx: &App) {
        let find = self.find.as_ref().expect("find bar is closed");
        let tab = &self.tabs[self.active];
        let id = tab.id;
        let events = cx.global::<TabEvents>().0.clone();
        // Rust's debug escaping of a string is a valid JavaScript string literal.
        let script = format!("__vektorFind({:?}, {step})", find.query);
        tab.webview
            .evaluate_script_with_callback(&script, move |result| {
                let _ = events.unbounded_send(TabEvent::FindResult(id, result));
            })
            .expect("failed to search page");
    }

    pub fn set_find_result(&mut self, id: u64, result: &str, cx: &mut Context<Self>) {
        // Results can land after the bar closed or the tab lost focus.
        let Some(find) = self.find.as_mut() else {
            return;
        };
        if self.tabs[self.active].id != id {
            return;
        }
        let (current, total) = result
            .trim_matches('"')
            .split_once('/')
            .expect("malformed find result");
        find.result = match (find.query.is_empty(), total) {
            (true, _) => None,
            (false, "0") => Some("No results".into()),
            (false, _) => Some(format!("{current} of {total}").into()),
        };
        cx.notify();
    }

    pub fn find_key_down(&mut self, event: &KeyDownEvent, _: &mut Window, cx: &mut Context<Self>) {
        let mut typed = self
            .find
            .as_ref()
            .expect("find bar is closed")
            .query
            .clone();
        if type_into(&mut typed, event) {
            self.edit_find(|query| *query = typed, cx);
            cx.stop_propagation();
        }
    }

    pub fn cycle(&mut self, step: isize, cx: &mut Context<Self>) {
        let len = self.tabs.len() as isize;
        self.activate((self.active as isize + step).rem_euclid(len) as usize, cx);
    }
}

/// Places a torn-off window so its tab sits under the pointer where the tab was grabbed.
fn follow_pointer(grab: Point<Pixels>, leading: Pixels, window: &Window) {
    let tab = tab_bar::first_tab_origin(leading);
    // AppKit's screen coordinates grow upwards.
    let mut origin = NSEvent::mouseLocation();
    origin.x -= f64::from(f32::from(tab.x + grab.x));
    origin.y += f64::from(f32::from(tab.y + grab.y));
    ns_window(window).setFrameTopLeftPoint(origin);
}

/// The web UI's background, which the chrome takes on while there is no page to match.
fn app_color(appearance: WindowAppearance) -> u32 {
    u32::from(Rgba::from(Tokens::for_appearance(appearance).app)) >> 8
}

pub fn open_external(url: &str, cx: &App) {
    if may_open_externally(url) {
        cx.open_url(url);
    }
}

impl Browser {
    pub fn render_cover(&self, window: &Window, cx: &mut Context<Self>) -> Option<AnyElement> {
        let tab = &self.tabs[self.active];
        let tokens = Tokens::for_appearance(window.appearance());
        let picker = match tab.cover.as_ref()? {
            Cover::Hosts(picker) => picker.clone(),
            Cover::Opening => {
                let host = label(&tab.origin());
                return Some(
                    div()
                        .absolute()
                        .size_full()
                        .flex()
                        .items_center()
                        .justify_center()
                        .bg(tokens.app)
                        .text_size(px(14.))
                        .text_color(tokens.ink_muted)
                        .child(div().child(format!("Opening {host}…")).with_animation(
                            ("opening", tab.id),
                            Animation::new(Duration::from_millis(800)),
                            // Most pages are there before there is anything to say.
                            |text, progress| text.opacity((progress * 2. - 1.).max(0.)),
                        ))
                        .into_any_element(),
                );
            }
        };
        let hosts = cx.global::<Hosts>();
        let entity = cx.entity();
        let on_host = |act: fn(&mut Self, &str, &mut Context<Self>)| {
            let entity = entity.clone();
            Rc::new(move |origin: &str, _: &mut Window, cx: &mut App| {
                entity.update(cx, |this, cx| act(this, origin, cx))
            })
        };
        let on_click = |act: fn(&mut Self, &mut Context<Self>)| {
            let entity = entity.clone();
            Rc::new(move |_: &mut Window, cx: &mut App| entity.update(cx, |this, cx| act(this, cx)))
        };
        let picker = HostPicker {
            picker,
            hosts: hosts.all(),
            current: tab.origin(),
            built_in: hosts.built_in.clone(),
            focused: self.address_focus.is_focused(window),
            tokens,
            on_choose: on_host(Self::choose_host),
            on_remove: on_host(Self::remove_host),
            on_add: on_click(Self::add_host),
            on_focus_address: Rc::new({
                let focus = self.address_focus.clone();
                move |window, cx| window.focus(&focus, cx)
            }),
            on_close: match tab.loading {
                true => None,
                false => Some(on_click(Self::close_hosts)),
            },
        };
        Some(
            div()
                .absolute()
                .size_full()
                .track_focus(&self.address_focus)
                .on_key_down(cx.listener(Self::address_key_down))
                .on_action(cx.listener(|this, _: &Paste, _, cx| {
                    if let Some(text) = cx.read_from_clipboard().and_then(|item| item.text()) {
                        let address = this.picker().address.clone() + text.trim();
                        this.edit_address(address, cx);
                    }
                }))
                .child(picker)
                .into_any_element(),
        )
    }
}

impl Render for Browser {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let active = self.tabs[self.active].webview.clone();
        let strip = self.strip.clone();
        let sidebar = self.tabs[self.active].sidebar;
        let leading = self.leading(window);
        let cover = self.render_cover(window, cx);
        let palette = Palette::new(match cover {
            Some(_) => app_color(window.appearance()),
            None => self.tabs[self.active].chrome,
        });
        let entity = cx.entity();
        let dragging = self.drag.is_some();

        div()
            .size_full()
            .flex()
            .flex_col()
            .bg(palette.background)
            .on_action(cx.listener(|this, _: &NewTab, window, cx| {
                let url = this.home();
                this.open_tab(&url, window, cx);
            }))
            .on_action(cx.listener(|this, _: &ShowHosts, _, cx| this.toggle_hosts(cx)))
            .on_action(
                cx.listener(|this, _: &CloseTab, window, cx| this.close(this.active, window, cx)),
            )
            .on_action(cx.listener(|this, _: &NextTab, _, cx| this.cycle(1, cx)))
            .on_action(cx.listener(|this, _: &PreviousTab, _, cx| this.cycle(-1, cx)))
            .on_action(cx.listener(|this, _: &Reload, _, cx| {
                let tab = &this.tabs[this.active];
                // There is no page yet that could be reloaded.
                if tab.loading {
                    let url = tab.url.clone();
                    return this.go(this.active, url, cx);
                }
                tab.webview.reload().expect("failed to reload webview");
            }))
            .on_action(cx.listener(|this, _: &Find, window, cx| this.open_find(window, cx)))
            .on_action(
                cx.listener(|this, _: &FindNext, window, cx| match this.find {
                    Some(_) => this.search(1, cx),
                    None => this.open_find(window, cx),
                }),
            )
            .on_action(
                cx.listener(|this, _: &FindPrevious, window, cx| match this.find {
                    Some(_) => this.search(-1, cx),
                    None => this.open_find(window, cx),
                }),
            )
            .on_action(cx.listener(|this, _: &ToggleDevTools, _, _| {
                let webview = &this.tabs[this.active].webview;
                if webview.is_devtools_open() {
                    webview.close_devtools();
                } else {
                    webview.open_devtools();
                }
            }))
            .child(TabBar {
                tabs: self
                    .tabs
                    .iter()
                    .map(|tab| TabLabel {
                        title: tab.title.clone(),
                    })
                    .collect(),
                active: self.active,
                palette,
                leading,
                host: label(&self.tabs[self.active].origin()).into(),
                on_hosts: Rc::new({
                    let entity = entity.clone();
                    move |window, cx| entity.update(cx, |this, cx| this.open_host_menu(window, cx))
                }),
                on_select: Rc::new({
                    let entity = entity.clone();
                    move |index, _, cx| entity.update(cx, |this, cx| this.activate(index, cx))
                }),
                on_close: Rc::new({
                    let entity = entity.clone();
                    move |index, window, cx| {
                        entity.update(cx, |this, cx| this.close(index, window, cx))
                    }
                }),
                on_move: Rc::new({
                    let entity = entity.clone();
                    move |from, to, _, cx| entity.update(cx, |this, cx| this.move_tab(from, to, cx))
                }),
                on_drag_start: Rc::new({
                    let entity = entity.clone();
                    move |index, grab, _, cx| {
                        entity.update(cx, |this, cx| {
                            this.start_drag(index, grab);
                            cx.notify();
                        })
                    }
                }),
                on_new: Rc::new({
                    let entity = entity.clone();
                    move |window, cx| {
                        entity.update(cx, |this, cx| {
                            let url = this.home();
                            this.open_tab(&url, window, cx);
                        })
                    }
                }),
            })
            .when_some(self.find.as_ref(), |browser, find| {
                browser.child(
                    div()
                        .track_focus(&self.find_focus)
                        .key_context("FindBar")
                        .on_key_down(cx.listener(Self::find_key_down))
                        .on_action(
                            cx.listener(|this, _: &DismissFind, _, cx| this.dismiss_find(cx)),
                        )
                        .on_action(cx.listener(|this, _: &Paste, _, cx| {
                            if let Some(text) =
                                cx.read_from_clipboard().and_then(|item| item.text())
                            {
                                this.edit_find(
                                    |query| query.push_str(&text.replace('\n', " ")),
                                    cx,
                                );
                            }
                        }))
                        .on_mouse_down(
                            MouseButton::Left,
                            cx.listener(|this, _, window, cx| this.open_find(window, cx)),
                        )
                        .child(FindBar {
                            query: find.query.clone().into(),
                            result: find.result.clone(),
                            focused: self.find_focus.is_focused(window),
                            palette,
                            leading,
                            on_previous: Rc::new({
                                let entity = entity.clone();
                                move |_, cx| entity.read(cx).search(-1, cx)
                            }),
                            on_next: Rc::new({
                                let entity = entity.clone();
                                move |_, cx| entity.read(cx).search(1, cx)
                            }),
                            on_dismiss: Rc::new({
                                let entity = entity.clone();
                                move |_, cx| entity.update(cx, |this, cx| this.dismiss_find(cx))
                            }),
                        }),
                )
            })
            .child(
                div()
                    .relative()
                    .flex_1()
                    .min_h_0()
                    .w_full()
                    .child(
                        // The native webview sits on top of this area and follows its layout bounds.
                        canvas(
                            move |bounds, window, _| {
                                let height = f32::from(bounds.origin.y).into();
                                strip.place(height);
                                let cutout = sidebar.map(|sidebar| Cutout {
                                    sidebar: sidebar.into(),
                                    height,
                                });
                                let bounds = match cutout {
                                    Some(_) => {
                                        Bounds::new(Point::default(), window.viewport_size())
                                    }
                                    None => bounds,
                                };
                                active
                                    .set_bounds(Rect {
                                        position: LogicalPosition::new(
                                            f32::from(bounds.origin.x),
                                            f32::from(bounds.origin.y),
                                        )
                                        .into(),
                                        size: LogicalSize::new(
                                            f32::from(bounds.size.width),
                                            f32::from(bounds.size.height),
                                        )
                                        .into(),
                                    })
                                    .expect("failed to position webview");
                                titlebar::cut_out(&active, cutout);
                            },
                            move |_, _, window, _| {
                                if !dragging {
                                    return;
                                }
                                // Registered for the whole window, so the drag is followed past its edges.
                                let mover = entity.clone();
                                window.on_mouse_event(
                                    move |event: &MouseMoveEvent, phase, window, cx| {
                                        if phase == DispatchPhase::Capture {
                                            mover.update(cx, |this, cx| {
                                                this.drag_moved(event.position, window, cx)
                                            });
                                        }
                                    },
                                );
                                let ender = entity.clone();
                                window.on_mouse_event(move |_: &MouseUpEvent, phase, _, cx| {
                                    if phase == DispatchPhase::Capture {
                                        ender.update(cx, |this, cx| this.end_drag(cx));
                                    }
                                });
                            },
                        )
                        .absolute()
                        .size_full(),
                    )
                    .children(cover),
            )
    }
}
