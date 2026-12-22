import { View } from "nsh";
import { FOREGROUND_MAX_TURNS_LIMIT, isForegroundMaxTurns } from "../../../../../../packages/agent/src/defaults";
import { AutoField, Group, ListRow, SectionLabel, SelectField, Switch, type SelectOption } from "../../../components";
import { notify } from "../../../state/feedback";
import {
  focusDndPreset,
  formatFocusDndRemaining,
  isFocusDndActive,
  preferences,
  setFocusDndPreset,
  setPreference,
  type FocusDndPreset,
} from "../../../state/preferences";
import { command, runtime } from "../../../state/runtime";
import { DesktopPetSettings } from "./DesktopPetSettings";
import { UpdateSettings } from "./UpdateSettings";
import { VoiceSettings } from "./VoiceSettings";

const turnRange = `1–${FOREGROUND_MAX_TURNS_LIMIT}`;

const focusDndOptions: SelectOption[] = [
  { value: "off", title: "关闭" },
  { value: "30m", title: "30 分钟" },
  { value: "1h", title: "1 小时" },
  { value: "always", title: "持续开启" },
];

export function GeneralSettings() {
  const validateTurns = (value: string) => {
    if (/^[1-9][0-9]*$/.test(value) && isForegroundMaxTurns(Number(value))) return true;
    notify("error", `前台工具轮次上限必须是 ${turnRange} 的整数`);
    return false;
  };

  const focusDescription = () => {
    const until = preferences().focusDndUntil;
    if (isFocusDndActive(until)) {
      const rem = formatFocusDndRemaining(until);
      return `专注免打扰中（${rem}），已静默系统通知与宠物主动气泡`;
    }
    return "开启后静默系统通知与宠物主动气泡，定时到期自动恢复；勾选全屏与专注隐藏时将同步隐藏宠物";
  };

  return (
    <>
      <SectionLabel title="本机个人空间" first />
      <Group>
        <ListRow title="我" description="消息、事项和设置保存在这台电脑" />
        <ListRow title="外观" description="暖中性色 · 对话跟随 Bot 颜色" />
        <ListRow
          title="打开对话时展开 Bot 信息"
          description="关闭时，点击头像展开"
          trailing={
            <Switch
              label="打开对话时展开 Bot 信息"
              checked={preferences().autoOpenInfo}
              onChange={(on) => setPreference("autoOpenInfo", on)}
            />
          }
        />
      </Group>
      <UpdateSettings />
      <SectionLabel title="对话" />
      <Group>
        <ListRow
          title="前台工具轮次上限"
          description={`允许 ${turnRange} 轮，下次前台运行生效`}
          trailing={
            <View class="w-20">
              <AutoField
                label="前台工具轮次上限"
                hideLabel
                value={String(runtime().settings.foregroundMaxTurns)}
                allowEmpty
                validate={validateTurns}
                onCommit={(value) =>
                  command({ type: "settings.update", settings: { foregroundMaxTurns: Number(value) } })
                }
                testID="settings-foreground-max-turns"
              />
            </View>
          }
        />
      </Group>
      <SectionLabel title="通知与免打扰" />
      <Group>
        <ListRow
          title="桌面通知"
          description="机器人回复新消息或事项完成时提醒；关闭即全局免打扰。单 Bot 免打扰可在侧栏右键切换，审批类请求开启宠物时会双通道提醒"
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
        <ListRow
          title="专注免打扰"
          description={focusDescription()}
          trailing={
            <SelectField
              options={focusDndOptions}
              value={focusDndPreset(preferences().focusDndUntil)}
              onChange={(val) => setFocusDndPreset(val as FocusDndPreset)}
              accessibilityLabel="专注免打扰"
              testID="settings-focus-dnd"
            />
          }
        />
      </Group>
      <DesktopPetSettings />
      <VoiceSettings />
    </>
  );
}
