import { useRef, useState } from "react";
import { cn } from "@/lib/cn";

/** Width after a drag: the width at the start plus the pointer's travel, kept inside [min, max]. */
export function dragWidth(start: number, dx: number, min: number, max: number, dir: 1 | -1 = 1): number {
  return Math.min(max, Math.max(min, Math.round(start + dir * dx)));
}

/** Width after a key: arrows move by 16 px (48 with Shift), Home and End jump to the ends; null for other keys. */
export function keyWidth(key: string, shift: boolean, current: number, min: number, max: number): number | null {
  const step = shift ? 48 : 16;
  if (key === "ArrowLeft" || key === "ArrowUp") return Math.max(min, current - step);
  if (key === "ArrowRight" || key === "ArrowDown") return Math.min(max, current + step);
  if (key === "Home") return min;
  if (key === "End") return max;
  return null;
}

/**
 * A vertical drag handle on the right edge of a column (the parent must be `relative`). It draws a thin line on the edge
 * but is 24 px wide (WCAG 2.5.8), all of it outside the column, so it never covers the column's own scrollbar; what
 * sits in the column keeps at least 8 px clear of the edge, and the next column starts 24 px further right (padding), so no control is under the strip. Pointer drag and the
 * arrow keys resize it; Home and End go to the limits; double-click resets. It is a WAI-ARIA window splitter
 * (`role="separator"` with a value), so a screen reader announces the width.
 */
export function ResizeHandle({
  label,
  value,
  min,
  max,
  onChange,
  onPreview,
  onReset,
  className,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  /** A finished resize: keys act at once, a pointer drag reports once, on release. */
  onChange: (px: number) => void;
  /**
   * While a pointer drag is under way: the width to show right now, and null when the drag ends or is cancelled
   * (put the saved width back). The parent applies it to its own element, with no store write and no re-render.
   */
  onPreview?: (px: number | null) => void;
  onReset?: () => void;
  className?: string;
}) {
  const start = useRef<{ x: number; w: number } | null>(null);
  const [active, setActive] = useState(false);
  // The width while dragging. Nothing is written or re-rendered above this handle until the pointer is released.
  const [drag, setDrag] = useState<number | null>(null);
  const shown = drag ?? value;
  const end = (commit: boolean) => {
    const d = drag;
    start.current = null;
    setActive(false);
    setDrag(null);
    if (commit && d !== null && d !== value) onChange(d);
    else onPreview?.(null);
  };
  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={Math.round(shown)}
      tabIndex={0}
      title="Drag to resize. Double-click to reset."
      data-active={active || undefined}
      className={cn(
        // Not selectable: the double-click would select something, and the next press would drag that instead of the edge.
        "group absolute inset-y-0 -right-6 z-30 w-6 cursor-col-resize touch-none outline-none select-none",
        className,
      )}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        start.current = { x: e.clientX, w: value };
        setActive(true);
        try {
          e.currentTarget.setPointerCapture(e.pointerId);
        } catch {
          /* synthetic pointer */
        }
      }}
      onPointerMove={(e) => {
        if (!start.current) return;
        const w = dragWidth(start.current.w, e.clientX - start.current.x, min, max);
        setDrag(w);
        onPreview?.(w);
      }}
      onPointerUp={() => end(true)}
      onPointerCancel={() => end(false)}
      onDoubleClick={() => onReset?.()}
      onKeyDown={(e) => {
        const w = keyWidth(e.key, e.shiftKey, shown, min, max);
        if (w === null) return;
        e.preventDefault();
        onChange(w);
      }}
    >
      <span
        aria-hidden="true"
        className="absolute inset-y-0 left-0 w-0.5 bg-transparent group-hover:bg-accent group-focus-visible:bg-accent group-data-[active]:bg-accent"
      />
      {/* The grip: always drawn, so the edge can be seen without hovering. A 4 x 40 px pill in the secondary text colour
          (contrast-checked), set 2 px into the strip outside the line so none of it covers the column; it turns to the accent with the line. */}
      <span
        aria-hidden="true"
        data-testid="resize-grip"
        className="absolute top-1/2 left-0.5 h-10 w-1 -translate-y-1/2 rounded-full bg-fg2 group-hover:bg-accent group-focus-visible:bg-accent group-data-[active]:bg-accent"
      />
    </div>
  );
}
