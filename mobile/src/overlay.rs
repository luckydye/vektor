//! The system assistant overlay's sheet, drawn by GPUI in `AssistantSession.java`'s `SurfaceView`.
//! The session runs in the `:assistant` process with GPUI in host mode (`gpui_android::host`):
//! Java owns the surface and the turn (listen, ask the bot, speak) and sends each state here.

use std::collections::HashMap;
use std::sync::Mutex;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Arc;
use std::time::Duration;

use futures::StreamExt as _;
use futures::channel::mpsc::{self, UnboundedSender};
use gpui::{
    Animation, AnimationExt as _, AnyElement, App, Context, FontStyle, FontWeight, HighlightStyle,
    Hsla, SharedString, StyledText, UnderlineStyle, Window, WindowOptions, div, hsla, prelude::*, px,
};
use gpui_android::android::host::{self, HostId};
use gpui_android::android::jni as platform;
use jni::errors::ThrowRuntimeExAndDefault;
use jni::objects::{JClass, JFloatArray, JIntArray, JObject, JString};
use jni::sys::{jfloat, jint, jlong};
use jni::EnvUnowned;
use serde::Deserialize;

use crate::tokens::{FONT, Tokens};

/// One earlier exchange kept above the current turn.
#[derive(Clone, Default, Deserialize)]
pub struct PastTurn {
    #[serde(default)]
    pub transcript: String,
    #[serde(default)]
    pub reply: String,
}

/// One assistant turn as `AssistantSession.update` describes it.
#[derive(Clone, Default, Deserialize)]
pub struct Turn {
    /// `idle`, `starting`, `listening`, `transcribing`, `thinking`, `speaking`, `done` or `error`.
    pub phase: String,
    pub bot: String,
    pub transcript: String,
    pub reply: String,
    pub message: String,
    #[serde(default)]
    pub history: Vec<PastTurn>,
}

/// Each session's latest turn, and how to wake its sheet. A turn may arrive before GPUI has
/// opened the sheet's window, which then starts from it.
struct Sheet {
    turn: Turn,
    bottom_inset: f32,
    /// Bumped each time the overlay is shown, so GPUI replays its entrance animation.
    shown: u64,
    /// The microphone loudness (f32 bits) while listening, and the wave's eased copy of it.
    level: Arc<AtomicU32>,
    smoothed: Arc<AtomicU32>,
    /// The session was ended by the bot; the sheet plays its dismiss animation and hides.
    ending: bool,
    wake: Option<UnboundedSender<()>>,
}

static SHEETS: Mutex<Option<HashMap<HostId, Sheet>>> = Mutex::new(None);

fn with_sheets<T>(f: impl FnOnce(&mut HashMap<HostId, Sheet>) -> T) -> T {
    f(SHEETS.lock().expect("poisoned").get_or_insert_with(HashMap::new))
}

fn latest(id: HostId) -> Turn {
    with_sheets(|sheets| sheets.get(&id).map(|sheet| sheet.turn.clone()).unwrap_or_default())
}

fn bottom_inset(id: HostId) -> f32 {
    with_sheets(|sheets| sheets.get(&id).map_or(0., |sheet| sheet.bottom_inset))
}

pub struct AssistantSheet {
    id: HostId,
    turn: Turn,
    bottom_inset: f32,
    level: Arc<AtomicU32>,
    smoothed: Arc<AtomicU32>,
    show_id: u64,
    /// The dismiss animation is playing; the window hides once it ends.
    closing: bool,
    _hide: Option<gpui::Task<()>>,
    _pump: gpui::Task<()>,
}

