import { ApiError } from "@/api/client";
import type { Feed, Scope } from "@/api/types";
import { canFetch, failureCopy, failureLine, showsFailure } from "@/lib/feedStatus";
import { READING_LENGTH_LABELS, type SectionLength } from "@/lib/readingLength";

/** What an empty list says, and the one next step it offers: show everything, drop the length picked, or add a feed. */
export interface EmptyCopy {
  title: string;
  body: string;
  health?: boolean;
  next?: "all" | "length" | "add" | "refresh";
}

/**
 * What an empty list says. `feed` is the one feed a feed list shows: a failing feed says why instead of "All caught up"
 * (issue #476). `scopeFeeds` is how many feeds the list covers (a folder with none cannot have articles), so the reason
 * given is the real one, not the view's.
 */
export function emptyCopy(
  scope: Scope,
  pendingNew = 0,
  feed?: Feed,
  scopeFeeds?: number,
  /** `feedEmpty`: the feed's list holds no article at all. `filling`: the list loads the arrivals by itself, so no tap is asked. */
  state: { feedEmpty?: boolean; filling?: boolean } = {},
): EmptyCopy {
  if (scope.q) {
    // Only a search narrowed to a feed or folder has a wider place to try (the chip on the Search screen widens it).
    const narrowed = scope.feed || scope.folder;
    return { title: `No results for "${scope.q}"`, body: narrowed ? "Try fewer words, or search the whole library." : "Try fewer words." };
  }
  const noFeeds = !!scope.folder && scopeFeeds === 0;
  const filling = scope.view === "unread" && !scope.after && pendingNew > 0 && !!state.filling;
  // With no feeds, no article at all or articles about to load, the length picked is not why the list is empty.
  if (scope.length && !noFeeds && !(scope.feed && state.feedEmpty) && !filling) return lengthCopy(scope, scope.length, pendingNew, feed);
  if (scope.after) return { title: "Nothing new", body: "Nothing has arrived since you last looked." };
  if (scope.view === "muted") return { title: "Nothing muted", body: "No filter has muted an article yet." };
  if (scope.view === "starred") return { title: "No starred articles", body: "Star an article to keep it here." };
  if (noFeeds) return { title: "This folder has no feeds", body: "Move a feed here or add one.", next: "add" };
  // The server sends last_error only while the feed is failing. New articles waiting mean a fetch has worked since.
  const failure = feed && showsFailure(scope.view, pendingNew, feed) ? failureCopy(feed) : null;
  if (failure) return { title: failure.title, body: failure.body, health: true };
  // A feed that has never given an article has nothing to catch up on, whichever view shows it. Whether it was fetched and
  // holds none, or not fetched yet, is not known here: the words are true for both.
  if (scope.feed && state.feedEmpty) {
    // A gone feed keeps its error and is told of above, so a feed that is switched off here is a paused one.
    if (feed && !canFetch(feed)) return { title: "No articles yet", body: "This feed is paused. Resume it in Feed health to fetch its articles." };
    return { title: "No articles yet", body: "Kipple has found no articles in this feed so far.", next: "refresh" };
  }
  if (scope.view === "unread") {
    if (filling) {
      return { title: "Loading new articles", body: `${pendingNew.toLocaleString()} new article${pendingNew === 1 ? "" : "s"} arrived.` };
    }
    return pendingNew > 0
      ? { title: "All caught up", body: waitingText(pendingNew) }
      : { title: "All caught up", body: "No unread articles.", next: "all" };
  }
  const from = scope.feed ? "this feed" : scope.folder ? "the feeds of this folder" : "your feeds";
  return { title: "No articles yet", body: `Kipple has found no articles in ${from} so far.` };
}

const waitingText = (n: number): string => `${n.toLocaleString()} new article${n === 1 ? "" : "s"} arrived. Tap the title to load ${n === 1 ? "it" : "them"}.`;

/** A list with a length picked and nothing of that length: articles of other lengths may well be there, so only the length is blamed. */
function lengthCopy(scope: Scope, length: SectionLength, pendingNew: number, feed: Feed | undefined): EmptyCopy {
  const kind = scope.after ? "new " : scope.view === "all" ? "" : `${scope.view} `;
  const where = scope.feed ? "in this feed" : scope.folder ? "in this folder" : "here";
  const failing = !!feed && (scope.view === "all" || scope.view === "unread") && showsFailure(scope.view, pendingNew, feed);
  const also = failing ? failureLine(feed) : scope.view === "unread" && !scope.after && pendingNew > 0 ? waitingText(pendingNew) : "";
  return {
    title: "No articles of this length",
    body: [`No ${kind}article ${where} is ${READING_LENGTH_LABELS[length].toLowerCase()}.`, also].filter(Boolean).join(" "),
    health: failing || undefined,
    next: "length",
  };
}

/** The line under the last row of a list that has been read to its end. Worded like the empty state: it names the list. */
export function endCopy(scope: Scope): string {
  if (scope.q) return "End of results";
  if (scope.after) return "End of new articles";
  if (scope.view === "muted") return "End of muted";
  if (scope.view === "starred") return "End of starred";
  return scope.view === "unread" ? "End of unread" : "End of articles";
}

/** What a search that came back 422 says: the server's own message, or a plain one. */
export function tooBroadMessage(e: unknown): string | null {
  if (!(e instanceof ApiError) || e.status !== 422 || e.code !== "search_too_broad") return null;
  const m = e.body && typeof e.body.message === "string" ? e.body.message : "";
  return m || "That search matches too much. Add a longer or more specific word.";
}
