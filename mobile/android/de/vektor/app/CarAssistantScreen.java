package de.vektor.app;

import android.Manifest;
import android.content.Context;
import android.content.pm.PackageManager;
import android.media.AudioAttributes;
import android.media.AudioFocusRequest;
import android.media.AudioManager;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;

import androidx.annotation.NonNull;
import androidx.car.app.AppManager;
import androidx.car.app.CarContext;
import androidx.car.app.Screen;
import androidx.car.app.media.CarAudioRecord;
import androidx.car.app.model.Action;
import androidx.car.app.model.ActionStrip;
import androidx.car.app.model.CarColor;
import androidx.car.app.model.Header;
import androidx.car.app.model.MessageTemplate;
import androidx.car.app.model.Template;
import androidx.car.app.navigation.model.NavigationTemplate;
import androidx.lifecycle.DefaultLifecycleObserver;
import androidx.lifecycle.LifecycleOwner;

import java.io.IOException;
import java.util.Collections;
import java.util.Locale;
import java.util.Set;

/**
 * Android Auto screen for talking to the configured Vektor bot.
 *
 * Renders on a full-bleed pure-black {@link CarCanvasRenderer} surface via
 * {@link NavigationTemplate} so the background matches Android Auto's bottom nav bar seamlessly,
 * with a live audio-reactive orb, instant streaming text, and native {@link ActionStrip} controls.
 *
 * Uses {@link CarAudioRecord} (Car API 5+ on Android 13+) to capture from the vehicle's microphone
 * and pipes PCM into {@link VoiceTurn}'s on-device speech recognizer, falling back to the phone /
 * Bluetooth microphone when unavailable.
 */
final class CarAssistantScreen extends Screen implements DefaultLifecycleObserver {
    private static final String TAG = "vektor-auto";

    private static final Set<String> STOP_COMMANDS = Set.of(
            "stop", "stop it", "stop now", "stop please", "please stop", "stop talking",
            "cancel", "cancel that", "abort", "never mind", "nevermind",
            "stopp", "stopp bitte", "hör auf", "hoer auf", "abbrechen");

    private final Handler main = new Handler(Looper.getMainLooper());
    private final VoiceTurn voice;
    private final CarArtwork artwork = new CarArtwork();
    private final CarWebRenderer renderer;

    private AssistantClient client;
    private int turn;
    private String host;
    private String botTitle = "Vektor";
    private String phase = "idle";
    private String transcript = "";
    private String reply = "";
    private String toolStatus = "";
    private String errorMessage = "";
    private boolean replyDone;
    private boolean speaking;
    private boolean endAfterSpeech;
    private boolean carMicDisabled;
    private boolean active;

    CarAssistantScreen(@NonNull CarContext carContext) {
        super(carContext);
        getLifecycle().addObserver(this);
        this.renderer = new CarWebRenderer(carContext);
        carContext.getCarService(AppManager.class).setSurfaceCallback(renderer);
        this.voice = new VoiceTurn(carContext, new VoiceTurn.Listener() {
            @Override
            public void recognition(String state, String text) {
                onRecognition(state, text);
            }

            @Override
            public void speaking(boolean isSpeaking) {
                onSpeaking(isSpeaking);
            }

            @Override
            public void level(float level) {
                renderer.setLevel(level);
            }

            @Override
            public void bargeIn(String text) {
                // Car screen uses explicit Talk/Stop controls rather than open-mic barge.
            }
        });
        voice.warmPlayback();
    }

    @Override
    public void onStart(@NonNull LifecycleOwner owner) {
        active = true;
        syncCanvas();
        invalidate();
    }

    @Override
    public void onStop(@NonNull LifecycleOwner owner) {
        active = false;
        stopTurn();
    }

    @Override
    public void onDestroy(@NonNull LifecycleOwner owner) {
        active = false;
        cancelPrompt();
        voice.destroy();
        renderer.destroy();
        getCarContext().getCarService(AppManager.class).setSurfaceCallback(null);
    }

