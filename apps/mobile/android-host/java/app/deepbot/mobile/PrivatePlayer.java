package app.deepbot.mobile;

import android.app.Activity;
import android.graphics.Matrix;
import android.graphics.SurfaceTexture;
import android.media.MediaPlayer;
import android.os.Handler;
import android.os.Looper;
import android.os.ParcelFileDescriptor;
import android.view.Surface;
import android.view.TextureView;
import android.view.View;
import com.longbridge.nsh.NshComponent;
import com.longbridge.nsh.NshComponentContext;
import java.util.Collections;

/** Application-only native component. No ACTION_VIEW, URI resolver or shared storage permission. */
final class PrivatePlayer implements NshComponent, TextureView.SurfaceTextureListener {
    private final TextureView view;
    private final NshComponentContext ctx;
    private final PreviewFiles files;
    private final Handler main = new Handler(Looper.getMainLooper());
    private String handle = "";
    private boolean paused = true, prepared = false, destroyed = false;
    private MediaPlayer media;
    private Surface surface;
    PrivatePlayer(Activity activity, NshComponentContext ctx, PreviewFiles files) {
        this.ctx = ctx; this.files = files;
        view = new TextureView(activity); view.setSurfaceTextureListener(this);
    }
    @Override public View view() { return view; }
    @Override public void setProp(String name, Object value) {
        if ("handle".equals(name)) {
            String next = value instanceof String ? (String)value : "";
            if (!next.equals(handle)) { handle = next; open(); }
        } else if ("paused".equals(name)) { paused = !Boolean.FALSE.equals(value); playState(); }
    }
    @Override public void command(String name, Object args) {
        if (prepared && "seek".equals(name) && args instanceof Number)
            media.seekTo(Math.max(0, Math.min(media.getDuration(), Math.round(((Number)args).doubleValue() * 1000))), MediaPlayer.SEEK_CLOSEST);
    }
    private final Runnable tick = new Runnable() {
        @Override public void run() {
            if (!prepared || media == null || !media.isPlaying()) return;
            ctx.emit("tick",Collections.singletonMap("currentTime",media.getCurrentPosition() / 1000.0)); main.postDelayed(this,250);
        }
    };
    private void playState() {
        if (!prepared || media == null) return;
        main.removeCallbacks(tick);
        if (!paused) { media.start(); main.post(tick); }
        else if (media.isPlaying()) media.pause();
    }
    private void fit() {
        if (!prepared || media == null || view.getWidth() <= 0 || view.getHeight() <= 0 || media.getVideoWidth() <= 0 || media.getVideoHeight() <= 0) return;
        float w = view.getWidth(), h = view.getHeight(), ratio = (float)media.getVideoWidth() / media.getVideoHeight();
        Matrix m = new Matrix(); m.setScale(Math.min(1f, ratio*h/w), Math.min(1f,w/(ratio*h)), w/2,h/2); view.setTransform(m);
    }
    private void open() {
        drop(); if (destroyed || handle.isEmpty() || surface == null) return;
        try (ParcelFileDescriptor fd = files.video(handle,this)) {
            MediaPlayer p = new MediaPlayer(); media = p; p.setSurface(surface); p.setDataSource(fd.getFileDescriptor());
            p.setOnPreparedListener(v -> {
                if (v != media) return;
                if (v.getDuration() <= 0 || v.getVideoWidth() <= 0) { failed(); return; }
                prepared = true; fit(); ctx.emit("loaded",Collections.singletonMap("duration",v.getDuration()/1000.0));
                v.seekTo(0,MediaPlayer.SEEK_CLOSEST); playState();
            });
            p.setOnCompletionListener(v -> { if (v == media) ctx.emit("ended",Collections.emptyMap()); });
            p.setOnErrorListener((v,x,y) -> { if (v == media) failed(); return true; });
            p.prepareAsync();
        } catch (Exception e) { failed(); }
    }
    private void failed() { drop(); ctx.emit("failed",Collections.emptyMap()); }
    private void drop() { main.removeCallbacks(tick); prepared = false; if (media != null) { media.release(); media = null; } }
    void invalidate() { if (Looper.myLooper() == Looper.getMainLooper()) drop(); else main.post(this::drop); }
    @Override public void onSurfaceTextureAvailable(SurfaceTexture t,int w,int h) { surface = new Surface(t); open(); }
    @Override public void onSurfaceTextureSizeChanged(SurfaceTexture t,int w,int h) { fit(); }
    @Override public void onSurfaceTextureUpdated(SurfaceTexture t) {}
    @Override public boolean onSurfaceTextureDestroyed(SurfaceTexture t) { drop(); if (surface != null) surface.release(); surface=null; return true; }
    @Override public void destroy() { destroyed=true; drop(); }
}
