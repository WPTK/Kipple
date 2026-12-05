/**
 * Whether the last input was a key or a pointer, kept by the app because browsers guess differently whether a focus is
 * one that wants a ring, and WebKit has changed its guess between versions.
 *
 * <html> carries data-pointer-focus while a finger or a mouse put the focus where it is, on anything that is not typed
 * into: index.css then draws no ring, whatever :focus-visible says. A key takes the attribute away again. Focus that
 * script puts back (focusFromScript), or that the arrow keys moved through a group of radios, tells the browser the
 * same, where it takes focus({ focusVisible }).
 */
const ATTR = "data-pointer-focus";
const NOT_TYPED = ["button", "checkbox", "color", "file", "image", "radio", "range", "reset", "submit"];
// A field that is typed into keeps its ring however it got focus.
const TYPED = `textarea, [contenteditable]:not([contenteditable="false"]), input${NOT_TYPED.map((t) => `:not([type="${t}"])`).join("")}`;

// The keys that move on from a field that is typed into. A phone's on-screen keyboard has none of them.
const MOVES_ON = /^(Tab|Escape|Arrow)/;

let last: "key" | "pointer" | null = null;
let takes: boolean | undefined;

/** Starts watching input, once, before the app draws (main.tsx). Returns a function that stops and forgets. */
export function trackLastInput(): () => void {
  const root = document.documentElement;
  const pressed = (el: Element | null) => root.toggleAttribute(ATTR, !!el && !el.matches(TYPED));
  // Whether a finger was the last thing to press, so what is typed into a field comes from the screen's own keyboard.
  let finger = false;
  const onKey = (e: KeyboardEvent) => {
    // A shortcut for the browser or the system is not a move through the page.
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    // Nor is typing on a phone: its Go or Return key must not bring a ring to the control focus goes back to.
    if (finger && e.target instanceof Element && e.target.matches(TYPED) && !MOVES_ON.test(e.key)) return;
    finger = false;
    last = "key";
    root.removeAttribute(ATTR);
  };
  const onPointer = (e: Event) => {
    last = "pointer";
    finger = (e as PointerEvent).pointerType === "touch";
    // A press on what already has focus (or on its label) moves nothing, so no focusin follows.
    const at = document.activeElement;
    const on = e.target instanceof Element ? e.target : null;
    if (at && on && (at.contains(on) || on.closest("label")?.control === at)) pressed(at);
  };
  const onFocus = (e: Event) => {
    if (last === "pointer") pressed(e.target instanceof Element ? e.target : null);
    else root.removeAttribute(ATTR);
  };
  // WebKit moves through a group of radios with the arrow keys and calls none of those focuses visible. Asking again
  // on the radio that has focus changes nothing, so leave it and come back, asking for the ring.
  const onKeyUp = (e: KeyboardEvent) => {
    const el = document.activeElement;
    if (last !== "key" || !e.key.startsWith("Arrow") || !(el instanceof HTMLInputElement) || el.type !== "radio") return;
    if (el.matches(":focus-visible") || !takesFocusVisible()) return;
    el.blur();
    focusFromScript(el, { preventScroll: true });
  };
  // In the capture phase at the window, so nothing that stops an event hides it.
  window.addEventListener("keydown", onKey, true);
  window.addEventListener("keyup", onKeyUp, true);
  window.addEventListener("pointerdown", onPointer, true);
  window.addEventListener("focusin", onFocus, true);
  return () => {
    window.removeEventListener("keydown", onKey, true);
    window.removeEventListener("keyup", onKeyUp, true);
    window.removeEventListener("pointerdown", onPointer, true);
    window.removeEventListener("focusin", onFocus, true);
    root.removeAttribute(ATTR);
    last = null;
    takes = undefined;
  };
}

/** Whether the browser reads focus()'s focusVisible option: asked once, of an element that is not in the page. */
function takesFocusVisible(): boolean {
  if (takes === undefined) {
    takes = false;
    document.createElement("i").focus({
      get focusVisible() {
        takes = true;
        return false;
      },
    } as FocusOptions);
  }
  return takes;
}

/**
 * `el.focus()` for script that puts focus back or moves it for the person: a ring after a key, none after a press on
 * anything not typed into. Before any input, and where the browser does not take the option, it is a plain focus().
 * Nothing happens where there is no element.
 */
export function focusFromScript(el: HTMLElement | null | undefined, options?: FocusOptions): void {
  if (!el) return;
  const ring = last === "key" ? true : last === "pointer" && !el.matches(TYPED) ? false : undefined;
  if (ring === undefined || !takesFocusVisible()) el.focus(options);
  else el.focus({ ...options, focusVisible: ring } as FocusOptions);
}
