import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, renderHook } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import type { Card } from "@/api/types";
import { card } from "@/test/mockApi";
import { cards } from "./cards";
import { Gazette } from "./gazette";
import { NATURAL_MAX, useImageFailure } from "./parts";
import type { GazettePlan, Slot } from "./gazettePlan";
import { magazine } from "./magazine";
import type { RowLayout, RowMenuActions } from "./types";

// Issue #1008: a small picture is never enlarged into a blur, and whether it is "too small" is worked out by each row
// from the picture's natural size and that row's own frame, at the pixel ratio of the moment. These tests go through
// the real layouts. The picture is 220 x 165 at a pixel ratio of 2: a frame 467 px wide would enlarge it 4.2 times (too
// small: dropped), one 300 px wide 2.7 times (drawn at its own size).

const actions = new Proxy({}, { get: () => vi.fn() }) as unknown as RowMenuActions;
const WIDE = 467;
const NARROW = 300;

// Every element measures as wide as its story (by the story's id) and as tall as the frame shape around it says.
let widths: Record<string, number> = {};
const proto = HTMLElement.prototype;
const kept = { w: Object.getOwnPropertyDescriptor(proto, "clientWidth")!, h: Object.getOwnPropertyDescriptor(proto, "clientHeight")! };
const keptRO = globalThis.ResizeObserver;
const keptMM = window.matchMedia;
function widthOf(el: Element): number {
  const id = el.closest("[data-item-id]")?.getAttribute("data-item-id");
  return id ? (widths[id] ?? 0) : 0;
}
function aspectOf(el: Element): number {
  for (let e: Element | null = el; e && !e.matches("[data-item-id]"); e = e.parentElement) {
    const c = e.getAttribute("class") ?? "";
    if (c.includes("aspect-[4/3]")) return 3 / 4;
    if (c.includes("aspect-[2/1]")) return 1 / 2;
    if (c.includes("aspect-video")) return 9 / 16;
  }
  return 9 / 16;
}

// A ResizeObserver the test drives: `frameMoved` tells every observer that is still connected that its element changed.
let observers = new Set<{ cb: ResizeObserverCallback; els: Element[]; self: ResizeObserver }>();
function frameMoved() {
  act(() => {
    for (const o of [...observers]) o.cb(o.els.map((target) => ({ target }) as ResizeObserverEntry), o.self);
  });
}
// Pixel-ratio queries the test drives: `ratioTo` moves the window to a screen with another ratio, with no resize.
let ratioListeners = new Set<() => void>();
function ratioTo(dpr: number) {
  Object.defineProperty(window, "devicePixelRatio", { configurable: true, value: dpr });
  act(() => {
    for (const f of [...ratioListeners]) f();
  });
}

beforeEach(() => {
  widths = {};
  Object.defineProperty(proto, "clientWidth", { configurable: true, get: function (this: HTMLElement) { return widthOf(this); } });
  Object.defineProperty(proto, "clientHeight", { configurable: true, get: function (this: HTMLElement) { return Math.round(widthOf(this) * aspectOf(this)); } });
  Object.defineProperty(window, "devicePixelRatio", { configurable: true, value: 2 });
  observers = new Set();
  globalThis.ResizeObserver = class {
    private entry: { cb: ResizeObserverCallback; els: Element[]; self: ResizeObserver };
    constructor(cb: ResizeObserverCallback) {
      this.entry = { cb, els: [], self: this as unknown as ResizeObserver };
      observers.add(this.entry);
    }
    observe(el: Element) {
      this.entry.els.push(el);
    }
    unobserve(el: Element) {
      this.entry.els = this.entry.els.filter((e) => e !== el);
    }
    disconnect() {
      observers.delete(this.entry);
    }
  } as unknown as typeof ResizeObserver;
  ratioListeners = new Set();
  window.matchMedia = ((q: string) => ({
    matches: false,
    media: q,
    addEventListener: (_: string, f: () => void) => ratioListeners.add(f),
    removeEventListener: (_: string, f: () => void) => ratioListeners.delete(f),
  })) as unknown as typeof window.matchMedia;
});
afterEach(() => {
  Object.defineProperty(proto, "clientWidth", kept.w);
  Object.defineProperty(proto, "clientHeight", kept.h);
  delete (window as { devicePixelRatio?: number }).devicePixelRatio;
  globalThis.ResizeObserver = keptRO;
  window.matchMedia = keptMM;
});

