import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { CircleAlert, X } from "lucide-react";
import { handFocusOn } from "@/lib/handFocusOn";
import { createStore, useStore } from "@/lib/store";
import { dismissUndoToast, holdUndoToast, undoStore, undoToast } from "@/lib/undo";
import { Icon } from "@/ui/Icon";
import { useShort } from "@/lib/useMedia";

type ToastAction = { label: string; run: () => void };

export interface ToastItem {
  id: number;
  message: string;
  kind: "info" | "error";
  action?: ToastAction;
  /** A second answer beside `action`, for a message that offers two ways back. */
  second?: ToastAction;
  /** What the toast is about ("star", "read"): a later success on the same topic clears its error. */
  topic?: string;
  /** Work under way: no timer, the caller dismisses it when the answer comes. */
  sticky?: boolean;
}

const toasts = createStore<ToastItem[]>([]);
/** How tall the toast region is now, from its top to the window's bottom (0 when empty): whether a toast is up. */
export const toastRoom = createStore(0);
/**
 * Where the toast region's top edge is, in window coordinates (null when no toast is up). What scrolls under the region
 * works out its own room from this (`roomUnderToast`): only it knows where its own bottom edge is.
 */
export const toastTop = createStore<number | null>(null);

/** The room a toast takes at the end of something whose bottom edge is at `bottom`: none where it ends above the toast. */
export function roomUnderToast(bottom: number, top: number | null): number {
  return top === null ? 0 : Math.max(0, Math.ceil(bottom - top));
}

/**
 * How much of the end of `el` (a scroller) the toast covers: what it pads its end by, so its last line can be scrolled clear.
 * It follows the toast, the element's own size and the window's, so it is right on a phone (the scroller ends above the
 * bar the toast stands over) and in a wide column (the scroller does not reach the window's bottom).
 */
export function useRoomUnderToast(el: HTMLElement | null): number {
  const subscribe = useCallback(
    (notify: () => void) => {
      const unTop = toastTop.subscribe(notify);
      const ro = new ResizeObserver(notify);
      if (el) ro.observe(el);
      window.addEventListener("resize", notify);
      return () => {
        unTop();
        ro.disconnect();
        window.removeEventListener("resize", notify);
      };
    },
    [el],
  );
  const read = () => (el ? roomUnderToast(el.getBoundingClientRect().bottom, toastTop.get()) : 0);
  return useSyncExternalStore(subscribe, read, read);
}
let seq = 0;

/**
 * The dialogs on screen, oldest first, numbered in one sequence with the messages: a message belongs to the newest dialog
 * that was open when it was sent, and to the page when there was none. A dialog that closes hands its messages to what is
 * under it. So a message is never behind the dialog that sent it, and one from before the dialog stays with the page.
 */
const dialogs = createStore<{ key: string; n: number }[]>([]);
const placeOf = (t: ToastItem, open: { key: string; n: number }[]): string | null => open.findLast((d) => d.n < t.id)?.key ?? null;

/** Polite live-region announcement (new items, refresh results, star state). */
const announcement = createStore<{ n: number; message: string }>({ n: 0, message: "" });

export function announce(message: string): void {
  announcement.set((a) => ({ n: a.n + 1, message }));
}

/** Errors are announced assertively, through their own persistent region. */
const alertAnnouncement = createStore<{ n: number; message: string }>({ n: 0, message: "" });

export function toast(message: string, kind: ToastItem["kind"] = "info", action?: ToastItem["action"], topic?: string, second?: ToastItem["second"]): number {
  const id = ++seq;
  // The visible toast is not itself a live region: a freshly mounted role=status/alert node is
  // often not announced on iOS VoiceOver. The persistent regions in <LiveRegion> speak instead.
  // The actions are named after the message, so a listener knows what the toast offers.
  const offers = [action?.label, second?.label].filter((l): l is string => !!l);
  const said = offers.length ? [message, ...offers].map((s) => (/[.!?…]$/.test(s) ? s : `${s}.`)).join(" ") : message;
  if (kind === "error") alertAnnouncement.set((a) => ({ n: a.n + 1, message: said }));
  else announce(said);
  // One toast per kind at a time: a newer info or error replaces the older one instead of stacking under it.
  toasts.set((t) => [...t.filter((x) => x.kind !== kind), { id, message, kind, action, second, topic }]);
  return id;
}

