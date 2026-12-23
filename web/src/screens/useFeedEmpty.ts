import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { readItems } from "@/api/queries";

/**
 * Whether one feed holds no article at all, read, unread or muted. The Unread list of a feed is empty both when
 * everything is read and when nothing was ever fetched, and only a look at All and at Muted tells them apart (All leaves
 * out the muted ones: a feed whose articles all match a mute rule has been fetched). Undefined until the first look has
 * answered; a look that fails tells nothing, so it counts as no. `enabled` is false until the list is empty; the look is
 * taken again when the list was read again and the server knew of newer articles then (`asOf`), and the last answer stands
 * meanwhile. `allSeen`: All is already known to be empty, so only Muted is looked at.
 */
export function useFeedEmpty(feed: string | undefined, asOf: string | undefined, enabled: boolean, allSeen: boolean): boolean | undefined {
  const on = enabled && !!feed;
  const q = useQuery({
    queryKey: ["feed-empty", feed, asOf, allSeen],
    queryFn: async ({ signal }) => {
      for (const v of allSeen ? (["muted"] as const) : (["all", "muted"] as const)) {
        if ((await readItems({ view: v, feed }, "", 1, signal, { fresh: true, quiet: true })).page.items.length > 0) return false;
      }
      return true;
    },
    enabled: on,
    placeholderData: keepPreviousData,
    staleTime: 0,
    retry: false,
  });
  return on && (q.isPending ? undefined : q.data === true);
}
