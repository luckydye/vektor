//! A single-line text field for the soft keyboard. GPUI has no text input element: this one
//! takes text through `EntityInputHandler`, which gpui-android feeds from the IME. Editing only
//! happens at the end, where the IME works, so the caret always sits there.

use std::ops::Range;
use std::time::Duration;

use gpui::{
    Animation, AnimationExt as _, Bounds, Context, ElementInputHandler, EntityInputHandler,
    EventEmitter, FocusHandle, Hsla, HighlightStyle, Pixels, SharedString, StyledText,
    UTF16Selection, UnderlineStyle, Window, canvas, div, prelude::*, px,
};

pub struct TextField {
    pub focus: FocusHandle,
    pub text: String,
    /// The IME's composing text, as a byte range of `text`.
    pub marked: Option<Range<usize>>,
}

/// Enter (or the keyboard's action key) was pressed.
pub struct Submit;

impl EventEmitter<Submit> for TextField {}

impl TextField {
    pub fn new(cx: &mut Context<Self>) -> Self {
        Self {
            focus: cx.focus_handle(),
            text: String::new(),
            marked: None,
        }
    }

    fn to_utf16(&self, offset: usize) -> usize {
        self.text[..offset].encode_utf16().count()
    }

    fn from_utf16(&self, offset: usize) -> usize {
        let mut units = 0;
        for (index, ch) in self.text.char_indices() {
            if units >= offset {
                return index;
            }
            units += ch.len_utf16();
        }
        self.text.len()
    }

    fn range_from_utf16(&self, range: &Range<usize>) -> Range<usize> {
        self.from_utf16(range.start)..self.from_utf16(range.end)
    }

    /// Replaces `range` (UTF-16), or the composing text, or nothing at the end, with `text`;
    /// returns where it went, in bytes.
    fn replace(&mut self, range: Option<Range<usize>>, text: &str) -> Range<usize> {
        let end = self.text.len();
        let range = range
            .map(|range| self.range_from_utf16(&range))
            .or(self.marked.clone())
            .unwrap_or(end..end);
        self.text.replace_range(range.clone(), text);
        range.start..range.start + text.len()
    }
}

impl EntityInputHandler for TextField {
    fn text_for_range(
        &mut self,
        range: Range<usize>,
        adjusted: &mut Option<Range<usize>>,
        _: &mut Window,
        _: &mut Context<Self>,
    ) -> Option<String> {
        let range = self.range_from_utf16(&range);
        *adjusted = Some(self.to_utf16(range.start)..self.to_utf16(range.end));
        Some(self.text[range].to_string())
    }

    fn selected_text_range(
        &mut self,
        _: bool,
        _: &mut Window,
        _: &mut Context<Self>,
    ) -> Option<UTF16Selection> {
        let end = self.to_utf16(self.text.len());
        Some(UTF16Selection {
            range: end..end,
            reversed: false,
        })
    }

    fn marked_text_range(&self, _: &mut Window, _: &mut Context<Self>) -> Option<Range<usize>> {
        self.marked
            .as_ref()
            .map(|range| self.to_utf16(range.start)..self.to_utf16(range.end))
    }

    fn unmark_text(&mut self, _: &mut Window, cx: &mut Context<Self>) {
        self.marked = None;
        cx.notify();
    }

    fn replace_text_in_range(
        &mut self,
        range: Option<Range<usize>>,
        text: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let submit = text.contains('\n');
        self.replace(range, &text.replace('\n', ""));
        self.marked = None;
        window.notify_text_input_changed(&self.focus);
        cx.notify();
        if submit {
            cx.emit(Submit);
        }
    }

    fn replace_and_mark_text_in_range(
        &mut self,
        range: Option<Range<usize>>,
        text: &str,
        _: Option<Range<usize>>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let inserted = self.replace(range, text);
        self.marked = (!inserted.is_empty()).then_some(inserted);
        window.notify_text_input_changed(&self.focus);
        cx.notify();
    }

    fn bounds_for_range(
        &mut self,
        _: Range<usize>,
        element_bounds: Bounds<Pixels>,
        _: &mut Window,
        _: &mut Context<Self>,
    ) -> Option<Bounds<Pixels>> {
        Some(element_bounds)
    }

    fn character_index_for_point(
        &mut self,
        _: gpui::Point<Pixels>,
        _: &mut Window,
        _: &mut Context<Self>,
    ) -> Option<usize> {
        None
    }
}

/// How a [`TextField`] looks; the field draws only its text and caret, the caller its frame.
pub struct TextFieldStyle {
    pub placeholder: SharedString,
    pub ink: Hsla,
    pub placeholder_ink: Hsla,
    pub caret: Hsla,
}

/// The field's text, composing text underlined, with a blinking caret while focused. It takes the
/// IME's input while focused; a tap focuses it, which brings up the keyboard.
pub fn text_field(
    field: &gpui::Entity<TextField>,
    style: TextFieldStyle,
    window: &Window,
    cx: &gpui::App,
) -> impl IntoElement {
    let state = field.read(cx);
    let focus = state.focus.clone();
    let focused = focus.is_focused(window);
    let entity = field.clone();
    let text = match state.text.is_empty() {
        true => div()
            .text_color(style.placeholder_ink)
            .child(style.placeholder)
            .into_any_element(),
        false => {
            let underline = state.marked.clone().map(|range| {
                (
                    range,
                    HighlightStyle {
                        underline: Some(UnderlineStyle {
                            thickness: px(1.),
                            color: Some(style.ink),
                            wavy: false,
                        }),
                        ..Default::default()
                    },
                )
            });
            div()
                .text_color(style.ink)
                .child(StyledText::new(state.text.clone()).with_highlights(underline))
                .into_any_element()
        }
    };
    let caret = focused.then(|| {
        div()
            .w(px(2.))
            .h(px(22.))
            .rounded_full()
            .bg(style.caret)
            .with_animation(
                "caret",
                Animation::new(Duration::from_millis(1100)).repeat(),
                |caret, delta| caret.opacity(if delta < 0.55 { 1. } else { 0. }),
            )
    });
    let click_focus = focus.clone();
    div()
        .id("text-field")
        .track_focus(&focus)
        .relative()
        .size_full()
        .flex()
        .items_center()
        .gap(px(1.))
        .overflow_hidden()
        .on_click(move |_, window, cx| window.focus(&click_focus, cx))
        .child(
            // The IME's target while the field is focused.
            canvas(
                |_, _, _| {},
                move |bounds, _, window, cx| {
                    window.handle_input(&focus, ElementInputHandler::new(bounds, entity), cx)
                },
            )
            .absolute()
            .size_full(),
        )
        .map(|row| match state.text.is_empty() {
            // The caret starts where the text will, before the placeholder.
            true => row.children(caret).child(text),
            false => row.child(text).children(caret),
        })
}