    @NonNull
    @Override
    public Template onGetTemplate() {
        AssistantStore.Target target = AssistantStore.readTarget(getCarContext());
        if (target == null) {
            return new MessageTemplate.Builder(
                    "Choose an assistant bot in Vektor on your phone under Profile → Mobile App.")
                    .setHeader(new Header.Builder()
                            .setStartHeaderAction(Action.APP_ICON)
                            .setTitle("Vektor")
                            .build())
                    .addAction(new Action.Builder()
                            .setTitle("Retry")
                            .setOnClickListener(this::invalidate)
                            .build())
                    .build();
        }
        host = target.host;
        botTitle = target.title;

        if (!hasMicPermission()) {
            return new MessageTemplate.Builder(
                    "Allow microphone access on your phone to talk to " + target.title + ".")
                    .setHeader(new Header.Builder()
                            .setStartHeaderAction(Action.APP_ICON)
                            .setTitle(target.title)
                            .build())
                    .addAction(new Action.Builder()
                            .setTitle("Allow Microphone")
                            .setBackgroundColor(CarColor.BLUE)
                            .setOnClickListener(this::requestMicPermission)
                            .build())
                    .build();
        }

        syncCanvas();

        ActionStrip.Builder strip = new ActionStrip.Builder();
        if ("idle".equals(phase) || "error".equals(phase)) {
            strip.addAction(new Action.Builder()
                    .setTitle("Talk")
                    .setIcon(artwork.micIcon())
                    .setFlags(Action.FLAG_PRIMARY)
                    .setBackgroundColor(CarColor.BLUE)
                    .setOnClickListener(this::startListening)
                    .build());
        } else {
            strip.addAction(new Action.Builder()
                    .setTitle("Stop")
                    .setIcon(artwork.stopIcon())
                    .setOnClickListener(this::stopTurn)
                    .build());
        }

        return new NavigationTemplate.Builder()
                .setActionStrip(strip.build())
                .build();
    }

    private boolean hasMicPermission() {
        return getCarContext().checkSelfPermission(Manifest.permission.RECORD_AUDIO)
                == PackageManager.PERMISSION_GRANTED;
    }

    private void requestMicPermission() {
        getCarContext().requestPermissions(
                Collections.singletonList(Manifest.permission.RECORD_AUDIO),
                (granted, rejected) -> main.post(this::invalidate));
    }

    private void startListening() {
        if (!active) return;
        AssistantStore.Target target = AssistantStore.readTarget(getCarContext());
        if (target == null || !hasMicPermission()) {
            invalidate();
            return;
        }
        host = target.host;
        botTitle = target.title;
        cancelPrompt();
        voice.cancelListening();
        voice.stopSpeaking();
        voice.setPlaybackFocus(false);

        ++turn;
        transcript = "";
        toolStatus = "";
        errorMessage = "";
        replyDone = false;
        speaking = false;
        endAfterSpeech = false;
        phase = "listening";
        syncCanvas();
        invalidate();

        if (canUseCarMic()) {
            voice.listenFromInput(new CarMicInput(getCarContext()));
        } else {
            voice.setAudio(true);
            voice.listen();
        }
    }

    private boolean canUseCarMic() {
        return !carMicDisabled
                && Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU
                && getCarContext().getCarAppApiLevel() >= 5;
    }

    private void stopTurn() {
        ++turn;
        cancelPrompt();
        voice.cancelListening();
        voice.stopSpeaking();
        voice.setAudio(false);
        voice.setPlaybackFocus(false);
        replyDone = false;
        speaking = false;
        endAfterSpeech = false;
        phase = "idle";
        syncCanvas();
        invalidate();
    }

    private void onRecognition(String state, String text) {
        if (!active) return;
        if (!"listening".equals(phase) && !"transcribing".equals(phase)) return;
        switch (state) {
            case "recording":
                phase = "listening";
                syncCanvas();
                return;
            case "partial":
                transcript = text == null ? "" : text;
                syncCanvas();
                return;
            case "transcribing":
                phase = "transcribing";
                syncCanvas();
                invalidate();
                return;
            case "transcript": {
                voice.setAudio(false);
                String spoken = text == null ? "" : text.trim();
                if (spoken.isEmpty() || isStopCommand(spoken)) {
                    stopTurn();
                    return;
                }
                transcript = spoken;
                ask(turn, spoken);
                return;
            }
            case "empty":
                // Silence ends the turn cleanly and returns audio focus to the car's media.
                stopTurn();
                return;
            default:
                if (canUseCarMic()
                        && text != null
                        && text.toLowerCase(Locale.ROOT).contains("car microphone")) {
                    Log.w(TAG, "CarAudioRecord unavailable, falling back to phone/BT mic: " + text);
                    carMicDisabled = true;
                    startListening();
                    return;
                }
                fail(turn, text != null ? text : "Speech recognition failed.");
        }
    }

