import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "vitest-axe";
import App, { makeQueryClient } from "@/App";
import type { About } from "@/api/about";
import { authStore } from "@/api/client";
import { initialLive, liveStore } from "@/api/events";
import { BUNDLE, serverBuildStore } from "@/lib/buildInfo";
import { DEFAULT_PREFS, prefsStore } from "@/lib/prefs";
import { sameBuildReinstallsStore, offlineStore } from "@/lib/offlineState";
import { RELOADED_FOR, startQuietUpdates } from "@/lib/quietUpdate";
import type { Release } from "@/lib/whatsNewParse";
import { DEFAULT_THEME_SETTINGS } from "@/theme/settings";
import { themeStore } from "@/theme/theme";
import { bootstrap, card, json, mockFetch, pageOf } from "@/test/mockApi";

// Build info in the UI: Settings > About and its debug text, what a newer web build on the server does, and What's new.

vi.mock("@/lib/whatsNewData", () => ({
  loadReleases: async (): Promise<Release[]> => [
    { version: "0.5.0", date: "2026-10-20", intro: "The setup wizard.", groups: [{ kind: "Added", items: ["A wizard for a first run."] }] },
    { version: "0.4.0", date: "2026-10-10", intro: "", groups: [{ kind: "Fixed", items: ["A fix from the old version."] }] },
  ],
}));

class NoES {
  addEventListener() {}
  close() {}
}

const ABOUT: About = {
  version: "v0.5.0-beta.1",
  commit: "0123456789abcdef0123456789abcdef01234567",
  build_date: "2026-10-01T12:00:00Z",
  go_version: "go1.27.0",
  os_arch: "linux/amd64",
  schema_version: 9,
  schema_latest: 9,
  sqlite_version: "3.50.0",
  started_at: "2026-10-01T13:00:00Z",
  uptime_s: 7200,
  data_dir_writable: true,
  tz: "America/New_York",
  auth_mode: "password",
  access_enabled: false,
  public_url_set: false,
  web_build: "dev",
  legacy_env: [],
};

const settingsBody = { settings: [], values: {} };

function routes(extra: Parameters<typeof mockFetch>[0] = {}) {
  return mockFetch({
    "GET /api/bootstrap": () => json(bootstrap),
    "GET /api/items": () => json(pageOf([card(1)])),
    "GET /api/settings": () => json(settingsBody),
    "GET /api/about": () => json(ABOUT),
    ...extra,
  });
}

function go(path: string) {
  window.history.replaceState({ idx: 0 }, "", path);
  return render(<App client={makeQueryClient({ retry: false })} />);
}

const realBundle = { ...BUNDLE };

function setClipboard(c: { writeText: (t: string) => Promise<void> }) {
  Object.defineProperty(navigator, "clipboard", { value: c, configurable: true });
}

beforeEach(() => {
  authStore.set("unknown");
  liveStore.set(initialLive);
  prefsStore.set({ ...DEFAULT_PREFS });
  themeStore.set({ ...DEFAULT_THEME_SETTINGS });
  offlineStore.set({ online: true, pending: 0, updateReady: false, sessionExpired: false });
  serverBuildStore.set(null);
  sameBuildReinstallsStore.set(0);
  sessionStorage.removeItem(RELOADED_FOR);
  vi.stubGlobal("EventSource", NoES);
});
afterEach(() => {
  vi.useRealTimers();
  Object.assign(BUNDLE, realBundle);
  Reflect.deleteProperty(navigator, "clipboard");
  Reflect.deleteProperty(navigator, "serviceWorker");
  vi.unstubAllGlobals();
});

