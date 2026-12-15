package com.screenroom.app;

import android.content.ComponentCallbacks;
import android.content.Context;
import android.content.Intent;
import android.Manifest;
import android.annotation.SuppressLint;
import android.content.pm.PackageManager;
import android.content.res.Configuration;
import android.media.AudioAttributes;
import android.media.AudioFormat;
import android.media.AudioPlaybackCaptureConfiguration;
import android.media.AudioRecord;
import android.os.Build;
import android.media.projection.MediaProjection;
import android.util.DisplayMetrics;
import android.util.Log;
import android.view.WindowManager;

import org.json.JSONArray;
import org.json.JSONObject;
import org.webrtc.DefaultVideoDecoderFactory;
import org.webrtc.DefaultVideoEncoderFactory;
import org.webrtc.AudioSource;
import org.webrtc.AudioTrack;
import org.webrtc.EglBase;
import org.webrtc.IceCandidate;
import org.webrtc.MediaConstraints;
import org.webrtc.MediaStream;
import org.webrtc.PeerConnection;
import org.webrtc.PeerConnectionFactory;
import org.webrtc.RtpParameters;
import org.webrtc.RtpReceiver;
import org.webrtc.RtpSender;
import org.webrtc.RtpTransceiver;
import org.webrtc.ScreenCapturerAndroid;
import org.webrtc.SdpObserver;
import org.webrtc.SessionDescription;
import org.webrtc.SurfaceTextureHelper;
import org.webrtc.VideoSource;
import org.webrtc.VideoTrack;
import org.webrtc.audio.JavaAudioDeviceModule;

import java.lang.reflect.Field;

import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.Executors;
import java.util.concurrent.RejectedExecutionException;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;

import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.WebSocket;
import okhttp3.WebSocketListener;

/**
 * Joins the room as an extra, invisible participant ("companion" of this phone) and sends the
 * phone screen to every viewer, speaking exactly the same signalling protocol as the website:
 *   join → joined/peer-joined → offer (pc:"send") → answer → ice.
 * All state lives on one single-thread executor, so no locks are needed.
 */
class NativeSender {

    interface Callback {
        void onLive();
        void onViewers(int count);
        void onFatal(String message);
        void onCaptureStopped();
    }

    private static final String TAG = "ScreenRoom";

    private final Context ctx;
    private final String serverUrl;
    private final String room;
    private final String name;
    private final String instanceId;
    private final int quality;
    private final String auth;
    private final boolean wantAudio;
    private final Intent projectionData;
    private final Callback cb;

    private final ScheduledExecutorService exec = Executors.newSingleThreadScheduledExecutor();
    private final OkHttpClient http = new OkHttpClient.Builder()
            .pingInterval(20, TimeUnit.SECONDS)
            .connectTimeout(70, TimeUnit.SECONDS) // Render free plan can take ~1 min to wake up
            .readTimeout(70, TimeUnit.SECONDS)
            .build();

    private WebSocket ws;
    private String myId;
    private String token;   // lets us resume the same seat after a network blip
    private boolean stopped;
    private boolean announcedLive;
    private long reconnectDelayMs = 1000;

    private EglBase egl;
    private PeerConnectionFactory factory;
    private ScreenCapturerAndroid capturer;
    private SurfaceTextureHelper textureHelper;
    private VideoSource videoSource;
    private VideoTrack videoTrack;
    private JavaAudioDeviceModule adm;
    private AudioSource audioSource;
    private AudioTrack audioTrack;
    private ComponentCallbacks rotationWatcher;
    private int capWidth, capHeight, capFps;

    private final List<PeerConnection.IceServer> iceServers = new ArrayList<>();
    private final Map<String, PeerConnection> pcs = new HashMap<>();
    private final Map<String, List<IceCandidate>> pendingIce = new HashMap<>();
    private final Map<String, Boolean> remoteReady = new HashMap<>();
    private final Map<String, Integer> retries = new HashMap<>();

