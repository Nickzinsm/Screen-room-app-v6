package com.screenroom.app;

import android.Manifest;
import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.media.projection.MediaProjectionManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.PowerManager;
import android.provider.Settings;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.webkit.JavascriptInterface;
import android.webkit.PermissionRequest;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;

import org.json.JSONObject;

import java.util.UUID;

/**
 * Shows the Screen Room website (same rooms, chat and viewer as on PC) inside a WebView and
 * adds what the mobile browser cannot do: capturing the whole phone screen (MediaProjection).
 * The website talks to this class through the JavaScript object "AndroidScreen".
 */
@SuppressWarnings("deprecation")
public class MainActivity extends Activity implements ScreenShareService.Listener {

    private static final int REQ_CAPTURE = 1001;
    private static final int REQ_NOTIFICATIONS = 1002;
    private static final int REQ_AUDIO = 1003;
    private static final int REQ_WEB_MIC = 1004;
    private static final String MSG_CHANNEL = "messages";
    private PermissionRequest pendingWebPermission;
    private volatile boolean resumed;
    private int notifyId = 100;

    private FrameLayout root;
    private WebView web;
    private View customView;
    private WebChromeClient.CustomViewCallback customViewCallback;

    private String pendingRoom;
    private String pendingName;
    private String pendingQuality;
    private String pendingAuth;
    private boolean pendingAudio;

    /** Stable id of this installation. Lets the website know which screen stream is its own. */
    static String instanceId(Context ctx) {
        SharedPreferences prefs = ctx.getSharedPreferences("screenroom", MODE_PRIVATE);
        String id = prefs.getString("instance", null);
        if (id == null) {
            id = "and-" + UUID.randomUUID().toString().substring(0, 18);
            prefs.edit().putString("instance", id).apply();
        }
        return id;
    }

