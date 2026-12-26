import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { invalidateFeeds, refreshFeed, useHealth } from "@/api/admin";
import { failed } from "@/api/client";
import { lazyScreen } from "@/lib/lazyScreen";
import type { Feed } from "@/api/types";
import { canFetch, failureReason, nextFetchAt, retryLabel, wantsLogin } from "@/lib/feedStatus";
import { whenLabel } from "@/lib/format";
import { handFocusOn } from "@/lib/handFocusOn";
import { refreshMessage } from "@/lib/refreshResult";
import { Button } from "@/ui/button";
import { LazyDialog } from "@/shell/ErrorBoundary";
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
      {feed.last_error_class === "ssrf" ? <p className="text-sm">If it is a server in your home, tick Allow addresses on my own network under Unsafe options.</p> : null}
      {feed.last_error_class === "tls" ? <p className="text-sm">If it is a server in your home, tick Allow an invalid security certificate under Unsafe options.</p> : null}
      <FeedFacts id={feed.id} />
    </div>
  );
}

/**
 * Edit address and Try now, the two ways to repair a failing feed. Try now fetches the feed at once and says what came
 * of it; a feed that is switched off (gone or paused) has none, because the server will not fetch it. `onEdit` opens
 * Edit feed with its address field focused. For a feed that wants a login the address is not what is wrong: the button
 * is Edit feed, under a line that says where the login goes.
 */
export function RepairButtons({ feed, onEdit }: { feed: Pick<Feed, "id" | "title" | "status" | "last_error" | "last_error_class">; onEdit: () => void }) {
  const { id: feedId, title } = feed;
  const login = wantsLogin(feed);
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
    <>
      {login ? <p className="text-fg2">Type the login in Edit feed, under Advanced.</p> : null}
      <div className="flex flex-wrap gap-2">
        <Button onClick={onEdit} aria-label={login ? `Edit feed ${title}` : `Edit address of ${title}`}>
          {login ? "Edit feed" : "Edit address"}
        </Button>
        {canFetch(feed) ? (
          <Button aria-disabled={busy || undefined} onClick={() => void tryNow()} aria-label={`Try now, ${title}`}>
            Try now
          </Button>
        ) : null}
      </div>
    </>
  );
}

/** The repair surface in a failing feed's empty list: the reason's facts and the two buttons. */
export function FeedRepair({ feed }: { feed: Feed }) {
  const [editing, setEditing] = useState(false);
  // A repair takes the pressed button off the page with this box: the list around it takes the focus, not the page.
  return (
    <div ref={handFocusOn} data-testid="feed-repair" className="flex flex-col items-center gap-3 text-sm">
      <FeedFacts id={feed.id} />
      <RepairButtons feed={feed} onEdit={() => setEditing(true)} />
      {editing ? (
        <LazyDialog onClose={() => setEditing(false)}>
          <FeedEditor feed={feed} focusAddress onClose={() => setEditing(false)} />
        </LazyDialog>
      ) : null}
    </div>
  );
}
