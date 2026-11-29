package app.deepbot.mobile;

import android.app.Activity;
import android.os.ParcelFileDescriptor;
import android.util.Base64;
import com.longbridge.nsh.NshHostReply;
import com.longbridge.nsh.NshView;
import java.io.*;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.StandardCopyOption;
import java.security.MessageDigest;
import java.util.UUID;
import java.util.function.BiConsumer;
import org.json.JSONObject;

/** One private, foreground-only lease. The host never accepts a filename, URL or destination from JS. */
final class PreviewFiles {
    private final File dir;
    private boolean active = true;
    private String id, kind, mime;
    private long total, written;
    private File part, ready;
    private FileOutputStream out;
    private MessageDigest digest;
    private PrivatePlayer player;
    PreviewFiles(File noBackup) {
        dir = new File(noBackup, "file-previews");
        if (!dir.isDirectory() && !dir.mkdir()) throw new IllegalStateException("无法建立预览缓存");
        File[] old = dir.listFiles();
        if (old != null) for (File f : old) if (f.getName().matches("[a-f0-9-]{36}\\.(part|ready)")) f.delete();
    }
    synchronized void foreground(boolean value) { active = value; if (!value) clear(); }
    private void clear() {
        if (player != null) { player.invalidate(); player = null; }
        if (out != null) try { out.close(); } catch (IOException ignored) {}
        if (part != null) part.delete();
        if (ready != null) ready.delete();
        id = null; part = ready = null; out = null; digest = null;
    }
    synchronized String begin(String type, String format, long length) throws Exception {
        if (!active) throw new IOException("应用不在前台");
        long limit = "video".equals(type) && "video/mp4".equals(format) ? 64L << 20 :
            "image".equals(type) && format.matches("image/(png|jpeg|webp)") ? 8L << 20 :
            "text".equals(type) && format.matches("text/(plain|markdown)") ? 256L << 10 : -1;
        if (length < 0 || length > limit || dir.getUsableSpace() < length + 4096) throw new IOException("预览大小或空间无效");
        clear();
        id = UUID.randomUUID().toString(); kind = type; mime = format; total = length; written = 0;
        part = new File(dir, id + ".part");
        if (!part.createNewFile()) throw new IOException("预览缓存不可用");
        out = new FileOutputStream(part);
        digest = MessageDigest.getInstance("SHA-256"); return id;
    }
    private void require(String token) throws IOException { if (!active || id == null || !id.equals(token)) throw new IOException("预览已失效"); }
    synchronized void append(String token, String encoded) throws Exception {
        require(token);
        if (out == null || encoded.length() > 87384) throw new IOException("文件分块无效");
        byte[] bytes = Base64.decode(encoded, Base64.NO_WRAP);
        if (bytes.length == 0 || bytes.length > 65536 || written + bytes.length > total) throw new IOException("文件分块无效");
        out.write(bytes); digest.update(bytes); written += bytes.length;
    }
    synchronized String finish(String token, String sha) throws Exception {
        require(token);
        if (out == null || written != total || !sha.matches("[0-9a-f]{64}")) throw new IOException("文件不完整");
        byte[] expected = new byte[32];
        for (int n = 0; n < 32; n++) expected[n] = (byte)Integer.parseInt(sha.substring(n*2,n*2+2),16);
        if (!MessageDigest.isEqual(digest.digest(),expected)) { clear(); throw new IOException("文件校验失败"); }
        out.close(); out = null; ready = new File(dir,id + ".ready");
        Files.move(part.toPath(), ready.toPath(), StandardCopyOption.ATOMIC_MOVE);
        if ("video".equals(kind)) return id;
        byte[] bytes = Files.readAllBytes(ready.toPath());
        if ("image".equals(kind)) return "data:" + mime + ";base64," + Base64.encodeToString(bytes, Base64.NO_WRAP);
        return StandardCharsets.UTF_8.newDecoder().decode(ByteBuffer.wrap(bytes)).toString();
    }
    synchronized ParcelFileDescriptor video(String token, PrivatePlayer client) throws IOException {
        require(token);
        if (ready == null || !"video".equals(kind)) throw new IOException("视频尚未就绪");
        player = client;
        return ParcelFileDescriptor.open(ready, ParcelFileDescriptor.MODE_READ_ONLY);
    }
    synchronized void release(String token) { if (token != null && token.equals(id)) clear(); }
    void bind(Activity activity, NshView view, BiConsumer<NshHostReply, Runnable> io) {
        for (String op : new String[]{"begin","append","finish","release"}) view.handle("preview."+op,(args,reply) -> io.accept(reply, () -> {
            try {
                if ("release".equals(op)) { release((String)args); reply.resolve(true); return; }
                JSONObject j = new JSONObject((String)args);
                switch (op) {
                    case "begin": reply.resolve(begin(j.getString("kind"),j.getString("mime"),j.getLong("bytes"))); break;
                    case "append": append(j.getString("id"),j.getString("data")); reply.resolve(true); break;
                    case "finish": reply.resolve(finish(j.getString("id"),j.getString("sha"))); break;
                    default: throw new IOException("未知预览操作");
                }
            } catch (Exception e) { reply.reject("无法接收文件：请检查可用空间或重新打开"); }
        }));
        view.registerComponent("DeepBotPreviewVideo", ctx -> new PrivatePlayer(activity, ctx, this));
    }
}
