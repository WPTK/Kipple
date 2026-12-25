import { useDocumentTitle } from "@/lib/useDocumentTitle";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type FocusEvent } from "react";
import { useNavigate } from "react-router";
import { lazyScreen } from "@/lib/lazyScreen";
import { useQueryClient } from "@tanstack/react-query";
import { ArrowDown, ArrowUp, Check, CheckSquare, RefreshCw } from "lucide-react";
import { MoreIcon } from "@/lib/itemActionTable";
import {
  invalidateFeeds,
  patchFeed,
  refreshFeed,
  useFeedLog,
  useHealth,
  type HealthFeed,
} from "@/api/admin";
import { ApiError, api, failed } from "@/api/client";
import { invalidateLists, keys, useBootstrap } from "@/api/queries";
import type { Feed } from "@/api/types";
import { STATUS_RANK, canFetch, failureReason, nextFetchAt, statusInfo, waitLine } from "@/lib/feedStatus";
import { fetchNotes } from "@/lib/fetchNote";
import { heldFeeds, fetchAfterSave, refreshState } from "@/lib/refreshResult";
import { groupState, toggleGroup, toggleIn } from "@/lib/selection";
import { bytesLabel, fullDate, whenLabel } from "@/lib/format";
import { useWide } from "@/lib/useMedia";
import { BackButton } from "@/ui/BackButton";
import { Button } from "@/ui/button";
import { CheckboxBox, Disclosure, Modal, Notice, Skeleton, inputCls } from "@/ui/kit";
import { EmptyState } from "@/ui/EmptyState";
import { TitleRow } from "@/ui/TitleRow";
import { cn } from "@/lib/cn";
import { focusFromScript } from "@/lib/lastInput";
import { LazyDialog } from "@/shell/ErrorBoundary";
import { announce, toast } from "@/shell/toasts";
import { RevealMore, useReveal } from "@/lib/reveal";
import { StatusChip } from "./StatusChip";
import { RepairButtons } from "./FeedRepair";
import { DeleteDialog, ToggleDialog } from "./feeds/BulkActions";
import { FeedRowMenu, useFeedMenu, type FeedMenuActions } from "./feeds/feedMenu";
import { BottomBar } from "@/ui/BottomBar";
import { DropdownMenu } from "@/ui/menu";
import { Icon } from "@/ui/Icon";

const FeedEditor = lazyScreen(() => import("./feeds/FeedEditor").then((m) => ({ default: m.FeedEditor })));


/**
 * A tick box in the table, level with a row's first line of text. Its hit area (44 px on a touch screen) reaches over the
 * padding around it, so it takes no room from the other columns and the table is as wide with it as without.
 */
function TableTick({ label, checked, onChange }: { label: string; checked: boolean; onChange: () => void }) {
  return (
    <div className="flex h-5 items-center justify-center">
      <label className="hit-row relative -mx-3 flex shrink-0 items-center justify-center">
        <CheckboxBox aria-label={label} checked={checked} onChange={onChange} />
      </label>
    </div>
  );
}

type SortKey = "status" | "title" | "last_success_at" | "next_fetch_at";
type Filter = "all" | "attention" | "redirects" | "off";

const SORT_LABEL: Record<SortKey, string> = { status: "Status", title: "Feed", last_success_at: "Last success", next_fetch_at: "Next fetch" };

export function healthSort(feeds: HealthFeed[], key: SortKey, dir: 1 | -1): HealthFeed[] {
  const val = (f: HealthFeed): number | string => {
    if (key === "status") return STATUS_RANK[f.status] ?? 9;
    if (key === "title") return f.title.toLowerCase();
    return (key === "next_fetch_at" ? nextFetchAt(f) : f[key]) ?? 0;
  };
  return [...feeds].sort((a, b) => {
    const x = val(a);
    const y = val(b);
    const c = typeof x === "string" ? x.localeCompare(y as string) : (x as number) - (y as number);
    return (c || a.title.localeCompare(b.title)) * dir;
  });
}

export function healthFilter(feeds: HealthFeed[], filter: Filter, q: string): HealthFeed[] {
  const needle = q.trim().toLowerCase();
  return feeds.filter((f) => {
    if (f.status === "archive") return false;
    if (needle && !`${f.title} ${f.url}`.toLowerCase().includes(needle)) return false;
    switch (filter) {
      case "attention":
        return ["dead", "failing", "erroring", "throttled"].includes(f.status);
      case "redirects":
        return f.status === "redirecting";
      case "off":
        return !f.enabled && f.status !== "dead"; // a gone feed is off too, but it needs attention and is counted there
      default:
        return true;
    }
  });
}

/** The fetch log's outcome codes, in words. */
const OUTCOME_LABEL: Record<string, string> = {
  ok: "Fetched",
  not_modified: "Not modified",
  unchanged: "Nothing new",
  error: "Failed",
  skipped: "Skipped",
  trim_only: "Trimmed old articles",
};