/** Whether a message on screen still offers an action (Undo, Just this article): the reader may yet take it. */
/** An info toast for work under way, with no timer: the caller dismisses it with the id when the work ends. */
export function progressToast(message: string): number {
  const id = toast(message);
  toasts.set((t) => t.map((x) => (x.id === id ? { ...x, sticky: true } : x)));
  return id;
}

export function toastOffersAction(): boolean {
  return !!undoStore.get().toast || toasts.get().some((t) => t.action || t.second);
}

export function dismissToast(id: number): void {
  toasts.set((t) => t.filter((x) => x.id !== id));
}

/** The change on `topic` went through: drop an error toast it left behind. */
export function settleToasts(topic: string): void {
  toasts.set((t) => (t.some((x) => x.kind === "error" && x.topic === topic) ? t.filter((x) => !(x.kind === "error" && x.topic === topic)) : t));
}

export function clearToasts(): void {
  toasts.set([]);
  announcement.set({ n: 0, message: "" });
  alertAnnouncement.set({ n: 0, message: "" });
}

/** Space the toasts leave at the bottom for the chrome that is showing (tab bar, article toolbar, none). */
export type ToastInset = "tabbar" | "toolbar" | "none";
const INSET: Record<ToastInset, string> = {
  tabbar: "var(--tabbar-h)",
  toolbar: "calc(var(--toolbar-h) + 1px)",
  none: "0px",
};

/** How long a toast stays: help and info text 8 s, a toast with an action (Undo) 15 s, an error or work under way until dismissed. */
export const INFO_MS = 8_000;
export const ACTION_MS = 15_000;
export function toastMs(t: Pick<ToastItem, "kind" | "action" | "sticky">): number | null {
  if (t.kind === "error" || t.sticky) return null;
  return t.action ? ACTION_MS : INFO_MS;
}

/** Toast look, shared with the undo toast: an accent-tinted surface with an accent border and a real shadow. */
export const TOAST_SURFACE =
  "border-2 bg-[var(--kp-toast-bg)] text-fg shadow-toast data-[kind=error]:border-danger border-accent";

/**
 * Toast region. Toasts stay 8 s (15 s with an action, errors until dismissed) and hold while hovered or focused.
 * Announcements go through LiveRegion. `anchor="column"` puts the region at the bottom-left of its positioned parent
 * (the shell's main column, so beside the sidebar and under the list) instead of centred on the window.
 */
export function Toasts({ children, inset = "tabbar", anchor = "window" }: { children?: ReactNode; inset?: ToastInset; anchor?: "window" | "column" }) {
  const open = useStore(dialogs);
  const list = useStore(toasts).filter((t) => placeOf(t, open) === null);
  const region = useRef<HTMLDivElement>(null);
  // The region says where its top edge is (`toastTop`), so what scrolls under it, an open article, pads its end by what the
  // toast covers of it and a line the toast would cover can be scrolled clear. Nothing else ties the two.
  useEffect(() => {
    const el = region.current;
    if (!el) return;
    const publish = () => {
      if (!el.childElementCount) {
        toastTop.set(null);
        toastRoom.set(0);
        return;
      }
      const top = el.getBoundingClientRect().top;
      toastTop.set(top);
      toastRoom.set(Math.max(0, Math.ceil(window.innerHeight - top)));
    };
    // The region moves without changing size when the window is resized (or a phone turns: a new safe-area inset) and when
    // a screen's bottom bar changes height (--bottom-bar-h, set on the root) while the toast stays up.
    const ro = new ResizeObserver(publish);
    ro.observe(el);
    const mo = new MutationObserver(publish);
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ["style"] });
    window.addEventListener("resize", publish);
    window.visualViewport?.addEventListener("resize", publish);
    publish();
    return () => {
      ro.disconnect();
      mo.disconnect();
      window.removeEventListener("resize", publish);
      window.visualViewport?.removeEventListener("resize", publish);
      toastTop.set(null);
      toastRoom.set(0);
    };
  }, [list.length]);
  return (
    <div
      ref={region}
      // Under a dialog's dimmed layer (z-40) while one is open, with the rest of the page.
      className={`pointer-events-none inset-x-0 ${open.length ? "z-30" : "z-50"} flex flex-col gap-2 px-4 ${anchor === "column" ? "absolute items-start" : "fixed items-center"}`}
      data-testid="toast-region"
      data-inset={inset}
      data-anchor={anchor}
      style={{ bottom: `calc(${INSET[inset]} + var(--bottom-bar-h, 0px) + env(safe-area-inset-bottom) + 0.5rem)` }}
    >
      {list.map((t) => (
        <ToastView key={t.id} t={t} />
      ))}
      {children}
    </div>
  );
}

