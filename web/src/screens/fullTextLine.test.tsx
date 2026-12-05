import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { FullTextLine } from "./FullTextLine";

const line = () => screen.getByTestId("full-text-line");
const button = () => screen.getByRole("button");

describe("the line under the byline", () => {
  it("names the text on screen and offers the other", async () => {
    const onSwitch = vi.fn();
    const { rerender, container } = render(<FullTextLine page={false} busy={false} onSwitch={onSwitch} />);
    expect(line()).toHaveTextContent("Feed text·Show web page");
    await userEvent.setup().click(screen.getByRole("button", { name: "Show web page" }));
    expect(onSwitch).toHaveBeenCalledTimes(1);
    rerender(<FullTextLine page busy={false} onSwitch={onSwitch} />);
    expect(line()).toHaveTextContent("Web page text·Show feed text");
    expect(await axe(container)).toHaveNoViolations();
  });

  it("says the page is on its way, politely, on the same button, which stays focused and does nothing", async () => {
    const onSwitch = vi.fn();
    const { rerender } = render(<FullTextLine page={false} busy={false} onSwitch={onSwitch} />);
    const user = userEvent.setup();
    const before = button();
    before.focus();
    expect(screen.getByRole("status")).toHaveTextContent("");
    rerender(<FullTextLine page={false} busy onSwitch={onSwitch} />);
    expect(screen.getByRole("status")).toHaveTextContent("Getting the web page…");
    expect(button()).toBe(before);
    expect(before).toHaveFocus();
    expect(before).toHaveAttribute("aria-disabled", "true");
    expect(line()).not.toHaveTextContent("Feed text");
    await user.keyboard("{Enter}");
    expect(onSwitch).not.toHaveBeenCalled();
    rerender(<FullTextLine page busy={false} onSwitch={onSwitch} />);
    expect(button()).toBe(before);
    expect(before).toHaveFocus();
    expect(screen.getByRole("status")).toHaveTextContent("");
  });
});