/** Fetch log for one feed (14 days), with "mark this fetch read". */
function LogDialog({ feed, onClose }: { feed: HealthFeed; onClose: () => void }) {
  const q = useFeedLog(feed.id);
  const qc = useQueryClient();
  const markRead = async (rowId: string) => {
    try {
      const r = await api<{ changed: number | string[] }>(`/api/feeds/${feed.id}/mark-fetch-read`, { method: "POST", body: { fetch_log_id: rowId } });
      const n = Array.isArray(r.changed) ? r.changed.length : r.changed;
      toast(`${n.toLocaleString()} article${n === 1 ? "" : "s"} marked read`);
      void qc.invalidateQueries({ queryKey: keys.bootstrap });
      // The reply is only a count, and the items.state event that patches the rows in place can be missed (live
      // updates down): the loaded lists reload the next time they are shown instead of keeping these articles unread.
      invalidateLists(qc, () => true);
    } catch (e) {
      toast(failed("mark that fetch read", e), "error");
    }
  };
  return (
    <Modal open onOpenChange={(o) => !o && onClose()} title={`Fetch log for ${feed.title}`} description="The last 14 days, newest first." footer={<Button onClick={onClose}>Close</Button>}>
      {q.isPending ? <Skeleton rows={3} label="Loading fetch log" /> : null}
      {q.isError ? <Notice tone="error">Couldn't load the fetch log.</Notice> : null}
      {q.data && q.data.length === 0 ? <p className="text-sm text-fg2">No fetches in the last 14 days.</p> : null}
      <ul className="flex flex-col gap-2">
        {q.data?.map((r) => (
          <li key={r.id} className="rounded-xl border border-line bg-surface p-3 text-sm">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <span className="font-semibold">{OUTCOME_LABEL[r.outcome] ?? r.outcome}</span>
              <span className="text-xs text-fg2">{fullDate(r.started_at)}</span>
            </div>
            <p className="text-fg2">
              {[r.http_status ? `HTTP ${r.http_status}` : null, `${r.new_items.toLocaleString()} new`, r.updated_items ? `${r.updated_items.toLocaleString()} updated` : null, r.trimmed_items ? `${r.trimmed_items.toLocaleString()} trimmed` : null, `${r.duration_ms} ms`, r.bytes ? bytesLabel(r.bytes) : null]
                .filter(Boolean)
                .join(" · ")}
            </p>
            {r.error ? <p className="mt-1 break-words text-danger">{failureReason({ last_error: r.error, last_error_class: r.error_class })}.</p> : null}
            {fetchNotes(r.note, r.started_at).map((n) => (
              <p key={n} className="mt-1 break-words text-fg2">
                {n}
              </p>
            ))}
            {r.first_item_id && r.last_item_id && r.new_items > 0 ? (
              <Button className="mt-2" onClick={() => void markRead(r.id)}>
                Mark this fetch read
              </Button>
            ) : null}
          </li>
        ))}
      </ul>
    </Modal>
  );
}

/**
 * A feed's menu on this screen: the shared feed menu (Edit feed, Refresh now, Mark all as read, Open website, Move to
 * folder, Delete feed) with this screen's own items in one group before Delete feed. The shared menu works on the full
 * Feed from the bootstrap; until it has the feed (slow or failed bootstrap, a feed just added), the menu is this screen's
 * own items alone, which work from the health row.
 */
function Actions({ f, feed, actions, revealKey, onLog }: { f: HealthFeed; feed: Feed | undefined; actions: FeedMenuActions; revealKey: string; onLog: () => void }) {
  const qc = useQueryClient();
  const slot = useRef<HTMLSpanElement>(null);
  // The row's trigger is the control that takes the focus when more rows are drawn (see useReveal).
  useLayoutEffect(() => {
    slot.current?.querySelector("button")?.setAttribute("data-reveal-key", revealKey);
  });
  const run = async (fn: () => Promise<unknown>, ok: string, what: string) => {
    try {
      await fn();
      invalidateFeeds(qc);
      announce(ok);
      toast(ok);
    } catch (e) {
      toast(failed(what, e), "error");
    }
  };
  const own = (
    <>
      <DropdownMenu.Item onSelect={onLog}>Fetch log</DropdownMenu.Item>
      <DropdownMenu.Item onSelect={() => void run(() => patchFeed(f.id, { enabled: !f.enabled }), f.enabled ? `Paused ${f.title}` : `Resumed ${f.title}`, f.enabled ? "pause the feed" : "resume the feed")}>
        {f.enabled ? "Pause this feed" : "Resume this feed"}
      </DropdownMenu.Item>
      {f.trimmed_unread_count > 0 ? (
        <DropdownMenu.Item onSelect={() => void run(() => api(`/api/feeds/${f.id}/trimmed-unread/reset`, { method: "POST" }), "Reset the trimmed-unread count", "reset the count")}>
          Reset trimmed-unread count
        </DropdownMenu.Item>
      ) : null}
    </>
  );
  if (!feed) {
    return (
      <span ref={slot} className="contents">
        <DropdownMenu.Root>
          <DropdownMenu.Trigger asChild>
            <Button variant="ghost" size="icon" aria-label={`Actions for ${f.title}`}>
              <MoreIcon aria-hidden="true" />
            </Button>
          </DropdownMenu.Trigger>
          <DropdownMenu.Portal>
            <DropdownMenu.Content align="end" sideOffset={4} popoverWidth="min-w-56">
              {canFetch(f) ? <DropdownMenu.Item onSelect={() => actions.refresh(f)}>Refresh now</DropdownMenu.Item> : null}
              {own}
            </DropdownMenu.Content>
          </DropdownMenu.Portal>
        </DropdownMenu.Root>
      </span>
    );
  }
  return (
    <span ref={slot} className="contents">
      <FeedRowMenu feed={feed} actions={actions} from={`health-${f.id}`} extra={own} triggerLabel={`Actions for ${f.title}`} />
    </span>
  );
}

/** Whether a feed has something to show under its row: why it waits, a redirect notice or an error (what RedirectNotice and ErrorLine draw). */
function hasRowDetail(f: HealthFeed): boolean {
  return f.status === "throttled" || Boolean(f.last_error) || Boolean(f.redirect_pending && f.redirect_to) || f.notices.length > 0;
}

/** The one-tap fix for a permanent redirect. */
function RedirectNotice({ f, onDelete }: { f: HealthFeed; onDelete: () => void }) {
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);
  if (!f.redirect_pending || !f.redirect_to) {
    return f.notices.length ? (
      <ul className="mt-1 text-xs text-fg2">
        {f.notices.map((n) => (
          <li key={n}>{n}</li>
        ))}
      </ul>
    ) : null;
  }
  const update = async () => {
    setBusy(true);
    try {
      const saved = await patchFeed(f.id, { url: f.redirect_to });
      invalidateFeeds(qc);
      toast(`Feed address updated. ${fetchAfterSave(saved)}`);
    } catch (e) {
      const code = e instanceof ApiError ? e.code : undefined;
      const msg = e instanceof ApiError && typeof e.body?.message === "string" ? e.body.message : "";
      toast(code === "url_exists" ? msg || "Another feed already uses the new address." : failed("update the feed address", e), "error");
    } finally {
      setBusy(false);
    }
  };
  const keepBoth = async () => {
    setBusy(true);
    try {
      await api(`/api/feeds/${f.id}/redirect/keep`, { method: "POST" });
      invalidateFeeds(qc);
      toast("Keeping both feeds.");
    } catch (e) {
      if (e instanceof ApiError && e.code === "no_redirect") {
        invalidateFeeds(qc); // the card was stale: refresh it
        toast("That redirect is no longer pending.", "error");
      } else {
        toast(failed("keep both feeds", e), "error");
      }
    } finally {
      setBusy(false);
    }
  };
  // aria-disabled while busy, not disabled: a disabled button drops the keyboard's place on the page.
  if (f.redirect_owner) {
    return (
      <div className="mt-2 rounded-lg border border-line bg-bg p-2 text-xs">
        <p className="break-words">
          This address redirects to <span className="font-semibold">{f.redirect_owner}</span>, which you already have.
        </p>
        <div className="mt-1 flex flex-wrap gap-2">
          <Button variant="danger" aria-disabled={busy || undefined} onClick={onDelete}>
            Delete this feed
          </Button>
          <Button aria-disabled={busy || undefined} onClick={() => void keepBoth()}>
            Keep both
          </Button>
        </div>
      </div>
    );
  }
  return (
    <div className="mt-2 rounded-lg border border-line bg-bg p-2 text-xs">
      <p className="break-all">
        This feed moved to <span className="font-semibold">{f.redirect_to}</span>.
      </p>
      <Button className="mt-1" aria-disabled={busy || undefined} onClick={() => void update()}>
        Update to new URL
      </Button>
    </div>
  );
}

