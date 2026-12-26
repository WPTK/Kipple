import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import App, { makeQueryClient } from "@/App";
import { authStore } from "@/api/client";
import { initialLive, liveStore } from "@/api/events";
import { bootstrap, card, json, mockFetch, pageOf, setSessionMarker } from "@/test/mockApi";

// jsdom has no EventSource; the shell subscribes to one.
class NoES {
  addEventListener() {}
  close() {}
}

interface MeFields {
  password_set: boolean;
  access_enabled: boolean;
  access_email: string | null;
}

/** The bootstrap carries the password flags (never the email); /api/auth/me carries them live, with the email. */
function base(me: MeFields, extra: Parameters<typeof mockFetch>[0] = {}) {
  const { access_email: _email, ...flags } = me;
  return mockFetch({
    "GET /api/bootstrap": () => json({ ...bootstrap, user: { ...bootstrap.user, ...flags } }),
    "GET /api/auth/me": () => json({ username: "dev", api_enabled: false, ...me }),
    "GET /api/items": () => json(pageOf([card(1)])),
    "GET /api/settings": () => json({ settings: [], values: {} }),
    "GET /api/filters": () => json({ filters: [] }),
    "GET /api/devices": () => json({ devices: [] }),
    ...extra,
  });
}

function go(path: string) {
  window.history.replaceState({ idx: 0 }, "", path);
  return render(<App client={makeQueryClient({ retry: false })} />);
}

const body = (c: { init?: RequestInit }) => JSON.parse(String(c.init?.body));
const settingsReads = (calls: { url: URL }[]) => calls.filter((c) => c.url.pathname === "/api/settings").length;

beforeEach(() => {
  authStore.set("unknown");
  liveStore.set(initialLive);
  vi.stubGlobal("EventSource", NoES);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Passwordless account (Cloudflare Access)", () => {
  it("offers Remove web password only with a verified Access sign-in", async () => {
    base({ password_set: true, access_enabled: true, access_email: null });
    go("/settings/account");
    await screen.findByRole("button", { name: "Change web password" });
    expect(screen.queryByRole("button", { name: "Remove web password" })).toBeNull();
  });

  it("removes the password after the current one is entered", async () => {
    const { calls } = base({ password_set: true, access_enabled: true, access_email: "owner@example.com" }, { "POST /api/account/password": () => new Response(null, { status: 204 }) });
    go("/settings/account");
    const user = userEvent.setup();
    expect(await screen.findByText(/Cloudflare Access: owner@example.com/)).toBeInTheDocument();
    await user.click(await screen.findByRole("button", { name: "Remove web password" }));
    const dlg = await screen.findByRole("dialog", { name: "Remove web password" });
    expect(within(dlg).getByRole("button", { name: "Remove password" })).toBeDisabled();
    await user.type(within(dlg).getByLabelText("Current password"), "old passphrase");
    await user.click(within(dlg).getByRole("button", { name: "Remove password" }));
    await vi.waitFor(() => expect(calls.some((c) => c.url.pathname === "/api/account/password")).toBe(true));
    expect(body(calls.find((c) => c.url.pathname === "/api/account/password") as never)).toEqual({ current: "old passphrase", remove: true });
  });

  it("explains a removal refused for lack of an Access sign-in", async () => {
    base({ password_set: true, access_enabled: true, access_email: "owner@example.com" }, { "POST /api/account/password": () => json({ error: "access_required" }, 403) });
    go("/settings/account");
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Remove web password" }));
    const dlg = await screen.findByRole("dialog", { name: "Remove web password" });
    await user.type(within(dlg).getByLabelText("Current password"), "old passphrase");
    await user.click(within(dlg).getByRole("button", { name: "Remove password" }));
    expect(await within(dlg).findByRole("alert")).toHaveTextContent("Cloudflare Access sign-in");
  });

  it("sets a password without asking for a current one when there is none", async () => {
    const { calls } = base({ password_set: false, access_enabled: true, access_email: "owner@example.com" }, { "POST /api/account/password": () => new Response(null, { status: 204 }) });
    go("/settings/account");
    const user = userEvent.setup();
    expect(await screen.findByText(/No web password/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Remove web password" })).toBeNull();
    await user.click(await screen.findByRole("button", { name: "Set web password" }));
    const dlg = await screen.findByRole("dialog", { name: "Set web password" });
    expect(within(dlg).queryByLabelText("Current password")).toBeNull();
    const before = settingsReads(calls);
    await user.type(within(dlg).getByLabelText("New password"), "abcdefgh");
    await user.click(within(dlg).getByRole("button", { name: "Set password" }));
    await vi.waitFor(() => expect(calls.some((c) => c.url.pathname === "/api/account/password")).toBe(true));
    expect(body(calls.find((c) => c.url.pathname === "/api/account/password") as never)).toEqual({ current: "", new: "abcdefgh" });
    await waitFor(() => expect(settingsReads(calls)).toBeGreaterThan(before)); // the app reads its data again
  });

  it("generates an API password without a web password field", async () => {
    base({ password_set: false, access_enabled: true, access_email: "owner@example.com" }, { "POST /api/account/api-password": () => json({ api_password: "fresh-api-password-xyz" }) });
    go("/settings/account");
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Generate new app password" }));
    const dlg = await screen.findByRole("dialog", { name: "Generate a new app password" });
    expect(within(dlg).queryByLabelText("Your web password")).toBeNull();
    await user.click(within(dlg).getByRole("button", { name: "Generate" }));
    const shown = await screen.findByRole("dialog", { name: "Your new app password" });
    expect(within(shown).getByTestId("api-password")).toHaveTextContent("fresh-api-password-xyz");
  });

  it("exports a backup without asking for a web password when there is none", async () => {
    const ready = {
      token: "t",
      url: "/api/backup/t",
      filename: "kipple-backup-x.zip",
      bytes: 10,
      expires_at: 0,
      expires_in: 300,
      warning: "Keep it private.",
      contents: { kipple_version: "1", schema_version: 1, created_at: "2026-09-25T10:15:00Z", feeds: 1, items: 2, starred: 0, db_bytes: 5 },
    };
    const { calls } = base({ password_set: false, access_enabled: true, access_email: "owner@example.com" }, { "POST /api/backup": () => json(ready) });
    go("/settings/account");
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Export backup" }));
    const dlg = await screen.findByRole("dialog", { name: "Download backup" });
    expect(within(dlg).queryByLabelText("Your web password")).toBeNull();
    expect(screen.queryByRole("dialog", { name: "Export backup" })).toBeNull();
    expect(calls.find((c) => c.url.pathname === "/api/backup")?.init?.body).toBeUndefined();
  });

  it("counts an export in progress as a change under way, so a quiet update does not reload over it", async () => {
    base({ password_set: false, access_enabled: true, access_email: "owner@example.com" }, { "POST /api/backup": () => new Promise<Response>(() => {}) });
    window.history.replaceState({ idx: 0 }, "", "/settings/account");
    const client = makeQueryClient({ retry: false });
    render(<App client={client} />);
    await userEvent.setup().click(await screen.findByRole("button", { name: "Export backup" }));
    await screen.findByRole("button", { name: "Preparing backup" });
    expect(client.isMutating()).toBe(1);
  });
});

describe("Login without a password", () => {
  it("submits an empty password and explains a refusal", async () => {
    setSessionMarker(false);
    const { calls } = mockFetch({
      "GET /api/instance": () => json({ setup: false, auth: "access", signed_in: false }),
      "POST /api/auth/login": () => json({ error: "auth" }, 401),
    });
    go("/");
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText("Username"), "dev");
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("open Kipple through Cloudflare Access");
    expect(body(calls.find((c) => c.url.pathname === "/api/auth/login") as never)).toEqual({ username: "dev", password: "" });
  });
});

describe("Sign-in busy", () => {
  it("says Kipple is busy when the sign-in could not get its turn, not that the password is wrong", async () => {
    setSessionMarker(false);
    mockFetch({
      "GET /api/instance": () => json({ setup: false, auth: "password", signed_in: false }),
      "POST /api/auth/login": () => json({ error: "busy" }, 503, { "Retry-After": "5" }),
    });
    go("/");
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText("Username"), "dev");
    await user.type(screen.getByLabelText("Password"), "secret");
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Sign-in is paused for about 5 seconds: Kipple is busy, or there were several wrong passwords from this address. A correct password is refused until then.");
  });
});

