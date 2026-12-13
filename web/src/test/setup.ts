import "@testing-library/jest-dom/vitest";
import { cleanup, configure } from "@testing-library/react";
import { afterEach, beforeEach, expect } from "vitest";
import * as axeMatchers from "vitest-axe/matchers";

expect.extend(axeMatchers);
// findBy and waitFor give a lazy screen time to load when the whole suite is running at once.
configure({ asyncUtilTimeout: 5000 });

// A browser with a session holds the session marker; a test of a signed-out browser clears it (mockApi's
// setSessionMarker). Set here without importing it, so no app module loads before a test file's mocks.
beforeEach(() => {
  document.cookie = "kipple_signed_in=1; path=/";
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  document.documentElement.removeAttribute("data-theme");
});

// jsdom has no layout: give the virtualizer a viewport, and stub the rest.
// Tests patch @tanstack/virtual-core by name (reviewFixes.test.tsx, rowRenders.test.tsx), so exactly one copy must be
// installed: package.json holds virtual-core at an exact version and react-virtual is ranged. After a react-virtual
// bump, check `npm ls @tanstack/virtual-core` shows one version; if not, move the exact pin to the one react-virtual
// wants. Dependabot ignores virtual-core for the same reason (.github/dependabot.yml).
Object.defineProperty(HTMLElement.prototype, "offsetHeight", { configurable: true, value: 800 });
Object.defineProperty(HTMLElement.prototype, "offsetWidth", { configurable: true, value: 375 });
// virtual-core 3.19 measures the viewport with client dimensions, which jsdom leaves at 0.
Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, value: 800 });
Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, value: 375 });
Element.prototype.getBoundingClientRect = function () {
  return { x: 0, y: 0, top: 0, left: 0, right: 375, bottom: 800, width: 375, height: 800, toJSON() {} } as DOMRect;
};
Element.prototype.scrollTo = function () {};
Element.prototype.scrollIntoView = function () {};

class RO {
  constructor(private cb: ResizeObserverCallback) {}
  observe(el: Element) {
    this.cb([{ target: el, contentRect: el.getBoundingClientRect(), borderBoxSize: [{ inlineSize: 375, blockSize: 800 }] } as unknown as ResizeObserverEntry], this as unknown as ResizeObserver);
  }
  unobserve() {}
  disconnect() {}
}
globalThis.ResizeObserver = RO as unknown as typeof ResizeObserver;

// Every element is in view (the getBoundingClientRect stub above puts them all in the one 375 x 800 viewport).
class IO {
  constructor(private cb: IntersectionObserverCallback) {}
  observe(el: Element) {
    this.cb([{ target: el, isIntersecting: true, intersectionRatio: 1 } as unknown as IntersectionObserverEntry], this as unknown as IntersectionObserver);
  }
  unobserve() {}
  disconnect() {}
  takeRecords() {
    return [];
  }
}
globalThis.IntersectionObserver = IO as unknown as typeof IntersectionObserver;

// jsdom 31 ships a real matchMedia that reads its 1024 px window; the tests expect every query to be false until a test stubs it.
window.matchMedia = (query: string) =>
  ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    dispatchEvent: () => false,
  }) as MediaQueryList;

// Radix menus and the gesture layer call these; jsdom has none of them.
Element.prototype.hasPointerCapture = function () {
  return false;
};
Element.prototype.setPointerCapture = function () {};
Element.prototype.releasePointerCapture = function () {};

// The unread prefetch is rate-limited by a module-level clock; every test starts as if it had not run.
import { resetPrefetchForTests } from "@/lib/offline";
afterEach(() => resetPrefetchForTests());
