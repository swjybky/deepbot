package app.deepbot.mobile;

import android.app.Activity;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Intent;
import android.database.Cursor;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.MediaStore;
import android.provider.OpenableColumns;
import android.util.Base64;
import com.longbridge.nsh.NshHostReply;
import com.longbridge.nsh.NshView;
import java.io.Closeable;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.security.MessageDigest;
import java.util.HashMap;
import java.util.Map;
import java.util.UUID;
import java.util.function.BiConsumer;
import java.util.regex.Pattern;
import org.json.JSONObject;

/** Stages verified remote downloads in noBackupFilesDir and commits them to Downloads/DeepBot (API 29+) or SAF (API 28). */
final class DownloadFiles {
    static final int REQUEST = 6121;
    private static final long MAX_BYTES = 100L * 1024L * 1024L;
    private static final Pattern MIME_RE = Pattern.compile("^[a-z0-9!#$&^_.+-]+/[a-z0-9!#$&^_.+-]+$", Pattern.CASE_INSENSITIVE);
    private static final Pattern RESERVED_WIN_NAME = Pattern.compile("^(?:con|prn|aux|nul|com[1-9\u00b9\u00b2\u00b3]|lpt[1-9\u00b9\u00b2\u00b3])(?:\\.|$)", Pattern.CASE_INSENSITIVE);

    private static final class Entry {
        final String id;
        final String name;
        final String mime;
        final long total;
        final File part;
        final MessageDigest digest;
        FileOutputStream out;
        long written;

        Entry(String id, String name, String mime, long total, File part, FileOutputStream out, MessageDigest digest) {
            this.id = id;
            this.name = name;
            this.mime = mime;
            this.total = total;
            this.part = part;
            this.out = out;
            this.digest = digest;
        }
    }

    private static final class PendingSave {
        final File part;
        final String name;
        final String mime;
        final NshHostReply reply;

        PendingSave(File part, String name, String mime, NshHostReply reply) {
            this.part = part;
            this.name = name;
            this.mime = mime;
            this.reply = reply;
        }
    }

    private final Activity activity;
    private final File dir;
    private final Object lock = new Object();
    private final Map<String, Entry> entries = new HashMap<>();
    private BiConsumer<NshHostReply, Runnable> io;
    private PendingSave pendingSave;
    private boolean destroyed;

    DownloadFiles(Activity activity, File noBackup) {
        this.activity = activity;
        this.dir = new File(noBackup, "file-downloads");
        if (!dir.isDirectory() && !dir.mkdirs()) throw new IllegalStateException("无法建立下载缓存");
        File[] old = dir.listFiles();
        if (old != null) {
            for (File f : old) {
                if (f.getName().matches("[a-f0-9-]{36}\\.part")) f.delete();
            }
        }
    }

    void bind(NshView view, BiConsumer<NshHostReply, Runnable> io) {
        this.io = io;
        view.handle("download.begin", (args, reply) -> io.accept(reply, () -> {
            try {
                JSONObject j = new JSONObject((String) args);
                reply.resolve(begin(j.optString("name", "download"), j.optString("mime", "application/octet-stream"), j.getLong("bytes")));
            } catch (Exception e) {
                reply.reject(errorMessage(e, "无法开始下载：请检查可用空间"));
            }
        }));
        view.handle("download.append", (args, reply) -> io.accept(reply, () -> {
            try {
                JSONObject j = new JSONObject((String) args);
                append(j.getString("id"), j.getString("data"));
                reply.resolve(true);
            } catch (Exception e) {
                reply.reject(errorMessage(e, "下载分块写入失败"));
            }
        }));
        view.handle("download.finish", (args, reply) -> io.accept(reply, () -> {
            try {
                JSONObject j = new JSONObject((String) args);
                finish(j.getString("id"), j.getString("sha"), reply);
            } catch (Exception e) {
                reply.reject(errorMessage(e, "保存文件失败"));
            }
        }));
        view.handle("download.release", (args, reply) -> io.accept(reply, () -> {
            release(parseReleaseId(args));
            reply.resolve(true);
        }));
    }

    void onActivityResult(int resultCode, Intent data) {
        PendingSave pending;
        BiConsumer<NshHostReply, Runnable> dispatcher;
        synchronized (lock) {
            pending = this.pendingSave;
            this.pendingSave = null;
            dispatcher = this.io;
        }
        if (pending == null) return;
        if (isUnavailable() || dispatcher == null) {
            deleteQuietly(pending.part);
            pending.reply.reject("应用正在重新打开，请重试");
            return;
        }
        if (resultCode != Activity.RESULT_OK || data == null || data.getData() == null) {
            dispatcher.accept(pending.reply, () -> {
                deleteQuietly(pending.part);
                pending.reply.reject("已取消保存");
            });
            return;
        }
        Uri uri = data.getData();
        dispatcher.accept(pending.reply, () -> {
            try {
                if (isUnavailable()) throw new IOException("应用正在重新打开，请重试");
                ContentResolver resolver = activity.getContentResolver();
                try (InputStream in = new FileInputStream(pending.part);
                     OutputStream out = resolver.openOutputStream(uri)) {
                    if (out == null) throw new IOException("无法写入目标文件");
                    copyStream(in, out);
                }
                String savedName = queryDisplayName(resolver, uri, pending.name);
                pending.reply.resolve(new JSONObject().put("savedPath", savedName).toString());
            } catch (Exception e) {
                pending.reply.reject(errorMessage(e, "保存文件失败"));
            } finally {
                deleteQuietly(pending.part);
            }
        });
    }