    NativeSender(Context ctx, String serverUrl, String room, String name, String instanceId,
                 String quality, String auth, boolean wantAudio, Intent projectionData, Callback cb) {
        this.auth = auth == null ? "" : auth;
        this.wantAudio = wantAudio;
        this.ctx = ctx;
        this.serverUrl = serverUrl;
        this.room = room;
        this.name = name == null || name.trim().isEmpty() ? "Celular" : name.trim();
        this.instanceId = instanceId;
        int q = 1080;
        try { q = Integer.parseInt(quality); } catch (Exception ignored) { }
        this.quality = q;
        this.projectionData = projectionData;
        this.cb = cb;
    }

    // ------------------------------------------------------------------ threading

    /** Runs on the sender thread; silently ignored once the sender is shut down (no crash). */
    private void post(Runnable r) {
        try { exec.execute(r); } catch (RejectedExecutionException ignored) { }
    }

    private void postDelayed(Runnable r, long ms) {
        try { exec.schedule(r, ms, TimeUnit.MILLISECONDS); } catch (RejectedExecutionException ignored) { }
    }

    // ------------------------------------------------------------------ lifecycle

    void start() {
        post(() -> {
            try {
                loadIceServers();
                startCapture();
                connect();
                try { exec.scheduleWithFixedDelay(this::reportViewers, 2, 2, TimeUnit.SECONDS); } catch (RejectedExecutionException ignored) { }
            } catch (Throwable t) {
                Log.e(TAG, "start failed", t);
                cb.onFatal("Não foi possível iniciar a transmissão: " + t.getMessage());
            }
        });
    }

    void stop() {
        post(this::shutdown);
    }

    private void shutdown() {
        if (stopped) return;
        stopped = true;
        try {
            sendJson(obj("type", "share-state", "sharing", false));
            sendJson(obj("type", "leave"));
        } catch (Exception ignored) { }
        try { if (ws != null) ws.close(1000, "bye"); } catch (Exception ignored) { }
        closeAllPeers();
        try { if (rotationWatcher != null) ctx.unregisterComponentCallbacks(rotationWatcher); } catch (Exception ignored) { }
        try { if (capturer != null) capturer.stopCapture(); } catch (Throwable ignored) { }
        try { if (capturer != null) capturer.dispose(); } catch (Throwable ignored) { }
        try { if (videoTrack != null) videoTrack.dispose(); } catch (Throwable ignored) { }
        try { if (videoSource != null) videoSource.dispose(); } catch (Throwable ignored) { }
        try { if (textureHelper != null) textureHelper.dispose(); } catch (Throwable ignored) { }
        try { if (audioTrack != null) audioTrack.dispose(); } catch (Throwable ignored) { }
        try { if (audioSource != null) audioSource.dispose(); } catch (Throwable ignored) { }
        try { if (factory != null) factory.dispose(); } catch (Throwable ignored) { }
        try { if (adm != null) adm.release(); } catch (Throwable ignored) { }
        audioTrack = null; audioSource = null; adm = null;
        try { if (egl != null) egl.release(); } catch (Throwable ignored) { }
        capturer = null; videoTrack = null; videoSource = null; textureHelper = null; factory = null; egl = null;
        http.dispatcher().executorService().shutdown();
        exec.shutdown();
    }

    // ------------------------------------------------------------------ ICE servers (/config)

    private void loadIceServers() {
        iceServers.clear();
        try (Response r = http.newCall(new Request.Builder().url(serverUrl + "/config").build()).execute()) {
            if (r.isSuccessful() && r.body() != null) {
                JSONArray arr = new JSONObject(r.body().string()).optJSONArray("iceServers");
                for (int i = 0; arr != null && i < arr.length(); i++) {
                    JSONObject s = arr.getJSONObject(i);
                    List<String> urls = new ArrayList<>();
                    Object u = s.opt("urls");
                    if (u instanceof JSONArray) {
                        for (int k = 0; k < ((JSONArray) u).length(); k++) urls.add(((JSONArray) u).getString(k));
                    } else if (u != null) {
                        urls.add(u.toString());
                    }
                    if (urls.isEmpty()) continue;
                    PeerConnection.IceServer.Builder b = PeerConnection.IceServer.builder(urls);
                    if (!s.isNull("username")) b.setUsername(s.optString("username"));
                    if (!s.isNull("credential")) b.setPassword(s.optString("credential"));
                    iceServers.add(b.createIceServer());
                }
            }
        } catch (Exception e) {
            Log.w(TAG, "config failed, using default STUN", e);
        }
        if (iceServers.isEmpty()) {
            iceServers.add(PeerConnection.IceServer.builder("stun:stun.l.google.com:19302").createIceServer());
            iceServers.add(PeerConnection.IceServer.builder("stun:stun.cloudflare.com:3478").createIceServer());
        }
    }

