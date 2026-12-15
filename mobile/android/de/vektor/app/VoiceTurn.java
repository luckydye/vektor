package de.vektor.app;

import android.content.Context;
import android.content.Intent;
import android.media.AudioAttributes;
import android.media.AudioDeviceInfo;
import android.media.AudioFocusRequest;
import android.media.AudioManager;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.speech.RecognitionListener;
import android.speech.RecognitionSupport;
import android.speech.RecognitionSupportCallback;
import android.speech.RecognizerIntent;
import android.speech.SpeechRecognizer;
import android.speech.tts.TextToSpeech;
import android.speech.tts.UtteranceProgressListener;

import java.util.ArrayList;
import java.util.List;
import java.util.Locale;

/**
 * The voice half of an assistant turn, shared by the in-app assistant (`VektorActivity`) and the
 * system overlay (`AssistantSession`): offline speech recognition, spoken replies and the audio
 * route (a Bluetooth headset when one is connected). Every call runs on the main thread, and so
 * does every {@link Listener} callback.
 */
final class VoiceTurn {
    interface Listener {
        /** `state` is `recording`, `partial`, `transcribing`, `transcript`, `empty` or `error`. */
        void recognition(String state, String text);

        void speaking(boolean speaking);
    }

    private final Context context;
    private final Listener listener;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final AudioManager audioManager;
    private AudioFocusRequest audioFocusRequest;
    private boolean audioActive;
    /** One recognizer for the owner's lifetime: destroying one while another starts drops the
     * shared service connection. A new turn cancels whatever the last one was doing. */
    private SpeechRecognizer recognizer;
    /** Counts listen requests, so a support check answered after a newer turn is dropped. */
    private int listenRequest;
    private TextToSpeech speech;
    private boolean speechReady;
    /** Utterances waiting for the engine to finish starting. */
    private final ArrayList<String> pendingSpeech = new ArrayList<>();
    /** Utterances handed to the engine and not yet finished; speaking ends when it reaches 0. */
    private int queued;
    private int nextUtterance;
    private boolean destroyed;

    VoiceTurn(Context context, Listener listener) {
        this.context = context;
        this.listener = listener;
        this.audioManager = (AudioManager) context.getSystemService(Context.AUDIO_SERVICE);
    }