const load = (img: HTMLImageElement | null, w = 220, h = 165) => {
  if (!img) return;
  for (const [k, v] of Object.entries({ naturalWidth: w, naturalHeight: h })) Object.defineProperty(img, k, { value: v, configurable: true });
  fireEvent.load(img);
};
const imgOf = (root: ParentNode, id: string) => root.querySelector(`[data-item-id="${id}"] img`) as HTMLImageElement | null;
const item = (id: string, image: string): Card => ({ ...card(Number(id.replace(/\D/g, "")) || 1), id, image, title: `Story ${id}` });

/** List rows of one layout, each with its own story id; `selected` names the selected one. */
function Rows({ layout, rows, selected, swipe }: { layout: RowLayout; rows: Card[]; selected?: string; swipe?: Record<string, boolean> }) {
  const Row = layout.Row;
  return (
    <MemoryRouter>
      {rows.map((r) => (
        <Row key={r.id} item={r} feed={undefined} selected={r.id === selected} to={`/item/${r.id}`} onOpen={vi.fn()} onToggleStar={vi.fn()} actions={actions} swipe={swipe?.[r.id]} />
      ))}
    </MemoryRouter>
  );
}

/** A Gazette page of photo cells: each entry is a block of `columns` columns holding the photo of one story. */
function paper(blocks: { id: string; columns: number }[]): GazettePlan {
  return {
    complete: true,
    pages: [{ number: 2, kind: "inner", type: null, blocks: blocks.map((b) => ({ title: `S${b.id}`, columns: b.columns, slots: [{ kind: "photo", id: b.id, column: 0 } satisfies Slot] })) }],
  };
}
function Paper({ plan, stories, selected }: { plan: GazettePlan; stories: Card[]; selected?: string }) {
  return (
    <MemoryRouter>
      <Gazette plan={plan} items={new Map(stories.map((s) => [s.id, s]))} name="The Gazette" date={new Date(2026, 9, 7)} screen="wide" to={(c) => `/item/${c.id}`} onOpen={vi.fn()} actions={actions} selectedId={selected} />
    </MemoryRouter>
  );
}

