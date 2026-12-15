package de.vektor.app;

import android.os.Bundle;
import android.os.RemoteException;
import android.service.voice.VoiceInteractionService;
import android.service.voice.VoiceInteractionSession;
import android.service.voice.VoiceInteractionSessionService;
import android.speech.RecognitionService;
import android.speech.SpeechRecognizer;
import android.content.Intent;

/**
 * Makes Vektor a full digital assistant: as the role holder, Android binds this service and
 * opens an {@link AssistantSession} over the current app on the assistant gesture, instead of
 * launching the app. See `res/xml/interaction_service.xml` (written by `bundle-android.sh`).
 */
public final class VektorInteractionService extends VoiceInteractionService {
    /** Hands Android a session for each assistant invocation. */
    public static final class Sessions extends VoiceInteractionSessionService {
        @Override
        public VoiceInteractionSession onNewSession(Bundle args) {
            return new AssistantSession(this);
        }
    }

    /**
     * Android only accepts a voice interaction service that names a recognition service. Vektor
     * recognises speech with the system's on-device recognizer and offers none to other apps.
     */
    public static final class Recognition extends RecognitionService {
        @Override
        protected void onStartListening(Intent intent, Callback listener) {
            try {
                listener.error(SpeechRecognizer.ERROR_CLIENT);
            } catch (RemoteException ignored) {
                // The caller is gone.
            }
        }

        @Override
        protected void onCancel(Callback listener) {}

        @Override
        protected void onStopListening(Callback listener) {}
    }
}
