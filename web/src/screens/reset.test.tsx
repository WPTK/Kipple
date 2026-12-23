import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import App, { makeQueryClient } from "@/App";
import { authStore } from "@/api/client";
import { initialLive, liveStore } from "@/api/events";
import { bootstrap, card, json, mockFetch, pageOf } from "@/test/mockApi";
import { resetting, wantsRestoreNext } from "@/setup/session";

class NoES {
  addEventListener() {}
  close() {}
}

const bodyOf = (c: { init?: RequestInit }) => JSON.parse(String(c.init?.body)) as Record<string, unknown>;

function server(extra: Parameters<typeof mockFetch>[0] = {}) {
  return mockFetch({
    "GET /api/bootstrap": () => json(bootstrap),
    "GET /api/items": () => json(pageOf([card(1)])),
    "GET /api/settings": () => json({ settings: [], values: {} }),
    "GET /api/filters": () => json({ filters: [] }),
    "GET /api/devices": () => json({ devices: [] }),
    "GET /api/auth/me": () => json({ username: "reader", api_enabled: false, password_set: true, access_enabled: false, access_email: null, auth_mode: "password" }),
    "POST /api/reset": () => json({ restarting: true, estimate_seconds: 30 }, 202),
    ...extra,
  });
}

async function openDialog() {
  window.history.replaceState({ idx: 0 }, "", "/settings/account");
  render(<App client={makeQueryClient({ retry: false })} />);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Reset Kipple and start over" }));
  await screen.findByRole("dialog");
  return user;
}

