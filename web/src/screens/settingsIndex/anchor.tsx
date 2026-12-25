import { useContext, useEffect, type ReactNode } from "react";
import { UNSAFE_LocationContext, useInRouterContext, useLocation, useSearchParams } from "react-router";
import { useSettings } from "@/api/admin";
import { announce } from "@/shell/toasts";
import { scrollParent } from "@/ui/segmented";
import { allEntries } from "./index";

function Anchor({ id, found, children }: { id: string; found: boolean; children: ReactNode }) {
  return (
    <div id={`setting-${id}`} data-setting-anchor="" tabIndex={-1} data-route-focus={found ? "" : undefined} className="min-w-0 outline-none">
      {children}
    </div>
  );
}

/** The arrival (location key and id) already done, so a remount of the same page for the same address does not pull focus again. */
let arrived = "";
/** Removes the listeners that clear the mark of the control found last. */
let stopListening: () => void = () => {};

/**
 * Takes a person to the control a search result named, once the control exists: focus, a mark that clears on the next
 * input, scroll and one announcement. It lives with the anchor, so it runs whenever the anchor mounts, whichever query
 * the section waits for before drawing it.
 */
function Arrive({ id }: { id: string }) {
  const key = useLocation().key;
  const settings = useSettings();
  const label = allEntries(settings.data?.settings).find((e) => e.id === id)?.label;
  useEffect(() => () => stopListening(), []);
  useEffect(() => {
    if (arrived === `${key}:${id}`) return;
    const frame = requestAnimationFrame(() => {
      const el = document.getElementById(`setting-${id}`);
      if (!el) return;
      arrived = `${key}:${id}`;
      stopListening();
      document.querySelectorAll("[data-found]").forEach((n) => n.removeAttribute("data-found"));
      el.setAttribute("data-found", "");
      el.focus({ preventScroll: true });
      el.scrollIntoView?.({ block: "center" });
      // Nearly as tall as the screen, or taller: from its start, so the word over it is in view.
      const top = el.getBoundingClientRect().top - parseFloat(getComputedStyle(el).scrollMarginTop);
      if (top < (scrollParent(el)?.getBoundingClientRect().top ?? 0)) el.scrollIntoView?.({ block: "start" });
      if (label) announce(`Found ${label}`);
      const events = ["input", "change", "pointerdown"] as const;
      const off = () => {
        el.removeAttribute("data-found");
        stopListening();
      };
      stopListening = () => events.forEach((t) => document.removeEventListener(t, off, true));
      events.forEach((t) => document.addEventListener(t, off, true));
    });
    return () => cancelAnimationFrame(frame);
    // The label is only for the announcement; the arrival is once per address.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, id]);
  return null;
}

function FoundAnchor({ id, children }: { id: string; children: ReactNode }) {
  const [params] = useSearchParams();
  const found = params.get("find") === id;
  return (
    <Anchor id={id} found={found}>
      {found ? <Arrive id={id} /> : null}
      {children}
    </Anchor>
  );
}

/**
 * Wraps one setting or action on a Settings page so a search result can take a person to it: a div with the id
 * `setting-<id>`, focusable by script, that takes the shell's arrival focus when the URL says `?find=<id>`. Everything a
 * person can change on a page sits inside one; a row of data (a device, a saved search) is marked `data-search-skip`.
 * A section drawn on its own, outside a router (a test), is never the one found.
 */
export function SettingAnchor({ id, children }: { id: string; children: ReactNode }) {
  const routed = useInRouterContext();
  return routed ? <FoundAnchor id={id}>{children}</FoundAnchor> : <Anchor id={id} found={false}>{children}</Anchor>;
}

/** The control a search result named (`?find=`), or null: for a section that folds controls away and must open the one named. Null outside a router. */
export function useFindId(): string | null {
  const location = useContext(UNSAFE_LocationContext)?.location;
  return location ? new URLSearchParams(location.search).get("find") : null;
}
