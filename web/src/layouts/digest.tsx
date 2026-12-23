import { useEffect, useRef, type ReactNode } from "react";
import { Link, type To } from "react-router";
import { useLongPressMenu } from "@/gestures/useLongPressMenu";
import type { Card, Headline } from "@/api/types";
import { cn } from "@/lib/cn";
import { articleTo } from "@/lib/routes";
import { useDevicePrefs } from "@/lib/devicePrefs";
import { MarkAllIcon } from "@/lib/itemActionTable";
import { useFingerOnly } from "@/lib/useMedia";
import { Button } from "@/ui/button";
import { Icon } from "@/ui/Icon";
import { Bone } from "@/ui/kit";
import { UnreadCount, unreadName } from "@/ui/UnreadCount";
import { ListImage, PublishedTime, RowMenu, StarButton, UnreadDot, rowLinkProps, titleTone, useImageFailure } from "./parts";
import { ROW_KEYSHORTCUTS, RowTabStop, stopId } from "./rowTabStop";
import type { DigestSectionView, ListLayout, PageProps, RowMenuActions } from "./types";
import { focusFromScript } from "@/lib/lastInput";

// The Digest (docs/maintainers/ui-decisions.md, "The Digest"). A page of sections, one for each folder, feed or reading time: the
// section's name in the theme's accent, its first few unread articles, and "N more in <name>" to open it out in place.
// A section loads on its own, so one that is slow or failing never holds up the rest; it draws what digestSource.ts hands
// it, in that order, so the DOM order is the reading order. A read article keeps its place: its title turns to the
// secondary color (which meets 4.5:1 in every theme) and its picture fades.

/** What a row draws of an article. A Card has all of it; Latest by feed sends only the headline. */
export type RowItem = Headline & { source?: string; image?: string | null };

interface RowProps<T extends RowItem> {
  item: T;
  to: To;
  onOpen: (item: T) => void;
  /** The row's menu button (More actions), built by the caller from a Card; it also turns on long press. Without it the row has none. */
  menu?: ReactNode;
  /** The row's Star button, drawn in the row where there is no hover to reveal More (a finger-only device). Without it the row has none. */
  star?: ReactNode;
  /** Show the picture on the right, when the article has one. */
  images: boolean;
  /** Name the article's source before its time. A page under the source's own name leaves it out. */
  source?: boolean;
  selected: boolean;
  /** This article's link is the page's one Tab stop. */
  tabStop: boolean;
}

/** An article: its title first, then its source and time, and a picture on the right when there is one and pictures are on. */
export function DigestRow<T extends RowItem>({ item, to, onOpen, menu, star, images, source = true, selected, tabStop }: RowProps<T>) {
  const press = useLongPressMenu(item.id);
  const failure = useImageFailure(item.image);
  const unread = !item.read;
  const picture = images && !!item.image;
  return (
    <article
      data-item-id={item.id}
      data-read={item.read || undefined}
      data-selected={selected || undefined}
      {...(menu ? press : {})}
      // The menu button is laid over the row's corner, so it takes no room (and a hidden one none at all).
      className={cn(
        "row-host relative flex min-h-[var(--row-min)] items-start gap-3 border-b border-line py-[var(--row-py)] pr-4 pl-3 [-webkit-touch-callout:none]",
        selected ? "bg-selection" : "hover:bg-surface",
      )}
    >
      <UnreadDot unread={unread} className="mt-2" />
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <h3 dir="auto" className={cn("font-reading text-base leading-snug", titleTone(unread))}>
          <Link
            to={to}
            tabIndex={tabStop ? undefined : -1}
            onClick={() => onOpen(item)}
            aria-keyshortcuts={ROW_KEYSHORTCUTS}
            {...rowLinkProps(item)}
          >
            {item.title || "Untitled"}
          </Link>
        </h3>
        <p className="flex items-center gap-1.5 text-xs text-fg2">
          {source ? <span dir="auto" className="truncate">{item.source}</span> : null}
          {source ? <span aria-hidden="true">·</span> : null}
          <PublishedTime item={item} className="shrink-0" />
        </p>
      </div>
      {picture ? <ListImage src={item.image!} failure={failure} className={cn("size-16 shrink-0 rounded-lg bg-surface object-cover", item.read && "opacity-60")} /> : null}
      {menu || star ? (
        <RowTabStop.Provider value={tabStop}>
          {star}
          {menu}
        </RowTabStop.Provider>
      ) : null}
    </article>
  );
}

