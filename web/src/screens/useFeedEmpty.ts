import { useQuery } from "@tanstack/react-query";
import { readItems } from "@/api/queries";

/**
 * Whether one feed holds no article at all, read or not. The Unread list of a feed is empty both when everything is read
 * and when nothing was ever fetched, and only a look at All tells them apart. `enabled` is false until the list is
 * empty; the answer is asked again when the feed's unread count changes (an arrival).
 */
export function useFeedEmpty(feed: string | undefined, unread: number, enabled: boolean): boolean {
  const on = enabled && !!feed;
  const q = useQuery({
    queryKey: ["feed-empty", feed, unread],
    queryFn: async ({ signal }) => (await readItems({ view: "all", feed }, "", 1, signal, { fresh: true, quiet: true })).page.items.length === 0,
    enabled: on,
    staleTime: 0,
    retry: false,
  });
  return on && q.data === true;
}
