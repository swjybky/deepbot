import { View } from "nsh";
import { Button, Group, ListRow, SectionLabel } from "../../../components";
import {
  appUpdate, appUpdateDescription, checkAppUpdate, installAppUpdate, restartForUpdate,
} from "../../../state/app-update";
import { openExternal } from "../../../state/runtime";

export function UpdateSettings() {
  const version = () => appUpdate().currentVersion;
  const busy = () => ["checking", "downloading", "installing", "restarting"].includes(appUpdate().phase);
  const action = () => {
    const { phase, method, downloadUrl } = appUpdate();
    if (phase === "installed" || phase === "restarting") return { label: "立即重启", run: restartForUpdate };
    if (phase === "available" && method === "install") return { label: "更新", run: installAppUpdate };
    if (phase === "available" && downloadUrl) return { label: "下载", run: () => { void openExternal(downloadUrl); } };
    return { label: phase === "error" ? "重试" : "检查更新", run: checkAppUpdate };
  };
  return (
    <>
      <SectionLabel title="软件更新" />
      <Group>
        <ListRow
          testID="settings-update"
          title={version() ? `DeepBot ${version()}` : "DeepBot"}
          description={appUpdateDescription(appUpdate())}
          trailing={
            <If when={!!version()}>
              <View class="flex-row items-center gap-2">
                <If when={appUpdate().phase === "available" && !!appUpdate().notesUrl}>
                  <Button label="更新说明" size="sm" variant="ghost" testID="settings-update-notes" onPress={() => { void openExternal(appUpdate().notesUrl!); }} />
                </If>
                <Button label={action().label} size="sm" disabled={busy()} testID="settings-update-action" onPress={() => action().run()} />
              </View>
            </If>
          }
        />
      </Group>
    </>
  );
}
