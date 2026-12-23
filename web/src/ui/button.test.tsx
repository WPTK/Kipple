import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Button, buttonVariants } from "./button";

describe("buttonVariants", () => {
  it("never puts danger text on the selection fill: it is under 4.5:1 in six schemes", () => {
    const danger = buttonVariants({ variant: "danger" });
    expect(danger).toContain("text-danger");
    expect(danger).not.toContain("bg-selection");
  });
});

describe("a button that turns off", () => {
  /** Turns itself off when it is pressed, as a Save does while its request is under way. */
  function Once({ onRun, type }: { onRun?: () => void; type?: "submit" }) {
    const [off, setOff] = useState(false);
    const run = () => {
      onRun?.();
      setOff(true);
    };
    return (
      <form
        onSubmit={(e) => {
          e.preventDefault();
          run();
        }}
      >
        <Button type={type} disabled={off} onClick={type ? undefined : run}>
          Save
        </Button>
        <Button>Next</Button>
      </form>
    );
  }

  it("keeps the focus it has, does nothing, and is out of the way once focus moves on", async () => {
    const ran = vi.fn();
    render(<Once onRun={ran} />);
    const user = userEvent.setup();
    const save = screen.getByRole("button", { name: "Save" });
    await user.tab();
    await user.keyboard("{Enter}");
    expect(save).toHaveFocus();
    expect(save).not.toHaveAttribute("disabled");
    expect(save).toHaveAttribute("aria-disabled", "true");
    await user.keyboard("{Enter}");
    expect(ran).toHaveBeenCalledTimes(1);
    await user.tab();
    expect(screen.getByRole("button", { name: "Next" })).toHaveFocus();
    expect(save).toBeDisabled();
  });

  it("keeps the focus while the window is in the background", async () => {
    render(<Once />);
    const save = screen.getByRole("button", { name: "Save" });
    await userEvent.setup().click(save);
    // The window's own blur: the element hears it, and stays the page's focused element.
    fireEvent.blur(save);
    expect(save).not.toHaveAttribute("disabled");
  });

  it("works again once it is turned back on, with the focus where it was", async () => {
    const ran = vi.fn();
    const button = (off: boolean) => (
      <Button disabled={off} onClick={ran}>
        Save
      </Button>
    );
    const { rerender } = render(button(false));
    const user = userEvent.setup();
    await user.tab();
    rerender(button(true));
    await user.keyboard("{Enter}");
    expect(ran).not.toHaveBeenCalled();
    rerender(button(false));
    const save = screen.getByRole("button", { name: "Save" });
    expect(save).toHaveFocus();
    expect(save).not.toHaveAttribute("aria-disabled");
    await user.keyboard("{Enter}");
    expect(ran).toHaveBeenCalledTimes(1);
  });

  it("acts once for a held Enter, however soon it is on again", async () => {
    const sent = vi.fn();
    function Refresh() {
      const [busy, setBusy] = useState(false);
      return (
        <Button
          disabled={busy}
          onClick={() => {
            sent();
            setBusy(true);
            setTimeout(() => setBusy(false), 5);
          }}
        >
          Refresh now
        </Button>
      );
    }
    render(<Refresh />);
    const user = userEvent.setup({ delay: 20 });
    await user.tab();
    await user.keyboard("{Enter>8/}");
    expect(sent).toHaveBeenCalledTimes(1);
    await user.keyboard("{Enter}"); // let go and pressed again
    expect(sent).toHaveBeenCalledTimes(2);
  });

  it("repeats for a held Enter while it stays on, as Move down and Next article do", async () => {
    const moved = vi.fn();
    const heard = vi.fn();
    render(
      <Button onClick={moved} onKeyDown={heard}>
        Move down
      </Button>,
    );
    const user = userEvent.setup();
    await user.tab();
    await user.keyboard("{Enter>5/}");
    expect(moved).toHaveBeenCalledTimes(5);
    expect(heard).toHaveBeenCalledTimes(5);
  });

  it("does not send its form again", async () => {
    const ran = vi.fn();
    render(<Once type="submit" onRun={ran} />);
    const user = userEvent.setup();
    await user.tab();
    await user.keyboard("{Enter}");
    await user.keyboard("{Enter}");
    expect(ran).toHaveBeenCalledTimes(1);
  });
});
