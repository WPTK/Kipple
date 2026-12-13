import { useQuery } from "@tanstack/react-query";
import { readItems } from "@/api/queries";

/**
 * Whether one feed holds no article at all, read, unread or muted. The Unread list of a feed is empty both when
 * everything is read and when nothing was ever fetched, and only a look at All and at Muted tells them apart (All leaves
 * out the muted ones: a feed whose articles all match a mute rule has been fetched). `enabled` is false until the list is
 * empty; the answer is asked again when the feed's unread count changes (an arrival). On All the list is already known to
 * be empty, so only Muted is looked at.
 */
export function useFeedEmpty(feed: string | undefined, unread: number, enabled: boolean, view: "unread" | "all" = "unread"): boolean {
  const on = enabled && !!feed;
  const q = useQuery({
    queryKey: ["feed-empty", feed, unread, view],
    queryFn: async ({ signal }) => {
      for (const v of view === "all" ? (["muted"] as const) : (["all", "muted"] as const)) {
        if ((await readItems({ view: v, feed }, "", 1, signal, { fresh: true, quiet: true })).page.items.length > 0) return false;
      }
      return true;
    },
    enabled: on,
    staleTime: 0,
    retry: false,
  });
  return on && q.data === true;
}