    // ------------------------------------------------------------------ capture

    private void startCapture() {
        PeerConnectionFactory.initialize(
                PeerConnectionFactory.InitializationOptions.builder(ctx).createInitializationOptions());
        egl = EglBase.create();
        boolean audio = canCaptureAudio();
        if (audio) {
            // Stereo, no echo cancel / noise suppression (they ruin music and game sound).
            adm = JavaAudioDeviceModule.builder(ctx)
                    .setUseHardwareAcousticEchoCanceler(false)
                    .setUseHardwareNoiseSuppressor(false)
                    .setUseStereoInput(true)
                    .setUseStereoOutput(true)
                    .setAudioRecordStateCallback(new JavaAudioDeviceModule.AudioRecordStateCallback() {
                        // Runs on WebRTC's audio thread right before it starts reading samples:
                        // the one moment where swapping the microphone for internal audio is safe.
                        @Override public void onWebRtcAudioRecordStart() { swapToInternalAudio(); }
                        @Override public void onWebRtcAudioRecordStop() { }
                    })
                    .createAudioDeviceModule();
        }
        PeerConnectionFactory.Builder fb = PeerConnectionFactory.builder()
                .setVideoEncoderFactory(new DefaultVideoEncoderFactory(egl.getEglBaseContext(), true, true))
                .setVideoDecoderFactory(new DefaultVideoDecoderFactory(egl.getEglBaseContext()));
        if (adm != null) fb.setAudioDeviceModule(adm);
        factory = fb.createPeerConnectionFactory();

        capturer = new ScreenCapturerAndroid(projectionData, new MediaProjection.Callback() {
            @Override
            public void onStop() {
                // User stopped it from the system (status bar chip / quick settings).
                if (!stopped) cb.onCaptureStopped();
            }
        });
        textureHelper = SurfaceTextureHelper.create("ScreenCapture", egl.getEglBaseContext());
        // false = "motion" mode: WebRTC keeps the frame rate and lowers sharpness when the network
        // is tight (smooth like Discord). true would freeze frames to keep text sharp.
        videoSource = factory.createVideoSource(false);
        capturer.initialize(textureHelper, ctx, videoSource.getCapturerObserver());

        computeCaptureSize();
        capturer.startCapture(capWidth, capHeight, capFps);
        videoTrack = factory.createVideoTrack("screen0", videoSource);
        videoTrack.setEnabled(true);

        if (audio) {
            MediaConstraints ac = new MediaConstraints();
            ac.mandatory.add(new MediaConstraints.KeyValuePair("googEchoCancellation", "false"));
            ac.mandatory.add(new MediaConstraints.KeyValuePair("googAutoGainControl", "false"));
            ac.mandatory.add(new MediaConstraints.KeyValuePair("googNoiseSuppression", "false"));
            ac.mandatory.add(new MediaConstraints.KeyValuePair("googHighpassFilter", "false"));
            audioSource = factory.createAudioSource(ac);
            audioTrack = factory.createAudioTrack("audio0", audioSource);
            audioTrack.setEnabled(true);
        }

        // Follow the phone when it rotates (portrait <-> landscape).
        rotationWatcher = new ComponentCallbacks() {
            @Override
            public void onConfigurationChanged(Configuration newConfig) {
                post(() -> {
                    if (stopped || capturer == null) return;
                    int oldW = capWidth, oldH = capHeight;
                    computeCaptureSize();
                    if (oldW != capWidth || oldH != capHeight) {
                        try { capturer.changeCaptureFormat(capWidth, capHeight, capFps); } catch (Throwable t) { Log.w(TAG, "rotate", t); }
                    }
                });
            }

            @Override
            public void onLowMemory() { }
        };
        ctx.registerComponentCallbacks(rotationWatcher);
    }