    void destroy() {
        synchronized (lock) {
            destroyed = true;
            for (Entry entry : entries.values()) {
                closeQuietly(entry.out);
                entry.out = null;
                deleteQuietly(entry.part);
            }
            entries.clear();
            if (pendingSave != null) {
                deleteQuietly(pendingSave.part);
                pendingSave.reply.reject("已取消保存");
                pendingSave = null;
            }
        }
    }

    private boolean isUnavailable() {
        synchronized (lock) {
            return destroyed || activity.isDestroyed() || activity.isFinishing();
        }
    }

    private String begin(String rawName, String rawMime, long bytes) throws Exception {
        String name = sanitizeName(rawName);
        String mime = rawMime == null ? "" : rawMime.trim();
        if (mime.length() > 128 || !MIME_RE.matcher(mime).matches()) {
            throw new IOException("下载文件类型无效");
        }
        if (bytes < 0 || bytes > MAX_BYTES || dir.getUsableSpace() < bytes + 4096L) {
            throw new IOException("文件大小或可用空间不足");
        }
        String id = UUID.randomUUID().toString();
        File part = new File(dir, id + ".part");
        FileOutputStream out = null;
        try {
            if (!part.createNewFile()) throw new IOException("无法创建下载缓存文件");
            out = new FileOutputStream(part);
            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            Entry entry = new Entry(id, name, mime, bytes, part, out, digest);
            synchronized (lock) {
                if (destroyed) throw new IOException("应用正在重新打开，请重试");
                entries.put(id, entry);
            }
            return id;
        } catch (Exception e) {
            closeQuietly(out);
            deleteQuietly(part);
            throw e;
        }
    }

    private void append(String id, String encoded) throws Exception {
        if (encoded == null || encoded.length() > 87384) throw new IOException("文件分块无效");
        byte[] bytes = Base64.decode(encoded, Base64.NO_WRAP);
        if (bytes.length == 0 || bytes.length > 65536) throw new IOException("文件分块无效");
        synchronized (lock) {
            if (destroyed) throw new IOException("应用正在重新打开，请重试");
            Entry entry = entries.get(id);
            if (entry == null || entry.out == null || entry.written + bytes.length > entry.total) {
                throw new IOException("下载会话无效或文件分块超限");
            }
            entry.out.write(bytes);
            entry.digest.update(bytes);
            entry.written += bytes.length;
        }
    }

    private void finish(String id, String sha, NshHostReply reply) throws Exception {
        Entry entry;
        byte[] actualDigest;
        synchronized (lock) {
            if (destroyed) throw new IOException("应用正在重新打开，请重试");
            entry = entries.get(id);
            if (entry == null || entry.out == null) throw new IOException("下载会话不存在");
            if (entry.written != entry.total || sha == null || !sha.matches("[0-9a-f]{64}")) {
                throw new IOException("文件未完整接收");
            }
            actualDigest = entry.digest.digest();
            entries.remove(id);
        }

        try {
            byte[] expected = parseHexSha256(sha);
            if (!MessageDigest.isEqual(actualDigest, expected)) {
                throw new IOException("文件校验失败");
            }
            entry.out.close();
            entry.out = null;
        } catch (Exception e) {
            closeQuietly(entry.out);
            entry.out = null;
            deleteQuietly(entry.part);
            throw e;
        }

        if (Build.VERSION.SDK_INT >= 29) {
            try {
                reply.resolve(saveToDownloadsMediaStore(entry));
            } finally {
                deleteQuietly(entry.part);
            }
            return;
        }

        PendingSave pending = new PendingSave(entry.part, entry.name, entry.mime, reply);
        synchronized (lock) {
            if (destroyed) {
                deleteQuietly(entry.part);
                reply.reject("应用正在重新打开，请重试");
                return;
            }
            if (pendingSave != null) {
                deleteQuietly(entry.part);
                reply.reject("请先完成当前的系统保存操作");
                return;
            }
            pendingSave = pending;
        }
        activity.runOnUiThread(() -> {
            synchronized (lock) {
                if (pendingSave != pending) return;
                if (destroyed || activity.isDestroyed() || activity.isFinishing()) {
                    pendingSave = null;
                    deleteQuietly(pending.part);
                    pending.reply.reject("应用正在重新打开，请重试");
                    return;
                }
            }
            Intent intent = new Intent(Intent.ACTION_CREATE_DOCUMENT);
            intent.addCategory(Intent.CATEGORY_OPENABLE);
            intent.setType(pending.mime);
            intent.putExtra(Intent.EXTRA_TITLE, pending.name);
            try {
                activity.startActivityForResult(intent, REQUEST);
            } catch (Exception e) {
                synchronized (lock) {
                    if (pendingSave == pending) pendingSave = null;
                    else return;
                }
                deleteQuietly(pending.part);
                pending.reply.reject("无法打开系统保存界面");
            }
        });
    }

