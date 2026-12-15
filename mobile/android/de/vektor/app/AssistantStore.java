package de.vektor.app;

import android.content.Context;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;

/**
 * What the system overlay (`:assistant` process) needs from the app (main process): the bot the
 * assistant talks to, on which host, and each host's session cookie to talk to it with. Plain
 * files rather than SharedPreferences, which caches per process and would never see the other
 * side's writes.
 */
final class AssistantStore {
    private static final String TARGET = "assistant-target.json";
    private static final String COOKIES = "assistant-cookies.json";

    /** The bot chosen in Settings > Mobile App, and the host (an origin) it lives on. */
    static final class Target {
        final String host;
        final String spaceId;
        final String botId;
        final String title;

        Target(String host, String spaceId, String botId, String title) {
            this.host = host;
            this.spaceId = spaceId;
            this.botId = botId;
            this.title = title;
        }
    }

    private AssistantStore() {}

    /** `json` is the page's `AndroidAssistantTarget`, chosen on `host`. */
    static void writeTarget(Context context, String json, String host) {
        try {
            JSONObject target = new JSONObject(json);
            target.getString("spaceId");
            target.getString("botId");
            target.getString("title");
            write(context, TARGET, target.put("host", host).toString());
        } catch (JSONException error) {
            throw new IllegalArgumentException("not an assistant target: " + json, error);
        }
    }

    /** The chosen bot, or null when none was chosen yet. */
    static Target readTarget(Context context) {
        String json = read(context, TARGET);
        if (json == null) return null;
        try {
            JSONObject target = new JSONObject(json);
            // @deprecated Targets saved before host switching name no host. Read as none chosen:
            // the app saves the target again, with its host, the next time it opens.
            if (!target.has("host")) return null;
            return new Target(
                    target.getString("host"),
                    target.getString("spaceId"),
                    target.getString("botId"),
                    target.getString("title"));
        } catch (JSONException error) {
            throw new IllegalStateException("corrupt " + TARGET, error);
        }
    }

    /** `host`'s cookies in the WebView, mirrored after each page load (null when signed out). */
    static void writeCookie(Context context, String host, String cookie) {
        JSONObject cookies = cookies(context);
        String stored = cookies.optString(host, null);
        if (cookie == null || cookie.isEmpty() ? stored == null : cookie.equals(stored)) return;
        try {
            if (cookie == null || cookie.isEmpty()) cookies.remove(host);
            else cookies.put(host, cookie);
        } catch (JSONException error) {
            throw new IllegalStateException(error);
        }
        write(context, COOKIES, cookies.toString());
    }

    static String readCookie(Context context, String host) {
        return cookies(context).optString(host, null);
    }

    private static JSONObject cookies(Context context) {
        String json = read(context, COOKIES);
        if (json == null) return new JSONObject();
        try {
            return new JSONObject(json);
        } catch (JSONException error) {
            throw new IllegalStateException("corrupt " + COOKIES, error);
        }
    }

    private static void write(Context context, String name, String contents) {
        File file = new File(context.getFilesDir(), name);
        File temporary = new File(context.getFilesDir(), name + ".tmp");
        try (FileOutputStream out = new FileOutputStream(temporary)) {
            out.write(contents.getBytes(StandardCharsets.UTF_8));
            out.getFD().sync();
        } catch (IOException error) {
            throw new IllegalStateException("cannot write " + name, error);
        }
        // Atomic, so the other process never reads half a file.
        if (!temporary.renameTo(file)) throw new IllegalStateException("cannot replace " + name);
    }

    private static String read(Context context, String name) {
        File file = new File(context.getFilesDir(), name);
        if (!file.exists()) return null;
        try {
            return new String(Files.readAllBytes(file.toPath()), StandardCharsets.UTF_8);
        } catch (IOException error) {
            throw new IllegalStateException("cannot read " + name, error);
        }
    }
}