    @SuppressWarnings("deprecation")
    private void computeCaptureSize() {
        DisplayMetrics dm = new DisplayMetrics();
        WindowManager wm = (WindowManager) ctx.getSystemService(Context.WINDOW_SERVICE);
        wm.getDefaultDisplay().getRealMetrics(dm);
        int w = dm.widthPixels, h = dm.heightPixels;
        int maxLong;
        if (quality <= 480) maxLong = 854;
        else if (quality <= 720) maxLong = 1280;
        else if (quality <= 1080) maxLong = 1920;
        else maxLong = 2400;
        int longSide = Math.max(w, h);
        if (longSide > maxLong) {
            double scale = (double) maxLong / longSide;
            w = (int) Math.round(w * scale);
            h = (int) Math.round(h * scale);
        }
        capWidth = w & ~1;   // encoders want even sizes
        capHeight = h & ~1;
        capFps = (quality <= 480 || quality >= 2160) ? 30 : 60;
    }

    private int maxBitrate() {
        if (quality <= 480) return 1_200_000;
        if (quality <= 720) return 3_500_000;
        if (quality <= 1080) return 6_000_000;
        return 9_000_000;
    }

    // ------------------------------------------------------------------ signalling

    private void connect() {
        if (stopped) return;
        String wsUrl = serverUrl.replaceFirst("^http", "ws") + "/signal";
        ws = http.newWebSocket(new Request.Builder().url(wsUrl).build(), new WebSocketListener() {
            @Override
            public void onOpen(WebSocket socket, Response response) {
                post(() -> {
                    if (socket != ws || stopped) return;
                    reconnectDelayMs = 1000;
                    JSONObject join = obj("type", "join", "room", room, "auth", auth, "companion", instanceId);
                    if (myId != null && token != null) {
                        try { join.put("resume", obj("id", myId, "token", token)); } catch (Exception ignored) { }
                    }
                    sendJson(join);
                });
            }

            @Override
            public void onMessage(WebSocket socket, String text) {
                post(() -> {
                    if (socket != ws || stopped) return;
                    try { handle(new JSONObject(text)); } catch (Exception e) { Log.w(TAG, "msg", e); }
                });
            }

            @Override
            public void onClosed(WebSocket socket, int code, String reason) {
                post(() -> onSocketLost(socket));
            }

            @Override
            public void onFailure(WebSocket socket, Throwable t, Response response) {
                Log.w(TAG, "socket failure", t);
                post(() -> onSocketLost(socket));
            }
        });
    }

    private void onSocketLost(WebSocket socket) {
        if (socket != ws || stopped) return;
        // Keep the peer connections: video goes phone -> viewer directly and survives a signalling blip.
        long delay = reconnectDelayMs;
        reconnectDelayMs = Math.min(reconnectDelayMs * 2, 10_000);
        postDelayed(this::connect, delay);
    }

