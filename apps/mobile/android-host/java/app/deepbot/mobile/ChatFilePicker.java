package app.deepbot.mobile;

import android.app.Activity;
import android.content.ClipData;
import android.content.Intent;
import android.database.Cursor;
import android.net.Uri;
import android.provider.OpenableColumns;
import android.util.Base64;
import com.longbridge.nsh.NshHostReply;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.util.ArrayList;
import java.util.List;
import org.json.JSONArray;
import org.json.JSONObject;

/** Uses Android's document picker and returns the selected bytes without format conversion. */
final class ChatFilePicker {
    static final int REQUEST = 6120;
    private static final int MAX_BYTES = 20 * 1024 * 1024;
    private final Activity activity;
    private NshHostReply waiting;
    private int limit, byteLimit;

    ChatFilePicker(Activity activity) { this.activity = activity; }

    void open(Object args, NshHostReply reply) {
        if (waiting != null || activity.isDestroyed() || activity.isFinishing()) {
            reply.reject("暂时无法打开文件选择器"); return;
        }
        try {
            JSONObject options = new JSONObject((String) args);
            limit = Math.min(5, options.getInt("limit"));
            byteLimit = Math.min(MAX_BYTES, options.getInt("bytes"));
            if (limit < 1 || byteLimit < 0) throw new IllegalArgumentException();
            Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
            intent.setType("*/*");
            intent.addCategory(Intent.CATEGORY_OPENABLE);
            intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, limit > 1);
            waiting = reply;
            activity.startActivityForResult(intent, REQUEST);
        } catch (Exception e) {
            waiting = null;
            reply.reject("无法打开文件选择器");
        }
    }

    void result(int resultCode, Intent intent, java.util.function.BiConsumer<NshHostReply, Runnable> background) {
        NshHostReply reply = waiting;
        waiting = null;
        if (reply == null) return;
        if (resultCode != Activity.RESULT_OK || intent == null) { reply.resolve("[]"); return; }
        final int capacity = byteLimit;
        List<Uri> uris = new ArrayList<>();
        ClipData selected = intent.getClipData();
        if (selected != null) {
            if (selected.getItemCount() > limit) { reply.reject("选中的文件数量过多"); return; }
            for (int i = 0; i < selected.getItemCount(); i++) uris.add(selected.getItemAt(i).getUri());
        } else if (intent.getData() != null) {
            uris.add(intent.getData());
        }
        background.accept(reply, () -> {
            try {
                JSONArray records = new JSONArray();
                int remaining = capacity;
                for (Uri uri : uris) {
                    JSONObject record = load(uri, remaining);
                    remaining -= record.getInt("size");
                    records.put(record);
                }
                if (!activity.isDestroyed()) reply.resolve(records.toString());
            } catch (Exception e) {
                if (!activity.isDestroyed()) reply.reject(e.getMessage() == null ? "无法读取附件" : e.getMessage());
            }
        });
    }

    private JSONObject load(Uri uri, int limit) throws Exception {
        if (uri == null || !"content".equals(uri.getScheme())) throw new IllegalArgumentException("只有系统选择器中的文件可作为附件");
        String name;
        try (Cursor row = activity.getContentResolver().query(uri,
                new String[]{OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE}, null, null, null)) {
            if (row == null || !row.moveToFirst()) throw new IllegalArgumentException("无法读取附件文件名");
            name = row.getString(0);
            if (name == null || name.trim().isEmpty()) throw new IllegalArgumentException("无法读取附件文件名");
            if (!row.isNull(1) && row.getLong(1) > limit) throw new IllegalArgumentException("每条消息的文件合计不能超过 20 MiB");
        }
        ByteArrayOutputStream bytes = new ByteArrayOutputStream();
        try (InputStream input = activity.getContentResolver().openInputStream(uri)) {
            if (input == null) throw new IllegalArgumentException("无法读取附件");
            byte[] chunk = new byte[64 * 1024];
            for (int n; (n = input.read(chunk)) != -1; ) {
                if (bytes.size() + n > limit) throw new IllegalArgumentException("每条消息的文件合计不能超过 20 MiB");
                bytes.write(chunk, 0, n);
            }
        }
        return new JSONObject().put("name", name).put("size", bytes.size())
            .put("data", Base64.encodeToString(bytes.toByteArray(), Base64.NO_WRAP));
    }

    void destroy() {
        if (waiting != null) waiting.reject("应用正在重新打开，请重试");
        waiting = null;
    }
}
