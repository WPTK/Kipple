import type { FetchOutcome } from "@/api/admin";
import { failureReason, midSentence, waitLine } from "@/lib/feedStatus";

// What a person who asked for a fetch is told: one reading of the server's answer for every button that asks.

/**
 * What became of the fetch. "held": Kipple leaves the site alone for a while, so nothing was asked of it (`skipped`), which is
 * neither a success nor a failure of the feed.
 */
export function refreshState(r: FetchOutcome): "pending" | "held" | "failed" | "fetched" {
  if (r.pending) return "pending";
  if (r.outcome === "skipped") return "held";
  return r.error || r.outcome === "error" ? "failed" : "fetched";
}

/** The message for a fetch of the feed `name`. `repair`: it was asked for on a feed that fails, so say whether that is over. */
export function refreshMessage(name: string, r: FetchOutcome, { repair = false }: { repair?: boolean } = {}, nowMs: number = Date.now()): { text: string; error?: true } {
  const count = `${(r.new_items ?? 0).toLocaleString()} new article${r.new_items === 1 ? "" : "s"}`;
  switch (refreshState(r)) {
    case "pending":
      return { text: `Still fetching ${name}. Check Feed health in a moment.` };
    case "held":
      return { text: `${name} was not fetched. ${waitLine(r.host_throttled_until, nowMs)}` };
    case "failed": {
      const reason = failureReason({ last_error: r.error, last_error_class: r.error_class });
      return { text: repair ? `${name} still can't be fetched: ${midSentence(reason)}.` : `Couldn't fetch ${name}. ${reason}.`, error: true };
    }
    case "fetched":
      if (repair) return { text: r.new_items ? `${name} works again: ${count}.` : `${name} works again.` };
      return { text: r.new_items ? `${name}: ${count}` : `${name}: no new articles` };
  }
}

/** The feeds a refresh of several left alone; "" for none. */
export function heldFeeds(n: number): string {
  if (n === 0) return "";
  return n === 1 ? "1 feed was not fetched because its site was busy." : `${n.toLocaleString()} feeds were not fetched because their sites were busy.`;
}

/** What happens after a feed got a new address or login: Kipple tries it at once, but a paused feed is not fetched for it. */
export const fetchAfterSave = (saved: { enabled: boolean }): string => (saved.enabled ? "Kipple is fetching it now." : "The feed is paused, so Kipple fetches it once you resume it.");
