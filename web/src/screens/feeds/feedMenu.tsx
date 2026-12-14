import { Suspense, useEffect, useMemo, useState, type ReactNode } from "react";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { FolderInput, Globe, RefreshCw, Trash2 } from "lucide-react";
import { Link, type LinkProps } from "react-router";
import { invalidateFeeds, refreshFeed } from "@/api/admin";
import { failed } from "@/api/client";
import { keys, readItems, useBootstrap } from "@/api/queries";
import type { Feed } from "@/api/types";
import { closeRowMenu, openRowMenu, rowMenuFromFocus, rowMenuStore } from "@/gestures/rowMenu";
import { useLongPressMenu } from "@/gestures/useLongPressMenu";
import { cn } from "@/lib/cn";
import { useDevicePrefs } from "@/lib/devicePrefs";
import { openFeedEditor } from "@/lib/feedEditor";
import { failureReason, feedName } from "@/lib/feedStatus";
import { MarkAllIcon, MoreIcon, actionIcon, actionLabel, markAllLabel, markAllReach } from "@/lib/itemActionTable";
import { useItemActions } from "@/lib/itemActions";
import { lazyScreen } from "@/lib/lazyScreen";
import { externalLinkProps, resolveLinkTarget } from "@/lib/links";
import { browserOnlineStore } from "@/lib/offlineState";
import { safeHttpUrl } from "@/lib/safeUrl";
import { useStore, useStoreSelector } from "@/lib/store";
import { useLatestRef } from "@/lib/useLatestRef";
import { dismissToast, progressToast, toast } from "@/shell/toasts";
import { Button } from "@/ui/button";
import { Icon } from "@/ui/Icon";
import { DropdownMenu } from "@/ui/menu";
import { useMarkAllConfirm } from "../MarkAllConfirm";
import { feedLabel } from "./FeedRowName";

// What can be done to a feed, wherever one is shown: one list of items, in one order, over one set of actions. A
// surface draws a button for the menu and says where it goes after a move or a delete; the rest is here.

// The dialogs load when first opened: the article list carries this menu, and the main chunk need not carry them.
const MoveDialog = lazyScreen(() => import("./BulkActions").then((m) => ({ default: m.MoveDialog })));
const DeleteDialog = lazyScreen(() => import("./BulkActions").then((m) => ({ default: m.DeleteDialog })));

/**
 * The destructive look of a menu item: danger text (4.5:1 on the menu's page colour in every scheme, npm run
 * contrast). Highlighted it is underlined instead of filled (danger text is under 4.5:1 on the selection fill in six
 * schemes); the keyboard also gets the one focus ring.
 */
export const MENU_DANGER = "font-semibold text-danger data-[highlighted]:bg-transparent data-[highlighted]:underline";

/**
 * Fetch one feed now and say how it went: Refresh now, in the feed menu and in the feed editor. Each answer names the
 * feed, so one that replaces another feed's message still says which feed it is about.
 */
export async function refreshNow(qc: QueryClient, feed: Feed): Promise<void> {
  const name = feedName(feed);
  try {
    const r = await refreshFeed(feed.id);
    invalidateFeeds(qc);
    // Latest by feed shows the feed's newest headlines: a fetch that changed them asks for them again, as the event
    // stream's fetch.done does (it may not be open).
    if (!r.pending && !r.error && r.new_items) void qc.invalidateQueries({ queryKey: keys.feedsLatest });
    if (r.pending) toast(`Still fetching ${name}. Check Feed health in a moment.`);
    else if (r.error) toast(`Couldn't fetch ${name}. ${failureReason({ last_error: r.error, last_error_class: r.error_class })}.`, "error");
    else toast(r.new_items ? `${name}: ${r.new_items} new article${r.new_items === 1 ? "" : "s"}` : `${name}: no new articles`);
  } catch (e) {
    toast(failed(`fetch ${name}`, e), "error");
  }
}

export interface FeedMenuActions {
  edit: (feed: Feed) => void;
  refresh: (feed: Feed) => void;
  /** Ask first; the Undo toast follows. */
  markRead: (feed: Feed) => void;
  /** `from` names the place the menu was opened in, handed back once the dialog has done its work. */
  move: (feed: Feed, from: string) => void;
  remove: (feed: Feed, from: string) => void;
}

interface Place {
  /** A feed was moved to `folder`. */
  onMoved?: (feed: Feed, folder: string, from: string) => void;
  onDeleted?: (feed: Feed, from: string) => void;
}

