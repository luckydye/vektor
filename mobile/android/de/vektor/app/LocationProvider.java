package de.vektor.app;

import android.annotation.SuppressLint;
import android.content.Context;
import android.location.Location;
import android.location.LocationListener;
import android.location.LocationManager;
import android.os.Bundle;
import android.os.Looper;

import org.json.JSONException;
import org.json.JSONObject;

/**
 * Platform location updates for the page. The app is built without Gradle and therefore without
 * Google Play Services, so this asks the system's own {@link LocationManager} rather than the
 * fused provider.
 */
final class LocationProvider {
    interface Sink {
        void fix(String json);

        void error(String message);
    }

    private static final LocationProvider INSTANCE = new LocationProvider();
    /** GPS is precise but slow; network is quick and cheap. */
    private static final String[] PROVIDERS = {
            LocationManager.GPS_PROVIDER,
            LocationManager.NETWORK_PROVIDER,
    };

    private LocationManager manager;
    private LocationListener listener;
    private Object owner;

    static LocationProvider get() {
        return INSTANCE;
    }

    @SuppressLint("MissingPermission")
    void start(Context context, boolean highAccuracy, boolean fine, Sink sink, Object owner) {
        stop();
        this.owner = owner;
        LocationManager manager =
                (LocationManager) context.getApplicationContext().getSystemService(Context.LOCATION_SERVICE);
        if (manager == null) {
            sink.error("Location services are unavailable.");
            return;
        }
        this.manager = manager;
        long minTime = highAccuracy ? 5000 : 10000;
        float minDistance = highAccuracy ? 5 : 25;
        LocationListener listener = new LocationListener() {
            @Override
            public void onLocationChanged(Location location) {
                String json = json(location);
                if (json != null) sink.fix(json);
            }

            @Override
            public void onStatusChanged(String provider, int status, Bundle extras) {}

            @Override
            public void onProviderEnabled(String provider) {}

            @Override
            public void onProviderDisabled(String provider) {}
        };
        this.listener = listener;
        // Network alone is all a coarse-only grant allows.
        String[] providers = fine ? PROVIDERS : new String[] {LocationManager.NETWORK_PROVIDER};
        boolean requested = false;
        for (String provider : providers) {
            try {
                if (!manager.isProviderEnabled(provider)) continue;
                manager.requestLocationUpdates(provider, minTime, minDistance, listener, Looper.getMainLooper());
                requested = true;
                Location last = manager.getLastKnownLocation(provider);
                if (last != null) {
                    String json = json(last);
                    if (json != null) sink.fix(json);
                }
            } catch (SecurityException error) {
                sink.error("Location permission denied.");
                return;
            } catch (Exception error) {
                // A provider can disappear after being enabled; the other one may still work.
            }
        }
        if (!requested) sink.error("Location services are disabled.");
    }

    void stop() {
        if (manager != null && listener != null) {
            try {
                manager.removeUpdates(listener);
            } catch (Exception ignored) {
                // The manager is gone with the process or the provider.
            }
        }
        manager = null;
        listener = null;
        owner = null;
    }

    /** Stops only while `owner` still owns the updates, so a service shutting down cannot stop
     * updates the activity has already restarted. */
    void stop(Object owner) {
        if (this.owner == owner) stop();
    }

    private static String json(Location location) {
        try {
            JSONObject coords = new JSONObject()
                    .put("latitude", location.getLatitude())
                    .put("longitude", location.getLongitude())
                    .put("accuracy", location.getAccuracy())
                    .put("altitude", location.hasAltitude() ? (Object) location.getAltitude() : JSONObject.NULL)
                    .put("altitudeAccuracy", JSONObject.NULL)
                    .put("speed", location.hasSpeed() ? (Object) location.getSpeed() : JSONObject.NULL)
                    .put("heading", location.hasBearing() ? (Object) location.getBearing() : JSONObject.NULL);
            return new JSONObject()
                    .put("coords", coords)
                    .put("timestamp", location.getTime())
                    .toString();
        } catch (JSONException error) {
            return null;
        }
    }
}
