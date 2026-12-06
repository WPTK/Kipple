import type { QueryClient } from "@tanstack/react-query";
import { authStore, signingOutStore } from "@/api/client";
import { keys } from "@/api/queryKeys";
import { toastOffersAction } from "@/shell/toasts";
import { reloadForUpdate, serverBuildStore } from "./buildInfo";
import { AWAY_MS } from "./away";
import { offlineStore } from "./offlineState";

/**
 * The server builds this tab has reloaded for, newest last, so that no reload is repeated: not onto the same old
 * page, and not between two servers that take turns. Kept in sessionStorage, which a reload keeps and every other tab
 * has its own of, so each open tab takes a new build once.
 */
export const RELOADED_FOR = "kipple-reloaded-for";
const REMEMBERED = 8;

/** Input types that take no typing. */
const NOT_TEXT = new Set(["button", "checkbox", "color", "file", "hidden", "image", "radio", "range", "reset", "submit"]);

function takesText(el: Element): boolean {
  if (el instanceof HTMLInputElement) return !NOT_TEXT.has(el.type);
  return el instanceof HTMLTextAreaElement || !!el.closest('[contenteditable]:not([contenteditable="false"])');
}

/** Whether a field on the page still holds what was typed in it: that may be a draft nobody saved. */
function holdsText(el: Element): boolean {
  if (!el.isConnected) return false;
  return !!(el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement ? el.value : el.textContent);
}

/** Whether the page can be thrown away now: nothing on it would be lost, and a reload would reach the server. */
function canStartOver(qc: QueryClient): boolean {
  const s = offlineStore.get();
  return (
    authStore.get() === "in" &&
    !signingOutStore.get() &&
    !s.sessionExpired &&
    s.online &&
    navigator.onLine !== false &&
    s.pending === 0 &&
    qc.isMutating() === 0 &&
    !toastOffersAction() &&
    !window.location.pathname.startsWith("/i/") &&
    !(document.activeElement && takesText(document.activeElement)) &&
    !document.querySelector('[role="dialog"],[role="alertdialog"],[role="menu"]')
  );
}

/** Remember the build about to be reloaded for. False when it was already tried, or nothing can remember it. */
function claim(build: string): boolean {
  try {
    const tried = sessionStorage.getItem(RELOADED_FOR)?.split(" ") ?? [];
    if (tried.includes(build)) return false;
    sessionStorage.setItem(RELOADED_FOR, [...tried, build].slice(-REMEMBERED).join(" "));
    return true;
  } catch {
    return false;
  }
}

export interface QuietUpdateOptions {
  /** Whether changes made on this device still wait to be sent (lib/offline.ts owns the queue). */
  unsent: () => Promise<boolean>;
  reload?: () => void;
  now?: () => number;
}

/**
 * A newer version is taken without saying anything: the page reloads itself into it, at a moment it would start fresh
 * anyway. There are two such moments, and each is decided by the first live bootstrap that follows it: the launch, and
 * coming back after being hidden for AWAY_MS (the server is asked again then). Either ends at the first touch, click,
 * key or wheel. Nothing is reloaded under an open article, a text field that has focus or still holds what was typed in
 * it, a dialog or menu, a change that still waits, a lost connection or an expired sign-in; and at most once for each
 * server build. Returns a cleanup.
 */
export function startQuietUpdates(qc: QueryClient, { unsent, reload = () => window.location.reload(), now = Date.now }: QuietUpdateOptions): () => void {
  /** A fresh start that no server answer has decided yet. */
  let open = true;
  let touches = 0;
  let hiddenAt = document.visibilityState === "hidden" ? now() : null;

  const touch = () => {
    open = false;
    touches++;
  };
  const TOUCHES = ["pointerdown", "touchstart", "keydown", "wheel"] as const;
  for (const t of TOUCHES) window.addEventListener(t, touch, { capture: true, passive: true });

  /** Text fields the reader has typed in. */
  const typed = new Set<Element>();
  const noteTyped = (e: Event) => {
    if (!(e.target instanceof Element) || !takesText(e.target) || typed.has(e.target)) return;
    for (const el of typed) if (!el.isConnected) typed.delete(el);
    typed.add(e.target);
  };
  window.addEventListener("input", noteTyped, { capture: true, passive: true });

  const take = async (build: string, seen: number) => {
    if (await unsent().catch(() => true)) return;
    await reloadForUpdate(() => {
      // Asked at the very end: reading the queue and asking the browser both take a moment the reader may use.
      if (seen === touches && ![...typed].some(holdsText) && canStartOver(qc) && claim(build)) reload();
    });
  };
  const unsubscribe = serverBuildStore.subscribe(() => {
    if (!open) return;
    open = false;
    const build = serverBuildStore.get()?.newer;
    if (build) void take(build, touches);
  });

  const onVisibility = () => {
    if (document.visibilityState === "hidden") {
      hiddenAt ??= now();
      return;
    }
    const away = hiddenAt !== null && now() - hiddenAt >= AWAY_MS;
    hiddenAt = null;
    if (!away) return;
    open = true;
    // What was known before may be old, and only a live answer shows the server is there to reload from.
    void qc.invalidateQueries({ queryKey: keys.bootstrap });
  };
  document.addEventListener("visibilitychange", onVisibility);

  return () => {
    for (const t of TOUCHES) window.removeEventListener(t, touch, { capture: true });
    window.removeEventListener("input", noteTyped, { capture: true });
    document.removeEventListener("visibilitychange", onVisibility);
    unsubscribe();
  };
}
