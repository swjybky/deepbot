package app.deepbot.mobile;

import android.Manifest;
import android.app.Activity;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.media.AudioFormat;
import android.media.AudioRecord;
import android.media.MediaRecorder;
import android.net.Uri;
import android.provider.Settings;
import android.util.Base64;
import com.longbridge.nsh.NshHostReply;
import com.longbridge.nsh.NshView;
import java.io.ByteArrayOutputStream;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import org.json.JSONObject;

/**
 * The chat's voice input: 16 kHz mono 16-bit PCM from the microphone, handed to the app as one WAV.
 * Audio stays in memory and is dropped on cancel, pause or stop; nothing is written to disk.
 * Errors reject with a code the app words: not-allowed, blocked, audio-capture, busy, idle.
 */
final class VoiceRecorder {
    static final int PERMISSION_REQUEST = 7301;
    private static final int RATE = 16000, MAX_MS = 60_000;
    private final Activity activity;
    private final NshView view;
    private NshHostReply waiting;
    private AudioRecord record;
    private Thread reader;
    private ByteArrayOutputStream pcm;
    private volatile boolean running;
    private volatile boolean destroyed;
    private int session;

    VoiceRecorder(Activity activity, NshView view) { this.activity = activity; this.view = view; }

    private boolean isUnavailable() { return destroyed || activity.isDestroyed() || activity.isFinishing(); }

    void bind() {
        view.handle("voice.start", (args, reply) -> activity.runOnUiThread(() -> start(reply)));
        view.handle("voice.stop", (args, reply) -> activity.runOnUiThread(() -> stop(reply)));
        view.handle("voice.cancel", (args, reply) -> activity.runOnUiThread(() -> { cancel(); reply.resolve(true); }));
        view.handle("voice.settings", (args, reply) -> activity.runOnUiThread(() -> {
            if (isUnavailable()) { reply.reject("failed"); return; }
            try {
                activity.startActivity(new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", activity.getPackageName(), null)));
                reply.resolve(true);
            } catch (Exception e) { reply.reject("failed"); }
        }));
    }

    private void start(NshHostReply reply) {
        if (isUnavailable()) { reply.reject("idle"); return; }
        if (running || waiting != null) { reply.reject("busy"); return; }
        if (activity.checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) { begin(reply); return; }
        waiting = reply;
        activity.requestPermissions(new String[] { Manifest.permission.RECORD_AUDIO }, PERMISSION_REQUEST);
    }

    void onPermissionResult(int[] results) {
        NshHostReply reply = waiting;
        waiting = null;
        if (reply == null) return;
        if (isUnavailable()) { reply.reject("idle"); return; }
        if (results.length > 0 && results[0] == PackageManager.PERMISSION_GRANTED) { begin(reply); return; }
        // Without a rationale to show after a denial, Android no longer asks: only the system settings can grant it.
        reply.reject(activity.shouldShowRequestPermissionRationale(Manifest.permission.RECORD_AUDIO) ? "not-allowed" : "blocked");
    }

    private void begin(NshHostReply reply) {
        int min = AudioRecord.getMinBufferSize(RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT);
        AudioRecord next;
        try {
            next = new AudioRecord(MediaRecorder.AudioSource.VOICE_RECOGNITION, RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, Math.max(min, RATE));
            if (next.getState() != AudioRecord.STATE_INITIALIZED) { next.release(); reply.reject("audio-capture"); return; }
            next.startRecording();
            if (next.getRecordingState() != AudioRecord.RECORDSTATE_RECORDING) { next.release(); reply.reject("audio-capture"); return; }
        } catch (SecurityException e) { reply.reject("not-allowed"); return; }
        catch (Exception e) { reply.reject("audio-capture"); return; }
        record = next;
        pcm = new ByteArrayOutputStream(RATE * 2 * 10);
        running = true;
        final int id = ++session;
        final AudioRecord source = next;
        final ByteArrayOutputStream sink = pcm;
        reader = new Thread(() -> read(id, source, sink), "deepbot-voice");
        reader.start();
        reply.resolve(true);
    }

    private void read(int id, AudioRecord source, ByteArrayOutputStream sink) {
        byte[] buffer = new byte[RATE / 10 * 2];
        long limit = (long) RATE * 2 * MAX_MS / 1000;
        while (running) {
            int n = source.read(buffer, 0, buffer.length);
            if (n <= 0) continue;
            synchronized (sink) { sink.write(buffer, 0, n); }
            double sum = 0;
            for (int i = 0; i + 1 < n; i += 2) { short s = (short) ((buffer[i] & 0xff) | (buffer[i + 1] << 8)); sum += (double) s * s; }
            double rms = Math.sqrt(sum / Math.max(1, n / 2)) / 32768.0;
            final double level = Math.min(1.0, rms * 4);
            view.send("voice.level", level);
            if (sink.size() >= limit) {
                activity.runOnUiThread(() -> { if (!destroyed && running && session == id) view.send("voice.limit", null); });
                break;
            }
        }
    }

    private byte[] halt() {
        running = false;
        Thread t = reader;
        reader = null;
        if (t != null) { try { t.join(1000); } catch (InterruptedException ignored) { Thread.currentThread().interrupt(); } }
        AudioRecord r = record;
        record = null;
        if (r != null) { try { r.stop(); } catch (Exception ignored) { } r.release(); }
        ByteArrayOutputStream sink = pcm;
        pcm = null;
        if (sink == null) return null;
        synchronized (sink) { return sink.toByteArray(); }
    }

    private void stop(NshHostReply reply) {
        if (record == null) { reply.reject("idle"); return; }
        byte[] data = halt();
        try {
            JSONObject out = new JSONObject();
            out.put("audio", Base64.encodeToString(wav(data), Base64.NO_WRAP));
            out.put("durationMs", data.length * 1000L / (RATE * 2));
            reply.resolve(out);
        } catch (Exception e) { reply.reject("failed"); }
    }

    void cancel() {
        NshHostReply pending = waiting;
        waiting = null;
        if (pending != null) pending.reject("idle");
        halt();
    }

    void onDestroy() {
        destroyed = true;
        cancel();
    }

    /** Backgrounding the app ends any recording: the microphone never runs where the user cannot see it. */
    void onPause() {
        if (waiting != null) return;
        if (record != null) { halt(); view.send("voice.interrupted", null); }
    }

    private static byte[] wav(byte[] pcm) {
        ByteBuffer b = ByteBuffer.allocate(44 + pcm.length).order(ByteOrder.LITTLE_ENDIAN);
        b.put(new byte[] { 'R', 'I', 'F', 'F' }).putInt(36 + pcm.length).put(new byte[] { 'W', 'A', 'V', 'E', 'f', 'm', 't', ' ' });
        b.putInt(16).putShort((short) 1).putShort((short) 1).putInt(RATE).putInt(RATE * 2).putShort((short) 2).putShort((short) 16);
        b.put(new byte[] { 'd', 'a', 't', 'a' }).putInt(pcm.length).put(pcm);
        return b.array();
    }
}
