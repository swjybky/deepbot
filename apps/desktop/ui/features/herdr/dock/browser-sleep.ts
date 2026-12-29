import type { HerdrDockTab } from "../../../state/herdr-dock";

export const sleepAfter = 20 * 60_000;
const hiddenLimit = 3;

// Activation, hiding and expiration are one transition. An expired tab stays
// asleep when a newer sibling closes, until explicitly selected again.
export function governBrowserTabs(tabs: HerdrDockTab[], active: string | undefined, now: number) {
  const hidden: HerdrDockTab[] = [];
  const changes = new Map<string, HerdrDockTab>();
  let audio = 0;
  let underPressure = false;
  for (const tab of tabs) {
    if (tab.kind !== "browser") continue;
    if (active === tab.id) {
      if (tab.sleeping || tab.hiddenAt !== undefined) changes.set(tab.id, { ...tab, sleeping: false, hiddenAt: undefined });
    } else if (tab.sleeping) {
      underPressure = true;
    } else if (tab.audio) {
      audio++;
    } else if (tab.url) {
      const background = tab.hiddenAt === undefined ? { ...tab, hiddenAt: now } : tab;
      if (background !== tab) changes.set(tab.id, background);
      hidden.push(background);
    }
  }
  hidden.sort((a, b) => b.hiddenAt! - a.hiddenAt!);
  // WebKitGTK can retain a spare content process after teardown. On repeated
  // overflow keep the most recent background page and free the rest in a batch.
  let budget = Math.max(0, hiddenLimit - audio);
  if (underPressure && hidden.length > budget) budget = Math.min(1, budget);
  hidden.forEach((tab, i) => {
    if (i >= budget || now - tab.hiddenAt! >= sleepAfter) changes.set(tab.id, { ...tab, sleeping: true });
  });
  return changes.size ? tabs.map(tab => changes.get(tab.id) ?? tab) : tabs;
}
