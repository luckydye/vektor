package de.vektor.app;

import android.Manifest;
import android.app.DownloadManager;
import android.app.NativeActivity;
import android.app.role.RoleManager;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.PixelFormat;
import android.net.Uri;
import android.os.Bundle;
import android.os.Environment;
import android.provider.MediaStore;
import android.security.NetworkSecurityPolicy;
import android.util.Base64;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.View;
import android.view.WindowInsets;
import android.view.WindowManager;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.PermissionRequest;
import android.webkit.URLUtil;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Toast;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.IOException;
import java.io.OutputStream;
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

    /** Assistant state changes for the page, as JSON: role status, dictation progress. */
    static native void assistant(String json);

    /** The page is about to show another Vektor host (an origin); links to it stay in the app. */
    static native void hostChanged(String origin);

    /** Show the app's host picker; `problem` is the load error when the host was unreachable. */
    static native void openPicker(String problem);

    /** Back while the host picker is open. */
    static native void closePicker();

    /** A soft keyboard update for GPUI's focused text input (see {@link InputProxy}). */
    static native void ime(long session, int kind, String text, int start, int end);

    private static final int REQUEST_LOCATION = 1001;
    private static final int REQUEST_BACKGROUND_LOCATION = 1002;
    private static final int REQUEST_MICROPHONE = 1003;
    private static final int REQUEST_ASSISTANT_ROLE = 1004;
    private static final String ACTION_VOICE_COMMAND = "android.intent.action.VOICE_COMMAND";

    private static VektorActivity instance;

    private WebView page;
    private int pageX;
    private int pageY;
    private int pageWidth;
    private int pageHeight;
    private int pageImeInset;
    /** The status and navigation bars over the page's edges, in pixels (see `updateSafeArea`). */
    private int pageSafeTop;
    private int pageSafeBottom;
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
    private VoiceTurn voice;
    /** The host the app was built against; the first entry of the host list. */
    private String builtInHost;
    /** The host the page shows, an origin. */
    private String host;
    /** The soft keyboard's target while GPUI draws the host picker, in a panel of its own. */
    private InputProxy input;
    /** A listen request waiting for the microphone permission dialog. */
    private boolean pendingListen;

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
        voice = new VoiceTurn(this, new VoiceTurn.Listener() {
            @Override
            public void recognition(String state, String text) {
                publishRecognition(state, text);
            }

            @Override
            public void speaking(boolean speaking) {
                // The app's page only dictates into text fields; replies are voiced in the overlay.
            }

            @Override
            public void level(float level) {
                // Dictation has no live meter.
            }

            @Override
            public void bargeIn(String text) {
                // Dictation has no reply playback to interrupt.
            }
        });
        if (assistantSource(getIntent()) != null) {
            // Consume the launch intent so restoring the activity does not invoke the assistant again.
            setIntent(new Intent(Intent.ACTION_MAIN));
            showAssistantOverlay();
        }
        // Edge to edge on every version, as from Android 15 on: GPUI's surface covers the screen
        // and lays out the page in the same pixels the panel is placed in.
        getWindow().setDecorFitsSystemWindows(false);
        // The activity's window, not the page panel: a panel shrunk to sit above the keyboard no
        // longer overlaps it, so its own IME inset drops to 0 and the panel would grow back in a
        // loop. The activity window spans the screen and reports a steady keyboard height.
        getWindow().getDecorView().setOnApplyWindowInsetsListener((v, insets) -> {
            int ime = insets.getInsets(WindowInsets.Type.ime()).bottom;
            updateImeInset(ime);
            // Over the keyboard the page already ends at its top edge.
            updateSafeArea(
                    insets.getInsets(WindowInsets.Type.statusBars() | WindowInsets.Type.displayCutout()).top,
                    ime > 0 ? 0 : insets.getInsets(WindowInsets.Type.navigationBars()).bottom);
            return insets;
        });
    }

    /**
     * Shows `url`. The page finds `app` as `vektorAndroid.app()`, before any of its scripts runs;
     * `script` runs once each document has loaded.
     */
    public void showPage(String url, String app, String script) {
        runOnUiThread(() -> {
            builtInHost = originOf(url);
            host = HostStore.read(this, builtInHost).current;
            if (!host.equals(builtInHost)) hostChanged(host);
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

                /** The system overlay runs in its own process and reads the bot from here. */
                @JavascriptInterface
                public void setAssistantTarget(String json) {
                    runOnUiThread(() -> AssistantStore.writeTarget(VektorActivity.this, json, host));
                }

                @JavascriptInterface
                public String hosts() {
                    return HostStore.read(VektorActivity.this, builtInHost).toJson();
                }

                /** Every frame reaches this bridge, so only hosts the user added are accepted. */
                @JavascriptInterface
                public void switchHost(String origin) {
                    // Thrown here, the refusal reaches the calling script instead of crashing the app.
                    if (!HostStore.read(VektorActivity.this, builtInHost).hosts.contains(origin)) {
                        throw new IllegalArgumentException("not a known host: " + origin);
                    }
                    runOnUiThread(() -> showHost(origin));
                }

                @JavascriptInterface
                public void openHostPicker() {
                    openPicker(null);
                }

                /** Runs off the UI thread; a failure reaches the calling script. */
                @JavascriptInterface
                public void saveFile(String name, String base64) throws IOException {
                    saveToDownloads(name, Base64.decode(base64, Base64.DEFAULT));
                }
            }, "vektorAndroid");
            view.setWebViewClient(new WebViewClient() {
                @Override
                public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                    // Frames (e.g. Figma embeds) load whatever they like.
                    return request.isForMainFrame() && leaves(request.getUrl().toString());
                }

                // Each new document starts without the inset; before it shows, and once loaded.
                @Override
                public void onPageCommitVisible(WebView view, String url) {
                    publishSafeArea();
                }

                @Override
                public void onPageFinished(WebView view, String url) {
                    publishSafeArea();
                    // The overlay process has no WebView login of its own; sign-in and sign-out
                    // both end in a page load, so this keeps its copy current.
                    if (sameOrigin(url, host)) {
                        AssistantStore.writeCookie(VektorActivity.this, host, CookieManager.getInstance().getCookie(host));
                    }
                    view.evaluateJavascript(script, ignored -> {
                    });
                }

                // A host that is down or mistyped never loads the UI with its space selector, so
                // the app offers its own way out.
                @Override
                public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                    if (request.isForMainFrame()) openPicker(error.getDescription().toString());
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
            view.setDownloadListener((download, userAgent, disposition, mimeType, length) ->
                    download(download, userAgent, disposition, mimeType));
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
            getWindowManager().addView(view, params);
            view.loadUrl(host.equals(builtInHost) ? url : host);
            page = view;
            addInputProxy();
        });
    }

    /**
     * A 1 px panel above the page for {@link InputProxy}; touches pass through it, and it only
     * takes the focus (and with it the keys and the keyboard) while the host picker is open.
     */
    private void addInputProxy() {
        input = new InputProxy(this);
        WindowManager.LayoutParams params = new WindowManager.LayoutParams(
                WindowManager.LayoutParams.TYPE_APPLICATION_PANEL,
                WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE
                        | WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE
                        | WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN,
                PixelFormat.TRANSPARENT);
        params.token = getWindow().getDecorView().getWindowToken();
        params.gravity = Gravity.TOP | Gravity.START;
        params.width = 1;
        params.height = 1;
        params.softInputMode = WindowManager.LayoutParams.SOFT_INPUT_ADJUST_NOTHING;
        getWindowManager().addView(input, params);
    }

    /**
     * GPUI draws the host picker over the whole window: the page hides, and the input panel takes
     * the focus for the picker's keyboard. Closed, the page shows and has the focus again.
     */
    public void showHostPicker(boolean shown) {
        runOnUiThread(() -> {
            page.setVisibility(shown ? View.GONE : View.VISIBLE);
            WindowManager.LayoutParams params = (WindowManager.LayoutParams) input.getLayoutParams();
            if (shown) params.flags &= ~WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE;
            else params.flags |= WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE;
            getWindowManager().updateViewLayout(input, params);
            if (shown) input.requestFocus();
            else page.requestFocus();
        });
    }

    /** gpui-android: a GPUI text input gained focus. */
    public void gpuiShowKeyboard(int keyboardType, long session) {
        runOnUiThread(() -> input.show(keyboardType, session));
    }

    /** gpui-android: the focused text input went away. */
    public void gpuiHideKeyboard(long session) {
        runOnUiThread(() -> input.hide(session));
    }

    /** gpui-android: the text input dropped its composing text, so the keyboard must too. */
    public void gpuiResetComposition(long session) {
        runOnUiThread(() -> input.resetComposition(session));
    }

    /** Shows `origin`, a known host or one just added in the picker, and remembers it. */
    private void showHost(String origin) {
        HostStore.read(this, builtInHost).select(this, origin);
        host = origin;
        hostChanged(origin);
        page.loadUrl(origin);
    }

    /** The host picker's list, as `HostStore.toJson`. */
    public String hostList() {
        return HostStore.read(this, builtInHost).toJson();
    }

    /** The host picker chose `origin`, a known host; the one shown reloads. */
    public void chooseHost(String origin) {
        if (!HostStore.read(this, builtInHost).hosts.contains(origin)) {
            throw new IllegalArgumentException("not a known host: " + origin);
        }
        runOnUiThread(() -> {
            if (origin.equals(host)) page.reload();
            else showHost(origin);
        });
    }

    /**
     * The host picker's new host: switches to the host `address` names, or says why it cannot.
     * `https://` is assumed when no scheme is typed.
     */
    public String addHost(String address) {
        if (address.isEmpty()) return "Enter the host's address.";
        Uri uri = Uri.parse(address.contains("://") ? address : "https://" + address);
        String scheme = uri.getScheme();
        if (!"https".equals(scheme) && !"http".equals(scheme)) return "Use an http(s) address.";
        if (uri.getHost() == null || uri.getHost().isEmpty()) return "That is not a host address.";
        if ("http".equals(scheme) && !NetworkSecurityPolicy.getInstance().isCleartextTrafficPermitted()) {
            return "Only https hosts are supported.";
        }
        String origin = scheme + "://" + uri.getEncodedAuthority();
        runOnUiThread(() -> showHost(origin));
        return null;
    }

    /** The host picker removed `origin`, which is neither shown nor the built-in host. */
    public void removeHost(String origin) {
        HostStore store = HostStore.read(this, builtInHost);
        if (origin.equals(builtInHost)) throw new IllegalArgumentException("cannot remove the built-in host");
        store.remove(this, origin);
    }

    /** `scheme://host[:port]` of `url`. */
    static String originOf(String url) {
        Uri uri = Uri.parse(url);
        return uri.getScheme() + "://" + uri.getEncodedAuthority();
    }

    private static boolean sameOrigin(String url, String origin) {
        return originOf(url).equals(origin);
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

    /**
     * The page runs under the status and navigation bars to the screen's edges, but Android's
     * WebView reports `env(safe-area-inset-*)` as 0 there; the page keeps clear of the bars with
     * these instead (`--safe-area-top` and `--safe-area-bottom` in tokens.css).
     */
    private void updateSafeArea(int top, int bottom) {
        if (pageSafeTop == top && pageSafeBottom == bottom) return;
        pageSafeTop = top;
        pageSafeBottom = bottom;
        publishSafeArea();
    }

    private void publishSafeArea() {
        if (page == null) return;
        float density = getResources().getDisplayMetrics().density;
        page.evaluateJavascript(
                "document.documentElement.style.setProperty('--safe-area-top', '" + pageSafeTop / density + "px');"
                        + "document.documentElement.style.setProperty('--safe-area-bottom', '" + pageSafeBottom / density + "px')",
                null);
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
        runOnUiThread(() -> {
            page.loadUrl(url);
        });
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

    /** Asks Android to make Vektor the default assistant, showing the system's consent dialog. */
    public void requestAssistantRole() {
        runOnUiThread(() -> {
            RoleManager roles = getSystemService(RoleManager.class);
            if (roles == null) {
                publishAssistantStatus();
                return;
            }
            if (roles.isRoleHeld(RoleManager.ROLE_ASSISTANT)) {
                publishAssistantStatus();
                return;
            }
            try {
                startActivityForResult(
                        roles.createRequestRoleIntent(RoleManager.ROLE_ASSISTANT),
                        REQUEST_ASSISTANT_ROLE);
            } catch (Exception error) {
                publishAssistantStatus();
            }
        });
    }

    /** Sends the page the current default-assistant role state. */
    public void refreshAssistantStatus() {
        runOnUiThread(this::publishAssistantStatus);
    }

    /**
     * Recognises one utterance offline for a text field; progress and the result arrive as
     * `recognition` events. The caller holds the microphone permission.
     */
    public void startListening() {
        runOnUiThread(() -> {
            if (!granted(Manifest.permission.RECORD_AUDIO)) {
                pendingListen = true;
                requestPermissions(new String[] {Manifest.permission.RECORD_AUDIO}, REQUEST_MICROPHONE);
                return;
            }
            voice.setAudio(true);
            voice.listen();
        });
    }

    /** Ends the utterance early; the recognizer still delivers what it heard. */
    public void stopListening() {
        runOnUiThread(() -> pendingListen = false);
        voice.stopListening();
    }

    private void publishRecognition(String state, String text) {
        if ("transcript".equals(state) || "empty".equals(state) || "error".equals(state)) {
            voice.setAudio(false);
        }
        JSONObject event = assistantJson("recognition");
        put(event, "state", state);
        if (text != null) put(event, "text", text);
        dispatchAssistant(event);
    }

    /**
     * Opens the system assistant overlay (`AssistantSession`). Asking the system with
     * `ACTION_ASSIST` routes through the assistant role, so the overlay opens in its own process
     * like the assistant gesture does.
     */
    private void showAssistantOverlay() {
        RoleManager roles = getSystemService(RoleManager.class);
        if (roles == null || !roles.isRoleHeld(RoleManager.ROLE_ASSISTANT)) return;
        // The assistant service runs in its own process; ask it to show the overlay there.
        startService(new Intent(this, VektorInteractionService.class)
                .setAction(VektorInteractionService.ACTION_SHOW));
    }

    private static String assistantSource(Intent intent) {
        if (intent == null || intent.getAction() == null) return null;
        if (Intent.ACTION_ASSIST.equals(intent.getAction())) return "assist";
        if (ACTION_VOICE_COMMAND.equals(intent.getAction())) return "voiceCommand";
        return null;
    }

    private void publishAssistantStatus() {
        RoleManager roles = getSystemService(RoleManager.class);
        boolean available = roles != null && roles.isRoleAvailable(RoleManager.ROLE_ASSISTANT);
        boolean held = roles != null && roles.isRoleHeld(RoleManager.ROLE_ASSISTANT);
        JSONObject event = assistantJson("status");
        put(event, "available", available);
        put(event, "held", held);
        dispatchAssistant(event);
    }

    private static JSONObject assistantJson(String type) {
        JSONObject json = new JSONObject();
        put(json, "type", type);
        return json;
    }

    private static void put(JSONObject json, String key, Object value) {
        try {
            json.put(key, value);
        } catch (JSONException ignored) {
            // Fixed primitive values cannot fail to encode.
        }
    }

    private static void dispatchAssistant(JSONObject event) {
        VektorActivity activity = instance;
        if (activity != null) activity.runOnUiThread(() -> assistant(event.toString()));
    }

    /** Saves a file the page offers for download to the device's Downloads folder. */
    private void download(String url, String userAgent, String disposition, String mimeType) {
        // DownloadManager cannot read blob: and data: URLs; Vektor's own exports use `saveFile`.
        if (!URLUtil.isNetworkUrl(url)) {
            Toast.makeText(this, "The app cannot save this file yet.", Toast.LENGTH_LONG).show();
            return;
        }
        // Images are served `inline`, and `guessFileName` only reads the name of an `attachment`.
        String name = URLUtil.guessFileName(
                url, disposition.replaceFirst("(?i)^\\s*inline", "attachment"), mimeType);
        getSystemService(DownloadManager.class).enqueue(new DownloadManager.Request(Uri.parse(url))
                .addRequestHeader("Cookie", CookieManager.getInstance().getCookie(url))
                .addRequestHeader("User-Agent", userAgent)
                .setMimeType(mimeType)
                .setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
                .setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, name));
        Toast.makeText(this, "Downloading " + name, Toast.LENGTH_SHORT).show();
    }

    /** Saves a file the page made itself, e.g. a canvas or spreadsheet export. */
    private void saveToDownloads(String name, byte[] data) throws IOException {
        ContentResolver resolver = getContentResolver();
        ContentValues values = new ContentValues();
        values.put(MediaStore.Downloads.DISPLAY_NAME, name);
        // Other apps see the file once it is complete.
        values.put(MediaStore.Downloads.IS_PENDING, 1);
        Uri file = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
        if (file == null) throw new IOException("cannot create " + name + " in Downloads");
        try (OutputStream out = resolver.openOutputStream(file)) {
            out.write(data);
        }
        ContentValues complete = new ContentValues();
        complete.put(MediaStore.Downloads.IS_PENDING, 0);
        resolver.update(file, complete, null, null);
        runOnUiThread(() ->
                Toast.makeText(this, "Saved " + name + " to Downloads", Toast.LENGTH_SHORT).show());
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
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == REQUEST_ASSISTANT_ROLE) publishAssistantStatus();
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
            boolean microphone = granted(Manifest.permission.RECORD_AUDIO);
            settleMicrophoneRequest(microphone);
            if (pendingListen) {
                pendingListen = false;
                if (microphone) startListening();
                else publishRecognition("error", "Microphone permission denied.");
            }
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
        if (assistantSource(intent) != null) showAssistantOverlay();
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
        voice.destroy();
        instance = null;
        // The panel must not outlive the window it is attached to.
        if (page != null) getWindowManager().removeViewImmediate(page);
        if (input != null) getWindowManager().removeViewImmediate(input);
        super.onDestroy();
    }
}
