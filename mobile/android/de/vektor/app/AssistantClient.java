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
import android.util.Base64;

import java.util.TimeZone;
import java.util.UUID;

/**
 * Sends one spoken prompt to a bot channel the way the web client does (`useAIChat.ts`): a JSON-RPC
 * `session/prompt` to `/api/v1/chat/acp` with `voice: { language }`, answered with server-sent
 * `session/update`s. The server words the voice rules, cuts the reply into phrases and voices
 * them: text chunks and WAV chunks stream in through {@link Callback}, on the main thread.
 */
final class AssistantClient {
    interface Callback {
        /** The reply so far. */
        void reply(String text);

        /** One phrase of the reply as a WAV file, to be played in order. */
        void audio(byte[] wav);

        /** Optional: the bot started running a tool (e.g. searching, reading a document). */
        default void tool(String name) {}

        /** The bot ended the conversation; stop listening after this reply. */
        void endSession();

        void done(String text);

        void error(String message);
    }

    private final Handler main = new Handler(Looper.getMainLooper());
    private volatile HttpURLConnection connection;
    private volatile boolean cancelled;
    /** The bot's turn has ended; until then cancelling also stops it on the server. */
    private volatile boolean finished;
    private String baseUrl;
    private String cookie;
    private AssistantStore.Target target;

    /** Starts the request on a background thread. */
    void prompt(String baseUrl, String cookie, AssistantStore.Target target, String text, String language,
                String screenText, byte[] screenImage, Callback callback) {
        this.baseUrl = baseUrl;
        this.cookie = cookie;
        this.target = target;
        Thread thread = new Thread(
                () -> run(baseUrl, cookie, target, text, language, screenText, screenImage, callback),
                "vektor-assistant-prompt");
        thread.start();
    }

    /**
     * Stops reading; no callback follows. A turn still running is cancelled on the server too:
     * it would keep running without a reader, and the channel queues the next prompt behind it.
     */
    void cancel() {
        cancelled = true;
        HttpURLConnection open = connection;
        if (open != null) open.disconnect();
        if (target == null || finished) return;
        new Thread(this::cancelTurn, "vektor-assistant-cancel").start();
    }

    private void cancelTurn() {
        try {
            HttpURLConnection http = (HttpURLConnection) new URL(baseUrl + "/api/v1/chat/acp").openConnection();
            http.setRequestMethod("POST");
            http.setDoOutput(true);
            http.setRequestProperty("Content-Type", "application/json");
            http.setRequestProperty("X-Space-Id", target.spaceId);
            if (cookie != null) http.setRequestProperty("Cookie", cookie);
            http.setConnectTimeout(15_000);
            http.setReadTimeout(15_000);
            JSONObject request = new JSONObject()
                    .put("jsonrpc", "2.0")
                    .put("method", "session/cancel")
                    .put("params", new JSONObject().put("sessionId", target.botId));
            try (OutputStream out = http.getOutputStream()) {
                out.write(request.toString().getBytes(StandardCharsets.UTF_8));
            }
            http.getResponseCode();
            http.disconnect();
        } catch (IOException | JSONException error) {
            // The overlay is gone; the turn ends on its own.
        }
    }

