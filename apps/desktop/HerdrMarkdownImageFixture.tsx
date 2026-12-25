/** Headless UI fixture verifying MarkdownText + createHerdrMarkdownImageSource end-to-end. */
import { mount, Scroll, View } from "nsh";
import { MarkdownText } from "./ui/components/MarkdownText";
import { createHerdrMarkdownImageSource } from "./ui/features/herdr/herdr-markdown-images";

const TINY_PNG_BYTES = new Uint8Array([
  137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0, 31, 21, 196,
  137, 0, 0, 0, 13, 73, 68, 65, 84, 120, 156, 99, 248, 255, 255, 63, 0, 5, 254, 2, 254, 167, 53, 129, 132, 0, 0, 0, 0,
  73, 69, 78, 68, 174, 66, 96, 130,
]);

const fixtureSource = createHerdrMarkdownImageSource(
  {
    bridge: { url: "http://127.0.0.1:43123", token: "fixture-token" },
    cwd: "/home/dev/project",
    home: "/home/dev",
  },
  async (input, init) => {
    if (input.includes("missing.png")) {
      return new Response(null, { status: 404 });
    }
    return new Response(init?.method === "HEAD" ? null : TINY_PNG_BYTES, {
      status: 200,
      headers: { "content-type": "image/png", "content-length": String(TINY_PNG_BYTES.byteLength) },
    });
  },
);

const SAMPLE_MD = [
  "Herdr 正文排版保持正常，并保留 [说明链接](https://example.com/docs)：",
  "",
  "![绝对路径截图](/home/dev/project/shots/abs.png)",
  "",
  "![相对路径示意图](./shots/rel.png)",
  "",
  "![file协议截图](file:///var/tmp/demo/shot.png)",
  "",
  "![缺失图片](./shots/missing.png)",
  "",
  "```ts",
  "const ready = true;",
  "```",
].join("\n");

function Fixture() {
  return (
    <Scroll class="flex-1 bg-background" contentClass="p-6" testID="herdr-md-fixture">
      <View class="w-full gap-2">
        <MarkdownText variant="document" text={SAMPLE_MD} imageSource={fixtureSource} imageReady maxImageWidth={240} />
      </View>
    </Scroll>
  );
}

mount(Fixture);
