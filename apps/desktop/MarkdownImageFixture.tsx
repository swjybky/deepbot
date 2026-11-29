/** Headless/UI fixture verifying MarkdownImage fallback behavior with and without a source. */
import { mount, signal, View } from "nsh";
import { MarkdownImage, type MarkdownImageSource } from "./ui/components/MarkdownImage";

const retryCount = signal(0);

const failingSource: MarkdownImageSource = {
  scopeKey: "fixture-fail",
  load(_imageKey, update) {
    const n = retryCount() + 1;
    retryCount.set(n);
    update(
      n === 1
        ? { status: "error", message: "找不到文件" }
        : {
            status: "ready",
            file: {
              meta: { name: "recovered.png", kind: "image", mime: "image/png", bytes: 4, originalBytes: 4, truncated: false, version: "1" },
              content: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mNk+A8AAwUBAO+ip1sAAAAASUVORK5CYII=",
            },
          },
    );
    return () => {};
  },
};

function Fixture() {
  return (
    <View class="flex-1 gap-4 bg-background p-6">
      <MarkdownImage image={{ src: "sample.png", alt: "架构图" }} maxWidth={400} maxHeight={320} testID="md-no-source" />
      <MarkdownImage image={{ src: "retry.png", alt: "重试图片" }} maxWidth={400} maxHeight={320} source={failingSource} testID="md-with-source" />
    </View>
  );
}

mount(Fixture);
