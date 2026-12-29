//! The app's own host picker, drawn in place of a tab's page like the Android app's
//! (`mobile/src/host_picker.rs`): switch to a known host, add or remove one, or retry the one that
//! failed to load. It works without any host reachable, and only here can hosts be added.

use std::rc::Rc;

use gpui::{
    App, FontWeight, IntoElement, MouseButton, RenderOnce, SharedString, Window, div, prelude::*,
    px,
};

use crate::hosts::label;
use crate::local;
use crate::tokens::{RADIUS_CARD, RADIUS_PANEL, Tokens, icon_button};

/// What a tab's open picker remembers.
#[derive(Clone, Default)]
pub struct Picker {
    /// Why the current host is not shown, when that opened the picker.
    pub problem: Option<Problem>,
    pub address: String,
    /// Why the address was refused, until it is edited.
    pub refused: Option<String>,
    /// The host whose remove button was clicked once; a second click removes it.
    pub confirming: Option<String>,
}

#[derive(Clone)]
pub struct Problem {
    pub title: String,
    pub reason: String,
}

type OnHost = Rc<dyn Fn(&str, &mut Window, &mut App)>;
type OnClick = Rc<dyn Fn(&mut Window, &mut App)>;

#[derive(IntoElement)]
pub struct HostPicker {
    pub picker: Picker,
    pub hosts: Vec<String>,
    pub current: String,
    pub built_in: String,
    pub focused: bool,
    pub tokens: Tokens,
    pub on_choose: OnHost,
    pub on_remove: OnHost,
    pub on_focus_address: OnClick,
    pub on_add: OnClick,
    /// Absent while there is no page to go back to.
    pub on_close: Option<OnClick>,
}

impl RenderOnce for HostPicker {
    fn render(self, _: &mut Window, _: &mut App) -> impl IntoElement {
        let tokens = self.tokens;
        let failed = self.picker.problem.is_some();
        let Problem { title, reason } = self.picker.problem.unwrap_or(Problem {
            title: "Vektor hosts".into(),
            reason: "Work on this Mac, offline and without an account, or on a server.".into(),
        });

        let header = div()
            .flex()
            .items_start()
            .gap(px(12.))
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .flex()
                    .flex_col()
                    .gap(px(4.))
                    .child(
                        div()
                            .text_size(px(24.))
                            .line_height(px(32.))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(tokens.ink)
                            .child(title),
                    )
                    .child(
                        div()
                            .text_size(px(14.))
                            .line_height(px(20.))
                            .text_color(match failed {
                                true => tokens.danger_text,
                                false => tokens.ink_muted,
                            })
                            .child(reason),
                    ),
            )
            .children(self.on_close.map(|on_close| {
                icon_button("close-hosts", &tokens)
                    .on_click(move |_, window, cx| on_close(window, cx))
                    .child(cross(tokens.ink_muted))
            }));

        let count = self.hosts.len();
        let rows = self.hosts.into_iter().enumerate().map(|(index, origin)| {
            let current = origin == self.current;
            let is_local = origin == local::ORIGIN;
            let note = match (is_local, current) {
                (true, true) => Some("Current · works offline"),
                (true, false) => Some("Works offline"),
                (false, true) => Some("Current · click to reload"),
                (false, false) => None,
            };
            let removable = !current && !is_local && origin != self.built_in;
            let confirming = self.picker.confirming.as_deref() == Some(origin.as_str());
            let name = label(&origin);
            let remove_id = SharedString::from(format!("remove-{origin}"));
            let on_choose = self.on_choose.clone();
            let on_remove = self.on_remove.clone();
            let removed = origin.clone();
            let hover = tokens.surface_active;

            div()
                .id(SharedString::from(format!("host-{origin}")))
                .h(px(60.))
                .pl(px(16.))
                .pr(px(10.))
                .flex()
                .items_center()
                .gap(px(14.))
                .when(index > 0, |row| row.border_t_1().border_color(tokens.line))
                // The list does not clip its rows to its rounded corners.
                .when(index == 0, |row| row.rounded_t(px(RADIUS_PANEL)))
                .when(index == count - 1, |row| row.rounded_b(px(RADIUS_PANEL)))
                .hover(move |row| row.bg(hover))
                .on_click(move |_, window, cx| on_choose(&origin, window, cx))
                .child(status_dot(current, &tokens))
                .child(
                    div()
                        .flex_1()
                        .min_w_0()
                        .flex()
                        .flex_col()
                        .child(
                            div()
                                .text_size(px(15.))
                                .line_height(px(20.))
                                .font_weight(FontWeight::MEDIUM)
                                .text_color(tokens.ink)
                                .child(name),
                        )
                        .children(note.map(|note| {
                            div()
                                .text_size(px(12.))
                                .line_height(px(17.))
                                .text_color(match current {
                                    true => tokens.accent,
                                    false => tokens.ink_subtle,
                                })
                                .child(note)
                        })),
                )
                .when(removable, |row| {
                    let button = match confirming {
                        true => div()
                            .id(remove_id)
                            .h(px(32.))
                            .px(px(14.))
                            .rounded_full()
                            .bg(tokens.danger_soft)
                            .flex()
                            .items_center()
                            .text_size(px(13.))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(tokens.danger_text)
                            .child("Remove"),
                        false => icon_button(remove_id, &tokens).child(cross(tokens.ink_subtle)),
                    };
                    row.child(button.on_click(move |_, window, cx| {
                        cx.stop_propagation();
                        on_remove(&removed, window, cx)
                    }))
                })
        });
        let list = div()
            .flex()
            .flex_col()
            .rounded(px(RADIUS_PANEL))
            .bg(tokens.surface)
            .border_1()
            .border_color(tokens.line)
            .children(rows);

