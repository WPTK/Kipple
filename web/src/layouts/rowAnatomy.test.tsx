import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { card } from "@/test/mockApi";
import { cards } from "./cards";
import { compact } from "./compact";
import { DigestRow } from "./digest";
import { headlines } from "./headlines";
import { inbox } from "./inbox";
import { magazine } from "./magazine";
import { FrameProbe, OneFeed, ListImage, PublishedTime, rowState, titleTone, useImageFailure } from "./parts";
import { results } from "./results";
import type { RowLayout, RowMenuActions } from "./types";

afterEach(cleanup);

const actions = new Proxy({}, { get: () => vi.fn() }) as unknown as RowMenuActions;

function draw(layout: RowLayout, over: Partial<ReturnType<typeof card>> = {}, oneFeed = false) {
  const item = { ...card(1), title: "A long title that goes on", source: "Some Feed", read: false, ...over };
  const Row = layout.Row;
  render(
    <MemoryRouter>
      <OneFeed value={oneFeed}>
        <Row item={item} feed={undefined} selected={false} to={`/item/${item.id}`} onOpen={vi.fn()} onToggleStar={vi.fn()} actions={actions} />
      </OneFeed>
    </MemoryRouter>,
  );
  return screen.getByRole("article");
}

describe("the unread cue", () => {
  it("is one helper: bold full strength while unread, regular secondary once read", () => {
    expect(titleTone(true)).toBe("font-bold text-fg");
    expect(titleTone(false)).toBe("font-normal text-fg2");
  });

  it.each([inbox, compact, headlines, magazine])("$id bolds the title, not the source", (layout) => {
    const row = draw(layout);
    expect(row.querySelector("h3")).toHaveClass("font-bold");
    const source = within(row).queryByText("Some Feed");
    if (source) expect(source).not.toHaveClass("font-bold");
    expect(row.querySelector('[data-unread="true"]')).not.toBeNull();
  });
});

describe("selected, hovered and focused rows differ", () => {
  it("marks the selected row with a bar as well as the tone", () => {
    expect(rowState(true)).toContain("bg-selection");
    expect(rowState(true)).toContain("shadow-[inset_3px_0_0");
    expect(rowState(false)).toBe("hover:bg-surface");
  });
});

describe("the direction of a row's text", () => {
  const he = { title: "\u05db\u05d5\u05ea\u05e8\u05ea.", excerpt: "\u05ea\u05e7\u05e6\u05d9\u05e8.", source: "\u05d0\u05ea\u05e8!" };

  it.each([magazine, cards, compact, inbox, headlines, results])("$label takes title, summary and source each from its own text", (layout) => {
    const row = draw(layout, he);
    expect(row.querySelector("h3")).toHaveAttribute("dir", "auto");
    expect(within(row).getByText(he.source)).toHaveAttribute("dir", "auto");
    const summary = within(row).queryByText(he.excerpt);
    if (layout !== compact && layout !== headlines) expect(summary).toHaveAttribute("dir", "auto");
    // The line the dot, the time and the buttons are on keeps the page's direction.
    expect(row.querySelector("time")!.closest("[dir]")).toBeNull();
  });

  it("Digest does too", () => {
    render(
      <MemoryRouter>
        <DigestRow item={{ ...card(1), ...he }} to="/i/1" onOpen={vi.fn()} images={false} selected={false} tabStop />
      </MemoryRouter>,
    );
    expect(screen.getByRole("heading")).toHaveAttribute("dir", "auto");
    expect(screen.getByText(he.source)).toHaveAttribute("dir", "auto");
  });
});

