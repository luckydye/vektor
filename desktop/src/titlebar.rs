//! The strip at the window's top, which the app draws and pages reach under with their sidebar.

use gpui::Window;
use objc2::rc::Retained;
use objc2::{DefinedClass, MainThreadMarker, MainThreadOnly, define_class, msg_send};
use objc2_app_kit::{NSEvent, NSView, NSWindow};
use objc2_core_graphics::CGColor;
use objc2_foundation::{NSPoint, NSRect, NSSize};
use objc2_quartz_core::{CALayer, CATransaction};
use wry::raw_window_handle::{HasWindowHandle, RawWindowHandle};
use wry::{WebView, WebViewExtMacOS};

/// What a page that fills the window leaves to the app: everything right of its sidebar and above
/// `height`.
#[derive(Clone, Copy)]
pub struct Cutout {
    pub sidebar: f64,
    pub height: f64,
}

define_class!(
    /// Lies in front of the webviews and hands the strip's clicks to gpui's view, its ivar.
    #[unsafe(super(NSView))]
    #[thread_kind = MainThreadOnly]
    #[ivars = Retained<NSView>]
    pub struct Strip;

    impl Strip {
        #[unsafe(method(mouseDown:))]
        fn mouse_down(&self, event: &NSEvent) {
            self.ivars().mouseDown(event);
        }

        #[unsafe(method(mouseDragged:))]
        fn mouse_dragged(&self, event: &NSEvent) {
            self.ivars().mouseDragged(event);
        }

        #[unsafe(method(mouseUp:))]
        fn mouse_up(&self, event: &NSEvent) {
            self.ivars().mouseUp(event);
        }

        #[unsafe(method(rightMouseDown:))]
        fn right_mouse_down(&self, event: &NSEvent) {
            self.ivars().rightMouseDown(event);
        }

        #[unsafe(method(rightMouseUp:))]
        fn right_mouse_up(&self, event: &NSEvent) {
            self.ivars().rightMouseUp(event);
        }

        #[unsafe(method(acceptsFirstMouse:))]
        fn accepts_first_mouse(&self, event: Option<&NSEvent>) -> bool {
            self.ivars().acceptsFirstMouse(event)
        }

        #[unsafe(method(mouseDownCanMoveWindow))]
        fn mouse_down_can_move_window(&self) -> bool {
            false
        }

        /// AppKit may hold back or keep clicks in a title bar that no view claims this way.
        #[unsafe(method(_opaqueRectForWindowMoveWhenInTitlebar))]
        fn opaque_rect_for_window_move(&self) -> NSRect {
            self.bounds()
        }
    }
);

impl Strip {
    pub fn new(window: &Window) -> Retained<Self> {
        let main_thread = MainThreadMarker::new().expect("windows open on the main thread");
        let strip = Self::alloc(main_thread).set_ivars(ns_view(window));
        unsafe { msg_send![super(strip), init] }
    }

    /// Covers the top of the window, in front of webviews that were added since.
    pub fn place(&self, height: f64) {
        let content = self
            .ivars()
            .window()
            .and_then(|window| window.contentView())
            .expect("strip has no window");
        if content.subviews().lastObject().as_deref() != Some(&**self) {
            content.addSubview(self);
        }
        let size = content.bounds().size;
        self.setFrame(NSRect::new(
            NSPoint::new(0., size.height - height),
            NSSize::new(size.width, height),
        ));
    }
}

/// Lets a page start at the window's top, where WebKit would move it down by the title bar.
pub fn prepare(webview: &WebView) {
    let view = webview.webview();
    let _: () = unsafe { msg_send![&view, _setAutomaticallyAdjustsContentInsets: false] };
}

/// Shows the app's own drawing through the page, or the whole page again. The webview has its
/// size by now.
pub fn cut_out(webview: &WebView, cutout: Option<Cutout>) {
    let view = webview.webview();
    let size = view.bounds().size;
    let layer = view.layer().expect("webview has no layer");
    CATransaction::begin();
    CATransaction::setDisableActions(true);
    let mask = cutout.map(|cutout| {
        let mask = CALayer::new();
        let below = match layer.contentsAreFlipped() {
            true => cutout.height,
            false => 0.,
        };
        for frame in [
            NSRect::new(NSPoint::ZERO, NSSize::new(cutout.sidebar, size.height)),
            NSRect::new(
                NSPoint::new(0., below),
                NSSize::new(size.width, size.height - cutout.height),
            ),
        ] {
            let shown = CALayer::new();
            shown.setFrame(frame);
            shown.setBackgroundColor(Some(&CGColor::new_generic_gray(0., 1.)));
            mask.addSublayer(&shown);
        }
        mask
    });
    unsafe { layer.setMask(mask.as_deref()) };
    CATransaction::commit();
}

pub fn ns_view(window: &Window) -> Retained<NSView> {
    let handle = HasWindowHandle::window_handle(window).expect("window has no handle");
    let RawWindowHandle::AppKit(handle) = handle.as_raw() else {
        panic!("window is not an AppKit window");
    };
    unsafe { Retained::retain(handle.ns_view.as_ptr().cast()) }.expect("window has no view")
}

pub fn ns_window(window: &Window) -> Retained<NSWindow> {
    ns_view(window).window().expect("view is not in a window")
}
