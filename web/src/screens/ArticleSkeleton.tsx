import type { CSSProperties } from "react";
import { ARTICLE_WIDTH_REM, useDevicePrefs } from "@/lib/devicePrefs";
import { fullDate } from "@/lib/format";
import { Bone, BoneLines } from "@/ui/kit";
import { ListImage, useImageFailure } from "@/layouts/parts";
import type { Card } from "@/api/types";
import { SourceLineRoom } from "./SourceLine";
import { FullTextLineRoom } from "./FullTextLine";
import { cn } from "@/lib/cn";
import { TitleMark, useTitleLinked } from "./OriginalLink";

/** The article column's max width for the "Article width" setting; Medium is undefined: the stylesheet gives it 66 characters at every step (.kp-article). */
export function columnWidth(w: keyof typeof ARTICLE_WIDTH_REM): string | undefined {
  const rem = ARTICLE_WIDTH_REM[w];
  return w === "medium" ? undefined : rem === null ? "100%" : `${rem}rem`;
}

/**
 * The classes of the article's own header, shared by the open article and the one still loading, so the two take the
 * same room whatever the text size and the reading density: nothing moves when the article arrives.
 */
export const ARTICLE_FRAME = "kp-article px-4 pt-4 pb-10 md:px-6";
export const ARTICLE_HEADER = "kp-ui mx-auto mb-5 max-w-[min(var(--kp-col),100%)]";
// On a touch screen the title is a link: the wider gap above keeps the feed name's 44 px clear of it, and the one
// below is the room the link's own 44 px reaches into (OriginalLink), so neither takes a tap meant for its neighbour.
// Beside the list the Close article button floats over the top-right corner (44 px plus 4 px): keep the text clear of it.
export const ARTICLE_HEADER_PANE = "pr-12";
export const ARTICLE_TITLE = "mt-1 any-pointer-coarse:mt-3 text-title leading-tight font-[650] text-balance wrap-anywhere outline-none [font-family:var(--kp-reading-font)] [font-size-adjust:0.5]";
export const ARTICLE_BYLINE = "mt-2 any-pointer-coarse:mt-3 text-sm text-fg2";

/** The article's byline as the open article writes it: the author, then the date and the reading time. */
function byline(c: Card): string {
  const rest = [fullDate(c.published_at), c.reading_minutes ? `${c.reading_minutes} min read` : null].filter(Boolean).join(" · ");
  return c.author ? `${c.author} · ${rest}` : rest;
}

/**
 * What an article shows while its text loads: the real article's frame, header and column with bars where the text will
 * be. What the list already knew of it (title, source, lead picture) is drawn in the header's own type, so a title wraps
 * as it will; with no list behind it the title and source are bars of the same heights. The body starts with the lead
 * picture's place when the list had one, in the reader column's width.
 */
export function ArticleSkeleton({ card, pane = false }: { card?: Card; pane?: boolean }) {
  const dp = useDevicePrefs();
  const failure = useImageFailure(card?.image);
  const titleLinked = useTitleLinked(card?.url);
  return (
    <article aria-hidden="true" className={ARTICLE_FRAME} style={{ "--kp-col": columnWidth(dp.articleWidth) } as CSSProperties}>
      <header className={cn(ARTICLE_HEADER, pane && ARTICLE_HEADER_PANE)}>
        <div dir="auto" className="text-sm text-fg2">
          {card ? card.source || " " : <Bone className="h-[1lh] w-1/3" />}
        </div>
        {card ? (
          <div data-testid="loading-card-title" dir="auto" className={`${ARTICLE_TITLE} text-fg`}>
            {card.title || "Untitled"}
            {titleLinked ? <TitleMark /> : null}
          </div>
        ) : (
          <BoneLines lines={2} className={ARTICLE_TITLE} />
        )}
        {/* With the list's card the line is the article's own (author, date, reading time), so it wraps where the real one will, on a narrow phone at Largest text too. */}
        <div dir="auto" className={ARTICLE_BYLINE}>
          {card ? byline(card) : <Bone className="h-[1lh] w-2/5" />}
        </div>
        <SourceLineRoom card={card} />
        <FullTextLineRoom card={card} />
      </header>
      <div className="article-body">
        {card?.image ? <ListImage src={card.image} failure={failure} className="mb-[var(--kp-pgap)] aspect-video max-h-[min(70dvh,40rem)] w-full rounded-lg bg-surface" /> : null}
        <BoneLines lines={4} className="mb-[var(--kp-pgap)]" />
        <BoneLines lines={3} />
      </div>
    </article>
  );
}
