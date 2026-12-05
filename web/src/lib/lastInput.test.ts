import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { focusFromScript, trackLastInput } from "./lastInput";

const flagged = () => document.documentElement.hasAttribute("data-pointer-focus");
const press = (el: Element, pointerType = "mouse") => el.dispatchEvent(Object.assign(new Event("pointerdown", { bubbles: true }), { pointerType }));
const key = (k: string, init?: KeyboardEventInit, on: Element = document.body) => on.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, ...init }));
const $ = (sel: string) => document.querySelector<HTMLElement>(sel) as HTMLElement;

/**
 * jsdom's focus() reads no options. A browser that takes focusVisible reads the option as it converts them, which this
 * stands in for; `asked` holds what each real element was focused with.
 */
function browserTakesFocusVisible() {
  const asked: (boolean | undefined)[] = [];
  const real = HTMLElement.prototype.focus;
  vi.spyOn(HTMLElement.prototype, "focus").mockImplementation(function (this: HTMLElement, options?: FocusOptions) {
    const visible = (options as { focusVisible?: boolean } | undefined)?.focusVisible;
    if (this.isConnected) asked.push(visible);
    real.call(this, options);
  });
  return asked;
}

let stop: () => void;
beforeEach(() => {
  document.body.innerHTML = `<button id="b">B</button><button id="c">C</button>
    <label><input type="radio" id="r" /><span id="rt">One</span></label>
    <input id="n" type="number" /><input id="plain" /><textarea id="area"></textarea><select id="s"></select>`;
  stop = trackLastInput();
});
afterEach(() => {
  stop();
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

describe("data-pointer-focus on the page", () => {
  it("is set by a focus that follows a press, and taken away by a key", () => {
    press($("#b"));
    $("#b").focus();
    expect(flagged()).toBe(true);
    key("Tab");
    expect(flagged()).toBe(false);
    $("#c").focus();
    expect(flagged()).toBe(false);
  });

  it("is not set before any input, which leaves the browser to decide", () => {
    $("#b").focus();
    expect(flagged()).toBe(false);
  });

  it("is set for a radio and a select, and never for a field that is typed into", () => {
    for (const sel of ["#r", "#s"]) {
      press($(sel));
      $(sel).focus();
      expect(flagged(), sel).toBe(true);
    }
    for (const sel of ["#n", "#plain", "#area"]) {
      press($(sel));
      $(sel).focus();
      expect(flagged(), sel).toBe(false);
    }
  });

  it("is set by a press on what already has focus, or on its label, though focus does not move", () => {
    key("Tab");
    $("#b").focus();
    press($("#b"));
    expect(flagged()).toBe(true);
    key("Tab");
    $("#r").focus();
    press($("#rt"));
    expect(flagged()).toBe(true);
  });

  it("is left alone by a press elsewhere while a key's focus stays", () => {
    key("Tab");
    $("#b").focus();
    press($("#c"));
    expect(flagged()).toBe(false);
  });

  it("is not taken away by a browser or system shortcut", () => {
    press($("#b"));
    $("#b").focus();
    for (const mod of ["ctrlKey", "metaKey", "altKey"] as const) key("c", { [mod]: true });
    for (const mod of ["ctrlKey", "metaKey"] as const) key("Tab", { [mod]: true }); // to another tab or program
    expect(flagged()).toBe(true);
  });

  it("is not taken away by a modifier held on its own, which a radio would show at once", () => {
    press($("#r"));
    $("#r").focus();
    key("Shift", { shiftKey: true });
    key("Control", { ctrlKey: true });
    key("Alt", { altKey: true });
    key("Meta", { metaKey: true });
    for (const k of ["CapsLock", "AltGraph", "Fn"]) key(k);
    expect(flagged()).toBe(true);
    key("Tab", { shiftKey: true });
    expect(flagged()).toBe(false);
  });

  it("is taken away by Option-Tab, which is how Safari moves to buttons and links", () => {
    const asked = browserTakesFocusVisible();
    press($("#b"));
    $("#b").focus();
    key("Tab", { altKey: true });
    expect(flagged()).toBe(false);
    $("#c").focus();
    expect(flagged()).toBe(false);
    focusFromScript($("#b"));
    expect(asked.at(-1)).toBe(true);
  });

  it("takes typing after a tap for the phone's own keyboard: only a key that moves on counts there", () => {
    const asked = browserTakesFocusVisible();
    press($("#plain"), "touch");
    $("#plain").focus();
    for (const k of ["a", "Backspace", "Enter", "Unidentified"]) key(k, undefined, $("#plain"));
    focusFromScript($("#b"));
    expect(asked.at(-1)).toBe(false);
    for (const k of ["Tab", "Escape", "ArrowDown"]) {
      press($("#plain"), "touch");
      key(k, undefined, $("#plain"));
      focusFromScript($("#b"));
      expect(asked.at(-1), k).toBe(true);
    }
    // A key that has moved on means a real keyboard: its typing counts too, until the next tap.
    key("Enter", undefined, $("#plain"));
    focusFromScript($("#c"));
    expect(asked.at(-1)).toBe(true);
  });

  it("takes typing after a pen tap for the screen's own keyboard too", () => {
    const asked = browserTakesFocusVisible();
    press($("#plain"), "pen");
    $("#plain").focus();
    for (const k of ["a", "Enter"]) key(k, undefined, $("#plain"));
    focusFromScript($("#b"));
    expect(asked.at(-1)).toBe(false);
  });

  it("counts Enter in a field after a click: that is a keyboard", () => {
    const asked = browserTakesFocusVisible();
    press($("#plain"));
    key("Enter", undefined, $("#plain"));
    focusFromScript($("#b"));
    expect(asked.at(-1)).toBe(true);
  });

  it("forgets a press once the window loses focus, so a key the page never saw can bring focus back with a ring", () => {
    press($("#b"));
    $("#b").focus();
    $("#b").dispatchEvent(new FocusEvent("blur"));
    expect(flagged()).toBe(true); // a control's own blur is not the window's
    window.dispatchEvent(new FocusEvent("blur"));
    $("#c").focus();
    expect(flagged()).toBe(false);
  });

  it("keeps a press's look when the window comes back to the control it left, as after switching programs", () => {
    press($("#b"));
    $("#b").focus();
    window.dispatchEvent(new FocusEvent("blur"));
    $("#b").dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    expect(flagged()).toBe(true);
  });

  it("goes with the watch", () => {
    press($("#b"));
    $("#b").focus();
    stop();
    expect(flagged()).toBe(false);
  });
});

describe("focus that script puts back", () => {
  it("asks for a ring after a key and for none after a press", () => {
    const asked = browserTakesFocusVisible();
    key("Escape");
    focusFromScript($("#b"));
    press($("#c"));
    focusFromScript($("#b"));
    expect(asked).toEqual([true, false]);
    expect(document.activeElement).toBe($("#b"));
  });

  it("asks for none after a tap and the window losing focus: on a touch screen no key from outside brings focus back", () => {
    const asked = browserTakesFocusVisible();
    press($("#b"), "touch");
    $("#b").focus();
    window.dispatchEvent(new FocusEvent("blur"));
    focusFromScript($("#c"));
    expect(flagged()).toBe(true);
    expect(asked.at(-1)).toBe(false);
  });

  it("says nothing about a field that is typed into after a press, so it keeps the ring the browser gives it", () => {
    const asked = browserTakesFocusVisible();
    press($("#b"));
    focusFromScript($("#plain"));
    key("Escape");
    focusFromScript($("#area"));
    expect(asked).toEqual([undefined, true]);
  });

  it("keeps the caller's other options", () => {
    key("Escape");
    browserTakesFocusVisible();
    const spy = vi.mocked(HTMLElement.prototype.focus);
    focusFromScript($("#b"), { preventScroll: true });
    expect(spy.mock.contexts.at(-1)).toBe($("#b"));
    expect(spy.mock.calls.at(-1)?.[0]).toMatchObject({ preventScroll: true });
  });

  it("does nothing where there is no element", () => {
    const before = document.activeElement;
    focusFromScript(null);
    focusFromScript(undefined, { preventScroll: true });
    expect(document.activeElement).toBe(before);
  });

  it("is a plain focus before any input, and where the browser does not take the option", () => {
    const spy = vi.spyOn(HTMLElement.prototype, "focus").mockImplementation(() => {});
    focusFromScript($("#b"));
    expect(spy.mock.calls.at(-1)).toEqual([undefined]);
    key("Escape");
    focusFromScript($("#b"), { preventScroll: true });
    expect(spy.mock.calls.at(-1)).toEqual([{ preventScroll: true }]);
  });
});