describe("Access keys unavailable", () => {
  it("says the Access sign-in cannot be checked, not that the password is wrong", async () => {
    setSessionMarker(false);
    mockFetch({
      "GET /api/instance": () => json({ setup: false, auth: "access", signed_in: false }),
      "POST /api/auth/login": () => json({ error: "access_unavailable" }, 503),
    });
    go("/");
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText("Username"), "dev");
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("can't check your Cloudflare Access sign-in");
  });
});

describe("Open mode", () => {
  it("says what ends with the first password, and reads everything again after it", async () => {
    const { calls } = base(
      { password_set: false, access_enabled: false, access_email: null },
      {
        "GET /api/bootstrap": () => json({ ...bootstrap, user: { ...bootstrap.user, password_set: false, auth_mode: "open" } }),
        "POST /api/account/password": () => new Response(null, { status: 204 }),
      },
    );
    window.history.replaceState({ idx: 0 }, "", "/settings/account");
    const client = makeQueryClient({ retry: false });
    render(<App client={client} />);
    client.setQueryData(["item", "1"], { id: "1" });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Set web password" }));
    const dlg = await screen.findByRole("dialog", { name: "Set web password" });
    expect(dlg).toHaveTextContent("ends the app password of your sync apps");
    const before = settingsReads(calls);
    await user.type(within(dlg).getByLabelText("New password"), "abcdefgh");
    await user.click(within(dlg).getByRole("button", { name: "Set password" }));
    await waitFor(() => expect(settingsReads(calls)).toBeGreaterThan(before));
    expect(client.getQueryState(["item", "1"])?.isInvalidated).toBe(true);
  });
});
