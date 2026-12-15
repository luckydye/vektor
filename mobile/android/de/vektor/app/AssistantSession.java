package de.vektor.app;

import android.Manifest;
import android.app.assist.AssistContent;
import android.app.assist.AssistStructure;
import android.graphics.Bitmap;
import android.util.Base64;
import android.content.Context;
import android.content.ContextWrapper;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.graphics.PixelFormat;
import android.graphics.drawable.ColorDrawable;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.view.SurfaceHolder;
import android.view.SurfaceView;
import android.view.View;
import android.view.Window;
import android.view.WindowInsets;
import android.view.WindowManager;
import android.widget.FrameLayout;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;

/**
 * The system assistant overlay: what holding the power button shows over whatever app is open.
 * One turn per showing — listen offline, send the words to the chosen bot, show and speak the
 * reply. GPUI draws the sheet (`overlay.rs`) into a `SurfaceView`; this class runs the turn and
 * hands GPUI the surface and the turn's state.
 *
 * Runs in the `:assistant` process, apart from the app, with its own GPUI (one per process).
 */
final class AssistantSession extends android.service.voice.VoiceInteractionSession {
    static {
        System.loadLibrary("vektor_mobile");
    }

    /** Starts GPUI for this process (idempotent) and registers `host` as window `id`. */
    static native void nativeStart(long id, Object host);

    static native void nativeSurfaceCreated(long id, Object surface, float scale);

    static native void nativeSurfaceDestroyed(long id);

    static native void nativeResumed(long id);

    static native void nativePaused(long id);

    static native void nativeHostDestroyed(long id);

    /** The turn's state for the sheet, as JSON (see `overlay.rs`). */
    static native void nativeState(long id, String json);

    /** A `MotionEvent`, pointer by pointer, in surface pixels. */
    static native void nativeTouch(int action, int actionIndex, int[] ids, float[] xs, float[] ys);

    /** The navigation bar height in logical pixels; the sheet keeps its controls above it. */
    static native void nativeBottomInset(long id, float bottom);

    /** Microphone loudness (0..1) while listening, for the sheet's live wave. */
    static native void nativeLevel(long id, float level);

    private static long nextId = 1;

    private final long id = nextId++;
    /** The prompt in flight; one client per request, as a cancelled one stays cancelled. */
    private AssistantClient client;
    private VoiceTurn voice;
    /** Bumped per showing, so callbacks of an earlier turn are dropped. */
    private int turn;
    private String phase = "idle";
    private String transcript = "";
    private String reply = "";
    private String message = "";
    private String bot = "";
    /** The reply has finished streaming. */
    private boolean replyDone;
    /** The last clip the server voiced is still playing. */
    private boolean speaking;
    /** The overlay is on screen; turns continue listening for the next question until hidden. */
    private boolean active;
    /** What is on screen behind the overlay, for the bot's `read_screen` tool. */
    private String screenText;
    private byte[] screenImage;
    private final Handler main = new Handler(Looper.getMainLooper());

    AssistantSession(Context context) {
        super(context);
    }

    @Override
    public void onCreate() {
        super.onCreate();
        voice = new VoiceTurn(getContext(), new VoiceTurn.Listener() {
            @Override
            public void recognition(String state, String text) {
                heard(state, text);
            }

            @Override
            public void speaking(boolean speaking) {
                spoke(speaking);
            }

            @Override
            public void level(float level) {
                nativeLevel(id, level);
            }
        });
        nativeStart(id, new Host(getContext(), this));
    }

