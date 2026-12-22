/** Update settings fixture that records the commands it sends; never imported by the production app. */
import { host, mount, Storage, View } from "nsh";
import type { UpdateState } from "../../packages/agent/src/protocol";
import { UpdateSettings } from "./ui/features/settings/sections/UpdateSettings";
import { setAgentTransport } from "./ui/services/agent";
import { receiveAppUpdate } from "./ui/state/app-update";

const sent: string[] = [];
setAgentTransport({
  start() {},
  send(line) { sent.push(JSON.parse(line).type); void Storage.setItem("sent", JSON.stringify(sent)); },
  next: () => new Promise(() => {}),
});
host.on("update", (value) => receiveAppUpdate(value as UpdateState));

mount(() => <View class="flex-1 gap-2 bg-background p-6"><UpdateSettings /></View>);