    private void handle(JSONObject m) throws Exception {
        String type = m.optString("type");
        switch (type) {
            case "joined": {
                String newId = m.getString("id");
                token = m.isNull("token") ? null : m.optString("token", null);
                if (m.optBoolean("resumed", false) && newId.equals(myId)) {
                    // Same seat: keep every running connection, only sync who is in the room.
                    JSONArray list = m.optJSONArray("peers");
                    java.util.Set<String> present = new java.util.HashSet<>();
                    for (int i = 0; list != null && i < list.length(); i++) {
                        JSONObject p = list.getJSONObject(i);
                        present.add(p.optString("id"));
                        if (shouldSendTo(p) && !pcs.containsKey(p.getString("id"))) createPeer(p.getString("id"));
                    }
                    for (String id : new ArrayList<>(pcs.keySet())) if (!present.contains(id)) closePeer(id);
                    break;
                }
                myId = newId;
                closeAllPeers();
                JSONArray peers = m.optJSONArray("peers");
                sendJson(obj("type", "share-state", "sharing", true, "media", "screen"));
                for (int i = 0; peers != null && i < peers.length(); i++) {
                    JSONObject p = peers.getJSONObject(i);
                    if (shouldSendTo(p)) createPeer(p.getString("id"));
                }
                if (!announcedLive) { announcedLive = true; cb.onLive(); }
                break;
            }
            case "peer-joined": {
                JSONObject p = m.getJSONObject("peer");
                if (shouldSendTo(p)) createPeer(p.getString("id"));
                break;
            }
            case "peer-left":
                closePeer(m.getString("id"));
                break;
            case "answer": {
                final String from = m.getString("from");
                final PeerConnection pc = pcs.get(from);
                if (pc == null) return;
                JSONObject a = m.getJSONObject("answer");
                SessionDescription sdp = new SessionDescription(SessionDescription.Type.ANSWER, opusHighQuality(a.getString("sdp")));
                pc.setRemoteDescription(new SdpAdapter() {
                    @Override
                    public void onSetSuccess() {
                        post(() -> {
                            if (pcs.get(from) != pc) return;
                            remoteReady.put(from, true);
                            List<IceCandidate> queued = pendingIce.remove(from);
                            if (queued != null) for (IceCandidate c : queued) pc.addIceCandidate(c);
                        });
                    }
                }, sdp);
                break;
            }
            case "ice": {
                // Only candidates coming from the viewer side ("recv") belong to my send connections.
                if (!"recv".equals(m.optString("pc"))) return;
                String from = m.getString("from");
                PeerConnection pc = pcs.get(from);
                if (pc == null) return;
                JSONObject c = m.getJSONObject("candidate");
                String cand = c.optString("candidate", "");
                if (cand.isEmpty()) return;
                String mid = c.isNull("sdpMid") ? "0" : c.optString("sdpMid", "0");
                int index = c.isNull("sdpMLineIndex") ? 0 : c.optInt("sdpMLineIndex", 0);
                IceCandidate ic = new IceCandidate(mid, index, cand);
                if (Boolean.TRUE.equals(remoteReady.get(from))) {
                    pc.addIceCandidate(ic);
                } else {
                    List<IceCandidate> list = pendingIce.get(from);
                    if (list == null) { list = new ArrayList<>(); pendingIce.put(from, list); }
                    list.add(ic);
                }
                break;
            }
            case "room-closed":
                cb.onFatal(m.optString("message", "A sala foi apagada."));
                break;
            case "error":
                String code = m.optString("code");
                if ("ROOM_FULL".equals(code) || "INVALID_ROOM".equals(code) || "ROOM_NOT_FOUND".equals(code) || "AUTH_REQUIRED".equals(code)) {
                    cb.onFatal(m.optString("message", "Não foi possível entrar na sala."));
                }
                break;
            default:
                // chat, reactions, share-state of others, pong: not needed here
                break;
        }
    }

    /** Send to real viewers only: not to myself, not to this phone's own WebView, not to other phones' senders. */
    private boolean shouldSendTo(JSONObject p) {
        String id = p.optString("id", "");
        if (id.isEmpty() || id.equals(myId)) return false;
        if (!p.isNull("companion") && !p.optString("companion", "").isEmpty()) return false;
        if (!p.isNull("instance") && instanceId.equals(p.optString("instance"))) return false;
        return true;
    }

    // ------------------------------------------------------------------ peer connections

