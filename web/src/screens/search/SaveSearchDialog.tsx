import { useId, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { ApiError, failed } from "@/api/client";
import { createSavedSearch, invalidateSavedSearches, patchSavedSearch, savedSearchesKey } from "@/api/savedSearches";
import type { SavedSearch } from "@/api/types";
import { useWide } from "@/lib/useMedia";
import { useErrorAbout } from "@/lib/useErrorAbout";
import { announce } from "@/shell/toasts";
import { Button } from "@/ui/button";
import { Modal, Notice, inputCls } from "@/ui/kit";

/** The server's own message for a refused saved search, or something plain for the two errors people can hit. */
export function savedSearchError(e: unknown): string {
  if (e instanceof ApiError) {
    const m = e.body && typeof e.body.message === "string" ? e.body.message : null;
    if (e.status === 409 && e.code === "already_saved") return m ? `${m[0]?.toUpperCase()}${m.slice(1)}.` : "This search is already saved.";
    if (e.status === 409 && e.code === "too_many") return "You already have 100 saved searches. Delete one first.";
    if (e.status === 400 && m) return m;
    if (e.status === 404) return "That saved search no longer exists.";
  }
  return failed("save the search", e);
}

/** The suggested name for a new saved search: the query, cut to the server's 60 characters on a code point. */
export function defaultSearchName(q: string): string {
  return Array.from(q).slice(0, 60).join("");
}

/**
 * "Save this search": a name, the current text, scope and order. When the search on screen came from a saved one
 * (`existing`), the dialog edits that one (its Save, and Enter, update it) and also offers to add another.
 */
export function SaveSearchDialog({
  open,
  onOpenChange,
  q,
  scope,
  order,
  scopeLabel,
  existing,
  onSaved,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  q: string;
  scope: SavedSearch["scope"] | undefined;
  order: SavedSearch["order"];
  /** "the whole library", a feed's title and so on, for the summary line. */
  scopeLabel: string;
  existing?: SavedSearch;
  /** The saved entry the search on screen now is, after a save or an update. */
  onSaved?: (saved: SavedSearch) => void;
}) {
  const qc = useQueryClient();
  const wide = useWide();
  const id = useId();
  const trimmed = q.trim();
  const [name, setName] = useState(existing?.name ?? defaultSearchName(trimmed));
  const [error, setError] = useErrorAbout([name]);
  const [busy, setBusy] = useState(false);
  const orderLabel = order === "rank" ? "relevance" : order === "oldest" ? "oldest first" : "newest first";

  const save = async (update: boolean) => {
    const nm = name.trim();
    if (!nm) return setError("Give it a name.");
    setBusy(true);
    setError(null);
    try {
      // A patch clears a scope with null; a create just leaves it out (the whole library).
      const saved =
        update && existing
          ? await patchSavedSearch(existing.id, { name: nm, q: trimmed, scope: scope ?? null, order })
          : await createSavedSearch({ name: nm, q: trimmed, ...(scope ? { scope } : {}), order });
      // The screen knows a saved search by id, so the new entry is in the list before the refetch answers.
      qc.setQueryData<SavedSearch[]>(savedSearchesKey, (l) => (l && !l.some((x) => x.id === saved.id) ? [...l, saved] : l));
      invalidateSavedSearches(qc);
      announce(update ? `Saved search ${nm} updated` : `Saved search ${nm} added`);
      // Closed first: the screen then has the saved entry only once the dialog is gone, so it never turns into an edit for a render.
      onOpenChange(false);
      onSaved?.(saved);
    } catch (e) {
      setError(savedSearchError(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={open}
      onOpenChange={(o) => !busy && onOpenChange(o)}
      title={existing ? "Edit saved search" : "Save this search"}
      description={existing ? undefined : wide ? "It appears in the sidebar with its unread count." : "It appears under Feeds with its unread count."}
      footer={
        <>
          <Button onClick={() => onOpenChange(false)} disabled={busy}>
            Cancel
          </Button>
          {existing ? (
            <Button onClick={() => void save(false)} disabled={busy}>
              Save as new
            </Button>
          ) : null}
          <Button variant="solid" onClick={() => void save(!!existing)} disabled={busy}>
            Save
          </Button>
        </>
      }
    >
      <form
        className="flex flex-col gap-1"
        onSubmit={(e) => {
          e.preventDefault();
          void save(!!existing);
        }}
      >
        <label htmlFor={id} className="text-sm font-semibold">
          Name
        </label>
        <input id={id} value={name} maxLength={60} autoFocus onChange={(e) => setName(e.target.value)} className={inputCls} />
        <p className="text-xs text-fg2">
          Searches for <strong className="font-semibold text-fg">{trimmed}</strong> in {scopeLabel}, sorted by {orderLabel}.
        </p>
      </form>
      {error ? <Notice tone="error">{error}</Notice> : null}
    </Modal>
  );
}
