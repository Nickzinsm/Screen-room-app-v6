package com.screenroom.app;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.graphics.drawable.Icon;
import android.os.Build;
import android.net.wifi.WifiManager;
import android.os.IBinder;
import android.os.PowerManager;

/**
 * Foreground service that owns the screen capture. Android requires a visible notification
 * (type "mediaProjection") for as long as the screen is being captured.
 */
public class ScreenShareService extends Service {

    public interface Listener {
        void onShareState(boolean live, String message);
        void onViewers(int count);
    }

    static final String EXTRA_RESULT_CODE = "resultCode";
    static final String EXTRA_DATA = "data";
    static final String EXTRA_SERVER = "server";
    static final String EXTRA_ROOM = "room";
    static final String EXTRA_NAME = "name";
    static final String EXTRA_INSTANCE = "instance";
    static final String EXTRA_QUALITY = "quality";
    static final String EXTRA_AUTH = "auth";
    static final String EXTRA_AUDIO = "audio";
    static final String ACTION_STOP = "com.screenroom.app.STOP";

    private static final String CHANNEL_ID = "screen_share";
    private static final int NOTIFICATION_ID = 42;

    public static volatile Listener listener;
    private static volatile boolean running;

    private NativeSender sender;
    private PowerManager.WakeLock wakeLock;
    private WifiManager.WifiLock wifiLock;

    public static boolean isRunning() {
        return running;
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent == null || ACTION_STOP.equals(intent.getAction())) {
            stopSelf();
            return START_NOT_STICKY;
        }
        String room = intent.getStringExtra(EXTRA_ROOM);
        boolean wantAudio = intent.getBooleanExtra(EXTRA_AUDIO, true)
                && checkSelfPermission(android.Manifest.permission.RECORD_AUDIO) == android.content.pm.PackageManager.PERMISSION_GRANTED;
        // Must be in the foreground BEFORE the MediaProjection is created (Android 10+ / 14 rule).
        goForeground(room, wantAudio);

        int resultCode = intent.getIntExtra(EXTRA_RESULT_CODE, 0);
        @SuppressWarnings("deprecation")
        Intent data = intent.getParcelableExtra(EXTRA_DATA);
        if (data == null) {
            notifyState(false, "Permissão de captura inválida.");
            stopSelf();
            return START_NOT_STICKY;
        }

        if (sender != null) sender.stop();
        running = true;
        acquireLocks();
        sender = new NativeSender(
                getApplicationContext(),
                intent.getStringExtra(EXTRA_SERVER),
                room,
                intent.getStringExtra(EXTRA_NAME),
                intent.getStringExtra(EXTRA_INSTANCE),
                intent.getStringExtra(EXTRA_QUALITY),
                intent.getStringExtra(EXTRA_AUTH),
                wantAudio,
                data,
                new NativeSender.Callback() {
                    @Override public void onLive() { notifyState(true, null); }
                    @Override public void onViewers(int count) {
                        Listener l = listener;
                        if (l != null) l.onViewers(count);
                    }
                    @Override public void onFatal(String message) {
                        notifyState(false, message);
                        stopSelf();
                    }
                    @Override public void onCaptureStopped() { stopSelf(); }
                });
        sender.start();
        return START_NOT_STICKY;
    }

    private void goForeground(String room, boolean withAudio) {
        NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        if (Build.VERSION.SDK_INT >= 26 && nm.getNotificationChannel(CHANNEL_ID) == null) {
            NotificationChannel ch = new NotificationChannel(CHANNEL_ID, "Transmissão de tela", NotificationManager.IMPORTANCE_LOW);
            ch.setDescription("Aparece enquanto a tela do celular está sendo transmitida");
            nm.createNotificationChannel(ch);
        }

        PendingIntent stop = PendingIntent.getService(this, 1,
                new Intent(this, ScreenShareService.class).setAction(ACTION_STOP),
                PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        PendingIntent open = PendingIntent.getActivity(this, 2,
                new Intent(this, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
                PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);

        Notification.Builder b = Build.VERSION.SDK_INT >= 26
                ? new Notification.Builder(this, CHANNEL_ID)
                : new Notification.Builder(this);
        b.setSmallIcon(R.drawable.ic_stat_screen)
                .setContentTitle("Transmitindo sua tela")
                .setContentText(room != null ? "Sala " + room + " • toque para abrir" : "Screen Room")
                .setOngoing(true)
                .setContentIntent(open)
                .addAction(new Notification.Action.Builder(
                        Icon.createWithResource(this, R.drawable.ic_stat_screen), "Parar", stop).build());
        Notification n = b.build();

        if (Build.VERSION.SDK_INT >= 30 && withAudio) {
            startForeground(NOTIFICATION_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION
                    | ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE);
        } else if (Build.VERSION.SDK_INT >= 29) {
            startForeground(NOTIFICATION_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION);
        } else {
            startForeground(NOTIFICATION_ID, n);
        }
    }

    /** Keeps CPU awake and Wi-Fi out of power-save while transmitting (power-save = stutter). */
    @SuppressWarnings("deprecation")
    private void acquireLocks() {
        try {
            if (wakeLock == null) {
                PowerManager pm = (PowerManager) getSystemService(POWER_SERVICE);
                wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "ScreenRoom:share");
                wakeLock.setReferenceCounted(false);
            }
            wakeLock.acquire(6L * 60 * 60 * 1000);
        } catch (Exception ignored) { }
        try {
            if (wifiLock == null) {
                WifiManager wm = (WifiManager) getApplicationContext().getSystemService(WIFI_SERVICE);
                int mode = Build.VERSION.SDK_INT >= 29 ? WifiManager.WIFI_MODE_FULL_LOW_LATENCY : WifiManager.WIFI_MODE_FULL_HIGH_PERF;
                wifiLock = wm.createWifiLock(mode, "ScreenRoom:share");
                wifiLock.setReferenceCounted(false);
            }
            wifiLock.acquire();
        } catch (Exception ignored) { }
    }

    private void releaseLocks() {
        try { if (wakeLock != null && wakeLock.isHeld()) wakeLock.release(); } catch (Exception ignored) { }
        try { if (wifiLock != null && wifiLock.isHeld()) wifiLock.release(); } catch (Exception ignored) { }
    }

    private void notifyState(boolean live, String message) {
        Listener l = listener;
        if (l != null) l.onShareState(live, message);
    }

    @Override
    public void onDestroy() {
        running = false;
        releaseLocks();
        if (sender != null) {
            sender.stop();
            sender = null;
        }
        notifyState(false, null);
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