describe("Inbox row", () => {
  it("puts the title first, up to two lines, and the source on the meta line", () => {
    const row = draw(inbox);
    const body = row.querySelector("h3")!.parentElement!;
    expect(body.firstElementChild).toBe(row.querySelector("h3"));
    expect(row.querySelector("h3")).toHaveClass("line-clamp-2");
    expect(row.querySelector("h3")).not.toHaveClass("truncate");
    expect(within(row).getByText("Some Feed").closest("div")!.textContent).toContain("Some Feed");
  });

  it("names no source in a list of one feed", () => {
    const row = draw(inbox, {}, true);
    expect(within(row).queryByText("Some Feed")).toBeNull();
    expect(row.querySelector("time")).not.toBeNull();
  });

  it("leaves Headlines' source column out in a list of one feed", () => {
    expect(within(draw(headlines)).getByText("Some Feed")).toBeInTheDocument();
    cleanup();
    expect(within(draw(headlines, {}, true)).queryByText("Some Feed")).toBeNull();
  });
});

describe("row controls", () => {
  it("Compact shows its star at rest, starred or not", () => {
    const row = draw(compact);
    const star = within(row).getByRole("button", { name: /^Star:/ });
    expect(star.className).not.toMatch(/row-fine-only|row-reveal|opacity/);
  });

  it("draws the unstarred star at full strength", () => {
    const star = within(draw(inbox)).getByRole("button", { name: /^Star:/ });
    expect(star).toHaveClass("text-fg2");
    expect(star.className).not.toMatch(/opacity/);
  });

  it("Inbox, Compact and Editorial do not hide More at rest", () => {
    for (const l of [inbox, compact, magazine]) {
      expect(within(draw(l)).getByRole("button", { name: /^More actions:/ }).className).not.toContain("row-reveal");
      cleanup();
    }
  });
});

describe("search results rows", () => {
  it("are Inbox rows with no picture and a one-line snippet", () => {
    const row = draw(results, { image: "/img/x.jpg", excerpt: "A snippet that matches" });
    expect(row.querySelector("img")).toBeNull();
    expect(within(row).getByText("A snippet that matches")).toHaveClass("line-clamp-1");
  });
});