    private void createPeer(final String id) {
        if (stopped || factory == null || videoTrack == null || pcs.containsKey(id)) return;
        PeerConnection.RTCConfiguration cfg = new PeerConnection.RTCConfiguration(iceServers);
        cfg.sdpSemantics = PeerConnection.SdpSemantics.UNIFIED_PLAN;
        cfg.bundlePolicy = PeerConnection.BundlePolicy.MAXBUNDLE;
        cfg.continualGatheringPolicy = PeerConnection.ContinualGatheringPolicy.GATHER_CONTINUALLY;
        // UDP only: a lost packet is just skipped. TCP would pause the video to resend it (stutter).
        cfg.tcpCandidatePolicy = PeerConnection.TcpCandidatePolicy.DISABLED;

        final PeerConnection pc = factory.createPeerConnection(cfg, new PeerObserver(id));
        if (pc == null) return;
        pcs.put(id, pc);
        remoteReady.put(id, false);

        RtpTransceiver tr = pc.addTransceiver(videoTrack, new RtpTransceiver.RtpTransceiverInit(
                RtpTransceiver.RtpTransceiverDirection.SEND_ONLY, Collections.singletonList("screen")));
        applyBitrate(tr.getSender());
        if (audioTrack != null) {
            // Same stream id as the video, so the viewer keeps sound and image in sync.
            pc.addTransceiver(audioTrack, new RtpTransceiver.RtpTransceiverInit(
                    RtpTransceiver.RtpTransceiverDirection.SEND_ONLY, Collections.singletonList("screen")));
        }

        pc.createOffer(new SdpAdapter() {
            @Override
            public void onCreateSuccess(final SessionDescription offer) {
                post(() -> {
                    if (pcs.get(id) != pc) return;
                    // Prefer H.264: it runs on the phone's hardware video chip (VP8 is often software = lag).
                    final SessionDescription tuned = new SessionDescription(offer.type, preferCodec(offer.description, "H264"));
                    pc.setLocalDescription(new SdpAdapter() {
                        @Override
                        public void onSetSuccess() {
                            post(() -> {
                                if (pcs.get(id) != pc) return;
                                SessionDescription local = pc.getLocalDescription();
                                if (local == null) return;
                                sendJson(obj("type", "offer", "to", id, "pc", "send",
                                        "offer", obj("type", "offer", "sdp", local.description)));
                            });
                        }
                    }, tuned);
                });
            }
        }, new MediaConstraints());
    }

    private void applyBitrate(RtpSender sender) {
        if (sender == null) return;
        try {
            RtpParameters params = sender.getParameters();
            if (params != null && params.encodings != null && !params.encodings.isEmpty()) {
                params.encodings.get(0).maxBitrateBps = maxBitrate();
                params.encodings.get(0).maxFramerate = capFps;
                sender.setParameters(params);
            }
        } catch (Throwable t) {
            Log.w(TAG, "bitrate", t);
        }
    }

    private void closePeer(String id) {
        PeerConnection pc = pcs.remove(id);
        pendingIce.remove(id);
        remoteReady.remove(id);
        if (pc != null) {
            try { pc.dispose(); } catch (Throwable t) { Log.w(TAG, "dispose", t); }
        }
    }

    private void closeAllPeers() {
        for (String id : new ArrayList<>(pcs.keySet())) closePeer(id);
        retries.clear();
    }

    private void onPeerFailed(String id, PeerConnection pc) {
        if (pcs.get(id) != pc || stopped) return;
        int n = retries.containsKey(id) ? retries.get(id) + 1 : 1;
        retries.put(id, n);
        if (n > 3) return;
        closePeer(id);
        postDelayed(() -> createPeer(id), 1200L * n);
    }

    private void reportViewers() {
        if (stopped) return;
        int n = 0;
        for (PeerConnection pc : pcs.values()) {
            try { if (pc.connectionState() == PeerConnection.PeerConnectionState.CONNECTED) n++; } catch (Throwable ignored) { }
        }
        cb.onViewers(n);
    }

    private class PeerObserver implements PeerConnection.Observer {
        private final String id;

        PeerObserver(String id) { this.id = id; }

        @Override
        public void onIceCandidate(final IceCandidate c) {
            post(() -> {
                if (!pcs.containsKey(id)) return;
                sendJson(obj("type", "ice", "to", id, "pc", "send",
                        "candidate", obj("candidate", c.sdp, "sdpMid", c.sdpMid, "sdpMLineIndex", c.sdpMLineIndex)));
            });
        }