    @Override
    public View onCreateContentView() {
        Context context = getContext();
        FrameLayout root = new FrameLayout(context);
        // One transparent surface over the whole screen: GPUI draws the pill and the caption, and
        // the app (or lock screen) underneath shows through everywhere else. Every touch goes to
        // GPUI, which dismisses on a tap outside its controls.
        SurfaceView sheet = new SurfaceView(context);
        float density = context.getResources().getDisplayMetrics().density;
        sheet.setLayoutParams(new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));
        sheet.setZOrderOnTop(true);
        sheet.getHolder().setFormat(PixelFormat.TRANSLUCENT);
        sheet.setOnTouchListener((view, event) -> {
            int count = event.getPointerCount();
            int[] ids = new int[count];
            float[] xs = new float[count];
            float[] ys = new float[count];
            for (int index = 0; index < count; index++) {
                ids[index] = event.getPointerId(index);
                xs[index] = event.getX(index);
                ys[index] = event.getY(index);
            }
            nativeTouch(event.getActionMasked(), event.getActionIndex(), ids, xs, ys);
            return true;
        });
        sheet.getHolder().addCallback(new SurfaceHolder.Callback() {
            @Override
            public void surfaceCreated(SurfaceHolder holder) {
                nativeSurfaceCreated(id, holder.getSurface(), density);
            }

            @Override
            public void surfaceChanged(SurfaceHolder holder, int format, int width, int height) {
                nativeSurfaceCreated(id, holder.getSurface(), density);
            }

            @Override
            public void surfaceDestroyed(SurfaceHolder holder) {
                nativeSurfaceDestroyed(id);
            }
        });
        // Edge to edge, under transparent system bars; GPUI keeps clear of them with the insets.
        Window window = getWindow().getWindow();
        window.setDecorFitsSystemWindows(false);
        // The voice session's theme asks for translucent bars, which the system backs with its own
        // dark scrim whatever their colour; draw the bars' (transparent) backgrounds instead.
        window.clearFlags(WindowManager.LayoutParams.FLAG_TRANSLUCENT_NAVIGATION
                | WindowManager.LayoutParams.FLAG_TRANSLUCENT_STATUS);
        window.addFlags(WindowManager.LayoutParams.FLAG_DRAWS_SYSTEM_BAR_BACKGROUNDS);
        window.setNavigationBarColor(Color.TRANSPARENT);
        // Android otherwise lays a grey scrim behind the gesture handle.
        window.setNavigationBarContrastEnforced(false);
        window.setStatusBarColor(Color.TRANSPARENT);
        window.setBackgroundDrawable(new ColorDrawable(Color.TRANSPARENT));
        // The surface covers the navigation bar too, so shadows/backdrops behind the pill are
        // not cut off there; GPUI gets the inset and keeps its controls above the gesture handle.
        root.setOnClickListener(view -> hide());
        root.setOnApplyWindowInsetsListener((view, insets) -> {
            int bottom = insets.getInsets(WindowInsets.Type.navigationBars()).bottom;
            nativeBottomInset(id, bottom / density);
            return insets;
        });
        root.addView(sheet);
        return root;
    }

    @Override
    public void onShow(Bundle args, int showFlags) {
        super.onShow(args, showFlags);
        active = true;
        nativeResumed(id);
        start();
    }

    @Override
    public void onHandleAssist(Bundle state, AssistStructure structure, AssistContent content) {
        super.onHandleAssist(state, structure, content);
        screenText = assistText(structure, content);
        // A screenshot, if Android sends one, follows in `onHandleScreenshot`.
        screenImage = null;
    }

    @Override
    public void onHandleScreenshot(Bitmap screenshot) {
        super.onHandleScreenshot(screenshot);
        if (screenshot == null) return;
        try {
            ByteArrayOutputStream jpeg = new ByteArrayOutputStream();
            screenshot.compress(Bitmap.CompressFormat.JPEG, 80, jpeg);
            screenImage = jpeg.toByteArray();
        } catch (Exception error) {
            screenImage = null;
        }
    }

    @Override
    public void onHide() {
        active = false;
        turn++;
        screenText = null;
        screenImage = null;
        cancelPrompt();
        voice.cancelListening();
        voice.stopSpeaking();
        voice.setAudio(false);
        nativePaused(id);
        super.onHide();
    }

    @Override
    public void onDestroy() {
        voice.destroy();
        nativeHostDestroyed(id);
        super.onDestroy();
    }

    private void start() {
        int current = ++turn;
        transcript = "";
        reply = "";
        message = "";
        replyDone = false;
        speaking = false;
        AssistantStore.Target target = AssistantStore.readTarget(getContext());
        if (target == null) {
            fail(current, "Choose the assistant's bot in Vektor under your profile, Mobile App.");
            return;
        }
        bot = target.title;
        if (getContext().checkSelfPermission(Manifest.permission.RECORD_AUDIO)
                != PackageManager.PERMISSION_GRANTED) {
            fail(current, "Open Vektor once and allow the microphone.");
            return;
        }
        voice.setAudio(true);
        update("starting");
        voice.listen();
    }

    private void heard(String state, String text) {
        int current = turn;
        if (!isActive(current, "starting", "listening", "transcribing")) return;
        switch (state) {
            case "recording":
                update("listening");
                return;
            case "partial":
                transcript = text;
                update("listening");
                return;
            case "transcribing":
                update("transcribing");
                return;
            case "transcript":
                transcript = text;
                // Listening is done: leave the communication route so the reply plays through the
                // media stream at the phone's media volume.
                voice.setAudio(false);
                ask(current, text);
                return;
            case "empty":
                fail(current, "Nothing was recognised.");
                return;
            default:
                fail(current, text);
        }
    }

    private void ask(int current, String text) {
        AssistantStore.Target target = AssistantStore.readTarget(getContext());
        reply = "";
        replyDone = false;
        speaking = false;
        update("thinking");
        cancelPrompt();
        client = new AssistantClient();
        client.prompt(target.host, AssistantStore.readCookie(getContext(), target.host), target, text,
                voice.language(), screenText, screenImage,
                new AssistantClient.Callback() {
                    @Override
                    public void reply(String sofar) {
                        if (current != turn) return;
                        reply = sofar;
                        update("thinking");
                    }

                    @Override
                    public void audio(byte[] wav) {
                        if (current != turn) return;
                        voice.play(wav);
                        update("speaking");
                    }

                    @Override
                    public void done(String full) {
                        if (current != turn) return;
                        reply = full;
                        replyDone = true;
                        // The server voices the whole reply before ending; the last clip may still
                        // be playing, and `spoke` ends the turn once it runs out.
                        if (!speaking) endTurn();
                    }

                    @Override
                    public void error(String failure) {
                        fail(current, failure);
                    }
                });
    }

    /** The visible text of the app behind the overlay, from the assist structure and content. */
    private static String assistText(AssistStructure structure, AssistContent content) {
        StringBuilder text = new StringBuilder();
        if (structure != null) {
            if (structure.getActivityComponent() != null) {
                text.append("App: ").append(structure.getActivityComponent().getPackageName()).append('\n');
            }
            for (int w = 0; w < structure.getWindowNodeCount(); w++) {
                appendView(text, structure.getWindowNodeAt(w).getRootViewNode());
            }
        }
        if (content != null && content.getWebUri() != null) {
            text.append("Page: ").append(content.getWebUri()).append('\n');
        }
        String joined = text.toString().replaceAll("\n+", "\n").trim();
        return joined.isEmpty() ? null : joined.length() > 8000 ? joined.substring(0, 8000) : joined;
    }

    private static void appendView(StringBuilder out, AssistStructure.ViewNode view) {
        if (view == null) return;
        CharSequence label = view.getText();
        if (label == null || label.length() == 0) label = view.getContentDescription();
        if (label != null && label.length() > 0) {
            String line = label.toString().trim();
            if (!line.isEmpty()) out.append(line).append('\n');
        }
        for (int i = 0; i < view.getChildCount(); i++) appendView(out, view.getChildAt(i));
    }

    private void cancelPrompt() {
        if (client == null) return;
        client.cancel();
        client = null;
    }

    private void spoke(boolean playing) {
        speaking = playing;
        if (!playing && replyDone) endTurn();
    }

    private void fail(int current, String failure) {
        if (current != turn) return;
        message = failure;
        update("error");
        voice.errorTone();
    }

    /**
     * The reply has been spoken. The conversation stays open: the microphone listens for the next
     * question while the last reply remains on screen, until the overlay is dismissed.
     */
    private void endTurn() {
        voice.setAudio(false);
        if ("error".equals(phase)) return;
        if (!active) {
            update("done");
            return;
        }
        turn++;
        transcript = "";
        message = "";
        replyDone = false;
        speaking = false;
        voice.setAudio(true);
        update("listening");
        voice.listen();
    }

    private boolean isActive(int current, String... phases) {
        if (current != turn) return false;
        for (String candidate : phases) {
            if (candidate.equals(phase)) return true;
        }
        return false;
    }

    private void update(String next) {
        phase = next;
        // Like the system assistant: the screen stays on while listening, thinking or speaking,
        // and times out as usual once the answer is there.
        Window window = getWindow().getWindow();
        if ("done".equals(phase) || "error".equals(phase) || "idle".equals(phase)) {
            window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        } else {
            window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        }
        try {
            JSONObject state = new JSONObject()
                    .put("phase", phase)
                    .put("bot", bot)
                    .put("transcript", transcript)
                    .put("reply", reply)
                    .put("message", message);
            nativeState(id, state.toString());
        } catch (JSONException error) {
            throw new IllegalStateException(error);
        }
    }

    /**
     * What GPUI calls on its host, by name, where it expects an Activity: the context for system
     * services and assets, the window for insets, and the keyboard hooks (the sheet has no text
     * fields, so those do nothing).
     */
    static final class Host extends ContextWrapper {
        private final AssistantSession session;

        Host(Context base, AssistantSession session) {
            super(base);
            this.session = session;
        }

        public Window getWindow() {
            return session.getWindow().getWindow();
        }

        /** GPUI's `cx.hide()`: the close button and taps outside the controls. */
        public boolean moveTaskToBack(boolean nonRoot) {
            main.post(session::hide);
            return true;
        }

        /** The sheet's mic button: a new turn. Called from GPUI's render thread. */
        public void listenAgain() {
            main.post(() -> {
                session.voice.cancelListening();
                session.voice.stopSpeaking();
                session.cancelPrompt();
                session.start();
            });
        }

        private final Handler main = new Handler(Looper.getMainLooper());

        public boolean gpuiOpenUrl(String url) {
            return false;
        }

        public void gpuiShowKeyboard(int inputType, long windowId) {}

        public void gpuiHideKeyboard(long windowId) {}

        public void gpuiResetComposition(long windowId) {}
    }
}
