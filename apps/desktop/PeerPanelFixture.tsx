/** Remote Bot panel regression fixture (empty and populated activity/library views); never imported by the production app. */
import { host, mount, signal, View } from "nsh";
import type { PanelQuery, PanelResult, PanelTab } from "../../packages/agent/src/protocol";
import { panelResult } from "../../packages/agent/src/wire";
import { isRecord } from "../../packages/agent/src/wire-values";
import { Pressable } from "./ui/components/Pressable";
import { PeerPanel } from "./ui/components/PeerPanel";

const populated = host.params.mode === "populated";
const relayV2 = host.params.mode === "relay-v2";
const tab = signal<PanelTab>(populated || relayV2 ? "activity" : "library");
let serial = 0;
let pendingWatch: ((result: PanelResult) => void) | undefined;

host.on("push-panel", (value) => {
  if (!pendingWatch || !isRecord(value)) return;
  const candidate = { ...value, version: String(++serial) };
  if (!panelResult(candidate)) return;
  const resolve = pendingWatch;
  pendingWatch = undefined;
  resolve(candidate);
});

// Answers each initial query once, then holds the watch open until push-panel or close arrives.
const reader = () => (q: PanelQuery): Promise<PanelResult> => {
  if (q.close) {
    if (pendingWatch) {
      const resolve = pendingWatch;
      pendingWatch = undefined;
      resolve({ version: "" });
    }
    return Promise.resolve({ version: "" });
  }
  if (q.after && !q.next) {
    return new Promise((resolve) => { pendingWatch = resolve; });
  }
  const version = String(++serial);
  if (!populated && !relayV2) {
    return Promise.resolve({
      version,
      reset: true,
      rows: [],
      more: false,
      ...(q.topic === "activity" ? { sections: [{ title: "即将进行", rows: [] }] } : {}),
    });
  }
  if (relayV2) {
    if (q.topic === "activity") {
      return Promise.resolve({
        version,
        reset: true,
        rows: [
          { id: "w1", kind: "work", title: "整理远端项目资料", state: "进行中", revision: 1 },
        ],
        more: false,
        sections: [
          {
            title: "即将进行",
            rows: [
              "每日早报",
              "阶段二自动接力 · 等待「整理远端项目资料」完成",
              "暂停的接力 · 等待「整理远端项目资料」 · 已暂停",
            ],
          },
          { title: "电脑", rows: ["便携电脑 B"] },
        ],
        moreRoutines: true,
      });
    }
    if (q.topic === "routines") {
      return Promise.resolve({
        version,
        reset: true,
        rows: [
          { id: "r-relay", kind: "routine", title: "阶段二自动接力", state: "等待「整理远端项目资料」完成" },
          { id: "r-done", kind: "routine", title: "已触发的历史接力", state: "已触发" },
        ],
        more: false,
      });
    }
    if (q.topic === "routine") {
      return Promise.resolve({
        version: "item",
        reset: true,
        sections: [
          { title: "名称与状态", rows: ["阶段二自动接力", "等待「整理远端项目资料」完成"] },
          { title: "触发方式", rows: ["事项完成后（一次）", "上游事项：整理远端项目资料（进行中）"] },
          { title: "任务说明", rows: ["上游验收完成后立即汇总交付并开启阶段二发布"] },
          { title: "执行记录", rows: ["尚未触发"] },
        ],
      });
    }
    if (q.topic === "work") {
      return Promise.resolve({
        version: "item",
        reset: true,
        sections: [
          { title: "整理远端项目资料", rows: ["进行中"] },
          { title: "目标", rows: ["核对远端动态面板表现"] },
          { title: "完成后接力", rows: ["阶段二自动接力 · 等待中"] },
        ],
      });
    }
  }
  if (q.topic === "activity") {
    return Promise.resolve({
      version,
      reset: true,
      rows: [
        { id: "w1", kind: "work", title: "整理远端项目资料", state: "进行中", revision: 1 },
        { id: "w2", kind: "work", title: "等待确认发布方案", state: "等待", revision: 1 },
      ],
      more: false,
      sections: [
        { title: "即将进行", rows: ["每日早报", "每周巡检 · 已暂停"] },
        { title: "电脑", rows: ["便携电脑 B"] },
      ],
      moreRoutines: true,
    });
  }
  if (q.topic === "routines") {
    return Promise.resolve({
      version,
      reset: true,
      rows: [
        { id: "r1", kind: "routine", title: "每日早报", state: "已启用" },
        { id: "r2", kind: "routine", title: "每周巡检", state: "已暂停" },
      ],
      more: false,
    });
  }
  if (q.topic === "work") {
    return Promise.resolve({
      version: "item",
      reset: true,
      sections: [
        { title: "整理远端项目资料", rows: ["进行中"] },
        { title: "目标", rows: ["核对远端动态面板表现"] },
      ],
    });
  }
  return Promise.resolve({ version, reset: true, rows: [], more: false });
};

function Fixture() {
  return <View class="flex-1 gap-3 bg-background p-6">
    <Pressable testID="show-activity" onPress={() => tab.set("activity")}><View class="h-6 w-6"/></Pressable>
    <PeerPanel scope="peer-fixture" tab={tab()} online canInspectRoutine={relayV2} reader={reader}/>
  </View>;
}
mount(Fixture);
