import type { QueryClient } from "@tanstack/react-query";
import { authStore, signingOutStore } from "@/api/client";
import { keys } from "@/api/queryKeys";
import { reloadForUpdate, serverBuildStore } from "./buildInfo";
import { offlineStore } from "./offlineState";

// shortcut: copy of AWAY_MS in lib/away.ts, replaced by the import when the 1.8.1 branches are joined
const AWAY_MS = 5 * 60_000;

/** The server build this device last reloaded for, so a reload that lands on the same old page is not repeated. */
export const RELOADED_FOR = "kipple-reloaded-for";

/** Input types that take no typing. */
const NOT_TEXT = new Set(["button", "checkbox", "color", "file", "hidden", "image", "radio", "range", "reset", "submit"]);

function typing(): boolean {
  const a = document.activeElement;
  if (a instanceof HTMLInputElement) return !NOT_TEXT.has(a.type);
  return a instanceof HTMLTextAreaElement || !!a?.closest('[contenteditable]:not([contenteditable="false"])');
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
    !window.location.pathname.startsWith("/i/") &&
    !typing() &&
    !document.querySelector('[role="dialog"],[role="alertdialog"],[role="menu"]')
  );
}

/** Remember the build about to be reloaded for. False when it was already tried, or nothing can remember it. */
function claim(build: string): boolean {
  try {
    if (localStorage.getItem(RELOADED_FOR) === build) return false;
    localStorage.setItem(RELOADED_FOR, build);
    return true;
  } catch {
    return false;
  }
}

export interface QuietUpdateOptions {
  /** Whether changes made on this device still wait to be sent (lib/offline.ts owns the queue). */
  unsent: () => Promise<boolean>;
  reload?: () => void | Promise<void>;
  now?: () => number;
}

/**
 * A newer version is taken without saying anything: the page reloads itself into it, at a moment it would start fresh
 * anyway. There are two such moments, and each is decided by the first live bootstrap that follows it: the launch, and
 * coming back after being hidden for AWAY_MS (the server is asked again then). Either ends at the first touch, click,
 * key or wheel. Nothing is reloaded under an open article, a text field, a dialog or menu, a change that still waits, a
 * lost connection or an expired sign-in; and at most once for each server build. Returns a cleanup.
 */
export function startQuietUpdates(qc: QueryClient, { unsent, reload = () => reloadForUpdate(), now = Date.now }: QuietUpdateOptions): () => void {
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

  const take = async (build: string, seen: number) => {
    const waiting = await unsent().catch(() => true);
    // The reader may have started on the page while the queue was read.
    if (waiting || seen !== touches || !canStartOver(qc) || !claim(build)) return;
    await reload();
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
    document.removeEventListener("visibilitychange", onVisibility);
    unsubscribe();
  };
}
