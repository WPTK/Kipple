import { Suspense, useLayoutEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { invalidateFeeds, refreshFeed, useHealth } from "@/api/admin";
import { failed } from "@/api/client";
import { lazyScreen } from "@/lib/lazyScreen";
import type { Feed } from "@/api/types";
import { canFetch, failureReason, nextFetchAt, retryLabel, wantsLogin } from "@/lib/feedStatus";
import { whenLabel } from "@/lib/format";
import { focusFromScript } from "@/lib/lastInput";
import { refreshMessage } from "@/lib/refreshResult";
import { Button } from "@/ui/button";
import { toast } from "@/shell/toasts";

const FeedEditor = lazyScreen(() => import("./feeds/FeedEditor").then((m) => ({ default: m.FeedEditor })));

/** When a feed last worked and when Kipple tries again, from Feed health's own figures (the feed list does not carry them). */
export function useFeedTimes(id: string) {
  const h = useHealth();
  const f = h.data?.feeds.find((x) => x.id === id);
  return { lastSuccess: f?.last_success_at, retry: f?.enabled ? retryLabel(nextFetchAt(f)) : "", failures: f?.consecutive_failures ?? 0 };
}

/** "Last worked 3 hours ago. Trying again in 1 hour." The part that is not known yet is left out. */
function FeedFacts({ id }: { id: string }) {
  const t = useFeedTimes(id);
  const parts = [t.lastSuccess ? `Last worked ${whenLabel(t.lastSuccess).toLowerCase()}.` : "", t.retry ? `${t.retry}.` : ""].filter(Boolean);
  return parts.length ? <p className="text-sm text-fg2">{parts.join(" ")}</p> : null;
}

/** The reason a feed fails, with its facts: the block at the top of Edit feed. */
export function FeedReason({ feed }: { feed: Pick<Feed, "id" | "last_error" | "last_error_class"> }) {
  if (!feed.last_error) return null;
  return (
    <div data-testid="feed-reason" className="flex flex-col gap-0.5 rounded-xl border border-danger bg-surface px-3 py-2">
      <p className="text-sm font-semibold">{failureReason(feed)}.</p>
      {wantsLogin(feed) ? <p className="text-sm">Type it under Advanced, in Login for this feed.</p> : null}
      <FeedFacts id={feed.id} />
    </div>
  );
}

/**
 * Edit address and Try now, the two ways to repair a failing feed. Try now fetches the feed at once and says what came
 * of it. `onEdit` opens Edit feed with its address field focused.
 */
export function RepairButtons({ feedId, title, canTry = true, onEdit }: { feedId: string; title: string; /** False for a feed that is switched off (a gone feed or a paused one): the server will not fetch it. */ canTry?: boolean; onEdit: () => void }) {
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);
  const tryNow = async () => {
    setBusy(true);
    try {
      const r = await refreshFeed(feedId);
      invalidateFeeds(qc);
      void qc.invalidateQueries({ queryKey: ["items"] });
      const said = refreshMessage(title, r, { repair: true });
      toast(said.text, said.error ? "error" : undefined);
    } catch (e) {
      toast(failed("try that", e), "error");
    } finally {
      setBusy(false);
    }
  };
  // aria-disabled while busy, not disabled: a disabled button drops the keyboard's place on the page.
  return (
    <div className="flex flex-wrap gap-2">
      <Button onClick={onEdit} aria-label={`Edit address of ${title}`}>
        Edit address
      </Button>
      {canTry ? (
        <Button aria-disabled={busy || undefined} onClick={() => void tryNow()} aria-label={`Try now, ${title}`}>
          Try now
        </Button>
      ) : null}
    </div>
  );
}

/** The repair surface in a failing feed's empty list: the reason's facts and the two buttons. */
export function FeedRepair({ feed }: { feed: Feed }) {
  const [editing, setEditing] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  // A repair takes the pressed button off the page with this box: the list around it takes the focus, not the page.
  useLayoutEffect(() => {
    const box = ref.current;
    return () => {
      if (box?.contains(document.activeElement)) focusFromScript(box.closest<HTMLElement>("[data-list-scroller]"), { preventScroll: true });
    };
  }, []);
  return (
    <div ref={ref} data-testid="feed-repair" className="flex flex-col items-center gap-3">
      <FeedFacts id={feed.id} />
      <RepairButtons feedId={feed.id} title={feed.title} canTry={canFetch(feed)} onEdit={() => setEditing(true)} />
      {editing ? (
        <Suspense fallback={null}>
          <FeedEditor feed={feed} focusAddress onClose={() => setEditing(false)} />
        </Suspense>
      ) : null}
    </div>
  );
}