/**
 * Why a feed fails, in words, and the two ways to repair it; when it last worked and when Kipple tries again are the
 * row's own columns. The server's own text is behind Details, because it is for a person who has to look the cause up.
 * A feed that does not fail now keeps its earlier error greyed (design 4.6), without the buttons, whatever else its
 * status says. A gone feed fails until its address is changed.
 */
function ErrorLine({ f, onEdit }: { f: HealthFeed; onEdit: () => void }) {
  if (!f.last_error) return null;
  const resolved = f.consecutive_failures === 0 && f.status !== "dead";
  const reason = failureReason(f);
  return (
    <div className="mt-1 flex flex-col gap-2 text-xs font-normal">
      {resolved ? (
        <p className="break-words text-fg2">
          Earlier error {whenLabel(f.last_error_at).toLowerCase()}: {reason}.
        </p>
      ) : (
        <>
          <p className="break-words text-danger">{reason}.</p>
          <RepairButtons feed={f} onEdit={onEdit} />
        </>
      )}
      <Disclosure label="Details">
        <p className="break-words text-fg2">{f.last_error}</p>
      </Disclosure>
    </div>
  );
}

/** One count in the summary line: a button that shows only those feeds (a second press shows all). Nothing is drawn for zero. */
function SummaryPart({ n, label, on, onToggle, urgent }: { n: number; label: string; on: boolean; onToggle: () => void; urgent?: boolean }) {
  if (n === 0) return null;
  return (
    <span>
      <button
        type="button"
        aria-pressed={on}
        onClick={onToggle}
        className={`hit-row inline-flex items-center underline underline-offset-2 ${urgent ? "font-semibold text-danger" : "text-link"} ${on ? "decoration-2" : ""}`}
      >
        {n} {label}
      </button>
      .{" "}
    </span>
  );
}

