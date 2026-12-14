import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { deleteEmptyFolders, emptyFoldersKey, getEmptyFolders, invalidateFeeds } from "@/api/admin";
import { errorMessage } from "@/api/client";
import { Button } from "@/ui/button";
import { Modal, Notice } from "@/ui/kit";
import { PATH_SEP } from "@/lib/folderTree";
import { toast } from "@/shell/toasts";

const folders = (n: number) => `${n} folder${n === 1 ? "" : "s"}`;

/**
 * Delete every folder that holds no feed. The list is the server's, fetched when the dialog opens, and each folder is
 * named by its full path. Filters inside a folder go with it, so the dialog says how many. The server checks again
 * inside the delete: a folder that changed since (a feed, a subfolder or a filter arrived, or it is gone) is kept and the toast says so.
 */
export function DeleteEmptyFoldersDialog({ onClose, onDeleted }: { onClose: () => void; onDeleted?: () => void }) {
  const qc = useQueryClient();
  const list = useQuery({ queryKey: emptyFoldersKey, queryFn: getEmptyFolders, gcTime: 0, staleTime: 0 });
  const [working, setWorking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The first list fetched after the dialog opened (or in flight when it opened: the mount joins a request the Feeds
  // screen already sent), kept for as long as it is open. A list cached before (the Feeds screen reads the same query)
  // is never taken: it can be older than the folders are. A refetch while the person reads
  // (anything that invalidates the folders) neither changes what is listed nor what is sent. What changed since is the
  // server's check inside the delete: those folders are kept and the toast says so.
  const [snapshot, setSnapshot] = useState<NonNullable<typeof list.data> | null>(null);
  if (!snapshot && list.isFetchedAfterMount && list.isSuccess) setSnapshot(list.data);
  const empty = snapshot ?? [];
  const filters = empty.reduce((n, f) => n + f.filters, 0);

  const run = async () => {
    setWorking(true);
    setError(null);
    try {
      const r = await deleteEmptyFolders(empty.map((f) => ({ id: f.id, filters: f.filters })));
      invalidateFeeds(qc);
      toast(
        r.skipped.length
          ? `Deleted ${folders(r.deleted.length)}. ${folders(r.skipped.length)} changed since the list was made and ${r.skipped.length === 1 ? "was" : "were"} kept`
          : `Deleted ${folders(r.deleted.length)}`,
      );
      onDeleted?.();
      onClose();
    } catch (e) {
      invalidateFeeds(qc);
      setError(errorMessage(e));
    } finally {
      setWorking(false);
    }
  };

  return (
    <Modal
      open
      onOpenChange={(o) => !o && !working && onClose()}
      title="Delete empty folders"
      description={empty.length ? "These folders hold no feeds." : undefined}
      footer={
        <>
          <Button onClick={onClose} disabled={working}>
            Cancel
          </Button>
          <Button variant="danger" disabled={working || empty.length === 0} onClick={() => void run()}>
            {working ? "Deleting…" : empty.length ? `Delete ${folders(empty.length)}` : "Delete folders"}
          </Button>
        </>
      }
    >
      {error ? <Notice tone="error">{error}</Notice> : null}
      {list.isError && !snapshot ? <Notice tone="error">{errorMessage(list.error)}</Notice> : null}
      {!snapshot && !list.isError ? <p className="text-sm text-fg2">Looking for folders with no feeds…</p> : null}
      {snapshot && empty.length === 0 ? <p className="text-sm">No folders are empty.</p> : null}
      {empty.length ? (
        <>
          <ul aria-label="Folders to delete" className="flex max-h-60 list-disc flex-col gap-1 overflow-y-auto pl-5 text-sm">
            {empty.map((f) => (
              <li key={f.id}>{f.path.join(PATH_SEP)}</li>
            ))}
          </ul>
          <p className="text-sm">
            {filters > 0 ? `${filters === 1 ? "Its 1 filter is" : `Their ${filters} filters are`} deleted too. ` : ""}This can&apos;t be undone.
          </p>
        </>
      ) : null}
    </Modal>
  );
}
