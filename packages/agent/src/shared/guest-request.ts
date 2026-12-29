import { createHash } from "crypto";

/** The owner isolates retries by grant. The sending desktop needs the same key before the first echo. */
export function guestRequestId(grantId: string, requestId: string): string {
  return `share:${grantId}:${createHash("sha256").update(requestId).digest("hex")}`;
}
