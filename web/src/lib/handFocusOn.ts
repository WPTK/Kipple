import { focusFromScript } from "./lastInput";

/** `el` and the elements around it that take focus, nearest first. */
export function focusPlaces(el: HTMLElement | null): HTMLElement[] {
  const out: HTMLElement[] = [];
  for (let p = el?.parentElement; p && p !== document.body; p = p.parentElement) if (p.hasAttribute("tabindex")) out.push(p);
  return el ? [el, ...out] : out;
}

/** The screen itself, for what stands outside it (a message): its list, else its heading, else the main landmark. */
const screenPlaces = (): HTMLElement[] =>
  ["main [data-list-scroller]", "main [data-route-heading]", "main"].flatMap((s) => document.querySelector<HTMLElement>(s) ?? []);

/**
 * A ref for what goes away while it may hold the focus: a message that is answered, a row that is deleted, a button that
 * has nothing left to do. The browser would drop the focus to the page, and the next Tab would start from its top. It
 * goes to the nearest element around that takes focus and is still there (the list, the dialog, the setting), else to
 * the screen. What was focused elsewhere stays.
 */
export function handFocusOn(el: HTMLElement | null): (() => void) | undefined {
  if (!el) return;
  return () => {
    if (!el.contains(document.activeElement)) return;
    const around = focusPlaces(el).slice(1);
    // Once this change of the page is complete: what is around it may go with it, or something may have taken the focus.
    queueMicrotask(() => {
      if (document.activeElement !== document.body) return;
      focusFromScript([...around, ...screenPlaces()].find((p) => p.isConnected), { preventScroll: true });
    });
  };
}