/**
 * The keyboard's place in the rows (marked `data-health-row`). A repair takes the pressed button off the page, and can
 * take its row out of the filter: focus then goes to the row's own menu button, else to that of the feed now in its
 * place, else to Show all. `ids` are the rows drawn, in order.
 */
function useRowFocus(ids: readonly string[]) {
  const root = useRef<HTMLDivElement>(null);
  const held = useRef<{ el: HTMLElement; id: string } | null>(null);
  const before = useRef(ids);
  // After every render, not on a dependency: any change to a row can take the focused control away.
  useLayoutEffect(() => {
    const was = before.current;
    before.current = ids;
    const h = held.current;
    if (!h || h.el.isConnected) return;
    held.current = null;
    const now = document.activeElement;
    if (now && now !== document.body) return;
    const id = ids.includes(h.id) ? h.id : ids[Math.min(was.indexOf(h.id), ids.length - 1)];
    focusFromScript(root.current?.querySelector<HTMLElement>(id === undefined ? "[data-show-all]" : `[data-reveal-key="${CSS.escape(id)}"]`));
  });
  return {
    ref: root,
    onFocus: (e: FocusEvent<HTMLElement>) => {
      const id = e.target.closest<HTMLElement>("[data-health-row]")?.dataset.healthRow;
      held.current = id === undefined ? null : { el: e.target, id };
    },
    // The person moved it away. React sends no blur for a control that its own render removes.
    onBlur: () => {
      held.current = null;
    },
  };
}

