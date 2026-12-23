import { afterEach, describe, expect, it, vi } from "vitest";
import { nearestY, storyIntoView } from "./rowKeys";

describe("nearestY", () => {
  it.each([
    ["in view already", 100, 200, 100],
    ["above", -50, 200, 0],
    ["below", 700, 200, 600],
    ["taller than the view and across it", -100, 1000, -100],
    ["taller than the view and below its top", 300, 1000, 0],
    ["taller than the view and above its end", -500, 1000, -200],
  ])("a box %s", (_what, y, h, to) => expect(nearestY(y, h, 800)).toBe(to));
});

describe("storyIntoView", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = "";
  });

  it("scrolls the list to the story, and nothing around the list", () => {
    document.body.innerHTML = '<div id="frame"><div id="list"><article data-item-id="7"></article></div></div>';
    const frame = document.getElementById("frame")!;
    const list = document.getElementById("list")!;
    const browsers = vi.spyOn(Element.prototype, "scrollIntoView");
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      const top = this === list ? 113 : 2000;
      return { top, bottom: top + 300, height: 300 } as DOMRect;
    });
    storyIntoView(list, "7");
    expect(list.scrollTop).toBe(2000 - 113 + 300 - list.clientHeight);
    expect(frame.scrollTop).toBe(0);
    expect(browsers).not.toHaveBeenCalled();
  });

  it.each([
    ["shows the top of the page, above its first story", 900, 700, 0],
    ["stops short of the top where the story's link would be out of view", 900, 1400, 1400 - 100 + 20 - 800],
  ])("at the start, %s", (_what, from, linkTop, to) => {
    document.body.innerHTML = '<div id="list"><article data-item-id="7"><a href="/i/7">t</a></article></div>';
    const list = document.getElementById("list")!;
    list.scrollTop = from;
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      const top = this === list ? 100 : this.tagName === "A" ? linkTop : 400;
      return { top, bottom: top + 20, height: 20 } as DOMRect;
    });
    storyIntoView(list, "7", "start");
    expect(list.scrollTop).toBe(to);
  });
});