describe("a lead picture's fit", () => {
  // A shaped picture's row measures its frame from a FrameProbe: `load` gives the probe the frame's size, then loads the picture.
  function Pic({ src }: { src: string }) {
    const failure = useImageFailure(src);
    return (
      <div data-pic="" className="relative">
        <ListImage src={src} failure={failure} shaped frame={{ className: "frame" }} className="pic" />
        <FrameProbe failure={failure} layers={["probe"]} />
      </div>
    );
  }
  const load = (img: HTMLImageElement, nw: number, nh: number, cw: number, ch: number) => {
    const probe = img.closest("[data-pic]")!.querySelector(".probe")!;
    for (const [k, v] of Object.entries({ clientWidth: cw, clientHeight: ch })) Object.defineProperty(probe, k, { value: v, configurable: true });
    for (const [k, v] of Object.entries({ naturalWidth: nw, naturalHeight: nh })) Object.defineProperty(img, k, { value: v, configurable: true });
    fireEvent.load(img);
  };

  it("fills the frame when its shape is close to it, and sits whole in it when it is not", () => {
    const { container } = render(
      <>
        <Pic src="/shape-wide.jpg" />
        <Pic src="/shape-tall.jpg" />
        <Pic src="/shape-pano.jpg" />
        <Pic src="/shape-square.jpg" />
      </>,
    );
    const [wide, tall, pano, square] = [...container.querySelectorAll("img")];
    load(wide!, 1600, 900, 320, 180);
    load(tall!, 600, 900, 320, 180);
    load(pano!, 3000, 1000, 320, 180);
    load(square!, 800, 800, 320, 180);
    expect(wide).toHaveClass("object-cover");
    expect(tall).toHaveClass("object-contain");
    expect(pano).toHaveClass("object-contain");
    expect(square).toHaveClass("object-contain");
  });

  it("starts filled and never changes the frame", () => {
    const { container } = render(<Pic src="/shape-frame.jpg" />);
    expect(container.querySelector("img")).toHaveClass("object-cover");
    expect(container.querySelector(".frame")).not.toBeNull();
  });

  describe("a small picture is never enlarged into a blur", () => {
    // Frames as laid out: a Gazette lead (16:9, wide), a photo cell (4:3), a card (16:9). Pictures are 16:10 at the width given.
    const frames = { lead: [640, 360], photo: [320, 240], card: [300, 169] } as const;
    type Want = "failed" | "small" | "cover";
    const table: [keyof typeof frames, number, number, Want][] = [];
    for (const w of [55, 159, 160]) for (const k of Object.keys(frames) as (keyof typeof frames)[]) for (const dpr of [1, 2]) table.push([k, dpr, w, "failed"]);
    table.push(["lead", 1, 300, "small"], ["lead", 1, 800, "cover"], ["lead", 2, 300, "failed"], ["lead", 2, 800, "cover"]);
    table.push(["photo", 1, 300, "cover"], ["photo", 1, 800, "cover"], ["photo", 2, 300, "small"], ["photo", 2, 800, "cover"]);
    table.push(["card", 1, 300, "cover"], ["card", 1, 800, "cover"], ["card", 2, 300, "cover"], ["card", 2, 800, "cover"]);
    let n = 0;
    afterEach(() => vi.unstubAllGlobals());
    it.each(table)("%s frame at %ix: a %i px picture is %s", (kind, dpr, w, want) => {
      vi.stubGlobal("devicePixelRatio", dpr);
      const src = `/small-${kind}-${dpr}-${w}-${n++}.jpg`;
      const { container } = render(<Pic src={src} />);
      const img = container.querySelector("img")!;
      load(img, w, Math.round(w * 0.625), frames[kind][0], frames[kind][1]);
      if (want === "failed") {
        // The picture and its frame go together, as for a picture that did not load.
        expect(container.querySelector(".frame, img")).toBeNull();
        return;
      }
      expect(img).toHaveClass(want === "small" ? "object-scale-down" : "object-cover");
      expect(container.querySelector(".frame")).not.toBeNull();
    });

    // Square and wide pictures, at least 160 px high, so only the width boundary and the need (2x, 4x) decide.
    const edge: [string, number, number, number, number, number, Want][] = [
      ["159 px wide is too small", 1, 159, 200, 320, 400, "failed"],
      ["160 px wide is kept", 1, 160, 200, 320, 400, "cover"],
      ["160 px high is kept", 1, 200, 160, 400, 320, "cover"],
      ["need exactly 2 stays filled", 1, 200, 200, 400, 400, "cover"],
      ["need just over 2 stays small", 1, 200, 200, 402, 402, "small"],
      ["need exactly 4 stays small", 2, 200, 200, 400, 400, "small"],
      ["need just over 4 is too small", 2, 200, 200, 402, 402, "failed"],
      ["dpr 1.5, need exactly 2", 1.5, 300, 300, 400, 400, "cover"],
      ["dpr 1.33, need over 2", 1.33, 300, 300, 460, 460, "small"],
      ["dpr 3, need 3 stays small", 3, 300, 300, 300, 300, "small"],
      ["dpr 3, wide picture, need over 4", 3, 440, 200, 640, 360, "failed"],
    ];
    it.each(edge)("%s", (_name, dpr, w, h, bw, bh, want) => {
      vi.stubGlobal("devicePixelRatio", dpr);
      const { container } = render(<Pic src={`/edge-${n++}.jpg`} />);
      const img = container.querySelector("img");
      if (img) load(img, w, h, bw, bh);
      if (want === "failed") return void expect(container.querySelector(".frame, img")).toBeNull();
      expect(container.querySelector("img")).toHaveClass(want === "small" ? "object-scale-down" : "object-cover");
    });

    it("draws a small picture at its natural size in device pixels, whatever the pixel ratio", () => {
      vi.stubGlobal("devicePixelRatio", 3);
      const { container } = render(<Pic src="/small-dpr3.jpg" />);
      const img = container.querySelector("img")!;
      load(img, 300, 300, 300, 300);
      // 300 device pixels are 100 CSS pixels: 100 px of the 300 px frame is left for the picture.
      expect(img).toHaveClass("object-scale-down");
      expect(img.style.paddingInline).toBe("100px");
      expect(img.style.paddingBlock).toBe("100px");
    });

    it("draws nothing while the frame has no size (a hidden pane), and works the fit out once it has one", () => {
      vi.stubGlobal("devicePixelRatio", 1);
      let moved: () => void = () => undefined;
      vi.stubGlobal(
        "ResizeObserver",
        class {
          constructor(private cb: ResizeObserverCallback) {}
          observe(el: Element) {
            moved = () => this.cb([{ target: el } as ResizeObserverEntry], this as unknown as ResizeObserver);
          }
          unobserve() {}
          disconnect() {}
        },
      );
      const { container } = render(<Pic src="/small-hidden.jpg" />);
      const img = container.querySelector("img")!;
      const probe = container.querySelector(".probe")!;
      load(img, 300, 188, 0, 0);
      expect(container.querySelector("img")).toBeNull(); // known size, no frame: not drawn only to be dropped
      for (const [k, v] of Object.entries({ clientWidth: 640, clientHeight: 360 })) Object.defineProperty(probe, k, { value: v, configurable: true });
      act(() => moved()); // the pane is shown: the observer reports it
      expect(container.querySelector("img")).toHaveClass("object-scale-down");
    });

    it("works the fit out for each frame, not from the first frame the picture loaded in", () => {
      vi.stubGlobal("devicePixelRatio", 1);
      const lead = render(<Pic src="/small-two-frames.jpg" />);
      load(lead.container.querySelector("img")!, 300, 188, 640, 360);
      expect(lead.container.querySelector("img")).toHaveClass("object-scale-down");
      const card = render(<Pic src="/small-two-frames.jpg" />);
      load(card.container.querySelector("img")!, 300, 188, 300, 169);
      expect(card.container.querySelector("img")).toHaveClass("object-cover");
    });

    it("hides a too-small picture in a wide frame only: the same address still shows in a square thumbnail", () => {
      vi.stubGlobal("devicePixelRatio", 1);
      const src = "/small-everywhere.jpg";
      const lead = render(<Pic src={src} />);
      load(lead.container.querySelector("img")!, 55, 34, 640, 360);
      expect(lead.container.querySelector(".frame, img")).toBeNull();
      function Thumb() {
        return <ListImage src={src} failure={useImageFailure(src)} className="thumb" />;
      }
      const thumb = render(<Thumb />);
      expect(thumb.container.querySelector("img")).not.toBeNull();
      thumb.unmount();
      // And the wide frame still hides it when the list comes back.
      expect(render(<Pic src={src} />).container.querySelector("img")).toBeNull();
    });

    it("remembers a small fit and a too-small picture when the list remounts", () => {
      vi.stubGlobal("devicePixelRatio", 1);
      const a = render(<Pic src="/small-remount-a.jpg" />);
      load(a.container.querySelector("img")!, 300, 188, 640, 360);
      a.unmount();
      // The new picture is laid out in the same frame: the frame's size is read as it mounts.
      const size = { configurable: true, get: () => 640 };
      Object.defineProperty(HTMLElement.prototype, "clientWidth", size);
      Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get: () => 360 });
      try {
        expect(render(<Pic src="/small-remount-a.jpg" />).container.querySelector("img")).toHaveClass("object-scale-down");
      } finally {
        delete (HTMLElement.prototype as unknown as Record<string, unknown>).clientWidth;
        delete (HTMLElement.prototype as unknown as Record<string, unknown>).clientHeight;
      }
      const b = render(<Pic src="/small-remount-b.jpg" />);
      load(b.container.querySelector("img")!, 55, 34, 640, 360);
      b.unmount();
      expect(render(<Pic src="/small-remount-b.jpg" />).container.querySelector("img")).toBeNull();
    });
  });
});

describe("the publish time", () => {
  it("is machine-readable, and text alone when the number is no date", () => {
    const { container } = render([1_767_225_600, 9_007_199_254_740_991].map((published_at) => <PublishedTime key={published_at} item={{ published_at }} />));
    expect([...container.querySelectorAll("time")].map((t) => t.getAttribute("datetime"))).toEqual(["2026-01-01T00:00:00.000Z", null]);
  });
});