    /**
     * Recognises one utterance with the on-device recognizer, so dictation works offline and
     * audio never leaves the phone. The caller holds the microphone permission.
     */
    void listen() {
        main.post(() -> {
            if (destroyed) return;
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S
                    || !SpeechRecognizer.isOnDeviceRecognitionAvailable(context)) {
                listener.recognition("error", "On-device speech recognition is not available on this phone.");
                return;
            }
            if (recognizer == null) recognizer = SpeechRecognizer.createOnDeviceSpeechRecognizer(context);
            recognizer.cancel();
            int request = ++listenRequest;
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
                listenIn(Locale.getDefault().toLanguageTag());
                return;
            }
            // Offline packs exist per language tag, which rarely matches the phone's locale exactly
            // (e.g. `en-DE`): pick the closest one the recognizer has.
            recognizer.checkRecognitionSupport(recognizerIntent(Locale.getDefault().toLanguageTag()),
                    context.getMainExecutor(), new RecognitionSupportCallback() {
                        @Override
                        public void onSupportResult(RecognitionSupport support) {
                            if (request != listenRequest || recognizer == null) return;
                            String installed = closestLanguage(support.getInstalledOnDeviceLanguages());
                            if (installed != null) {
                                listenIn(installed);
                                return;
                            }
                            String available = closestLanguage(support.getSupportedOnDeviceLanguages());
                            if (available == null) {
                                listener.recognition("error", "No offline speech model exists for "
                                        + Locale.getDefault().getDisplayLanguage() + ".");
                                return;
                            }
                            downloadModel(available);
                        }

                        @Override
                        public void onError(int error) {
                            if (request != listenRequest) return;
                            listener.recognition("error",
                                    "Speech recognition is unavailable (error " + error + ").");
                        }
                    });
        });
    }

    /** Ends the utterance early; the recognizer still delivers what it heard. */
    void stopListening() {
        main.post(() -> {
            if (recognizer != null) recognizer.stopListening();
        });
    }

    /** Drops the current utterance without a result. */
    void cancelListening() {
        main.post(() -> {
            listenRequest++;
            if (recognizer != null) recognizer.cancel();
        });
    }

    /** Starts the TTS engine ahead of the first utterance, which then plays without its start-up delay. */
    void warmUp() {
        main.post(() -> {
            if (!destroyed) startEngine();
        });
    }

    /** Speaks `text` through the system TTS engine, replacing anything already being said. */
    void speak(String text) {
        main.post(() -> {
            if (destroyed) return;
            pendingSpeech.clear();
            if (speech != null && speechReady) speech.stop();
            queued = 0;
            if (text == null || text.trim().isEmpty()) {
                listener.speaking(false);
                return;
            }
            say(text);
        });
    }

    /**
     * Speaks `text` after whatever is queued, so a reply can be read out sentence by sentence as
     * it streams in. Speaking ends (`speaking(false)`) once the queue runs dry.
     */
    void enqueue(String text) {
        main.post(() -> {
            if (destroyed || text == null || text.trim().isEmpty()) return;
            say(text);
        });
    }

    void stopSpeaking() {
        main.post(() -> {
            pendingSpeech.clear();
            queued = 0;
            if (speech != null && speechReady) speech.stop();
            listener.speaking(false);
        });
    }

    private void startEngine() {
        if (speech == null) {
            speech = new TextToSpeech(context, status -> main.post(() -> startedSpeech(status)));
        }
    }

    private void say(String text) {
        startEngine();
        if (!speechReady) {
            pendingSpeech.add(text);
            return;
        }
        speakNow(text);
    }

    /** Routes microphone capture and spoken replies to a connected Bluetooth headset when possible. */
    void setAudio(boolean active) {
        main.post(() -> {
            if (active == audioActive || destroyed) return;
            if (active) startAudio();
            else stopAudio();
        });
    }

    /** Releases everything; the owner is going away. Runs synchronously on the main thread. */
    void destroy() {
        destroyed = true;
        pendingSpeech.clear();
        if (speech != null) {
            speech.stop();
            speech.shutdown();
            speech = null;
            speechReady = false;
        }
        if (recognizer != null) {
            recognizer.destroy();
            recognizer = null;
        }
        stopAudio();
    }

    private void startedSpeech(int status) {
        if (destroyed || speech == null) return;
        speechReady = status == TextToSpeech.SUCCESS;
        if (!speechReady) {
            speech.shutdown();
            speech = null;
            pendingSpeech.clear();
            listener.speaking(false);
            return;
        }
        speech.setAudioAttributes(speechAttributes());
        speech.setOnUtteranceProgressListener(new UtteranceProgressListener() {
            @Override
            public void onStart(String utteranceId) {
                main.post(() -> listener.speaking(true));
            }

            @Override
            public void onDone(String utteranceId) {
                main.post(VoiceTurn.this::finishedUtterance);
            }

            @Override
            public void onError(String utteranceId) {
                main.post(VoiceTurn.this::finishedUtterance);
            }

            @Override
            public void onError(String utteranceId, int errorCode) {
                main.post(VoiceTurn.this::finishedUtterance);
            }

            // `stop()` (a flush or `stopSpeaking`) already reset the queue and said so.
            @Override
            public void onStop(String utteranceId, boolean interrupted) {}
        });
        int language = speech.setLanguage(Locale.getDefault());
        if (language == TextToSpeech.LANG_MISSING_DATA || language == TextToSpeech.LANG_NOT_SUPPORTED) {
            speech.setLanguage(Locale.ENGLISH);
        }
        ArrayList<String> waiting = new ArrayList<>(pendingSpeech);
        pendingSpeech.clear();
        for (String text : waiting) speakNow(text);
    }

    private void finishedUtterance() {
        if (queued == 0) return;
        queued--;
        if (queued == 0) listener.speaking(false);
    }

    private void speakNow(String text) {
        if (speech == null || !speechReady) return;
        int result = speech.speak(
                text, TextToSpeech.QUEUE_ADD, null, "vektor-assistant-" + nextUtterance++);
        if (result == TextToSpeech.ERROR) {
            if (queued == 0) listener.speaking(false);
            return;
        }
        queued++;
    }

    /** The tag in `languages` closest to the phone's locale: exact, else the same language. */
    private static String closestLanguage(List<String> languages) {
        Locale wanted = Locale.getDefault();
        String sameLanguage = null;
        for (String tag : languages) {
            Locale candidate = Locale.forLanguageTag(tag);
            if (candidate.equals(wanted)) return tag;
            if (sameLanguage == null && candidate.getLanguage().equals(wanted.getLanguage())) {
                sameLanguage = tag;
            }
        }
        return sameLanguage;
    }

    private void downloadModel(String language) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU && recognizer != null) {
            recognizer.triggerModelDownload(recognizerIntent(language));
        }
        listener.recognition("error", "The offline speech model for "
                + Locale.forLanguageTag(language).getDisplayName()
                + " is downloading. Try again in a moment.");
    }

    private void listenIn(String language) {
        int request = listenRequest;
        recognizer.setRecognitionListener(new RecognitionListener() {
            @Override
            public void onReadyForSpeech(Bundle params) {
                if (request == listenRequest) listener.recognition("recording", null);
            }

            @Override
            public void onEndOfSpeech() {
                if (request == listenRequest) listener.recognition("transcribing", null);
            }

            @Override
            public void onResults(Bundle results) {
                if (request != listenRequest) return;
                ArrayList<String> matches =
                        results.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION);
                String text = matches == null || matches.isEmpty() ? "" : matches.get(0).trim();
                listener.recognition(text.isEmpty() ? "empty" : "transcript", text);
            }

            @Override
            public void onError(int error) {
                if (request != listenRequest) return;
                if (error == SpeechRecognizer.ERROR_NO_MATCH
                        || error == SpeechRecognizer.ERROR_SPEECH_TIMEOUT) {
                    listener.recognition("empty", null);
                    return;
                }
                if (error == SpeechRecognizer.ERROR_LANGUAGE_NOT_SUPPORTED
                        || error == SpeechRecognizer.ERROR_LANGUAGE_UNAVAILABLE) {
                    downloadModel(language);
                    return;
                }
                listener.recognition("error", "Speech recognition failed (error " + error + ").");
            }

            @Override public void onBeginningOfSpeech() {}
            @Override public void onRmsChanged(float rms) {}
            @Override public void onBufferReceived(byte[] buffer) {}
            @Override
            public void onPartialResults(Bundle partialResults) {
                if (request != listenRequest) return;
                ArrayList<String> matches =
                        partialResults.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION);
                String text = matches == null || matches.isEmpty() ? "" : matches.get(0).trim();
                if (!text.isEmpty()) listener.recognition("partial", text);
            }
            @Override public void onEvent(int eventType, Bundle params) {}
        });
        recognizer.startListening(recognizerIntent(language));
    }

    private static Intent recognizerIntent(String language) {
        Intent intent = new Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH);
        intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM);
        intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE, language);
        intent.putExtra(RecognizerIntent.EXTRA_PREFER_OFFLINE, true);
        // The words so far, while the user is still speaking.
        intent.putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true);
        return intent;
    }

    private static AudioAttributes speechAttributes() {
        return new AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_ASSISTANT)
                .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                .build();
    }

    private void startAudio() {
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
            audioActive = true;
        } catch (Exception error) {
            stopAudio();
        }
    }

    private void stopAudio() {
        audioActive = false;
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
            // The audio manager is already tearing down with its owner.
        }
    }
}
