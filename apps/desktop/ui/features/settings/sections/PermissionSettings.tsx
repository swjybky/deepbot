import { Text } from "nsh";
import { Group, ListRow, SectionLabel, Switch } from "../../../components";
import { herdrApprovalPermission, permissionList, setPermission } from "../../../state/preferences";

import { runtime } from "../../../state/runtime";

export function PermissionSettings() {
  return (
    <>
      <SectionLabel title="Bot 可以做什么" first />
      <Group>
        {permissionList.map((perm) => (
          <ListRow
            title={perm.label}
            description={perm.description}
            trailing={
              <Switch
                label={perm.label}
                checked={Boolean(runtime().settings.permissions[perm.id])}
                onChange={(on) => setPermission(perm.id, on)}
              />
            }
          />
        ))}
      </Group>
      <Text class="text-caption text-muted-foreground">Bot 的后台分身直接在本机运行命令，这些开关对它只写进派工要求，不由代码拦截</Text>
      <SectionLabel title="执行器权限审批" />
      <Group>
        <ListRow
          title={herdrApprovalPermission.label}
          description={herdrApprovalPermission.description}
          trailing={
            <Switch
              label={herdrApprovalPermission.label}
              checked={Boolean(runtime().settings.permissions.herdrBotApproval)}
              onChange={(on) => setPermission("herdrBotApproval", on)}
            />
          }
        />
      </Group>
      <Text class="text-caption text-muted-foreground">默认关闭，全部由你本人审批；对本机 Herdr、T3 Code 与 OpenCode Rune 派工生效，高风险及远端执行器操作仍由你本人审批</Text>
    </>
  );
}
