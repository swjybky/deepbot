import { host, mount, View } from "nsh";
import { FeedbackHost } from "../../ui/components";
import { codeReference } from "../../ui/features/herdr/dock/herdr-file-ref";
import { HerdrChatView } from "../../ui/features/herdr/HerdrChatView";
import { herdrAttachments, herdrFileRefs, herdrReplyQuote, requestHerdrComposerFocus, selectedHerdrPaneId } from "../../ui/state/herdr";

selectedHerdrPaneId.set("test-editor");
host.on("references", () => {
  herdrFileRefs.set([
    codeReference("src/demo.ts", { startLine: 1, endLine: 1 }),
    codeReference("src/demo.ts", { startLine: 3, endLine: 4 }),
  ]);
});
host.on("quote", () => {
  herdrReplyQuote.set({
    source: "file", filePath: "src/demo.ts", startLine: 10, endLine: 15,
    text: "first\nsecond\nthird\nfourth\nfifth\nsixth",
  });
  requestHerdrComposerFocus();
});
host.on("upload", () => herdrAttachments.set([{ id: "upload", name: "notes.txt", uploading: true, path: "" }]));
host.on("reply", () => herdrReplyQuote.set({ text: "普通消息" }));
mount(() => <View class="flex-1"><HerdrChatView /><FeedbackHost /></View>);
