use std::rc::Rc;

use gpui::{
    App, Context, ElementId, FontWeight, IntoElement, MouseButton, Pixels, Point, Render, RenderOnce,
    SharedString, Window, div, point, prelude::*, px, svg,
};

use crate::palette::Palette;

pub struct TabLabel {
    pub title: SharedString,
}

/// The active tab is a filled pill, but a lone one is just the page's title.
#[derive(IntoElement)]
pub struct TabBar {
    pub tabs: Vec<TabLabel>,
    pub active: usize,
    pub palette: Palette,
    /// What the traffic lights or the page's sidebar take at the left.
    pub leading: Pixels,
    pub on_select: Rc<dyn Fn(usize, &mut Window, &mut App)>,
    pub on_close: Rc<dyn Fn(usize, &mut Window, &mut App)>,
    /// Moves the tab at the first index to the second.
    pub on_move: Rc<dyn Fn(usize, usize, &mut Window, &mut App)>,
    /// A tab started being dragged, held at the given point within it.
    pub on_drag_start: Rc<dyn Fn(usize, Point<Pixels>, &mut Window, &mut App)>,
    pub on_new: Rc<dyn Fn(&mut Window, &mut App)>,
    /// The host the active tab is on.
    pub host: SharedString,
    pub on_hosts: Rc<dyn Fn(&mut Window, &mut App)>,
}

impl RenderOnce for TabBar {
    fn render(self, _: &mut Window, _: &mut App) -> impl IntoElement {
        let palette = self.palette;
        let is_only = self.tabs.len() == 1;
        let tabs = self.tabs.into_iter().enumerate().map(|(index, tab)| {
            let is_active = index == self.active;
            let on_select = self.on_select.clone();
            let on_close = self.on_close.clone();
            let on_move = self.on_move.clone();
            let on_drag_start = self.on_drag_start.clone();
            let dragged = DraggedTab {
                index,
                title: tab.title.clone(),
                palette,
                grab: Point::default(),
            };

            div()
                .id(ElementId::Integer(index as u64))
                .group("tab")
                .flex()
                .flex_shrink(1.)
                .items_center()
                .gap_1()
                .h_8()
                .w(px(200.))
                .min_w(px(72.))
                .pl_3()
                .pr(px(6.))
                .rounded_lg()
                .text_size(px(13.))
                .font_weight(FontWeight::MEDIUM)
                .text_color(match is_active {
                    true => palette.foreground,
                    false => palette.muted,
                })
                .when(is_active && !is_only, |tab| tab.bg(palette.selected))
                .when(!is_active || is_only, |tab| {
                    tab.hover(|tab| tab.bg(palette.hover))
                })
                .on_mouse_down(MouseButton::Left, move |_, window, cx| {
                    cx.stop_propagation();
                    on_select(index, window, cx);
                })
                .on_drag(dragged, move |dragged, grab, window, cx| {
                    on_drag_start(dragged.index, grab, window, cx);
                    let dragged = DraggedTab {
                        grab,
                        ..dragged.clone()
                    };
                    cx.new(|_| dragged)
                })
                .drag_over::<DraggedTab>(move |tab, _, _, _| tab.bg(palette.hover))
                .on_drop(move |dragged: &DraggedTab, window, cx| {
                    on_move(dragged.index, index, window, cx)
                })
                // `truncate()` never ellipsizes: with `nowrap` gpui keeps the first, width-less measurement.
                .child(
                    div()
                        .flex_1()
                        .overflow_hidden()
                        .text_ellipsis()
                        .line_clamp(1)
                        .child(tab.title),
                )
                .child(
                    div()
                        .id("close")
                        .flex()
                        .flex_none()
                        .items_center()
                        .justify_center()
                        .size(px(20.))
                        .rounded_sm()
                        .invisible()
                        .group_hover("tab", |close| close.visible())
                        .hover(|close| close.bg(palette.hover))
                        .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                        .on_click(move |_, window, cx| on_close(index, window, cx))
                        .child(
                            svg()
                                .path("icons/cancel.svg")
                                .size(px(14.))
                                .text_color(palette.muted),
                        ),
                )
        });
        let on_new = self.on_new;
        let on_hosts = self.on_hosts;

        div()
            .flex()
            .flex_none()
            .items_center()
            .gap_1()
            .h(px(48.))
            .pr_2()
            .pl(self.leading)
            .bg(palette.background)
            .on_mouse_down(MouseButton::Left, |event, window, _| {
                if event.click_count == 2 {
                    window.titlebar_double_click();
                } else {
                    window.start_window_move();
                }
            })
            .child(div().flex().min_w_0().gap_1().children(tabs))
            .child(
                div()
                    .id("new-tab")
                    .flex()
                    .flex_none()
                    .items_center()
                    .justify_center()
                    .size_8()
                    .rounded_lg()
                    .hover(|button| button.bg(palette.hover))
                    .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                    .on_click(move |_, window, cx| on_new(window, cx))
                    .child(
                        svg()
                            .path("icons/add.svg")
                            .size(px(16.))
                            .text_color(palette.muted),
                    ),
            )
            .child(div().flex_1())
            .child(
                div()
                    .id("hosts-button")
                    .flex()
                    .flex_none()
                    .items_center()
                    .gap_1()
                    .h_8()
                    .max_w(px(240.))
                    .pl_3()
                    .pr_2()
                    .rounded_lg()
                    .text_size(px(13.))
                    .font_weight(FontWeight::MEDIUM)
                    .text_color(palette.muted)
                    .hover(|button| button.bg(palette.hover))
                    // Pressed rather than clicked, so that one drag can open the menu and choose.
                    .on_mouse_down(MouseButton::Left, move |_, window, cx| {
                        cx.stop_propagation();
                        on_hosts(window, cx)
                    })
                    .child(
                        div()
                            .min_w_0()
                            .overflow_hidden()
                            .whitespace_nowrap()
                            .child(self.host),
                    )
                    .child(
                        svg()
                            .path("icons/chevron-down.svg")
                            .flex_none()
                            .size(px(14.))
                            .text_color(palette.muted),
                    ),
            )
    }
}

const TAB_TOP: Pixels = px(8.);

/// Where the host button's menu hangs from, measured from the window's top right corner.
pub const HOST_MENU_CORNER: (f64, f64) = (8., 44.);

/// Where the first tab sits in a tab bar with this much at its left.
pub fn first_tab_origin(leading: Pixels) -> Point<Pixels> {
    point(leading, TAB_TOP)
}

/// The tab being dragged, rendered under the cursor as the active pill.
#[derive(Clone)]
pub struct DraggedTab {
    pub index: usize,
    pub title: SharedString,
    pub palette: Palette,
    /// Where the pointer holds the tab, relative to its top-left corner.
    pub grab: Point<Pixels>,
}

impl Render for DraggedTab {
    fn render(&mut self, window: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        // The webview covers everything below the tab bar, so the preview stays level with it.
        let top = window.mouse_position().y - self.grab.y;
        div()
            .relative()
            .top(TAB_TOP - top)
            .flex()
            .items_center()
            .h_8()
            .w(px(200.))
            .pl_3()
            .pr(px(6.))
            .rounded_lg()
            .bg(self.palette.selected)
            .text_size(px(13.))
            .font_weight(FontWeight::MEDIUM)
            .text_color(self.palette.foreground)
            .child(
                div()
                    .flex_1()
                    .overflow_hidden()
                    .text_ellipsis()
                    .line_clamp(1)
                    .child(self.title.clone()),
            )
    }
}
