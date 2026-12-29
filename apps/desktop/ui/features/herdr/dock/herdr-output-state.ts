import { computed, signal } from "nsh";
import { herdrChat, selectedHerdrArchiveId, selectedHerdrPaneId, type HerdrChatItem, type HerdrSubagentModalTarget } from "../../../state/herdr";
import { activeHerdrFilesCwd } from "../../../state/herdr-dock";
import { collectOutputs, fileEvents, type FileEvent } from "./herdr-outputs";
import { subagents } from "./herdr-subagents";

const chat = computed(() => {
  const state = herdrChat();
  if (selectedHerdrArchiveId()) return state.archiveId === selectedHerdrArchiveId() ? state : null;
  return !state.archiveId && state.paneId === selectedHerdrPaneId() ? state : null;
});
export const conversationKey = computed(() => JSON.stringify([chat()?.paneId, chat()?.archiveId, chat()?.sessionId]));
export const dockAgents = computed(() => subagents(chat()?.items ?? []));

// Keep only path metadata from pages already fetched by the Phase 2 detail dialog.
const detail = signal({ key: "", events: new Map<string, FileEvent[]>() });
export function rememberAgentFiles(target: HerdrSubagentModalTarget, items: HerdrChatItem[]) {
  const current = chat();
  if (!current || current.paneId !== target.paneId || current.archiveId !== target.archiveId) return;
  const key = conversationKey();
  const events = new Map(detail().key === key ? detail().events : []);
  events.set(target.toolId, fileEvents(items));
  detail.set({ key, events });
}

export const dockOutputs = computed(() => collectOutputs(
  chat()?.items ?? [], activeHerdrFilesCwd(), dockAgents(),
  detail().key === conversationKey() ? detail().events : undefined,
));
