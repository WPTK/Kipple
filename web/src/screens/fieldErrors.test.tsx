import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import App, { makeQueryClient } from "@/App";
import { authStore } from "@/api/client";
import { initialLive, liveStore } from "@/api/events";
import { bootstrap, card, json, mockFetch, pageOf } from "@/test/mockApi";

// A message about what was typed goes away as soon as it is typed over, in every dialog and form that shows one.

class NoES {
  addEventListener() {}
  close() {}
}

const TWO = { ...bootstrap, folders: [...bootstrap.folders, { id: "2", name: "Tech", position: 1, is_default: false, unread: 0 }] };
const SAVED = [{ id: "s1", name: "Rust news", q: "rust", order: "rank" }];
const CONNECTION = [
  { key: "server.public_url", label: "Public address", kind: "text", value: "", default: "" },
  { key: "security.allowed_hosts", label: "Other names for this server", kind: "json", value: [], default: [] },
].map((s) => ({ description: "About it.", group: "connection", surface: "hidden", ...s }));

function go(path: string, extra: Parameters<typeof mockFetch>[0] = {}) {
  mockFetch({
    "GET /api/bootstrap": () => json(TWO),
    "GET /api/items": () => json(pageOf([card(1)])),
    "GET /api/settings": () => json({ settings: CONNECTION, values: {} }),
    "GET /api/filters": () => json({ filters: [] }),
    "GET /api/devices": () => json({ devices: [] }),
    "GET /api/saved-searches": () => json({ saved_searches: SAVED }),
    ...extra,
  });
  window.history.replaceState({ idx: 0 }, "", path);
  render(<App client={makeQueryClient({ retry: false })} />);
  return userEvent.setup();
}
const wrongPassword = () => json({ error: "bad_password" }, 403);

/** The message is there, and one more character in `field` takes it away. */
async function goesOnEdit(user: ReturnType<typeof userEvent.setup>, box: HTMLElement, field: HTMLElement, message: RegExp) {
  expect(await within(box).findByText(message)).toBeInTheDocument();
  await user.type(field, "x");
  expect(within(box).queryByText(message)).toBeNull();
}

