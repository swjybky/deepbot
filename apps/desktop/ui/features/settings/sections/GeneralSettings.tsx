import { View } from "nsh";
import { FOREGROUND_MAX_TURNS_LIMIT, isForegroundMaxTurns } from "../../../../../../packages/agent/src/defaults";
import { AutoField, Group, ListRow, SectionLabel, Switch } from "../../../components";
import { notify } from "../../../state/feedback";
import { preferences, setPreference } from "../../../state/preferences";
import { command, runtime } from "../../../state/runtime";

const turnRange = `1–${FOREGROUND_MAX_TURNS_LIMIT}`;

export function GeneralSettings() {
  const validateTurns = (value: string) => {
    if (/^[1-9][0-9]*$/.test(value) && isForegroundMaxTurns(Number(value))) return true;
    notify("error", `前台工具轮次上限必须是 ${turnRange} 的整数`);
    return false;
  };
  return <>
    <SectionLabel title="本机个人空间" first />
    <Group>
      <ListRow title="我" description="消息、事项和设置保存在这台电脑" />
      <ListRow title="外观" description="暖中性色 · 对话跟随 Bot 颜色" />
      <ListRow title="打开对话时展开 Bot 信息" description="关闭时，点击头像展开" trailing={<Switch label="打开对话时展开 Bot 信息" checked={preferences().autoOpenInfo} onChange={(on) => setPreference("autoOpenInfo", on)} />} />
    </Group>
    <SectionLabel title="对话" />
    <Group>
      <ListRow title="前台工具轮次上限" description={`允许 ${turnRange} 轮，下次前台运行生效`} trailing={
        <View class="w-20">
          <AutoField label="前台工具轮次上限" hideLabel value={String(runtime().settings.foregroundMaxTurns)}
            allowEmpty validate={validateTurns}
            onCommit={(value) => command({ type: "settings.update", settings: { foregroundMaxTurns: Number(value) } })}
            testID="settings-foreground-max-turns" />
        </View>
      } />
    </Group>
    <SectionLabel title="系统通知" />
    <Group>
      <ListRow
        title="桌面通知"
        description="机器人回复新消息或事项完成时发送系统提醒；关闭即免打扰"
        trailing={
          <Switch
            label="桌面通知"
            checked={preferences().desktopNotifications}
            onChange={(on) => setPreference("desktopNotifications", on)}
            testID="settings-notifications-enabled"
          />
        }
      />
      <ListRow
        title="仅在窗口未聚焦时提醒"
        description="开启后，仅在切换出 DeepBot 或处于后台时提醒；关闭时，其他 Bot 的新动态也会提醒"
        trailing={
          <Switch
            label="仅在窗口未聚焦时提醒"
            checked={preferences().desktopNotificationsOnlyWhenInactive}
            disabled={!preferences().desktopNotifications}
            onChange={(on) => setPreference("desktopNotificationsOnlyWhenInactive", on)}
            testID="settings-notifications-inactive-only"
          />
        }
      />
    </Group>
  </>;
}
