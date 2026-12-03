import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_MOBILE_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");

/** Reads App.tsx together with all decomposed screen modules under ui/screens/. */
export function readMobileAppSource(mobileDir = DEFAULT_MOBILE_DIR) {
  const parts = [readFileSync(join(mobileDir, "App.tsx"), "utf8")];
  const screensDir = join(mobileDir, "ui/screens");
  for (const name of readdirSync(screensDir).filter(f => f.endsWith(".tsx")).sort()) {
    parts.push(readFileSync(join(screensDir, name), "utf8"));
  }
  return parts.join("\n");
}
