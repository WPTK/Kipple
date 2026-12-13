import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { Link, useNavigate, useNavigationType, useSearchParams } from "react-router";
import { ChevronRight } from "lucide-react";
import { useSettings } from "@/api/admin";
import { cn } from "@/lib/cn";
import { announce } from "@/shell/toasts";
import { inputCls } from "@/ui/kit";
import { groupById } from "./settingsGroups";
import { allEntries } from "./settingsIndex";
import { searchSettings } from "./settingsIndex/search";
import type { SettingEntry } from "./settingsIndex/types";

/** The words a person typed, as the URL keeps them (`?q=`), so Back from a result brings the same results back. */
export function useSettingsQuery(): { query: string; text: string; setText: (v: string) => void } {
  const [params, setParams] = useSearchParams();
  const query = params.get("q") ?? "";
  // The field keeps its own text so the caret does not jump and no typed character is lost while the address catches up
  // (the router may apply a change late). Our own writes are REPLACE navigations and never touch the text; a step through
  // history or a link to a different ?q= (POP or PUSH) replaces it, adjusted during render so it is right in the render
  // that shows the results.
  const navType = useNavigationType();
  const [text, setTextState] = useState(query);
  const [seen, setSeen] = useState(query);
  if (seen !== query) {
    setSeen(query);
    if (navType !== "REPLACE") setTextState(query);
  }
  const setText = (v: string) => {
    setTextState(v);
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (v) next.set("q", v);
        else next.delete("q");
        return next;
      },
      { replace: true },
    );
  };
  return { query, text, setText };
}

/** What a result says about itself, in words: a setting, a button or a link. */
const KIND_LABEL: Record<SettingEntry["kind"], string> = { setting: "Setting", action: "Action", link: "Link" };

/** The address a result opens: its group, with the control to find in `?find=`. */
const resultPath = (e: SettingEntry): string => `/settings/${e.group}?find=${encodeURIComponent(e.id)}`;

/**
 * The "Search settings" field: a search landmark with one text box. Typing keeps the words in `?q=`; Escape clears them;
 * Enter opens the best result and the Down arrow moves into the list. The count (or "No settings match ...") is said
 * once, politely, in a status that is always on the page, so it is announced when the results change.
 */
export function SettingsSearchField({ text, setText, count, className }: { text: string; setText: (v: string) => void; count: number | null; className?: string }) {
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const navigate = useNavigate();
  const { data } = useSettings();
  const trimmed = text.trim();
  const status = trimmed && count !== null ? (count === 0 ? `No settings match ${trimmed}` : `${count} ${count === 1 ? "setting" : "settings"}`) : "";

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Escape" && text) {
      e.preventDefault();
      e.stopPropagation();
      setText("");
    } else if (e.key === "ArrowDown" && !e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
      const first = document.querySelector<HTMLElement>("[data-settings-result]");
      if (first) {
        e.preventDefault();
        first.focus();
      }
    }
  };

  return (
    <form
      role="search"
      className={className}
      onSubmit={(e) => {
        e.preventDefault();
        const best = searchSettings(text, allEntries(data?.settings))[0];
        if (best) void navigate(resultPath(best));
      }}
    >
      <label htmlFor={id} className="sr-only-live">
        Search settings
      </label>
      <input
        id={id}
        ref={input}
        type="search"
        enterKeyHint="search"
        autoComplete="off"
        autoCapitalize="none"
        spellCheck={false}
        placeholder="Search settings"
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={onKeyDown}
        className={inputCls}
      />
      <p role="status" className="sr-only-live">
        {status}
      </p>
    </form>
  );
}

/** The results in place of the group list or page: each a link to its group with the setting marked, or a plain message. */
export function SettingsResults({ found, query }: { found: readonly SettingEntry[]; query: string }) {
  const shown = query.trim();
  return (
    <div className="mx-auto w-full max-w-[720px] px-4 pb-10">
      {found.length === 0 ? (
        <div className="py-5">
          <p className="text-base font-medium">No settings match {shown}</p>
          <p className="mt-1 text-sm text-fg2">Try fewer or different words, or choose a group from the list.</p>
        </div>
      ) : (
        <>
          <h2 className="pt-5 pb-1 text-base font-bold">
            {found.length} {found.length === 1 ? "setting" : "settings"}
          </h2>
          <ul>
            {found.map((e) => (
              <li key={e.id} className="border-b border-line last:border-b-0">
                <Link to={resultPath(e)} data-settings-result className={cn("-mx-2 flex min-h-14 items-center gap-3 rounded-lg px-2 py-2 hover:bg-selection")}>
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="text-base font-medium">{e.label}</span>
                    <span className="text-sm text-fg2">
                      {KIND_LABEL[e.kind]} in {groupById(e.group)?.label}, {e.section}
                    </span>
                  </span>
                  <ChevronRight aria-hidden="true" className="size-5 shrink-0 text-fg2" />
                </Link>
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}

/**
 * Arrival for `?find=<id>`: once the setting's anchor is on the page (server settings load after the page), focus it,
 * scroll it to the middle and mark it with `data-found` (an outline and the word "Found", see index.css). The mark
 * clears on the next input. The shell's own arrival focus has run by then, so this runs a frame later.
 */
export function useFindArrival(): void {
  const [params] = useSearchParams();
  const find = params.get("find");
  const settings = useSettings();
  const done = useRef<string | null>(null);
  const pending = settings.isPending;
  // Removes the listeners that clear the mark. It lives in a ref and is run on unmount only: the effect below re-runs when
  // the server settings arrive, and that must not drop listeners for a mark that is already on the page.
  const stop = useRef<() => void>(() => {});
  useEffect(() => () => stop.current(), []);
  useEffect(() => {
    if (!find) {
      done.current = null;
      return;
    }
    if (done.current === find) return;
    const frame = requestAnimationFrame(() => {
      const el = document.getElementById(`setting-${find}`);
      if (!el) return;
      done.current = find;
      stop.current();
      document.querySelectorAll("[data-found]").forEach((n) => n.removeAttribute("data-found"));
      el.setAttribute("data-found", "");
      el.focus({ preventScroll: true });
      el.scrollIntoView?.({ block: "center" });
      const entry = allEntries(settings.data?.settings).find((e) => e.id === find);
      if (entry) announce(`Found ${entry.label}`);
      const events = ["input", "change", "pointerdown"] as const;
      const off = () => {
        el.removeAttribute("data-found");
        stop.current();
      };
      stop.current = () => events.forEach((t) => document.removeEventListener(t, off, true));
      events.forEach((t) => document.addEventListener(t, off, true));
    });
    return () => cancelAnimationFrame(frame);
    // settings.data is read for the label only; the effect runs again when the server settings arrive.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [find, pending]);
}
