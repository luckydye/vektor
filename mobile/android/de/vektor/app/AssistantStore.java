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
 * assistant talks to and the session cookie to talk to it with. Plain files rather than
 * SharedPreferences, which caches per process and would never see the other side's writes.
 */
final class AssistantStore {
    private static final String TARGET = "assistant-target.json";
    private static final String COOKIE = "assistant-cookie";

    /** The bot chosen in Settings > Mobile App. */
    static final class Target {
        final String spaceId;
        final String botId;
        final String title;

        Target(String spaceId, String botId, String title) {
            this.spaceId = spaceId;
            this.botId = botId;
            this.title = title;
        }
    }

    private AssistantStore() {}

    /** `json` is the page's `AndroidAssistantTarget`. */
    static void writeTarget(Context context, String json) {
        try {
            JSONObject target = new JSONObject(json);
            target.getString("spaceId");
            target.getString("botId");
            target.getString("title");
        } catch (JSONException error) {
            throw new IllegalArgumentException("not an assistant target: " + json, error);
        }
        write(context, TARGET, json);
    }

    /** The chosen bot, or null when none was chosen yet. */
    static Target readTarget(Context context) {
        String json = read(context, TARGET);
        if (json == null) return null;
        try {
            JSONObject target = new JSONObject(json);
            return new Target(
                    target.getString("spaceId"),
                    target.getString("botId"),
                    target.getString("title"));
        } catch (JSONException error) {
            throw new IllegalStateException("corrupt " + TARGET, error);
        }
    }

    /** The WebView's cookies for the server, mirrored after each page load (null when signed out). */
    static void writeCookie(Context context, String cookie) {
        if (cookie == null || cookie.isEmpty()) {
            new File(context.getFilesDir(), COOKIE).delete();
            return;
        }
        if (cookie.equals(read(context, COOKIE))) return;
        write(context, COOKIE, cookie);
    }

    static String readCookie(Context context) {
        return read(context, COOKIE);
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
