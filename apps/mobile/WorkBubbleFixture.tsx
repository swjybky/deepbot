// Fixture for mobile chat work-linked bubbles (delivery vs receipt), long title truncation, achromatic/chromatic bot colors, and long-press preview.
import { host, mount, Scroll, View } from "nsh";
import type { BotItem, Line } from "./ui/client";
import { FloatingMessagePreview, MobileMessageBubble } from "./ui/screens/MessageBubble";

const baseBot: BotItem = {
  id: "xiaobo",
  threadId: "dm:xiaobo",
  hostId: "host-pc",
  epoch: 1,
  name: "小波",
  shape: "jelly",
  color: "#2183F2",
  summary: "",
  time: 100,
  pinnedAt: 0,
  createdAt: 1,
};

const previewMode = typeof host.params.previewMode === "string" ? host.params.previewMode : "";

const samples: readonly { bot: BotItem; msg: Line }[] = [
  {
    bot: { ...baseBot, color: "#2183F2" },
    msg: {
      id: "receipt-start",
      mine: false,
      kind: "text",
      text: "已发起事项，完成后告诉你",
      time: 101,
      workId: "w-1",
      workTitle: "修复图片粘贴与发送",
      workRole: "receipt",
    },
  },
  {
    bot: { ...baseBot, color: "#2183F2" },
    msg: {
      id: "delivery-blue",
      mine: false,
      kind: "result",
      text: "已完成修复并验证通过：\n- 支持剪贴板图片粘贴\n- 补齐回归测试",
      time: 102,
      workId: "w-1",
      workTitle: "修复图片粘贴与发送",
      workRole: "delivery",
    },
  },
  {
    bot: { ...baseBot, color: "#1DB863" },
    msg: {
      id: "delivery-long-green",
      mine: false,
      kind: "result",
      text: "长标题交付测试，确认手机窄屏下单行自然省略且不撑破气泡。",
      time: 103,
      workId: "w-2",
      workTitle: "统一移动端与桌面端聊天气泡事项交付与事项动态整套视觉规范对齐及边界回归验证",
      workRole: "delivery",
    },
  },
  {
    bot: { ...baseBot, color: "#F26A1B" },
    msg: {
      id: "receipt-long",
      mine: false,
      kind: "notice",
      text: "验收未通过：缺少窄屏省略与亮暗色对比度验证",
      time: 104,
      workId: "w-2",
      workTitle: "多端同步\n长标题事项动态标签省略验证与小屏适配检查",
      workRole: "receipt",
    },
  },
  {
    bot: { ...baseBot, color: "#141414" },
    msg: {
      id: "delivery-black",
      mine: false,
      kind: "result",
      text: "黑色 Bot 交付卡片使用中性提亮底色与深色文字，与普通气泡清晰区分。",
      time: 105,
      workId: "w-3",
      workTitle: "梳理发布清单",
      workRole: "delivery",
    },
  },
  {
    bot: { ...baseBot, color: "#2183F2" },
    msg: {
      id: "delivery-legacy",
      mine: false,
      kind: "result",
      text: "旧版未显式携带 workRole 的结果消息，按 kind=result 回退为事项交付。",
      time: 106,
      workId: "w-4",
      workTitle: "整理会议纪要",
    },
  },
  {
    bot: { ...baseBot, color: "#2183F2" },
    msg: {
      id: "ordinary-bot",
      mine: false,
      kind: "text",
      text: "这是一条普通聊天回复，不附带事项标签。",
      time: 107,
    },
  },
  {
    bot: { ...baseBot, color: "#2183F2" },
    msg: {
      id: "user-msg",
      mine: true,
      kind: "text",
      text: "帮我看看手机端交付样式",
      time: 108,
      workId: "w-1",
      workTitle: "用户消息不应显示事项标签",
      workRole: "delivery",
    },
  },
];

function Fixture() {
  return (
    <View class="flex-1 bg-background" testID="work-bubble-fixture">
      <Scroll class="min-h-0 flex-1" contentStyle={{ padding: 16 }}>
        <View class="w-full gap-3">
          {samples.map(({ bot, msg }) => (
            <MobileMessageBubble
              msg={msg}
              bot={bot}
              online={true}
              listWidth={358}
              accent={bot.color}
              onLongPress={() => {}}
              resultRef={() => {}}
            />
          ))}
          <If when={previewMode === "delivery" || previewMode === "receipt"}>
            {() => {
              const target = previewMode === "delivery" ? samples[1]! : samples[0]!;
              return (
                <View class="w-full gap-2 pt-2">
                  <FloatingMessagePreview
                    msg={target.msg}
                    accent={target.bot.color}
                    maxBubbleHeight={220}
                    maxLines={5}
                    truncated={false}
                    previewText={target.msg.text}
                    onHeight={() => {}}
                  />
                </View>
              );
            }}
          </If>
        </View>
      </Scroll>
    </View>
  );
}

mount(Fixture);