type Asking = { kind: "move" | "delete"; feed: Feed; from: string };

/** The feed menu's actions, which keep their identity between renders, and the dialogs they open: draw `dialogs` once. */
export function useFeedMenu(place: Place = {}): { actions: FeedMenuActions; dialogs: ReactNode } {
  const qc = useQueryClient();
  const act = useItemActions();
  const markAll = useMarkAllConfirm();
  const [asking, setAsking] = useState<Asking | null>(null);
  const now = useLatestRef({ qc, act, ask: markAll.ask });
  const actions = useMemo<FeedMenuActions>(
    () => ({
      edit: (feed) => openFeedEditor(feed.id),
      // The menu closes at once and the server can take 15 s: say it started, until the answer comes. An info answer
      // takes the toast's place; an error answer shows beside it, so the start is dropped then.
      refresh: (feed) => {
        const started = progressToast(`Refreshing ${feedName(feed)}…`);
        void refreshNow(now.current.qc, feed).then(() => dismissToast(started));
      },
      markRead: (feed) => {
        const scope = { view: "unread", feed: feed.id } as const;
        // The question names no count. What it marks is bounded by the moment it opened: the server's as_of for the feed
        // is read first and sent as max_id, so an article that arrives while the question is open stays unread. If that
        // read fails the question is not opened, rather than marking without a bound.
        void readItems(scope, "", 1, undefined, { fresh: true }).then(
          ({ page }) => {
            now.current.ask(markAllLabel(scope, null), markAllReach(scope, feedName(feed)), () => {
              void now.current.act.markAll(scope, page.as_of, []).then(() => {
                invalidateFeeds(now.current.qc);
                void now.current.qc.invalidateQueries({ queryKey: keys.feedsLatest });
              });
            });
          },
          (e) => toast(failed("mark that feed read", e), "error"),
        );
      },
      move: (feed, from) => setAsking({ kind: "move", feed, from }),
      remove: (feed, from) => setAsking({ kind: "delete", feed, from }),
    }),
    [now],
  );
  const dialogs = (
    <>
      {markAll.dialog}
      {asking ? <FeedDialog asking={asking} place={place} onClose={() => setAsking(null)} /> : null}
    </>
  );
  return { actions, dialogs };
}

/** Move to folder and Delete feed: the dialogs of Select mode, for one feed. */
function FeedDialog({ asking: { kind, feed, from }, place, onClose }: { asking: Asking; place: Place; onClose: () => void }) {
  const boot = useBootstrap();
  return (
    <Suspense fallback={null}>
      {kind === "move" ? (
        <MoveDialog feeds={[feed]} folders={boot.data?.folders ?? []} allFeeds={boot.data?.feeds ?? []} onClose={onClose} onDone={(folder) => place.onMoved?.(feed, folder, from)} />
      ) : (
        <DeleteDialog feeds={[feed]} onClose={onClose} onDone={() => place.onDeleted?.(feed, from)} />
      )}
    </Suspense>
  );
}

/**
 * The items of the feed menu, in order. Open website is left out for a feed with no usable site address, and offline,
 * where it could not open (as an article's links are). Mark all is offered while there is something unread; a list
 * whose own Mark all covers the whole feed passes `markAll={false}`.
 */
export function FeedMenuItems({
  feed,
  actions,
  from = "",
  unread = feed.unread,
  markAll = true,
  refresh = true,
  extra,
}: {
  feed: Feed;
  actions: FeedMenuActions;
  from?: string;
  unread?: number;
  markAll?: boolean;
  /** Refresh now: a screen whose feed may be paused (the server answers 409) passes whether it is enabled. */
  refresh?: boolean;
  /** The screen's own items, drawn after Move to folder between separators; Delete feed stays last. */
  extra?: ReactNode;
}) {
  const target = resolveLinkTarget(useDevicePrefs().linkTarget);
  const online = useStore(browserOnlineStore);
  const site = online ? safeHttpUrl(feed.site_url) : undefined;
  return (
    <>
      <DropdownMenu.Item onSelect={() => actions.edit(feed)}>
        <Icon of={actionIcon("editFeed")} />
        {actionLabel("editFeed")}
      </DropdownMenu.Item>
      {refresh ? (
        <DropdownMenu.Item onSelect={() => actions.refresh(feed)}>
          <Icon of={RefreshCw} />
          Refresh now
        </DropdownMenu.Item>
      ) : null}
      {markAll && unread > 0 ? (
        <DropdownMenu.Item onSelect={() => actions.markRead(feed)}>
          <Icon of={MarkAllIcon} />
          {markAllLabel({ view: "unread", feed: feed.id }, unread)}
        </DropdownMenu.Item>
      ) : null}
      {site ? (
        <DropdownMenu.Item asChild>
          <a href={site} {...externalLinkProps(target)}>
            <Icon of={Globe} />
            Open website
          </a>
        </DropdownMenu.Item>
      ) : null}
      <DropdownMenu.Item onSelect={() => actions.move(feed, from)}>
        <Icon of={FolderInput} />
        Move to folder
      </DropdownMenu.Item>
      {extra ? (
        <>
          <DropdownMenu.Separator className="my-1 h-px bg-line" />
          {extra}
        </>
      ) : null}
      <DropdownMenu.Separator className="my-1 h-px bg-line" />
      <DropdownMenu.Item className={MENU_DANGER} onSelect={() => actions.remove(feed, from)}>
        <Icon of={Trash2} />
        Delete feed
      </DropdownMenu.Item>
    </>
  );
}