describe("two rows showing one address in frames of different sizes (list layout)", () => {
  it.each([
    ["wide first", ["w1", "n1"]],
    ["narrow first", ["n2", "w2"]],
  ])("the wide one drops the picture, the narrow one keeps it (%s), across re-render, selection and remounts", (_name, order) => {
    const src = `/pair-${order[0]}.jpg`;
    const [a, b] = order as [string, string];
    widths = { [a]: a.startsWith("w") ? WIDE : NARROW, [b]: b.startsWith("w") ? WIDE : NARROW };
    const wide = a.startsWith("w") ? a : b;
    const narrow = a.startsWith("w") ? b : a;
    const both = [item(a, src), item(b, src)];
    const view = render(<Rows layout={cards} rows={both} />);
    load(imgOf(view.container, a));
    load(imgOf(view.container, b));
    const check = () => {
      expect(imgOf(view.container, wide)).toBeNull();
      expect(imgOf(view.container, narrow)).not.toBeNull();
    };
    check();
    view.rerender(<Rows layout={cards} rows={both} />);
    check();
    view.rerender(<Rows layout={cards} rows={both} selected={narrow} />);
    check();
    view.rerender(<Rows layout={cards} rows={both} selected={wide} />);
    check();
    // Each remounts in turn (scrolled away and back in the virtual list), alone and then beside the other.
    for (const gone of [wide, narrow]) {
      const rest = both.filter((r) => r.id !== gone);
      view.rerender(<Rows layout={cards} rows={rest} />);
      view.rerender(<Rows layout={cards} rows={both} />);
      check();
    }
    view.unmount();
    // Mounted again in the other order, the address known: each row decides from its own frame.
    const again = render(<Rows layout={cards} rows={[...both].reverse()} />);
    expect(imgOf(again.container, wide)).toBeNull();
    expect(imgOf(again.container, narrow)).not.toBeNull();
  });

  it("Editorial: the same in its 2:1 frame, whichever row loads first", () => {
    // A 2:1 picture, 330 x 165, at a pixel ratio of 3: 4.2 times in the wide frame, 2.7 times in the narrow one.
    Object.defineProperty(window, "devicePixelRatio", { configurable: true, value: 3 });
    widths = { w3: WIDE, n3: NARROW };
    const src = "/pair-editorial.jpg";
    const both = [item("n3", src), item("w3", src)];
    const view = render(<Rows layout={magazine} rows={both} />);
    load(imgOf(view.container, "n3"), 330, 165);
    load(imgOf(view.container, "w3"), 330, 165);
    const check = () => {
      expect(imgOf(view.container, "w3")).toBeNull();
      expect(imgOf(view.container, "n3")).not.toBeNull();
    };
    check();
    for (const gone of ["w3", "n3"]) {
      view.rerender(<Rows layout={magazine} rows={both.filter((r) => r.id !== gone)} />);
      view.rerender(<Rows layout={magazine} rows={both} />);
      check();
    }
  });

  it("Cards: the 2:1 frame of a swiping card keeps a picture the 16:9 frame of a grid card drops, at one width", () => {
    // 467 px at 2x: the 16:9 frame would enlarge the picture 4.2 times; the 2:1 frame shows it whole, 2.8 times.
    widths = { g4: WIDE, s4: WIDE };
    const src = "/pair-swipe.jpg";
    const both = [item("g4", src), item("s4", src)];
    const swipe = { s4: true };
    const view = render(<Rows layout={cards} rows={both} swipe={swipe} />);
    load(imgOf(view.container, "g4"));
    load(imgOf(view.container, "s4"));
    expect(imgOf(view.container, "g4")).toBeNull();
    expect(imgOf(view.container, "s4")).not.toBeNull();
    for (const gone of ["g4", "s4"]) {
      view.rerender(<Rows layout={cards} rows={both.filter((r) => r.id !== gone)} swipe={swipe} />);
      view.rerender(<Rows layout={cards} rows={both} swipe={swipe} />);
      expect(imgOf(view.container, "g4")).toBeNull();
      expect(imgOf(view.container, "s4")).not.toBeNull();
    }
  });
});

describe("the Gazette: one slot kind drawn at two widths", () => {
  it("a full-width photo drops the picture, a photo in a three-column section keeps it, whichever mounts first and across remounts", () => {
    const src = "/gazette-photo.jpg";
    widths = { 5: WIDE, 6: NARROW };
    const stories = [item("5", src), item("6", src)];
    const plan = paper([
      { id: "5", columns: 1 },
      { id: "6", columns: 3 },
    ]);
    const view = render(<Paper plan={plan} stories={stories} />);
    load(imgOf(view.container, "5"));
    load(imgOf(view.container, "6"));
    const check = (root: ParentNode) => {
      expect(imgOf(root, "5")).toBeNull();
      expect(root.querySelector('[data-item-id="5"]')!.getAttribute("data-slot")).toBe("story"); // laid out as a story without a picture
      expect(imgOf(root, "6")).not.toBeNull();
      expect(root.querySelector('[data-item-id="6"]')!.getAttribute("data-slot")).toBe("photo");
    };
    check(view.container);
    view.rerender(<Paper plan={plan} stories={stories} selected="6" />);
    check(view.container);
    view.unmount();
    // The narrow photo alone first (opening an article and coming back), then the pair in the other order.
    const narrow = render(<Paper plan={paper([{ id: "6", columns: 3 }])} stories={stories} />);
    expect(imgOf(narrow.container, "6")).not.toBeNull();
    narrow.unmount();
    const reversed = render(
      <Paper
        plan={paper([
          { id: "6", columns: 3 },
          { id: "5", columns: 1 },
        ])}
        stories={stories}
      />,
    );
    check(reversed.container);
  });
});

