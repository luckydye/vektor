package de.vektor.app;

import android.content.Intent;
import android.os.Bundle;
import android.os.RemoteException;
import android.service.voice.VoiceInteractionService;
import android.service.voice.VoiceInteractionSession;
import android.service.voice.VoiceInteractionSessionService;
import android.speech.RecognitionService;
import android.speech.SpeechRecognizer;

/**
 * Makes Vektor a full digital assistant: as the role holder, Android binds this service and
 * opens an {@link AssistantSession} over the current app on the assistant gesture, instead of
 * launching the app. See `res/xml/interaction_service.xml` (written by `bundle-android.sh`).
 */
public final class VektorInteractionService extends VoiceInteractionService {
    /** Asks the already-running assistant service to show the overlay. */
    static final String ACTION_SHOW = "de.vektor.app.SHOW_ASSISTANT";
    private boolean ready;
    private boolean pendingShow;

    @Override
    public void onReady() {
        super.onReady();
        ready = true;
        if (pendingShow) {
            pendingShow = false;
            showAssistant();
        }
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && ACTION_SHOW.equals(intent.getAction())) {
            if (ready) showAssistant();
            else pendingShow = true;
        }
        return START_NOT_STICKY;
    }

    private void showAssistant() {
        showSession(
                new Bundle(),
                VoiceInteractionSession.SHOW_WITH_ASSIST | VoiceInteractionSession.SHOW_WITH_SCREENSHOT);
    }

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
