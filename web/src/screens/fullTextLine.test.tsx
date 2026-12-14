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
    const { rerender, container } = render(<FullTextLine id="1" page={false} busy={false} room={0} onSwitch={onSwitch} />);
    expect(line()).toHaveTextContent("Feed text·Show web page");
    await userEvent.setup().click(screen.getByRole("button", { name: "Show web page" }));
    expect(onSwitch).toHaveBeenCalledTimes(1);
    rerender(<FullTextLine id="1" page busy={false} room={0} onSwitch={onSwitch} />);
    expect(line()).toHaveTextContent("Web page text·Show feed text");
    expect(await axe(container)).toHaveNoViolations();
  });

  it("says the page is on its way, politely, on the same button, which stays focused and does nothing", async () => {
    const onSwitch = vi.fn();
    const { rerender } = render(<FullTextLine id="1" page={false} busy={false} room={0} onSwitch={onSwitch} />);
    const user = userEvent.setup();
    const before = button();
    before.focus();
    expect(screen.getByRole("status")).toHaveTextContent("");
    rerender(<FullTextLine id="1" page={false} busy room={0} onSwitch={onSwitch} />);
    expect(screen.getByRole("status")).toHaveTextContent("Getting the web page…");
    expect(button()).toBe(before);
    expect(before).toHaveFocus();
    expect(before).toHaveAttribute("aria-disabled", "true");
    expect(line()).not.toHaveTextContent("Feed text");
    await user.keyboard("{Enter}");
    expect(onSwitch).not.toHaveBeenCalled();
    rerender(<FullTextLine id="1" page busy={false} room={0} onSwitch={onSwitch} />);
    expect(button()).toBe(before);
    expect(before).toHaveFocus();
    // What arrived is said once, from the same region.
    expect(screen.getByRole("status")).toHaveTextContent("Showing the web page text");
  });

  it("says nothing for an article that opens on its web page", () => {
    render(<FullTextLine id="1" page busy={false} room={0} onSwitch={vi.fn()} />);
    expect(screen.getByRole("status")).toHaveTextContent("");
  });

  it("says nothing for the next article, which opens on its web page, while the last one's page was on its way", () => {
    const { rerender } = render(<FullTextLine id="1" page={false} busy room={0} onSwitch={vi.fn()} />);
    const before = button();
    rerender(<FullTextLine id="2" page busy={false} room={0} onSwitch={vi.fn()} />);
    expect(screen.getByRole("status")).toHaveTextContent("");
    expect(button()).toBe(before);
  });

  it("is switched off while another request is on its way, still naming the text on screen", async () => {
    const onSwitch = vi.fn();
    render(<FullTextLine id="1" page busy={false} disabled room={0} onSwitch={onSwitch} />);
    expect(line()).toHaveTextContent("Web page text·Show feed text");
    expect(button()).toHaveAttribute("aria-disabled", "true");
    await userEvent.setup().click(button());
    expect(onSwitch).not.toHaveBeenCalled();
  });

  it("scrolls itself just clear of a toast only when the room it is given grows", () => {
    const spy = vi.spyOn(Element.prototype, "scrollIntoView");
    const { rerender } = render(<FullTextLine id="1" page busy={false} room={0} onSwitch={() => {}} />);
    expect(spy).not.toHaveBeenCalled();
    rerender(<FullTextLine id="1" page busy={false} room={64} onSwitch={() => {}} />);
    expect(spy).toHaveBeenCalledWith({ block: "nearest" });
    spy.mockClear();
    rerender(<FullTextLine id="1" page busy={false} room={0} onSwitch={() => {}} />);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});
