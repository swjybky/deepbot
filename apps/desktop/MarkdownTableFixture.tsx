import { mount, Scroll, Storage, View } from "nsh";
import { MarkdownText } from "./ui/components";
import { MessageBubble } from "./ui/features/chat/MessageBubble";

const TWO_COL_TABLE = [
  "| 项目 | 这半小时做到哪了 |",
  "| --- | --- |",
  "| **DeepBot Desktop** | 已完成 `message.history` 分页与跨页引用摘要回填，正在验证 **GTK** 长对话拖选与剪贴板稳定性；查看 [变更清单](https://example.com/changelog) 和 [本地报告](/tmp/deepbot-project/report%20copy.md:12)。 |",
  "| **多机协同** | 修复 Coordinator 租约重连后的状态收敛，耗时 `38ms`，新增 4 条回归用例。 |",
  "| **文档整理** | 更新了 [Chat 地图](/tmp/deepbot-project/chat.md) 中的链接与表格规范说明，保留 100% 向后兼容。 |",
].join("\n");

const PROSE_TWO_COL = `这半小时各线进展如下：\n\n${TWO_COL_TABLE}`;
const COMPACT_TWO_COL = "| 指标 | 数值 |\n| --- | --- |\n| CPU | 12% |\n| 延迟 | 38ms |";
const THREE_COL_ALIGNED = [
  "| 模块 | 状态 | 说明 |",
  "| :--- | :---: | ---: |",
  "| 解析器 | 已完成 | 修复单换行加空格破坏表头解析，`0` 已知回退 |",
  "| 桌面表格 | 测试中 | 支持左中右对齐、行内 `code` 与 **强调** 换行 |",
].join("\n");
const WIDE_SIX_COL = [
  "| 服务模块 | 主分支提交摘要 | 运行环境 | 延迟 P95 | 负责人 | 验证结论与备注 |",
  "| --- | --- | --- | --- | --- | --- |",
  "| `gateway-core` | `commit-abcdef0123456789abcdef0123456789` | Linux GTK4 | 42ms | 小菜 | 通过全部 12 项契约校验并准备合并 |",
  "| `agent-runtime` | `https://example.com/builds/artifacts/20261126/runtime-verification-report-final` | Node 26 | 118ms | 阿明 | 等待真实长日志压力回归 |",
].join("\n");

const layoutState: {
  columnWidth: number;
  bubbles: Record<string, { width: number; height: number }>;
  realBubbleHeight: number;
} = {
  columnWidth: 0,
  bubbles: {},
  realBubbleHeight: 0,
};

function saveLayout() {
  void Storage.setItem("markdown-table-layout", JSON.stringify(layoutState));
}

function MeasuredRow(props: { id: string; text: string }) {
  return (
    <View class="max-w-[85%] flex-row items-center gap-2">
      <View
        testID={`fixture-bubble-${props.id}`}
        onLayout={({ bounds }) => {
          layoutState.bubbles[props.id] = {
            width: Math.round(bounds.size.width * 10) / 10,
            height: Math.round(bounds.size.height * 10) / 10,
          };
          saveLayout();
        }}
        class="min-w-0 max-w-[640px] shrink gap-2 rounded-[18px] bg-muted px-[15px] py-2.5"
      >
        <MarkdownText text={props.text} />
      </View>
      <View class="h-8 w-[72px] shrink-0" />
    </View>
  );
}

function Fixture() {
  return (
    <Scroll class="flex-1 bg-background">
      <View class="px-6 pt-4 pb-6">
        <View
          onLayout={({ bounds }) => {
            layoutState.columnWidth = Math.round(bounds.size.width * 10) / 10;
            saveLayout();
          }}
          class="w-full min-w-0 max-w-[960px] self-center gap-3"
        >
          <MeasuredRow id="prose-two-col" text={PROSE_TWO_COL} />
          <MeasuredRow id="table-only-long" text={TWO_COL_TABLE} />
          <MeasuredRow id="table-only-compact" text={COMPACT_TWO_COL} />
          <MeasuredRow id="three-col-aligned" text={THREE_COL_ALIGNED} />
          <MeasuredRow id="wide-six-col" text={WIDE_SIX_COL} />
          <View
            onLayout={({ bounds }) => {
              layoutState.realBubbleHeight = Math.round(bounds.size.height * 10) / 10;
              saveLayout();
            }}
          >
            <MessageBubble message={{ id: "real-two-col", role: "assistant", kind: "text", text: PROSE_TWO_COL }} />
          </View>
        </View>
      </View>
    </Scroll>
  );
}

mount(Fixture);