describe("a row mounting with the picture's size known", () => {
  it.each([
    ["Cards", "c"],
    ["Gazette", "g"],
  ])("%s: never draws a picture it then takes away (no flash before the verdict)", (_name, kind) => {
    const src = `/no-flash-${kind}.jpg`;
    widths = { 7: NARROW, 8: WIDE };
    const draw = (ids: string[]) =>
      kind === "c" ? <Rows layout={cards} rows={ids.map((id) => item(id, src))} /> : <Paper plan={paper(ids.map((id) => ({ id, columns: id === "8" ? 1 : 3 })))} stories={ids.map((id) => item(id, src))} />;
    // The narrow row loads the picture: its size is known from now on.
    const first = render(draw(["7"]));
    load(imgOf(first.container, "7"));
    expect(imgOf(first.container, "7")).not.toBeNull();
    first.unmount();
    // A wide row with that address mounts, then remounts: no picture is put in the page, even for a moment.
    for (let round = 0; round < 2; round++) {
      const host = document.body.appendChild(document.createElement("div"));
      const seen = new MutationObserver(() => undefined);
      seen.observe(host, { childList: true, subtree: true });
      const view = render(draw(["8"]), { container: host });
      // A picture put in and taken out again before the test looks shows as a removed node (its row stays).
      const touched = seen
        .takeRecords()
        .flatMap((r) => [...r.addedNodes, ...r.removedNodes])
        .flatMap((n) => (n instanceof Element ? [n, ...n.querySelectorAll("img")] : []))
        .filter((n) => n.matches("img"));
      seen.disconnect();
      expect(touched).toHaveLength(0);
      expect(imgOf(view.container, "8")).toBeNull();
      view.unmount();
      host.remove();
    }
    // And the narrow row, mounting again, draws its picture from the first paint.
    const back = render(draw(["7"]));
    expect(imgOf(back.container, "7")).not.toBeNull();
  });
});

describe("a frame that changes size decides again", () => {
  it("list layout: a dropped picture comes back when its frame shrinks, and goes when it grows", () => {
    widths = { 9: WIDE };
    const view = render(<Rows layout={cards} rows={[item("9", "/shrink-list.jpg")]} />);
    load(imgOf(view.container, "9"));
    expect(imgOf(view.container, "9")).toBeNull();
    widths = { 9: NARROW }; // the reader pane opened: the list, and the card, got narrower
    frameMoved();
    expect(imgOf(view.container, "9")).not.toBeNull();
    widths = { 9: WIDE };
    frameMoved();
    expect(imgOf(view.container, "9")).toBeNull();
  });

  it("Gazette: a dropped photo comes back when its story's column shrinks", () => {
    widths = { 10: WIDE };
    const stories = [item("10", "/shrink-gazette.jpg")];
    const view = render(<Paper plan={paper([{ id: "10", columns: 1 }])} stories={stories} />);
    load(imgOf(view.container, "10"));
    expect(imgOf(view.container, "10")).toBeNull();
    widths = { 10: NARROW };
    frameMoved();
    expect(imgOf(view.container, "10")).not.toBeNull();
    expect(view.container.querySelector('[data-item-id="10"]')!.getAttribute("data-slot")).toBe("photo");
  });
});

