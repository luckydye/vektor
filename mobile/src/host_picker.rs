//! The app's own host picker (Android), drawn by GPUI over the whole window while the page is
//! hidden: switch to a known host, add one, remove one, or retry the one that failed to load. It
//! works without any host reachable. `VektorActivity` keeps the host list and the page; new hosts
//! can only be added here, never by the page.

use gpui::{
    App, Context, Entity, EventEmitter, FontWeight, SharedString, Subscription, Window, div,
    prelude::*, px,
};
use url::Url;

use crate::android;
use crate::text_field::{Submit, TextField, TextFieldStyle, text_field};
use crate::tokens::{FONT, RADIUS_CARD, RADIUS_PANEL, Tokens, icon_button};

pub struct HostPicker {
    pub hosts: Vec<String>,
    pub current: String,
    /// The host the app was built against, which cannot be removed.
    pub built_in: String,
    /// Why the current host failed to load, when that opened the picker.
    pub problem: Option<String>,
    /// The address refused last, and why; shown while the field still holds it.
    pub refused: Option<(String, String)>,
    /// The host whose remove button was tapped once; a second tap removes it.
    pub confirming: Option<String>,
    pub address: Entity<TextField>,
    _submit: Subscription,
}

/// The picker is done: a host was chosen or added, or it was closed.
pub struct Close;

impl EventEmitter<Close> for HostPicker {}

impl HostPicker {
    pub fn new(problem: Option<String>, cx: &mut Context<Self>) -> Self {
        gpui_android::set_text_input_keyboard_type(gpui_android::KeyboardType::URL);
        let address = cx.new(TextField::new);
        let submit = cx.subscribe(&address, |this, _, _: &Submit, cx| this.add(cx));
        let android::Hosts { hosts, current } = android::hosts();
        Self {
            hosts,
            current,
            built_in: Url::parse(crate::URL)
                .expect("VEKTOR_URL is not a URL")
                .origin()
                .ascii_serialization(),
            problem,
            refused: None,
            confirming: None,
            address,
            _submit: submit,
        }
    }

    pub fn set_problem(&mut self, problem: Option<String>, cx: &mut Context<Self>) {
        self.problem = problem;
        cx.notify();
    }

    /// Shows `origin`; the current host reloads.
    pub fn choose(&mut self, origin: &str, cx: &mut Context<Self>) {
        android::choose_host(origin);
        cx.emit(Close);
    }

    pub fn add(&mut self, cx: &mut Context<Self>) {
        let address = self.address.read(cx).text.trim().to_string();
        match android::add_host(&address) {
            Ok(()) => cx.emit(Close),
            Err(error) => {
                self.refused = Some((self.address.read(cx).text.clone(), error));
                cx.notify();
            }
        }
    }

    /// The first tap asks for confirmation, the second removes `origin`.
    pub fn remove(&mut self, origin: &str, cx: &mut Context<Self>) {
        match self.confirming.as_deref() == Some(origin) {
            true => {
                android::remove_host(origin);
                self.hosts.retain(|host| host != origin);
                self.confirming = None;
            }
            false => self.confirming = Some(origin.to_string()),
        }
        cx.notify();
    }

    /// Why the address in the field was refused, until it is edited.
    pub fn error(&self, cx: &App) -> Option<&str> {
        let (address, error) = self.refused.as_ref()?;
        (*address == self.address.read(cx).text).then_some(error.as_str())
    }

    pub fn removable(&self, origin: &str) -> bool {
        origin != self.current && origin != self.built_in
    }
}

/// `host[:port]` of an origin.
pub fn authority(origin: &str) -> String {
    let url = Url::parse(origin).unwrap_or_else(|error| panic!("bad host {origin}: {error}"));
    url[url::Position::BeforeHost..url::Position::AfterPort].to_string()
}

impl Render for HostPicker {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let tokens = Tokens::for_appearance(window.appearance());
        let safe = window.insets().safe_area;
        let (title, subtitle) = match &self.problem {
            Some(problem) => (
                format!("Can't reach {}", authority(&self.current)),
                problem.clone(),
            ),
            None => (
                "Vektor hosts".to_string(),
                "Choose the server this app shows.".to_string(),
            ),
        };
        let focused = self.address.read(cx).focus.is_focused(window);
        let error = self.error(cx).map(str::to_string);

