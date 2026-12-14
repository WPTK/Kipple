import { act, render, screen } from "@testing-library/react";
import { SHORT_QUERY } from "@/lib/useMedia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetUndo } from "@/lib/undo";
import { INFO_MS, LiveRegion, Toasts, clearToasts, dismissToast, progressToast, toast } from "./toasts";

beforeEach(() => {
  clearToasts();
  resetUndo();
});

describe("what a toast says aloud", () => {
  it("names the actions it offers after the message", () => {
    render(<LiveRegion />);
    act(() => void toast("This feed now opens on the web page.", "info", { label: "Undo", run: () => {} }, undefined, { label: "Just this article", run: () => {} }));
    expect(screen.getByTestId("live-region")).toHaveTextContent("This feed now opens on the web page. Undo. Just this article");
  });

  it("names the action of an error too", () => {
    render(<LiveRegion />);
    act(() => void toast("Couldn't save", "error", { label: "Try again", run: () => {} }));
    expect(screen.getByTestId("alert-region")).toHaveTextContent("Couldn't save. Try again");
  });

  it("says a message with no action as it is", () => {
    render(<LiveRegion />);
    act(() => void toast("Saved"));
    expect(screen.getByTestId("live-region").textContent?.replace("​", "")).toBe("Saved");
  });
});

describe("how a toast lays out its actions", () => {
  it("puts two actions together on a row of their own under the message, the Dismiss button beside the message", () => {
    render(<Toasts />);
    act(() => void toast("This feed now opens on the web page.", "info", { label: "Undo", run: () => {} }, undefined, { label: "Just this article", run: () => {} }));
    const undo = screen.getByRole("button", { name: "Undo" });
    const just = screen.getByRole("button", { name: "Just this article" });
    const dismiss = screen.getByRole("button", { name: "Dismiss" });
    const actions = undo.parentElement!;
    // jsdom lays nothing out: the grid's classes are the layout. Row 1: the message and Dismiss; row 2: both actions.
    expect(just.parentElement).toBe(actions);
    expect(actions.className).toMatch(/(^| )row-start-2( |$)/);
    expect(actions.className).toMatch(/(^| )col-start-1( |$)/);
    expect(actions.className).toMatch(/(^| )justify-start( |$)/);
    // At least 8 px between them, and each 44 px tall (`hit`).
    expect(actions.className).toMatch(/(^| )gap-2( |$)/);
    expect(undo.className).toMatch(/(^| )hit( |$)/);
    expect(just.className).toMatch(/(^| )hit( |$)/);
    expect(dismiss.parentElement).not.toBe(actions);
    expect(dismiss.className).toMatch(/(^| )row-start-1( |$)/);
    // Dismiss spans both rows, so its 44 px do not make the message's row taller than its text: the actions follow the
    // text by the card's small row gap.
    expect(dismiss.className).toMatch(/(^| )row-span-2( |$)/);
    expect(actions.parentElement!.className).toMatch(/(^| )gap-y-1( |$)/);
    const message = screen.getByText("This feed now opens on the web page.");
    expect(message.closest(".row-start-1")).not.toBeNull();
    // The tab order is unchanged: the actions, then Dismiss.
    expect(undo.compareDocumentPosition(dismiss) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("on a short screen keeps both actions on one row with the message, as wide as the window", () => {
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === SHORT_QUERY, media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
    try {
      render(<Toasts />);
      act(() => void toast("This feed now opens on the web page.", "info", { label: "Undo", run: () => {} }, undefined, { label: "Just this article", run: () => {} }));
      const undo = screen.getByRole("button", { name: "Undo" });
      const just = screen.getByRole("button", { name: "Just this article" });
      const dismiss = screen.getByRole("button", { name: "Dismiss" });
      const card = undo.parentElement!;
      expect(just.parentElement).toBe(card);
      expect(dismiss.parentElement).toBe(card);
      expect(card.className).toMatch(/(^| )flex( |$)/);
      expect(card.className).not.toMatch(/(^| )grid( |$)/);
      expect(card.className).toMatch(/(^| )max-w-full( |$)/);
      expect(undo.compareDocumentPosition(just) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(just.compareDocumentPosition(dismiss) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("keeps one action beside the message", () => {
    render(<Toasts />);
    act(() => void toast("4 articles marked read", "info", { label: "Undo", run: () => {} }));
    const undo = screen.getByRole("button", { name: "Undo" });
    const card = undo.parentElement!;
    expect(card).toBe(screen.getByRole("button", { name: "Dismiss" }).parentElement);
    expect(card.className).toMatch(/(^| )flex( |$)/);
    expect(card.className).not.toMatch(/(^| )flex-wrap( |$)/);
  });
});

describe("a toast for work under way", () => {
  afterEach(() => vi.useRealTimers());

  it("stays past the info toast's time until its caller dismisses it", () => {
    vi.useFakeTimers();
    render(<Toasts />);
    let id = 0;
    act(() => void (id = progressToast("Refreshing Alpha…")));
    act(() => void vi.advanceTimersByTime(INFO_MS * 3));
    expect(screen.getByText("Refreshing Alpha…")).toBeInTheDocument();
    act(() => dismissToast(id));
    expect(screen.queryByText("Refreshing Alpha…")).toBeNull();
  });
});

describe("the room a toast takes", () => {
  it("is published as --toast-h while a toast is up and 0 when none is", () => {
    render(<Toasts />);
    expect(document.documentElement.style.getPropertyValue("--toast-h")).toBe("0px");
    act(() => void toast("This feed now opens on the web page.", "info"));
    expect(document.documentElement.style.getPropertyValue("--toast-h")).toBe(`${window.innerHeight}px`);
    act(() => clearToasts());
    expect(document.documentElement.style.getPropertyValue("--toast-h")).toBe("0px");
  });
});