/** Feed health: every feed, sortable and filterable, with the actions that fix common problems. */
export function HealthScreen() {
  useDocumentTitle("Feed health");
  const h = useHealth();
  const boot = useBootstrap();
  const wide = useWide();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [sort, setSort] = useState<SortKey>("status");
  const [dir, setDir] = useState<1 | -1>(1);
  const [filter, setFilter] = useState<Filter>("all");
  const [q, setQ] = useState("");
  const [log, setLog] = useState<HealthFeed | null>(null);
  // The feed being edited; `address` opens Edit feed with its address field focused (the repair route).
  const [edit, setEdit] = useState<{ id: string; address: boolean } | null>(null);
  const [selecting, setSelecting] = useState(false);
  const [sel, setSel] = useState<ReadonlySet<string>>(new Set());
  const [bulk, setBulk] = useState<null | "delete" | "enable" | "disable">(null);
  // The shared feed menu's actions and dialogs, drawn once. A row's "Delete this feed" asks the same question as the menu's
  // Delete feed. The Feed is taken when the button is pressed, so the dialog keeps it as the person saw it even after a
  // refetch drops the row. Nothing is open on this screen once a feed is deleted, so there is nowhere to go.
  const feedMenu = useFeedMenu();
  const menuActions = useMemo<FeedMenuActions>(() => ({ ...feedMenu.actions, edit: (feed) => setEdit({ id: feed.id, address: false }) }), [feedMenu.actions]);
  const askDelete = (id: string) => {
    const f = boot.data?.feeds.find((x) => x.id === id);
    if (f) feedMenu.actions.remove(f, `health-${id}`);
    else toast("Your feeds are still loading. Try again in a moment.", "error");
  };

  const feedsById = useMemo(() => new Map((boot.data?.feeds ?? []).map((x) => [x.id, x])), [boot.data?.feeds]);
  const feeds = useMemo(() => (h.data ? healthSort(healthFilter(h.data.feeds, filter, q), sort, dir) : []), [h.data, filter, q, sort, dir]);
  // The summary line: every feed is in exactly one of four groups (a feed has one status), so the counts add up to the
  // total. It is also the filter.
  const tally = useMemo(() => {
    const all = (h.data?.feeds ?? []).filter((f) => f.status !== "archive");
    const attention = healthFilter(all, "attention", "").length;
    const off = healthFilter(all, "off", "").length;
    const moved = healthFilter(all, "redirects", "").length;
    return { total: all.length, attention, off, moved, working: all.length - attention - off - moved };
  }, [h.data]);
  const editing = edit ? boot.data?.feeds.find((f) => f.id === edit.id) : undefined;
  const exitSelect = () => {
    setSelecting(false);
    setSel(new Set());
  };
  const check = (id: string) => setSel((s) => toggleIn(s, id));
  const shownIds = useMemo(() => feeds.map((f) => f.id), [feeds]);
  // A library of thousands of feeds draws its rows a step at a time, as the Feeds screen does (issue #463). Select all
  // takes every feed that matches the filter, drawn or not, so the Delete and Pause dialogs say how many of the feeds
  // they act on are not drawn yet.
  const reveal = useReveal(shownIds);
  const drawn = useMemo(() => feeds.filter((f) => reveal.shown(f.id)), [feeds, reveal]);
  const rowFocus = useRowFocus(useMemo(() => drawn.map((f) => f.id), [drawn]));
  // A filter or search can hide feeds that are still ticked. Everything that counts or acts on the selection
  // uses only the ticked feeds that match the filter, drawn or not, so a bulk Delete or Pause never touches a feed the
  // filter has hidden.
  const shownSel = useMemo(() => new Set(shownIds.filter((id) => sel.has(id))), [shownIds, sel]);
  const allShownSelected = groupState(shownIds, sel) === "all";
  // Feed Health's own rows (HealthFeed) don't carry folder_id/starred_count; the bulk dialogs work on the
  // full Feed from the bootstrap, matched by id.
  const selectedFeeds: Feed[] = useMemo(() => (boot.data?.feeds ?? []).filter((f) => shownSel.has(f.id)), [boot.data?.feeds, shownSel]);
  const notDrawn = selectedFeeds.filter((f) => !reveal.shown(f.id)).length;
  // Retry now fetches the selected feeds that are not paused, one at a time (a paused feed is resumed, not retried),
  // and says how many still fail, are still fetching, were left alone because their site was busy, or were skipped for being paused or deleted. One toast at the end, not one
  // per feed.
  const [retry, setRetry] = useState<{ done: number; total: number } | null>(null);
  const retrying = retry !== null;
  const summary = useRef<HTMLParagraphElement>(null);
  // Show all goes with the filter it ends: the focus moves to that filter's own button, else to the line they stand in.
  const showAll = () => {
    focusFromScript(summary.current?.querySelector<HTMLElement>('[aria-pressed="true"]') ?? summary.current);
    setFilter("all");
  };
  const [stopping, setStopping] = useState(false);
  // Stop and leaving the screen both abort the run; `mounted` tells them apart (only Stop reports back).
  const stop = useRef<AbortController | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      stop.current?.abort();
    };
  }, []);
  const retryable = useMemo(() => (h.data?.feeds ?? []).filter((f) => shownSel.has(f.id) && f.enabled), [h.data?.feeds, shownSel]);
  const pausedTicked = useMemo(() => (h.data?.feeds ?? []).filter((f) => shownSel.has(f.id) && !f.enabled).length, [h.data?.feeds, shownSel]);
  const retrySelected = async () => {
    const run = new AbortController();
    stop.current = run;
    const list = retryable;
    setRetry({ done: 0, total: list.length });
    let done = 0;
    let stillFailing = 0;
    let stillFetching = 0;
    let held = 0;
    let turnedOff = 0; // paused, or its site gone, since the run started
    let deleted = 0;
    let unreached: unknown = null;
    try {
      for (const f of list) {
        if (run.signal.aborted) break;
        try {
          const state = refreshState(await refreshFeed(f.id));
          if (state === "pending") stillFetching++;
          else if (state === "failed") stillFailing++;
          else if (state === "held") held++;
        } catch (e) {
          // A feed's own failure comes back as an outcome. An error instead (the request never reached Kipple, the
          // session expired, Kipple is busy or down) says nothing about the feed: end the run, do not blame the rest.
          // Only a feed deleted (404) or switched off meanwhile is passed over.
          if (e instanceof ApiError && e.status === 404) {
            deleted++;
          } else if (e instanceof ApiError && e.code === "disabled") {
            turnedOff++;
          } else {
            unreached = e;
            break;
          }
        }
        done++;
        if (mounted.current) setRetry({ done, total: list.length });
      }
    } finally {
      stop.current = null;
      invalidateFeeds(qc);
    }
    if (!mounted.current) return;
    setRetry(null);
    setStopping(false);
    const n = list.length;
    const tried = done - held - turnedOff - deleted;
    const paused = pausedTicked + turnedOff;
    const text = [
        unreached ? failed(`retry the other ${n - done} feed${n - done === 1 ? "" : "s"}`, unreached) : "",
        run.signal.aborted && done < n ? "Stopped." : "",
        done < n ? `Retried ${tried} of ${n} feeds.` : tried > 0 ? `Retried ${tried} feed${tried === 1 ? "" : "s"}.` : "",
        heldFeeds(held),
        stillFailing > 0 ? `${stillFailing} still can't be fetched.` : "",
        stillFetching > 0 ? `${stillFetching} still fetching.` : "",
        paused > 0 ? `${paused} paused feed${paused === 1 ? "" : "s"} skipped.` : "",
        deleted > 0 ? `${deleted} deleted feed${deleted === 1 ? "" : "s"} skipped.` : "",
      ]
      .filter(Boolean)
      .join(" ");
    if (unreached) toast(text, "error");
    else toast(text);
  };
  const th = (k: SortKey) => (
    <th scope="col" aria-sort={sort === k ? (dir === 1 ? "ascending" : "descending") : "none"} className="px-3 py-2 text-left font-semibold">
      <button
        type="button"
        className="inline-flex min-h-11 min-w-11 items-center gap-1"
        onClick={() => {
          if (sort === k) setDir((d) => (d === 1 ? -1 : 1));
          else {
            setSort(k);
            setDir(1);
          }
        }}
      >
        {SORT_LABEL[k]}
        {sort === k ? dir === 1 ? <Icon of={ArrowUp} size="sm" /> : <Icon of={ArrowDown} size="sm" /> : null}
      </button>
    </th>
  );

  const d = h.data;
  // Select only means something with feeds to tick: with none, the page offers to add one and nothing else.
  const noFeeds = d?.feeds.length === 0;
  const warnings = [...(boot.data?.warnings ?? []).map((w) => w.message)];
  if (d && d.clock.ahead_s > 60) warnings.push(`This server's clock is about ${Math.round(d.clock.ahead_s / 60)} minutes ahead of the time Kipple last heard from the internet. Fetch schedules may be off.`);
  if (d?.snapshot.last_error) warnings.push(`The last automatic database snapshot failed: ${d.snapshot.last_error}`);

  return (
    <div className="ui-font flex h-full min-h-0 flex-col">
      <header className="pt-safe shrink-0 border-b border-line px-4 pb-2">
        <TitleRow title="Feed health" leading={wide ? undefined : <BackButton to="/feeds" ariaLabel="Back to Feeds" />}>
          <Button
            variant="ghost"
            aria-label="Update list"
            onClick={() => {
              void qc.invalidateQueries({ queryKey: ["health"] });
              announce("Feed health updated");
            }}
          >
            <RefreshCw aria-hidden="true" />
            <span className="hidden min-[560px]:inline">Update list</span>
          </Button>
          {noFeeds ? null : (
            <Button variant="ghost" onClick={() => (selecting ? exitSelect() : setSelecting(true))} aria-label={selecting ? "Done" : "Select"}>
              {selecting ? <Check aria-hidden="true" /> : <CheckSquare aria-hidden="true" />}
              <span className={selecting ? "hidden min-[380px]:inline" : "hidden min-[560px]:inline"}>{selecting ? "Done" : "Select"}</span>
            </Button>
          )}
        </TitleRow>
      </header>
      <div data-reveal-root="" {...rowFocus} className="kp-end-room min-h-0 flex-1 overflow-y-auto px-4 py-3">
        {h.isPending ? <Skeleton rows={5} label="Loading feed health" /> : null}
        {h.isError ? (
          <Notice tone="error">
            Couldn't load feed health. <Button variant="link" onClick={() => void h.refetch()}>Try again</Button>
          </Notice>
        ) : null}
        {d ? (
          <>
            {warnings.length ? (
              <div className="mb-3 flex flex-col gap-2">
                {warnings.map((w) => (
                  <Notice key={w} tone="warn">
                    {w}
                  </Notice>
                ))}
              </div>
            ) : null}
            {d.feeds.length === 0 ? (
              <EmptyState
                title="Add a feed first"
                action={
                  <Button variant="solid" onClick={() => navigate("/feeds", { state: { open: "add" } })}>
                    Add a feed
                  </Button>
                }
              />
            ) : (
              <>
            {/* The field takes the whole row, and the sort controls the next, where it would be left under 8rem (a large text size, a narrow phone). */}
            <div className="mb-2 flex flex-wrap items-center gap-2">
              <input
                type="search"
                aria-label="Search feeds"
                placeholder="Search feeds"
                value={q}
                onChange={(e) => setQ(e.target.value)}
                className={cn(inputCls, "min-w-0 flex-[1_1_8rem]")}
                autoComplete="off"
              />
              {!wide ? (
                <>
                  <select aria-label="Sort by" value={sort} onChange={(e) => setSort(e.target.value as SortKey)} className={cn(inputCls, "w-auto shrink-0")}>
                    {(Object.keys(SORT_LABEL) as SortKey[]).map((k) => (
                      <option key={k} value={k}>
                        {SORT_LABEL[k]}
                      </option>
                    ))}
                  </select>
                  <Button onClick={() => setDir((x) => (x === 1 ? -1 : 1))} aria-label={dir === 1 ? "Sort ascending. Switch to descending" : "Sort descending. Switch to ascending"}>
                    {dir === 1 ? <ArrowUp aria-hidden="true" /> : <ArrowDown aria-hidden="true" />}
                  </Button>
                </>
              ) : null}
            </div>
            <p ref={summary} tabIndex={-1} className="mb-2 text-sm text-fg2" data-testid="health-summary">
              <SummaryPart n={tally.attention} label={tally.attention === 1 ? "feed needs attention" : "feeds need attention"} on={filter === "attention"} onToggle={() => setFilter(filter === "attention" ? "all" : "attention")} urgent />
              <SummaryPart n={tally.moved} label="moved" on={filter === "redirects"} onToggle={() => setFilter(filter === "redirects" ? "all" : "redirects")} />
              <SummaryPart n={tally.off} label="paused" on={filter === "off"} onToggle={() => setFilter(filter === "off" ? "all" : "off")} />
              <span>{tally.attention + tally.moved + tally.off === 0 ? `All ${tally.working} feeds working.` : `${tally.working} working.`} </span>
              {filter !== "all" ? (
                <button type="button" data-show-all="" className="hit-row inline-flex items-center text-link underline underline-offset-2" onClick={showAll}>
                  Show all
                </button>
              ) : null}
            </p>
            <span role="status" className="sr-only-live">
              Showing {feeds.length} of {tally.total} feeds
            </span>
            {feeds.length === 0 ? (
              <p className="py-8 text-center text-sm text-fg2">No feeds match.</p>
            ) : wide ? (
              <table className="w-full border-collapse text-sm">
                <caption className="sr-only-live">Feed health</caption>
                <thead>
                  <tr className="border-b border-line">
                    {/* The column is always there, at a fixed width, so the titles do not move when Select is turned on. With
                        Select off it holds no checkboxes, so its header is an empty cell, not a "Select" header over nothing. */}
                    {selecting ? (
                      <th scope="col" className="w-9 min-w-9">
                        <TableTick label="Select all feeds" checked={allShownSelected} onChange={() => setSel(toggleGroup(shownIds, sel))} />
                      </th>
                    ) : (
                      <td className="w-9 min-w-9" />
                    )}
                    {th("title")}
                    {th("status")}
                    {th("last_success_at")}
                    {th("next_fetch_at")}
                    <th scope="col" className="px-3 py-2 text-left font-semibold">
                      <span className="sr-only-live">Actions</span>
                    </th>
                  </tr>
                </thead>
                {/* One body per feed: its row, then (when there is something to repair or read) a second row under it. The
                    repair buttons and Details come after the row's Actions menu in the tab order, as they do on the page. */}
                {drawn.map((f) => (
                  <tbody key={f.id} data-health-row={f.id} className="border-b border-line">
                    <tr className="align-top">
                      <td className="py-2">
                        {selecting ? <TableTick label={`Select ${f.title}`} checked={sel.has(f.id)} onChange={() => check(f.id)} /> : null}
                      </td>
                      <th scope="row" className="min-w-[7rem] max-w-[24rem] px-3 py-2 text-left font-medium">
                        {/* The name wraps: a line that cannot break keeps this column as wide as the name, and pushes the last one off the page.
                            The times wrap too, and this column has a least width, so that large text does not squeeze the name to a few letters. */}
                        <span className="line-clamp-2 [overflow-wrap:anywhere]">{f.title}</span>
                        <span className="block text-xs font-normal text-fg2 [overflow-wrap:anywhere]">{f.url}</span>
                      </th>
                      <td className="px-3 py-2">
                        <StatusChip status={f.status} />
                        {f.consecutive_failures > 0 ? <span className="block text-xs text-fg2">{f.consecutive_failures} failed in a row</span> : null}
                      </td>
                      <td className="px-3 py-2">{whenLabel(f.last_success_at)}</td>
                      <td className="px-3 py-2">{f.enabled ? whenLabel(nextFetchAt(f)) : "Paused"}</td>
                      <td className="p-1">
                        <Actions f={f} feed={feedsById.get(f.id)} actions={menuActions} revealKey={f.id} onLog={() => setLog(f)} />
                      </td>
                    </tr>
                    {hasRowDetail(f) ? (
                      <tr>
                        {/* The feed's name as this row's header, so the row's buttons are read with it. */}
                        <th scope="row" className="p-0 font-normal">
                          <span className="sr-only">{f.title}</span>
                        </th>
                        <td colSpan={5} className="px-3 pb-2">
                          {f.status === "throttled" ? <p className="mt-1 text-xs text-fg2">{waitLine(f.host_throttled_until)}</p> : null}
                          <RedirectNotice f={f} onDelete={() => askDelete(f.id)} />
                          <ErrorLine f={f} onEdit={() => setEdit({ id: f.id, address: true })} />
                        </td>
                      </tr>
                    ) : null}
                  </tbody>
                ))}
              </table>
            ) : (
              <ul className="flex flex-col gap-2">
                {drawn.map((f) => (
                  <li key={f.id} data-health-row={f.id} className="rounded-xl border border-line bg-surface p-3">
                    <div className="flex items-start gap-2">
                      {/* The slot is there with Select off too, so the names do not move when it is turned on. */}
                      <div aria-hidden={selecting ? undefined : true} className="-my-1 -ml-2 flex w-11 shrink-0 justify-center">
                        {selecting ? (
                          <label className="hit-row inline-flex items-center justify-center">
                            <CheckboxBox aria-label={`Select ${f.title}`} checked={sel.has(f.id)} onChange={() => check(f.id)} />
                          </label>
                        ) : null}
                      </div>
                      <div className="min-w-0 flex-1">
                        <p className="truncate font-semibold">{f.title}</p>
                        <p className="text-xs text-fg2 [overflow-wrap:anywhere]">{f.url}</p>
                        <div className="mt-1">
                          <StatusChip status={f.status} />
                          {f.consecutive_failures > 0 ? <span className="block text-xs text-fg2">{f.consecutive_failures} failed in a row</span> : null}
                        </div>
                      </div>
                      <Actions f={f} feed={feedsById.get(f.id)} actions={menuActions} revealKey={f.id} onLog={() => setLog(f)} />
                    </div>
                    <p className="mt-1 text-xs text-fg2">{f.status === "throttled" ? waitLine(f.host_throttled_until) : statusInfo(f.status).hint}</p>
                    <dl className="mt-2 grid grid-cols-2 gap-x-3 text-xs">
                      <dt className="text-fg2">Last success</dt>
                      <dd>{whenLabel(f.last_success_at)}</dd>
                      <dt className="text-fg2">Next fetch</dt>
                      <dd>{f.enabled ? whenLabel(nextFetchAt(f)) : "Paused"}</dd>
                    </dl>
                    <RedirectNotice f={f} onDelete={() => askDelete(f.id)} />
                    <ErrorLine f={f} onEdit={() => setEdit({ id: f.id, address: true })} />
                  </li>
                ))}
              </ul>
            )}
                <RevealMore reveal={reveal} noun="feeds" />
              </>
            )}
            {d.reader_last_seen_at ? <p className="mt-4 text-xs text-fg2">A sync app was last seen {whenLabel(Math.min(d.reader_last_seen_at, Date.now() / 1000)).toLowerCase()}.</p> : null}
          </>
        ) : null}
      </div>
      {selecting && !noFeeds ? (
        <BottomBar ariaLabel="Selected feeds">
          <span className="mr-auto text-sm font-semibold" aria-live="polite">
            {shownSel.size} selected
          </span>
          <Button onClick={() => setSel(new Set([...sel, ...shownIds]))} disabled={feeds.length === 0 || allShownSelected}>
            Select all
          </Button>
          {retry ? (
            <span role="status" className="text-sm">
              {stopping ? "Stopping" : `Retrying ${Math.min(retry.done + 1, retry.total)} of ${retry.total}`}
            </span>
          ) : null}
          {/* One button in both states, so the keyboard's place stays on it; a held Enter must not go on to press Stop. */}
          <Button
            onKeyDown={(e) => {
              if (e.repeat && e.key === "Enter") e.preventDefault();
            }}
            onClick={() => {
              if (!retry) return void retrySelected();
              setStopping(true);
              stop.current?.abort();
            }}
            disabled={retry ? stopping : retryable.length === 0}
            aria-describedby={!retry && retryable.length === 0 && pausedTicked > 0 ? "retry-why" : undefined}
          >
            {!retry ? "Retry now" : stopping ? "Stopping" : "Stop"}
          </Button>
          <Button onClick={() => setBulk("enable")} disabled={shownSel.size === 0 || retrying}>
            Resume
          </Button>
          <Button onClick={() => setBulk("disable")} disabled={shownSel.size === 0 || retrying}>
            Pause
          </Button>
          <Button variant="danger" onClick={() => setBulk("delete")} disabled={shownSel.size === 0 || retrying}>
            Delete
          </Button>
          {!retrying && retryable.length === 0 && pausedTicked > 0 ? (
            <p id="retry-why" className="basis-full text-xs text-fg2">
              Paused feeds are not retried. Resume them first.
            </p>
          ) : null}
        </BottomBar>
      ) : null}
      {log ? <LogDialog feed={log} onClose={() => setLog(null)} /> : null}
      {editing ? (
        <LazyDialog onClose={() => setEdit(null)}>
          <FeedEditor feed={editing} focusAddress={edit?.address} onClose={() => setEdit(null)} />
        </LazyDialog>
      ) : null}
      {bulk === "delete" ? (
        <DeleteDialog
          feeds={selectedFeeds}
          notDrawn={notDrawn}
          onClose={() => setBulk(null)}
          onDone={exitSelect}
        />
      ) : null}
      {feedMenu.dialogs}
      {bulk === "enable" || bulk === "disable" ? (
        <ToggleDialog feeds={selectedFeeds} notDrawn={notDrawn} enable={bulk === "enable"} onClose={() => setBulk(null)} onDone={exitSelect} />
      ) : null}
    </div>
  );
}
