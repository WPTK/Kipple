import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { LiveRegion, Toasts, clearToasts, toast, toastTop } from "@/shell/toasts";
import { Modal } from "./kit";

function Page({ one, two, onOneChange = () => {} }: { one: boolean; two?: boolean; onOneChange?: (o: boolean) => void }) {
  return (
    <>
      <Toasts />
      <LiveRegion />
      <Modal open={one} onOpenChange={onOneChange} title="One" footer={<button type="button">Done</button>}>
        <button type="button">Copy</button>
        <Modal open={!!two} onOpenChange={() => {}} title="Two">
          <button type="button">Yes</button>
        </Modal>
      </Modal>
    </>
  );
}

const region = () => screen.getByTestId("toast-region");
const dialog = (name: string) => screen.getByRole("dialog", { name, hidden: true });

beforeEach(() => clearToasts());
afterEach(() => clearToasts());

describe("a message sent while a dialog is open", () => {
  it("is shown in the dialog, takes no focus and is said once", async () => {
    render(<Page one />);
    const copy = screen.getByRole("button", { name: "Copy" });
    copy.focus();
    act(() => void toast("Copied"));
    expect(within(dialog("One")).getByText("Copied")).toBeInTheDocument();
    expect(within(region()).queryByText("Copied")).toBeNull();
    expect(copy).toHaveFocus();
    expect(screen.getAllByRole("status", { hidden: true }).filter((s) => s.textContent?.includes("Copied"))).toHaveLength(1);
    // The page behind keeps no room for a message it does not show.
    expect(toastTop.get()).toBeNull();
    // Part of the dialog's own order: after the footer, and Tab goes round without leaving it.
    const user = userEvent.setup();
    await user.tab();
    await user.tab();
    expect(within(dialog("One")).getByRole("button", { name: "Dismiss" })).toHaveFocus();
    await user.tab();
    expect(copy).toHaveFocus();
  });

  it("can be answered or dismissed without closing the dialog", async () => {
    const close = vi.fn();
    const undo = vi.fn();
    render(<Page one onOneChange={close} />);
    const user = userEvent.setup();
    act(() => void toast("Moved", "info", { label: "Undo", run: undo }));
    await user.click(screen.getByRole("button", { name: "Undo" }));
    expect(undo).toHaveBeenCalledTimes(1);
    act(() => void toast("Couldn't save", "error"));
    await user.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByText("Couldn't save", { selector: "[data-kind] *" })).toBeNull();
    expect(close).not.toHaveBeenCalled();
    // The focus the button had stays in the dialog.
    expect(dialog("One")).toHaveFocus();
  });

  it("goes to what is under the dialog when the dialog closes, one layer at a time", () => {
    const { rerender } = render(<Page one two />);
    act(() => void toast("Saved"));
    expect(within(dialog("Two")).getByText("Saved")).toBeInTheDocument();
    rerender(<Page one />);
    expect(within(dialog("One")).getByText("Saved")).toBeInTheDocument();
    rerender(<Page one={false} />);
    expect(within(region()).getByText("Saved")).toBeInTheDocument();
  });
});

describe("a message from before the dialog", () => {
  it("stays with the page, under the dimmed layer", () => {
    const { rerender } = render(<Page one={false} />);
    act(() => void toast("Marked read"));
    expect(region().className).toMatch(/(^| )z-50( |$)/);
    rerender(<Page one />);
    expect(within(region()).getByText("Marked read")).toBeInTheDocument();
    expect(within(dialog("One")).queryByText("Marked read")).toBeNull();
    expect(region().className).toMatch(/(^| )z-30( |$)/);
  });
});
