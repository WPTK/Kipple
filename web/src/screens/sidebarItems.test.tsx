import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "vitest-axe";
import { DEFAULT_DEVICE_PREFS, devicePrefsStore } from "@/lib/devicePrefs";
import { SidebarItemsSection } from "./SidebarItemsSection";

beforeEach(() => devicePrefsStore.set({ ...DEFAULT_DEVICE_PREFS }));
afterEach(() => devicePrefsStore.set({ ...DEFAULT_DEVICE_PREFS }));

const order = () => screen.getAllByRole("listitem").map((li) => within(li).getByRole("checkbox").getAttribute("aria-label")?.replace("Show ", ""));

describe("Settings > Appearance > Sidebar", () => {
  it("lists the eight entries with the first seven shown and Feed health hidden, and says Settings stays", () => {
    render(<SidebarItemsSection />);
    expect(order()).toEqual(["Unread", "All articles", "Starred", "Muted", "Search", "Feeds", "Latest by feed", "Feed health"]);
    expect(screen.getByRole("checkbox", { name: "Show Unread" })).toBeChecked();
    expect(screen.getByRole("checkbox", { name: "Show Feed health" })).not.toBeChecked();
    expect(screen.getByText(/Settings is always there/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Reset to default" })).toBeDisabled();
    expect(screen.queryByRole("button", { name: "Move Feed health up" })).toBeNull();
  });

  it("shows an entry at the end and hides one, per device", async () => {
    const user = userEvent.setup();
    render(<SidebarItemsSection />);
    await user.click(screen.getByRole("checkbox", { name: "Show Feed health" }));
    expect(devicePrefsStore.get().sidebarItems).toEqual(["unread", "all", "starred", "muted", "search", "feeds", "feedIndex", "health"]);
    await user.click(screen.getByRole("checkbox", { name: "Show Muted" }));
    expect(devicePrefsStore.get().sidebarItems).toEqual(["unread", "all", "starred", "search", "feeds", "feedIndex", "health"]);
    expect(screen.getByRole("checkbox", { name: "Show Muted" })).not.toBeChecked();
    expect(order().at(-1)).toBe("Muted");
  });

  it("moves an entry up and down with buttons, the first and last cannot go further", async () => {
    const user = userEvent.setup();
    render(<SidebarItemsSection />);
    expect(screen.getByRole("button", { name: "Move Unread up" })).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByRole("button", { name: "Move Latest by feed down" })).toHaveAttribute("aria-disabled", "true");
    await user.click(screen.getByRole("button", { name: "Move Unread up" }));
    expect(devicePrefsStore.get().sidebarItems).toBeNull();
    await user.click(screen.getByRole("button", { name: "Move Starred up" }));
    expect(devicePrefsStore.get().sidebarItems?.slice(0, 3)).toEqual(["unread", "starred", "all"]);
    await user.click(screen.getByRole("button", { name: "Move Unread down" }));
    expect(devicePrefsStore.get().sidebarItems?.slice(0, 3)).toEqual(["starred", "unread", "all"]);
    expect(order().slice(0, 3)).toEqual(["Starred", "Unread", "All articles"]);
  });

  it("keeps keyboard focus on the button when a row reaches the top", async () => {
    const user = userEvent.setup();
    render(<SidebarItemsSection />);
    const up = screen.getByRole("button", { name: "Move Starred up" });
    up.focus();
    await user.keyboard("{Enter}");
    await user.keyboard("{Enter}");
    expect(devicePrefsStore.get().sidebarItems?.slice(0, 3)).toEqual(["starred", "unread", "all"]);
    expect(screen.getByRole("button", { name: "Move Starred up" })).toHaveFocus();
  });

  it("Reset to default writes null and restores the built-in list", async () => {
    const user = userEvent.setup();
    devicePrefsStore.set({ ...DEFAULT_DEVICE_PREFS, sidebarItems: ["health", "unread"] });
    render(<SidebarItemsSection />);
    expect(order().slice(0, 2)).toEqual(["Feed health", "Unread"]);
    await user.click(screen.getByRole("button", { name: "Reset to default" }));
    expect(devicePrefsStore.get().sidebarItems).toBeNull();
    expect(order()[0]).toBe("Unread");
    expect(screen.getByRole("checkbox", { name: "Show Feed health" })).not.toBeChecked();
  });

  it("has no accessibility violations", async () => {
    const { container } = render(<SidebarItemsSection />);
    expect(await axe(container)).toHaveNoViolations();
  });
});