/**
 * The messages of one dialog, inside it: above the dimmed page, in the dialog's focus order, and part of its height, so
 * they cover none of its fields or buttons. They stand at the edge the dialog grows from (the top of a phone's sheet, the
 * bottom of a centred dialog); a dialog that already has its full height gives the room from the part that scrolls, so its
 * buttons can move by that much. Rendered last in the dialog by `Modal`.
 */
export function DialogToasts() {
  const key = useId();
  useLayoutEffect(() => {
    dialogs.set((d) => [...d, { key, n: ++seq }]);
    return () => dialogs.set((d) => d.filter((x) => x.key !== key));
  }, [key]);
  const open = useStore(dialogs);
  const list = useStore(toasts).filter((t) => placeOf(t, open) === key);
  if (!list.length) return null;
  return (
    <div data-testid="dialog-toasts" className="order-first flex shrink-0 flex-col gap-2 px-5 pt-4 *:max-w-full sm:order-none sm:pt-0 sm:pb-4">
      {list.map((t) => (
        <ToastView key={t.id} t={t} />
      ))}
    </div>
  );
}

function ToastView({ t }: { t: ToastItem }) {
  // Hovering or focusing a toast holds its clock; leaving it starts the full time again.
  const [held, setHeld] = useState(false);
  const ms = toastMs(t);
  useEffect(() => {
    if (ms === null || held) return;
    const h = setTimeout(() => dismissToast(t.id), ms);
    return () => clearTimeout(h);
  }, [t.id, ms, held]);
  // Running either action closes the toast.
  const closing = (a: ToastAction | undefined) =>
    a && {
      label: a.label,
      run: () => {
        a.run();
        dismissToast(t.id);
      },
    };
  return (
    <ToastCard
      kind={t.kind}
      message={t.message}
      action={closing(t.action)}
      second={closing(t.second)}
      onDismiss={() => dismissToast(t.id)}
      onHold={setHeld}
    />
  );
}

/**
 * The one toast look and behaviour: message, an optional action, and a Dismiss button on every toast (a toast that
 * times out must also be closable, WCAG 2.2.1). Hovering or focusing it holds its clock through `onHold`.
 */
