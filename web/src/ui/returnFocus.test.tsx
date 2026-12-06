import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { trackLastInput } from "@/lib/lastInput";
import { Modal } from "./kit";

// A Modal is opened by state, not by a Dialog.Trigger, so Radix has no trigger to give focus back to on close.
function Host() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button onClick={() => setOpen(true)}>Open it</button>
      <Modal open={open} onOpenChange={setOpen} title="A dialog" footer={<button onClick={() => setOpen(false)}>Done</button>}>
        <input aria-label="Name" />
      </Modal>
    </>
  );
}

describe("Modal", () => {
  afterEach(() => void vi.restoreAllMocks());

  it("asks for a ring on that control after Escape and for none after a click (#971)", async () => {
    const asked: [Element, boolean | undefined][] = [];
    const real = HTMLElement.prototype.focus;
    // jsdom's focus() reads no options; a browser that takes focusVisible reads it as it converts them.
    vi.spyOn(HTMLElement.prototype, "focus").mockImplementation(function (this: HTMLElement, options?: FocusOptions) {
      asked.push([this, (options as { focusVisible?: boolean } | undefined)?.focusVisible]);
      real.call(this, options);
    });
    const stop = trackLastInput();
    const user = userEvent.setup();
    render(<Host />);
    const opener = screen.getByRole("button", { name: "Open it" });
    const closedWith = async (close: () => Promise<void>) => {
      opener.focus();
      await user.keyboard("{Enter}");
      await screen.findByRole("dialog");
      asked.length = 0;
      await close();
      await waitFor(() => expect(opener).toHaveFocus());
      return asked.filter(([el]) => el === opener).at(-1)?.[1];
    };
    expect(await closedWith(() => user.keyboard("{Escape}"))).toBe(true);
    expect(await closedWith(() => user.click(screen.getByRole("button", { name: "Done" })))).toBe(false);
    stop();
  });

  it("gives focus back to the control that opened it when Escape closes it", async () => {
    const user = userEvent.setup();
    render(<Host />);
    const opener = screen.getByRole("button", { name: "Open it" });
    opener.focus();
    await user.keyboard("{Enter}");
    expect(await screen.findByRole("dialog")).toBeInTheDocument();
    expect(opener).not.toHaveFocus();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await waitFor(() => expect(opener).toHaveFocus());
  });
});
