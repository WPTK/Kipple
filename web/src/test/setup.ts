import "@testing-library/jest-dom/vitest";
import { cleanup, configure } from "@testing-library/react";
import { afterEach, beforeEach, expect } from "vitest";
import * as axeMatchers from "vitest-axe/matchers";

expect.extend(axeMatchers);
// findBy and waitFor give a lazy screen time to load when the whole suite is running at once. They look every 50 ms: where
// one look takes longer than that, the looks run back to back and React draws only a little between two of them, so a
// change that is on the page in 1 s can take 7 s to be found. One that is found ends the wait at once.
configure({ asyncUtilTimeout: 15_000 });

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
Object.defineProperty(HTMLElement.prototype, "offsetHeight", { configurable: true, value: 800 });
Object.defineProperty(HTMLElement.prototype, "offsetWidth", { configurable: true, value: 375 });
// The virtualizer measures the viewport with client dimensions, which jsdom leaves at 0.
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

// jsdom draws every frame from one timer it holds on to. A test that ends with a frame waiting on a faked setTimeout drops
// that timer, and no frame would run in the rest of the file: here each frame has a timer of its own.
window.requestAnimationFrame = (cb) => setTimeout(() => cb(performance.now()), 16) as unknown as number;
window.cancelAnimationFrame = (id) => clearTimeout(id);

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
