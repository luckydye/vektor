package de.vektor.app;

import android.content.Context;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.ArrayList;
import java.util.List;

/**
 * The Vektor servers the app can show, by origin (`https://host[:port]`), and the one it shows.
 * Starts with the server the app was built against. Only the app's own host picker adds hosts;
 * the page may switch between the known ones.
 */
final class HostStore {
    private static final String FILE = "hosts.json";

    final List<String> hosts;
    final String current;

    private HostStore(List<String> hosts, String current) {
        this.hosts = hosts;
        this.current = current;
    }

    /** The stored hosts, or just `builtIn` before anything was stored. */
    static HostStore read(Context context, String builtIn) {
        File file = new File(context.getFilesDir(), FILE);
        if (!file.exists()) {
            List<String> hosts = new ArrayList<>();
            hosts.add(builtIn);
            return new HostStore(hosts, builtIn);
        }
        try {
            JSONObject json = new JSONObject(
                    new String(Files.readAllBytes(file.toPath()), StandardCharsets.UTF_8));
            JSONArray list = json.getJSONArray("hosts");
            List<String> hosts = new ArrayList<>();
            for (int index = 0; index < list.length(); index++) hosts.add(list.getString(index));
            return new HostStore(hosts, json.getString("current"));
        } catch (IOException | JSONException error) {
            throw new IllegalStateException("cannot read " + FILE, error);
        }
    }

    /** Makes `host` (an origin) current, adding it when new. */
    HostStore select(Context context, String host) {
        List<String> next = new ArrayList<>(hosts);
        if (!next.contains(host)) next.add(host);
        HostStore store = new HostStore(next, host);
        store.write(context);
        return store;
    }

    /** Forgets `host`, which must not be the current one. */
    void remove(Context context, String host) {
        if (host.equals(current)) throw new IllegalArgumentException("cannot remove the current host");
        List<String> next = new ArrayList<>(hosts);
        next.remove(host);
        new HostStore(next, current).write(context);
    }

    /** As the page reads it: `{ hosts, current }` (`MobileHosts` in `nativeApp.ts`). */
    String toJson() {
        try {
            return new JSONObject().put("hosts", new JSONArray(hosts)).put("current", current).toString();
        } catch (JSONException error) {
            throw new IllegalStateException(error);
        }
    }

    private void write(Context context) {
        File file = new File(context.getFilesDir(), FILE);
        File temporary = new File(context.getFilesDir(), FILE + ".tmp");
        try (FileOutputStream out = new FileOutputStream(temporary)) {
            out.write(toJson().getBytes(StandardCharsets.UTF_8));
            out.getFD().sync();
        } catch (IOException error) {
            throw new IllegalStateException("cannot write " + FILE, error);
        }
        if (!temporary.renameTo(file)) throw new IllegalStateException("cannot replace " + FILE);
    }
}
