import type { ReactElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Feed } from "@/api/types";
import { json, mockFetch } from "@/test/mockApi";
import { DeleteDialog, DeleteFolderDialog, deleteCopy } from "./BulkActions";

afterEach(() => vi.unstubAllGlobals());

const feed = (id: string): Feed => ({ id, title: `Feed ${id}`, folder_id: "1", status: "ok", unread: 0 }) as Feed;

describe("the bulk delete dialog", () => {
  it("keeps its total fixed while the live selection changes, and deletes the whole set in one call", async () => {
    let release: () => void = () => undefined;
    const held = new Promise<void>((r) => (release = r));
    const { calls } = mockFetch({
      "POST /api/feeds/delete": async () => (await held, new Response(JSON.stringify({ deleted: 3 }), { status: 200, headers: { "Content-Type": "application/json" } })),
    });
    const ui = (feeds: Feed[]) => (
      <QueryClientProvider client={new QueryClient()}>
        <DeleteDialog feeds={feeds} onClose={() => undefined} onDone={() => undefined} />
      </QueryClientProvider>
    );
    const all = [feed("1"), feed("2"), feed("3")];
    const { rerender } = render(ui(all));
    await userEvent.setup().click(screen.getByRole("button", { name: "Delete 3 feeds" }));
    await screen.findByRole("progressbar", { name: "Deleting feeds" });
    expect(screen.getByText(/Deleting 3 feeds\. This keeps going on the server if you close this page/)).toBeInTheDocument();
    // The screen's selection changes underneath; the dialog still deletes what it showed.
    rerender(ui(all.slice(1)));
    expect(screen.getByRole("dialog", { name: "Delete 3 feeds?" })).toBeInTheDocument();
    release();
    await waitFor(() => expect(calls.filter((c) => c.url.pathname === "/api/feeds/delete")).toHaveLength(1));
    expect(JSON.parse(String(calls.find((c) => c.url.pathname === "/api/feeds/delete")!.init?.body))).toEqual({ ids: ["1", "2", "3"], delete_starred: false });
  });
});

