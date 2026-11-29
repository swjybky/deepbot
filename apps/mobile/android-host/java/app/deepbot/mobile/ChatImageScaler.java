package app.deepbot.mobile;

import android.graphics.Bitmap;
import android.graphics.ImageDecoder;
import android.util.Base64;
import android.util.Size;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.nio.ByteBuffer;

final class ChatImageScaler {
    // Match the owner PC's maximum processing dimension. Decode at target size, including EXIF orientation.
    static String fit(String data) throws IOException {
        ImageDecoder.Source source = ImageDecoder.createSource(ByteBuffer.wrap(Base64.decode(data, Base64.DEFAULT)));
        Bitmap bitmap = ImageDecoder.decodeBitmap(source, (decoder, info, src) -> {
            Size size = info.getSize();
            double scale = Math.min(1, 2000.0 / Math.max(size.getWidth(), size.getHeight()));
            decoder.setTargetSize(Math.max(1, (int)(size.getWidth() * scale)), Math.max(1, (int)(size.getHeight() * scale)));
            decoder.setAllocator(ImageDecoder.ALLOCATOR_SOFTWARE);
        });
        try {
            ByteArrayOutputStream bytes = new ByteArrayOutputStream();
            if (!bitmap.compress(Bitmap.CompressFormat.WEBP, 86, bytes)) throw new IOException();
            return Base64.encodeToString(bytes.toByteArray(), Base64.NO_WRAP);
        } finally { bitmap.recycle(); }
    }
    private ChatImageScaler() {}
}