        let header = div()
            .flex()
            .items_start()
            .gap(px(12.))
            .child(
                div()
                    .flex_1()
                    .flex()
                    .flex_col()
                    .gap(px(4.))
                    .pt(px(6.))
                    .child(
                        div()
                            .text_size(px(26.))
                            .line_height(px(32.))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(tokens.ink)
                            .child(title),
                    )
                    .child(
                        div()
                            .text_size(px(15.))
                            .line_height(px(21.))
                            .text_color(match self.problem {
                                Some(_) => tokens.danger_text,
                                None => tokens.ink_muted,
                            })
                            .child(subtitle),
                    ),
            )
            .child(
                icon_button("close", &tokens)
                    .on_click(cx.listener(|_, _, _, cx| cx.emit(Close)))
                    .child(cross(tokens.ink_muted)),
            );

        let address = div()
            .flex()
            .flex_col()
            .gap(px(8.))
            .child(section_label("Add a host", &tokens))
            .child(
                div()
                    .flex()
                    .gap(px(8.))
                    .child(
                        div()
                            .flex_1()
                            .h(px(48.))
                            .px(px(14.))
                            .rounded(px(RADIUS_CARD))
                            .bg(tokens.surface)
                            .border_1()
                            .border_color(match (focused, &error) {
                                (_, Some(_)) => tokens.danger,
                                (true, None) => tokens.accent,
                                (false, None) => tokens.line_strong,
                            })
                            .when(focused, |field| {
                                field.shadow(vec![gpui::BoxShadow {
                                    color: tokens.accent.opacity(0.18),
                                    offset: gpui::point(px(0.), px(0.)),
                                    blur_radius: px(0.),
                                    spread_radius: px(3.),
                                    inset: false,
                                }])
                            })
                            .text_size(px(16.))
                            .child(text_field(
                                &self.address,
                                TextFieldStyle {
                                    placeholder: "vektor.example.com".into(),
                                    ink: tokens.ink,
                                    placeholder_ink: tokens.ink_disabled,
                                    caret: tokens.accent,
                                },
                                window,
                                cx,
                            )),
                    )
                    .child(
                        div()
                            .id("add")
                            .h(px(48.))
                            .px(px(20.))
                            .rounded(px(RADIUS_CARD))
                            .bg(tokens.accent)
                            .flex()
                            .items_center()
                            .text_size(px(16.))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(tokens.ink_on_accent)
                            .active(|style| style.opacity(0.85))
                            .on_click(cx.listener(|this, _, _, cx| this.add(cx)))
                            .child("Add"),
                    ),
            )
            .child(
                div()
                    .text_size(px(13.))
                    .line_height(px(18.))
                    .text_color(match error {
                        Some(_) => tokens.danger_text,
                        None => tokens.ink_subtle,
                    })
                    .child(match error {
                        Some(error) => SharedString::from(error),
                        None => "https:// is assumed when no scheme is typed.".into(),
                    }),
            );

