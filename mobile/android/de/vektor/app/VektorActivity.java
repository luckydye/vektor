package de.vektor.app;

import android.Manifest;
import android.app.NativeActivity;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.PixelFormat;
import android.os.Bundle;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.WindowInsets;
import android.view.WindowManager;
import android.webkit.JavascriptInterface;
import android.webkit.PermissionRequest;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import org.json.JSONObject;

import java.util.ArrayDeque;
import java.util.HashSet;
import java.util.Set;

/**
 * GPUI's NativeActivity plus the web UI in Android's WebView (see vektor-mobile/src/android.rs).
 *
 * The native surface owns the activity's window, which then draws no views of its own: the
 * WebView lives in a panel window above it, placed over the area GPUI lays out for it. Every
 * WebView call runs on the UI thread, in the order the app made it.
 */
public final class VektorActivity extends NativeActivity {
    /** Whether the main frame's navigation to `url` leaves the app, which opens it elsewhere. */
    static native boolean leaves(String url);

    /** A `window.ipc.postMessage` from the page. */
    static native void message(String json);

    /** A link to the app's URL scheme, e.g. a browser sign-in handing back its code. */
    static native void opened(String link);

    private static final int REQUEST_LOCATION = 1001;
    private static final int REQUEST_BACKGROUND_LOCATION = 1002;
    private static final int REQUEST_MICROPHONE = 1003;

    private static VektorActivity instance;

    private WebView page;
    private int pageX;
    private int pageY;
    private int pageWidth;
    private int pageHeight;
    private int pageImeInset;
    private boolean resumed;
    private boolean pagePaused;
    private final ArrayDeque<String> pendingLocations = new ArrayDeque<>();
    private final Set<Integer> locationWatches = new HashSet<>();
    private final Set<Integer> locationGets = new HashSet<>();
    /** A page waiting for the microphone answer; kept across the system dialog. */
    private PermissionRequest pendingMicrophoneRequest;
    private boolean locationHighAccuracy;
    private boolean locationBackground;
    private boolean backgroundPermissionAsked;

    private static final LocationProvider.Sink LOCATION_SINK = new LocationProvider.Sink() {
        @Override
        public void fix(String json) {
            deliverLocation(json);
        }

        @Override
        public void error(String message) {
            deliverLocationError(message);
        }
    };

    /** A fix from {@link LocationProvider}; kept until the page is on screen again. */
    static void deliverLocation(String json) {
        VektorActivity activity = instance;
        if (activity != null) activity.runOnUiThread(() -> activity.receiveLocation(json));
    }

