//! Vektor's design tokens (`server/src/styles/tokens.css`), light and dark, for the screens GPUI
//! draws itself.

use gpui::{BoxShadow, ElementId, Hsla, Stateful, Div, WindowAppearance, div, hsla, point, prelude::*, px, rgb};

pub struct Tokens {
    /// The screen behind surfaces.
    pub app: Hsla,
    pub surface: Hsla,
    pub surface_active: Hsla,
    pub ink: Hsla,
    pub ink_muted: Hsla,
    pub ink_subtle: Hsla,
    pub ink_disabled: Hsla,
    pub ink_on_accent: Hsla,
    pub line: Hsla,
    pub line_strong: Hsla,
    pub accent: Hsla,
    pub accent_soft: Hsla,
    pub danger: Hsla,
    pub danger_text: Hsla,
    pub danger_soft: Hsla,
    /// `--shadow-e3`'s colour strength.
    pub shadow: f32,
    pub light: bool,
}

impl Tokens {
    pub fn for_appearance(appearance: WindowAppearance) -> Self {
        match appearance {
            WindowAppearance::Dark | WindowAppearance::VibrantDark => Self {
                app: rgb(0x0e0e10).into(),
                surface: rgb(0x1c1c20).into(),
                surface_active: hsla(0., 0., 1., 0.12),
                ink: rgb(0xfafafa).into(),
                ink_muted: rgb(0xa1a1aa).into(),
                ink_subtle: rgb(0x8b8b94).into(),
                ink_disabled: rgb(0x52525b).into(),
                ink_on_accent: rgb(0xffffff).into(),
                line: hsla(0., 0., 1., 0.1),
                line_strong: rgb(0x3f3f46).into(),
                accent: rgb(0xa48afb).into(),
                accent_soft: rgb(0x241d3d).into(),
                danger: rgb(0xf87171).into(),
                danger_text: rgb(0xfca5a5).into(),
                danger_soft: rgb(0x2a1416).into(),
                shadow: 0.7,
                light: false,
            },
            WindowAppearance::Light | WindowAppearance::VibrantLight => Self {
                app: rgb(0xf5f5f6).into(),
                surface: rgb(0xffffff).into(),
                surface_active: hsla(240. / 360., 0.06, 0.1, 0.09),
                ink: rgb(0x18181b).into(),
                ink_muted: rgb(0x52525b).into(),
                ink_subtle: rgb(0x71717a).into(),
                ink_disabled: rgb(0xa1a1aa).into(),
                ink_on_accent: rgb(0xffffff).into(),
                line: hsla(0., 0., 0., 0.08),
                line_strong: rgb(0xdedee2).into(),
                accent: rgb(0x6e56cf).into(),
                accent_soft: rgb(0xf1edfe).into(),
                danger: rgb(0xdc2626).into(),
                danger_text: rgb(0xb91c1c).into(),
                danger_soft: rgb(0xfef2f2).into(),
                shadow: 0.14,
                light: true,
            },
        }
    }

    /// `--shadow-e3`, plus an accent glow of strength `glow` (0 for none).
    pub fn elevation(&self, glow: f32) -> Vec<BoxShadow> {
        let mut shadows = vec![
            BoxShadow {
                color: hsla(0., 0., 0., self.shadow * 0.45),
                offset: point(px(0.), px(2.)),
                blur_radius: px(8.),
                spread_radius: px(0.),
                inset: false,
            },
            BoxShadow {
                color: hsla(0., 0., 0., self.shadow),
                offset: point(px(0.), px(16.)),
                blur_radius: px(40.),
                spread_radius: px(-12.),
                inset: false,
            },
        ];
        if glow > 0. {
            shadows.push(BoxShadow {
                color: self.accent.opacity(0.45 * glow),
                offset: point(px(0.), px(0.)),
                blur_radius: px(24.),
                spread_radius: px(0.),
                inset: false,
            });
        }
        shadows
    }
}

/// `--radius-panel`.
pub const RADIUS_PANEL: f32 = 14.;
/// `--radius-card`.
pub const RADIUS_CARD: f32 = 12.;

/// The app sets Inter; the repo's Inter files are subset without a name table, so the system's
/// Roboto (which gpui-android loads) stands in.
pub const FONT: &str = "Roboto";

/// A round 40 px icon button, like the app's.
pub fn icon_button(id: impl Into<ElementId>, tokens: &Tokens) -> Stateful<Div> {
    let pressed = tokens.surface_active;
    div()
        .id(id)
        .size(px(40.))
        .flex_none()
        .rounded_full()
        .flex()
        .items_center()
        .justify_center()
        .active(move |style| style.bg(pressed))
}