/** A button between the articles that the arrow keys visit, like an article, and Tab does not (the page is one Tab stop). */
function Stop({ id, children }: { id: string; children: React.ReactNode }) {
  return (
    <div data-stop-id={id} className="flex justify-start px-1 py-1">
      {children}
    </div>
  );
}

/** Loading stand-in for a Digest row: a title line and a source line. */
function DigestRowSkeleton() {
  return (
    <div aria-hidden="true" className="flex min-h-[var(--row-min)] flex-col gap-2 border-b border-line px-4 py-3">
      <Bone className="h-4 w-11/12" />
      <Bone className="h-3 w-1/3" />
    </div>
  );
}

function SectionSkeleton({ rows }: { rows: number }) {
  return (
    <div aria-hidden="true" data-testid="digest-skeleton">
      {Array.from({ length: rows }, (_, i) => (
        <DigestRowSkeleton key={i} />
      ))}
    </div>
  );
}

/** "7 more in Tech", or "More in Tech" where the number is not known. Unnamed, the heading above is the name: "7 more", "More". */
const moreLabel = (s: Pick<DigestSectionView, "title" | "moreCount">, named = true): string =>
  s.moreCount ? `${s.moreCount} more${named ? ` in ${s.title}` : ""}` : named ? `More in ${s.title}` : "More";

interface SectionProps {
  section: DigestSectionView;
  rows: number;
  images: boolean;
  /** The heading says how many articles the section holds ("3 new"). */
  counts: boolean;
  /** The "more" button names its section. */
  named: boolean;
  scope: PageProps["scope"];
  onOpen: (item: Card) => void;
  actions: RowMenuActions;
  selectedId: string | undefined;
  tabStopId: string | undefined;
  expand: (key: string) => void;
  retry: (key: string) => void;
  markSection?: (key: string) => void;
}

