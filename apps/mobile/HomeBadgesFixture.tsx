// Fixture for verifying mobile HomeScreen dual avatar badges (88px pinned lg + 56px list md).
import { mount, Scroll, Text, token, View } from "nsh";
import { UnreadBadge } from "../desktop/ui/components/UnreadBadge";
import { resolveWorkBadge, WorkBadge } from "../desktop/ui/components/WorkBadge";
import type { BotItem } from "./ui/client";
import { Avatar } from "./ui/screens/shared";

const makeBot = (id: string, name: string, color: string, runningWorkCount = 0): BotItem => ({
  id,
  threadId: `dm:${id}`,
  hostId: "host-pc",
  epoch: 1,
  name,
  shape: "jelly",
  color,
  summary: "最近动态",
  time: 100,
  pinnedAt: 0,
  createdAt: 1,
  runningWorkCount,
});

const pinnedCases = [
  { bot: makeBot("pin-run", "小波", "#13C16F", 2), unread: 0, offline: false },
  { bot: makeBot("pin-dual", "设计助手", "#1E86FC", 3), unread: 12, offline: false },
  { bot: makeBot("pin-idle", "空闲助手", "#905AFA", 0), unread: 0, offline: false },
] as const;

const rowCases = [
  { bot: makeBot("row-cap", "研发集群", "#FB2C3F", 11), unread: 128, offline: false },
  { bot: makeBot("row-offline", "离线电脑", "#959595", 4), unread: 2, offline: true },
] as const;

function HomeBadgesFixture() {
  return (
    <Scroll class="flex-1 bg-background" contentClass="gap-4 px-4 py-4">
      <View class="flex-row flex-wrap justify-center gap-2" testID="mobile-fixture-pinned">
        {pinnedCases.map(({ bot, unread, offline }) => {
          const badge = resolveWorkBadge(offline ? 0 : (bot.runningWorkCount ?? 0), "running");
          return (
            <View class="w-[30%] items-center gap-1" testID={`mobile-fixture-bot-${bot.id}`}>
              <View class="relative">
                <Avatar bot={bot} size={88} mood={badge.kind === "count" ? "working" : "resting"} />
                <WorkBadge display={badge} size="lg" ringColor={token("background")} testID={`mobile-work-badge-${bot.id}`} />
                <UnreadBadge count={unread} size="lg" ringColor={token("background")} testID={`mobile-unread-${bot.id}`} />
              </View>
              <Text class="text-meta font-medium text-foreground">{bot.name}</Text>
            </View>
          );
        })}
      </View>
      <View class="gap-2" testID="mobile-fixture-rows">
        {rowCases.map(({ bot, unread, offline }) => {
          const badge = resolveWorkBadge(offline ? 0 : (bot.runningWorkCount ?? 0), "running");
          return (
            <View class="flex-row items-center gap-3.5 rounded-card px-1.5 py-3" testID={`mobile-fixture-bot-${bot.id}`}>
              <View class="relative">
                <Avatar bot={bot} size={56} mood={offline ? "offline" : badge.kind === "count" ? "working" : "resting"} />
                <WorkBadge display={badge} size="md" ringColor={token("background")} testID={`mobile-work-badge-${bot.id}`} />
                <UnreadBadge count={unread} size="md" ringColor={token("background")} testID={`mobile-unread-${bot.id}`} />
              </View>
              <Text class="text-subhead font-semibold text-foreground">{bot.name}</Text>
            </View>
          );
        })}
      </View>
    </Scroll>
  );
}

mount(HomeBadgesFixture);
