import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { cn } from "@/lib/cn";

/**
 * The title row every main screen's header shares: the title on the left, the controls on the right. The title wraps to
 * two lines and keeps at least 6.5rem; when two lines are still not enough, or a word would have to break, the controls
 * drop to a row of their own and the title takes the whole width, so a long name is not cut for the sake of the buttons.
 * The title is the heading's text (its accessible name) and its tooltip.
 *
 * Whether the title is cut or a word of it broken is read from the layout (the browser clamps it), once per title and row
 * width: the controls dropping gives the title more room, which must not hand the room back and bring the controls up
 * again. Where nothing is laid out (a test without layout) the controls stay beside the title.
 */
export function TitleRow({
  title,
  as: Heading = "h1",
  children,
  className,
  before,
  after,
  label,
  id,
  leading,
  middle,
  tight,
  press,
  status,
}: {
  title: string;
  as?: "h1" | "h2";
  /** The controls, laid out as a row at the right. */
  children?: ReactNode;
  className?: string;
  /** Small text above the title (the folder a feed is in). */
  before?: ReactNode;
  /** Beside the title, after it (the unread count). */
  after?: ReactNode;
  /** The heading's accessible name when it is not the title alone. */
  label?: string;
  id?: string;
  /** Before the title, inside the title's share of the row (a back button). */
  leading?: ReactNode;
  /** Items on the title's row between the title and the controls, which stay on it (a short screen has no room for a second row). */
  middle?: ReactNode;
  /** The title may shrink to 3rem (a short, narrow screen whose row also holds a select and the controls). */
  tight?: boolean;
  /**
   * The title is a button, and the whole of its share of the row, top to bottom, is its target. `describedBy`: ids of
   * what says what it does. `tip`: its tooltip, unless the title is cut (then the tooltip is the whole title).
   */
  press?: { onPress: () => void; describedBy: string; tip: string };
  /**
   * A polite status, there from the start: only its text changes. It stands above the title on the title's start edge,
   * 8 px under the top of the row, in room the title always leaves it: the title is centred in its target, but starts at
   * least 20 px down (a title of one line at the usual size is there anyway; one of two lines grows the row instead), so a
   * new text covers none of the title, never re-wraps it and moves nothing under the header. With `before`, it stands on
   * the path's line instead, ahead of the path. `short`: the row's padding is the short screen's (`pt-2`).
   */
  status?: { id: string; text: string; short?: boolean };
}) {
  const row = useRef<HTMLDivElement>(null);
  const text = useRef<HTMLSpanElement>(null);
  const natural = useRef<HTMLSpanElement>(null);
  const word = useRef<HTMLSpanElement>(null);
  // What the last measure depended on: the row's width, the title's natural width on one line (the probe below; it follows
  // the text size and a font swap) and the row's content (a count or a control appearing). Dropping the controls changes
  // none of them (it only sets a class), so a new value starts again with the controls beside the title and the measure
  // cannot flip back and forth.
  const [env, setEnv] = useState({ width: 0, natural: 0, content: 0 });
  const key = `${title}|${env.width}|${env.natural}|${env.content}`;
  const [measured, setMeasured] = useState<string | null>(null);
  const dropped = measured === key;
  useLayoutEffect(() => {
    const el = row.current;
    const probe = natural.current;
    if (!el || !probe || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() =>
      setEnv((e) => {
        const width = Math.round(el.clientWidth);
        const nat = Math.round(probe.getBoundingClientRect().width);
        return e.width === width && e.natural === nat ? e : { ...e, width, natural: nat };
      }),
    );
    ro.observe(el);
    ro.observe(probe);
    const mo = typeof MutationObserver === "undefined" ? null : new MutationObserver(() => setEnv((e) => ({ ...e, content: e.content + 1 })));
    mo?.observe(el, { childList: true, subtree: true, characterData: true });
    return () => {
      ro.disconnect();
      mo?.disconnect();
    };
  }, []);
  useLayoutEffect(() => {
    const el = text.current;
    // A box with no height has not been laid out: nothing to read.
    if (dropped || !el || el.clientHeight === 0) return;
    if (el.scrollHeight > el.clientHeight + 1 || (word.current?.offsetWidth ?? 0) > el.clientWidth + 1) setMeasured(key);
  }, [dropped, key]);
  // With a status, the path line also holds the status's room: an unseen copy of its text ahead of the path, which the
  // status stands over, so the count never covers the path and the path line is the only room above the title.
  const pathLine =
    before && press && status ? (
      <span className="flex">
        <span aria-hidden="true" className={cn("invisible shrink-0 text-xs font-semibold whitespace-nowrap tabular-nums", status.text && "pr-1")}>
          {status.text}
        </span>
        <span className="min-w-0 flex-1">{before}</span>
      </span>
    ) : (
      before
    );
  const words = (
    <>
      {pathLine}
      <span ref={text} className="line-clamp-2">
        {title}
      </span>
    </>
  );
  // `after` sits on the title's baseline: with a path line above the title, the heading's last baseline, not its first
  // (the path's, which would lift `after` above the heading and make the row taller).
  const share = (
    // What ends the share (the unread count) keeps 8 px from the items after it.
    <div className={cn("flex gap-1", !!middle && "pr-1.5", press ? "w-full" : "flex-1", !press && (tight ? "min-w-[min(100%,3rem)]" : "min-w-[min(100%,6.5rem)]"), leading ? "items-center" : before ? "items-baseline-last" : "items-baseline")}>
      {leading}
      <Heading id={id} className="min-w-0 text-xl font-bold [overflow-wrap:anywhere]" tabIndex={-1} data-route-heading title={dropped ? title : undefined} aria-label={label}>
        {press ? (
          // Its target is stretched over the title's whole share of the row (the box around this one) and the padding above.
          // The button keeps its text's height, also with Large targets (min-h-0!): its target is the stretched box, and a
          // taller button would push its text down and the row past the short screen's height.
          <button type="button" className="block min-h-0! w-full cursor-pointer text-left after:absolute after:inset-x-0 after:-top-2 after:bottom-0 after:content-[''] active:opacity-60" aria-describedby={press.describedBy} title={dropped ? title : press.tip} onClick={press.onPress}>
            {words}
          </button>
        ) : (
          words
        )}
        {/* The title on one line, unseen: its width is the title's own size, whatever room the row gives it. */}
        <span ref={natural} data-t={title} aria-hidden="true" className="pointer-events-none invisible absolute h-0 overflow-hidden whitespace-nowrap before:content-[attr(data-t)]" />
        {/* The title as narrow as its words let it be, unseen: its width is the longest word's. */}
        <span ref={word} data-t={title} aria-hidden="true" className="pointer-events-none invisible absolute h-0 w-min overflow-hidden [overflow-wrap:normal] before:content-[attr(data-t)]" />
      </Heading>
      {after}
    </div>
  );
  return (
    <div ref={row} data-title-row className={cn("flex w-full max-w-full flex-wrap items-center gap-x-0.5", status ? "pt-3" : "pt-2", className)}>
      {press ? (
        <div
          data-title-target
          className={cn(
            "relative min-h-11 flex-1 self-stretch",
            // With a status, two equal spacers centre the title, and the top one is never shorter than the status's room. A
            // path line is that room already, so the row is as tall with a path as without.
            status && !before ? cn("flex flex-col before:flex-1 before:content-[''] after:flex-1 after:content-['']", status.short ? "before:min-h-3" : "before:min-h-2") : "flex items-center",
            tight ? "min-w-[min(100%,3rem)]" : "min-w-[min(100%,6.5rem)]",
          )}
        >
          {share}
          {status ? (
            <span id={status.id} role="status" className={cn("pointer-events-none absolute left-0 text-xs leading-3 font-semibold whitespace-nowrap text-accent tabular-nums", before ? "top-0.5" : status.short ? "top-0" : "-top-1", status.text && "bg-bg pr-1")}>
              {status.text}
            </span>
          ) : null}
        </div>
      ) : (
        share
      )}
      {middle}
      {children ? <div className={cn("ml-auto flex max-w-full flex-wrap items-center justify-end gap-0.5", dropped && "w-full")}>{children}</div> : null}
    </div>
  );
}