        let is_empty = self.picker.address.is_empty();
        let on_focus_address = self.on_focus_address;
        let on_add = self.on_add;
        let caret = self
            .focused
            .then(|| div().flex_none().w(px(1.)).h(px(18.)).bg(tokens.accent));
        let text = match is_empty {
            true => div()
                .text_color(tokens.ink_disabled)
                .child("vektor.example.com"),
            false => div()
                .text_color(tokens.ink)
                .child(self.picker.address.clone()),
        };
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
                            .flex()
                            .flex_1()
                            .min_w_0()
                            .items_center()
                            .h(px(40.))
                            .px(px(12.))
                            .rounded(px(RADIUS_CARD))
                            .bg(tokens.surface)
                            .border_1()
                            .border_color(match (&self.picker.refused, self.focused) {
                                (Some(_), _) => tokens.danger,
                                (None, true) => tokens.accent,
                                (None, false) => tokens.line_strong,
                            })
                            .overflow_hidden()
                            .whitespace_nowrap()
                            .text_size(px(15.))
                            .on_mouse_down(MouseButton::Left, move |_, window, cx| {
                                on_focus_address(window, cx)
                            })
                            .map(|field| match is_empty {
                                // The caret starts where the text will, before the placeholder.
                                true => field.children(caret).child(text),
                                false => field.child(text).children(caret),
                            }),
                    )
                    .child(
                        div()
                            .id("add-host")
                            .h(px(40.))
                            .px(px(18.))
                            .rounded(px(RADIUS_CARD))
                            .bg(tokens.accent)
                            .flex()
                            .items_center()
                            .text_size(px(14.))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(tokens.ink_on_accent)
                            .hover(|button| button.opacity(0.9))
                            .on_click(move |_, window, cx| on_add(window, cx))
                            .child("Add"),
                    ),
            )
            .child(
                div()
                    .px(px(4.))
                    .text_size(px(12.))
                    .line_height(px(17.))
                    .text_color(match self.picker.refused {
                        Some(_) => tokens.danger_text,
                        None => tokens.ink_subtle,
                    })
                    .child(match self.picker.refused {
                        Some(refused) => SharedString::from(refused),
                        None => "https:// is assumed when no scheme is typed.".into(),
                    }),
            );

        let retry = failed.then(|| {
            let current = self.current.clone();
            let on_choose = self.on_choose.clone();
            div()
                .id("retry-host")
                .h(px(44.))
                .rounded_full()
                .bg(tokens.accent)
                .flex()
                .items_center()
                .justify_center()
                .text_size(px(14.))
                .font_weight(FontWeight::SEMIBOLD)
                .text_color(tokens.ink_on_accent)
                .hover(|button| button.opacity(0.9))
                .on_click(move |_, window, cx| on_choose(&current, window, cx))
                .child(format!("Retry {}", label(&self.current)))
        });

        div()
            .id("hosts")
            .absolute()
            .size_full()
            .overflow_y_scroll()
            .bg(tokens.app)
            .flex()
            .flex_col()
            .items_center()
            .child(
                div()
                    .flex_none()
                    .w_full()
                    .max_w(px(520.))
                    .px(px(24.))
                    .py(px(56.))
                    .flex()
                    .flex_col()
                    .gap(px(24.))
                    .child(header)
                    .children(retry)
                    .child(list)
                    .child(address),
            )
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
        .text_size(px(20.))
        .line_height(px(20.))
        .text_color(color)
        .child("×")
}

/// Filled in the accent for the current host, a hollow ring for the others.
fn status_dot(current: bool, tokens: &Tokens) -> impl IntoElement {
    let dot = div().size(px(10.)).rounded_full();
    div()
        .size(px(20.))
        .flex_none()
        .rounded_full()
        .flex()
        .items_center()
        .justify_center()
        .map(|ring| match current {
            true => ring.bg(tokens.accent_soft).child(dot.bg(tokens.accent)),
            false => ring.child(dot.border_1().border_color(tokens.line_strong)),
        })
}