describe("Settings > About", () => {
  it("shows the server's and this page's facts and passes axe", async () => {
    routes();
    const { container } = go("/settings/about");
    expect(await screen.findByText("v0.5.0-beta.1")).toBeInTheDocument();
    expect(screen.getByText("0123456789abcdef0123456789abcdef01234567")).toBeInTheDocument();
    expect(screen.queryByText("go1.27.0 (linux/amd64)")).toBeNull(); // technical rows are in the debug info only
    expect(screen.getByText("Database schema")).toBeInTheDocument();
    expect(screen.getByText("Web build in this page")).toBeInTheDocument();
    expect(await axe(container)).toHaveNoViolations();
  });

  it("stacks each label over its value in a narrow pane, and gives the values at least 60% of a wide one", async () => {
    routes();
    go("/settings/about");
    const label = await screen.findByText("Web build in this page");
    const row = label.parentElement!;
    const dl = row.parentElement!;
    // jsdom applies no container query: the classes are the layout. Narrow: one column, the row a column of its own.
    expect(row.className).toMatch(/(^| )flex-col( |$)/);
    expect(dl.parentElement!.className).toMatch(/(^| )@container( |$)/);
    expect(dl.className).not.toMatch(/(^| )grid-cols-\[auto/);
    // Wide: two columns, the label's no wider than 40%, and a value breaks inside a word only when the word is longer than its line.
    expect(dl.className).toContain("@[28rem]:grid-cols-[fit-content(40%)_1fr]");
    expect(row.className).toContain("@[28rem]:contents");
    expect(label.nextElementSibling!.className).toMatch(/(^| )break-words( |$)/);
  });

  it("lists the keys, the arrow keys, Home, End, Page up and down, Enter and Esc, and none that is a single letter", async () => {
    routes();
    const { container } = go("/settings/about");
    const section = (await screen.findByRole("heading", { level: 2, name: "Keyboard" })).closest("section") as HTMLElement;
    const keys = [...section.querySelectorAll("kbd")].map((k) => k.textContent ?? "");
    expect(keys).toEqual(expect.arrayContaining(["Up arrow", "Down arrow", "Home", "End", "Page up", "Page down", "Enter", "Esc"]));
    expect(keys.filter((k) => k.length === 1)).toEqual([]);
    expect(section).toHaveTextContent(/In the search box, leave the box\. Otherwise, leave the article you are reading and return to its list/);
    expect(section).toHaveTextContent(/In the sidebar, open the list of the feed or folder that has focus/);
    expect(section).toHaveTextContent(/Right opens a closed folder or moves into an open one; Left closes an open folder or moves to the folder that holds the item/);
    expect(section).toHaveTextContent(/first or last item in the sidebar/);
    expect(await axe(container)).toHaveNoViolations();
  });

  it("still lists the keys when the version details cannot be loaded", async () => {
    routes({ "GET /api/about": () => json({ error: "boom", message: "boom" }, 500) });
    go("/settings/about");
    expect(await screen.findByText(/Couldn't load the version details/)).toBeInTheDocument();
    expect(await screen.findByRole("heading", { level: 2, name: "Keyboard" })).toBeInTheDocument();
    expect(screen.getByText("Page down")).toBeInTheDocument();
  });

  it("lists the old variables that are still set and can be removed, and says nothing when there are none", async () => {
    routes({ "GET /api/about": () => json({ ...ABOUT, legacy_env: ["KIPPLE_FETCH_WORKERS", "KIPPLE_USERNAME"] }) });
    const first = go("/settings/about");
    const note = (await screen.findByText(/you can remove them/)).closest("[data-tone]") as HTMLElement;
    expect(note).toHaveTextContent("KIPPLE_FETCH_WORKERS");
    expect(note).toHaveTextContent("KIPPLE_USERNAME");
    expect(note).not.toHaveTextContent(/\bset (a|the) (environment )?variable/i);
    // No instruction to set or export a KIPPLE_ variable, in the text outside the list items.
    const prose = Array.from(note.querySelectorAll("p")).map((e) => e.textContent ?? "").join(" ");
    expect(prose).not.toMatch(/\b(set|export|define)\b.*KIPPLE_/i);
    first.unmount();
    routes();
    go("/settings/about");
    await screen.findByRole("heading", { level: 2, name: "Keyboard" });
    expect(screen.queryByText(/you can remove them/)).toBeNull();
  });

  it("Copy debug info shows the block, then copies it", async () => {
    routes();
    const writeText = vi.fn().mockResolvedValue(undefined);
    go("/settings/about");
    const user = userEvent.setup();
    setClipboard({ writeText }); // after setup(): user-event installs a clipboard of its own
    await user.click(await screen.findByRole("button", { name: "Copy debug info" }));
    const box = (await screen.findByRole("textbox", { name: "Debug info" })) as HTMLTextAreaElement;
    expect(box.value.split("\n")[0]).toBe("Kipple debug info");
    expect(box.value).toContain("Version: v0.5.0-beta.1");
    expect(box.value).toContain("Commit: 0123456789abcdef0123456789abcdef01234567");
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(box.value));
    expect(await screen.findByText(/Copied\./)).toBeInTheDocument();
    // Nothing that identifies the person or the place.
    expect(box.value).not.toMatch(/admin|password:|@/i);
  });

  it("when the browser refuses to copy, the block stays on screen to copy by hand", async () => {
    routes();
    go("/settings/about");
    const user = userEvent.setup();
    setClipboard({ writeText: vi.fn().mockRejectedValue(new Error("denied")) });
    await user.click(await screen.findByRole("button", { name: "Copy debug info" }));
    expect(await screen.findByText(/would not copy it/)).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Debug info" })).toBeInTheDocument();
  });

  it("What's new opens the latest releases from the changelog", async () => {
    routes();
    go("/settings/about");
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "What's new" }));
    expect(await screen.findByRole("dialog", { name: "What's new in Kipple" })).toBeInTheDocument();
    expect(screen.getByText("A wizard for a first run.")).toBeInTheDocument();
    expect(screen.getByText("A fix from the old version.")).toBeInTheDocument();
  });

  it("closing What's new gives focus back to the button that opened it", async () => {
    routes();
    go("/settings/about");
    const user = userEvent.setup();
    const button = await screen.findByRole("button", { name: "What's new" });
    await user.click(button);
    await screen.findByRole("dialog", { name: "What's new in Kipple" });
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(button).toHaveFocus());
  });

  it("closing it with the Close button does the same", async () => {
    routes();
    go("/settings/about");
    const user = userEvent.setup();
    const button = await screen.findByRole("button", { name: "What's new" });
    await user.click(button);
    await user.click(await screen.findByRole("button", { name: "Close" }));
    await waitFor(() => expect(button).toHaveFocus());
  });
});