    static String serverUrl() {
        String url = BuildConfig.SERVER_URL.trim();
        while (url.endsWith("/")) url = url.substring(0, url.length() - 1);
        return url;
    }

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);

        root = new FrameLayout(this);
        root.setBackgroundColor(Color.parseColor("#3AAEF0"));
        web = new WebView(this);
        root.addView(web, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        setContentView(root);

        // Android 15 draws apps edge-to-edge: keep the page clear of the status bar,
        // navigation bar and keyboard (except in fullscreen video).
        root.setOnApplyWindowInsetsListener((v, insets) -> {
            if (customView == null) {
                v.setPadding(insets.getSystemWindowInsetLeft(), insets.getSystemWindowInsetTop(),
                        insets.getSystemWindowInsetRight(), insets.getSystemWindowInsetBottom());
            } else {
                v.setPadding(0, 0, 0, 0);
            }
            return insets;
        });

        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setUserAgentString(s.getUserAgentString() + " ScreenRoomAndroid/1.0");

        web.addJavascriptInterface(new Bridge(), "AndroidScreen");
        web.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                Uri server = Uri.parse(serverUrl());
                String path = uri.getPath() == null ? "" : uri.getPath();
                if (uri.getHost() != null && uri.getHost().equalsIgnoreCase(server.getHost())
                        && !path.startsWith("/android") && !path.endsWith(".apk")) {
                    return false; // stay inside the app
                }
                try { startActivity(new Intent(Intent.ACTION_VIEW, uri)); } catch (Exception ignored) { }
                return true;
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (request.isForMainFrame()) showOfflinePage();
            }
        });
        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onShowCustomView(View view, CustomViewCallback callback) {
                if (customView != null) { callback.onCustomViewHidden(); return; }
                customView = view;
                customViewCallback = callback;
                root.addView(view, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
                web.setVisibility(View.GONE);
                root.setPadding(0, 0, 0, 0);
                setFullscreenUi(true);
            }

            // The site asks for the microphone (voice in rooms and calls).
            @Override
            public void onPermissionRequest(final PermissionRequest request) {
                boolean wantsMic = false;
                for (String r : request.getResources()) if (PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(r)) wantsMic = true;
                if (!wantsMic) { request.deny(); return; }
                if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
                    request.grant(new String[]{PermissionRequest.RESOURCE_AUDIO_CAPTURE});
                } else {
                    pendingWebPermission = request;
                    requestPermissions(new String[]{Manifest.permission.RECORD_AUDIO}, REQ_WEB_MIC);
                }
            }

            @Override
            public void onHideCustomView() {
                exitCustomView();
            }
        });

        ScreenShareService.listener = this;

        if (savedInstanceState != null) {
            web.restoreState(savedInstanceState);
        } else {
            web.loadUrl(serverUrl() + "/?source=android");
        }

        if (Build.VERSION.SDK_INT >= 33
                && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, REQ_NOTIFICATIONS);
        }
    }

    private void showOfflinePage() {
        String html = "<!doctype html><meta charset='utf-8'><meta name='viewport' content='width=device-width,initial-scale=1'>"
                + "<body style='margin:0;height:100vh;display:grid;place-items:center;font-family:sans-serif;"
                + "background:linear-gradient(#0d7cc9,#9bdcfb 70%,#4fb42c);color:#08324f'>"
                + "<div style='background:#ffffffd9;border-radius:20px;padding:24px;margin:16px;text-align:center;max-width:360px'>"
                + "<h2 style='margin-top:0'>Sem conexão com o servidor</h2>"
                + "<p>Verifique a internet. Se o servidor estava parado, ele pode levar até 1 minuto para acordar.</p>"
                + "<button onclick=\"location.href='" + serverUrl() + "/?source=android'\" "
                + "style='font-size:16px;padding:12px 24px;border-radius:999px;border:0;background:#1b8fd6;color:#fff'>Tentar de novo</button>"
                + "</div></body>";
        web.loadDataWithBaseURL(null, html, "text/html", "utf-8", null);
    }

    private void exitCustomView() {
        if (customView == null) return;
        root.removeView(customView);
        customView = null;
        web.setVisibility(View.VISIBLE);
        setFullscreenUi(false);
        root.requestApplyInsets();
        if (customViewCallback != null) customViewCallback.onCustomViewHidden();
        customViewCallback = null;
    }

    @SuppressWarnings("deprecation")
    private void setFullscreenUi(boolean on) {
        View decor = getWindow().getDecorView();
        if (on) {
            decor.setSystemUiVisibility(View.SYSTEM_UI_FLAG_FULLSCREEN | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                    | View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                    | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION | View.SYSTEM_UI_FLAG_LAYOUT_STABLE);
        } else {
            decor.setSystemUiVisibility(View.SYSTEM_UI_FLAG_VISIBLE);
        }
    }

    /** Methods the website can call: window.AndroidScreen.xxx() */
    public class Bridge {
        @JavascriptInterface
        public void startShare(final String room, final String name, final String quality, final String auth, final boolean audio) {
            runOnUiThread(() -> requestCapture(room, name, quality, auth, audio));
        }

        @JavascriptInterface
        public void stopShare() {
            runOnUiThread(() -> stopService(new Intent(MainActivity.this, ScreenShareService.class)));
        }

        @JavascriptInterface
        public boolean isSharing() {
            return ScreenShareService.isRunning();
        }

        /** Back pressed while transmitting: keep streaming, just send the app to the background. */
        @JavascriptInterface
        public void moveToBack() {
            runOnUiThread(() -> moveTaskToBack(true));
        }

        /** In a call: keep the microphone alive if the user leaves the app (foreground service). */
        @JavascriptInterface
        public void voiceStart() {
            runOnUiThread(() -> {
                Intent i = new Intent(MainActivity.this, VoiceService.class);
                try { if (Build.VERSION.SDK_INT >= 26) startForegroundService(i); else startService(i); } catch (Exception ignored) { }
            });
        }

        @JavascriptInterface
        public void voiceStop() {
            runOnUiThread(() -> stopService(new Intent(MainActivity.this, VoiceService.class)));
        }

        /** New message / incoming call while the app is in the background. */
        @JavascriptInterface
        public void showNotification(final String title, final String body) {
            if (resumed) return;
            runOnUiThread(() -> showMessageNotification(title, body));
        }

        @JavascriptInterface
        public void setDarkTheme(final boolean dark) {
            runOnUiThread(() -> root.setBackgroundColor(Color.parseColor(dark ? "#06204A" : "#3AAEF0")));
        }

        @JavascriptInterface
        public String instanceId() {
            return MainActivity.instanceId(MainActivity.this);
        }
    }

    private void requestCapture(String room, String name, String quality, String auth, boolean audio) {
        pendingAuth = auth;
        pendingAudio = audio;
        if (ScreenShareService.isRunning()) { onShareState(true, null); return; }
        pendingRoom = room;
        pendingName = name;
        pendingQuality = quality;
        // Internal audio (Android 10+) needs the "record audio" permission first.
        if (audio && Build.VERSION.SDK_INT >= 29
                && checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[]{Manifest.permission.RECORD_AUDIO}, REQ_AUDIO);
            return;
        }
        launchCaptureDialog();
    }

    private void launchCaptureDialog() {
        MediaProjectionManager mpm = (MediaProjectionManager) getSystemService(Context.MEDIA_PROJECTION_SERVICE);
        startActivityForResult(mpm.createScreenCaptureIntent(), REQ_CAPTURE);
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        boolean ok = grantResults.length > 0 && grantResults[0] == PackageManager.PERMISSION_GRANTED;
        if (requestCode == REQ_WEB_MIC) {
            PermissionRequest r = pendingWebPermission;
            pendingWebPermission = null;
            if (r != null) { if (ok) r.grant(new String[]{PermissionRequest.RESOURCE_AUDIO_CAPTURE}); else r.deny(); }
            return;
        }
        if (requestCode != REQ_AUDIO) return;
        if (!ok) onShareState(false, "Sem permissão de áudio: a tela vai sem som.");
        launchCaptureDialog(); // video goes either way
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode != REQ_CAPTURE) return;
        if (resultCode != RESULT_OK || data == null) {
            onShareState(false, "Transmissão cancelada.");
            return;
        }
        Intent svc = new Intent(this, ScreenShareService.class);
        svc.putExtra(ScreenShareService.EXTRA_RESULT_CODE, resultCode);
        svc.putExtra(ScreenShareService.EXTRA_DATA, data);
        svc.putExtra(ScreenShareService.EXTRA_SERVER, serverUrl());
        svc.putExtra(ScreenShareService.EXTRA_ROOM, pendingRoom);
        svc.putExtra(ScreenShareService.EXTRA_NAME, pendingName);
        svc.putExtra(ScreenShareService.EXTRA_INSTANCE, instanceId(this));
        svc.putExtra(ScreenShareService.EXTRA_QUALITY, pendingQuality);
        svc.putExtra(ScreenShareService.EXTRA_AUTH, pendingAuth);
        svc.putExtra(ScreenShareService.EXTRA_AUDIO, pendingAudio);
        if (Build.VERSION.SDK_INT >= 26) startForegroundService(svc); else startService(svc);
        askToIgnoreBatteryOptimizations();
    }

    /** Asks once to be excluded from battery optimization, so the system doesn't kill the stream. */
    private void askToIgnoreBatteryOptimizations() {
        try {
            if (Build.VERSION.SDK_INT < 23) return;
            PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
            if (pm.isIgnoringBatteryOptimizations(getPackageName())) return;
            SharedPreferences prefs = getSharedPreferences("screenroom", MODE_PRIVATE);
            if (prefs.getBoolean("askedBattery", false)) return;
            prefs.edit().putBoolean("askedBattery", true).apply();
            Intent i = new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:" + getPackageName()));
            startActivity(i);
        } catch (Exception ignored) { }
    }

    // ---- ScreenShareService.Listener (called from any thread) ----

    @Override
    public void onShareState(final boolean live, final String message) {
        runOnUiThread(() -> {
            if (web == null) return;
            String msg = message == null ? "null" : JSONObject.quote(message);
            web.evaluateJavascript("window.__nativeShare && window.__nativeShare(" + live + "," + msg + ")", null);
        });
    }

    @Override
    public void onViewers(final int count) {
        runOnUiThread(() -> {
            if (web != null) web.evaluateJavascript("window.__nativeViewers && window.__nativeViewers(" + count + ")", null);
        });
    }

    @Override
    @SuppressWarnings("deprecation")
    public void onBackPressed() {
        if (customView != null) { exitCustomView(); return; }
        if (ScreenShareService.isRunning() && (web == null || !web.canGoBack())) { moveTaskToBack(true); return; }
        if (web != null && web.canGoBack()) { web.goBack(); return; }
        super.onBackPressed();
    }

    @Override
    protected void onSaveInstanceState(Bundle outState) {
        super.onSaveInstanceState(outState);
        if (web != null) web.saveState(outState);
    }

    private void showMessageNotification(String title, String body) {
        try {
            NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
            if (Build.VERSION.SDK_INT >= 26 && nm.getNotificationChannel(MSG_CHANNEL) == null) {
                NotificationChannel ch = new NotificationChannel(MSG_CHANNEL, "Mensagens e chamadas", NotificationManager.IMPORTANCE_HIGH);
                nm.createNotificationChannel(ch);
            }
            PendingIntent open = PendingIntent.getActivity(this, 3,
                    new Intent(this, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
                    PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
            Notification.Builder b = Build.VERSION.SDK_INT >= 26 ? new Notification.Builder(this, MSG_CHANNEL) : new Notification.Builder(this);
            b.setSmallIcon(R.drawable.ic_stat_screen).setContentTitle(title).setContentText(body)
                    .setAutoCancel(true).setContentIntent(open);
            nm.notify(notifyId++, b.build());
            if (notifyId > 200) notifyId = 100;
        } catch (Exception ignored) { }
    }

    @Override
    protected void onPause() {
        resumed = false;
        super.onPause();
    }

    @Override
    protected void onResume() {
        super.onResume();
        resumed = true;
        ScreenShareService.listener = this;
        if (web != null) web.onResume();
    }

    @Override
    protected void onDestroy() {
        if (ScreenShareService.listener == this) ScreenShareService.listener = null;
        if (web != null) {
            root.removeView(web);
            web.destroy();
            web = null;
        }
        super.onDestroy();
    }
}
