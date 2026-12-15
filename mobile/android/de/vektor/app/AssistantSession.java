package de.vektor.app;

import android.Manifest;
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

    /** The server the app was built against. */
    static native String nativeBaseUrl();

    /** A `MotionEvent`, pointer by pointer, in surface pixels. */
    static native void nativeTouch(int action, int actionIndex, int[] ids, float[] xs, float[] ys);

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
    /** How much of `reply` has gone to the voice queue. */
    private int spokenUpTo;
    /** The reply has finished streaming. */
    private boolean replyDone;
    /** Sentences are queued or being spoken. */
    private boolean speechPending;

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
        });
        nativeStart(id, new Host(getContext(), this));
        // The engine takes a moment to start; have it ready by the time the first sentence is.
        voice.warmUp();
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
        window.setNavigationBarColor(Color.TRANSPARENT);
        // Android otherwise lays a grey scrim behind the gesture handle.
        window.setNavigationBarContrastEnforced(false);
        window.setStatusBarColor(Color.TRANSPARENT);
        window.setBackgroundDrawable(new ColorDrawable(Color.TRANSPARENT));
        // The surface stops above the navigation bar, so the pill keeps clear of the gesture
        // handle (GPUI cannot read this window's insets itself). Taps below it close the overlay.
        root.setOnClickListener(view -> hide());
        root.setOnApplyWindowInsetsListener((view, insets) -> {
            FrameLayout.LayoutParams params = (FrameLayout.LayoutParams) sheet.getLayoutParams();
            params.bottomMargin = insets.getInsets(WindowInsets.Type.navigationBars()).bottom;
            sheet.setLayoutParams(params);
            return insets;
        });
        root.addView(sheet);
        return root;
    }

    @Override
    public void onShow(Bundle args, int showFlags) {
        super.onShow(args, showFlags);
        nativeResumed(id);
        start();
    }

    @Override
    public void onHide() {
        turn++;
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
        spokenUpTo = 0;
        replyDone = false;
        speechPending = false;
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
        update("thinking");
        cancelPrompt();
        client = new AssistantClient();
        client.prompt(nativeBaseUrl(), AssistantStore.readCookie(getContext()), target, text,
                new AssistantClient.Callback() {
                    @Override
                    public void reply(String sofar) {
                        if (current != turn) return;
                        reply = sofar;
                        speakSentences(false);
                        update(spokenUpTo > 0 ? "speaking" : "thinking");
                    }

                    @Override
                    public void done(String full) {
                        if (current != turn) return;
                        reply = full;
                        replyDone = true;
                        speakSentences(true);
                        // Nothing (left) to say ends the turn; otherwise the voice queue running
                        // dry does (`spoke`).
                        if (speechPending) update("speaking");
                        else endTurn();
                    }

                    @Override
                    public void error(String failure) {
                        fail(current, failure);
                    }
                });
    }

    private void cancelPrompt() {
        if (client == null) return;
        client.cancel();
        client = null;
    }

    private void spoke(boolean speaking) {
        if (speaking) return;
        speechPending = false;
        if ("error".equals(phase)) endTurn();
        // Between sentences the queue may run dry while the reply still streams in.
        else if ("speaking".equals(phase) && replyDone) endTurn();
    }

    /**
     * Reads the reply out as it streams: every sentence finished since the last call goes to the
     * voice queue, so speech starts after the first sentence rather than after the whole reply.
     * `complete` speaks the rest too.
     */
    private void speakSentences(boolean complete) {
        int end = complete ? reply.length() : sentenceEnd(reply, spokenUpTo);
        if (end <= spokenUpTo) return;
        String speech = speechText(reply.substring(spokenUpTo, end));
        spokenUpTo = end;
        if (speech.isEmpty()) return;
        speechPending = true;
        voice.enqueue(speech);
    }

    /**
     * Where the last complete sentence after `from` ends in `text` (or `from` when none has): at
     * `.`, `!`, `?` or a line break followed by whitespace, outside fenced code, and after enough
     * words that the voice does not stutter through fragments.
     */
    static int sentenceEnd(String text, int from) {
        int end = from;
        for (int index = from; index < text.length() - 1; index++) {
            char current = text.charAt(index);
            boolean stop = current == '\n'
                    || ((current == '.' || current == '!' || current == '?')
                            && Character.isWhitespace(text.charAt(index + 1)));
            if (!stop || index + 1 - from < MIN_UTTERANCE) continue;
            if (insideCodeFence(text, index)) continue;
            end = index + 1;
            from = end;
        }
        return end;
    }

    private static final int MIN_UTTERANCE = 24;

    private static boolean insideCodeFence(String text, int index) {
        int fences = 0;
        for (int at = text.indexOf("```"); at != -1 && at < index; at = text.indexOf("```", at + 3)) {
            fences++;
        }
        return fences % 2 == 1;
    }

    private void fail(int current, String failure) {
        if (current != turn) return;
        message = failure;
        update("error");
        voice.setAudio(true);
        voice.speak(failure);
    }

    /** The turn is over; the sheet stays up with the reply until dismissed. */
    private void endTurn() {
        voice.setAudio(false);
        if (!"error".equals(phase)) update("done");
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

    /** Readable text for TTS, stripped of Markdown syntax and fenced code (as `androidAssistant.ts`). */
    static String speechText(String markdown) {
        return markdown
                .replaceAll("```[\\s\\S]*?```", " ")
                .replaceAll("`([^`]*)`", "$1")
                .replaceAll("!\\[[^\\]]*\\]\\([^)]*\\)", " ")
                .replaceAll("\\[([^\\]]+)\\]\\([^)]*\\)", "$1")
                .replaceAll("(?m)^\\s{0,3}(#{1,6}|>|[-*+]|\\d+\\.)\\s+", "")
                .replaceAll("[*_~]", "")
                .replaceAll("\\s+", " ")
                .trim();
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
