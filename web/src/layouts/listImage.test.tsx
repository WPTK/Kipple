import { afterEach, describe, expect, it } from "vitest";
import { useState } from "react";
import { act, fireEvent, render } from "@testing-library/react";
import { MAX_LIST_IMAGES, takeImageSlot } from "@/lib/imageSlots";
import { ListImage, useImageFailure } from "./parts";

function Pic({ src, frame }: { src: string; frame?: { className?: string } }) {
  const failure = useImageFailure(src);
  return (
    <>
      <ListImage src={src} failure={failure} frame={frame} className="pic" />
      <span data-testid="state">{failure.failed ? "failed" : "ok"}</span>
    </>
  );
}

describe("ListImage", () => {
  it("removes the picture and its frame together when it cannot be shown", () => {
    const { container, getByTestId } = render(<Pic src="/frame.bmp" frame={{ className: "frame" }} />);
    expect(container.querySelector(".frame .pic")).toBeTruthy();
    fireEvent.error(container.querySelector("img")!);
    expect(container.querySelector(".frame, img")).toBeNull();
    expect(getByTestId("state").textContent).toBe("failed");
  });

  it("removes a bare picture", () => {
    const { container } = render(<Pic src="/bare.bmp" />);
    fireEvent.error(container.querySelector("img")!);
    expect(container.querySelector("img")).toBeNull();
  });

  it("tries a new image again", () => {
    const { container, rerender, getByTestId } = render(<Pic src="/retry.bmp" />);
    fireEvent.error(container.querySelector("img")!);
    rerender(<Pic src="/b.jpg" />);
    expect(container.querySelector("img")?.getAttribute("src")).toBe("/b.jpg");
    expect(getByTestId("state").textContent).toBe("ok");
  });

  it("lays a picture that failed once out without its box when the list remounts", () => {
    const first = render(<Pic src="/remount.bmp" frame={{ className: "frame" }} />);
    fireEvent.error(first.container.querySelector("img")!);
    first.unmount();
    const { container } = render(<Pic src="/remount.bmp" frame={{ className: "frame" }} />);
    expect(container.querySelector(".frame, img")).toBeNull();
  });

  it("a reused row given another picture waits for a place again", () => {
    const { container, rerender } = render(<Pic src="/a-reuse.jpg" />);
    expect(container.querySelector("img")?.getAttribute("src")).toBe("/a-reuse.jpg");
    fireEvent.load(container.querySelector("img")!);
    const held = Array.from({ length: MAX_LIST_IMAGES }, () => takeImageSlot(() => undefined));
    rerender(<Pic src="/b-reuse.jpg" />);
    expect(container.querySelector("img")?.getAttribute("src")).toBeNull();
    act(() => held[0]!());
    expect(container.querySelector("img")?.getAttribute("src")).toBe("/b-reuse.jpg");
    held.forEach((r) => r());
  });
  it("keeps a small picture in a square thumbnail (Inbox, Digest): only shaped leads are held back", () => {
    const { container } = render(<Pic src="/thumb-55.jpg" />);
    const img = container.querySelector("img")!;
    for (const [k, v] of Object.entries({ naturalWidth: 55, naturalHeight: 55, clientWidth: 56, clientHeight: 56 })) Object.defineProperty(img, k, { value: v, configurable: true });
    fireEvent.load(img);
    expect(container.querySelector("img")).toHaveClass("object-cover");
    expect(container.querySelector("img")).not.toBeNull();
  });

  describe("a lead picture that needs more than four times its size", () => {
    // The frame is as wide as `frameW` says, in the 16:9 shape; the picture is 220 x 165 at a pixel ratio of 2.
    let frameW = 467;
    const proto = HTMLElement.prototype;
    const kept = { w: Object.getOwnPropertyDescriptor(proto, "clientWidth")!, h: Object.getOwnPropertyDescriptor(proto, "clientHeight")! };
    const dpr = Object.getOwnPropertyDescriptor(window, "devicePixelRatio");
    afterEach(() => {
      Object.defineProperty(proto, "clientWidth", kept.w);
      Object.defineProperty(proto, "clientHeight", kept.h);
      if (dpr) Object.defineProperty(window, "devicePixelRatio", dpr);
      else delete (window as { devicePixelRatio?: number }).devicePixelRatio;
    });
    function Lead({ src }: { src: string }) {
      const failure = useImageFailure(src);
      return <ListImage src={src} failure={failure} shaped className="pic" />;
    }
    function setup(src: string) {
      frameW = 467;
      Object.defineProperty(proto, "clientWidth", { configurable: true, get: () => frameW });
      Object.defineProperty(proto, "clientHeight", { configurable: true, get: () => Math.round((frameW * 9) / 16) });
      Object.defineProperty(window, "devicePixelRatio", { configurable: true, value: 2 });
      const view = render(<Lead src={src} />);
      const img = view.container.querySelector("img")!;
      for (const [k, v] of Object.entries({ naturalWidth: 220, naturalHeight: 165 })) Object.defineProperty(img, k, { value: v, configurable: true });
      fireEvent.load(img);
      return view;
    }
    it("is shown again once the frame is narrower (the window turned)", () => {
      const { container } = setup("/lead-turn.jpg");
      expect(container.querySelector("img")).toBeNull(); // 467 px at 2x needs 4.2 times: too small
      frameW = 300; // 2.7 times: shown at its own size
      act(() => {
        window.dispatchEvent(new Event("resize"));
      });
      expect(container.querySelector("img")).not.toBeNull();
    });
    it("a remounted row at the same frame size draws no frame for a picture it found too small", () => {
      const first = setup("/lead-remount.jpg");
      expect(first.container.querySelector("img")).toBeNull();
      first.unmount();
      const { container } = render(<Lead src="/lead-remount.jpg" />);
      expect(container.querySelector("img")).toBeNull(); // no frame at the first render, so a restored scroll position holds
    });
    it("a remounted row measures again when the pixel ratio is not the one the verdict was measured at", () => {
      const first = setup("/lead-ratio.jpg");
      expect(first.container.querySelector("img")).toBeNull();
      first.unmount();
      Object.defineProperty(window, "devicePixelRatio", { configurable: true, value: 1 });
      const { container } = render(<Lead src="/lead-ratio.jpg" />);
      expect(container.querySelector("img")).not.toBeNull();
    });
    it("forgets the verdict when the pixel ratio changes without a resize", () => {
      let onRatio: (() => void) | undefined;
      const kept = window.matchMedia;
      window.matchMedia = ((q: string) => ({
        matches: false,
        media: q,
        addEventListener: (_: string, f: () => void) => (onRatio = f),
        removeEventListener: () => undefined,
      })) as unknown as typeof window.matchMedia;
      try {
        const { container } = setup("/lead-dppx.jpg");
        expect(container.querySelector("img")).toBeNull();
        Object.defineProperty(window, "devicePixelRatio", { configurable: true, value: 1 }); // moved to a 1x screen, no resize
        act(() => onRatio?.());
        expect(container.querySelector("img")).not.toBeNull();
      } finally {
        window.matchMedia = kept;
      }
    });
    it("is shown in another layout's narrower frame, not hidden for the rest of the page", () => {
      const first = setup("/lead-layout.jpg");
      expect(first.container.querySelector("img")).toBeNull();
      first.unmount();
      frameW = 300;
      const { container } = render(<Lead src="/lead-layout.jpg" />);
      const img = container.querySelector("img")!;
      expect(img).not.toBeNull();
      for (const [k, v] of Object.entries({ naturalWidth: 220, naturalHeight: 165 })) Object.defineProperty(img, k, { value: v, configurable: true });
      fireEvent.load(img);
      expect(container.querySelector("img")).not.toBeNull();
    });
  });

  describe("a too-small verdict belongs to the frame it was taken in", () => {
    const proto = HTMLElement.prototype;
    const kept = { w: Object.getOwnPropertyDescriptor(proto, "clientWidth")!, h: Object.getOwnPropertyDescriptor(proto, "clientHeight")! };
    const dpr = Object.getOwnPropertyDescriptor(window, "devicePixelRatio");
    // A frame whose picture has the class "narrow" is 300 px wide, any other 467 px (a 220 x 165 picture at 2x is too small only in the wide one).
    const widthOf = (el: HTMLElement) => (el.classList.contains("narrow") ? 300 : 467);
    afterEach(() => {
      Object.defineProperty(proto, "clientWidth", kept.w);
      Object.defineProperty(proto, "clientHeight", kept.h);
      if (dpr) Object.defineProperty(window, "devicePixelRatio", dpr);
      else delete (window as { devicePixelRatio?: number }).devicePixelRatio;
    });
    function Slot({ src, frame, narrow, name }: { src: string; frame: string; narrow?: boolean; name: string }) {
      const failure = useImageFailure(src, frame);
      return (
        <div data-slot={name}>
          <ListImage src={src} failure={failure} shaped className={narrow ? "pic narrow" : "pic"} />
          <button type="button" onClick={failure.onFrameChange}>
            measure {name}
          </button>
        </div>
      );
    }
    function setup() {
      Object.defineProperty(proto, "clientWidth", { configurable: true, get: function (this: HTMLElement) { return widthOf(this); } });
      Object.defineProperty(proto, "clientHeight", { configurable: true, get: function (this: HTMLElement) { return Math.round((widthOf(this) * 9) / 16); } });
      Object.defineProperty(window, "devicePixelRatio", { configurable: true, value: 2 });
    }
    const load = (img: HTMLImageElement) => {
      for (const [k, v] of Object.entries({ naturalWidth: 220, naturalHeight: 165 })) Object.defineProperty(img, k, { value: v, configurable: true });
      fireEvent.load(img);
    };
    const imgIn = (c: HTMLElement, name: string) => c.querySelector(`[data-slot="${name}"] img`) as HTMLImageElement | null;

    it("two slots sharing an address: the lead too small does not hide the photo that fits", () => {
      setup();
      const view = (
        <>
          <Slot src="/shared-a.jpg" frame="lead" name="lead" />
          <Slot src="/shared-a.jpg" frame="photo" narrow name="photo" />
        </>
      );
      const { container, rerender } = render(view);
      load(imgIn(container, "lead")!);
      load(imgIn(container, "photo")!);
      expect(imgIn(container, "lead")).toBeNull();
      expect(imgIn(container, "photo")).not.toBeNull();
      rerender(view); // another render, as a selection makes
      expect(imgIn(container, "photo")).not.toBeNull();
      expect(imgIn(container, "lead")).toBeNull();
    });

    it("the photo slot keeps its picture when it remounts after the lead found the address too small", () => {
      setup();
      const lead = render(<Slot src="/shared-b.jpg" frame="lead" name="lead" />);
      load(imgIn(lead.container, "lead")!);
      expect(imgIn(lead.container, "lead")).toBeNull();
      const photo = render(<Slot src="/shared-b.jpg" frame="photo" narrow name="photo" />);
      expect(imgIn(photo.container, "photo")).not.toBeNull();
      photo.unmount();
      const again = render(<Slot src="/shared-b.jpg" frame="photo" narrow name="photo" />);
      expect(imgIn(again.container, "photo")).not.toBeNull();
    });

    it("a remounted row with a kept verdict draws no frame when another row with the address measures again", () => {
      setup();
      // Both rows sit in one parent, so the one that measures again and the one that remounted are drawn in the same pass.
      function Pair({ showB }: { showB: boolean }) {
        const [, bump] = useState(0);
        const a = useImageFailure("/shared-c.jpg", "lead");
        return (
          <>
            <div data-slot="a">
              <ListImage src="/shared-c.jpg" failure={a} shaped className="pic" />
              <button
                type="button"
                onClick={() => {
                  a.onFrameChange();
                  bump((n) => n + 1);
                }}
              >
                measure a
              </button>
            </div>
            {showB ? <Slot src="/shared-c.jpg" frame="co-lead" name="b" /> : null}
          </>
        );
      }
      const view = render(<Pair showB />);
      const first = [imgIn(view.container, "a"), imgIn(view.container, "b")];
      first.forEach((img) => img && load(img)); // both frames are wide: the picture is too small in each
      view.rerender(<Pair showB={false} />);
      view.rerender(<Pair showB />);
      expect(imgIn(view.container, "b")).toBeNull(); // its verdict is kept
      const seen = new MutationObserver(() => undefined); // a picture drawn even for a moment is a frame flashed
      seen.observe(view.container, { childList: true, subtree: true });
      act(() => {
        fireEvent.click(view.getByText("measure a")); // the other row measures again: only its own frame's verdict goes
      });
      const added = seen
        .takeRecords()
        .filter((r) => (r.target as Element).closest('[data-slot="b"]'))
        .flatMap((r) => [...r.addedNodes])
        .filter((n) => n instanceof Element && n.matches("img"));
      seen.disconnect();
      expect(added).toHaveLength(0);
      expect(imgIn(view.container, "b")).toBeNull();
    });
  });
});