    static void deliverLocationError(String message) {
        VektorActivity activity = instance;
        if (activity != null) activity.runOnUiThread(() -> activity.publishLocationError(message));
    }

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        instance = this;
        // Edge to edge on every version, as from Android 15 on: GPUI's surface covers the screen
        // and lays out the page in the same pixels the panel is placed in.
        getWindow().setDecorFitsSystemWindows(false);
    }

    /**
     * Shows `url`. The page finds `app` as `vektorAndroid.app()`, before any of its scripts runs;
     * `script` runs once each document has loaded.
     */
    public void showPage(String url, String app, String script) {
        runOnUiThread(() -> {
            LocationProvider.get().stop();
            locationWatches.clear();
            locationGets.clear();
            WebView view = new WebView(this);
            WebSettings settings = view.getSettings();
            settings.setJavaScriptEnabled(true);
            settings.setDomStorageEnabled(true);
            view.addJavascriptInterface(new Object() {
                @JavascriptInterface
                public void postMessage(String json) {
                    message(json);
                }
            }, "ipc");
            view.addJavascriptInterface(new Object() {
                @JavascriptInterface
                public String app() {
                    return app;
                }
            }, "vektorAndroid");
            view.setWebViewClient(new WebViewClient() {
                @Override
                public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                    // Frames (e.g. Figma embeds) load whatever they like.
                    return request.isForMainFrame() && leaves(request.getUrl().toString());
                }

                @Override
                public void onPageFinished(WebView view, String url) {
                    view.evaluateJavascript(script, null);
                }
            });
            // Dictation asks for the microphone through the WebView; the page never sees the
            // system dialog, so answer it here and hand the grant back to the page.
            view.setWebChromeClient(new WebChromeClient() {
                @Override
                public void onPermissionRequest(PermissionRequest request) {
                    runOnUiThread(() -> answerMicrophoneRequest(request));
                }
            });
            // The panel has the keyboard focus, so Back arrives here: it goes back in the page's
            // history, and from its first page to the home screen, like any root screen.
            view.setOnKeyListener((v, keyCode, event) -> {
                if (keyCode != KeyEvent.KEYCODE_BACK) return false;
                if (event.getAction() == KeyEvent.ACTION_UP) {
                    if (view.canGoBack()) view.goBack();
                    else moveTaskToBack(true);
                }
                return true;
            });
            WindowManager.LayoutParams params = new WindowManager.LayoutParams(
                    WindowManager.LayoutParams.TYPE_APPLICATION_PANEL,
                    // Touches outside the panel go to the native surface below.
                    WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL
                            | WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN
                            | WindowManager.LayoutParams.FLAG_LAYOUT_NO_LIMITS,
                    PixelFormat.OPAQUE);
            params.token = getWindow().getDecorView().getWindowToken();
            params.gravity = Gravity.TOP | Gravity.START;
            params.width = 0;
            params.height = 0;
            // Placed in screen pixels exactly where GPUI lays it out, system bars or not.
            params.setFitInsetsTypes(0);
            params.layoutInDisplayCutoutMode =
                    WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_ALWAYS;
            // The panel resizes itself from the IME insets below, so the system must not
            // also pan the window underneath the keyboard.
            params.softInputMode = WindowManager.LayoutParams.SOFT_INPUT_ADJUST_NOTHING;
            view.setOnApplyWindowInsetsListener((v, insets) -> {
                updateImeInset(insets.getInsets(WindowInsets.Type.ime()).bottom);
                return insets;
            });
            getWindowManager().addView(view, params);
            view.requestApplyInsets();
            view.loadUrl(url);
            page = view;
        });
    }

    /** Places the page at `x`, `y` with the given size, in physical pixels. */
    public void placePage(int x, int y, int width, int height) {
        runOnUiThread(() -> {
            pageX = x;
            pageY = y;
            pageWidth = width;
            pageHeight = height;
            applyPageLayout();
        });
    }

    private void updateImeInset(int inset) {
        if (pageImeInset == inset) return;
        pageImeInset = Math.max(0, inset);
        applyPageLayout();
    }

    private void applyPageLayout() {
        if (page == null) return;
        WindowManager.LayoutParams params = (WindowManager.LayoutParams) page.getLayoutParams();
        int height = Math.max(0, pageHeight - pageImeInset);
        if (params.x == pageX && params.y == pageY && params.width == pageWidth && params.height == height) {
            return;
        }
        params.x = pageX;
        params.y = pageY;
        params.width = pageWidth;
        params.height = height;
        getWindowManager().updateViewLayout(page, params);
    }

    public void loadPage(String url) {
        runOnUiThread(() -> page.loadUrl(url));
    }

    public void evaluate(String script) {
        runOnUiThread(() -> page.evaluateJavascript(script, null));
    }

    /** The page asked for continuous fixes. */
    public void locationWatch(int id, boolean highAccuracy, boolean background) {
        runOnUiThread(() -> {
            locationWatches.add(id);
            locationHighAccuracy |= highAccuracy;
            locationBackground = background;
            updateLocation();
        });
    }

    /** The page asked for a single fix. */
    public void locationGet(int id, boolean highAccuracy, boolean background) {
        runOnUiThread(() -> {
            locationGets.add(id);
            locationHighAccuracy |= highAccuracy;
            locationBackground = background;
            updateLocation();
        });
    }

    public void locationClear(int id) {
        runOnUiThread(() -> {
            locationWatches.remove(id);
            locationGets.remove(id);
            updateLocation();
        });
    }

    /** The page's background-tracking preference changed. */
    public void locationBackground(boolean enabled) {
        runOnUiThread(() -> {
            locationBackground = enabled;
            if (enabled) backgroundPermissionAsked = false;
            updateLocation();
        });
    }

    private void updateLocation() {
        if (locationWatches.isEmpty() && locationGets.isEmpty()) {
            stopLocation();
            return;
        }
        if (!granted(Manifest.permission.ACCESS_FINE_LOCATION)
                && !granted(Manifest.permission.ACCESS_COARSE_LOCATION)) {
            requestPermissions(
                    new String[] {
                            Manifest.permission.ACCESS_FINE_LOCATION,
                            Manifest.permission.ACCESS_COARSE_LOCATION,
                    },
                    REQUEST_LOCATION);
            return;
        }
        if (locationBackground
                && !backgroundPermissionAsked
                && !granted(Manifest.permission.ACCESS_BACKGROUND_LOCATION)) {
            backgroundPermissionAsked = true;
            requestPermissions(
                    new String[] {Manifest.permission.ACCESS_BACKGROUND_LOCATION},
                    REQUEST_BACKGROUND_LOCATION);
        }
        startLocation();
    }

    private void startLocation() {
        if (locationBackground && granted(Manifest.permission.ACCESS_BACKGROUND_LOCATION)) {
            LocationProvider.get().stop(this);
            LocationService.start(
                    this,
                    locationHighAccuracy,
                    granted(Manifest.permission.ACCESS_FINE_LOCATION));
        } else {
            LocationService.stop(this);
            LocationProvider.get().start(
                    this,
                    locationHighAccuracy,
                    granted(Manifest.permission.ACCESS_FINE_LOCATION),
                    LOCATION_SINK,
                    this);
        }
    }

    private void stopLocation() {
        LocationService.stop(this);
        LocationProvider.get().stop();
        pendingLocations.clear();
    }

    /** Grants or denies a page's audio capture request, asking the user once if needed. */
    private void answerMicrophoneRequest(PermissionRequest request) {
        boolean wantsAudio = false;
        for (String resource : request.getResources()) {
            if (PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(resource)) wantsAudio = true;
        }
        if (!wantsAudio) {
            request.deny();
            return;
        }
        if (granted(Manifest.permission.RECORD_AUDIO)) {
            request.grant(new String[] {PermissionRequest.RESOURCE_AUDIO_CAPTURE});
            return;
        }
        if (pendingMicrophoneRequest != null) pendingMicrophoneRequest.deny();
        pendingMicrophoneRequest = request;
        requestPermissions(new String[] {Manifest.permission.RECORD_AUDIO}, REQUEST_MICROPHONE);
    }

    private void settleMicrophoneRequest(boolean granted) {
        PermissionRequest request = pendingMicrophoneRequest;
        pendingMicrophoneRequest = null;
        if (request == null) return;
        if (granted) request.grant(new String[] {PermissionRequest.RESOURCE_AUDIO_CAPTURE});
        else request.deny();
    }

    private boolean granted(String permission) {
        return checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED;
    }

    private void receiveLocation(String json) {
        if (!resumed) {
            // The page's JavaScript is suspended when it is paused, so fixes wait here until it
            // is back. With background tracking it is deliberately still running, and the page
            // sees each fix at once; the buffer then only covers a renderer the system froze.
            if (pendingLocations.size() >= 2000) pendingLocations.removeFirst();
            pendingLocations.addLast(json);
        }
        if (!resumed && !locationBackground) return;
        if (page != null) {
            page.evaluateJavascript(
                    "window.__vektorLocationFix && window.__vektorLocationFix(" + json + ")",
                    null);
        }
    }

    private void publishLocationError(String message) {
        if (page == null) return;
        page.evaluateJavascript(
                "window.__vektorLocationError && window.__vektorLocationError("
                        + JSONObject.quote(message)
                        + ")",
                null);
    }

    /** Hands fixes recorded while the app was away to the page in one script. */
    private void flushLocations() {
        if (pendingLocations.isEmpty() || page == null) return;
        StringBuilder script = new StringBuilder(
                "window.__vektorLocationFixAll && window.__vektorLocationFixAll([");
        boolean first = true;
        while (!pendingLocations.isEmpty()) {
            if (!first) script.append(',');
            script.append(pendingLocations.removeFirst());
            first = false;
        }
        script.append("])");
        page.evaluateJavascript(script.toString(), null);
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] results) {
        super.onRequestPermissionsResult(requestCode, permissions, results);
        if (requestCode == REQUEST_LOCATION) {
            if (!granted(Manifest.permission.ACCESS_FINE_LOCATION)
                    && !granted(Manifest.permission.ACCESS_COARSE_LOCATION)) {
                locationWatches.clear();
                locationGets.clear();
                publishLocationError("Location permission denied.");
                stopLocation();
                return;
            }
            updateLocation();
        } else if (requestCode == REQUEST_MICROPHONE) {
            settleMicrophoneRequest(granted(Manifest.permission.RECORD_AUDIO));
        } else if (requestCode == REQUEST_BACKGROUND_LOCATION) {
            if (!granted(Manifest.permission.ACCESS_BACKGROUND_LOCATION)) {
                locationBackground = false;
                if (page != null) {
                    page.evaluateJavascript(
                            "window.__vektorLocationBackground && window.__vektorLocationBackground(false)",
                            null);
                }
            }
            updateLocation();
        }
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        if (intent.getData() != null) opened(intent.getDataString());
    }

    @Override
    protected void onPause() {
        super.onPause();
        resumed = false;
        // Without the background service the system will suspend location updates anyway; stop
        // them now rather than leave the GPS running while the app cannot use it. With it, the
        // page keeps running too: its background recorder uploads the fixes as they arrive.
        if (!locationBackground) {
            LocationProvider.get().stop(this);
            if (page != null) {
                page.onPause();
                pagePaused = true;
            }
        }
    }

    @Override
    protected void onResume() {
        super.onResume();
        resumed = true;
        if (page != null && pagePaused) {
            page.onResume();
            pagePaused = false;
        }
        flushLocations();
        if (!locationWatches.isEmpty() || !locationGets.isEmpty()) updateLocation();
    }

    @Override
    protected void onDestroy() {
        stopLocation();
        instance = null;
        // The panel must not outlive the window it is attached to.
        if (page != null) getWindowManager().removeViewImmediate(page);
        super.onDestroy();
    }
}
