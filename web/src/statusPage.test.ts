import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { wipeOfflineData } from "@/lib/offline";

// The status page the server has of its own (/_status) comes without the app and signs out by itself, so what the app
// clears on this device when you sign out is written there a second time. This keeps the two the same.
it("a sign-out on the status page clears what the app's own sign-out clears", async () => {
  const cleared = async (signOut: () => Promise<unknown>) => {
    const caches = { delete: vi.fn(async (_name: string) => true) };
    vi.stubGlobal("caches", caches);
    for (const key of ["kipple-offline-counts", "kipple.stats.q.17", "kipple.stats.q.18", "kipple.stats.queue.v1", "kipple.something-else"]) localStorage.setItem(key, "{}");
    await signOut();
    return { caches: caches.delete.mock.calls.map(([name]) => name).sort(), kept: Object.keys(localStorage).sort() };
  };
  const byTheApp = await cleared(wipeOfflineData);
  expect(byTheApp).toEqual({ caches: ["kipple-data", "kipple-images", "kipple-images-2"], kept: ["kipple.something-else"] });

  const answers: Record<string, unknown> = { "/api/health/feeds": { feeds: [], unread_total: 0 }, "/api/status": { runs: [], inflight: 0 } };
  vi.stubGlobal("fetch", async (path: string) => (typeof answers[path] === "number" ? new Response(answers[path] === 204 ? null : "{}", { status: answers[path] }) : new Response(JSON.stringify(answers[path] ?? {}))));
  vi.stubGlobal("EventSource", class { addEventListener() {} close() {} });
  const queue = { deleteDatabase: vi.fn() };
  vi.stubGlobal("indexedDB", queue);
  document.body.innerHTML = readFileSync("../internal/web/status.html", "utf8");
  new Function(readFileSync("../internal/web/status.js", "utf8"))();
  await vi.waitFor(() => expect(document.getElementById("app")!.hidden).toBe(false));

  // A sign-out the server could not do, or that a sign-in proxy answered with its own page (a 200), leaves the session,
  // and so everything on this device.
  for (const status of [503, 200]) {
    answers["/api/auth/logout"] = status;
    localStorage.setItem("kipple.stats.q.17", "{}");
    document.getElementById("logout")!.click();
    await vi.waitFor(() => expect(document.getElementById("err")!.textContent).toBe(`Sign-out failed (${status}).`));
    expect([document.getElementById("app")!.hidden, queue.deleteDatabase.mock.calls.length, localStorage.getItem("kipple.stats.q.17")]).toEqual([false, 0, "{}"]);
  }
  const answer = globalThis.fetch;
  vi.stubGlobal("fetch", () => Promise.reject(new TypeError("offline")));
  document.getElementById("logout")!.click();
  await vi.waitFor(() => expect(document.getElementById("err")!.textContent).toBe("Sign-out failed: cannot reach the server."));
  vi.stubGlobal("fetch", answer);

  answers["/api/auth/logout"] = 204;
  const byThePage = await cleared(async () => {
    document.getElementById("logout")!.click();
    await vi.waitFor(() => expect(document.getElementById("login")!.hidden).toBe(false));
  });
  expect(byThePage).toEqual(byTheApp);
  expect(document.getElementById("err")!.textContent).toBe("");
  expect(queue.deleteDatabase).toHaveBeenCalledWith("kipple-offline");
});