describe("deleteCopy", () => {
  it("reads right for one feed", () => {
    const c = deleteCopy(1, 2);
    expect(c.feeds).toBe("feed");
    expect(c.consequence).toBe("Removes its articles, apart from starred ones kept in the Archive. This can't be undone.");
    expect(c.button).toBe("Delete feed");
    expect(c.starredWarning).toBe("This feed holds 2 starred articles. By default they are kept in the Archive.");
    expect(deleteCopy(1, 1).starredWarning).toBe("This feed holds 1 starred article. By default it is kept in the Archive.");
    expect(c.noStarred).toBe("This feed has no starred articles.");
  });
  it("reads right for several feeds", () => {
    const c = deleteCopy(3, 4);
    expect(c.feeds).toBe("feeds");
    expect(c.consequence).toBe("Removes their articles, apart from starred ones kept in the Archive. This can't be undone.");
    expect(c.button).toBe("Delete 3 feeds");
    expect(c.starredWarning).toBe("These feeds hold 4 starred articles in total. By default they are kept in the Archive.");
    expect(c.noStarred).toBe("None of these feeds has starred articles.");
  });
  it("states what goes and names the outcome once the articles are counted", () => {
    expect(deleteCopy(1, 2, false, 312).consequence).toBe("Removes 310 articles. This can't be undone.");
    expect(deleteCopy(1, 2, false, 312).button).toBe("Delete feed and 310 articles");
    // Ticking "Delete starred articles too" adds the starred ones to what goes.
    expect(deleteCopy(1, 2, true, 312).button).toBe("Delete feed and 312 articles");
    expect(deleteCopy(3, 0, false, 1).button).toBe("Delete 3 feeds and 1 article");
    expect(deleteCopy(1, 0, false, 0)).toMatchObject({ consequence: "Removes no articles. This can't be undone.", button: "Delete feed" });
  });
  it("follows the delete-starred box and says nothing about starred when there are none", () => {
    expect(deleteCopy(1, 2, true).consequence).toBe("Removes its articles, starred ones too. This can't be undone.");
    expect(deleteCopy(3, 4, true).starredWarning).toBe("These feeds hold 4 starred articles in total. They are deleted too.");
    expect(deleteCopy(1, 1, true).starredWarning).toBe("This feed holds 1 starred article. It is deleted too.");
    expect(deleteCopy(1, 0).consequence).toBe("Removes its articles. This can't be undone.");
    expect(deleteCopy(1, 0).consequence).not.toMatch(/sync apps/);
  });
  it("changes the dialog's words when the box is ticked", async () => {
    mockFetch({});
    render(
      <QueryClientProvider client={new QueryClient()}>
        <DeleteDialog feeds={[{ ...feed("1"), starred_count: 2 } as Feed]} onClose={() => undefined} onDone={() => undefined} />
      </QueryClientProvider>,
    );
    expect(screen.getByText(/apart from starred ones kept in the Archive/)).toBeInTheDocument();
    await userEvent.setup().click(screen.getByRole("checkbox", { name: /Delete starred articles too/ }));
    expect(screen.queryByText(/kept in the Archive/)).toBeNull();
    expect(screen.getByText(/Removes its articles, starred ones too/)).toBeInTheDocument();
    expect(screen.getByText("This feed holds 2 starred articles. They are deleted too.")).toBeInTheDocument();
  });
  it("shows the single-feed copy in the dialog", () => {
    mockFetch({});
    render(
      <QueryClientProvider client={new QueryClient()}>
        <DeleteDialog feeds={[{ ...feed("1"), starred_count: 2 } as Feed]} onClose={() => undefined} onDone={() => undefined} />
      </QueryClientProvider>,
    );
    expect(screen.getByRole("dialog", { name: "Delete Feed 1?" })).toBeInTheDocument();
    expect(screen.getByText(/Removes its articles, apart from starred ones kept in the Archive. This can't be undone./)).toBeInTheDocument();
    expect(screen.getByText(/This feed holds 2 starred articles\./)).toBeInTheDocument();
  });
  it("tells one of two same-named feeds apart by its address, and names a feed without one only once", () => {
    mockFetch({});
    const twin = (id: string, hint: string) => ({ ...feed(id), title: "NASA", address_hint: hint }) as Feed;
    const ui = (f: Feed) => (
      <QueryClientProvider client={new QueryClient()}>
        <DeleteDialog feeds={[f]} onClose={() => undefined} onDone={() => undefined} />
      </QueryClientProvider>
    );
    const { unmount } = render(ui(twin("1", "nasa.gov/rss/a")));
    expect(screen.getByRole("dialog", { name: "Delete NASA?" })).toBeInTheDocument();
    expect(screen.getByRole("list", { name: "Feeds to delete" })).toHaveTextContent("NASA (nasa.gov/rss/a)");
    unmount();
    render(ui(feed("3")));
    expect(screen.getByRole("dialog", { name: "Delete Feed 3?" })).toBeInTheDocument();
    expect(screen.queryByRole("list", { name: "Feeds to delete" })).toBeNull();
  });
});

describe("the filters a delete takes along", () => {
  const filters = [
    { id: "1", scope: "feed", feed_id: "1", folder_id: null },
    { id: "2", scope: "feed", feed_id: "2", folder_id: null },
    { id: "3", scope: "folder", feed_id: null, folder_id: "5" },
    { id: "4", scope: "folder", feed_id: null, folder_id: "6" },
    { id: "5", scope: "folder", feed_id: null, folder_id: "9" },
    { id: "6", scope: "global", feed_id: null, folder_id: null },
  ];
  const show = async (ui: ReactElement) => {
    const { calls } = mockFetch({ "GET /api/filters": () => json({ filters }) });
    const qc = new QueryClient();
    render(<QueryClientProvider client={qc}>{ui}</QueryClientProvider>);
    await waitFor(() => expect(calls.length > 0 && qc.isFetching()).toBe(0));
  };
  const nothing = () => undefined;

  it.each([
    [["1"], "Its 1 filter is deleted too."],
    [["1", "2", "3"], "Their 2 filters are deleted too."],
    [["3"], null],
    [["3", "4"], null],
  ])("of feeds %j: %s", async (ids, text) => {
    await show(<DeleteDialog feeds={ids.map(feed)} onClose={nothing} onDone={nothing} />);
    if (text) expect(await screen.findByText(text)).toBeInTheDocument();
    else expect(screen.queryByText(/deleted too/)).toBeNull();
  });

  it("of a folder: those of its subfolders, and those of its feeds only when the feeds go too", async () => {
    await show(<DeleteFolderDialog folder={{ id: "5", name: "Tech", position: 0, is_default: false, unread: 0 }} title="Delete?" keepText="Its feeds move." folders={["5", "6"]} feeds={[feed("1")]} onClose={nothing} />);
    expect(await screen.findByText("Its 2 filters are deleted too.")).toBeInTheDocument();
    await userEvent.setup().click(screen.getByRole("radio", { checked: false }));
    expect(await screen.findByText("Their 3 filters are deleted too.")).toBeInTheDocument();
  });
});
