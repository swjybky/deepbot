import { mount } from "nsh";
import { HerdrCodeViewer } from "../../ui/features/herdr/dock/HerdrCodeViewer";
import { toggleHerdrDock } from "../../ui/state/herdr-dock";
import { appSurface } from "../../ui/state/ui";

appSurface.set("herdr");
toggleHerdrDock();
const code = Array.from({ length: 150 }, (_, i) => `export const item${i + 1} = ${i + 1};`).join("\n");
mount(() => <HerdrCodeViewer place="workspace:demo" path="src/demo.ts" content={code} />);
