package de.vektor.app;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.os.IBinder;

/**
 * Keeps {@link LocationProvider} alive while the page is in the background. Android only lets an
 * app receive location updates in the background from a foreground service of type `location`,
 * which the manifest in `mobile/scripts/bundle-android.sh` declares.
 */
public final class LocationService extends Service {
    private static final String CHANNEL = "vektor-location";
    private static final int NOTIFICATION = 0x10c;
    private static final String ACTION_START = "de.vektor.app.location.START";
    private static final String ACTION_STOP = "de.vektor.app.location.STOP";
    private static final String EXTRA_HIGH_ACCURACY = "highAccuracy";
    private static final String EXTRA_FINE = "fine";

    private static final LocationProvider.Sink SINK = new LocationProvider.Sink() {
        @Override
        public void fix(String json) {
            VektorActivity.deliverLocation(json);
        }

        @Override
        public void error(String message) {
            VektorActivity.deliverLocationError(message);
        }
    };

    static void start(Context context, boolean highAccuracy, boolean fine) {
        Intent intent = new Intent(context, LocationService.class)
                .setAction(ACTION_START)
                .putExtra(EXTRA_HIGH_ACCURACY, highAccuracy)
                .putExtra(EXTRA_FINE, fine);
        context.startForegroundService(intent);
    }

    static void stop(Context context) {
        context.stopService(new Intent(context, LocationService.class));
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    @Override
    public void onCreate() {
        super.onCreate();
        NotificationManager notifications = getSystemService(NotificationManager.class);
        NotificationChannel channel = new NotificationChannel(
                CHANNEL,
                "Location tracking",
                NotificationManager.IMPORTANCE_LOW);
        channel.setDescription("Keeps Vektor's places map up to date in the background.");
        channel.setSound(null, null);
        channel.enableVibration(false);
        notifications.createNotificationChannel(channel);
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && ACTION_STOP.equals(intent.getAction())) {
            VektorActivity.deliverLocationError("Location tracking stopped.");
            stopSelf();
            return START_NOT_STICKY;
        }
        startForeground(NOTIFICATION, notification());
        LocationProvider.get().start(
                this,
                intent != null && intent.getBooleanExtra(EXTRA_HIGH_ACCURACY, false),
                intent != null && intent.getBooleanExtra(EXTRA_FINE, false),
                SINK,
                this);
        return START_NOT_STICKY;
    }

    @Override
    public void onDestroy() {
        LocationProvider.get().stop(this);
        super.onDestroy();
    }

    private Notification notification() {
        Intent launch = getPackageManager().getLaunchIntentForPackage(getPackageName());
        if (launch == null) launch = new Intent(this, VektorActivity.class);
        PendingIntent content = PendingIntent.getActivity(
                this,
                0,
                launch,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        Intent stop = new Intent(this, LocationService.class).setAction(ACTION_STOP);
        PendingIntent stopTracking = PendingIntent.getService(
                this,
                1,
                stop,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        return new Notification.Builder(this, CHANNEL)
                .setContentTitle("Location tracking")
                .setContentText("Vektor is recording your position.")
                .setSmallIcon(android.R.drawable.ic_menu_mylocation)
                .setContentIntent(content)
                .setOngoing(true)
                .setCategory(Notification.CATEGORY_SERVICE)
                .addAction(new Notification.Action.Builder(
                        android.R.drawable.ic_menu_close_clear_cancel,
                        "Stop",
                        stopTracking).build())
                .build();
    }
}