    private void run(String baseUrl, String cookie, AssistantStore.Target target, String text, String language,
                     String screenText, byte[] screenImage, Callback callback) {
        String requestId = UUID.randomUUID().toString();
        StringBuilder reply = new StringBuilder();
        try {
            HttpURLConnection http = (HttpURLConnection) new URL(baseUrl + "/api/v1/chat/acp").openConnection();
            connection = http;
            http.setRequestMethod("POST");
            http.setDoOutput(true);
            http.setRequestProperty("Content-Type", "application/json");
            http.setRequestProperty("Accept", "text/event-stream");
            http.setRequestProperty("X-Space-Id", target.spaceId);
            if (cookie != null) http.setRequestProperty("Cookie", cookie);
            // The agent may think for a while before the first chunk.
            http.setConnectTimeout(15_000);
            http.setReadTimeout(180_000);
            try (OutputStream out = http.getOutputStream()) {
                out.write(request(requestId, target, text, language, screenText, screenImage)
                        .toString().getBytes(StandardCharsets.UTF_8));
            }
            int status = http.getResponseCode();
            if (status != 200) {
                finished = true;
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
                        finished = true;
                        fail(callback, error.optString("message", "The bot failed to answer."));
                        return;
                    }
                    if (requestId.equals(chunk.optString("id")) && chunk.has("result")) break;
                    if ("vektor/end_session".equals(chunk.optString("method"))) {
                        main.post(() -> {
                            if (!cancelled) callback.endSession();
                        });
                        continue;
                    }
                    byte[] audio = audioChunk(chunk);
                    if (audio != null) {
                        main.post(() -> {
                            if (!cancelled) callback.audio(audio);
                        });
                        continue;
                    }
                    String toolName = toolCallName(chunk);
                    if (toolName != null) {
                        main.post(() -> {
                            if (!cancelled) callback.tool(toolName);
                        });
                        continue;
                    }
                    String delta = messageChunk(chunk);
                    if (delta == null) continue;
                    reply.append(delta);
                    String sofar = reply.toString();
                    main.post(() -> {
                        if (!cancelled) callback.reply(sofar);
                    });
                }
            }
            finished = true;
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

    private static JSONObject request(String requestId, AssistantStore.Target target, String text, String language,
                                      String screenText, byte[] screenImage) throws JSONException {
        JSONObject params = new JSONObject()
                .put("sessionId", target.botId)
                .put("prompt", new JSONArray().put(new JSONObject().put("type", "text").put("text", text)))
                .put("imageAttachments", new JSONArray())
                .put("attachments", new JSONArray())
                .put("voice", new JSONObject().put("language", language))
                .put("timeZone", TimeZone.getDefault().getID());
        // What the overlay saw behind it, for the bot's `read_screen` tool only: it is not in the
        // prompt unless the bot asks for it.
        if (screenText != null || screenImage != null) {
            JSONObject screen = new JSONObject();
            if (screenText != null) screen.put("text", screenText);
            if (screenImage != null) {
                screen.put("image", new JSONObject()
                        .put("mediaType", "image/jpeg")
                        .put("data", Base64.encodeToString(screenImage, Base64.NO_WRAP)));
            }
            params.put("screen", screen);
        }
        return new JSONObject()
                .put("jsonrpc", "2.0")
                .put("id", requestId)
                .put("method", "session/prompt")
                .put("params", params);
    }

    /** The WAV bytes of an `agent_message_chunk` audio update, or null for any other chunk. */
    private static byte[] audioChunk(JSONObject chunk) {
        JSONObject content = messageContent(chunk);
        if (content == null || !"audio".equals(content.optString("type"))) return null;
        return Base64.decode(content.optString("data"), Base64.DEFAULT);
    }

    /** The reply text in an `agent_message_chunk` update, or null for any other chunk. */
    private static String messageChunk(JSONObject chunk) {
        JSONObject content = messageContent(chunk);
        if (content == null || !"text".equals(content.optString("type"))) return null;
        return content.optString("text");
    }

    private static String toolCallName(JSONObject chunk) {
        if (!"session/update".equals(chunk.optString("method"))) return null;
        JSONObject params = chunk.optJSONObject("params");
        JSONObject update = params == null ? null : params.optJSONObject("update");
        if (update == null || !"tool_call".equals(update.optString("sessionUpdate"))) return null;
        String title = update.optString("title", "").trim();
        return title.isEmpty() ? null : title;
    }

    private static JSONObject messageContent(JSONObject chunk) {
        if (!"session/update".equals(chunk.optString("method"))) return null;
        JSONObject params = chunk.optJSONObject("params");
        JSONObject update = params == null ? null : params.optJSONObject("update");
        if (update == null || !"agent_message_chunk".equals(update.optString("sessionUpdate"))) return null;
        return update.optJSONObject("content");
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