    private String saveToDownloadsMediaStore(Entry entry) throws Exception {
        ContentResolver resolver = activity.getContentResolver();
        ContentValues values = new ContentValues();
        values.put(MediaStore.MediaColumns.DISPLAY_NAME, entry.name);
        values.put(MediaStore.MediaColumns.MIME_TYPE, entry.mime);
        values.put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/DeepBot");
        values.put(MediaStore.MediaColumns.IS_PENDING, 1);

        Uri uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
        if (uri == null) throw new IOException("无法在下载目录创建文件");

        boolean committed = false;
        try {
            try (InputStream in = new FileInputStream(entry.part);
                 OutputStream out = resolver.openOutputStream(uri)) {
                if (out == null) throw new IOException("无法写入下载目录");
                copyStream(in, out);
            }
            ContentValues ready = new ContentValues();
            ready.put(MediaStore.MediaColumns.IS_PENDING, 0);
            resolver.update(uri, ready, null, null);
            committed = true;
            String finalName = queryDisplayName(resolver, uri, entry.name);
            return new JSONObject().put("savedPath", "Download/DeepBot/" + finalName).toString();
        } finally {
            if (!committed) {
                try { resolver.delete(uri, null, null); } catch (Exception ignored) {}
            }
        }
    }

    private void release(String id) {
        if (id == null || id.isEmpty()) return;
        Entry removed;
        synchronized (lock) {
            removed = entries.remove(id);
        }
        if (removed != null) {
            closeQuietly(removed.out);
            removed.out = null;
            deleteQuietly(removed.part);
        }
    }

    private static String parseReleaseId(Object args) {
        if (!(args instanceof String)) return null;
        String text = ((String) args).trim();
        if (text.startsWith("{")) {
            try {
                return new JSONObject(text).optString("id", "");
            } catch (Exception ignored) {
                return "";
            }
        }
        return text;
    }

    private static String sanitizeName(String raw) {
        String s = raw == null ? "" : raw
            .replaceAll("[\\u0000-\\u001f\\u007f-\\u009f\\u2028\\u2029]", "")
            .trim()
            .replaceAll("^[/\\\\]+|[/\\\\]+$", "")
            .replaceAll("[/\\\\<>:\"|?*]+", "_")
            .replaceAll("[. ]+$", "")
            .replaceAll("\\.\\.+", "_")
            .replaceAll("[. ]+$", "")
            .trim();
        if (s.isEmpty() || ".".equals(s) || "..".equals(s) || s.matches("[._]+")) {
            return "download";
        }
        if (RESERVED_WIN_NAME.matcher(s).find()) {
            s = "_" + s;
        }
        if (s.length() <= 200) return s;
        int dot = s.lastIndexOf('.');
        if (dot > 0 && s.length() - dot <= 32) {
            String ext = s.substring(dot);
            String stem = s.substring(0, 200 - ext.length()).replaceAll("[. ]+$", "");
            return (stem.isEmpty() ? "file" : stem) + ext;
        }
        String trimmed = s.substring(0, 200).replaceAll("[. ]+$", "");
        return trimmed.isEmpty() ? "download" : trimmed;
    }

    private static byte[] parseHexSha256(String sha) {
        byte[] expected = new byte[32];
        for (int n = 0; n < 32; n++) {
            expected[n] = (byte) Integer.parseInt(sha.substring(n * 2, n * 2 + 2), 16);
        }
        return expected;
    }

    private static String queryDisplayName(ContentResolver resolver, Uri uri, String fallback) {
        try (Cursor cursor = resolver.query(uri, new String[]{OpenableColumns.DISPLAY_NAME}, null, null, null)) {
            if (cursor != null && cursor.moveToFirst()) {
                String name = cursor.getString(0);
                if (name != null && !name.trim().isEmpty()) return name;
            }
        } catch (Exception ignored) {}
        return fallback;
    }

    private static void copyStream(InputStream in, OutputStream out) throws IOException {
        byte[] buf = new byte[64 * 1024];
        for (int n; (n = in.read(buf)) != -1; ) {
            out.write(buf, 0, n);
        }
        out.flush();
    }

    private static String errorMessage(Exception e, String fallback) {
        String msg = e.getMessage();
        return msg != null && !msg.trim().isEmpty() ? msg : fallback;
    }

    private static void closeQuietly(Closeable c) {
        if (c != null) {
            try { c.close(); } catch (IOException ignored) {}
        }
    }

    private static void deleteQuietly(File f) {
        if (f != null) f.delete();
    }
}
