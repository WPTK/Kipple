import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { TitleRow } from "./TitleRow";

const press = { onPress: () => {}, describedBy: "hint", tip: "Go to the top of the list" };
const has = (el: Element, cls: string) => el.className.split(/\s+/).includes(cls);

// jsdom lays nothing out: the classes are the layout. The header's row starts with 0.5rem of padding (`pt-2`; a short
// screen's `pt-1`), and the title's target sits under it.
describe("the title row's status (\"3 new\")", () => {
  it("stands on the title's start edge, 4 px under the header's top, with the title kept clear under it", () => {
    render(<TitleRow title="Unread" press={press} status={{ id: "s", text: "3 new" }} />);
    const status = screen.getByRole("status");
    const target = status.parentElement!;
    expect(has(target, "relative")).toBe(true);
    // Start edge, not the end of the title's share.
    expect(has(status, "left-0")).toBe(true);
    expect(has(status, "right-0")).toBe(false);
    // Its 0.75rem line from 4 px (0.5rem of row padding less 0.25rem) to 16 px; the title starts at 16 px or lower, from
    // the top of its target, so a title of two lines leaves it room too and a title of one stays where it was.
    expect(has(status, "-top-1")).toBe(true);
    expect(has(status, "leading-3")).toBe(true);
    expect(has(target, "pt-2")).toBe(true);
    expect(has(target, "items-start")).toBe(true);
    // The pad that covers what is behind its text is on the far side, so its text lines up with the title's.
    expect(has(status, "pl-1")).toBe(false);
  });

  it("does the same on a short screen, whose row has 0.25rem of padding", () => {
    render(<TitleRow title="Unread" press={press} status={{ id: "s", text: "3 new", short: true }} />);
    const status = screen.getByRole("status");
    const target = status.parentElement!;
    expect(has(status, "top-0")).toBe(true);
    expect(has(target, "pt-3")).toBe(true);
    expect(has(target, "items-start")).toBe(true);
  });

  it("takes the same room with no text as with one", () => {
    const { rerender } = render(<TitleRow title="Unread" press={press} status={{ id: "s", text: "" }} />);
    const target = screen.getByRole("status").parentElement!;
    const empty = target.className;
    rerender(<TitleRow title="Unread" press={press} status={{ id: "s", text: "3 new" }} />);
    expect(target.className).toBe(empty);
    expect(has(screen.getByRole("status"), "absolute")).toBe(true);
  });
});
