package app.deepbot.mobile;

import android.content.Context;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.AtomicFile;
import java.io.*;
import java.security.KeyStore;
import java.security.MessageDigest;
import java.nio.charset.StandardCharsets;
import javax.crypto.*;
import javax.crypto.spec.GCMParameterSpec;

final class Vault {
    private static final String ALIAS = "deepbot.mobile.v1";
    private final Context context;
    private SecretKey cachedKey;
    Vault(Context context) { this.context = context; }
    private SecretKey key() throws Exception {
        if (cachedKey != null) return cachedKey;
        KeyStore store = KeyStore.getInstance("AndroidKeyStore");
        store.load(null);
        if (store.containsAlias(ALIAS)) {
            cachedKey = (SecretKey) store.getKey(ALIAS, null);
            return cachedKey;
        }
        KeyGenerator generator = KeyGenerator.getInstance("AES", "AndroidKeyStore");
        generator.init(new KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).setKeySize(256).build());
        cachedKey = generator.generateKey();
        return cachedKey;
    }
    private AtomicFile file(String name) {
        boolean workSeen = name.startsWith("work.seen:");
        if (workSeen || name.startsWith("draft.text:") || name.startsWith("draft.images:") || name.startsWith("draft.files:") || name.startsWith("draft.reply:")) {
            try {
                byte[] digest = MessageDigest.getInstance("SHA-256").digest(name.getBytes(StandardCharsets.UTF_8));
                String id = android.util.Base64.encodeToString(digest, android.util.Base64.URL_SAFE | android.util.Base64.NO_WRAP);
                return new AtomicFile(new File(context.getNoBackupFilesDir(), (workSeen ? "work-seen-" : "draft-") + id + ".vault"));
            } catch (java.security.NoSuchAlgorithmException e) { throw new IllegalStateException(e); }
        }
        if (!name.equals("account") && !name.equals("outbox") && !name.equals("hint") && !name.equals("identities") && !name.equals("voice") && !name.equals("home")) throw new IllegalArgumentException();
        return new AtomicFile(new File(context.getNoBackupFilesDir(), name + ".vault"));
    }
    synchronized String read(String name) throws Exception {
        AtomicFile target = file(name);
        byte[] bytes;
        try { bytes = target.readFully(); } catch (FileNotFoundException e) { return ""; }
        Cipher c = Cipher.getInstance("AES/GCM/NoPadding");
        c.init(Cipher.DECRYPT_MODE, key(), new GCMParameterSpec(128, bytes, 0, 12));
        c.updateAAD(name.getBytes("UTF-8"));
        return new String(c.doFinal(bytes, 12, bytes.length - 12), "UTF-8");
    }
    synchronized void write(String name, String value) throws Exception {
        AtomicFile target = file(name);
        if ((name.startsWith("draft.") || name.equals("home")) && value.equals("null")) { target.delete(); return; }
        Cipher c = Cipher.getInstance("AES/GCM/NoPadding");
        c.init(Cipher.ENCRYPT_MODE, key());
        c.updateAAD(name.getBytes("UTF-8"));
        byte[] ciphertext = c.doFinal(value.getBytes("UTF-8"));
        FileOutputStream out = target.startWrite();
        try { out.write(c.getIV()); out.write(ciphertext); target.finishWrite(out); }
        catch (Exception e) { target.failWrite(out); throw e; }
    }
}