        @Override
        public void onConnectionChange(PeerConnection.PeerConnectionState state) {
            if (state == PeerConnection.PeerConnectionState.FAILED) {
                post(() -> onPeerFailed(id, pcs.get(id)));
            }
        }

        @Override public void onSignalingChange(PeerConnection.SignalingState s) { }
        @Override public void onIceConnectionChange(PeerConnection.IceConnectionState s) { }
        @Override public void onIceConnectionReceivingChange(boolean receiving) { }
        @Override public void onIceGatheringChange(PeerConnection.IceGatheringState s) { }
        @Override public void onIceCandidatesRemoved(IceCandidate[] candidates) { }
        @Override public void onAddStream(MediaStream stream) { }
        @Override public void onRemoveStream(MediaStream stream) { }
        @Override public void onDataChannel(org.webrtc.DataChannel dc) { }
        @Override public void onRenegotiationNeeded() { }
        @Override public void onAddTrack(RtpReceiver receiver, MediaStream[] streams) { }
    }

    private static class SdpAdapter implements SdpObserver {
        @Override public void onCreateSuccess(SessionDescription sdp) { }
        @Override public void onSetSuccess() { }
        @Override public void onCreateFailure(String error) { Log.w(TAG, "sdp create: " + error); }
        @Override public void onSetFailure(String error) { Log.w(TAG, "sdp set: " + error); }
    }

    // ------------------------------------------------------------------ internal audio

    /** Internal audio capture needs Android 10+ and the "record audio" permission. */
    private boolean canCaptureAudio() {
        return wantAudio && Build.VERSION.SDK_INT >= 29
                && ctx.checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED;
    }

    /**
     * WebRTC opened the microphone; replace it with a recorder of the phone's internal sound
     * (what apps and games are playing) using the same screen-capture permission. The audio
     * thread reads the "audioRecord" field on every loop, and this runs on that same thread
     * before the first read, so the swap has no race.
     */
    @SuppressLint("MissingPermission")
    private void swapToInternalAudio() {
        if (Build.VERSION.SDK_INT < 29 || adm == null || capturer == null) return;
        try {
            MediaProjection projection = capturer.getMediaProjection();
            if (projection == null) return;
            Field inputField = JavaAudioDeviceModule.class.getDeclaredField("audioInput");
            inputField.setAccessible(true);
            Object webrtcRecord = inputField.get(adm);
            if (webrtcRecord == null) return;
            Field recordField = webrtcRecord.getClass().getDeclaredField("audioRecord");
            recordField.setAccessible(true);
            AudioRecord mic = (AudioRecord) recordField.get(webrtcRecord);
            if (mic == null) return;

            int rate = mic.getSampleRate();
            int encoding = mic.getAudioFormat();
            int mask = mic.getChannelCount() == 2 ? AudioFormat.CHANNEL_IN_STEREO : AudioFormat.CHANNEL_IN_MONO;
            AudioPlaybackCaptureConfiguration cfg = new AudioPlaybackCaptureConfiguration.Builder(projection)
                    .addMatchingUsage(AudioAttributes.USAGE_MEDIA)
                    .addMatchingUsage(AudioAttributes.USAGE_GAME)
                    .addMatchingUsage(AudioAttributes.USAGE_UNKNOWN)
                    .excludeUid(android.os.Process.myUid()) // never re-send what this app plays (no echo)
                    .build();
            int minBuf = AudioRecord.getMinBufferSize(rate, mask, encoding);
            AudioRecord internal = new AudioRecord.Builder()
                    .setAudioFormat(new AudioFormat.Builder().setEncoding(encoding).setSampleRate(rate).setChannelMask(mask).build())
                    .setBufferSizeInBytes(Math.max(minBuf * 2, 8192))
                    .setAudioPlaybackCaptureConfig(cfg)
                    .build();
            if (internal.getState() != AudioRecord.STATE_INITIALIZED) {
                internal.release();
                Log.w(TAG, "internal audio recorder not initialized");
                return;
            }
            internal.startRecording();
            recordField.set(webrtcRecord, internal);
            try { mic.stop(); } catch (Throwable ignored) { }
            try { mic.release(); } catch (Throwable ignored) { }
            Log.i(TAG, "internal audio capture on: " + rate + " Hz, " + (mask == AudioFormat.CHANNEL_IN_STEREO ? "stereo" : "mono"));
        } catch (Throwable t) {
            Log.w(TAG, "internal audio capture failed, keeping video only", t);
        }
    }