describe("a pixel-ratio change decides again", () => {
  it("drops a picture shown at 1x when the window moves to a 2x screen, and brings it back at 1x", () => {
    Object.defineProperty(window, "devicePixelRatio", { configurable: true, value: 1 });
    widths = { 11: WIDE };
    const view = render(<Rows layout={cards} rows={[item("11", "/ratio.jpg")]} />);
    load(imgOf(view.container, "11"));
    expect(imgOf(view.container, "11")).not.toBeNull(); // 467 px at 1x: 2.1 times
    ratioTo(2);
    expect(imgOf(view.container, "11")).toBeNull(); // 4.2 times
    ratioTo(1);
    expect(imgOf(view.container, "11")).not.toBeNull();
  });

  it("a row remounting at another pixel ratio decides at that ratio", () => {
    widths = { 12: WIDE };
    const first = render(<Rows layout={cards} rows={[item("12", "/ratio-remount.jpg")]} />);
    load(imgOf(first.container, "12"));
    expect(imgOf(first.container, "12")).toBeNull();
    first.unmount();
    Object.defineProperty(window, "devicePixelRatio", { configurable: true, value: 1 });
    const again = render(<Rows layout={cards} rows={[item("12", "/ratio-remount.jpg")]} />);
    expect(imgOf(again.container, "12")).not.toBeNull();
  });
});

describe("a picture under 160 px", () => {
  it("is dropped in every frame on second sight, without being loaded again", () => {
    widths = { 13: NARROW, 14: NARROW, 15: WIDE };
    const src = "/tiny.jpg";
    const first = render(<Rows layout={cards} rows={[item("13", src)]} />);
    load(imgOf(first.container, "13"), 150, 100);
    expect(imgOf(first.container, "13")).toBeNull();
    first.unmount();
    const list = render(<Rows layout={magazine} rows={[item("14", src)]} />);
    expect(imgOf(list.container, "14")).toBeNull();
    const page = render(<Paper plan={paper([{ id: "15", columns: 1 }])} stories={[item("15", src)]} />);
    expect(imgOf(page.container, "15")).toBeNull();
  });
});

describe("the record of picture sizes", () => {
  it("stays bounded: the oldest address is forgotten and measured again", () => {
    widths = { 16: NARROW };
    const first = render(<Rows layout={cards} rows={[item("16", "/bounded-0.jpg")]} />);
    load(imgOf(first.container, "16"), 150, 100); // too small anywhere: dropped while its size is remembered
    expect(imgOf(first.container, "16")).toBeNull();
    first.unmount();
    // Enough other addresses to push the first out, whatever the cap is.
    const sizer = renderHook(({ src }) => useImageFailure(src), { initialProps: { src: "/bounded-1.jpg" } });
    for (let i = 1; i <= NATURAL_MAX + 1; i++) {
      sizer.rerender({ src: `/bounded-${i}.jpg` });
      sizer.result.current.onLoad({ naturalWidth: 400, naturalHeight: 300 } as HTMLImageElement);
    }
    sizer.unmount();
    const again = render(<Rows layout={cards} rows={[item("16", "/bounded-0.jpg")]} />);
    expect(imgOf(again.container, "16")).not.toBeNull(); // forgotten: drawn and loaded again
  }, 60_000);
});

describe("a frame that is not laid out", () => {
  it("is pending, not drawn, while the picture's size is known (a hidden pane), and decides once it is shown", () => {
    widths = { 17: NARROW };
    const src = "/hidden-pane.jpg";
    const first = render(<Rows layout={cards} rows={[item("17", src)]} />);
    load(imgOf(first.container, "17"));
    expect(imgOf(first.container, "17")).not.toBeNull();
    first.unmount();
    widths = { 18: 0 }; // display:none: measures 0 x 0
    const view = render(<Rows layout={cards} rows={[item("18", src)]} />);
    expect(imgOf(view.container, "18")).toBeNull();
    widths = { 18: WIDE };
    frameMoved();
    expect(imgOf(view.container, "18")).toBeNull(); // 4.2 times: dropped
    widths = { 18: NARROW };
    frameMoved();
    expect(imgOf(view.container, "18")).not.toBeNull();
  });
});

describe("one observer for every row", () => {
  it("watches all rows with one ResizeObserver and drops the window resize listener", () => {
    const added = vi.spyOn(window, "addEventListener");
    widths = { 19: NARROW, 20: NARROW, 21: NARROW };
    const rows = ["19", "20", "21"].map((id) => item(id, `/shared-${id}.jpg`));
    const view = render(<Rows layout={cards} rows={rows} />);
    expect(observers.size).toBe(1);
    expect(observers.values().next().value!.els).toHaveLength(3);
    expect(added.mock.calls.filter(([type]) => type === "resize")).toHaveLength(0);
    expect(ratioListeners.size).toBe(1);
    added.mockRestore();
    view.unmount();
    expect(observers.size).toBe(0);
    expect(ratioListeners.size).toBe(0);
  });
});

