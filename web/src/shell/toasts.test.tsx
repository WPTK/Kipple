import { act, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import { resetUndo } from "@/lib/undo";
import { LiveRegion, clearToasts, toast } from "./toasts";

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
