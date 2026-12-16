package de.vektor.app;

import android.Manifest;
import android.app.assist.AssistContent;
import android.app.assist.AssistStructure;
import android.graphics.Bitmap;
import android.util.Base64;
import android.util.Log;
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

import org.json.JSONArray;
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

    /** Plays the overlay's dismiss animation and hides it. */
    static native void nativeEndSession(long id);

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
    /** The bot ended the conversation (e.g. after "bye"): close the overlay once it has spoken. */
    private boolean endAfterSpeech;
    /** The full prompt of the request in flight, so a premature end of speech can be corrected. */
    private String promptText;
    private boolean hadReply;
    private boolean bargeInListening;
    /** The reply finished while a barge candidate was still being verified. */
    private boolean endTurnPending;
    private String dictationText = "";
    /** Unfinalized recognized words for the current utterance; replaces the last partial. */
    private String partialText = "";
    /** Speech recognized while the bot is still thinking, before the reply audio starts. */
    private String thinkingPartial = "";
    private boolean listenScheduled;
    private Runnable pendingSubmit;
    private Runnable pendingStop;
    private String pendingStopText;
    /** Earlier exchanges shown above the current turn. Each entry is { transcript, reply }. */
    private final java.util.ArrayDeque<String[]> history = new java.util.ArrayDeque<>();

    /** How long a pause after a finalized chunk must last before the prompt is sent. */
    private static final long DICTATION_PAUSE_MS = 1800;
    /** How many completed exchanges stay visible in the overlay. */
    private static final int HISTORY_LIMIT = 2;

    /** Moves the current bubbles into the history before a new prompt replaces them. */
    private void rememberTurn() {
        String spoken = transcript == null ? "" : transcript.trim();
        String answer = reply == null ? "" : reply.trim();
        if (spoken.isEmpty() && answer.isEmpty()) return;
        if (!history.isEmpty()) {
            String[] last = history.peekLast();
            if (last[0].equals(spoken) && last[1].equals(answer)) return;
        }
        history.addLast(new String[] {spoken, answer});
        while (history.size() > HISTORY_LIMIT) history.removeFirst();
    }

    private void cancelPendingSubmit() {
        if (pendingSubmit != null) {
            main.removeCallbacks(pendingSubmit);
            pendingSubmit = null;
        }
    }

    private void scheduleSubmit(long delay) {
        cancelPendingSubmit();
        Runnable submit = () -> {
            pendingSubmit = null;
            submitDictation();
        };
        pendingSubmit = submit;
        main.postDelayed(submit, delay);
    }

    private void appendDictation(String text) {
        if (text == null) return;
        String trimmed = text.trim();
        if (trimmed.isEmpty()) return;
        partialText = "";
        dictationText = dictationText.isEmpty() ? trimmed : dictationText + " " + trimmed;
        transcript = dictationText;
        update("listening");
        scheduleSubmit(DICTATION_PAUSE_MS);
    }

    private void submitDictation() {
        String pending = partialText.trim();
        partialText = "";
        String committed = dictationText.trim();
        dictationText = "";
        String text = committed.isEmpty()
                ? pending
                : (pending.isEmpty() ? committed : committed + " " + pending);
        if (text.isEmpty()) return;
        if (isStopCommand(text)) {
            transcript = "";
            update("listening");
            voice.setAudio(true);
            voice.listen();
            return;
        }
        transcript = text;
        ask(turn, text);
    }

    /** Keeps the microphone listening after a finalized chunk for continuous dictation. */
    private void continueListening() {
        voice.setAudio(true);
        if (listenScheduled) return;
        listenScheduled = true;
        main.postDelayed(() -> {
            listenScheduled = false;
            if (active && "listening".equals(phase)) voice.listen();
        }, 300);
    }

    private static final java.util.Set<String> STOP_COMMANDS = java.util.Set.of(
            "stop", "stop it", "stop now", "stop please", "please stop", "stop talking",
            "stop that", "shut up", "be quiet", "quiet", "cancel", "cancel that", "abort",
            "halt", "hold on", "wait", "stopp", "stopp bitte", "hoer auf", "hör auf",
            "aufhören", "abbrechen", "genug", "ruhe", "sei still", "halt die klappe");

    private static boolean isStopCommand(String text) {
        if (text == null) return false;
        String cleaned = text.toLowerCase(java.util.Locale.ROOT)
                .replaceAll("[^\\p{L}\\s]", " ")
                .replaceAll("\\s+", " ")
                .trim();
        return !cleaned.isEmpty() && cleaned.length() <= 30 && STOP_COMMANDS.contains(cleaned);
    }

    private void cancelPendingStop() {
        if (pendingStop != null) {
            main.removeCallbacks(pendingStop);
            pendingStop = null;
        }
        pendingStopText = null;
    }

    /** Schedules the interruption briefly so "stop the timer" is not mistaken for "stop". */
    private void maybeStopCommand(String text) {
        if (!isStopCommand(text)) {
            if (pendingStopText != null) cancelPendingStop();
            return;
        }
        if (pendingStopText != null) return;
        pendingStopText = text;
        Runnable pending = () -> {
            pendingStop = null;
            pendingStopText = null;
            if (active && ("thinking".equals(phase) || "speaking".equals(phase))) interruptTurn();
        };
        pendingStop = pending;
        main.postDelayed(pending, 180);
    }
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
                // Someone speaking during the pause delays the submit until the pause returns;
                // reschedule instead of only cancelling so speech without a final transcript
                // can never strand the accumulated words.
                if (active && "listening".equals(phase) && level > 0.55f && pendingSubmit != null) {
                    scheduleSubmit(DICTATION_PAUSE_MS);
                }
            }

            @Override
            public void bargeIn(String text) {
                if (!active) return;
                if (text != null && !text.trim().isEmpty()) {
                    Log.i("vektor-barge", "recognised barge -> interrupt: " + text);
                    endTurnPending = false;
                    interruptFromBarge(text);
                } else if (endTurnPending) {
                    // Verification found only noise after the reply had finished: now move on.
                    endTurnPending = false;
                    finishEndTurn();
                }
            }
        });
        nativeStart(id, new Host(getContext(), this));
        voice.warmPlayback();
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
        history.clear();
        nativeResumed(id);
        start();
    }

    @Override
    public void onHandleAssist(Bundle state, AssistStructure structure, AssistContent content) {
        super.onHandleAssist(state, structure, content);
        screenText = assistText(structure, content);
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
        endAfterSpeech = false;
        endTurnPending = false;
        cancelPendingStop();
        cancelPendingSubmit();
        voice.stopBargeIn();
        bargeInListening = false;
        dictationText = "";
        partialText = "";
        thinkingPartial = "";
        history.clear();
        transcript = "";
        reply = "";
        message = "";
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
        if (!transcript.trim().isEmpty() || !reply.trim().isEmpty()) rememberTurn();
        int current = ++turn;
        transcript = "";
        reply = "";
        message = "";
        replyDone = false;
        speaking = false;
        endAfterSpeech = false;
        endTurnPending = false;
        dictationText = "";
        partialText = "";
        thinkingPartial = "";
        cancelPendingSubmit();
        promptText = null;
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
        if (!active) return;
        // During playback the echo-cancelled barge monitor owns the microphone; any leftover
        // callback from the pre-reply listening session is ignored.
        if ("speaking".equals(phase)) return;
        int current = turn;
        // While the bot is still working, the microphone stays open so speech can replace the
        // request before (or while) the reply is being produced.
        boolean correcting = "thinking".equals(phase) && promptText != null;
        if (!correcting && !isActive(current, "starting", "listening", "transcribing")) return;
        switch (state) {
            case "recording":
                if (!correcting) update("listening");
                return;
            case "partial":
                if (correcting) {
                    maybeStopCommand(text);
                    if (pendingStopText == null && !text.isEmpty()) {
                        // Remember what the user is saying, but keep the sent prompt visible
                        // instead of replacing its bubble with the unfinished transcript.
                        thinkingPartial = text;
                    }
                } else {
                    cancelPendingSubmit();
                    reply = "";
                    partialText = text;
                    transcript = dictationText.isEmpty() ? text : dictationText + " " + text;
                    update("listening");
                }
                return;
            case "transcribing":
                if (!correcting) update("transcribing");
                return;
            case "transcript":
                if (correcting && isStopCommand(text)) {
                    cancelPendingStop();
                    interruptTurn();
                    return;
                }
                cancelPendingStop();
                if (correcting) {
                    // Speech while the bot is still working starts a fresh request rather than
                    // re-sending the previous prompt with the new words appended (which would
                    // duplicate the earlier text in the chat).
                    thinkingPartial = "";
                    interruptFromBarge(text);
                } else if (dictationText.isEmpty() && partialText.isEmpty() && isStopCommand(text)) {
                    // Bare "stop" only ends the turn; nothing is sent as a new request.
                    transcript = "";
                    update("listening");
                    continueListening();
                } else {
                    appendDictation(text);
                    continueListening();
                }
                return;
            case "empty":
                if (correcting) {
                    // Keep the microphone open while the bot thinks: an empty/no-match
                    // result must not end listening, or speech during thinking is ignored.
                    thinkingPartial = "";
                    if (!listenScheduled) {
                        listenScheduled = true;
                        main.postDelayed(() -> {
                            listenScheduled = false;
                            if (active && current == turn && "thinking".equals(phase)) voice.listen();
                        }, 350);
                    }
                    return;
                }
                if (pendingSubmit != null || !dictationText.isEmpty()) {
                    if (pendingSubmit == null) scheduleSubmit(DICTATION_PAUSE_MS);
                    return;
                }
                // Silence or no match is not an error: listen again after a short pause so the
                // recognizer settles instead of spinning in a tight restart loop.
                update("listening");
                main.postDelayed(() -> {
                    if (active && current == turn) listenForNext();
                }, 300);
                return;
            default:
                // ERROR_CLIENT (5) and ERROR_RECOGNIZER_BUSY (8) while restarting: the previous
                // recognizer session is still settling. Retry listening instead of failing.
                if (text != null
                        && (text.contains("(error 5)") || text.contains("(error 8)"))
                        && (correcting || isActive(current, "starting", "listening", "transcribing"))) {
                    if (!correcting) update("listening");
                    voice.resetRecognizer();
                    main.postDelayed(() -> {
                        if (!active || current != turn) return;
                        if (correcting && !"thinking".equals(phase)) return;
                        if (!correcting && !"listening".equals(phase)) return;
                        voice.listen();
                    }, 500);
                    return;
                }
                fail(current, text);
        }
    }

    /**
     * Recognized speech (barge-in over a reply, or speech while the bot is thinking) cancels the
     * running turn and becomes the start of a new prompt. The previous prompt is not re-sent, so
     * earlier sentences are never duplicated in the conversation.
     */
    private void interruptFromBarge(String text) {
        rememberTurn();
        cancelPendingStop();
        cancelPrompt();
        replyDone = false;
        speaking = false;
        endAfterSpeech = false;
        endTurnPending = false;
        promptText = null;
        hadReply = false;
        bargeInListening = false;
        partialText = "";
        thinkingPartial = "";
        cancelPendingSubmit();
        voice.stopSpeaking();
        voice.stopBargeIn();
        voice.setAudio(true);
        ++turn;
        reply = "";
        message = "";
        String trimmed = text == null ? "" : text.trim();
        if (trimmed.isEmpty() || isStopCommand(trimmed)) {
            // A bare "stop" ends the turn without starting a new request.
            dictationText = "";
            transcript = "";
            update("listening");
            voice.listen();
            return;
        }
        dictationText = trimmed;
        transcript = trimmed;
        update("listening");
        scheduleSubmit(1000);
        voice.listen();
    }

    /**
     * The reply became ready while the user was already speaking a new request: drop the reply
     * (don't play it), keep the active microphone session alive and let the new request finish
     * with the words already recognized so far.
     */
    private void interruptFromThinkingSpeech(String spoken) {
        rememberTurn();
        cancelPendingStop();
        cancelPrompt();
        replyDone = false;
        speaking = false;
        endAfterSpeech = false;
        endTurnPending = false;
        promptText = null;
        hadReply = false;
        bargeInListening = false;
        thinkingPartial = "";
        cancelPendingSubmit();
        voice.stopSpeaking();
        voice.stopBargeIn();
        voice.setAudio(true);
        ++turn;
        reply = "";
        message = "";
        if (isStopCommand(spoken)) {
            dictationText = "";
            partialText = "";
            transcript = "";
            update("listening");
            return;
        }
        dictationText = "";
        partialText = spoken;
        transcript = spoken;
        update("listening");
        scheduleSubmit(1000);
        // Keep the currently active recognizer session; it is still hearing this utterance.
    }

    /** Cancels the running turn (e.g. a stop command) and listens again. */
    private void interruptTurn() {
        rememberTurn();
        cancelPendingStop();
        cancelPrompt();
        replyDone = false;
        speaking = false;
        endAfterSpeech = false;
        endTurnPending = false;
        promptText = null;
        hadReply = false;
        bargeInListening = false;
        cancelPendingSubmit();
        voice.stopSpeaking();
        dictationText = "";
        partialText = "";
        thinkingPartial = "";
        transcript = "";
        reply = "";
        message = "";
        ++turn;
        update("listening");
        voice.stopBargeIn();
        voice.cancelListening();
        voice.setAudio(true);
        voice.listen();
    }

    private void ask(int current, String text) {
        AssistantStore.Target target = AssistantStore.readTarget(getContext());
        cancelPendingStop();
        cancelPendingSubmit();
        dictationText = "";
        partialText = "";
        thinkingPartial = "";
        endTurnPending = false;
        hadReply = false;
        bargeInListening = false;
        promptText = text;
        reply = "";
        replyDone = false;
        speaking = false;
        endAfterSpeech = false;
        update("thinking");
        cancelPrompt();
        // Keep listening while the bot works so more speech can still extend the prompt.
        voice.setAudio(true);
        voice.listen();
        client = new AssistantClient();
        client.prompt(target.host, AssistantStore.readCookie(getContext(), target.host), target, text,
                voice.language(), screenText, screenImage,
                new AssistantClient.Callback() {
                    @Override
                    public void reply(String sofar) {
                        if (current != turn) return;
                        hadReply = true;
                        reply = sofar;
                        update("thinking");
                    }

                    @Override
                    public void endSession() {
                        if (current != turn) return;
                        endAfterSpeech = true;
                    }

                    @Override
                    public void audio(byte[] wav) {
                        if (current != turn) return;
                        if (!thinkingPartial.isEmpty() && "thinking".equals(phase)) {
                            // The user is already speaking while the bot was thinking: do not
                            // start playing this answer, keep their words as the new request.
                            String spoken = thinkingPartial;
                            interruptFromThinkingSpeech(spoken);
                            return;
                        }
                        speaking = true;
                        if (!bargeInListening) {
                            // First clip: leave the call route (Bluetooth SCO) so the reply plays
                            // over media, then listen for the user interrupting by speaking.
                            voice.cancelListening();
                            voice.setAudio(false);
                            voice.play(wav);
                            update("speaking");
                            bargeInListening = true;
                            Log.i("vektor-barge", "starting barge-in monitor");
                            voice.startBargeIn();
                        } else {
                            // Later phrases just queue.
                            voice.play(wav);
                            update("speaking");
                        }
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
        // Errors are hands-free dead ends: show the message briefly, then close the overlay.
        main.postDelayed(() -> {
            if (active && current == turn && "error".equals(phase)) nativeEndSession(id);
        }, 2000);
    }

    /**
     * The reply has been spoken. The conversation stays open: the microphone listens for the next
     * question while the last reply remains on screen, until the overlay is dismissed.
     */
    private void endTurn() {
        // If the user is already speaking over the end of the reply, wait for the barge
        // verification result instead of cancelling it: otherwise the interrupting words are
        // lost exactly when the reply happens to finish during capture.
        if (voice.bargePending()) {
            endTurnPending = true;
            return;
        }
        finishEndTurn();
    }

    private void finishEndTurn() {
        voice.stopBargeIn();
        replyDone = false;
        if ("error".equals(phase)) return;
        if (endAfterSpeech) {
            endAfterSpeech = false;
            voice.setAudio(false);
            update("done");
            nativeEndSession(id);
            return;
        }
        if (!active) {
            voice.setAudio(false);
            update("done");
            return;
        }
        // Still in communication mode: keep it, so the next listen starts without a route switch.
        listenForNext();
    }

    /** Opens the microphone for the next question, keeping the last reply on screen. */
    private void listenForNext() {
        turn++;
        cancelPendingStop();
        cancelPendingSubmit();
        voice.stopBargeIn();
        bargeInListening = false;
        endTurnPending = false;
        dictationText = "";
        partialText = "";
        thinkingPartial = "";
        promptText = null;
        // Move the finished exchange into the history so it stays on screen while listening.
        rememberTurn();
        transcript = "";
        reply = "";
        message = "";
        replyDone = false;
        speaking = false;
        endAfterSpeech = false;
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
            JSONArray past = new JSONArray();
            for (String[] entry : history) {
                past.put(new JSONObject()
                        .put("transcript", entry[0])
                        .put("reply", entry[1]));
            }
            JSONObject state = new JSONObject()
                    .put("phase", phase)
                    .put("bot", bot)
                    .put("transcript", transcript)
                    .put("reply", reply)
                    .put("message", message)
                    .put("history", past);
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
