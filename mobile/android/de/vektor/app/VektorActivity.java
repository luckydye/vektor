package de.vektor.app;

import android.Manifest;
import android.app.NativeActivity;
import android.app.role.RoleManager;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.PixelFormat;
import android.media.AudioAttributes;
import android.media.AudioDeviceInfo;
import android.media.AudioFocusRequest;
import android.media.AudioManager;
import android.os.Build;
import android.os.Bundle;
import android.speech.tts.TextToSpeech;
import android.speech.tts.UtteranceProgressListener;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.WindowManager;
import android.webkit.JavascriptInterface;
import android.webkit.PermissionRequest;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import org.json.JSONException;
import org.json.JSONObject;

import java.util.ArrayDeque;
import java.util.HashSet;
import java.util.Locale;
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

    /** Assistant state changes for the page, as JSON: invocation, role status, speaking. */
    static native void assistant(String json);

    private static final int REQUEST_LOCATION = 1001;
    private static final int REQUEST_BACKGROUND_LOCATION = 1002;
    private static final int REQUEST_MICROPHONE = 1003;
    private static final int REQUEST_ASSISTANT_ROLE = 1004;
    private static final String ACTION_VOICE_COMMAND = "android.intent.action.VOICE_COMMAND";

    private static VektorActivity instance;

    private WebView page;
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
    /** Assistant intent that arrived before the page was ready to receive it. */
    private String pendingAssistantSource;
    private boolean pageReady;
    /** Whether audio is routed for an active assistant turn, and whether it reached Bluetooth. */
    private boolean assistantAudioActive;
    private AudioManager audioManager;
    private AudioFocusRequest audioFocusRequest;
    private TextToSpeech speech;
    private boolean speechReady;
    private String pendingSpeech;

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
        audioManager = (AudioManager) getSystemService(Context.AUDIO_SERVICE);
        String source = assistantSource(getIntent());
        if (source != null) {
            pendingAssistantSource = source;
            // Consume the launch intent so restoring the activity does not invoke the assistant again.
            setIntent(new Intent(Intent.ACTION_MAIN));
        }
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
            pageReady = false;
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
                    view.evaluateJavascript(script, ignored -> {
                        pageReady = true;
                        deliverPendingAssistant();
                    });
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
            // Moves the panel up so the focused field stays above the keyboard.
            params.softInputMode = WindowManager.LayoutParams.SOFT_INPUT_ADJUST_PAN;
            getWindowManager().addView(view, params);
            view.loadUrl(url);
            page = view;
        });
    }

    /** Places the page at `x`, `y` with the given size, in physical pixels. */
    public void placePage(int x, int y, int width, int height) {
        runOnUiThread(() -> {
            WindowManager.LayoutParams params = (WindowManager.LayoutParams) page.getLayoutParams();
            if (params.x == x && params.y == y && params.width == width && params.height == height) {
                return;
            }
            params.x = x;
            params.y = y;
            params.width = width;
            params.height = height;
            getWindowManager().updateViewLayout(page, params);
        });
    }

    public void loadPage(String url) {
        runOnUiThread(() -> {
            pageReady = false;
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

    /** Routes microphone capture and spoken replies to a connected Bluetooth headset when possible. */
    public void setAssistantAudio(boolean active) {
        runOnUiThread(() -> {
            if (active == assistantAudioActive) return;
            if (active) startAssistantAudio();
            else stopAssistantAudio();
        });
    }

    /** Speaks `text` through the system TTS engine, replacing anything already being said. */
    public void speak(String text) {
        runOnUiThread(() -> {
            if (text == null || text.trim().isEmpty()) {
                publishSpeaking(false);
                return;
            }
            if (speech == null) {
                pendingSpeech = text;
                speech = new TextToSpeech(this, status -> runOnUiThread(() -> {
                    if (isDestroyed()) return;
                    speechReady = status == TextToSpeech.SUCCESS;
                    if (!speechReady) {
                        if (speech != null) speech.shutdown();
                        speech = null;
                        pendingSpeech = null;
                        publishSpeaking(false);
                        return;
                    }
                    speech.setAudioAttributes(speechAttributes());
                    speech.setOnUtteranceProgressListener(new UtteranceProgressListener() {
                        @Override
                        public void onStart(String utteranceId) {
                            publishSpeaking(true);
                        }

                        @Override
                        public void onDone(String utteranceId) {
                            publishSpeaking(false);
                        }

                        @Override
                        public void onError(String utteranceId) {
                            publishSpeaking(false);
                        }

                        @Override
                        public void onError(String utteranceId, int errorCode) {
                            publishSpeaking(false);
                        }

                        @Override
                        public void onStop(String utteranceId, boolean interrupted) {
                            publishSpeaking(false);
                        }
                    });
                    int language = speech.setLanguage(Locale.getDefault());
                    if (language == TextToSpeech.LANG_MISSING_DATA
                            || language == TextToSpeech.LANG_NOT_SUPPORTED) {
                        speech.setLanguage(Locale.ENGLISH);
                    }
                    String queued = pendingSpeech;
                    pendingSpeech = null;
                    if (queued != null) speakNow(queued);
                }));
                return;
            }
            if (!speechReady) {
                pendingSpeech = text;
                return;
            }
            speakNow(text);
        });
    }

    public void stopSpeaking() {
        runOnUiThread(() -> {
            pendingSpeech = null;
            if (speech != null && speechReady) speech.stop();
            publishSpeaking(false);
        });
    }

    private void speakNow(String text) {
        if (speech == null || !speechReady) return;
        int result = speech.speak(
                text, TextToSpeech.QUEUE_FLUSH, null, "vektor-assistant");
        if (result == TextToSpeech.ERROR) publishSpeaking(false);
    }

    private static AudioAttributes speechAttributes() {
        return new AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_ASSISTANT)
                .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                .build();
    }

    private void startAssistantAudio() {
        if (audioManager == null) return;
        try {
            audioManager.setMode(AudioManager.MODE_IN_COMMUNICATION);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                for (AudioDeviceInfo device : audioManager.getAvailableCommunicationDevices()) {
                    if (device.getType() == AudioDeviceInfo.TYPE_BLUETOOTH_SCO) {
                        audioManager.setCommunicationDevice(device);
                        break;
                    }
                }
            } else if (audioManager.isBluetoothScoAvailableOffCall()) {
                // API 30 has no setCommunicationDevice; Bluetooth SCO is the communication route.
                audioManager.startBluetoothSco();
                audioManager.setBluetoothScoOn(true);
            }
            if (audioFocusRequest == null) {
                audioFocusRequest = new AudioFocusRequest.Builder(
                                AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK)
                        .setAudioAttributes(speechAttributes())
                        .build();
            }
            audioManager.requestAudioFocus(audioFocusRequest);
            assistantAudioActive = true;
        } catch (Exception error) {
            stopAssistantAudio();
        }
    }

    private void stopAssistantAudio() {
        assistantAudioActive = false;
        if (audioManager == null) return;
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                audioManager.clearCommunicationDevice();
            } else {
                audioManager.setBluetoothScoOn(false);
                audioManager.stopBluetoothSco();
            }
            if (audioFocusRequest != null) audioManager.abandonAudioFocusRequest(audioFocusRequest);
            audioManager.setMode(AudioManager.MODE_NORMAL);
        } catch (Exception ignored) {
            // The audio manager is already tearing down with the activity.
        }
    }

    private static String assistantSource(Intent intent) {
        if (intent == null || intent.getAction() == null) return null;
        if (Intent.ACTION_ASSIST.equals(intent.getAction())) return "assist";
        if (ACTION_VOICE_COMMAND.equals(intent.getAction())) return "voiceCommand";
        return null;
    }

    /** Delivers an assistant launch to the page once its bridge has been installed. */
    private void deliverPendingAssistant() {
        String source = pendingAssistantSource;
        if (source == null) return;
        pendingAssistantSource = null;
        JSONObject event = assistantJson("invoked");
        put(event, "source", source);
        dispatchAssistant(event);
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

    private void publishSpeaking(boolean speaking) {
        JSONObject event = assistantJson("speaking");
        put(event, "speaking", speaking);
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
        String source = assistantSource(intent);
        if (source != null) {
            if (pageReady) {
                pendingAssistantSource = source;
                deliverPendingAssistant();
            } else {
                pendingAssistantSource = source;
            }
        }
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
        pendingSpeech = null;
        if (speech != null) {
            speech.stop();
            speech.shutdown();
            speech = null;
            speechReady = false;
        }
        stopAssistantAudio();
        instance = null;
        // The panel must not outlive the window it is attached to.
        if (page != null) getWindowManager().removeViewImmediate(page);
        super.onDestroy();
    }
}