beforeEach(() => {
  authStore.set("unknown");
  liveStore.set(initialLive);
  resetting.set(null);
  vi.stubGlobal("EventSource", NoES);
  vi.stubGlobal("caches", { delete: async () => true });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("reset Kipple", () => {
  it("says what is erased and asks for the password and the phrase before it sends anything", async () => {
    const { calls } = server();
    const user = await openDialog();
    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveTextContent(/erases all your feeds, folders, reading history, settings and your account/);
    expect(dialog).toHaveTextContent("Kipple keeps a safety copy of your library on the server");
    const go = within(dialog).getByRole("button", { name: "Erase and start over" });
    expect(go).toBeDisabled();
    await user.type(within(dialog).getByLabelText("Your web password"), "pw-pw-pw");
    expect(go).toBeDisabled();
    await user.type(within(dialog).getByLabelText(/Type "reset kipple"/), "reset");
    expect(go).toBeDisabled();
    await user.type(within(dialog).getByLabelText(/Type "reset kipple"/), " kipple");
    expect(go).toBeEnabled();
    expect(within(dialog).queryByText(/KIPPLE_USERNAME/)).toBeNull();
    expect(within(dialog).queryByRole("radio")).toBeNull();
    await user.click(go);
    await waitFor(() => expect(resetting.get()).toEqual({ estimateSeconds: 30 }));
    const post = calls.filter((c) => c.method === "POST" && c.url.pathname === "/api/reset");
    expect(post).toHaveLength(1);
    expect(bodyOf(post[0]!)).toEqual({ password: "pw-pw-pw", phrase: "reset kipple" });
    // Then the waiting page, in place of the app.
    expect(await screen.findByRole("heading", { name: "Resetting Kipple" })).toBeInTheDocument();
    expect(screen.getByText(/stays open to first-time setup/)).toBeInTheDocument();
    expect(screen.getByText(/Resetting Kipple. It is working/)).toBeInTheDocument();
  });

  it("shows a wrong password and sends nothing further", async () => {
    server({ "POST /api/reset": () => json({ error: "bad_password" }, 403) });
    const user = await openDialog();
    const dialog = screen.getByRole("dialog");
    await user.type(within(dialog).getByLabelText("Your web password"), "nope");
    await user.type(within(dialog).getByLabelText(/Type "reset kipple"/), "Reset Kipple");
    await user.click(within(dialog).getByRole("button", { name: "Erase and start over" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("The current password isn't right.");
    expect(resetting.get()).toBeNull();
  });

  it("asks the server nothing before the dialog opens, and mentions no account set in the server", async () => {
    const { calls } = server();
    await openDialog();
    expect(calls.filter((c) => c.url.pathname === "/api/reset")).toHaveLength(0);
    expect(screen.getByRole("dialog")).not.toHaveTextContent(/server.s settings/);
  });

  it("always warns that setup stays open to anyone who can reach Kipple", async () => {
    server();
    await openDialog();
    expect(screen.getByRole("dialog")).toHaveTextContent("stays open to first-time setup for anyone who can reach it until setup is finished");
  });
});

describe("storage figures in Settings", () => {
  it("shows the database, backups, image cache and unread total under Backup and data", async () => {
    server({
      "GET /api/health/feeds": () => json({ feeds: [], reader_last_seen_at: null, snapshot: { last_at: null, last_error: null }, clock: { ahead_s: 0 }, db: { db_bytes: 3_000_000, wal_bytes: 1_000_000, backup_bytes: 2_000_000, imgcache_bytes: 5_000_000 }, unread_total: 1234 }),
    });
    window.history.replaceState({ idx: 0 }, "", "/settings/account");
    render(<App client={makeQueryClient({ retry: false })} />);
    const figures = await screen.findByTestId("storage-figures");
    expect(figures).toHaveTextContent("Database3.8 MB");
    expect(figures).toHaveTextContent("Image cache with its index4.8 MB");
    expect(figures).toHaveTextContent("1,234");
  });
});

describe("restore from a backup in Settings", () => {
  it("erases first with the same checks as a reset, then asks setup to open on the restore step", async () => {
    sessionStorage.clear();
    const { calls } = server();
    window.history.replaceState({ idx: 0 }, "", "/settings/account");
    render(<App client={makeQueryClient({ retry: false })} />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Restore from a backup" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("Kipple erases your current library first and keeps a safety copy on the server");
    const go = within(dialog).getByRole("button", { name: "Erase and choose a backup" });
    expect(go).toBeDisabled();
    await user.type(within(dialog).getByLabelText("Your web password"), "pw-pw-pw");
    await user.type(within(dialog).getByLabelText(/Type "reset kipple"/), "reset kipple");
    await user.click(go);
    await waitFor(() => expect(resetting.get()).toEqual({ estimateSeconds: 30, restoring: true }));
    expect(await screen.findByRole("heading", { name: "Erasing your current library" })).toBeInTheDocument();
    expect(calls.filter((c) => c.method === "POST" && c.url.pathname === "/api/reset")).toHaveLength(1);
    expect(wantsRestoreNext()).toBe(true);
    sessionStorage.clear();
  });
});

describe("the page that waits for a reset", () => {
  it("polls until Kipple answers that it is in setup mode, then offers setup", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let setup = false;
    let down = true;
    mockFetch({
      "GET /api/bootstrap": () => json({ error: "auth" }, 401),
      "GET /api/instance": () => {
        if (down) throw new TypeError("Failed to fetch");
        return setup ? json({ setup: true, auth: null, signed_in: false, access: { enabled: false, verified: false }, open: { reason: null }, restore: "none" }) : json({ setup: false, auth: "password", signed_in: true });
      },
    });
    authStore.set("in");
    resetting.set({ estimateSeconds: 30 });
    window.history.replaceState({ idx: 0 }, "", "/");
    render(<App client={makeQueryClient({ retry: false })} />);
    expect(await screen.findByRole("heading", { name: "Resetting Kipple" })).toBeInTheDocument();
    // Away, then back but still the old instance (the answer of a process that has not stopped yet): keep waiting.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3100);
    });
    down = false;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3100);
    });
    expect(screen.getByRole("heading", { name: "Resetting Kipple" })).toBeInTheDocument();
    setup = true;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3100);
    });
    expect(await screen.findByRole("heading", { name: "Kipple is ready for setup" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Set up Kipple" })).toBeInTheDocument();
    expect(screen.getByText(/stays open to first-time setup/)).toBeInTheDocument();
  });

  it("offers to choose the backup when the reset was for a restore", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    mockFetch({
      "GET /api/bootstrap": () => json({ error: "auth" }, 401),
      "GET /api/instance": () => json({ setup: true, auth: null, signed_in: false, access: { enabled: false, verified: false }, open: { reason: null }, restore: "none" }),
    });
    authStore.set("in");
    resetting.set({ estimateSeconds: 30, restoring: true });
    window.history.replaceState({ idx: 0 }, "", "/");
    render(<App client={makeQueryClient({ retry: false })} />);
    await screen.findByRole("heading", { name: "Erasing your current library" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3100);
    });
    expect(await screen.findByRole("heading", { name: "Now choose your backup" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Choose a backup file" })).toBeInTheDocument();
    expect(screen.queryByText(/ready for setup/)).toBeNull();
  });

  it("says Kipple stopped after a long silence", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    mockFetch({
      "GET /api/bootstrap": () => json({ error: "auth" }, 401),
      "GET /api/instance": () => {
        throw new TypeError("Failed to fetch");
      },
    });
    authStore.set("in");
    resetting.set({ estimateSeconds: 30 });
    window.history.replaceState({ idx: 0 }, "", "/");
    render(<App client={makeQueryClient({ retry: false })} />);
    await screen.findByRole("heading", { name: "Resetting Kipple" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(310_000);
    });
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Kipple stopped. Start it again and the reset will finish."));
  });

  it("tells apart Kipple being away from Kipple answering with something else", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    mockFetch({
      "GET /api/bootstrap": () => json({ error: "auth" }, 401),
      "GET /api/instance": () => new Response("This address is not allowed", { status: 421, headers: { "X-Kipple-API": "1" } }),
    });
    authStore.set("in");
    resetting.set({ estimateSeconds: 30 });
    window.history.replaceState({ idx: 0 }, "", "/");
    render(<App client={makeQueryClient({ retry: false })} />);
    await screen.findByRole("heading", { name: "Resetting Kipple" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(310_000);
    });
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Kipple answered, but not as expected. Open it by its local address."));
    expect(screen.queryByText(/Kipple stopped/)).toBeNull();
  });

  it.each([502, 530])("keeps saying Kipple stopped when a proxy answers %i for it", async (status) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    mockFetch({
      "GET /api/bootstrap": () => json({ error: "auth" }, 401),
      "GET /api/instance": () => new Response("proxy error", { status }),
    });
    authStore.set("in");
    resetting.set({ estimateSeconds: 30 });
    window.history.replaceState({ idx: 0 }, "", "/");
    render(<App client={makeQueryClient({ retry: false })} />);
    await screen.findByRole("heading", { name: "Resetting Kipple" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(310_000);
    });
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Kipple stopped. Start it again and the reset will finish."));
  });

  it("says the page was redirected when the proxy in front of Kipple sends it to a sign-in", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    // The client asks for redirects not to be followed: the answer is an opaque redirect.
    const realFetch = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes("/api/instance")) {
        const r = new Response(null, { status: 200 });
        Object.defineProperty(r, "type", { value: "opaqueredirect" });
        return r;
      }
      return json({ error: "auth" }, 401);
    });
    vi.stubGlobal("fetch", realFetch);
    authStore.set("in");
    resetting.set({ estimateSeconds: 30 });
    window.history.replaceState({ idx: 0 }, "", "/");
    render(<App client={makeQueryClient({ retry: false })} />);
    await screen.findByRole("heading", { name: "Resetting Kipple" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(310_000);
    });
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("The page was redirected, probably to a sign-in for the proxy in front of Kipple. Reload this page."));
    expect(screen.queryByText(/Kipple stopped/)).toBeNull();
  });
});