        let rows = self.hosts.iter().enumerate().map(|(index, origin)| {
            let current = *origin == self.current;
            let note = match (current, *origin == self.built_in) {
                (true, true) => Some("Current · built in"),
                (true, false) => Some("Current · tap to reload"),
                (false, true) => Some("Built in"),
                (false, false) => None,
            };
            let confirming = self.confirming.as_deref() == Some(origin.as_str());
            let chosen = origin.clone();
            let removed = origin.clone();
            div()
                .id(SharedString::from(format!("host-{origin}")))
                .h(px(64.))
                .pl(px(16.))
                .pr(px(8.))
                .flex()
                .items_center()
                .gap(px(14.))
                .when(index > 0, |row| row.border_t_1().border_color(tokens.line))
                .active(|style| style.bg(tokens.surface_active))
                .on_click(cx.listener(move |this, _, _, cx| this.choose(&chosen, cx)))
                .child(status_dot(current, &tokens))
                .child(
                    div()
                        .flex_1()
                        .flex()
                        .flex_col()
                        .gap(px(2.))
                        .child(
                            div()
                                .text_size(px(16.))
                                .line_height(px(22.))
                                .font_weight(FontWeight::MEDIUM)
                                .text_color(tokens.ink)
                                .child(authority(origin)),
                        )
                        .children(note.map(|note| {
                            div()
                                .text_size(px(13.))
                                .line_height(px(18.))
                                .text_color(match current {
                                    true => tokens.accent,
                                    false => tokens.ink_subtle,
                                })
                                .child(note)
                        })),
                )
                .when(self.removable(origin), |row| {
                    row.child(match confirming {
                        true => div()
                            .id(SharedString::from(format!("remove-{origin}")))
                            .h(px(36.))
                            .px(px(14.))
                            .rounded_full()
                            .bg(tokens.danger_soft)
                            .flex()
                            .items_center()
                            .text_size(px(14.))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(tokens.danger_text)
                            .active(|style| style.opacity(0.8))
                            .on_click(cx.listener(move |this, _, _, cx| {
                                cx.stop_propagation();
                                this.remove(&removed, cx)
                            }))
                            .child("Remove"),
                        false => icon_button(
                            SharedString::from(format!("remove-{origin}")),
                            &tokens,
                        )
                        .on_click(cx.listener(move |this, _, _, cx| {
                            cx.stop_propagation();
                            this.remove(&removed, cx)
                        }))
                        .child(cross(tokens.ink_subtle)),
                    })
                })
        });

        let list = div()
            .flex()
            .flex_col()
            .gap(px(8.))
            .child(section_label("Your hosts", &tokens))
            .child(
                div()
                    .rounded(px(RADIUS_PANEL))
                    .bg(tokens.surface)
                    .border_1()
                    .border_color(tokens.line)
                    .overflow_hidden()
                    .children(rows),
            );

        let retry = self.problem.is_some().then(|| {
            let current = self.current.clone();
            div()
                .pt(px(12.))
                .px(px(20.))
                .pb(safe.bottom + px(16.))
                .child(
                    div()
                        .id("retry")
                        .h(px(52.))
                        .rounded_full()
                        .bg(tokens.accent)
                        .flex()
                        .items_center()
                        .justify_center()
                        .text_size(px(16.))
                        .font_weight(FontWeight::SEMIBOLD)
                        .text_color(tokens.ink_on_accent)
                        .active(|style| style.opacity(0.85))
                        .on_click(cx.listener(move |this, _, _, cx| this.choose(&current, cx)))
                        .child(format!("Retry {}", authority(&self.current))),
                )
        });

        div()
            .size_full()
            .flex()
            .flex_col()
            .bg(tokens.app)
            .font_family(FONT)
            .pt(safe.top)
            .pl(safe.left)
            .pr(safe.right)
            .child(
                div()
                    .id("hosts")
                    .flex_1()
                    .overflow_y_scroll()
                    .px(px(20.))
                    .pt(px(16.))
                    .when(self.problem.is_none(), |body| body.pb(safe.bottom + px(24.)))
                    .flex()
                    .flex_col()
                    .gap(px(28.))
                    .child(header)
                    .child(address)
                    .child(list),
            )
            .children(retry)
    }
}

fn section_label(label: &'static str, tokens: &Tokens) -> impl IntoElement {
    div()
        .px(px(4.))
        .text_size(px(13.))
        .font_weight(FontWeight::MEDIUM)
        .text_color(tokens.ink_subtle)
        .child(label)
}

fn cross(color: gpui::Hsla) -> impl IntoElement {
    div()
        .text_size(px(24.))
        .line_height(px(24.))
        .text_color(color)
        .child("×")
}

/// Filled in the accent for the current host, a hollow ring for the others.
fn status_dot(current: bool, tokens: &Tokens) -> impl IntoElement {
    div()
        .size(px(20.))
        .flex_none()
        .rounded_full()
        .flex()
        .items_center()
        .justify_center()
        .map(|ring| match current {
            true => ring
                .bg(tokens.accent_soft)
                .child(div().size(px(10.)).rounded_full().bg(tokens.accent)),
            false => ring
                .child(div().size(px(10.)).rounded_full().border_1().border_color(tokens.line_strong)),
        })
}
