//! CoreLocation answers the page's `window.vektorLocation` through the same IPC the rest of the
//! app uses. A watch keeps the manager updating; `NSLocationAlwaysAndWhenInUseUsageDescription`
//! and `UIBackgroundModes: location` let it keep going while the app is in the background.

use std::cell::{Cell, RefCell};
use std::collections::HashSet;
use std::time::{SystemTime, UNIX_EPOCH};

use futures::channel::mpsc::UnboundedSender;
use gpui::{App, Global};
use objc2::rc::Retained;
use objc2::runtime::ProtocolObject;
use objc2::{DefinedClass, MainThreadMarker, MainThreadOnly, define_class, msg_send};
use objc2_core_location::{
    CLAuthorizationStatus, CLError, CLLocation, CLLocationManager, CLLocationManagerDelegate,
};
use objc2_foundation::{NSArray, NSError, NSObject, NSObjectProtocol};

use crate::PageEvent;

pub struct LocatorIvars {
    events: UnboundedSender<PageEvent>,
    watches: RefCell<HashSet<u64>>,
    gets: RefCell<HashSet<u64>>,
    background: Cell<bool>,
}

define_class!(
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[ivars = LocatorIvars]
    pub struct Locator;

    unsafe impl NSObjectProtocol for Locator {}

    unsafe impl CLLocationManagerDelegate for Locator {
        #[unsafe(method(locationManagerDidChangeAuthorization:))]
        fn did_change_authorization(&self, manager: &CLLocationManager) {
            self.proceed(manager);
        }

        #[unsafe(method(locationManager:didUpdateLocations:))]
        fn did_update_locations(&self, manager: &CLLocationManager, locations: &NSArray<CLLocation>) {
            let location = locations
                .lastObject()
                .expect("CoreLocation reported no location");
            let coordinate = unsafe { location.coordinate() };
            let accuracy = unsafe { location.horizontalAccuracy() };
            let altitude = unsafe { location.altitude() };
            let speed = unsafe { location.speed() };
            let heading = unsafe { location.course() };
            let timestamp = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|elapsed| elapsed.as_millis() as u64)
                .unwrap_or_default();
            let fix = serde_json::json!({
                "coords": {
                    "latitude": coordinate.latitude,
                    "longitude": coordinate.longitude,
                    "accuracy": accuracy,
                    "altitude": maybe(altitude),
                    "altitudeAccuracy": serde_json::Value::Null,
                    "speed": maybe(speed),
                    "heading": maybe(heading),
                },
                "timestamp": timestamp,
            });
            self.call("__vektorLocationFix", &fix.to_string());
            self.ivars().gets.borrow_mut().clear();
            if self.ivars().watches.borrow().is_empty() {
                self.stop(manager);
            }
        }

        #[unsafe(method(locationManager:didFailWithError:))]
        fn did_fail(&self, _: &CLLocationManager, error: &NSError) {
            let (code, message) = if error.code() == CLError::Denied.0 {
                (1, "User denied Geolocation")
            } else {
                (2, "Position unavailable")
            };
            let failure = serde_json::json!({ "code": code, "message": message });
            self.call("__vektorLocationError", &failure.to_string());
            self.ivars().gets.borrow_mut().clear();
        }
    }
);

impl Locator {
    fn subscribed(&self) -> bool {
        !self.ivars().watches.borrow().is_empty() || !self.ivars().gets.borrow().is_empty()
    }

    fn call(&self, function: &str, payload: &str) {
        let script = format!("window.{function} && window.{function}({payload})");
        let _ = self
            .ivars()
            .events
            .unbounded_send(PageEvent::Evaluate(script));
    }

    fn proceed(&self, manager: &CLLocationManager) {
        if !self.subscribed() {
            self.stop(manager);
            return;
        }
        let background = self.ivars().background.get();
        match unsafe { manager.authorizationStatus() } {
            CLAuthorizationStatus::NotDetermined => unsafe {
                if background {
                    manager.requestAlwaysAuthorization();
                } else {
                    manager.requestWhenInUseAuthorization();
                }
            },
            CLAuthorizationStatus::Restricted | CLAuthorizationStatus::Denied => {
                let failure = serde_json::json!({
                    "code": 1,
                    "message": "User denied Geolocation",
                });
                self.call("__vektorLocationError", &failure.to_string());
            }
            CLAuthorizationStatus::AuthorizedWhenInUse if background => {
                unsafe { manager.requestAlwaysAuthorization() };
                self.start(manager);
            }
            _ => self.start(manager),
        }
    }

    fn start(&self, manager: &CLLocationManager) {
        let background = self.ivars().background.get();
        unsafe {
            manager.setAllowsBackgroundLocationUpdates(background);
            manager.setShowsBackgroundLocationIndicator(background);
            manager.setPausesLocationUpdatesAutomatically(false);
            if self.ivars().watches.borrow().is_empty() {
                manager.requestLocation();
            } else {
                manager.startUpdatingLocation();
            }
        }
    }

    fn stop(&self, manager: &CLLocationManager) {
        unsafe { manager.stopUpdatingLocation() };
    }
}

pub struct Location {
    pub manager: Retained<CLLocationManager>,
    pub locator: Retained<Locator>,
}

impl Global for Location {}

pub fn init(events: UnboundedSender<PageEvent>, cx: &mut App) {
    let main_thread = MainThreadMarker::new().expect("location starts on the main thread");
    let locator = Locator::alloc(main_thread).set_ivars(LocatorIvars {
        events,
        watches: RefCell::default(),
        gets: RefCell::default(),
        background: Cell::new(false),
    });
    let locator: Retained<Locator> = unsafe { msg_send![super(locator), init] };
    let manager = unsafe { CLLocationManager::new() };
    unsafe { manager.setDelegate(Some(ProtocolObject::from_ref(&*locator))) };
    cx.set_global(Location { manager, locator });
}

pub fn get(id: u64, _high_accuracy: bool, background: bool, cx: &App) {
    let location = cx.global::<Location>();
    location.locator.ivars().gets.borrow_mut().insert(id);
    location.locator.ivars().background.set(background);
    location.locator.proceed(&location.manager);
}

pub fn watch(id: u64, _high_accuracy: bool, background: bool, cx: &App) {
    let location = cx.global::<Location>();
    location.locator.ivars().watches.borrow_mut().insert(id);
    location.locator.ivars().background.set(background);
    location.locator.proceed(&location.manager);
}

pub fn clear(id: u64, cx: &App) {
    let location = cx.global::<Location>();
    location.locator.ivars().watches.borrow_mut().remove(&id);
    location.locator.ivars().gets.borrow_mut().remove(&id);
    if !location.locator.subscribed() {
        location.locator.stop(&location.manager);
    }
}

pub fn set_background(enabled: bool, cx: &App) {
    let location = cx.global::<Location>();
    location.locator.ivars().background.set(enabled);
    if location.locator.subscribed() {
        location.locator.proceed(&location.manager);
    }
}

fn maybe(value: f64) -> serde_json::Value {
    if value.is_finite() && value >= 0.0 {
        serde_json::Value::from(value)
    } else {
        serde_json::Value::Null
    }
}