describe("a newer web build on the server", () => {
  const served = (web_build: string, headers: Record<string, string> = {}) => routes({ "GET /api/bootstrap": () => json({ ...bootstrap, web_build }, 200, headers) });

  /** One life of the page: the app, with the quiet updates running. */
  function launch(reload: () => void) {
    serverBuildStore.set(null);
    const client = makeQueryClient({ retry: false });
    const stop = startQuietUpdates(client, { unsent: async () => false, reload });
    window.history.replaceState({ idx: 0 }, "", "/l/unread");
    const view = render(<App client={client} />);
    return () => {
      stop();
      view.unmount();
    };
  }

  it("reloads the launch once, says nothing, and does not reload again when it lands on the same old page", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    BUNDLE.build = "aaaaaaaaaa";
    served("bbbbbbbbbb");
    const reload = vi.fn();
    const end = launch(reload);
    await waitFor(() => expect(reload).toHaveBeenCalledOnce());
    expect(screen.queryByRole("button", { name: "Reload" })).toBeNull();
    expect(offlineStore.get().updateReady).toBe(false);
    end();

    const again = launch(reload); // the reload came back with the old shell
    await screen.findByRole("main");
    await waitFor(() => expect(serverBuildStore.get()?.newer).toBe("bbbbbbbbbb"));
    await vi.advanceTimersByTimeAsync(20);
    expect(reload).toHaveBeenCalledOnce();
    again();
  });

  it("is not seen when the builds match, when the server reports none, or by a development bundle", async () => {
    BUNDLE.build = "aaaaaaaaaa";
    served("aaaaaaaaaa");
    const first = go("/");
    await waitFor(() => expect(serverBuildStore.get()).toEqual({ newer: null }));
    first.unmount();

    serverBuildStore.set(null);
    routes({ "GET /api/bootstrap": () => json(bootstrap) }); // an older server: no web_build
    const second = go("/");
    await waitFor(() => expect(serverBuildStore.get()).toEqual({ newer: null }));
    second.unmount();

    serverBuildStore.set(null);
    BUNDLE.build = "dev";
    served("bbbbbbbbbb");
    go("/");
    await waitFor(() => expect(serverBuildStore.get()).toEqual({ newer: null }));
  });

  it("is not read from the worker's stored copy of the bootstrap", async () => {
    BUNDLE.build = "aaaaaaaaaa";
    served("bbbbbbbbbb", { "X-Kipple-Cache": "1" });
    go("/");
    await screen.findByRole("main");
    expect(serverBuildStore.get()).toBeNull();
  });
});

