import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router";
import { makeQueryClient } from "@/App";
import { authStore } from "@/api/client";
import { initialLive, liveStore } from "@/api/events";
import type { HealthFeed, HealthResponse } from "@/api/admin";
import type { Feed } from "@/api/types";
import { bootstrap, json, mockFetch, pageOf } from "@/test/mockApi";
import { HealthScreen } from "./HealthScreen";

// The Feed health header on a narrow phone: the title keeps its room because the buttons beside it show only their icons
// (a unit test cannot measure width; web/uat/phone-header.mjs, check H1, measures the title in a browser).

class NoES {
  addEventListener() {}
  close() {}
}

class NoIO {
  observe() {}
  unobserve() {}
  disconnect() {}
  takeRecords() {
    return [];
  }
}
const name = (n: number) => `Feed ${String(n).padStart(3, "0")}`;
const row = (n: number): HealthFeed => ({
  id: String(n),
  title: name(n),
  url: `https://feed${n}.test/rss`,
  url_original: null,
  status: "ok",
  redirect_pending: false,
  notices: [],
  enabled: true,
  disabled_reason: null,
  last_success_at: 1000,
  last_fetch_at: 1000,
  last_error_at: null,
  last_error_class: null,
  last_error: null,
  last_status: 200,
  consecutive_failures: 0,
  current_delay_s: 1800,
  next_fetch_at: 5000,
  redirect_to: null,
  redirect_kind: null,
  redirect_count: 0,
  redirect_owner: null,
  last_new_items_at: 1000,
  trimmed_unread_count: 0,
  trimmed_unread_since: null,
  host_throttled_until: null,
});
const HEALTH: HealthResponse = {
  feeds: [row(1), row(2)],
  reader_last_seen_at: null,
  snapshot: { last_at: null, last_error: null },
  clock: { ahead_s: 0 },
  db: { db_bytes: 1000, wal_bytes: 0, backup_bytes: 0, imgcache_bytes: 0 },
  unread_total: 0,
};
const BOOT_FEEDS = HEALTH.feeds.map(
  (f) => ({ id: f.id, folder_id: "1", title: f.title, site_url: f.url, icon: null, unread: 0, status: f.status, fulltext: false, retention: null, interval_minutes: null, is_archive: false, starred_count: 0 }) as unknown as Feed,
);

beforeEach(() => {
  authStore.set("unknown");
  liveStore.set(initialLive);
  vi.stubGlobal("EventSource", NoES);
  vi.stubGlobal("IntersectionObserver", NoIO);
  mockFetch({
    "GET /api/bootstrap": () => json({ ...bootstrap, feeds: BOOT_FEEDS }),
    "GET /api/items": () => json(pageOf([])),
    "GET /api/health/feeds": () => json(HEALTH),
  });
  render(
    <QueryClientProvider client={makeQueryClient({ retry: false })}>
      <MemoryRouter initialEntries={["/health"]}>
        <HealthScreen />
      </MemoryRouter>
    </QueryClientProvider>,
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

/** The words inside a button that tailwind hides below a width: the classes say from which width they show. */
const words = (button: HTMLElement) => button.querySelector("span");

describe("the Feed health header on a phone", () => {
  it("shows the Update list and Select buttons as icons only below 560 px, with their names kept", async () => {
    await screen.findByRole("searchbox", { name: "Search feeds" });
    const update = screen.getByRole("button", { name: "Update list" });
    expect(words(update)?.className).toContain("hidden");
    expect(words(update)?.className).toContain("min-[560px]:inline");
    const select = screen.getByRole("button", { name: "Select" });
    expect(words(select)?.className).toContain("hidden");
  });

  it("keeps Update list icon-only in Select mode, and Done shows its word only from 380 px", async () => {
    await screen.findByRole("searchbox", { name: "Search feeds" });
    await userEvent.setup().click(screen.getByRole("button", { name: "Select" }));
    const update = screen.getByRole("button", { name: "Update list" });
    expect(words(update)?.className).toContain("min-[560px]:inline");
    const done = screen.getByRole("button", { name: "Done" });
    expect(words(done)?.className).toContain("min-[380px]:inline");
  });
});