    private void ask(int current, String text) {
        AssistantStore.Target target = AssistantStore.readTarget(getCarContext());
        if (target == null) {
            fail(current, "No assistant bot configured.");
            return;
        }
        host = target.host;
        botTitle = target.title;
        reply = "";
        toolStatus = "";
        errorMessage = "";
        replyDone = false;
        speaking = false;
        endAfterSpeech = false;
        phase = "thinking";
        syncCanvas();
        invalidate();

        cancelPrompt();
        client = new AssistantClient();
        client.prompt(
                target.host,
                AssistantStore.readCookie(getCarContext(), target.host),
                target,
                text,
                voice.language(),
                null,
                null,
                new AssistantClient.Callback() {
                    @Override
                    public void reply(String sofar) {
                        if (current != turn) return;
                        reply = sofar;
                        toolStatus = "";
                        syncCanvas();
                    }

                    @Override
                    public void tool(String name) {
                        if (current != turn) return;
                        toolStatus = name == null ? "" : name.replace('_', ' ');
                        syncCanvas();
                    }

                    @Override
                    public void endSession() {
                        if (current != turn) return;
                        endAfterSpeech = true;
                    }

                    @Override
                    public void audio(byte[] wav) {
                        if (current != turn) return;
                        if (!speaking) {
                            speaking = true;
                            voice.setAudio(false);
                            voice.setPlaybackFocus(true);
                            phase = "speaking";
                            syncCanvas();
                            invalidate();
                        }
                        voice.play(wav);
                    }

                    @Override
                    public void done(String full) {
                        if (current != turn) return;
                        reply = full;
                        replyDone = true;
                        syncCanvas();
                        if (!speaking) finishTurn(current);
                    }

                    @Override
                    public void error(String message) {
                        fail(current, message);
                    }
                });
    }

    private void onSpeaking(boolean isSpeaking) {
        speaking = isSpeaking;
        if (!isSpeaking && replyDone) {
            finishTurn(turn);
        }
    }

    private void finishTurn(int current) {
        if (current != turn) return;
        replyDone = false;
        voice.setPlaybackFocus(false);
        if (!active || endAfterSpeech) {
            endAfterSpeech = false;
            phase = "idle";
            syncCanvas();
            invalidate();
            return;
        }
        // Automatically listen for a follow-up; silence returns cleanly to idle.
        main.postDelayed(() -> {
            if (active && current == turn) startListening();
        }, 350);
    }

    private void fail(int current, String message) {
        if (current != turn) return;
        cancelPrompt();
        voice.cancelListening();
        voice.stopSpeaking();
        voice.setAudio(false);
        voice.setPlaybackFocus(false);
        errorMessage = message == null ? "Something went wrong." : message;
        phase = "error";
        voice.errorTone();
        syncCanvas();
        invalidate();
    }

    private void cancelPrompt() {
        if (client == null) return;
        client.cancel();
        client = null;
    }

    private void syncCanvas() {
        renderer.setState(host, botTitle, phase, transcript, reply, toolStatus, errorMessage);
    }

    private static boolean isStopCommand(String text) {
        String cleaned = text.toLowerCase(Locale.ROOT)
                .replaceAll("[^\\p{L}\\s]", " ")
                .replaceAll("\\s+", " ")
                .trim();
        return !cleaned.isEmpty() && cleaned.length() <= 30 && STOP_COMMANDS.contains(cleaned);
    }

    /** Adapts Android Auto's {@link CarAudioRecord} to {@link VoiceTurn.AudioInput}. */
    private static final class CarMicInput implements VoiceTurn.AudioInput {
        private final CarContext carContext;
        private final AudioManager audioManager;
        private CarAudioRecord record;
        private AudioFocusRequest focusRequest;

        CarMicInput(CarContext carContext) {
            this.carContext = carContext;
            this.audioManager = (AudioManager) carContext.getSystemService(Context.AUDIO_SERVICE);
        }

        @Override
        public int sampleRate() {
            return CarAudioRecord.AUDIO_CONTENT_SAMPLING_RATE;
        }

        @Override
        public int bufferSize() {
            return CarAudioRecord.AUDIO_CONTENT_BUFFER_SIZE;
        }

        @Override
        public void start() throws IOException {
            try {
                if (audioManager != null) {
                    focusRequest = new AudioFocusRequest.Builder(
                                    AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_EXCLUSIVE)
                            .setAudioAttributes(new AudioAttributes.Builder()
                                    .setUsage(AudioAttributes.USAGE_ASSISTANT)
                                    .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                                    .build())
                            .build();
                    audioManager.requestAudioFocus(focusRequest);
                }
                record = CarAudioRecord.create(carContext);
                record.startRecording();
            } catch (Exception error) {
                stop();
                throw new IOException("Could not open car microphone: " + error.getMessage(), error);
            }
        }

        @Override
        public int read(byte[] buffer, int offset, int length) throws IOException {
            CarAudioRecord active = record;
            if (active == null) return -1;
            try {
                return active.read(buffer, offset, length);
            } catch (Exception error) {
                throw new IOException("Car microphone read failed: " + error.getMessage(), error);
            }
        }

        @Override
        public void stop() {
            CarAudioRecord active = record;
            record = null;
            if (active != null) {
                try {
                    active.stopRecording();
                } catch (Exception ignored) {}
            }
            AudioFocusRequest focus = focusRequest;
            focusRequest = null;
            if (focus != null && audioManager != null) {
                try {
                    audioManager.abandonAudioFocusRequest(focus);
                } catch (Exception ignored) {}
            }
        }
    }
}