impl AssistantSheet {
    fn open(id: HostId, cx: &mut App) {
        let (wake, mut woken) = mpsc::unbounded();
        with_sheets(|sheets| {
            sheets
                .entry(id)
                .or_insert_with(|| Sheet {
                    turn: Turn::default(),
                    bottom_inset: 0.,
                    shown: 0,
                    level: Arc::new(AtomicU32::new(0)),
                    smoothed: Arc::new(AtomicU32::new(0)),
                    ending: false,
                    wake: None,
                })
                .wake = Some(wake);
            let shown = sheets.get(&id).map_or(0, |sheet| sheet.shown);
            sheets.get_mut(&id).expect("inserted above").shown = shown.max(1);
        });
        cx.open_window(WindowOptions::default(), |_, cx| {
            cx.new(|cx| {
                let pump = cx.spawn(async move |this, cx| {
                    while woken.next().await.is_some() {
                        let updated = this.update(cx, |this: &mut Self, cx: &mut Context<Self>| {
                            let (turn, inset, shown, ending) = with_sheets(|sheets| {
                                let sheet = sheets.get(&this.id);
                                (
                                    sheet.map(|sheet| sheet.turn.clone()).unwrap_or_default(),
                                    sheet.map_or(0., |sheet| sheet.bottom_inset),
                                    sheet.map_or(this.show_id, |sheet| sheet.shown),
                                    sheet.map_or(false, |sheet| sheet.ending),
                                )
                            });
                            this.turn = turn;
                            this.bottom_inset = inset;
                            if shown != this.show_id {
                                this.show_id = shown;
                                this.closing = false;
                            }
                            if ending && !this.closing {
                                this.dismiss(cx);
                            }
                            cx.notify();
                        });
                        if updated.is_err() {
                            break;
                        }
                    }
                });
                let (show_id, level, smoothed) = with_sheets(|sheets| {
                    sheets
                        .get(&id)
                        .map(|sheet| (sheet.shown, sheet.level.clone(), sheet.smoothed.clone()))
                        .unwrap_or((
                            1,
                            Arc::new(AtomicU32::new(0)),
                            Arc::new(AtomicU32::new(0)),
                        ))
                });
                Self {
                    id,
                    turn: latest(id),
                    bottom_inset: bottom_inset(id),
                    level,
                    smoothed,
                    show_id,
                    closing: false,
                    _hide: None,
                    _pump: pump,
                }
            })
        })
        .expect("failed to open the assistant sheet");
    }