beforeEach(() => {
  authStore.set("unknown");
  liveStore.set(initialLive);
  vi.stubGlobal("EventSource", NoES);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("an error about a field goes away when the field is edited", () => {
  it("Folder settings: a name that is taken", async () => {
    const user = go("/feeds", { "PATCH /api/folders/2": () => json({ error: "folder_exists" }, 409) });
    await user.click(await screen.findByRole("button", { name: "Folder actions for Tech" }));
    await user.click(await screen.findByRole("menuitem", { name: "Folder settings" }));
    const dlg = await screen.findByRole("dialog", { name: "Folder settings" });
    const name = within(dlg).getByLabelText("Name");
    await user.type(name, "y");
    await user.click(within(dlg).getByRole("button", { name: "Save" }));
    await within(dlg).findByRole("alert");
    await user.type(name, "x");
    expect(within(dlg).queryByRole("alert")).toBeNull();
  });

  it("Export backup, Change web password and a new app password: a wrong web password", async () => {
    const user = go("/settings/account", { "POST /api/backup": wrongPassword, "POST /api/account/password": wrongPassword, "POST /api/account/api-password": wrongPassword });
    for (const [open, send, label] of [
      ["Export backup", "Export", "Your web password"],
      ["Change web password", "Change password", "Current password"],
      ["Generate new app password", "Generate", "Your web password"],
    ] as const) {
      await user.click(await screen.findByRole("button", { name: open }));
      const dlg = await screen.findByRole("dialog");
      const pw = within(dlg).getByLabelText(label);
      await user.type(pw, "wrong");
      const next = within(dlg).queryByLabelText("New password");
      if (next) await user.type(next, "abcdefgh");
      await user.click(within(dlg).getByRole("button", { name: send }));
      await within(dlg).findByRole("alert");
      await user.type(pw, "x");
      expect(within(dlg).queryByRole("alert"), open).toBeNull();
      await user.click(within(dlg).getByRole("button", { name: "Cancel" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    }
  });

  it("every password dialog sends on Enter, once, and can show what was typed", async () => {
    const sent: string[] = [];
    const refuse = (path: string) => ({
      [`POST ${path}`]: () => {
        sent.push(path);
        return wrongPassword();
      },
    });
    const user = go("/settings/account", { ...refuse("/api/backup"), ...refuse("/api/account/password"), ...refuse("/api/account/api-password"), ...refuse("/api/reset") });
    for (const [open, label, path, also] of [
      ["Export backup", "Your web password", "/api/backup"],
      ["Change web password", "Current password", "/api/account/password", "New password"],
      ["Generate new app password", "Your web password", "/api/account/api-password"],
      ["Restore from a backup", "Your web password", "/api/reset", /Type "reset kipple"/],
    ] as const) {
      await user.click(await screen.findByRole("button", { name: open }));
      const dlg = await screen.findByRole("dialog");
      const pw = within(dlg).getByLabelText(label);
      expect(pw, open).toHaveAttribute("autocomplete", "current-password");
      expect(within(dlg).getByRole("button", { name: `Show ${label.toLowerCase()}` })).toBeInTheDocument();
      if (also) {
        // Not complete yet: Enter does nothing.
        await user.type(pw, "wrong{Enter}");
        expect(sent, open).not.toContain(path);
        await user.type(within(dlg).getByLabelText(also), "reset kipple{Enter}");
      } else await user.type(pw, "wrong{Enter}");
      expect(await within(dlg).findByRole("alert"), open).toHaveTextContent("That web password isn't right.");
      expect(sent.filter((p) => p === path), open).toHaveLength(1);
      await user.click(within(dlg).getByRole("button", { name: "Cancel" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    }
  });

  it("Save this search and Settings' Edit saved search: a refused name", async () => {
    const refused = () => json({ error: "bad_saved_search", field: "name", message: "name is not allowed" }, 400);
    const user = go("/search?q=cats", { "POST /api/saved-searches": refused, "PATCH /api/saved-searches/s1": refused });
    await screen.findByText("Article number 1");
    await user.click(screen.getByRole("button", { name: "Save this search" }));
    let dlg = await screen.findByRole("dialog", { name: "Save this search" });
    await user.click(within(dlg).getByRole("button", { name: "Save" }));
    await goesOnEdit(user, dlg, within(dlg).getByLabelText("Name"), /name is not allowed/);
    await user.click(within(dlg).getByRole("button", { name: "Cancel" }));

    await user.click(await screen.findByRole("link", { name: /Settings/ }));
    await user.click(await screen.findByRole("link", { name: /Filters/ }));
    await user.click(await screen.findByRole("button", { name: "Edit Rust news" }));
    dlg = await screen.findByRole("dialog", { name: "Edit saved search" });
    const name = within(dlg).getByRole("textbox", { name: "Name" });
    await user.type(name, "y");
    await user.click(within(dlg).getByRole("button", { name: "Save" }));
    await goesOnEdit(user, dlg, name, /name is not allowed/);
  });

  it("the feed editor: a refused address goes with the address, not with another field", async () => {
    const detail = { ...bootstrap.feeds[0]!, url: "https://example.com/feed.xml", custom_title: null, enabled: true, dedup_mode: "auto", user_agent: null, has_http_auth: false, auto_read_days: null };
    const user = go("/feeds", {
      "GET /api/feeds/1": () => json(detail),
      "PATCH /api/feeds/1": () => json({ error: "url_exists", message: "taken" }, 409),
    });
    await user.click(await screen.findByRole("button", { name: "Edit" }));
    await user.click(await screen.findByRole("button", { name: /Edit Example Feed/i }));
    const address = await screen.findByLabelText("Feed address");
    await user.type(address, "y");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(address).toHaveAttribute("aria-invalid", "true"));
    await user.type(screen.getByLabelText("Title"), "z");
    expect(address).toHaveAttribute("aria-invalid", "true");
    await user.type(address, "x");
    expect(address).not.toHaveAttribute("aria-invalid", "true");
  });

  it("the feed editor: a page whose feed is at a private address says so at the address", async () => {
    const detail = { ...bootstrap.feeds[0]!, url: "https://example.com/feed.xml", custom_title: null, enabled: true, dedup_mode: "auto", user_agent: null, has_http_auth: false, auto_read_days: null };
    const why = 'The page links its feed on another site, at a private address (http://192.168.77.5/feed.xml). To use that feed, enter its own address, tick "Keep for the new address" and save again.';
    const user = go("/feeds", {
      "GET /api/feeds/1": () => json(detail),
      "PATCH /api/feeds/1": () => json({ error: "private_address", message: why }, 422),
    });
    await user.click(await screen.findByRole("button", { name: "Edit" }));
    await user.click(await screen.findByRole("button", { name: /Edit Example Feed/i }));
    const address = await screen.findByLabelText("Feed address");
    await user.type(address, "y");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(address).toHaveAttribute("aria-invalid", "true"));
    expect(address).toHaveAccessibleDescription(expect.stringContaining(why));
    expect(screen.queryByText(/Something went wrong/)).toBeNull();
  });

  it.each([
    ["custom_title", "Title", "the title can be at most 200 characters, on one line", "The title can be at most 200 characters, on one line."],
    ["http_auth", "Login for this feed", "type the login as user:password", "Type the login as user:password."],
    ["user_agent", "User agent", "the user agent can be at most 500 characters, on one line", "The user agent can be at most 500 characters, on one line."],
  ])("the feed editor: a refusal of %s stands at its field, in view and with the focus", async (field, label, message, shown) => {
    const detail = { ...bootstrap.feeds[0]!, url: "https://example.com/feed.xml", custom_title: null, enabled: true, dedup_mode: "auto", user_agent: null, has_http_auth: false, auto_read_days: null };
    const user = go("/feeds", {
      "GET /api/feeds/1": () => json(detail),
      "PATCH /api/feeds/1": () => json({ error: "bad_request", field, message }, 400),
    });
    await user.click(await screen.findByRole("button", { name: "Edit" }));
    await user.click(await screen.findByRole("button", { name: /Edit Example Feed/i }));
    const dlg = await screen.findByRole("dialog", { name: "Edit feed" });
    await within(dlg).findByLabelText("Feed address");
    const advanced = within(dlg).getByRole("button", { name: "Advanced" });
    if (label !== "Title") await user.click(advanced);
    await user.type(within(dlg).getByLabelText(label), "x");
    if (label !== "Title") await user.click(advanced); // closed again when the save is refused
    await user.click(within(dlg).getByRole("button", { name: "Save" }));
    const input = await within(dlg).findByLabelText(label);
    await waitFor(() => expect(input).toHaveFocus());
    expect(input).toHaveAccessibleDescription(expect.stringContaining(shown));
    await goesOnEdit(user, dlg, input, new RegExp(shown.slice(0, 12)));
  });

  it("Address and access: a refused address", async () => {
    const user = go("/settings/advanced", {
      "PATCH /api/settings": () => json({ error: "invalid_settings", message: "x", keys: ["server.public_url"], issues: [{ key: "server.public_url", message: "that is not an address" }] }, 400),
    });
    const field = await screen.findByLabelText("Public address");
    await user.type(field, "nope");
    await user.click(screen.getByRole("button", { name: "Save Public address" }));
    await goesOnEdit(user, document.body, field, /that is not an address/);
  });
});
