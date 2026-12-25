import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent, { type UserEvent } from "@testing-library/user-event";
import App, { makeQueryClient } from "@/App";
import { authStore } from "@/api/client";
import { initialLive, liveStore } from "@/api/events";
import { bootstrap, json, mockFetch } from "@/test/mockApi";

// The dialogs the Feeds screen downloads when they are first opened cannot be downloaded.
const { missing } = vi.hoisted(() => ({
  missing: () => {
    throw new TypeError("Importing a module script failed.");
  },
}));
vi.mock("./feeds/OpmlDialog", missing);
vi.mock("./feeds/FeedEditor", missing);

class NoES {
  addEventListener() {}
  close() {}
}

beforeEach(() => {
  authStore.set("unknown");
  liveStore.set(initialLive);
  vi.stubGlobal("EventSource", NoES);
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** The message in place of the dialog; its title depends on whether Kipple answers. */
const message = async () => {
  const dialog = await screen.findByRole("dialog");
  expect(within(dialog).getByRole("button", { name: "Try again" })).toBeInTheDocument();
  return dialog;
};
const openImport = async (user: UserEvent) => {
  const button = await screen.findByRole("button", { name: "Feed actions" });
  await user.click(button);
  await user.click(await screen.findByRole("menuitem", { name: /^Import feeds from a file/ }));
  return button;
};
const openEditor = async (user: UserEvent) => {
  await user.click(await screen.findByRole("button", { name: "Edit" }));
  const button = await screen.findByRole("button", { name: `Edit ${bootstrap.feeds[0]!.title}` });
  await user.click(button);
  return button;
};

it.each([
  ["Import feeds from a file", openImport],
  ["Edit feed", openEditor],
])("%s says it did not load, closes with Close and with Escape, and gives the focus back", async (_, open) => {
  mockFetch({ "GET /api/bootstrap": () => json(bootstrap) });
  window.history.replaceState({ idx: 0 }, "", "/feeds");
  render(<App client={makeQueryClient({ retry: false })} />);
  const user = userEvent.setup();
  const from = await open(user);
  await user.click(within(await message()).getByRole("button", { name: "Close" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  await waitFor(() => expect(from).toHaveFocus());
  await user.keyboard("{Enter}");
  if (open === openImport) await user.click(await screen.findByRole("menuitem", { name: /^Import feeds from a file/ }));
  await message();
  await user.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  await waitFor(() => expect(from).toHaveFocus());
});

it("Import opened from the empty list, with no button of this screen behind it, gives the focus to Feed actions", async () => {
  mockFetch({ "GET /api/bootstrap": () => json(bootstrap) });
  window.history.replaceState({ idx: 0, usr: { open: "import" } }, "", "/feeds");
  render(<App client={makeQueryClient({ retry: false })} />);
  await userEvent.setup().click(within(await message()).getByRole("button", { name: "Close" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  await waitFor(() => expect(screen.getByRole("button", { name: "Feed actions" })).toHaveFocus());
  // Asked for once: what Back to this screen, or a reload, finds no longer asks for it.
  expect((window.history.state as { usr?: unknown }).usr ?? null).toBeNull();
});
