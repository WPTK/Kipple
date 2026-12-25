import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState, type ReactNode } from "react";
import { beforeEach, describe, expect, it } from "vitest";
import { Toasts, clearToasts, toast } from "@/shell/toasts";
import { handFocusOn } from "./handFocusOn";

/** A row whose button takes it away, with the list too when `all`. */
function List({ all = false, children }: { all?: boolean; children?: ReactNode }) {
  const [gone, setGone] = useState(false);
  return (
    <div tabIndex={-1} data-testid="around">
      {gone && all ? null : (
        <ul tabIndex={-1} aria-label="Rows">
          {gone ? null : (
            <li ref={handFocusOn}>
              <button onClick={() => setGone(true)}>Delete it</button>
            </li>
          )}
          <li>{children}</li>
        </ul>
      )}
    </div>
  );
}

describe("what goes away hands the focus on", () => {
  beforeEach(() => clearToasts());

  it("to the list around it", async () => {
    render(<List />);
    await userEvent.click(screen.getByRole("button", { name: "Delete it" }));
    expect(screen.queryByRole("button", { name: "Delete it" })).toBeNull();
    expect(screen.getByRole("list", { name: "Rows" })).toHaveFocus();
  });

  it("to what is around the list, when the list goes with it", async () => {
    render(<List all />);
    await userEvent.click(screen.getByRole("button", { name: "Delete it" }));
    expect(screen.getByTestId("around")).toHaveFocus();
  });

  it("and leaves the focus alone when it is elsewhere", async () => {
    const { rerender } = render(<><button>Other</button><p ref={handFocusOn} /></>);
    screen.getByRole("button", { name: "Other" }).focus();
    rerender(<><button>Other</button></>);
    await act(async () => {});
    expect(screen.getByRole("button", { name: "Other" })).toHaveFocus();
  });

  for (const press of ["Undo", "Dismiss"]) {
    it(`a message answered with ${press} gives it to the list on screen, and to the heading of a screen with none`, async () => {
      const page = (list: boolean) => (
        <>
          <main tabIndex={-1}>
            <h1 tabIndex={-1} data-route-heading>
              Unread
            </h1>
            {list ? <div tabIndex={-1} data-list-scroller data-testid="list" /> : null}
          </main>
          <Toasts />
        </>
      );
      const { rerender } = render(page(true));
      const answer = async () => {
        act(() => void toast("Moved", "info", { label: "Undo", run: () => {} }));
        await userEvent.click(screen.getByRole("button", { name: press }));
        expect(screen.queryByRole("button", { name: press })).toBeNull();
      };
      await answer();
      expect(screen.getByTestId("list")).toHaveFocus();
      rerender(page(false));
      await answer();
      expect(screen.getByRole("heading", { name: "Unread" })).toHaveFocus();
    });
  }
});