describe("Settings > About, builds and the worker", () => {
  const about = (web_build: string) => routes({ "GET /api/about": () => json({ ...ABOUT, web_build }) });

  const controllerOf = (build: string | null) =>
    build === null ? null : { postMessage: (m: { type: string }, ports: MessagePort[]) => m.type === "build" && ports[0]!.postMessage(build) };

  function worker(controllerBuild: string | null, registration: object = {}) {
    const sw = Object.assign(new EventTarget(), { controller: controllerOf(controllerBuild), getRegistration: async () => registration });
    Object.defineProperty(navigator, "serviceWorker", { value: sw, configurable: true });
    return sw;
  }

  it("offers Reload when the server's web build differs from the page's, and reloads on it", async () => {
    BUNDLE.build = "aaaaaaaaaa";
    about("bbbbbbbbbb");
    const postMessage = vi.fn();
    worker(null, { waiting: { postMessage } });
    go("/settings/about");
    expect(await screen.findByText("This page and the server have different web builds.")).toBeInTheDocument();
    expect(screen.getByText("bbbbbbbbbb")).toBeInTheDocument();
    expect(screen.getByText(/\(aaaaaaaaaa\)/)).toBeInTheDocument();
    const user = userEvent.setup();
    const reload = vi.fn();
    vi.stubGlobal("location", { ...window.location, reload });
    await user.click(screen.getByRole("button", { name: "Reload" }));
    await waitFor(() => expect(reload).toHaveBeenCalledOnce());
    expect(postMessage).toHaveBeenCalledWith({ type: "skip-waiting" });
  });

  it("still shows this page's build and the worker when the version details cannot be loaded", async () => {
    BUNDLE.build = "aaaaaaaaaa";
    worker("aaaaaaaaaa");
    routes({ "GET /api/about": () => json({ error: "boom", message: "boom" }, 500) });
    go("/settings/about");
    expect(await screen.findByText(/Couldn't load the version details/)).toBeInTheDocument();
    expect(await screen.findByText("Web build in this page")).toBeInTheDocument();
    expect(screen.getByText(/\(aaaaaaaaaa\)/)).toBeInTheDocument();
    expect(screen.getByText(/In control: build aaaaaaaaaa\./)).toBeInTheDocument();
    expect(screen.queryByText("Web build on the server")).toBeNull();
    expect(screen.queryByRole("button", { name: "Copy debug info" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Reload" })).toBeNull();
  });

  it("offers none when they are the same", async () => {
    BUNDLE.build = "aaaaaaaaaa";
    about("aaaaaaaaaa");
    go("/settings/about");
    await screen.findByText("Web build in this page");
    expect(screen.queryByRole("button", { name: "Reload" })).toBeNull();
  });

  it("shows the worker in control, what is waiting or installing, and the same-build reinstalls since the page loaded", async () => {
    worker("aaaaaaaaaa", { waiting: {}, installing: null });
    routes();
    go("/settings/about");
    expect(await screen.findByText("In control: build aaaaaaaaaa. Installing: no. Waiting: yes.")).toBeInTheDocument();
    const reinstalls = screen.getByText("Same-build reinstalls since this page loaded").nextElementSibling;
    expect(reinstalls).toHaveTextContent("0");
    act(() => sameBuildReinstallsStore.set(2));
    await waitFor(() => expect(screen.getByText("Same-build reinstalls since this page loaded").nextElementSibling).toHaveTextContent("2"));
  });

  it("reads the worker again when another build takes control, without counting it as a reinstall", async () => {
    const sw = worker("aaaaaaaaaa", { installing: {} });
    routes();
    go("/settings/about");
    expect(await screen.findByText("In control: build aaaaaaaaaa. Installing: yes. Waiting: no.")).toBeInTheDocument();
    sw.controller = controllerOf("bbbbbbbbbb");
    sw.getRegistration = async () => ({});
    act(() => void sw.dispatchEvent(new Event("controllerchange")));
    expect(await screen.findByText("In control: build bbbbbbbbbb. Installing: no. Waiting: no.")).toBeInTheDocument();
    expect(screen.getByText("Same-build reinstalls since this page loaded").nextElementSibling).toHaveTextContent("0");
  });
});

describe("What's new after an upgrade", () => {
  const withSeen = (seen: string, feeds = bootstrap.feeds) => ({ ...bootstrap, feeds, settings: { ...bootstrap.settings, "ui.whats_new_seen": seen } });

  it("shows the releases since the last one seen, once, and remembers the running version on close", async () => {
    BUNDLE.version = "v0.5.0";
    const r = routes({
      "GET /api/bootstrap": () => json(withSeen("0.3.0")),
      "PATCH /api/settings": () => json(settingsBody),
    });
    go("/");
    const dialog = await screen.findByRole("dialog", { name: "What's new in Kipple" });
    expect(dialog).toHaveTextContent("A wizard for a first run.");
    expect(dialog).toHaveTextContent("A fix from the old version.");
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Close" }));
    await waitFor(() => {
      const patch = r.calls.find((c) => c.method === "PATCH" && c.url.pathname === "/api/settings");
      expect(JSON.parse(String(patch?.init?.body))).toEqual({ "ui.whats_new_seen": "v0.5.0" });
    });
    expect(screen.queryByRole("dialog", { name: "What's new in Kipple" })).toBeNull();
  });

  it("does not show when the running version was already seen, or for a development bundle", async () => {
    BUNDLE.version = "v0.5.0";
    const r = routes({ "GET /api/bootstrap": () => json(withSeen("v0.5.0")) });
    const first = go("/");
    await screen.findByRole("main");
    expect(screen.queryByRole("dialog")).toBeNull();
    first.unmount();

    BUNDLE.version = "dev";
    r.fn.mockClear();
    routes({ "GET /api/bootstrap": () => json(withSeen("0.3.0")) });
    go("/");
    await screen.findByRole("main");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("does not show for an account that already has the running version on record, with feeds", async () => {
    BUNDLE.version = "v0.5.0";
    const r = routes({
      "GET /api/bootstrap": () => json(withSeen("v0.5.0")), // a new account is created with this on record (the server's contract; internal/store tests it)
      "PATCH /api/settings": () => json(settingsBody),
    });
    go("/");
    await screen.findByRole("main");
    expect(bootstrap.feeds.length).toBeGreaterThan(0);
    expect(screen.queryByRole("dialog", { name: "What's new in Kipple" })).toBeNull();
    expect(r.calls.some((c) => c.method === "PATCH")).toBe(false);
  });

  it("shows the current release to an account that has no record (it predates the setting)", async () => {
    BUNDLE.version = "v0.5.0";
    routes({ "GET /api/bootstrap": () => json(withSeen("")) });
    go("/");
    expect(await screen.findByRole("dialog", { name: "What's new in Kipple" })).toBeInTheDocument();
  });
});
