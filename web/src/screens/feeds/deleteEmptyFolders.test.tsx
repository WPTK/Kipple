import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { json, mockFetch } from "@/test/mockApi";
import { DeleteEmptyFoldersDialog } from "./DeleteEmptyFoldersDialog";

afterEach(() => vi.unstubAllGlobals());

const ui = (onClose = () => undefined) => (
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <DeleteEmptyFoldersDialog onClose={onClose} />
  </QueryClientProvider>
);

const list = {
  folders: [
    { id: "5", path: ["Tech"], filters: 1 },
    { id: "6", path: ["Tech", "Apple"], filters: 1 },
    { id: "7", path: ["Old"], filters: 0 },
  ],
};

describe("the delete empty folders dialog", () => {
  it("names every folder by its full path and says how many filters go with them", async () => {
    mockFetch({ "GET /api/folders/empty": () => json(list) });
    render(ui());
    expect(await screen.findByText("Tech › Apple")).toBeInTheDocument();
    expect(screen.getByText("Old")).toBeInTheDocument();
    expect(screen.getByText(/Their 2 filters are deleted too\. This can't be undone\./)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Delete 3 folders" })).toBeEnabled();
  });

  it("leaves the filter sentence out when no folder has a filter", async () => {
    mockFetch({ "GET /api/folders/empty": () => json({ folders: [{ id: "7", path: ["Old"], filters: 0 }] }) });
    render(ui());
    expect(await screen.findByRole("button", { name: "Delete 1 folder" })).toBeEnabled();
    expect(screen.queryByText(/filter/)).toBeNull();
    expect(screen.getByText("This can't be undone.")).toBeInTheDocument();
  });

  it("deletes every listed folder in one call and closes", async () => {
    const onClose = vi.fn();
    const { calls } = mockFetch({
      "GET /api/folders/empty": () => json(list),
      "POST /api/folders/delete-empty": () => json({ deleted: ["5", "6", "7"], skipped: [] }),
      "GET /api/bootstrap": () => json({}),
    });
    render(ui(onClose));
    await userEvent.setup().click(await screen.findByRole("button", { name: "Delete 3 folders" }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    const post = calls.filter((c) => c.method === "POST");
    expect(post).toHaveLength(1);
    expect(JSON.parse(String(post[0]!.init?.body))).toEqual({ ids: ["5", "6", "7"] });
  });

  it("says so when no folder is empty and offers no delete", async () => {
    mockFetch({ "GET /api/folders/empty": () => json({ folders: [] }) });
    render(ui());
    expect(await screen.findByText("No folders are empty.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Delete folders" })).toBeDisabled();
  });
});
