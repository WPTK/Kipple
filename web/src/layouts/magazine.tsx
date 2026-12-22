import { Link } from "react-router";
import { cn } from "@/lib/cn";
import { Bone, BoneLines } from "@/ui/kit";
import { FrameProbe, ListImage, useImageFailure, RowActions, SourceTimeMeta, UnreadDot, rowLinkProps, rowState, titleTone } from "./parts";
import type { RowLayout, RowProps } from "./types";
import { Hl } from "@/lib/useHighlights";
import { useRowTabIndex, ROW_KEYSHORTCUTS } from "./rowTabStop";

/**
 * Editorial: image-forward. A wide lead image (2:1) over the source line, a big title and a longer excerpt,
 * with plenty of whitespace; in a wide list the image is 16:9 and sits beside the text. The star and More are at the
 * end of the source line; where the row swipes and the only pointer is a finger, they leave the row (see RowActions).
 * Compare Inbox, which is text first (sender, subject, snippet, time) with only a small optional thumbnail. Unread is a dot AND bold AND
 * full-strength text, never color alone; read rows dim to the secondary color. (The layout id stays
 * "magazine" so saved choices keep working; only the name shown to people changed.)
 */
// The row's frame, drawn and measured (FrameProbe) from the same classes: the row's side padding, the flow that puts the
// picture beside the text once the row is wide, and the picture's box (2:1 across the row, 16:9 and 2/5 wide beside it).
const EDITORIAL_INSET = "px-4";
const EDITORIAL_FLOW = "flex flex-col @[34rem]:flex-row";
const EDITORIAL_PICTURE = "aspect-[2/1] w-full @[34rem]:aspect-video @[34rem]:w-2/5 @[34rem]:self-start";

function EditorialRow({ item, feed, selected, to, onOpen, onToggleStar, actions, swipe }: RowProps) {
  const tabIndex = useRowTabIndex();
  const unread = !item.read;
  const failure = useImageFailure(item.image);
  return (
    <article
      data-item-id={item.id}
      data-selected={selected || undefined}
      className={cn(
        "row-host @container relative flex flex-col border-b border-line bg-bg",
        EDITORIAL_INSET,
        rowState(selected),
      )}
    >
      <div className={cn(EDITORIAL_FLOW, "gap-3 py-[var(--row-py)] @[34rem]:gap-5 @[34rem]:py-[calc(var(--row-py)+0.5rem)]")}>
        {item.image ? (
          <ListImage
            src={item.image}
            failure={failure}
            shaped
            className={cn(EDITORIAL_PICTURE, "rounded-xl bg-surface", item.read && "opacity-60")}
          />
        ) : null}
        <div className="flex min-w-0 flex-1 flex-col gap-[calc(var(--row-gap)*2)]">
          <SourceTimeMeta item={item} feed={feed} dot={<UnreadDot unread={unread} />} end={<RowActions item={item} onToggleStar={onToggleStar} actions={actions} swipe={swipe} />} />
          <h3 dir="auto" className={cn("clamp-title text-xl leading-tight", titleTone(unread))}>
            <Link
              tabIndex={tabIndex}
              to={to}
              onClick={() => onOpen(item)}
              aria-keyshortcuts={ROW_KEYSHORTCUTS}
              {...rowLinkProps(item)}
            >
              <Hl text={item.title || "Untitled"} field="title" feedId={item.feed_id} />
            </Link>
          </h3>
          {item.excerpt ? <p dir="auto" className="clamp-snippet text-base leading-normal text-fg2"><Hl text={item.excerpt} field="content" feedId={item.feed_id} /></p> : null}
        </div>
      </div>
      {item.image && !failure.failed ? <FrameProbe failure={failure} layers={[EDITORIAL_INSET, EDITORIAL_FLOW, EDITORIAL_PICTURE]} /> : null}
    </article>
  );
}

/** Editorial's row is two columns (image beside the text) once the row is this wide: the @[34rem] container query. */
const EDITORIAL_SIDE_REM = 34;

/**
 * Row height guess from the list width. Stacked: a 2:1 image across the row plus the text (about 350 px at phone
 * width). Side by side: the image is 2/5 of the row and the text is the taller of the two, about 200 to 260 px.
 */
export function editorialRowHeight(hasImage: boolean, width: number, rem = 16): number {
  if (!hasImage) return 160;
  const w = width > 0 ? width : 375;
  const inner = Math.max(w - 32, 0);
  if (w >= EDITORIAL_SIDE_REM * rem) return Math.round(Math.max((inner * 0.4 * 9) / 16, 150) + 70);
  return Math.round(inner / 2 + 165);
}

/**
 * Loading stand-in for an Editorial row with a picture: the row's own frame and spacing, the picture's box (2:1 across
 * the row, 16:9 beside the text once the row is wide), then bars as tall as its source line, two title lines and two
 * excerpt lines (cut to the density's). The star and More are on the source line, so there is no footer.
 */
function EditorialSkeleton() {
  return (
    <div aria-hidden="true" className="@container flex flex-col border-b border-line px-4">
      <div className={cn(EDITORIAL_FLOW, "gap-3 py-[var(--row-py)] @[34rem]:gap-5 @[34rem]:py-[calc(var(--row-py)+0.5rem)]")}>
        <Bone className="aspect-[2/1] w-full rounded-xl @[34rem]:aspect-video @[34rem]:w-2/5 @[34rem]:self-start" />
        <div className="flex min-w-0 flex-1 flex-col gap-[calc(var(--row-gap)*2)]">
          <BoneLines lines={1} className="text-xs" />
          <BoneLines lines={2} className="text-xl leading-tight" />
          <BoneLines lines={2} className="text-base leading-normal" />
        </div>
      </div>
    </div>
  );
}

export const magazine: RowLayout = {
  id: "magazine",
  label: "Editorial",
  Row: EditorialRow,
  Skeleton: EditorialSkeleton,
  estimateRow: (item, ctx) => editorialRowHeight(!!item.image, ctx?.width ?? 0, ctx?.rem ?? 16),
  paneRem: 28,
};