    /** Ask the viewer side for stereo Opus at high bitrate (music/game quality instead of voice). */
    static String opusHighQuality(String sdp) {
        try {
            Matcher m = Pattern.compile("a=rtpmap:(\\d+) opus/48000/2", Pattern.CASE_INSENSITIVE).matcher(sdp);
            if (!m.find()) return sdp;
            String pt = m.group(1);
            Matcher f = Pattern.compile("(a=fmtp:" + pt + " )([^\\r\\n]*)").matcher(sdp);
            if (!f.find()) return sdp;
            String params = f.group(2);
            StringBuilder extra = new StringBuilder();
            if (!params.contains("stereo=")) extra.append(";stereo=1");
            if (!params.contains("sprop-stereo=")) extra.append(";sprop-stereo=1");
            if (!params.contains("maxaveragebitrate=")) extra.append(";maxaveragebitrate=128000");
            return sdp.substring(0, f.end()) + extra + sdp.substring(f.end());
        } catch (Exception e) {
            return sdp;
        }
    }

    // ------------------------------------------------------------------ helpers

    /** Moves the given codec (and its RTX payloads) to the front of the video m-line. */
    static String preferCodec(String sdp, String codec) {
        try {
            String[] lines = sdp.split("\r\n");
            int mIdx = -1;
            for (int i = 0; i < lines.length; i++) if (lines[i].startsWith("m=video ")) { mIdx = i; break; }
            if (mIdx < 0) return sdp;
            Pattern rtpmap = Pattern.compile("^a=rtpmap:(\\d+) " + codec + "/\\d+", Pattern.CASE_INSENSITIVE);
            Pattern apt = Pattern.compile("^a=fmtp:(\\d+) apt=(\\d+)");
            List<String> preferred = new ArrayList<>();
            for (String l : lines) { Matcher mm = rtpmap.matcher(l); if (mm.find()) preferred.add(mm.group(1)); }
            if (preferred.isEmpty()) return sdp;  // phone has no H.264 encoder: keep default order
            List<String> rtx = new ArrayList<>();
            for (String l : lines) { Matcher mm = apt.matcher(l); if (mm.find() && preferred.contains(mm.group(2))) rtx.add(mm.group(1)); }
            String[] parts = lines[mIdx].split(" ");
            if (parts.length < 4) return sdp;
            List<String> pts = new ArrayList<>();
            for (int i = 3; i < parts.length; i++) pts.add(parts[i]);
            List<String> ordered = new ArrayList<>();
            for (String pt : preferred) if (pts.contains(pt)) ordered.add(pt);
            for (String pt : rtx) if (pts.contains(pt) && !ordered.contains(pt)) ordered.add(pt);
            for (String pt : pts) if (!ordered.contains(pt)) ordered.add(pt);
            StringBuilder m = new StringBuilder(parts[0]).append(' ').append(parts[1]).append(' ').append(parts[2]);
            for (String pt : ordered) m.append(' ').append(pt);
            lines[mIdx] = m.toString();
            StringBuilder out = new StringBuilder();
            for (String l : lines) out.append(l).append("\r\n");
            return out.toString();
        } catch (Exception e) {
            Log.w(TAG, "preferCodec", e);
            return sdp;
        }
    }

    private void sendJson(JSONObject o) {
        if (ws != null) ws.send(o.toString());
    }

    /** obj("k1", v1, "k2", v2, ...) */
    private static JSONObject obj(Object... kv) {
        JSONObject o = new JSONObject();
        try {
            for (int i = 0; i + 1 < kv.length; i += 2) o.put((String) kv[i], kv[i + 1] == null ? JSONObject.NULL : kv[i + 1]);
        } catch (Exception ignored) { }
        return o;
    }
}
