//! macOS moves the window from anywhere in the transparent titlebar strip, which swallows tab drags,
//! so the window is created unmovable and the tab bar's background moves it instead.

use std::cell::RefCell;
use std::collections::HashMap;

use gpui::Window;
use objc2::ffi::class_addMethod;
use objc2::runtime::{AnyClass, Imp, Sel};
use objc2::{MainThreadMarker, class, msg_send, rc::Retained, sel};
use objc2_app_kit::{NSApplication, NSView, NSWindow};
use objc2_core_graphics::CGColor;
use objc2_foundation::{NSPoint, NSRect, NSSize};
use objc2_quartz_core::{CALayer, CATransaction};
use wry::raw_window_handle::{HasWindowHandle, RawWindowHandle};
use wry::{WebView, WebViewExtMacOS};

/// What a page that fills the window leaves to the app: everything right of its sidebar and above
/// `height`.
#[derive(Clone, Copy, PartialEq)]
pub struct Cutout {
    pub sidebar: f64,
    pub height: f64,
}

thread_local! {
    /// The cutouts by webview, with the size they were made for.
    static CUTOUTS: RefCell<HashMap<usize, (Cutout, NSSize)>> = RefCell::default();
}

/// Lets webviews reach under the window's title bar and pass on the clicks that are for the app.
pub fn prepare(webview: &WebView) {
    let view = webview.webview();
    let imp: unsafe extern "C-unwind" fn(&NSView, Sel, NSPoint) -> *mut NSView = hit_test;
    unsafe {
        // WebKit would move the page down by the height of the title bar.
        let _: () = msg_send![&view, _setAutomaticallyAdjustsContentInsets: false];
        let class: *const AnyClass = msg_send![&view, class];
        // All webviews share the class; adding the method again changes nothing.
        class_addMethod(
            class.cast_mut(),
            sel!(hitTest:),
            std::mem::transmute::<_, Imp>(imp),
            c"@@:{CGPoint=dd}".as_ptr(),
        );
    }
}

/// The strip above the page is the app's across the whole window: the sidebar only has the window's
/// buttons there, and the rest of it moves the window.
unsafe extern "C-unwind" fn hit_test(view: &NSView, _: Sel, point: NSPoint) -> *mut NSView {
    let cutout = CUTOUTS.with_borrow(|cutouts| {
        cutouts
            .get(&(std::ptr::from_ref(view) as usize))
            .map(|(cutout, _)| *cutout)
    });
    if let Some(cutout) = cutout {
        let top = view.frame().origin.y + view.frame().size.height;
        if point.y > top - cutout.height {
            return std::ptr::null_mut();
        }
    }
    unsafe { msg_send![super(view, class!(WKWebView)), hitTest: point] }
}

/// Shows the app's own drawing through the page, or the whole page again. The webview has its
/// size by now.
pub fn cut_out(webview: &WebView, cutout: Option<Cutout>) {
    let view = webview.webview();
    let key = Retained::as_ptr(&view) as usize;
    let size = view.bounds().size;
    let layer = view.layer().expect("webview has no layer");
    let wanted = cutout.map(|cutout| (cutout, size));
    let current = CUTOUTS.with_borrow(|cutouts| cutouts.get(&key).copied());
    // A new webview can have the address of a closed one.
    if current == wanted && layer.mask().is_some() == wanted.is_some() {
        return;
    }
    CUTOUTS.with_borrow_mut(|cutouts| match wanted {
        Some(wanted) => cutouts.insert(key, wanted),
        None => cutouts.remove(&key),
    });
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

pub fn ns_window(window: &Window) -> Retained<NSWindow> {
    let handle = HasWindowHandle::window_handle(window).expect("window has no handle");
    let RawWindowHandle::AppKit(handle) = handle.as_raw() else {
        panic!("window is not an AppKit window");
    };
    let view = unsafe { handle.ns_view.cast::<NSView>().as_ref() };
    view.window().expect("view is not in a window")
}

/// Must run while the mouse-down is being dispatched, since it drags with AppKit's current event.
pub fn drag_window(window: &Window) {
    let main_thread = MainThreadMarker::new().expect("window drags start on the main thread");
    let event = NSApplication::sharedApplication(main_thread)
        .currentEvent()
        .expect("no event is being dispatched");
    ns_window(window).performWindowDragWithEvent(&event);
}
