package de.vektor.app;

import android.os.Handler;
import android.os.Looper;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.TimeZone;
import java.util.UUID;

/**
 * Sends one prompt to a bot channel the way the web client does (`useAIChat.ts`): a JSON-RPC
 * `session/prompt` to `/api/v1/chat/acp`, answered with server-sent `session/update`s. The reply
 * streams in through {@link Callback}, on the main thread.
 */
final class AssistantClient {
    /** Voice turns are shown in the overlay and read aloud, so keep replies short and direct. */
    private static final String VOICE_CONTEXT =
            "Voice assistant turn: the reply appears in a small card and is read aloud. "
                    + "Answer only what was asked, in as few words as possible, with no extra "
                    + "details, explanations, or tangents (no TMI).";

    interface Callback {
        /** The reply so far. */
        void reply(String text);

        void done(String text);

        void error(String message);
    }

    private final Handler main = new Handler(Looper.getMainLooper());
    private volatile HttpURLConnection connection;
    private volatile boolean cancelled;

    /** Starts the request on a background thread. */
    void prompt(String baseUrl, String cookie, AssistantStore.Target target, String text, Callback callback) {
        Thread thread = new Thread(() -> run(baseUrl, cookie, target, text, callback), "vektor-assistant-prompt");
        thread.start();
    }

    /** Stops reading; no callback follows. */
    void cancel() {
        cancelled = true;
        HttpURLConnection open = connection;
        if (open != null) open.disconnect();
    }

    private void run(String baseUrl, String cookie, AssistantStore.Target target, String text, Callback callback) {
        String requestId = UUID.randomUUID().toString();
        StringBuilder reply = new StringBuilder();
        try {
            HttpURLConnection http = (HttpURLConnection) new URL(baseUrl + "/api/v1/chat/acp").openConnection();
            connection = http;
            http.setRequestMethod("POST");
            http.setDoOutput(true);
            http.setRequestProperty("Content-Type", "application/json");
            http.setRequestProperty("Accept", "text/event-stream");
            if (cookie != null) http.setRequestProperty("Cookie", cookie);
            // The agent may think for a while before the first chunk.
            http.setConnectTimeout(15_000);
            http.setReadTimeout(180_000);
            try (OutputStream out = http.getOutputStream()) {
                out.write(request(requestId, target, text).toString().getBytes(StandardCharsets.UTF_8));
            }
            int status = http.getResponseCode();
            if (status != 200) {
                fail(callback, "The server answered " + status + ": " + body(http.getErrorStream()));
                return;
            }
            try (BufferedReader lines = new BufferedReader(
                    new InputStreamReader(http.getInputStream(), StandardCharsets.UTF_8))) {
                String line;
                while ((line = lines.readLine()) != null) {
                    if (cancelled) return;
                    if (!line.startsWith("data:")) continue;
                    JSONObject chunk = new JSONObject(line.substring(5).trim());
                    JSONObject error = chunk.optJSONObject("error");
                    if (error != null) {
                        fail(callback, error.optString("message", "The bot failed to answer."));
                        return;
                    }
                    if (requestId.equals(chunk.optString("id")) && chunk.has("result")) break;
                    String delta = messageChunk(chunk);
                    if (delta == null) continue;
                    reply.append(delta);
                    String sofar = reply.toString();
                    main.post(() -> {
                        if (!cancelled) callback.reply(sofar);
                    });
                }
            }
            String full = reply.toString();
            main.post(() -> {
                if (!cancelled) callback.done(full);
            });
        } catch (IOException | JSONException error) {
            fail(callback, "Could not reach Vektor: " + error.getMessage());
        } finally {
            connection = null;
        }
    }

    private static JSONObject request(String requestId, AssistantStore.Target target, String text)
            throws JSONException {
        JSONObject params = new JSONObject()
                .put("sessionId", target.botId)
                .put("spaceId", target.spaceId)
                .put("prompt", new JSONArray().put(new JSONObject().put("type", "text").put("text", text)))
                .put("imageAttachments", new JSONArray())
                .put("attachments", new JSONArray())
                .put("additionalContext", VOICE_CONTEXT)
                .put("timeZone", TimeZone.getDefault().getID());
        return new JSONObject()
                .put("jsonrpc", "2.0")
                .put("id", requestId)
                .put("method", "session/prompt")
                .put("params", params);
    }

    /** The reply text in an `agent_message_chunk` update, or null for any other chunk. */
    private static String messageChunk(JSONObject chunk) {
        if (!"session/update".equals(chunk.optString("method"))) return null;
        JSONObject params = chunk.optJSONObject("params");
        JSONObject update = params == null ? null : params.optJSONObject("update");
        if (update == null || !"agent_message_chunk".equals(update.optString("sessionUpdate"))) return null;
        JSONObject content = update.optJSONObject("content");
        if (content == null || !"text".equals(content.optString("type"))) return null;
        return content.optString("text");
    }

    private void fail(Callback callback, String message) {
        if (cancelled) return;
        main.post(() -> {
            if (!cancelled) callback.error(message);
        });
    }

    private static String body(InputStream stream) throws IOException {
        if (stream == null) return "";
        try (BufferedReader in = new BufferedReader(new InputStreamReader(stream, StandardCharsets.UTF_8))) {
            StringBuilder text = new StringBuilder();
            String line;
            while ((line = in.readLine()) != null) text.append(line).append('\n');
            return text.toString().trim();
        }
    }
}