function ToastCard({
  kind,
  message,
  action,
  second,
  onDismiss,
  onHold,
}: {
  kind: ToastItem["kind"];
  message: string;
  action?: { label: string; run: () => void; disabled?: boolean };
  second?: { label: string; run: () => void };
  onDismiss: () => void;
  onHold: (hold: boolean) => void;
}) {
  // A short screen (a phone held sideways) has no height for a second row: the toast stays one row and as wide as the
  // window, so it does not reach the line that switches an article's text back.
  const short = useShort();
  const stacked = !!second && !short;
  const icon = kind === "error" ? <CircleAlert aria-hidden="true" className="size-5 shrink-0 text-danger" /> : null;
  const first = action && (
    <button
      type="button"
      className="hit rounded-md px-2 font-bold underline underline-offset-2 aria-disabled:opacity-50"
      // A busy action keeps its button (focus is not lost) but does nothing: the work is already under way.
      aria-disabled={action.disabled ? true : undefined}
      onClick={() => {
        if (!action.disabled) action.run();
      }}
    >
      {action.label}
    </button>
  );
  return (
    <div
      ref={handFocusOn}
      data-kind={kind}
      // Two actions do not fit beside the message on a narrow phone: the message takes the first row, and the actions a row
      // of their own under it, together at the start (a grid, so the tab order stays actions, then Dismiss). Dismiss spans
      // both rows at the end, so its 44 px do not leave a band under the message's text.
      className={`pointer-events-auto min-h-11 w-full ${second && short ? "max-w-full" : "max-w-[min(28rem,calc(var(--list-w,100vw)-2rem))]"} items-center rounded-xl px-4 py-2 text-sm ${stacked ? "grid grid-cols-[1fr_auto] gap-x-3 gap-y-1 " : "flex gap-3 "}${TOAST_SURFACE}`}
      onPointerEnter={() => onHold(true)}
      onPointerLeave={() => onHold(false)}
      onFocus={() => onHold(true)}
      onBlur={() => onHold(false)}
    >
      {stacked ? (
        <>
          <span className="col-start-1 row-start-1 flex items-center gap-3 font-medium">
            {icon}
            <span>{message}</span>
          </span>
          {/* -ml-2 lines the first action's text up with the message's (each button has its own px-2). */}
          <div className="col-start-1 row-start-2 -ml-2 flex flex-wrap justify-start gap-2">
            {first}
            <button type="button" className="hit rounded-md px-2 font-bold underline underline-offset-2" onClick={second.run}>
              {second.label}
            </button>
          </div>
        </>
      ) : (
        <>
          {icon}
          <span className="flex-1 font-medium">{message}</span>
          {first}
          {second && (
            <button type="button" className="hit rounded-md px-2 font-bold underline underline-offset-2" onClick={second.run}>
              {second.label}
            </button>
          )}
        </>
      )}
      <button
        type="button"
        aria-label="Dismiss"
        className={`hit -mr-2 inline-flex items-center justify-center rounded-md ${stacked ? "col-start-2 row-span-2 row-start-1 self-start" : ""}`}
        onClick={onDismiss}
      >
        <Icon of={X} />
      </button>
    </div>
  );
}

/**
 * The undo toast: one slot, 15 s, merged text ("4 articles marked read"). The wrapper is a persistent role=status
 * region so a screen reader announces each new message; Undo is a real, focusable button and does not steal focus
 * when it appears. The countdown pauses while the pointer is over it or a button has focus.
 */
export function UndoToast() {
  const { toast } = useStore(undoStore);
  return (
    <div role="status" aria-live="polite" aria-atomic="true" data-testid="undo-region" className="contents">
      {toast ? (
        <ToastCard
          key={toast.id}
          kind="info"
          message={toast.text}
          action={{ label: "Undo", run: () => void undoToast(), disabled: toast.busy }}
          onDismiss={dismissUndoToast}
          onHold={holdUndoToast}
        />
      ) : null}
    </div>
  );
}

/** Visually hidden polite live region; mount once in the shell. */
export function LiveRegion() {
  const a = useStore(announcement);
  const e = useStore(alertAnnouncement);
  return (
    <>
      <div className="sr-only-live" role="status" aria-live="polite" aria-atomic="true" data-testid="live-region">
        {/* Toggling a zero-width space makes repeated identical messages re-announce. */}
        {a.message}
        {a.n % 2 ? "​" : ""}
      </div>
      <div className="sr-only-live" role="alert" aria-live="assertive" aria-atomic="true" data-testid="alert-region">
        {e.message}
        {e.n % 2 ? "​" : ""}
      </div>
    </>
  );
}
