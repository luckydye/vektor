//! The tab bar's menu of hosts. It is AppKit's own, as the webviews would cover a drawn one.

use std::cell::Cell;

use objc2::rc::Retained;
use objc2::{DefinedClass, MainThreadMarker, MainThreadOnly, define_class, msg_send, sel};
use objc2_app_kit::{NSControlStateValueOn, NSMenu, NSMenuItem, NSWindow};
use objc2_foundation::{NSObject, NSPoint, NSString};

pub enum Choice {
    Host(usize),
    Manage,
}

define_class!(
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[ivars = Cell<Option<isize>>]
    pub struct Chooser;

    impl Chooser {
        #[unsafe(method(choose:))]
        fn choose(&self, item: &NSMenuItem) {
            self.ivars().set(Some(item.tag()));
        }
    }
);

/// Opens the menu with its top right corner at `corner`, measured from the window's top right one.
/// Blocks in AppKit's event loop until it closes, so gpui must not be in the middle of an update.
pub fn choose(
    window: &NSWindow,
    corner: NSPoint,
    hosts: &[String],
    current: usize,
) -> Option<Choice> {
    let main_thread = MainThreadMarker::new().expect("menus open on the main thread");
    let chooser = Chooser::alloc(main_thread).set_ivars(Cell::new(None));
    let chooser: Retained<Chooser> = unsafe { msg_send![super(chooser), init] };

    let menu = NSMenu::new(main_thread);
    let manage = hosts.len();
    let add = |title: &str, tag: usize| {
        let item = unsafe {
            menu.addItemWithTitle_action_keyEquivalent(
                &NSString::from_str(title),
                Some(sel!(choose:)),
                &NSString::new(),
            )
        };
        unsafe { item.setTarget(Some(&chooser)) };
        item.setTag(tag as isize);
        item
    };
    for (index, host) in hosts.iter().enumerate() {
        let item = add(host, index);
        if index == current {
            item.setState(NSControlStateValueOn);
        }
    }
    menu.addItem(&NSMenuItem::separatorItem(main_thread));
    add("Manage Hosts…", manage);

    let view = window.contentView().expect("window has no content view");
    let size = view.bounds().size;
    let origin = NSPoint::new(
        size.width - corner.x - menu.size().width,
        size.height - corner.y,
    );
    menu.popUpMenuPositioningItem_atLocation_inView(None, origin, Some(&view));

    chooser.ivars().get().map(|tag| match tag as usize {
        tag if tag == manage => Choice::Manage,
        tag => Choice::Host(tag),
    })
}
