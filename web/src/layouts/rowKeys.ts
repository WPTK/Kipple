import type { KeyboardEvent } from "react";
import { ROW_KEYSHORTCUTS } from "./rowTabStop";
import { focusFromScript } from "@/lib/lastInput";

/** The keys that move focus between rows (and Space, which opens a row's link). */
const ROW_KEYS = new Set([...ROW_KEYSHORTCUTS.split(" "), " "]);

/**
 * What the arrow keys visit on a page of stories, in the order it is drawn, which is its DOM order: its stories
 * (article ids) and the buttons it marks `data-stop-id` (the Digest's "N more" and Retry), which are not Tab stops of
 * their own.
 */
export function pageOrder(container: HTMLElement | null): string[] {
  const els = container?.querySelectorAll<HTMLElement>("article[data-item-id],[data-stop-id]") ?? [];
  return [...els].map((e) => e.dataset.itemId ?? e.dataset.stopId ?? "");
}

/**
 * Where a box `h` px tall, now `y` px below the top of a view `room` px tall, has to be to show in it, moved as little as
 * needed: whole where it fits, else filling the view.
 */
export function nearestY(y: number, h: number, room: number): number {
  const [low, high] = h <= room ? [0, room - h] : [room - h, 0];
  return Math.min(high, Math.max(low, y));
}

/** A row's link, or a stop's button. */
const linkOf = (container: HTMLElement | null, id: string) =>
  container?.querySelector<HTMLElement>(`[data-item-id="${CSS.escape(id)}"] a,[data-stop-id="${CSS.escape(id)}"] :is(a,button)`);

/** How far to scroll `container` to show `el`, as little as needed. */
function offBy(container: HTMLElement, el: Element): number {
  const r = el.getBoundingClientRect();
  const y = r.top - container.getBoundingClientRect().top;
  return y - nearestY(y, r.height, container.clientHeight);
}

/** The same for a row's link, which can be out of view in a low window while its row is not. */
export function linkOffBy(container: HTMLElement | null, id: string): number {
  const link = linkOf(container, id);
  return container && link ? offBy(container, link) : 0;
}

/**
 * Scroll a page's story into view, as little as needed; with an `edge`, show that end of the page, and of the story there
 * only its link has to be in view. Only `container` scrolls: the browser's own scrollIntoView scrolls everything around
 * it that can move, the app's frame too.
 */
export function storyIntoView(container: HTMLElement | null, id: string, edge?: RowMove["edge"]): void {
  if (container && edge) container.scrollTop = edge === "start" ? 0 : container.scrollHeight;
  const el = edge ? linkOf(container, id) : container?.querySelector(`[data-item-id="${CSS.escape(id)}"],[data-stop-id="${CSS.escape(id)}"]`);
  if (!container || !el) return;
  const by = offBy(container, el);
  if (by) container.scrollTop += by;
}

/** Put keyboard focus on a row's link (or a stop's button). */
export function focusRow(container: HTMLElement | null, id: string): void {
  focusFromScript(linkOf(container, id), { preventScroll: true });
}

/** What a key taken for the list asks for. */
export interface RowMove {
  /** The id to move focus to; undefined when focus stays (Space, or already at the end). */
  to: string | undefined;
  /** Home and End: the end of the list to show, whatever is above the first story or below the last. */
  edge?: "start" | "end";
}

/**
 * ArrowUp and ArrowDown move focus between rows from any control in a row (its link, star or menu button), Home and End
 * to the first and last, with that end of the list in view, PageUp and PageDown by a screenful; they only move focus.
 * Space on a row's link opens it, as Enter does (a link alone would scroll the page). A screen with many rows is one Tab
 * stop, and these keys are how the keyboard reaches the others. Taken in the capture phase so a closed menu button does
 * not turn ArrowDown into "open the menu". Left alone: text fields, an open menu button, and anything inside an open menu
 * or dialog.
 *
 * Returns null when the key is not for the list. Otherwise the key was taken.
 */
export function rowKeyMove(e: KeyboardEvent, order: () => string[], pageRows: (row: HTMLElement) => number): RowMove | null {
  if (!ROW_KEYS.has(e.key)) return null;
  if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey || e.isDefaultPrevented()) return null;
  const target = e.target instanceof HTMLElement ? e.target : null;
  const row = target?.closest<HTMLElement>("[data-item-id],[data-stop-id]") ?? null;
  if (!target || !row) return null;
  if (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName)) return null;
  if (target.getAttribute("aria-expanded") === "true") return null;
  if (target.closest('[role="menu"],[role="dialog"]')) return null;
  if (e.key === " ") {
    if (target.tagName !== "A") return null; // a row's buttons take Space themselves
    e.preventDefault();
    target.click();
    return { to: undefined };
  }
  const ids = order();
  const at = ids.indexOf(row.dataset.itemId ?? row.dataset.stopId ?? "");
  const last = ids.length - 1;
  const page = pageRows(row);
  const to =
    e.key === "ArrowDown" ? at + 1
    : e.key === "ArrowUp" ? at - 1
    : e.key === "Home" ? 0
    : e.key === "End" ? last
    : Math.min(last, Math.max(0, at + (e.key === "PageDown" ? page : -page)));
  e.preventDefault();
  e.stopPropagation();
  if (e.key === "Home" || e.key === "End") return { to: ids[to], edge: e.key === "Home" ? "start" : "end" };
  return { to: to === at ? undefined : ids[to] };
}
