import { useId, useLayoutEffect, useRef, type ReactNode } from "react";
import { cn } from "@/lib/cn";
import { focusFromScript } from "@/lib/lastInput";

interface Props<T extends string | number> {
  legend: string;
  hint?: ReactNode;
  /** The choice that holds; null when none does (one control over two settings that differ). */
  value: T | null;
  options: readonly { value: T; label: string; disabled?: boolean }[];
  onChange: (v: T) => void;
  /** Long labels: let the options wrap onto a second row instead of squeezing into one. */
  wrap?: boolean;
  /**
   * Choose on purpose: the arrow keys only move focus, and Enter or Space (or a click) picks. Native radios pick on
   * every arrow press, which would fire onChange for each option passed on the way; wrong for a setting whose change
   * the server acts on at once.
   */
  explicit?: boolean;
}

/** The nearest ancestor that scrolls vertically, or null when the page itself does. */
export function scrollParent(el: HTMLElement | null): HTMLElement | null {
  for (let n = el?.parentElement ?? null; n; n = n.parentElement) {
    const oy = getComputedStyle(n).overflowY;
    if ((oy === "auto" || oy === "scroll") && n.scrollHeight > n.clientHeight) return n;
  }
  return null;
}

/**
 * Named steps as a segmented control (native radios underneath, so arrow keys work, drawn as pressed
 * buttons). Picking a step can reflow the page above it (text size scales every rem, density resizes
 * the live preview), so the control's own position on screen is held: what you just clicked never
 * slides out from under the pointer or off the screen.
 */
export function Segmented<T extends string | number>({ legend, hint, value, options, onChange, wrap, explicit }: Props<T>) {
  const name = useId();
  const box = useRef<HTMLDivElement>(null);
  const inputs = useRef<(HTMLInputElement | null)[]>([]);
  const anchor = useRef<{ top: number; timer: ReturnType<typeof setTimeout> } | null>(null);

  useLayoutEffect(() => {
    const a = anchor.current;
    if (!a || !box.current) return;
    const delta = box.current.getBoundingClientRect().top - a.top;
    clearTimeout(a.timer);
    anchor.current = null;
    if (Math.abs(delta) >= 1) {
      const sc = scrollParent(box.current);
      if (sc) sc.scrollTop += delta;
    }
  }, [value]);

  const pick = (v: T) => {
    if (box.current) {
      if (anchor.current) clearTimeout(anchor.current.timer);
      anchor.current = {
        top: box.current.getBoundingClientRect().top,
        // A choice that changes nothing on screen must not leave a stale anchor for the next render.
        timer: setTimeout(() => (anchor.current = null), 400),
      };
    }
    onChange(v);
  };

  // Five or more on one row (Spacing, Text size) have short labels and fit the Aa panel only with 4 px at each side.
  const pad = options.length > 4 && !wrap ? "px-1" : "px-2";
  return (
    <fieldset className="@container min-w-0">
      <legend className="text-sm font-semibold">{legend}</legend>
      {hint ? <p className="mb-2 text-xs text-fg2">{hint}</p> : <div className="mb-2" />}
      {/* Each choice keeps its 44 px touch width, so a row that does not fit wraps to a second line, never squeezes them;
          the text is smaller on a narrow phone and in a narrow box (the Aa panel's Adjust separately).
          The group is the container radius and each choice the control radius, 4 px in (the border and the padding), so
          the corners are concentric. Nothing is clipped: both rings are drawn on the choice and follow its corners. Each
          choice has an edge of its own: where a theme's surface is its page color, nothing else sets one off. */}
      <div ref={box} className="flex w-full flex-wrap gap-0.75 rounded-xl border border-field bg-bg p-0.75">
        {options.map((o, i) => {
          const on = o.value === value;
          return (
            <label
              key={String(o.value)}
              data-pressed={on}
              className={cn(
                "relative flex min-h-11 min-w-fit flex-1 cursor-pointer items-center justify-center rounded-lg text-center text-xs font-medium select-none min-[380px]:@[19rem]:text-sm",
                // :focus, as for every radio (index.css).
                "has-[:focus]:kp-ring-inset",
                wrap && "basis-[30%]",
                o.disabled && "cursor-not-allowed opacity-50",
                on ? "bg-selection font-semibold text-fg shadow-[inset_0_0_0_2px_var(--kp-accent)] [--kp-ring-sel:2px]" : "bg-surface text-fg shadow-[inset_0_0_0_1px_var(--kp-field)] hover:shadow-[inset_0_0_0_1px_var(--kp-text2)]",
              )}
            >
              <input
                type="radio"
                name={name}
                value={String(o.value)}
                checked={on}
                disabled={o.disabled}
                ref={(el) => {
                  inputs.current[i] = el;
                }}
                onChange={() => pick(o.value)}
                onKeyDown={(e) => {
                  // Home and End go to the first and last choice; the arrows do the rest natively (explicit: below).
                  if (e.key === "Home" || e.key === "End") {
                    const open = options.map((x, j) => (x.disabled ? -1 : j)).filter((j) => j >= 0);
                    const j = e.key === "Home" ? open[0] : open.at(-1);
                    e.preventDefault();
                    if (j === undefined) return;
                    focusFromScript(inputs.current[j]);
                    if (!explicit && options[j]!.value !== value) pick(options[j]!.value);
                    return;
                  }
                  if (!explicit) return;
                  const d = e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : 0;
                  if (d) {
                    e.preventDefault();
                    focusFromScript(inputs.current[(i + d + options.length) % options.length]);
                  } else if (e.key === "Enter") {
                    e.preventDefault();
                    if (!on) pick(o.value);
                  }
                }}
                className="sr-only-live"
              />
              <span className={cn("min-w-11", pad)}>{o.label}</span>
            </label>
          );
        })}
      </div>
    </fieldset>
  );
}
