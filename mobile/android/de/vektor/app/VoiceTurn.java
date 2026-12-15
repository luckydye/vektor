package de.vektor.app;

import android.content.Context;
import android.content.Intent;
import android.media.AudioAttributes;
import android.media.AudioDeviceInfo;
import android.media.AudioFocusRequest;
import android.media.AudioFormat;
import android.media.AudioTrack;
import android.media.ToneGenerator;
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

import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * The phone's voice: offline speech recognition (the overlay's turns and the app's dictation,
 * `VektorActivity`), playback of the replies the server voices, and the audio route (a Bluetooth
 * headset when one is connected). Every {@link Listener} callback runs on the main thread.
 */
final class VoiceTurn {
    interface Listener {
        /** `state` is `recording`, `partial`, `transcribing`, `transcript`, `empty` or `error`. */
        void recognition(String state, String text);

        void speaking(boolean speaking);

        /** Microphone loudness while listening, from 0 (quiet) to 1 (loud). */
        void level(float level);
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

    /**
     * Plays `wav` (16-bit PCM, as the server voices replies) after whatever is still playing, so a
     * reply is heard phrase by phrase as it streams in. Speaking ends (`speaking(false)`) once the
     * last clip has played out.
     */
    void play(byte[] wav) {
        main.post(() -> {
            if (destroyed) return;
            Pcm pcm = Pcm.of(wav);
            if (track == null || track.getSampleRate() != pcm.sampleRate) {
                releaseTrack();
                track = new AudioTrack.Builder()
                        .setAudioAttributes(mediaAttributes())
                        .setAudioFormat(new AudioFormat.Builder()
                                .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                                .setSampleRate(pcm.sampleRate)
                                .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
                                .build())
                        .setTransferMode(AudioTrack.MODE_STREAM)
                        .build();
                framesWritten = 0;
                AudioTrack current = track;
                track.setPlaybackPositionUpdateListener(new AudioTrack.OnPlaybackPositionUpdateListener() {
                    @Override
                    public void onMarkerReached(AudioTrack reached) {
                        // A newer clip moved the marker on; only the last one ends speaking.
                        if (reached == track && reached.getNotificationMarkerPosition() == framesWritten) {
                            listener.speaking(false);
                        }
                    }

                    @Override
                    public void onPeriodicNotification(AudioTrack track) {}
                }, main);
                track.play();
                listener.speaking(true);
            } else if (track.getPlaybackHeadPosition() >= framesWritten) {
                listener.speaking(true);
            }
            framesWritten += pcm.samples.length / 2;
            track.setNotificationMarkerPosition(framesWritten);
            AudioTrack target = track;
            // A streaming track blocks while its buffer is full; clips keep their order on one thread.
            player.execute(() -> {
                if (target == track) target.write(pcm.samples, 0, pcm.samples.length);
            });
        });
    }

    /** Stops playback and drops whatever is queued. */
    void stopSpeaking() {
        main.post(() -> {
            releaseTrack();
            listener.speaking(false);
        });
    }

    /** A short tone for a failed turn, where a reply would have been heard. */
    void errorTone() {
        main.post(() -> {
            if (destroyed) return;
            ToneGenerator tone = new ToneGenerator(AudioManager.STREAM_MUSIC, 60);
            tone.startTone(ToneGenerator.TONE_PROP_NACK, 300);
            main.postDelayed(tone::release, 400);
        });
    }

    private final ExecutorService player = Executors.newSingleThreadExecutor();
    private volatile AudioTrack track;
    /** Frames handed to `track`; speaking has ended once its playback head reaches them. */
    private int framesWritten;

    private void releaseTrack() {
        if (track == null) return;
        AudioTrack released = track;
        track = null;
        // Releasing unblocks a write in progress; queued ones find another track current and skip.
        released.pause();
        released.flush();
        released.release();
    }

    /** The samples of a 16-bit mono WAV file and their rate. */
    private static final class Pcm {
        final int sampleRate;
        final byte[] samples;

        private Pcm(int sampleRate, byte[] samples) {
            this.sampleRate = sampleRate;
            this.samples = samples;
        }

        static Pcm of(byte[] wav) {
            ByteBuffer bytes = ByteBuffer.wrap(wav).order(ByteOrder.LITTLE_ENDIAN);
            if (wav.length < 12 || bytes.getInt(0) != 0x46464952 || bytes.getInt(8) != 0x45564157) {
                throw new IllegalArgumentException("Speech is not a WAV file");
            }
            int sampleRate = 0;
            for (int at = 12; at + 8 <= wav.length; ) {
                int id = bytes.getInt(at);
                int size = bytes.getInt(at + 4);
                if (id == 0x20746d66) { // "fmt "
                    if (bytes.getShort(at + 8) != 1 || bytes.getShort(at + 10) != 1 || bytes.getShort(at + 22) != 16) {
                        throw new IllegalArgumentException("Speech must be 16-bit mono PCM");
                    }
                    sampleRate = bytes.getInt(at + 12);
                } else if (id == 0x61746164) { // "data"
                    if (sampleRate == 0) throw new IllegalArgumentException("Speech WAV has no format");
                    int length = Math.min(size, wav.length - at - 8);
                    return new Pcm(sampleRate, Arrays.copyOfRange(wav, at + 8, at + 8 + length));
                }
                at += 8 + size + (size & 1);
            }
            throw new IllegalArgumentException("Speech WAV has no samples");
        }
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
        releaseTrack();
        player.shutdown();
        if (recognizer != null) {
            recognizer.destroy();
            recognizer = null;
        }
        stopAudio();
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

    /** The language tag the last utterance was recognised in; replies are spoken in it. */
    String language() {
        return language;
    }

    private String language;
    private float smoothedLevel;

    private void listenIn(String language) {
        this.language = language;
        smoothedLevel = 0f;
        listener.level(0f);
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
            @Override
            public void onRmsChanged(float rmsdB) {
                if (request != listenRequest) return;
                // The recognizer reports roughly -2..10 dB; map that to 0..1 and smooth it.
                float raw = Math.max(0f, Math.min(1f, (rmsdB + 2f) / 12f));
                float next = raw > smoothedLevel
                        ? smoothedLevel + (raw - smoothedLevel) * 0.6f
                        : smoothedLevel + (raw - smoothedLevel) * 0.18f;
                smoothedLevel = next;
                listener.level(next);
            }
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

    /** Playback and focus follow the phone's media volume, not the assistant or call route. */
    private static AudioAttributes mediaAttributes() {
        return new AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_MEDIA)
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
                        .setAudioAttributes(mediaAttributes())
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
