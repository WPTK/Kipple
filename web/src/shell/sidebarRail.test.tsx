import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import App, { makeQueryClient } from "@/App";
import { authStore } from "@/api/client";
import { initialLive, liveStore } from "@/api/events";
import { DEFAULT_PREFS, prefsStore } from "@/lib/prefs";
import { DEFAULT_DEVICE_PREFS, DEVICE_PREFS_KEY, devicePrefsStore, updateDevicePrefs } from "@/lib/devicePrefs";
import { bootstrap, card, json, mockFetch, pageOf } from "@/test/mockApi";
import { rail, wide } from "@/test/media";

class NoES {
  addEventListener() {}
  close() {}
}

beforeEach(() => {
  authStore.set("unknown");
  liveStore.set(initialLive);
  prefsStore.set({ ...DEFAULT_PREFS });
  devicePrefsStore.set({ ...DEFAULT_DEVICE_PREFS });
  vi.stubGlobal("EventSource", NoES);
  mockFetch({
    "GET /api/bootstrap": () => json(bootstrap),
    "GET /api/items": () => json(pageOf([card(1)])),
    "GET /api/health": () => json({}),
    "PATCH /api/device": () => json({}),
  });
  window.history.replaceState({ idx: 0 }, "", "/l/unread");
});
afterEach(() => vi.unstubAllGlobals());

async function open() {
  render(<App client={makeQueryClient({ retry: false })} />);
  return screen.findByRole("navigation", { name: "Primary" });
}

describe("the sidebar is an icon rail under 1100 px, or from 1100 px when collapsed", () => {
  it("shows the primary destinations by name, a tooltip each, and not the feed tree", async () => {
    rail();
    const nav = await open();
    for (const name of ["Unread", "All articles", "Starred", "Muted", "Search", "Feeds", "Settings"]) {
      const link = within(nav).getByRole("link", { name: name === "Unread" ? "Unread, 3 unread" : name });
      expect(link).toHaveAttribute("title", name);
    }
    expect(within(nav).queryByRole("link", { name: "Latest by feed" })).toBeNull();
    expect(within(nav).queryByRole("tree")).toBeNull();
    const show = within(nav).getByRole("button", { name: "Show sidebar" });
    expect(show).toHaveAttribute("aria-expanded", "false");
    expect(show.className).toContain("size-11"); // a 44 px target
  });

  it("scrolls on a short screen: only the rail scrolls, the toggle and the footer keep their size", async () => {
    rail();
    const nav = await open();
    expect(nav.className).toContain("overflow-y-auto");
    expect(nav.className).toContain("min-h-0");
    expect(within(nav).getByRole("button", { name: "Show sidebar" }).className).toContain("shrink-0");
    const footer = within(nav).getByRole("link", { name: "Settings" }).parentElement;
    expect(footer?.className).toContain("shrink-0");
    expect(footer?.className).toContain("pb-safe");
  });

  it("marks Unread with a dot while anything is unread, and says how many in its name", async () => {
    rail();
    const nav = await open();
    const link = within(nav).getByRole("link", { name: "Unread, 3 unread" });
    expect(within(link).getByTestId("rail-unread-dot")).toBeInTheDocument();
    expect(within(nav).getAllByTestId("rail-unread-dot")).toHaveLength(1);
  });

  it("draws no dot when the Unread badge is Off", async () => {
    updateDevicePrefs({ unreadBadge: "off" });
    rail();
    const nav = await open();
    expect(within(nav).getByRole("link", { name: "Unread" })).toBeInTheDocument();
    expect(within(nav).queryByTestId("rail-unread-dot")).toBeNull();
  });

  it("opens with the toggle, keeps focus on the toggle that replaces it, and remembers it on this device", async () => {
    rail();
    const user = userEvent.setup();
    const nav = await open();
    const show = within(nav).getByRole("button", { name: "Show sidebar" });
    show.focus();
    await user.keyboard("{Enter}");
    const hide = await within(await screen.findByRole("navigation", { name: "Primary" })).findByRole("button", { name: "Hide sidebar" });
    expect(hide).toHaveAttribute("aria-expanded", "true");
    expect(hide).toHaveFocus();
    expect(screen.getByRole("link", { name: "Latest by feed" })).toBeInTheDocument();
    expect(devicePrefsStore.get().sidebarExpanded).toBe(true);
    expect(JSON.parse(localStorage.getItem(DEVICE_PREFS_KEY) ?? "{}").sidebarExpanded).toBe(true);
  });

  it("closes again to the rail with focus on the Show sidebar button", async () => {
    rail();
    updateDevicePrefs({ sidebarExpanded: true });
    const user = userEvent.setup();
    await open();
    await user.click(await screen.findByRole("button", { name: "Hide sidebar" }));
    const show = await screen.findByRole("button", { name: "Show sidebar" });
    await waitFor(() => expect(show).toHaveFocus());
    expect(devicePrefsStore.get().sidebarExpanded).toBe(false);
    expect(screen.queryByRole("link", { name: "Latest by feed" })).toBeNull();
  });

  it("starts open where this device left it open", async () => {
    rail();
    updateDevicePrefs({ sidebarExpanded: true });
    await open();
    expect(await screen.findByRole("button", { name: "Hide sidebar" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Show sidebar" })).toBeNull();
  });

  it("is the full sidebar from 1100 px, whatever the narrow-window choice was", async () => {
    updateDevicePrefs({ sidebarExpanded: false });
    wide();
    const nav = await open();
    await waitFor(() => expect(within(nav).getByRole("link", { name: "Latest by feed" })).toBeInTheDocument());
    expect(within(nav).getByRole("button", { name: "Hide sidebar" })).toHaveAttribute("aria-expanded", "true");
  });

  it("collapses from 1100 px with the toggle, keeps focus on the toggle that replaces it, and remembers it on this device", async () => {
    wide();
    const user = userEvent.setup();
    const nav = await open();
    const hide = await within(nav).findByRole("button", { name: "Hide sidebar" });
    hide.focus();
    await user.keyboard("{Enter}");
    const show = await within(await screen.findByRole("navigation", { name: "Primary" })).findByRole("button", { name: "Show sidebar" });
    await waitFor(() => expect(show).toHaveFocus());
    expect(screen.queryByRole("link", { name: "Latest by feed" })).toBeNull();
    expect(devicePrefsStore.get().sidebarCollapsed).toBe(true);
    expect(devicePrefsStore.get().sidebarExpanded).toBe(false);
    expect(JSON.parse(localStorage.getItem(DEVICE_PREFS_KEY) ?? "{}").sidebarCollapsed).toBe(true);
    await user.click(show);
    const again = await screen.findByRole("button", { name: "Hide sidebar" });
    await waitFor(() => expect(again).toHaveFocus());
    expect(devicePrefsStore.get().sidebarCollapsed).toBe(false);
  });

  it("starts collapsed from 1100 px where this device collapsed it, and the two ranges do not share a choice", async () => {
    updateDevicePrefs({ sidebarCollapsed: true });
    wide();
    await open();
    expect(await screen.findByRole("button", { name: "Show sidebar" })).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Latest by feed" })).toBeNull();
  });
});
