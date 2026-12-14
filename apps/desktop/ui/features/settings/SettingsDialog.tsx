import { Scroll, signal, Text, View, type JSX } from "nsh";
import { DirectionalPane, Modal, ModalCloseButton, MOTION_MS, NavItem, NavList } from "../../components";
import type { IconName } from "../../theme/icons";
import { closeModal, modal, settingsSection, type SettingsSection } from "../../state/ui";
import { ComputerSettings } from "./sections/ComputerSettings";
import { GeneralSettings } from "./sections/GeneralSettings";
import { PermissionSettings } from "./sections/PermissionSettings";
import { ModelSettings } from "./sections/ModelSettings";
import { AgentSettings } from "./sections/AgentSettings";
import { ExecutorPage } from "./sections/ExecutorPage";
import { ToolSettings } from "./sections/ToolSettings";
import { SkillSettings } from "./sections/SkillSettings";
import { createConnectorDeleteAction, type ConnectorDeleteAction } from "./sections/connector-delete";

const sections = [
  { id: "general", label: "通用", icon: "settings", render: () => <GeneralSettings /> },
  { id: "models", label: "模型", icon: "model", render: () => <ModelSettings /> },
  { id: "agents", label: "智能体", icon: "terminal", render: () => <AgentSettings /> },
  { id: "executors", label: "执行器", icon: "play", render: (deleteAction: ConnectorDeleteAction) => <ExecutorPage deleteAction={deleteAction} /> },
  { id: "tools", label: "工具", icon: "plug", render: (deleteAction: ConnectorDeleteAction) => <ToolSettings deleteAction={deleteAction} /> },
  { id: "skills", label: "技能", icon: "skill", render: () => <SkillSettings /> },
  { id: "computer", label: "电脑", icon: "monitor", render: () => <ComputerSettings /> },
  { id: "permissions", label: "权限", icon: "shield", render: () => <PermissionSettings /> },
] as const satisfies readonly { id: SettingsSection; label: string; icon: IconName; render: (deleteAction: ConnectorDeleteAction) => JSX.Element }[];

/** 我的设置: a 920×660 modal with its categories on the left and the chosen one on the right. */
export function SettingsDialog() {
  const activeIndex = () => Math.max(0, sections.findIndex((s) => s.id === settingsSection()));
  const current = () => sections[activeIndex()] ?? sections[0];
  const direction = signal(1);
  const selectSection = (id: SettingsSection) => {
    const nextIdx = sections.findIndex((s) => s.id === id);
    const prevIdx = activeIndex();
    if (nextIdx >= 0 && nextIdx !== prevIdx) direction.set(nextIdx > prevIdx ? 1 : -1);
    settingsSection.set(id);
  };
  const deleteAction = createConnectorDeleteAction();
  const isOpen = () => modal() === "settings";
  return (
    <Modal open={isOpen()} onClose={closeModal} width={920} height={660} row testID="settings">
      <If when={isOpen()}>
        <View class="w-[210px] border-r border-divider px-3 py-4">
          <NavList activeIndex={activeIndex()}>
            {sections.map((s) => (
              <NavItem
                label={s.id === "computer" ? "连接" : s.label}
                icon={s.icon}
                selected={settingsSection() === s.id}
                slidingIndicator
                onPress={() => selectSection(s.id)}
                testID={`settings-${s.id}`}
              />
            ))}
          </NavList>
        </View>
        <Scroll testID="settings-scroll" class="flex-1" contentClass="px-10 pb-10 pt-8">
          <DirectionalPane keyValue={current().id} direction={direction()} axis="y" distance={14} duration={MOTION_MS.desktop.tab}>
            <Text role="header" class="mb-6 text-heading font-semibold text-foreground">
              {current().label}
            </Text>
            <View class="gap-2.5">{current().render(deleteAction)}</View>
          </DirectionalPane>
        </Scroll>
        <ModalCloseButton onClose={closeModal} label="关闭设置" />
      </If>
    </Modal>
  );
}