    /// Plays the dismiss animation, then hides the overlay.
    fn dismiss(&mut self, cx: &mut Context<Self>) {
        if self.closing {
            return;
        }
        self.closing = true;
        cx.notify();
        self._hide = Some(cx.spawn(async move |this, cx| {
            cx.background_executor().timer(Duration::from_millis(170)).await;
            this.update(cx, |_, cx| cx.hide()).ok();
        }));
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

/// A flowing line: tiny overlapping rounded segments trace a travelling wave that is tallest in
/// the middle and fades at both ends. One animation clock moves every segment, and the loudness
/// is eased per frame so the line never jerks with each microphone update.
fn waveform(
    phase: &str,
    tokens: &Tokens,
    level: Arc<AtomicU32>,
    smoothed: Arc<AtomicU32>,
) -> impl IntoElement {
    let loud = matches!(phase, "listening" | "speaking");
    let listening = phase == "listening";
    let calm = !loud && !is_busy(phase);
    let color = tokens.ink;
    const CELLS: usize = 64;

    let render = move |progress: f32, live: f32| {
        // Whole cycle counts per loop so the repeat is seamless: progress 1 matches progress 0.
        div().flex().items_center().justify_center().children((0..CELLS).map(move |index| {
            let x = index as f32;
            let edge = ((x / (CELLS - 1) as f32) * std::f32::consts::PI)
                .sin()
                .max(0.);
            let fade = edge.powf(0.8);
            // Near flat in silence, opening up strongly as soon as the microphone hears speech.
            let amplitude = if loud { 0.6 + 15. * live } else { 3.5 };
            let secondary = if loud { 0.3 + 3. * live } else { 1.2 };
            let wave = (x * 0.26 - progress * std::f32::consts::TAU).sin() * amplitude
                + (x * 0.47 + progress * std::f32::consts::TAU * 2.).sin() * secondary;
            let offset = if calm { 0. } else { wave * edge.powf(1.3) };
            let opacity = if calm {
                0.12 + 0.3 * fade
            } else {
                0.14 + 0.8 * fade
            };
            div()
                .w(px(3.))
                .h(px(44.))
                .flex_none()
                .flex()
                .items_center()
                .justify_center()
                .child(
                    div()
                        .relative()
                        .top(px(offset))
                        .w(px(5.))
                        .h(px(2.4))
                        .rounded_full()
                        .bg(color)
                        .opacity(opacity),
                )
        }))
    };

    let line = match calm {
        true => render(0., 0.).into_any_element(),
        false => {
            let smoothed_frame = smoothed;
            let level_frame = level;
            div()
                .with_animation(
                    "flow-line",
                    Animation::new(Duration::from_millis(2000)).repeat(),
                    move |_, delta| {
                        let raw = if listening {
                            f32::from_bits(level_frame.load(Ordering::Relaxed)).clamp(0., 1.)
                        } else {
                            0.42 + 0.12 * (delta * std::f32::consts::TAU * 3.).sin()
                        };
                        // Snap toward louder input, fall back slightly slower: reacts immediately
                        // to speech without flickering on every microphone update.
                        let previous = f32::from_bits(smoothed_frame.load(Ordering::Relaxed));
                        let rate = if raw > previous { 0.7 } else { 0.3 };
                        let live = previous + (raw - previous) * rate;
                        smoothed_frame.store(live.to_bits(), Ordering::Relaxed);
                        render(delta, live)
                    },
                )
                .into_any_element()
        }
    };

    div()
        .h(px(44.))
        .flex_1()
        .min_w(px(0.))
        .flex()
        .items_center()
        .justify_center()
        .child(line)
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


/// Inline text formatting carried through markdown nesting.
#[derive(Clone, Copy, Default, PartialEq, Eq)]
struct InlineStyle {
    bold: bool,
    italic: bool,
    code: bool,
    link: bool,
    strike: bool,
}

struct InlineSpan {
    text: String,
    style: InlineStyle,
}

fn push_inline(spans: &mut Vec<InlineSpan>, text: &str, style: InlineStyle) {
    if text.is_empty() {
        return;
    }
    if let Some(last) = spans.last_mut() {
        if last.style == style {
            last.text.push_str(text);
            return;
        }
    }
    spans.push(InlineSpan { text: text.to_string(), style });
}

/// Parses the common inline markdown markers (bold, italic, code, links, strikethrough).
fn parse_inline(text: &str, style: InlineStyle, spans: &mut Vec<InlineSpan>) {
    let mut index = 0;
    while index < text.len() {
        let rest = &text[index..];
        let ch = rest.chars().next().expect("index is on a char boundary");
        if ch == '\\' {
            let next_start = index + ch.len_utf8();
            if let Some(next) = text[next_start..].chars().next() {
                push_inline(spans, &next.to_string(), style);
                index = next_start + next.len_utf8();
                continue;
            }
        }
        if ch == '`' {
            if let Some(end) = rest[1..].find('`').map(|offset| index + 1 + offset) {
                push_inline(
                    spans,
                    &text[index + 1..end],
                    InlineStyle { code: true, ..style },
                );
                index = end + 1;
                continue;
            }
        }
        if rest.starts_with("**") || rest.starts_with("__") {
            let marker = &rest[..2];
            if let Some(end) = rest[2..].find(marker).map(|offset| index + 2 + offset) {
                let mut inner = style;
                inner.bold = true;
                parse_inline(&text[index + 2..end], inner, spans);
                index = end + 2;
                continue;
            }
        }
        if rest.starts_with("~~") {
            if let Some(end) = rest[2..].find("~~").map(|offset| index + 2 + offset) {
                let mut inner = style;
                inner.strike = true;
                parse_inline(&text[index + 2..end], inner, spans);
                index = end + 2;
                continue;
            }
        }
        if ch == '*' && !rest[1..].starts_with('*') {
            if let Some(end) = rest[1..].find('*').map(|offset| index + 1 + offset) {
                if end > index + 1 {
                    let mut inner = style;
                    inner.italic = true;
                    parse_inline(&text[index + 1..end], inner, spans);
                    index = end + 1;
                    continue;
                }
            }
        }
        if ch == '_' && !rest[1..].starts_with('_') {
            let before_ok = index == 0
                || !text[..index]
                    .chars()
                    .next_back()
                    .is_some_and(|c| c.is_alphanumeric());
            if before_ok {
                if let Some(end) = rest[1..].find('_').map(|offset| index + 1 + offset) {
                    let after_ok = text[end + 1..]
                        .chars()
                        .next()
                        .is_none_or(|c| !c.is_alphanumeric());
                    if end > index + 1 && after_ok {
                        let mut inner = style;
                        inner.italic = true;
                        parse_inline(&text[index + 1..end], inner, spans);
                        index = end + 1;
                        continue;
                    }
                }
            }
        }
        if ch == '!' && rest.starts_with("![") {
            if let Some(label_end) = rest[2..].find("](").map(|offset| index + 2 + offset) {
                let after = label_end + 2;
                if let Some(close) = text[after..].find(')').map(|offset| after + offset) {
                    index = close + 1;
                    continue;
                }
            }
        }
        if ch == '[' {
            if let Some(label_end) = rest[1..].find("](").map(|offset| index + 1 + offset) {
                let after = label_end + 2;
                if let Some(close) = text[after..].find(')').map(|offset| after + offset) {
                    let mut inner = style;
                    inner.link = true;
                    parse_inline(&text[index + 1..label_end], inner, spans);
                    index = close + 1;
                    continue;
                }
            }
        }
        let end = index + ch.len_utf8();
        push_inline(spans, &text[index..end], style);
        index = end;
    }
}

/// Builds a `StyledText` with the markdown markers removed and styles applied as highlights.
fn styled_inline(text: &str, style: InlineStyle, tokens: &Tokens) -> StyledText {
    let mut spans = Vec::new();
    parse_inline(text, style, &mut spans);
    let mut plain = String::new();
    let mut highlights = Vec::new();
    for span in spans {
        let start = plain.len();
        plain.push_str(&span.text);
        let end = plain.len();
        if start == end {
            continue;
        }
        let mut highlight = HighlightStyle::default();
        let mut styled = false;
        if span.style.bold {
            highlight.font_weight = Some(FontWeight::SEMIBOLD);
            styled = true;
        }
        if span.style.italic {
            highlight.font_style = Some(FontStyle::Italic);
            styled = true;
        }
        if span.style.strike {
            highlight.color = Some(tokens.ink_subtle);
            styled = true;
        }
        if span.style.link {
            highlight.color = Some(tokens.accent);
            highlight.underline = Some(UnderlineStyle {
                thickness: px(1.),
                color: Some(tokens.accent),
                wavy: false,
            });
            styled = true;
        }
        if span.style.code {
            highlight.color = Some(tokens.ink);
            highlight.background_color = Some(tokens.surface_active);
            styled = true;
        }
        if styled {
            highlights.push((start..end, highlight));
        }
    }
    StyledText::new(plain).with_highlights(highlights)
}

fn heading(trimmed: &str) -> Option<(usize, &str)> {
    let level = trimmed.chars().take_while(|c| *c == '#').count();
    if !(1..=6).contains(&level) || trimmed.as_bytes().get(level) != Some(&b' ') {
        return None;
    }
    let mut content = trimmed[level + 1..].trim();
    while content.ends_with('#') {
        content = content[..content.len() - 1].trim_end();
    }
    Some((level, content))
}

fn is_rule(trimmed: &str) -> bool {
    let compact: String = trimmed.chars().filter(|c| !c.is_whitespace()).collect();
    compact.len() >= 3
        && (compact.chars().all(|c| c == '-')
            || compact.chars().all(|c| c == '*')
            || compact.chars().all(|c| c == '_'))
}

fn list_marker(line: &str) -> Option<(usize, String, &str)> {
    let leading = line.len() - line.trim_start_matches(' ').len();
    let indent = leading / 2;
    let trimmed = &line[leading..];
    let (marker, content) = if let Some(content) = trimmed
        .strip_prefix("- ")
        .or_else(|| trimmed.strip_prefix("* "))
        .or_else(|| trimmed.strip_prefix("+ "))
    {
        ("•".to_string(), content)
    } else {
        let digits = trimmed.chars().take_while(|c| c.is_ascii_digit()).count();
        if digits == 0 {
            return None;
        }
        let rest = &trimmed[digits..];
        let content = rest
            .strip_prefix(". ")
            .or_else(|| rest.strip_prefix(") "))?;
        (format!("{}.", &trimmed[..digits]), content)
    };
    if let Some(rest) = content.strip_prefix("[ ] ") {
        return Some((indent, "□".to_string(), rest));
    }
    if let Some(rest) = content
        .strip_prefix("[x] ")
        .or_else(|| content.strip_prefix("[X] "))
    {
        return Some((indent, "✓".to_string(), rest));
    }
    Some((indent, marker, content))
}

fn starts_block(line: &str) -> bool {
    let trimmed = line.trim();
    trimmed.starts_with("```")
        || trimmed.starts_with('>')
        || is_rule(trimmed)
        || heading(trimmed).is_some()
        || list_marker(line).is_some()
}

/// Renders a reply's markdown into native elements: paragraphs, headings, lists, quotes and code.
fn markdown_blocks(source: &str, tokens: &Tokens) -> Vec<AnyElement> {
    let normalized = source.replace("\r\n", "\n").replace('\r', "\n");
    let lines: Vec<&str> = normalized.lines().collect();
    let mut blocks: Vec<AnyElement> = Vec::new();
    let mut index = 0;
    while index < lines.len() {
        let raw = lines[index];
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            index += 1;
            continue;
        }
        if trimmed.starts_with("```") {
            let mut code = String::new();
            index += 1;
            while index < lines.len() && !lines[index].trim().starts_with("```") {
                if !code.is_empty() {
                    code.push('\n');
                }
                code.push_str(lines[index]);
                index += 1;
            }
            if index < lines.len() {
                index += 1;
            }
            blocks.push(
                div()
                    .w_full()
                    .rounded(px(8.))
                    .bg(tokens.surface_active)
                    .px(px(10.))
                    .py(px(8.))
                    .text_size(px(13.))
                    .line_height(px(18.))
                    .text_color(tokens.ink)
                    .child(code)
                    .into_any_element(),
            );
            continue;
        }
        if let Some((level, content)) = heading(trimmed) {
            let size = match level {
                1 => 18.,
                2 => 16.5,
                _ => 15.,
            };
            blocks.push(
                div()
                    .w_full()
                    .pt(px(2.))
                    .text_size(px(size))
                    .line_height(px(size + 6.))
                    .text_color(tokens.ink)
                    .child(styled_inline(
                        content,
                        InlineStyle { bold: true, ..Default::default() },
                        tokens,
                    ))
                    .into_any_element(),
            );
            index += 1;
            continue;
        }
        if is_rule(trimmed) {
            blocks.push(div().w_full().h(px(1.)).bg(tokens.line).into_any_element());
            index += 1;
            continue;
        }
        if trimmed.starts_with('>') {
            let mut quote = String::new();
            while index < lines.len() && lines[index].trim().starts_with('>') {
                let line = lines[index].trim();
                let content = line.strip_prefix('>').unwrap_or(line);
                let content = content.strip_prefix(' ').unwrap_or(content).trim_end();
                if !quote.is_empty() {
                    quote.push('\n');
                }
                quote.push_str(content);
                index += 1;
            }
            blocks.push(
                div()
                    .w_full()
                    .border_l(px(2.))
                    .border_color(tokens.line_strong)
                    .pl(px(10.))
                    .text_size(px(14.5))
                    .line_height(px(21.))
                    .text_color(tokens.ink_subtle)
                    .child(styled_inline(&quote, InlineStyle::default(), tokens))
                    .into_any_element(),
            );
            continue;
        }
        if list_marker(raw).is_some() {
            let mut items: Vec<AnyElement> = Vec::new();
            while index < lines.len() {
                let current = lines[index];
                if current.trim().is_empty() {
                    break;
                }
                let Some((indent, marker, content)) = list_marker(current) else {
                    break;
                };
                index += 1;
                let mut text = content.to_string();
                while index < lines.len() {
                    let next = lines[index];
                    if next.trim().is_empty()
                        || list_marker(next).is_some()
                        || starts_block(next)
                    {
                        break;
                    }
                    text.push(' ');
                    text.push_str(next.trim());
                    index += 1;
                }
                items.push(
                    div()
                        .w_full()
                        .flex()
                        .items_start()
                        .gap(px(6.))
                        .pl(px(indent as f32 * 12.))
                        .child(
                            div()
                                .flex_none()
                                .w(px(20.))
                                .text_size(px(14.))
                                .line_height(px(21.))
                                .text_color(tokens.ink_subtle)
                                .child(marker),
                        )
                        .child(
                            div()
                                .flex_1()
                                .text_size(px(15.))
                                .line_height(px(21.))
                                .text_color(tokens.ink_muted)
                                .child(styled_inline(
                                    &text,
                                    InlineStyle::default(),
                                    tokens,
                                )),
                        )
                        .into_any_element(),
                );
            }
            blocks.push(
                div()
                    .w_full()
                    .flex()
                    .flex_col()
                    .gap(px(4.))
                    .children(items)
                    .into_any_element(),
            );
            continue;
        }
        let mut paragraph = String::new();
        while index < lines.len() {
            let current_raw = lines[index];
            let current = current_raw.trim();
            if current.is_empty() || starts_block(current_raw) {
                break;
            }
            if !paragraph.is_empty() {
                if paragraph.ends_with("  ") {
                    while paragraph.ends_with(' ') {
                        paragraph.pop();
                    }
                    paragraph.push('\n');
                } else if paragraph.ends_with('\\') {
                    paragraph.pop();
                    paragraph.push('\n');
                } else {
                    paragraph.push(' ');
                }
            }
            paragraph.push_str(current);
            index += 1;
        }
        blocks.push(
            div()
                .w_full()
                .text_size(px(15.))
                .line_height(px(21.))
                .text_color(tokens.ink_muted)
                .child(styled_inline(&paragraph, InlineStyle::default(), tokens))
                .into_any_element(),
        );
    }
    blocks
}

fn user_bubble(text: &str, tokens: &Tokens) -> AnyElement {
    div()
        .w_full()
        .flex()
        .justify_end()
        .child(
            div()
                .max_w_full()
                .rounded(px(18.))
                .bg(tokens.surface.opacity(0.88))
                .border_1()
                .border_color(tokens.line)
                .px(px(14.))
                .py(px(9.))
                .text_size(px(15.))
                .line_height(px(21.))
                .text_color(tokens.ink)
                .child(text.to_string()),
        )
        .into_any_element()
}

fn assistant_bubble(text: &str, tokens: &Tokens) -> AnyElement {
    div()
        .w_full()
        .flex()
        .justify_start()
        .child(
            div()
                .max_w_full()
                .rounded(px(18.))
                .bg(tokens.surface.opacity(0.88))
                .border_1()
                .border_color(tokens.line)
                .px(px(14.))
                .py(px(9.))
                .flex()
                .flex_col()
                .gap(px(4.))
                .children(markdown_blocks(text, tokens)),
        )
        .into_any_element()
}

fn error_bubble(text: &str, tokens: &Tokens) -> AnyElement {
    div()
        .w_full()
        .flex()
        .justify_start()
        .child(
            div()
                .max_w_full()
                .rounded(px(18.))
                .bg(tokens.surface.opacity(0.88))
                .border_1()
                .border_color(tokens.line)
                .px(px(14.))
                .py(px(9.))
                .text_size(px(15.))
                .line_height(px(21.))
                .text_color(tokens.danger_text)
                .child(text.to_string()),
        )
        .into_any_element()
}

impl Render for AssistantSheet {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let tokens = Tokens::for_appearance(window.appearance());
        let turn = &self.turn;
        let phase = turn.phase.as_str();

        let has_caption = !turn.history.is_empty()
            || !turn.transcript.is_empty()
            || !turn.reply.is_empty()
            || phase == "error";
        let caption = has_caption.then(|| {
            let mut items: Vec<AnyElement> = Vec::new();
            for past in &turn.history {
                if !past.transcript.is_empty() {
                    items.push(user_bubble(&past.transcript, &tokens));
                }
                if !past.reply.is_empty() {
                    items.push(assistant_bubble(&past.reply, &tokens));
                }
            }
            if !turn.transcript.is_empty() {
                items.push(user_bubble(&turn.transcript, &tokens));
            }
            if phase == "error" {
                items.push(error_bubble(&turn.message, &tokens));
            }
            if phase != "error" && !turn.reply.is_empty() {
                items.push(assistant_bubble(&turn.reply, &tokens));
            }
            // Both sides share one translucent surface so the exchange reads as one thread.
            div()
                .id("caption")
                .w_full()
                .max_h(px(300.))
                .overflow_y_scroll()
                .flex()
                .flex_col()
                .gap(px(4.))
                .on_click(cx.listener(|_, _, _, cx| cx.stop_propagation()))
                .children(items)
        });

        let bar = div()
            .id("bar")
            .h(px(54.))
            .w_full()
            .rounded_full()
            .bg(tokens.surface)
            .border_1()
            .border_color(tokens.line)
            .shadow(tokens.elevation(0.))
            .flex()
            .items_center()
            .gap(px(6.))
            .px(px(9.))
            .on_click(cx.listener(|_, _, _, cx| cx.stop_propagation()))
            .child(waveform(
                phase,
                &tokens,
                self.level.clone(),
                self.smoothed.clone(),
            ))
            .child(
                div()
                    .id("again")
                    .size(px(38.))
                    .flex_none()
                    .rounded_full()
                    .bg(tokens.surface_active)
                    .border_1()
                    .border_color(tokens.line)
                    .flex()
                    .items_center()
                    .justify_center()
                    .active(|style| style.opacity(0.8))
                    .on_click(cx.listener(|_, _, _, cx| {
                        cx.stop_propagation();
                        listen_again();
                    }))
                    .child(mic_icon(tokens.ink)),
            );
        let status = div()
            .flex()
            .w_full()
            .justify_center()
            .child(
                div()
                    .rounded_full()
                    .bg(tokens.surface)
                    .border_1()
                    .border_color(tokens.line)
                    .px(px(11.))
                    .py(px(4.))
                    .text_size(px(11.5))
                    .font_weight(FontWeight::MEDIUM)
                    .text_color(tokens.ink_muted)
                    .child(label(turn)),
            );
        let closing = self.closing;
        let show_id = self.show_id;
        let bottom = 32. + self.bottom_inset;
        let animation_id = SharedString::from(format!(
            "{}-{show_id}",
            if closing { "overlay-leave" } else { "overlay-enter" }
        ));
        let duration = if closing { 170 } else { 220 };

        // Dim the app behind the overlay a little so the card and bar stand out from it.
        let scrim = if tokens.light {
            hsla(0., 0., 0., 0.12)
        } else {
            hsla(0., 0., 0., 0.28)
        };
        let root = div()
            .id("overlay")
            .size_full()
            .flex()
            .flex_col()
            .justify_end()
            .bg(scrim)
            .font_family(FONT)
            // A tap anywhere but the caption and the bar dismisses, as with the system's own.
            .on_click(cx.listener(|this, _, _, cx| this.dismiss(cx)))
            .child(
                div()
                    .w_full()
                    .flex()
                    .flex_col()
                    .gap(px(6.))
                    .px(px(28.))
                    .children(caption)
                    .child(status)
                    .child(div().w_full().px(px(8.)).child(bar)),
            );
        // Eases out: quick start, gentle settle.
        let ease = move |delta: f32| 1. - (1. - delta).powi(3);
        root.with_animation(
            animation_id,
            Animation::new(Duration::from_millis(duration)).with_easing(ease),
            move |root, delta| {
                // Entering rises from the bottom edge and fades in; leaving reverses it.
                let visible = if closing { 1. - delta } else { delta };
                root.opacity(visible)
                    .child(div().h(px(bottom * visible)).w(px(0.)))
            },
        )
        .into_any_element()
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
pub extern "system" fn Java_de_vektor_app_AssistantSession_nativeBottomInset(
    _: EnvUnowned<'_>,
    _: JClass<'_>,
    id: jlong,
    bottom: jfloat,
) {
    let wake = with_sheets(|sheets| {
        let sheet = sheets
            .entry(id as HostId)
            .or_insert_with(|| Sheet {
                turn: Turn::default(),
                bottom_inset: 0.,
                shown: 1,
                level: Arc::new(AtomicU32::new(0)),
                smoothed: Arc::new(AtomicU32::new(0)),
                ending: false,
                wake: None,
            });
        sheet.bottom_inset = bottom.max(0.);
        sheet.wake.clone()
    });
    if let Some(wake) = wake {
        let _ = wake.unbounded_send(());
    }
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_de_vektor_app_AssistantSession_nativeLevel(
    _: EnvUnowned<'_>,
    _: JClass<'_>,
    id: jlong,
    level: jfloat,
) {
    with_sheets(|sheets| {
        let sheet = sheets.entry(id as HostId).or_insert_with(|| Sheet {
            turn: Turn::default(),
            bottom_inset: 0.,
            shown: 1,
            level: Arc::new(AtomicU32::new(0)),
            smoothed: Arc::new(AtomicU32::new(0)),
            ending: false,
            wake: None,
        });
        sheet
            .level
            .store(level.clamp(0., 1.).to_bits(), Ordering::Relaxed);
    });
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_de_vektor_app_AssistantSession_nativeEndSession(
    _: EnvUnowned<'_>,
    _: JClass<'_>,
    id: jlong,
) {
    let wake = with_sheets(|sheets| {
        let sheet = sheets.entry(id as HostId).or_insert_with(|| Sheet {
            turn: Turn::default(),
            bottom_inset: 0.,
            shown: 0,
            level: Arc::new(AtomicU32::new(0)),
            smoothed: Arc::new(AtomicU32::new(0)),
            ending: false,
            wake: None,
        });
        sheet.ending = true;
        sheet.wake.clone()
    });
    if let Some(wake) = wake {
        let _ = wake.unbounded_send(());
    }
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_de_vektor_app_AssistantSession_nativeResumed(
    _: EnvUnowned<'_>,
    _: JClass<'_>,
    id: jlong,
) {
    let wake = with_sheets(|sheets| {
        let sheet = sheets.entry(id as HostId).or_insert_with(|| Sheet {
            turn: Turn::default(),
            bottom_inset: 0.,
            shown: 0,
            level: Arc::new(AtomicU32::new(0)),
            smoothed: Arc::new(AtomicU32::new(0)),
            ending: false,
            wake: None,
        });
        sheet.shown += 1;
        sheet.ending = false;
        sheet.wake.clone()
    });
    if let Some(wake) = wake {
        let _ = wake.unbounded_send(());
    }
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
                .or_insert_with(|| Sheet {
                turn: Turn::default(),
                bottom_inset: 0.,
                shown: 1,
                level: Arc::new(AtomicU32::new(0)),
                smoothed: Arc::new(AtomicU32::new(0)),
                ending: false,
                wake: None,
            });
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

