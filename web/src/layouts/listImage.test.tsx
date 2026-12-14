import { describe, expect, it } from "vitest";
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
  it("gives its loading place back at once when it stops drawing its picture", () => {
    const a = render(<Pic src="/gone-slot.jpg" />);
    const b = render(<Pic src="/gone-slot.jpg" />);
    expect(a.container.querySelector("img")?.getAttribute("src")).toBe("/gone-slot.jpg"); // both hold a place, loading
    fireEvent.error(b.container.querySelector("img")!); // the address fails in the other row; this one is not told yet
    const held = Array.from({ length: MAX_LIST_IMAGES - 1 }, () => takeImageSlot(() => undefined));
    let granted = false;
    const ask = takeImageSlot(() => (granted = true));
    expect(granted).toBe(false); // this row's place is still held
    a.rerender(<Pic src="/gone-slot.jpg" />); // it re-renders, and finds the picture gone
    expect(a.container.querySelector("img")).toBeNull();
    expect(granted).toBe(true); // given back now, not after SLOT_HOLD_MS
    ask();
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
  // A lead picture in a shaped frame (fit, too small, frame and pixel-ratio changes) is tested through the layouts that
  // draw one: pictureFit.test.tsx.
});
