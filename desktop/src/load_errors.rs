//! wry does not tell when a page fails to load, so its navigation delegate learns to.

use std::sync::OnceLock;

use futures::channel::mpsc::UnboundedSender;
use objc2::ffi::class_addMethod;
use objc2::rc::Retained;
use objc2::runtime::{AnyClass, AnyObject, Imp, Sel};
use objc2::{msg_send, sel};
use objc2_foundation::NSError;
use wry::{WebView, WebViewExtMacOS};

use crate::browser::TabEvent;

const NS_URL_ERROR_CANCELLED: isize = -999;

static EVENTS: OnceLock<UnboundedSender<TabEvent>> = OnceLock::new();

pub fn init(events: UnboundedSender<TabEvent>) {
    assert!(EVENTS.set(events).is_ok(), "load errors are already routed");
}

/// Identifies the webview in `TabEvent::LoadFailed`.
pub fn view_id(webview: &WebView) -> usize {
    Retained::as_ptr(&webview.webview()) as usize
}

pub fn report(webview: &WebView) {
    let view = webview.webview();
    unsafe {
        let delegate: Retained<AnyObject> = msg_send![&view, navigationDelegate];
        let imp: unsafe extern "C-unwind" fn(
            &AnyObject,
            Sel,
            *const AnyObject,
            *const AnyObject,
            &NSError,
        ) = load_failed;
        // All webviews share the class; adding the method again changes nothing.
        class_addMethod(
            delegate.class() as *const AnyClass as *mut AnyClass,
            sel!(webView:didFailProvisionalNavigation:withError:),
            std::mem::transmute::<_, Imp>(imp),
            c"v@:@@@".as_ptr(),
        );
        // WebKit asks a delegate only once, when it is set, which methods it has.
        let _: () = msg_send![&view, setNavigationDelegate: None::<&AnyObject>];
        let _: () = msg_send![&view, setNavigationDelegate: &*delegate];
    }
}

unsafe extern "C-unwind" fn load_failed(
    _: &AnyObject,
    _: Sel,
    view: *const AnyObject,
    _: *const AnyObject,
    error: &NSError,
) {
    // Other domains report loads that turned into something else, such as a download.
    if error.domain().to_string() != "NSURLErrorDomain" || error.code() == NS_URL_ERROR_CANCELLED {
        return;
    }
    let reason = error.localizedDescription().to_string();
    let _ = EVENTS
        .get()
        .expect("load errors are not routed")
        .unbounded_send(TabEvent::LoadFailed(view as usize, reason));
}
