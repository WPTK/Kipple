import { useEffect, useRef, useState } from "react";
import type { Card } from "@/api/types";
import { safeHttpUrl } from "@/lib/safeUrl";
import { Button } from "@/ui/button";

const GETTING = "Getting the web page…";

/**
 * The line under an article's byline: which text is on screen, and a button that shows the other. The button is one
 * element through every state, so a press never moves focus; while the web page is on its way it says so and is
 * switched off (aria-disabled), and the same words are announced politely, then that the page's text is on screen. Any
 * other request about the article's text switches it off too, under the same words.
 */
export function FullTextLine({
  id,
  page,
  busy,
  disabled = false,
  room,
  onSwitch,
}: {
  /** The article: the line is kept from one to the next, so focus stays on its button. */ id: string;
  /** The web page's text is what is on screen. */ page: boolean;
  /** The web page is being fetched. */ busy: boolean;
  /** A request about the article's text is on its way. */ disabled?: boolean;
  /** What a toast covers of the end of the article's scroller: the same number that scroller pads its end by (`useRoomUnderToast`). */ room: number;
  onSwitch: () => void;
}) {
  // Said only when a fetch for this article ends with the page on screen, never for an article that opens on it.
  const [seen, setSeen] = useState({ id, busy });
  const [arrived, setArrived] = useState(false);
  if (seen.id !== id || seen.busy !== busy) {
    setSeen({ id, busy });
    setArrived(seen.id === id && !busy && page);
  }
  // A toast that goes up (the feed's new mode is said in one) never covers this line: the article's scroller pads its end
  // by `room`, what the toast covers of it, and the line is scrolled just clear of it. The effect runs on that same number, so
  // the scroll never happens before the padding it relies on is in place.
  const row = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (room > 0) row.current?.scrollIntoView({ block: "nearest" });
  }, [room]);
  return (
    // The margin keeps the button's focus ring off the byline above it.
    <div ref={row} data-testid="full-text-line" className="kp-ui mt-1 flex flex-wrap items-center gap-x-1.5 text-sm text-fg2">
      <span role="status" className="sr-only-live">
        {busy ? GETTING : arrived && page ? "Showing the web page text" : ""}
      </span>
      {busy ? null : (
        <>
          <span>{page ? "Web page text" : "Feed text"}</span>
          <span aria-hidden="true">·</span>
        </>
      )}
      <Button variant="link" onClick={onSwitch} aria-disabled={busy || disabled || undefined} className="min-h-11 min-w-11 justify-start rounded-md px-0 aria-disabled:text-fg2 aria-disabled:no-underline aria-disabled:opacity-100">
        {busy ? GETTING : page ? "Show feed text" : "Show web page"}
      </Button>
    </div>
  );
}

/**
 * The line's room in the loading article, by the line's own rule as far as the list knows it: any article with a web
 * address (only a restore stub, which the list cannot tell, goes without), and when no list says what is loading.
 */
export function FullTextLineRoom({ card }: { card?: Card }) {
  return !card || safeHttpUrl(card.url) ? <div data-testid="loading-full-text-room" className="mt-1 min-h-11" /> : null;
}
