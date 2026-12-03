import { Scroll, Text, View, type JSX } from "nsh";
import { Modal, ModalCloseButton, NavItem, NavList } from "../../components";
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
  const current = () => sections.find((s) => s.id === settingsSection()) ?? sections[0];
  const deleteAction = createConnectorDeleteAction();
  const isOpen = () => modal() === "settings";
  return (
    <Modal open={isOpen()} onClose={closeModal} width={920} height={660} row testID="settings">
      <If when={isOpen()}>
        <View class="w-[210px] border-r border-divider px-3 py-4">
          <NavList>
            {sections.map((s) => (
              <NavItem
                label={s.id === "computer" ? "连接" : s.label}
                icon={s.icon}
                selected={settingsSection() === s.id}
                onPress={() => settingsSection.set(s.id)}
                testID={`settings-${s.id}`}
              />
            ))}
          </NavList>
        </View>
        <Scroll class="flex-1" contentClass="px-10 pb-10 pt-8">
          <Text role="header" class="mb-6 text-heading font-semibold text-foreground">
            {current().label}
          </Text>
          <View class="gap-2.5">{current().render(deleteAction)}</View>
        </Scroll>
        <ModalCloseButton onClose={closeModal} label="关闭设置" />
      </If>
    </Modal>
  );
}
