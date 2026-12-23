import { useFilters } from "@/api/filters";

/** The filters a delete takes along, those set for only these feeds or folders: a line in its dialog, and nothing when there are none. */
export function FiltersLost({ feeds = [], folders = [], several = false }: { feeds?: readonly string[]; folders?: readonly string[]; /** Whether the dialog is about more than one feed, or a folder with its feeds. */ several?: boolean }) {
  const { data = [] } = useFilters();
  const n = data.filter((f) => (f.scope === "feed" && feeds.includes(f.feed_id ?? "")) || (f.scope === "folder" && folders.includes(f.folder_id ?? ""))).length;
  if (n === 0) return null;
  return (
    <p className="text-sm text-fg2">
      {several ? "Their" : "Its"} {n.toLocaleString()} filter{n === 1 ? " is" : "s are"} deleted too.
    </p>
  );
}
