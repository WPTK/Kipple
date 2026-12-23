import { useState } from "react";
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { Button, buttonVariants } from "./button";

describe("buttonVariants", () => {
  it("never puts danger text on the selection fill: it is under 4.5:1 in six schemes", () => {
    const danger = buttonVariants({ variant: "danger" });
    expect(danger).toContain("text-danger");
    expect(danger).not.toContain("bg-selection");
  });
});

describe("a button that turns off", () => {
  function Saver({ press }: { press: () => void }) {
    const [busy, setBusy] = useState(false);
    return (
      <>
        <Button
          disabled={busy}
          onClick={() => {
            press();
            setBusy(true);
          }}
        >
          Save
        </Button>
        <Button disabled={busy}>Cancel</Button>
        <button type="button" onClick={() => setBusy(false)}>
          Done
        </button>
      </>
    );
  }

  it("keeps the keyboard's focus while it is off, does nothing when pressed, and is on again afterwards", async () => {
    const press = vi.fn();
    const user = userEvent.setup();
    render(<Saver press={press} />);
    const save = screen.getByRole("button", { name: "Save" });
    save.focus();
    await user.keyboard("{Enter}");
    expect(save).toHaveFocus();
    expect(save).toHaveAttribute("aria-disabled", "true");
    expect(save).toBeEnabled(); // not the native attribute, which drops the focus in a browser
    expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled();
    await user.keyboard("{Enter} ");
    expect(press).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole("button", { name: "Done" }));
    expect(save).not.toHaveAttribute("aria-disabled");
    save.focus();
    await user.keyboard("{Enter}");
    expect(press).toHaveBeenCalledTimes(2);
  });

  it("is off for the browser too once the focus has left it", async () => {
    const user = userEvent.setup();
    render(<Saver press={() => undefined} />);
    const save = screen.getByRole("button", { name: "Save" });
    await user.click(save);
    expect(save).toBeEnabled();
    act(() => save.blur());
    expect(save).toBeDisabled();
    expect(save).not.toHaveAttribute("aria-disabled");
  });
});
