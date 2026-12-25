import { render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TitleRow } from "./TitleRow";

const press = { onPress: () => {}, describedBy: "hint", tip: "Go to the top of the list" };
const has = (el: Element, cls: string) => el.className.split(/\s+/).includes(cls);

// jsdom lays nothing out: the classes are the layout. The header's row starts with 0.75rem of padding with a status (`pt-3`; a short
// screen's `pt-2`, from the caller), 0.5rem without, and the title's target sits under it.
describe("the title row's status (\"3 new\")", () => {
  it("stands on the title's start edge, 8 px under the header's top, with the title kept clear under it", () => {
    render(<TitleRow title="Unread" press={press} status={{ id: "s", text: "3 new" }} />);
    const status = screen.getByRole("status");
    const target = status.parentElement!;
    expect(has(target, "relative")).toBe(true);
    // Start edge, not the end of the title's share.
    expect(has(status, "left-0")).toBe(true);
    expect(has(status, "right-0")).toBe(false);
    // Its 0.75rem line from 8 px (0.75rem of row padding less 0.25rem) to 20 px. The title is centred in its target but
    // starts at least 0.5rem down it (20 px under the row's top), so a title of two lines grows the row instead of meeting
    // the status, and a title of one stays where it was.
    expect(has(status, "-top-1")).toBe(true);
    expect(has(target.parentElement!, "pt-3")).toBe(true);
    expect(has(status, "leading-3")).toBe(true);
    expect(has(target, "flex-col")).toBe(true);
    expect(has(target, "before:flex-1")).toBe(true);
    expect(has(target, "after:flex-1")).toBe(true);
    expect(has(target, "before:min-h-2")).toBe(true);
    // With Large targets the title button keeps its text's height: the target is what is pressed.
    expect(has(screen.getByRole("button"), "min-h-0!")).toBe(true);
    // The pad that covers what is behind its text is on the far side, so its text lines up with the title's.
    expect(has(status, "pl-1")).toBe(false);
  });

  it("does the same on a short screen, whose row has 0.5rem of padding from the caller", () => {
    render(<TitleRow title="Unread" press={press} status={{ id: "s", text: "3 new", short: true }} />);
    const status = screen.getByRole("status");
    const target = status.parentElement!;
    expect(has(status, "top-0")).toBe(true);
    expect(has(target, "before:min-h-3")).toBe(true);
  });

  it("takes the same room with no text as with one", () => {
    const { rerender } = render(<TitleRow title="Unread" press={press} status={{ id: "s", text: "" }} />);
    const target = screen.getByRole("status").parentElement!;
    const empty = target.className;
    rerender(<TitleRow title="Unread" press={press} status={{ id: "s", text: "3 new" }} />);
    expect(target.className).toBe(empty);
    expect(has(screen.getByRole("status"), "absolute")).toBe(true);
  });

  it("with a path line, shares the path's line, ahead of the path, and adds no room above the title", () => {
    const before = <span data-testid="path">News</span>;
    const { rerender } = render(<TitleRow title="Local" press={press} before={before} status={{ id: "s", text: "", short: true }} />);
    const status = screen.getByRole("status");
    const target = status.parentElement!;
    // The path line is the room above the title: no spacer, so the row is as tall as one without a path.
    expect(has(target, "flex-col")).toBe(false);
    expect(has(target, "items-center")).toBe(true);
    expect(target.className).not.toMatch(/before:min-h/);
    // What comes after the title lines up with the title, not the path.
    expect(has(target.firstElementChild!, "items-baseline-last")).toBe(true);
    // On the path's line (16 px, its text 2 px down), on the start edge.
    expect(has(status, "top-0.5")).toBe(true);
    expect(has(status, "left-0")).toBe(true);
    // The path starts after an unseen copy of the count, so the count never covers it.
    rerender(<TitleRow title="Local" press={press} before={before} status={{ id: "s", text: "3 new", short: true }} />);
    expect(screen.getByRole("status")).toBe(status);
    const line = screen.getByTestId("path").parentElement!.parentElement!;
    const room = line.firstElementChild!;
    expect(room.getAttribute("aria-hidden")).toBe("true");
    expect(room.textContent).toBe("3 new");
    expect(has(room, "invisible")).toBe(true);
    // The unseen copy is not part of the heading's name.
    expect(screen.getByRole("heading").textContent).toContain("3 new");
    expect(screen.getByRole("heading", { name: /Local/ }).getAttribute("aria-label")).toBeNull();
    expect(screen.queryByRole("heading", { name: /3 new/ })).toBeNull();
  });
});

describe("the title row's controls", () => {
  afterEach(() => vi.restoreAllMocks());
  /** A title laid out `room` px wide on one line, whose longest word is `word` px. */
  const laidOut = (room: number, word: number) => {
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(28);
    vi.spyOn(Element.prototype, "scrollHeight", "get").mockReturnValue(28);
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(room);
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function (this: HTMLElement) {
      return has(this, "w-min") ? word : room;
    });
  };
  const controls = () => screen.getByRole("button", { name: "Sort" }).parentElement!;

  it("stand beside a title whose words fit", () => {
    laidOut(80, 80);
    render(<TitleRow title="Unread"><button>Sort</button></TitleRow>);
    expect(has(controls(), "w-full")).toBe(false);
  });

  it("take a row of their own when a word of the title would break beside them", () => {
    laidOut(78, 81);
    render(<TitleRow title="Unread"><button>Sort</button></TitleRow>);
    expect(has(controls(), "w-full")).toBe(true);
  });

  it("stand 8 px clear of what ends the title's share", () => {
    render(<TitleRow title="Unread" after={<span>20</span>} middle={<button>All</button>}><button>Sort</button></TitleRow>);
    expect(has(screen.getByText("20").parentElement!, "pr-1.5")).toBe(true);
  });
});