function DigestSection({ section: s, rows, images, counts, named, scope, onOpen, actions, selectedId, tabStopId, expand, retry, markSection }: SectionProps) {
  const box = useRef<HTMLElement>(null);
  const fingerOnly = useFingerOnly();
  const { unreadBadge } = useDevicePrefs();
  // The heading's count is the unread articles the feeds say the section holds; the New page's heading says "N new" instead.
  const unread = counts ? null : s.unread;
  const name = unread !== null ? unreadName(s.title, unread, unreadBadge) : counts && s.total ? `${s.title}, ${s.total} new` : s.title;
  // Marking is offered once the section's articles are in; it stays (aria-disabled) when the count says nothing is left,
  // so focus is never dropped. Without a count (an All list, the New page) it is always open: the section may hold unread
  // articles that are not loaded.
  const canMark = unread === null || unread > 0 || s.cards.some((c) => !c.read);
  // Pressing "N more" or Retry takes its button away (or moves it): focus goes to the first article the press brought in.
  // The press is forgotten once its request has settled without bringing any (a failed Retry), or after a while, so a
  // later refetch never takes focus from where the reader has gone.
  const from = useRef<{ at: number; started: boolean } | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => {
    const f = from.current;
    if (!f) return;
    if (s.cards.length > f.at) {
      const id = s.cards[f.at]!.id;
      from.current = null;
      focusFromScript(box.current?.querySelector<HTMLElement>(`[data-item-id="${CSS.escape(id)}"] a`), { preventScroll: true });
    } else if (s.busy) f.started = true;
    else if (f.started) from.current = null;
  });
  useEffect(() => () => clearTimeout(timer.current), []);
  // A press while the section is already loading is ignored (aria-disabled does not stop a click).
  const press = (act: (key: string) => void) => {
    if (s.loadingMore || (s.state === "loading" && s.error == null)) return;
    from.current = { at: s.cards.length, started: false };
    clearTimeout(timer.current);
    timer.current = setTimeout(() => (from.current = null), 10_000);
    act(s.key);
  };
  return (
    // A plain section with no accessible name, so a long page does not add a landmark for each; its h2 is what heading navigation finds.
    <section ref={box} data-section={s.key} className="pt-4">
      <h2
        // An explicit name, so the Mark button inside is not read as part of it: what the badge shows ("News, 205 unread", "News" with the Unread badge off) or "N new".
        aria-label={name}
        className="flex items-center gap-2 px-4 pb-1 text-sm font-semibold tracking-wide text-accent uppercase"
      >
        <span className="min-w-0 break-words">{s.title}</span>
        {counts && s.total ? <span className="text-xs font-normal tracking-normal text-fg2 normal-case">{s.total} new</span> : null}
        <span className="ml-auto" />
        {unread !== null ? <UnreadCount n={unread} noun="" /> : null}
        {markSection && s.state === "ready" ? (
          // Reached with the arrow keys between the articles, like "N more": the page stays one Tab stop.
          <span data-stop-id={stopId("mark", s.key)} className="-mr-2 inline-flex shrink-0">
            <button
              type="button"
              tabIndex={-1}
              aria-keyshortcuts={ROW_KEYSHORTCUTS}
              aria-label={`Mark section read: ${s.title}`}
              aria-disabled={!canMark || undefined}
              title="Mark section read"
              onClick={() => canMark && markSection(s.key)} // aria-disabled does not stop a click
              className="hit-row inline-flex items-center justify-center rounded-lg text-fg2 normal-case hover:text-fg aria-disabled:opacity-50"
            >
              <Icon of={MarkAllIcon} />
            </button>
          </span>
        ) : null}
      </h2>
      {s.error != null ? (
        <div role="alert" className="flex items-center gap-2 border-b border-line px-4 py-2 text-sm text-fg2">
          <span>Couldn&apos;t load {s.title}.</span>
          <Stop id={stopId("retry", s.key)}>
            <Button variant="ghost" tabIndex={-1} aria-keyshortcuts={ROW_KEYSHORTCUTS} onClick={() => press(retry)}>
              Retry
            </Button>
          </Stop>
        </div>
      ) : s.state === "loading" ? (
        <SectionSkeleton rows={Math.max(1, Math.min(rows, s.moreCount ?? rows))} />
      ) : (
        s.cards.map((item) => (
          <DigestRow
            key={item.id}
            item={item}
            to={articleTo(item.id, scope)}
            onOpen={onOpen}
            menu={<RowMenu item={item} actions={actions} revealOnHover className="row-touch-unseen absolute right-1 bottom-1 bg-bg/80" />}
            star={fingerOnly ? <StarButton item={item} onToggleStar={actions.toggleStar} className="-mr-2 shrink-0 self-center" /> : null}
            images={images}
            selected={item.id === selectedId}
            tabStop={item.id === tabStopId}
          />
        ))
      )}
      {s.state === "ready" && s.moreFailed ? (
        <div role="alert" className="flex items-center gap-2 px-4 py-1 text-sm text-fg2">
          <span>Couldn&apos;t load more of {s.title}.</span>
          <Stop id={stopId("retry", s.key)}>
            <Button variant="ghost" tabIndex={-1} aria-keyshortcuts={ROW_KEYSHORTCUTS} onClick={() => press(retry)}>
              Retry
            </Button>
          </Stop>
        </div>
      ) : s.state === "ready" && s.hasMore ? (
        <Stop id={stopId("more", s.key)}>
          <Button variant="ghost" tabIndex={-1} aria-keyshortcuts={ROW_KEYSHORTCUTS} aria-busy={s.loadingMore || undefined} aria-disabled={s.loadingMore || undefined} onClick={() => press(expand)} className="text-link" aria-label={s.loadingMore || named ? undefined : `${moreLabel(s, false)}, ${s.title}`}>
            {s.loadingMore ? "Loading" : moreLabel(s, named)}
          </Button>
        </Stop>
      ) : null}
    </section>
  );
}

/**
 * The Digest as a page layout: the sections digestSource.ts asks for and loads, in order. The page keeps one Tab stop
 * (the article that last had focus, else the selected one, else the first); its "N more" and Retry buttons are reached
 * with the arrow keys, between the articles, in the order they are drawn.
 */
function DigestPage({ items, scope, more, selectedId, tabStopId, onOpen, actions, digest }: PageProps) {
  if (!digest) return null;
  const present = new Set(items.map((i) => i.id));
  const stop = [tabStopId, selectedId].find((id) => id && present.has(id)) ?? items[0]?.id;
  return (
    <div data-digest="" className="bg-bg pb-10 text-fg">
      {digest.sections.map((s) => (
        <DigestSection
          key={s.key}
          section={s}
          rows={digest.rows}
          images={digest.images}
          counts={digest.counts}
          named={digest.named}
          scope={scope}
          onOpen={onOpen}
          actions={actions}
          selectedId={selectedId}
          tabStopId={stop}
          expand={digest.expand}
          retry={digest.retry}
          markSection={digest.markSection}
        />
      ))}
      {digest.counts && !more ? (
        <p data-testid="digest-end" className="px-4 pt-6 text-center text-sm text-fg2">
          That&apos;s every folder with something new.
        </p>
      ) : null}
    </div>
  );
}

/** A page of sections. Its list column is as wide as Compact's. */
export const digest: ListLayout = { id: "digest", label: "Digest", Page: DigestPage, Skeleton: DigestRowSkeleton, sectioned: true, paneRem: 22.5 };