describe("the probe is the drawn frame", () => {
  // The innermost probe box carries the shape of the drawn frame, and the box around it the inset the frame is drawn in.
  const tokens = (el: Element | null | undefined) => (el?.getAttribute("class") ?? "").split(/\s+/).filter(Boolean);
  const innermost = (root: ParentNode, id: string) => {
    let el = root.querySelector(`[data-item-id="${id}"] [data-frame-probe]`) as Element;
    while (el.firstElementChild) el = el.firstElementChild;
    return el;
  };
  const layersOf = (probe: Element) => {
    const out: Element[] = [];
    for (let e: Element | null = probe; e && !e.hasAttribute("data-frame-probe"); e = e.parentElement) out.unshift(e);
    return out;
  };
  const shape = (c: string[]) => c.filter((t) => /aspect|^w-|^size-|^self-|^h-/.test(t)).sort();

  it.each([
    ["Cards, grid", false],
    ["Cards, swiping", true],
  ])("%s: probe layers equal the frame's inset and the picture's shape", (_n, swipe) => {
    widths = { 30: NARROW };
    const view = render(<Rows layout={cards} rows={[item("30", "/probe-cards.jpg")]} swipe={{ 30: swipe }} />);
    const img = imgOf(view.container, "30")!;
    const [inset, box] = layersOf(innermost(view.container, "30"));
    expect(tokens(inset)).toEqual(tokens(img.parentElement)); // the wrapper the picture is drawn in
    expect(shape(tokens(box))).toEqual(shape(tokens(img)));
    expect(shape(tokens(box)).some((t) => t.startsWith("aspect"))).toBe(true);
  });

  it("Editorial (narrow and wide are the same classes with their container-query variants): inset, flow and shape equal the drawn ones", () => {
    widths = { 31: NARROW };
    const view = render(<Rows layout={magazine} rows={[item("31", "/probe-editorial.jpg")]} />);
    const img = imgOf(view.container, "31")!;
    const [inset, flow, box] = layersOf(innermost(view.container, "31"));
    const article = view.container.querySelector('[data-item-id="31"]')!;
    expect(tokens(inset).every((t) => tokens(article).includes(t))).toBe(true);
    expect(tokens(flow).every((t) => tokens(img.parentElement).includes(t))).toBe(true);
    expect(shape(tokens(box))).toEqual(shape(tokens(img)));
    expect(tokens(box).some((t) => t.startsWith("@[34rem]:aspect"))).toBe(true);
  });

  function lead(kind: "lead" | "co-lead"): GazettePlan {
    return { complete: true, pages: [{ number: 1, kind: "front", type: null, blocks: [{ title: "L", columns: 1, slots: [{ kind, id: "34", column: 0, picture: true } as Slot] }] }] };
  }
  it.each([
    ["photo", paper([{ id: "34", columns: 3 }])],
    ["lead", lead("lead")],
    ["co-lead", lead("co-lead")],
  ])("Gazette %s: the probe's box has the drawn frame's shape", (_n, plan) => {
    widths = { 34: NARROW };
    const view = render(<Paper plan={plan} stories={[item("34", "/probe-gazette.jpg")]} />);
    const img = imgOf(view.container, "34")!;
    const [box] = layersOf(innermost(view.container, "34"));
    expect(shape(tokens(box))).toEqual(shape(tokens(img.parentElement)));
    expect(shape(tokens(box)).some((t) => t.startsWith("aspect"))).toBe(true);
    // min-h-0 keeps a tall picture from stretching the frame: the drawn frame and its probe both carry it.
    expect(tokens(img.parentElement)).toContain("min-h-0");
    expect(tokens(box)).toContain("min-h-0");
  });
});