/** The head of a feed's menu: a bottom sheet covers the row or block it came from, so the menu says which feed it is for. */
export function FeedMenuLabel({ feed }: { feed: Feed }) {
  return <DropdownMenu.Label className="truncate px-3 pt-2 pb-1 text-xs font-semibold text-fg2">{feedLabel(feed)}</DropdownMenu.Label>;
}

/** The name of a row's menu in rowMenuStore, which article rows use too (by article id). */
const rowKey = (from: string) => `feed-row:${from}`;
/** The id of a row's menu button, for focus to be put back on it. */
export const feedRowMenuId = (from: string) => `feed-row-menu-${from}`;

/** A feed row's link. A long press on it, or the context menu with a mouse, opens the menu of the row `from`. */
export function FeedRowLink({ from, className, ...rest }: LinkProps & { from: string }) {
  const press = useLongPressMenu(rowKey(from));
  return <Link {...rest} {...press} draggable={false} className={cn(className, "select-none [-webkit-touch-callout:none]")} />;
}

/** A feed row's More button and its menu. `from` is the row's own name: one feed can have a row in several places. */
export function FeedRowMenu({
  feed,
  actions,
  from,
  anchor = "button",
  extra,
  refresh,
  triggerLabel,
}: {
  feed: Feed;
  actions: FeedMenuActions;
  from: string;
  /** "hidden": the trigger is out of the tab order and the accessibility tree (the sidebar opens the menu itself). */
  anchor?: "button" | "hidden";
  extra?: ReactNode;
  refresh?: boolean;
  /** The trigger's accessible name; default "More actions for <feed>". */
  triggerLabel?: string;
}) {
  const key = rowKey(from);
  const open = useStoreSelector(rowMenuStore, (k) => k === key);
  // As on an article row: a menu opened by a long press, with focus nowhere, gives focus back to nothing.
  const [hadFocus, setHadFocus] = useState(false);
  // Read in the render that opens the menu, however it opened (its button, a long press, the context-menu key),
  // before the menu takes focus.
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) setHadFocus(rowMenuFromFocus() && !!document.activeElement && document.activeElement !== document.body);
  }
  // A row that leaves with its menu open does not leave it open for the row that comes back.
  useEffect(
    () => () => {
      if (rowMenuStore.get() === key) closeRowMenu();
    },
    [key],
  );
  return (
    <DropdownMenu.Root
      open={open}
      onOpenChange={(o) => {
        if (!o) return closeRowMenu();
        openRowMenu(key, true);
      }}
    >
      <DropdownMenu.Trigger asChild>
        <Button
          variant="ghost"
          size="icon"
          className="shrink-0"
          id={feedRowMenuId(from)}
          data-row-actions=""
          aria-label={triggerLabel ?? `More actions for ${feedLabel(feed)}`}
          {...(anchor === "hidden" ? { tabIndex: -1, "aria-hidden": true } : {})}
        >
          <MoreIcon aria-hidden="true" />
        </Button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content
          align="end"
          sideOffset={4}
          popoverWidth="min-w-56"
          data-no-focus-return={hadFocus ? undefined : ""}
          onCloseAutoFocus={(e) => {
            if (!hadFocus) e.preventDefault();
            setHadFocus(false);
          }}
        >
          <FeedMenuLabel feed={feed} />
          <FeedMenuItems feed={feed} actions={actions} from={from} refresh={refresh} extra={extra} />
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}
