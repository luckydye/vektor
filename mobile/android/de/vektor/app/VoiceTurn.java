package de.vektor.app;

import android.Manifest;
import android.content.Context;
import android.content.pm.PackageManager;
import android.content.Intent;
import android.media.AudioAttributes;
import android.media.AudioDeviceInfo;
import android.media.AudioFocusRequest;
import android.media.AudioFormat;
import android.media.AudioTrack;
import android.media.ToneGenerator;
import android.media.AudioManager;
import android.media.AudioRecord;
import android.media.MediaRecorder;
import android.media.audiofx.AcousticEchoCanceler;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;
import android.os.ParcelFileDescriptor;
import android.speech.RecognitionListener;
import android.speech.RecognitionSupport;
import android.speech.RecognitionSupportCallback;
import android.speech.RecognizerIntent;
import android.speech.SpeechRecognizer;

import java.io.FileOutputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.util.ArrayDeque;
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

        /**
         * Result of a barge verification: the recognised words, or null when the candidate
         * turned out to be noise (typing, a bump) and playback continues.
         */
        void bargeIn(String text);
    }

    /** External 16-bit mono PCM microphone source (e.g. Android Auto's CarAudioRecord). */
    interface AudioInput {
        int sampleRate();

        int bufferSize();

        void start() throws IOException;

        int read(byte[] buffer, int offset, int length) throws IOException;

        void stop();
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
    /** The on-device pack that worked last, so later turns skip the support round-trip. */
    private String installedLanguage;
    /** Whether the recognizer is in an active session that needs cancelling. */
    private boolean recognizing;
    private static final int PLAYBACK_RATE = 22050;
    private boolean bluetoothCommunication;
    private AudioDeviceInfo mediaOutput;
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
        listenWith(null);
    }

    /**
     * Recognises one utterance from an external 16-bit mono PCM source (such as Android Auto's
     * CarAudioRecord), piped into the on-device recognizer via {@code EXTRA_AUDIO_SOURCE}.
     * Falls back to {@link #listen()} on Android 12 or earlier where audio-source injection is
     * unavailable.
     */
    void listenFromInput(AudioInput input) {
        if (input == null || Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
            listen();
            return;
        }
        listenWith(input);
    }

    private void listenWith(AudioInput input) {
        main.post(() -> {
            if (destroyed || recognizing) return;
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S
                    || !SpeechRecognizer.isOnDeviceRecognitionAvailable(context)) {
                listener.recognition("error", "On-device speech recognition is not available on this phone.");
                return;
            }
            if (recognizer == null) recognizer = SpeechRecognizer.createOnDeviceSpeechRecognizer(context);
            // Always cancel first: a session left active (busy) otherwise makes every new
            // startListening fail with ERROR_RECOGNIZER_BUSY.
            recognizer.cancel();
            releaseExternalInput();
            recognizing = false;
            int request = ++listenRequest;
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
                listenIn(Locale.getDefault().toLanguageTag());
                return;
            }
            if (installedLanguage != null) {
                startRecognition(installedLanguage, input);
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
                                installedLanguage = installed;
                                startRecognition(installed, input);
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

    private void startRecognition(String lang, AudioInput input) {
        if (input == null) {
            listenIn(lang);
        } else {
            listenFromExternal(lang, input);
        }
    }

    /** Ends the utterance early; the recognizer still delivers what it heard. */
    void stopListening() {
        main.post(() -> {
            if (externalInputActive) {
                externalStopRequested = true;
                return;
            }
            if (recognizer != null) recognizer.stopListening();
        });
    }

    /** Drops the current utterance without a result. */
    void cancelListening() {
        main.post(() -> {
            listenRequest++;
            recognizing = false;
            releaseExternalInput();
            if (recognizer != null) recognizer.cancel();
        });
    }

    /** Pipes an external PCM microphone into the on-device recognizer with automatic endpointing. */
    private void listenFromExternal(String lang, AudioInput input) {
        releaseExternalInput();
        final int generation = ++externalGeneration;
        final int request = listenRequest;
        try {
            ParcelFileDescriptor[] pipe = ParcelFileDescriptor.createPipe();
            externalPipeRead = pipe[0];
            externalPipeWrite = pipe[1];
            externalInput = input;
            externalInputActive = true;
            externalStopRequested = false;
            externalPartial = "";

            Intent intent = recognizerIntent(lang);
            intent.putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE, pipe[0]);
            intent.putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE_CHANNEL_COUNT, 1);
            intent.putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE_ENCODING, AudioFormat.ENCODING_PCM_16BIT);
            intent.putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE_SAMPLING_RATE, input.sampleRate());
            listenIn(lang, intent);

            final int sampleRate = Math.max(8000, input.sampleRate());
            final int bytesPerSecond = sampleRate * 2;
            final int maxInitialSilenceBytes = bytesPerSecond * 8;
            final int endSilenceBytes = (int) (bytesPerSecond * 1.4);
            final int maxTotalBytes = bytesPerSecond * 30;
            final int tailSilenceBytes = bytesPerSecond / 4;
            final int bufSize = Math.max(1024, input.bufferSize());

            externalThread = new Thread(() -> {
                boolean started = false;
                try (OutputStream sink = new FileOutputStream(pipe[1].getFileDescriptor())) {
                    input.start();
                    started = true;
                    main.post(() -> {
                        if (!destroyed && generation == externalGeneration && request == listenRequest) {
                            listener.recognition("recording", null);
                        }
                    });

                    byte[] buffer = new byte[bufSize];
                    boolean heardSpeech = false;
                    int speechStreak = 0;
                    int totalBytes = 0;
                    int quietBytes = 0;

                    while (!destroyed && generation == externalGeneration && !externalStopRequested) {
                        int count = input.read(buffer, 0, buffer.length);
                        if (count <= 0) break;
                        sink.write(buffer, 0, count);
                        totalBytes += count;

                        double sum = 0;
                        int samples = count / 2;
                        for (int i = 0; i < samples; i++) {
                            int value = (short) ((buffer[i * 2] & 0xff) | (buffer[i * 2 + 1] << 8));
                            sum += (double) value * value;
                        }
                        double rms = Math.sqrt(sum / Math.max(1, samples));
                        float level = (float) Math.min(1.0, rms / 4000.0);
                        main.post(() -> {
                            if (!destroyed && generation == externalGeneration && request == listenRequest) {
                                listener.level(level);
                            }
                        });

                        if (!externalPartial.isEmpty()) {
                            heardSpeech = true;
                        }
                        if (rms > 350.0) {
                            if (++speechStreak >= 2) heardSpeech = true;
                            quietBytes = 0;
                        } else {
                            speechStreak = 0;
                            quietBytes += count;
                        }

                        if (heardSpeech && quietBytes >= endSilenceBytes) break;
                        if (!heardSpeech && totalBytes >= maxInitialSilenceBytes) break;
                        if (totalBytes >= maxTotalBytes) break;
                    }

                    if (!destroyed && generation == externalGeneration) {
                        byte[] silence = new byte[1024];
                        for (int written = 0; written < tailSilenceBytes; written += silence.length) {
                            sink.write(silence, 0, Math.min(silence.length, tailSilenceBytes - written));
                        }
                        sink.flush();
                        main.post(() -> {
                            if (!destroyed && generation == externalGeneration && request == listenRequest) {
                                listener.recognition("transcribing", null);
                            }
                        });
                    }
                } catch (Exception error) {
                    if (!destroyed && generation == externalGeneration && request == listenRequest) {
                        String msg = error.getMessage();
                        main.post(() -> {
                            if (!destroyed && generation == externalGeneration && request == listenRequest) {
                                recognizing = false;
                                releaseExternalInput();
                                if (recognizer != null) recognizer.cancel();
                                listener.recognition("error",
                                        msg != null && !msg.isEmpty() ? msg : "Car microphone error.");
                            }
                        });
                    }
                } finally {
                    if (started) {
                        try {
                            input.stop();
                        } catch (Exception ignored) {}
                    }
                    closeQuietly(pipe[1]);
                }
            }, "vektor-external-mic");
            externalThread.start();
        } catch (Exception error) {
            recognizing = false;
            releaseExternalInput();
            listener.recognition("error", "Could not start car microphone: " + error.getMessage());
        }
    }

    private void releaseExternalInput() {
        externalGeneration++;
        externalInputActive = false;
        externalStopRequested = false;
        externalPartial = "";
        AudioInput active = externalInput;
        externalInput = null;
        if (active != null) {
            try {
                active.stop();
            } catch (Exception ignored) {}
        }
        closeQuietly(externalPipeWrite);
        externalPipeWrite = null;
        closeQuietly(externalPipeRead);
        externalPipeRead = null;
        if (externalThread != null) {
            externalThread.interrupt();
            externalThread = null;
        }
    }

    private static void closeQuietly(ParcelFileDescriptor pfd) {
        if (pfd == null) return;
        try {
            pfd.close();
        } catch (IOException ignored) {}
    }

    private volatile boolean externalInputActive;
    private volatile boolean externalStopRequested;
    private volatile int externalGeneration;
    private volatile String externalPartial = "";
    private AudioInput externalInput;
    private Thread externalThread;
    private ParcelFileDescriptor externalPipeRead;
    private ParcelFileDescriptor externalPipeWrite;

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
                track = createTrack(pcm.sampleRate);
                if (mediaOutput != null) track.setPreferredDevice(mediaOutput);
                framesWritten = 0;
                track.play();
                listener.speaking(true);
            } else {
                if (mediaOutput != null) track.setPreferredDevice(mediaOutput);
                if (track.getPlaybackHeadPosition() >= framesWritten) listener.speaking(true);
            }
            framesWritten += pcm.samples.length / 2;
            track.setNotificationMarkerPosition(framesWritten);
            AudioTrack target = track;
            if (mediaOutput != null && !mediaRouteReady(target)) {
                // A Bluetooth headset needs about a second to leave SCO and resume A2DP. Hold the
                // clips until media is actually routed to the headset instead of leaking the
                // start of the reply through the phone speaker.
                pendingAudio.add(pcm.samples);
                if (!routeWaiting) {
                    routeWaiting = true;
                    waitForMediaRoute(target, 0);
                }
                return;
            }
            writeAudio(target, pcm.samples);
        });
    }

    boolean usesBluetooth() {
        return bluetoothCommunication;
    }

    private void writeAudio(AudioTrack target, byte[] samples) {
        // A streaming track blocks while its buffer is full; clips keep their order on one thread.
        player.execute(() -> {
            if (target == track) target.write(samples, 0, samples.length);
        });
    }

    private boolean mediaRouteReady(AudioTrack target) {
        AudioDeviceInfo routed = target.getRoutedDevice();
        if (routed != null) {
            int type = routed.getType();
            if (type == AudioDeviceInfo.TYPE_BLUETOOTH_A2DP
                    || type == AudioDeviceInfo.TYPE_BLE_HEADSET
                    || type == AudioDeviceInfo.TYPE_BLE_SPEAKER) {
                return true;
            }
        }
        if (mediaOutput == null || audioManager == null) return true;
        // If the headset disconnected, don't wait for a route that will never come.
        boolean connected = false;
        for (AudioDeviceInfo out : audioManager.getDevices(AudioManager.GET_DEVICES_OUTPUTS)) {
            if (out.getId() == mediaOutput.getId()) {
                connected = true;
                break;
            }
        }
        return !connected;
    }

    private void waitForMediaRoute(AudioTrack target, int attempt) {
        if (target != track) {
            routeWaiting = false;
            pendingAudio.clear();
            return;
        }
        if (mediaRouteReady(target) || attempt >= 80) {
            routeWaiting = false;
            for (byte[] samples : pendingAudio) writeAudio(target, samples);
            pendingAudio.clear();
            return;
        }
        main.postDelayed(() -> waitForMediaRoute(target, attempt + 1), 25);
    }

    private final ArrayList<byte[]> pendingAudio = new ArrayList<>();
    private boolean routeWaiting;

    /** Stops playback and drops whatever is queued. */
    void stopSpeaking() {
        main.post(() -> {
            releaseTrack();
            listener.speaking(false);
        });
    }

    /**
     * Listens for recognised speech over a playing reply. Uses the communication audio source
     * with echo cancellation so the assistant's own voice is cancelled out. A speech burst is
     * only treated as a barge after the on-device recognizer transcribes it, so typing noise or
     * other taps never interrupt playback.
     */
    void startBargeIn() {
        main.post(() -> {
            if (destroyed) return;
            bargeWanted = true;
            if (!bargeActive) startBargeMonitor();
        });
    }

    /** True while a speech candidate is captured or being verified by the recognizer. */
    boolean bargePending() {
        return bargeTriggered || bargeCaptureListening;
    }

    private void startBargeMonitor() {
        if (destroyed || !bargeWanted || bargeActive || audioManager == null) return;
        final int generation = ++bargeGeneration;
        if (context.checkSelfPermission(Manifest.permission.RECORD_AUDIO)
                != PackageManager.PERMISSION_GRANTED) return;
        int min = AudioRecord.getMinBufferSize(
                16000, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT);
        if (min <= 0) return;
        AudioRecord recorder = new AudioRecord.Builder()
                .setAudioSource(MediaRecorder.AudioSource.VOICE_COMMUNICATION)
                .setAudioFormat(new AudioFormat.Builder()
                        .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                        .setSampleRate(16000)
                        .setChannelMask(AudioFormat.CHANNEL_IN_MONO)
                        .build())
                .setBufferSizeInBytes(Math.max(min * 2, 4096))
                .build();
        for (AudioDeviceInfo input : audioManager.getDevices(AudioManager.GET_DEVICES_INPUTS)) {
            if (input.getType() == AudioDeviceInfo.TYPE_BUILTIN_MIC) {
                recorder.setPreferredDevice(input);
                break;
            }
        }
        if (AcousticEchoCanceler.isAvailable()) {
            aec = AcousticEchoCanceler.create(recorder.getAudioSessionId());
            if (aec != null) aec.setEnabled(true);
        }
        recorder.startRecording();
        bargeRecord = recorder;
        final int sampleRate = Math.max(1, recorder.getSampleRate());
        bargeSampleRate = sampleRate;
        bargeActive = true;
        bargeTriggered = false;
        bargeVerifying = false;
        synchronized (bargeLock) {
            bargePreRoll.clear();
            bargePending.clear();
        }
        // AudioRecord.read can return partial buffers, so duration is measured in bytes.
        // 0.5 s of pre-roll; capture ends after a ~0.4 s pause once at least 0.3 s was heard,
        // or at 2 s continuously, then 0.25 s of padding silence is appended so Soda can
        // endpoint complete words instead of a clip cut mid-syllable.
        final int preRollLimit = sampleRate;
        final int minCaptureBytes = sampleRate * 2 * 3 / 10;
        final int quietLimitBytes = sampleRate * 2 * 4 / 10;
        final int maxCaptureBytes = sampleRate * 4;
        final int silenceBytes = sampleRate / 2;
        bargeThread = new Thread(() -> {
            byte[] buffer = new byte[1024];
            int warmup = 0;
            double baseline = 0;
            int streak = 0;
            int capturedBytes = 0;
            int quietBytes = 0;
            int preRollBytes = 0;
            double threshold = 400.;
            while (bargeActive && generation == bargeGeneration) {
                int count;
                try {
                    count = recorder.read(buffer, 0, buffer.length);
                } catch (Exception error) {
                    break;
                }
                if (generation != bargeGeneration) break;
                if (count <= 0) continue;
                double sum = 0;
                int samples = count / 2;
                for (int i = 0; i < samples; i++) {
                    int value = (short) ((buffer[i * 2] & 0xff) | (buffer[i * 2 + 1] << 8));
                    sum += (double) value * value;
                }
                double rms = Math.sqrt(sum / Math.max(1, samples));
                if (!bargeTriggered) {
                    byte[] copy = Arrays.copyOf(buffer, count);
                    synchronized (bargeLock) {
                        bargePreRoll.addLast(copy);
                        preRollBytes += count;
                        while (preRollBytes > preRollLimit && !bargePreRoll.isEmpty()) {
                            preRollBytes -= bargePreRoll.removeFirst().length;
                        }
                    }
                    if (warmup < 4) {
                        warmup++;
                        baseline = Math.max(baseline, rms);
                        continue;
                    }
                    // Cap the baseline so the assistant's own playing voice (residual echo during
                    // warm-up) can't raise the bar above a person speaking over it.
                    // The recognizer verifies any candidate, so the energy gate can be low
                    // enough to catch quiet-on-purpose speech over the reply.
                    threshold = Math.max(400., Math.min(baseline * 1.8, 900.));
                    if (rms > threshold) {
                        if (++streak >= 3) {
                            Log.i("vektor-barge", "candidate rms=" + Math.round(rms) + " threshold=" + Math.round(threshold) + " baseline=" + Math.round(baseline));
                            bargeTriggered = true;
                            bargeVerifying = true;
                            synchronized (bargeLock) {
                                bargePending.addAll(bargePreRoll);
                                bargePreRoll.clear();
                            }
                            main.post(() -> {
                                if (!destroyed && generation == bargeGeneration) beginBargeCapture();
                            });
                        }
                    } else {
                        streak = 0;
                    }
                } else {
                    capturedBytes += count;
                    if (rms < threshold * 0.5) quietBytes += count;
                    else quietBytes = 0;
                    byte[] copy = Arrays.copyOf(buffer, count);
                    synchronized (bargeLock) {
                        if (bargeSink != null) {
                            try {
                                bargeSink.write(copy);
                            } catch (IOException ignored) {
                                // The recognizer closed its pipe.
                            }
                        } else if (bargePending.size() < 400) {
                            bargePending.add(copy);
                        }
                    }
                    boolean pausedAfterSpeech =
                            capturedBytes >= minCaptureBytes && quietBytes >= quietLimitBytes;
                    if (pausedAfterSpeech || capturedBytes >= maxCaptureBytes) {
                        synchronized (bargeLock) {
                            if (bargeSink != null) {
                                try {
                                    byte[] silence = new byte[1024];
                                    for (int written = 0; written < silenceBytes; written += silence.length) {
                                        bargeSink.write(silence, 0, Math.min(silence.length, silenceBytes - written));
                                    }
                                    bargeSink.close();
                                } catch (IOException ignored) {
                                } finally {
                                    bargeSink = null;
                                }
                            }
                            // Close the write end itself, not just the stream: while the
                            // ParcelFileDescriptor write side stays open the recognizer never
                            // sees EOF and never emits its transcript.
                            if (bargePipeWrite != null) {
                                try {
                                    bargePipeWrite.close();
                                } catch (IOException ignored) {}
                                bargePipeWrite = null;
                            }
                        }
                        // Let the recognizer finalize naturally from the closed pipe: calling
                        // stopListening here aborts it before Soda emits its final transcript.
                        main.postDelayed(() -> {
                            if (bargeCaptureListening) finishBargeResult(bargePartial);
                        }, 5000);
                        break;
                    }
                }
            }
        }, "vektor-barge-in");
        bargeThread.start();
    }

    /** Feeds the barge speech (from its first word) into the recognizer for verification. */
    private void beginBargeCapture() {
        if (destroyed || !bargeTriggered) return;
        try {
            ParcelFileDescriptor[] pipe = ParcelFileDescriptor.createPipe();
            bargePipeRead = pipe[0];
            bargePipeWrite = pipe[1];
            OutputStream sink = new FileOutputStream(pipe[1].getFileDescriptor());
            synchronized (bargeLock) {
                bargeSink = sink;
                for (byte[] chunk : bargePending) sink.write(chunk);
                bargePending.clear();
            }
            if (recognizer == null) {
                recognizer = SpeechRecognizer.createOnDeviceSpeechRecognizer(context);
            }
            recognizer.cancel();
            recognizing = false;
            listenRequest++;
            bargeCaptureListening = true;
            String lang = language != null ? language : Locale.getDefault().toLanguageTag();
            Intent intent = recognizerIntent(lang);
            intent.putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE, pipe[0]);
            intent.putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE_CHANNEL_COUNT, 1);
            intent.putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE_ENCODING, AudioFormat.ENCODING_PCM_16BIT);
            intent.putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE_SAMPLING_RATE, bargeSampleRate);
            bargePartial = "";
            listenIn(lang, intent);
        } catch (Exception error) {
            bargeCaptureListening = false;
            releaseBargeCapture();
            bargeVerifying = false;
            listener.bargeIn(null);
            if (bargeWanted) {
                main.postDelayed(() -> {
                    if (!destroyed && bargeWanted) startBargeMonitor();
                }, 200);
            }
        }
    }

    /** The barge capture finished: any recognised words interrupt, noise resumes monitoring. */
    private void finishBargeResult(String text) {
        if (!bargeCaptureListening) return;
        Log.i("vektor-barge", "barge result: " + (text == null ? "null" : "\"" + text + "\""));
        bargeCaptureListening = false;
        bargePartial = "";
        // Release the recognizer side of the injected audio session so its service slot is
        // freed even if the pipe never ended cleanly.
        listenRequest++;
        recognizing = false;
        if (recognizer != null) {
            try {
                recognizer.cancel();
            } catch (Exception ignored) {}
        }
        releaseBargeCapture();
        bargeVerifying = false;
        String trimmed = text == null ? "" : text.trim();
        // Always report the verdict: the assistant may be waiting on an in-flight verification
        // before moving past the finished reply. An empty result means "noise, keep going".
        listener.bargeIn(trimmed.isEmpty() ? null : trimmed);
        if (bargeWanted) {
            main.postDelayed(() -> {
                if (!destroyed && bargeWanted) startBargeMonitor();
            }, 200);
        }
    }

    void stopBargeIn() {
        bargeWanted = false;
        main.post(() -> {
            if (bargeCaptureListening && recognizer != null) {
                listenRequest++;
                recognizing = false;
                recognizer.cancel();
            }
            releaseBargeCapture();
        });
    }

    /** Drops a stuck recognizer session by destroying its client, ready for a fresh one. */
    void resetRecognizer() {
        main.post(() -> {
            listenRequest++;
            recognizing = false;
            if (recognizer != null) {
                try {
                    recognizer.cancel();
                } catch (Exception ignored) {}
                recognizer.destroy();
                recognizer = null;
            }
        });
    }

    /** Releases the barge monitor, its pipe and the echo canceller. */
    private void releaseBargeCapture() {
        bargeGeneration++;
        bargeActive = false;
        bargeTriggered = false;
        bargeCaptureListening = false;
        if (bargeRecord != null) {
            try {
                bargeRecord.stop();
            } catch (Exception ignored) {}
            bargeRecord.release();
            bargeRecord = null;
        }
        synchronized (bargeLock) {
            if (bargeSink != null) {
                try {
                    bargeSink.close();
                } catch (IOException ignored) {}
                bargeSink = null;
            }
            if (bargePipeRead != null) {
                try {
                    bargePipeRead.close();
                } catch (IOException ignored) {}
                bargePipeRead = null;
            }
            if (bargePipeWrite != null) {
                try {
                    bargePipeWrite.close();
                } catch (IOException ignored) {}
                bargePipeWrite = null;
            }
            bargePending.clear();
            bargePreRoll.clear();
        }
        if (aec != null) {
            aec.release();
            aec = null;
        }
        if (bargeThread != null) {
            bargeThread.interrupt();
            bargeThread = null;
        }
    }

    private volatile boolean bargeActive;
    private volatile boolean bargeTriggered;
    private volatile boolean bargeWanted;
    private volatile boolean bargeVerifying;
    private volatile boolean bargeCaptureListening;
    private volatile int bargeGeneration;
    private volatile int bargeSampleRate = 16000;
    private volatile String bargePartial = "";
    private AudioRecord bargeRecord;
    private Thread bargeThread;
    private AcousticEchoCanceler aec;
    private OutputStream bargeSink;
    private ParcelFileDescriptor bargePipeRead;
    private ParcelFileDescriptor bargePipeWrite;
    private final Object bargeLock = new Object();
    private final ArrayDeque<byte[]> bargePreRoll = new ArrayDeque<>();
    private final ArrayDeque<byte[]> bargePending = new ArrayDeque<>();

    /** A short tone for a failed turn, where a reply would have been heard. */
    void errorTone() {
        main.post(() -> {
            if (destroyed) return;
            ToneGenerator tone = new ToneGenerator(AudioManager.STREAM_MUSIC, 60);
            tone.startTone(ToneGenerator.TONE_PROP_NACK, 300);
            main.postDelayed(tone::release, 400);
        });
    }

    /** Builds a playing stream at `sampleRate`; creating the first AudioTrack takes ~300 ms. */
    private AudioTrack createTrack(int sampleRate) {
        AudioTrack created = new AudioTrack.Builder()
                .setAudioAttributes(mediaAttributes())
                .setAudioFormat(new AudioFormat.Builder()
                        .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                        .setSampleRate(sampleRate)
                        .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
                        .build())
                .setTransferMode(AudioTrack.MODE_STREAM)
                .build();
        created.setPlaybackPositionUpdateListener(new AudioTrack.OnPlaybackPositionUpdateListener() {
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
        return created;
    }

    /** Creates the playback track ahead of the first reply, so audio does not wait for its start-up. */
    void warmPlayback() {
        main.post(() -> {
            if (destroyed || track != null) return;
            track = createTrack(PLAYBACK_RATE);
            framesWritten = 0;
            track.play();
        });
    }

    private final ExecutorService player = Executors.newSingleThreadExecutor();
    private volatile AudioTrack track;
    /** Frames handed to `track`; speaking has ended once its playback head reaches them. */
    private int framesWritten;

    private void releaseTrack() {
        pendingAudio.clear();
        routeWaiting = false;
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

    /**
     * Requests or abandons transient media audio focus without switching into call/SCO mode.
     * Used on Android Auto so bot replies duck car media and play through car speakers.
     */
    void setPlaybackFocus(boolean active) {
        main.post(() -> {
            if (destroyed || audioManager == null || active == playbackFocusActive) return;
            if (active) {
                if (audioFocusRequest == null) {
                    audioFocusRequest = new AudioFocusRequest.Builder(
                                    AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK)
                            .setAudioAttributes(mediaAttributes())
                            .build();
                }
                audioManager.requestAudioFocus(audioFocusRequest);
                playbackFocusActive = true;
            } else {
                playbackFocusActive = false;
                if (audioFocusRequest != null && !audioActive) {
                    audioManager.abandonAudioFocusRequest(audioFocusRequest);
                }
            }
        });
    }

    private boolean playbackFocusActive;

    /** Releases everything; the owner is going away. Runs synchronously on the main thread. */
    void destroy() {
        destroyed = true;
        releaseExternalInput();
        releaseBargeCapture();
        releaseTrack();
        player.shutdown();
        if (recognizer != null) {
            recognizer.destroy();
            recognizer = null;
        }
        stopAudio();
        if (playbackFocusActive && audioManager != null && audioFocusRequest != null) {
            playbackFocusActive = false;
            try {
                audioManager.abandonAudioFocusRequest(audioFocusRequest);
            } catch (Exception ignored) {}
        }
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

    private void listenIn(String language) {
        listenIn(language, recognizerIntent(language));
    }

    private void listenIn(String language, Intent intent) {
        this.language = language;
        listener.level(0f);
        int request = listenRequest;
        recognizer.setRecognitionListener(new RecognitionListener() {
            @Override
            public void onReadyForSpeech(Bundle params) {
                if (bargeCaptureListening || externalInputActive) return;
                if (request == listenRequest) listener.recognition("recording", null);
            }

            @Override
            public void onEndOfSpeech() {
                if (bargeCaptureListening || externalInputActive) return;
                if (request == listenRequest) listener.recognition("transcribing", null);
            }

            @Override
            public void onResults(Bundle results) {
                if (request != listenRequest) return;
                recognizing = false;
                if (bargeCaptureListening) {
                    ArrayList<String> matches =
                            results.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION);
                    String text = matches == null || matches.isEmpty() ? "" : matches.get(0).trim();
                    // Soda often returns an empty final for an abruptly ended injected clip
                    // even though it decoded the words as partial results; keep those.
                    if (text.isEmpty()) text = bargePartial;
                    finishBargeResult(text);
                    return;
                }
                String fallbackPartial = externalInputActive ? externalPartial : "";
                if (externalInputActive) releaseExternalInput();
                ArrayList<String> matches =
                        results.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION);
                String text = matches == null || matches.isEmpty() ? "" : matches.get(0).trim();
                if (text.isEmpty() && !fallbackPartial.isEmpty()) text = fallbackPartial;
                listener.recognition(text.isEmpty() ? "empty" : "transcript", text);
            }

            @Override
            public void onError(int error) {
                if (request != listenRequest) return;
                recognizing = false;
                if (bargeCaptureListening) {
                    Log.i("vektor-barge", "barge error " + error);
                    finishBargeResult(bargePartial);
                    return;
                }
                if (externalInputActive) {
                    String partial = externalPartial;
                    releaseExternalInput();
                    if (!partial.isEmpty()) {
                        listener.recognition("transcript", partial);
                        return;
                    }
                }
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
                // Send the live level straight through: the overlay shapes its own response.
                // The recognizer reports roughly -2..10 dB; map that to 0..1, lifting quiet speech.
                float raw = Math.max(0f, Math.min(1f, (rmsdB + 2f) / 12f));
                listener.level((float) Math.pow(raw, 0.75));
            }
            @Override public void onBufferReceived(byte[] buffer) {}
            @Override
            public void onPartialResults(Bundle partialResults) {
                if (request != listenRequest) return;
                ArrayList<String> matches =
                        partialResults.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION);
                String text = matches == null || matches.isEmpty() ? "" : matches.get(0).trim();
                if (bargeCaptureListening) {
                    if (!text.isEmpty()) {
                        bargePartial = text;
                        Log.i("vektor-barge", "barge partial: " + text);
                    }
                    return;
                }
                if (externalInputActive && !text.isEmpty()) externalPartial = text;
                if (!text.isEmpty()) listener.recognition("partial", text);
            }
            @Override public void onEvent(int eventType, Bundle params) {}
        });
        recognizing = true;
        recognizer.startListening(intent);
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
            bluetoothCommunication = false;
            mediaOutput = null;
            audioManager.setMode(AudioManager.MODE_IN_COMMUNICATION);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                AudioDeviceInfo sco = null;
                AudioDeviceInfo ble = null;
                for (AudioDeviceInfo device : audioManager.getAvailableCommunicationDevices()) {
                    // LE Audio headsets keep much better quality than classic SCO.
                    if (device.getType() == AudioDeviceInfo.TYPE_BLE_HEADSET) {
                        ble = device;
                        break;
                    }
                    if (device.getType() == AudioDeviceInfo.TYPE_BLUETOOTH_SCO) sco = device;
                }
                if (ble != null) {
                    audioManager.setCommunicationDevice(ble);
                    bluetoothCommunication = true;
                } else if (sco != null) {
                    audioManager.setCommunicationDevice(sco);
                    bluetoothCommunication = true;
                }
                if (bluetoothCommunication) {
                    AudioDeviceInfo bleOutput = null;
                    AudioDeviceInfo a2dp = null;
                    for (AudioDeviceInfo out : audioManager.getDevices(AudioManager.GET_DEVICES_OUTPUTS)) {
                        if (out.getType() == AudioDeviceInfo.TYPE_BLE_HEADSET) bleOutput = out;
                        if (out.getType() == AudioDeviceInfo.TYPE_BLUETOOTH_A2DP) a2dp = out;
                    }
                    mediaOutput = bleOutput != null ? bleOutput : a2dp;
                }
            } else if (audioManager.isBluetoothScoAvailableOffCall()) {
                // API 30 has no setCommunicationDevice; Bluetooth SCO is the communication route.
                audioManager.startBluetoothSco();
                audioManager.setBluetoothScoOn(true);
                bluetoothCommunication = true;
                for (AudioDeviceInfo out : audioManager.getDevices(AudioManager.GET_DEVICES_OUTPUTS)) {
                    if (out.getType() == AudioDeviceInfo.TYPE_BLUETOOTH_A2DP) {
                        mediaOutput = out;
                        break;
                    }
                }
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
