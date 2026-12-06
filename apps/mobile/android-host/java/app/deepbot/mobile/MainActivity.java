package app.deepbot.mobile;

import android.app.Activity;
import android.content.Intent;
import android.content.res.Configuration;
import android.graphics.Color;
import android.net.ConnectivityManager;
import android.net.Network;
import android.os.Build;
import android.os.Bundle;
import android.text.Editable;
import android.text.Selection;
import android.text.TextUtils;
import android.view.View;
import android.view.ViewGroup;
import android.view.ViewTreeObserver;
import android.view.Window;
import android.view.WindowInsetsController;
import android.view.WindowManager;
import android.widget.EditText;
import com.longbridge.nsh.NshView;
import org.json.JSONObject;
import java.util.ArrayList;
import java.util.Collections;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public final class MainActivity extends Activity {
    private static final int APP_BACKGROUND = 0xFFFBFBFA;
    private static final String COMPOSER_LABEL = "消息";
    private static final float COMPOSER_LINE_HEIGHT = 1.55f; // text-message in mobile nsh.json
    private NshView view;
    private EditText composerEditor;
    private final ViewTreeObserver.OnGlobalLayoutListener composerLayout = this::syncComposerLineHeight;
    private PreviewFiles previews;
    private DownloadFiles downloads;
    private VoiceRecorder voice;
    private ChatFilePicker chatFilePicker;
    private ConnectivityManager connectivity;
    private final ConnectivityManager.NetworkCallback networkChanges = new ConnectivityManager.NetworkCallback() {
        @Override public void onAvailable(Network network) { networkChanged(); }
        @Override public void onLost(Network network) { networkChanged(); }
    };
    private final ExecutorService storage = Executors.newSingleThreadExecutor();

    @Override public void onCreate(Bundle saved) {
        super.onCreate(saved);
        view = new NshView(this);
        view.setBackgroundColor(APP_BACKGROUND);
        setContentView(view);
        view.getViewTreeObserver().addOnGlobalLayoutListener(composerLayout);
        applyEdgeToEdge();
        view.requestApplyInsets();
        view.setStorageDirectory(getNoBackupFilesDir());
        view.setParams(Collections.singletonMap("legacyPaste", Build.VERSION.SDK_INT < 31));
        view.setGrantedCapabilities("{\"picker\":true,\"clipboard\":true,\"host\":[\"vault.read\",\"vault.write\",\"image.fit\",\"composer.pasteText\",\"composer.pickFiles\",\"preview.begin\",\"preview.append\",\"preview.finish\",\"preview.release\",\"download.begin\",\"download.append\",\"download.finish\",\"download.release\",\"voice.start\",\"voice.stop\",\"voice.cancel\",\"voice.settings\"],\"network\":{\"hosts\":[\"*\"]}}");
        previews = new PreviewFiles(getNoBackupFilesDir());
        previews.bind(this, view, this::background);
        downloads = new DownloadFiles(this, getNoBackupFilesDir());
        downloads.bind(view, this::background);
        voice = new VoiceRecorder(this, view);
        voice.bind();
        chatFilePicker = new ChatFilePicker(this);
        view.handle("composer.pickFiles", (args, reply) -> runOnUiThread(() -> chatFilePicker.open(args, reply)));
        Vault vault = new Vault(this);
        view.handle("vault.read", (args, reply) -> background(reply, () -> {
            try { reply.resolve(vault.read((String) args)); } catch (Exception e) { reply.reject("无法打开手机安全存储"); }
        }));
        view.handle("vault.write", (args, reply) -> background(reply, () -> {
            try {
                JSONObject item = new JSONObject((String) args);
                vault.write(item.getString("key"), item.getString("value"));
                reply.resolve(true);
            } catch (Exception e) { reply.reject("手机安全存储写入失败"); }
        }));
        view.handle("image.fit", (args, reply) -> background(reply, () -> {
            try { reply.resolve(ChatImageScaler.fit((String) args)); }
            catch (Exception e) { reply.reject("无法缩小这张图片，请重新选择"); }
        }));
        view.handle("composer.pasteText", (args, reply) -> {
            if (isDestroyed() || isFinishing() || view == null) { reply.reject("应用正在重新打开，请重试"); return; }
            View focus = view.findFocus();
            if (Build.VERSION.SDK_INT >= 31 || !(focus instanceof EditText) || !(args instanceof String)
                    || !(focus.getParent() instanceof View) || !TextUtils.equals(COMPOSER_LABEL, ((View) focus.getParent()).getContentDescription())) {
                reply.reject("消息输入框未获得焦点"); return;
            }
            EditText editor = (EditText) focus;
            Editable text = editor.getText();
            int a = Math.max(0, editor.getSelectionStart()), b = Math.max(0, editor.getSelectionEnd());
            Selection.setSelection(text, Math.max(a, b));
            text.replace(Math.min(a, b), Math.max(a, b), (String) args);
            reply.resolve(true);
        });
        view.loadAssetBundle("nsh");
        connectivity = getSystemService(ConnectivityManager.class);
        if (connectivity != null) connectivity.registerDefaultNetworkCallback(networkChanges);
    }

    /** Match the EditText's line height to NSH's content measurement used by the composer. */
    private void syncComposerLineHeight() {
        if (composerEditor == null || !composerEditor.isAttachedToWindow()) {
            composerEditor = null;
            ArrayList<View> matches = new ArrayList<>();
            view.findViewsWithText(matches, COMPOSER_LABEL, View.FIND_VIEWS_WITH_CONTENT_DESCRIPTION);
            for (View match : matches) {
                if (!(match instanceof ViewGroup) || !TextUtils.equals(COMPOSER_LABEL, match.getContentDescription())) continue;
                View child = ((ViewGroup) match).getChildAt(0);
                if (child instanceof EditText) {
                    composerEditor = (EditText) child;
                    break;
                }
            }
        }
        if (composerEditor != null) {
            int height = Math.round(composerEditor.getTextSize() * COMPOSER_LINE_HEIGHT);
            if (composerEditor.getLineHeight() != height) composerEditor.setLineHeight(height);
        }
    }

    private void networkChanged() {
        runOnUiThread(() -> {
            if (!isDestroyed() && connectivity != null && view != null) view.send("network.changed", null);
        });
    }

    @Override public void onConfigurationChanged(Configuration newConfig) {
        super.onConfigurationChanged(newConfig);
        applyEdgeToEdge();
        if (view != null) view.requestApplyInsets();
    }

    @SuppressWarnings("deprecation")
    private void applyEdgeToEdge() {
        Window window = getWindow();
        window.getDecorView().setBackgroundColor(APP_BACKGROUND);
        WindowManager.LayoutParams lp = window.getAttributes();
        lp.layoutInDisplayCutoutMode = Build.VERSION.SDK_INT >= 30
                ? WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_ALWAYS
                : WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES;
        window.setAttributes(lp);
        window.setStatusBarColor(Color.TRANSPARENT);
        window.setNavigationBarColor(Color.TRANSPARENT);
        if (Build.VERSION.SDK_INT >= 29) {
            window.setStatusBarContrastEnforced(false);
            window.setNavigationBarContrastEnforced(false);
        }
        if (Build.VERSION.SDK_INT >= 30) {
            window.setDecorFitsSystemWindows(false);
            WindowInsetsController controller = window.getInsetsController();
            if (controller != null) {
                int mask = WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS
                        | WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS;
                controller.setSystemBarsAppearance(mask, mask);
            }
        } else {
            window.getDecorView().setSystemUiVisibility(
                    View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                    | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                    | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION
                    | View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR
                    | View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR);
        }
    }

    /** Host calls can still arrive while a destroyed activity's view winds down; its storage thread is gone by then. */
    private void background(com.longbridge.nsh.NshHostReply reply, Runnable task) {
        if (isDestroyed() || storage.isShutdown()) { reply.reject("应用正在重新打开，请重试"); return; }
        try { storage.execute(task); } catch (java.util.concurrent.RejectedExecutionException e) { reply.reject("应用正在重新打开，请重试"); }
    }

    @Override public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] results) {
        if (requestCode == VoiceRecorder.PERMISSION_REQUEST && voice != null) voice.onPermissionResult(results);
        else super.onRequestPermissionsResult(requestCode, permissions, results);
    }
    @Override protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        if (requestCode == ChatFilePicker.REQUEST && chatFilePicker != null) chatFilePicker.result(resultCode, data, this::background);
        else if (requestCode == DownloadFiles.REQUEST && downloads != null) downloads.onActivityResult(resultCode, data);
        else super.onActivityResult(requestCode, resultCode, data);
    }

    @Override protected void onPause() { if (voice != null) voice.onPause(); if (previews != null) previews.foreground(false); super.onPause(); }
    @Override protected void onResume() { super.onResume(); if (previews != null) previews.foreground(true); }
    @Override public void onBackPressed() { if (view != null && view.handleBack()) return; super.onBackPressed(); }
    @Override protected void onDestroy() {
        if (connectivity != null) {
            connectivity.unregisterNetworkCallback(networkChanges);
            connectivity = null;
        }
        if (voice != null) voice.onDestroy();
        if (chatFilePicker != null) chatFilePicker.destroy();
        if (downloads != null) downloads.destroy();
        if (previews != null) previews.foreground(false);
        if (view != null) {
            view.getViewTreeObserver().removeOnGlobalLayoutListener(composerLayout);
            view.destroy();
        }
        storage.shutdown();
        super.onDestroy();
    }
}
