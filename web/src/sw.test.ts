import { describe, expect, it, vi } from "vitest";
import swSource from "../sw/sw.js?raw";
import { SIGN_IN_RELOAD } from "@/lib/reload";

// Runs web/sw/sw.js against a fake worker scope: an in-memory CacheStorage and a scripted network.

const ORIGIN = "https://kipple.test";
/** The web build id stamped into the worker under test. */
const WEB = "web0000001";
type Handler = (e: unknown) => void;

function abs(r: string | { url: string }): string {
  return new URL(typeof r === "string" ? r : r.url, ORIGIN).href;
}

interface Stored {
  status: number;
  statusText: string;
  headers: [string, string][];
  body: string;
  redirected: boolean;
}

function fakeCache() {
  const m = new Map<string, Stored>();
  return {
    async put(req: string | { url: string }, res: Response) {
      // Cache.put rejects a response whose body was read or is held by a reader, so a copy the worker took must be a clone.
      if (res.bodyUsed || res.body?.locked) throw new TypeError("the response body is already used");
      m.set(abs(req), { status: res.status, statusText: res.statusText, headers: [...res.headers.entries()], body: await res.text(), redirected: res.redirected });
    },
    async match(req: string | { url: string }) {
      const s = m.get(abs(req));
      if (!s) return undefined;
      const res = new Response(s.body, { status: s.status, statusText: s.statusText, headers: s.headers });
      return s.redirected ? Object.defineProperty(res, "redirected", { value: true }) : res;
    },
    async keys() {
      return [...m.keys()].map((url) => ({ url }));
    },
    async delete(req: string | { url: string }) {
      return m.delete(abs(req));
    },
  };
}

/**
 * `attached`: a deleted cache's open handles still write under its name (as if the worker opened it again by name
 * after the delete). The spec orphans such handles, but a request that opens the cache after a clear, or an engine
 * that does not orphan, lands in the same place, so the worker must not rely on orphaning.
 */
function setup(precache: string[] = [], build = "0000000000001-aaaa", opts: { attached?: boolean } = {}) {
  const stores = new Map<string, ReturnType<typeof fakeCache>>();
  const handles = new Map<string, ReturnType<typeof fakeCache>>();
  const open = (name: string) => {
    if (!stores.has(name)) stores.set(name, (opts.attached && handles.get(name)) || fakeCache());
    handles.set(name, stores.get(name)!);
    return stores.get(name)!;
  };
  const caches = {
    open: async (n: string) => open(n),
    keys: async () => [...stores.keys()],
    delete: async (n: string) => {
      const c = stores.get(n);
      if (opts.attached && c) {
        for (const k of await c.keys()) await c.delete(k.url);
        const put = c.put.bind(c);
        // A put through the old handle files the entry under the name again.
        c.put = async (req, res) => {
          stores.set(n, c);
          await put(req, res);
        };
      }
      return stores.delete(n);
    },
    match: async (req: { url: string }, o: { cacheName?: string } = {}) => {
      if (o.cacheName !== undefined) return stores.get(o.cacheName)?.match(req);
      for (const c of stores.values()) {
        const hit = await c.match(req);
        if (hit) return hit;
      }
      return undefined;
    },
  };
  const handlers = new Map<string, Handler>();
  let skipped = 0;
  const self = {
    location: { origin: ORIGIN },
    addEventListener: (t: string, f: Handler) => handlers.set(t, f),
    skipWaiting: async () => {
      skipped++;
    },
    clients: { claim: async () => {} },
  };
  let network: (url: string) => Promise<Response> = async () => {
    throw new TypeError("offline");
  };
  const asked: { url: string; init?: RequestInit }[] = [];
  const fetchFn = (input: string | { url: string }, init?: RequestInit) => {
    asked.push({ url: abs(input), init });
    return network(abs(input));
  };
  const src = swSource.replace('/*BUILD*/ "dev"', JSON.stringify(build)).replace('/*WEB*/ "dev"', JSON.stringify(WEB)).replace("/*PRECACHE*/ []", JSON.stringify(precache));
  new Function("self", "caches", "fetch", src)(self, caches, fetchFn);

  const waits: Promise<unknown>[] = [];
  const settle = async () => {
    while (waits.length) await waits.shift();
  };
  return {
    stores,
    asked,
    skipped: () => skipped,
    setNetwork: (f: (url: string) => Promise<Response> | Response) => (network = async (u) => f(u)),
    lifecycle: async (type: "install" | "activate", extra: Record<string, unknown> = {}) => {
      handlers.get(type)!({ waitUntil: (p: Promise<unknown>) => waits.push(p), ...extra });
      await settle();
    },
    message: async (data: unknown, ports: unknown[] = []) => {
      handlers.get("message")!({ data, ports, waitUntil: (p: Promise<unknown>) => waits.push(p) });
      await settle();
    },
    /** Fire a fetch event; undefined when the worker left the request to the browser. */
    fetch: async (url: string, init: { method?: string; mode?: string; headers?: Record<string, string> } = {}): Promise<Response | undefined> => {
      let answer: Promise<Response> | undefined;
      handlers.get("fetch")!({
        request: { method: init.method ?? "GET", url: abs(url), mode: init.mode ?? "cors", headers: new Headers(init.headers) },
        respondWith: (p: Promise<Response>) => (answer = p),
        waitUntil: (p: Promise<unknown>) => waits.push(p),
      });
      const res = answer ? await answer : undefined;
      await settle();
      return res;
    },
  };
}

const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { "Content-Type": "application/json" } });

/** An image as the proxy sends a thumbnail or an original: a long lifetime. */
const png = () => new Response("png", { headers: { "Cache-Control": "private, max-age=2592000, immutable" } });

describe("install and activate", () => {
  it("precaches the shell, all or nothing", async () => {
    const w = setup(["/", "/assets/a.js"]);
    w.setNetwork((u) => new Response("body of " + u));
    await w.lifecycle("install");
    expect(await (await w.stores.get("kipple-shell-0000000000001-aaaa")!.match("/assets/a.js"))!.text()).toBe(`body of ${ORIGIN}/assets/a.js`);

    const bad = setup(["/", "/assets/gone.js"]);
    bad.setNetwork((u) => (u.endsWith("gone.js") ? new Response("no", { status: 404 }) : new Response("ok")));
    await expect(bad.lifecycle("install")).rejects.toThrow("404");
    expect([...bad.stores.keys()]).toEqual([]); // no half-filled shell left for an offline launch to prefer
  });

  it("routes every write to the network without waking the worker (a beacon sent as the page unloads is lost otherwise)", async () => {
    const w = setup(["/"]);
    w.setNetwork(() => new Response("ok"));
    const addRoutes = vi.fn().mockResolvedValue(undefined);
    await w.lifecycle("install", { addRoutes });
    expect(addRoutes).toHaveBeenCalledWith({ condition: { not: { requestMethod: "GET" } }, source: "network" });
    expect(w.skipped()).toBe(1);
  });

  it("installs without the static routing API, and when registering the route fails", async () => {
    const a = setup(["/"]);
    a.setNetwork(() => new Response("ok"));
    await a.lifecycle("install");
    expect(a.skipped()).toBe(1);

    const b = setup(["/"]);
    b.setNetwork(() => new Response("ok"));
    await b.lifecycle("install", { addRoutes: vi.fn().mockRejectedValue(new TypeError("unsupported condition")) });
    expect(b.skipped()).toBe(1);
  });

  it("keeps this build's shell and the one before, drops older ones", async () => {
    const w = setup([], "0000000000004-dddd");
    for (const b of ["1", "2", "3", "4"]) w.stores.set(`kipple-shell-000000000000${b}-x`, fakeCache());
    w.stores.set("kipple-shell-0000000000004-dddd", fakeCache());
    w.stores.set("kipple-data", fakeCache());
    await w.lifecycle("activate");
    expect([...w.stores.keys()].sort()).toEqual(["kipple-data", "kipple-shell-0000000000004-dddd", "kipple-shell-0000000000004-x"]);
  });

  it("drops the images cache of earlier workers once, keeping the current one", async () => {
    const w = setup();
    w.stores.set("kipple-images", fakeCache()); // originals kept under thumbnail addresses by an earlier worker
    w.stores.set("kipple-images-2", fakeCache());
    await w.lifecycle("activate");
    expect([...w.stores.keys()]).toEqual(["kipple-images-2"]);
  });
});

// A sign-in redirect on any of the worker's fetches is the sign-in proxy speaking, never a file or a new version.
describe("a sign-in redirect", () => {
  const SHELL = "kipple-shell-0000000000001-aaaa";
  /** What the browser hands a fetch that asked not to follow a redirect. */
  const opaque = () => ({ type: "opaqueredirect", status: 0, ok: false, redirected: false, headers: new Headers(), body: null }) as unknown as Response;
  /** A redirect that was followed to a page on this origin. */
  const followed = () => Object.defineProperty(new Response("<p>sign in</p>", { headers: { "Content-Type": "text/html" } }), "redirected", { value: true });

  it("fails the install: the new worker never takes over, and no half-filled shell is left", async () => {
    const w = setup(["/", "/assets/a.js"]);
    w.setNetwork((u) => (u.endsWith("a.js") ? opaque() : new Response("ok")));
    await expect(w.lifecycle("install")).rejects.toThrow("/assets/a.js 0");
    expect(w.asked.map((a) => a.init?.redirect)).toEqual(["manual", "manual"]);
    expect(w.skipped()).toBe(0);
    expect([...w.stores.keys()]).toEqual([]);
  });

  it("is never kept under an asset's name", async () => {
    const w = setup();
    w.setNetwork(() => followed());
    expect(await (await w.fetch("/assets/lazy.js"))!.text()).toBe("<p>sign in</p>");
    expect([...w.stores.keys()]).toEqual([]);
  });

  it("kept as an asset by an earlier worker is not served after this one activates", async () => {
    const w = setup(["/assets/a.js"]);
    const page = () => new Response("<p>sign in</p>", { headers: { "Content-Type": "text/html" } });
    // An earlier worker followed the redirect and stored the page under the files' names, in its shell and its static cache.
    w.stores.set("kipple-shell-0000000000000-old", fakeCache());
    await w.stores.get("kipple-shell-0000000000000-old")!.put("/assets/a.js", page());
    w.stores.set("kipple-static", fakeCache());
    await w.stores.get("kipple-static")!.put("/assets/f.woff2", page());
    w.setNetwork((u) => new Response(`body of ${u}`));
    await w.lifecycle("install");
    await w.lifecycle("activate");
    expect(await (await w.fetch("/assets/a.js"))!.text()).toBe(`body of ${ORIGIN}/assets/a.js`);
    expect(await (await w.fetch("/assets/f.woff2"))!.text()).toBe(`body of ${ORIGIN}/assets/f.woff2`);
  });

  it("activate carries an earlier worker's good assets into the new static cache and drops pages kept under asset names", async () => {
    const w = setup(["/assets/a.js"]);
    w.stores.set("kipple-static", fakeCache());
    const old = w.stores.get("kipple-static")!;
    await old.put("/assets/f.woff2", new Response("font", { headers: { "Content-Type": "font/woff2" } }));
    await old.put("/assets/g.woff2", new Response("<p>sign in</p>", { headers: { "Content-Type": "text/html; charset=utf-8" } }));
    await old.put("/assets/h.woff2", Object.defineProperty(new Response("moved"), "redirected", { value: true }));
    await old.put("/assets/i.woff2", new Response("gone", { status: 404 }));
    w.setNetwork((u) => new Response(`body of ${u}`));
    await w.lifecycle("install");
    await w.lifecycle("activate");
    expect(w.stores.has("kipple-static")).toBe(false);
    expect((await w.stores.get("kipple-static-2")!.keys()).map((k) => k.url)).toEqual([`${ORIGIN}/assets/f.woff2`]);
    w.setNetwork(() => {
      throw new TypeError("offline");
    });
    expect(await (await w.fetch("/assets/f.woff2"))!.text()).toBe("font");
    await expect(w.fetch("/assets/g.woff2")).rejects.toThrow();
  });

  it("activates even when carrying the earlier static cache over fails", async () => {
    const w = setup(["/assets/a.js"]);
    w.stores.set("kipple-static", fakeCache());
    w.stores.get("kipple-static")!.keys = async () => {
      throw new Error("broken cache");
    };
    w.setNetwork((u) => new Response(`body of ${u}`));
    await w.lifecycle("install");
    await w.lifecycle("activate");
    expect(w.stores.has("kipple-static")).toBe(false);
  });

  it("reaches the page on a navigation and an API read, and is not kept", async () => {
    const w = setup();
    w.stores.set(SHELL, fakeCache());
    await w.stores.get(SHELL)!.put("/", new Response("shell"));
    w.setNetwork(() => opaque());
    expect((await w.fetch("/l/unread", { mode: "navigate" }))!.type).toBe("opaqueredirect");
    expect((await w.fetch("/api/bootstrap"))!.type).toBe("opaqueredirect");
    expect(await w.stores.get("kipple-data")!.keys()).toEqual([]);
  });
});

describe("the same worker installed again", () => {
  const SHELL = "kipple-shell-0000000000001-aaaa";

  it("keeps the shell it filled and fetches nothing, so a failing network cannot take it away", async () => {
    const w = setup(["/", "/assets/a.js"]);
    w.setNetwork((u) => new Response("body of " + u));
    await w.lifecycle("install");
    w.asked.length = 0;
    w.setNetwork(() => {
      throw new TypeError("offline");
    });
    await w.lifecycle("install");
    expect(w.asked).toEqual([]);
    expect(await (await w.stores.get(SHELL)!.match("/assets/a.js"))!.text()).toBe(`body of ${ORIGIN}/assets/a.js`);
  });

  it("fetches a shell that was left half filled", async () => {
    const w = setup(["/", "/assets/a.js"]);
    w.stores.set(SHELL, fakeCache());
    await w.stores.get(SHELL)!.put("/", new Response("old"));
    w.setNetwork((u) => new Response("body of " + u));
    await w.lifecycle("install");
    expect(await w.stores.get(SHELL)!.keys()).toHaveLength(2);
  });
});

describe("which build it is", () => {
  it("answers on the port it is handed with its web build id, and ignores a question with no port", async () => {
    const w = setup();
    const postMessage = vi.fn();
    await w.message({ type: "build" }, [{ postMessage }]);
    expect(postMessage).toHaveBeenCalledWith(WEB);
    await w.message({ type: "build" });
  });

  it("carries the markers the build fills", () => {
    for (const marker of ['/*BUILD*/ "dev"', '/*WEB*/ "dev"', "/*PRECACHE*/ []"]) expect(swSource.split(marker)).toHaveLength(2);
  });
});

describe("what it leaves to the network", () => {
  it("writes, other origins, other API paths and unknown files", async () => {
    const w = setup();
    expect(await w.fetch("/api/items/1/star", { method: "PUT" })).toBeUndefined();
    expect(await w.fetch("/api/items/mark-read", { method: "POST" })).toBeUndefined();
    expect(await w.fetch("https://elsewhere.test/api/bootstrap")).toBeUndefined();
    expect(await w.fetch("/api/events")).toBeUndefined();
    expect(await w.fetch("/api/auth/me")).toBeUndefined();
    expect(await w.fetch("/api/greader.php/reader/api/0/token")).toBeUndefined();
    expect(await w.fetch("/sw.js")).toBeUndefined();
    expect(await w.fetch("/api/items", { mode: "navigate" })).toBeUndefined();
  });
});

describe("navigation", () => {
  const shell = (w: ReturnType<typeof setup>) => w.stores.set("kipple-shell-0000000000001-aaaa", fakeCache());
  it("uses the network, and the cached shell when it is down or the server is failing", async () => {
    const w = setup(["/"]);
    shell(w);
    await w.stores.get("kipple-shell-0000000000001-aaaa")!.put("/", new Response("cached index"));
    w.setNetwork(() => new Response("live index"));
    expect(await (await w.fetch("/l/unread", { mode: "navigate" }))!.text()).toBe("live index");

    w.setNetwork(() => {
      throw new TypeError("offline");
    });
    expect(await (await w.fetch("/l/unread", { mode: "navigate" }))!.text()).toBe("cached index");

    w.setNetwork(() => new Response("bad gateway", { status: 502 }));
    expect(await (await w.fetch("/i/5", { mode: "navigate" }))!.text()).toBe("cached index");
  });

  it("a reload to sign in again waits for a slow network instead of serving the shell, so it reaches the login page", async () => {
    vi.useFakeTimers();
    try {
      const w = setup(["/"]);
      shell(w);
      await w.stores.get("kipple-shell-0000000000001-aaaa")!.put("/", new Response("cached index"));
      const slow = (body: string) => () => new Promise<Response>((resolve) => setTimeout(() => resolve(new Response(body)), 8000));

      // Without the marker a slow navigation gets the shell, which would only land in the expired sign-in again.
      w.setNetwork(slow("live index"));
      const plain = w.fetch("/l/unread", { mode: "navigate" });
      await vi.advanceTimersByTimeAsync(9000);
      expect(await (await plain)!.text()).toBe("cached index");

      w.setNetwork(slow("the access proxy's login page"));
      expect(swSource).toContain(`const SIGN_IN_RELOAD = "${SIGN_IN_RELOAD}";`); // the page and the worker agree
      const signIn = w.fetch(`/l/unread?${SIGN_IN_RELOAD}=1`, { mode: "navigate" });
      await vi.advanceTimersByTimeAsync(9000);
      expect(await (await signIn)!.text()).toBe("the access proxy's login page");

      // A network that is really down still gets the shell.
      w.setNetwork(() => {
        throw new TypeError("offline");
      });
      expect(await (await w.fetch(`/l/unread?${SIGN_IN_RELOAD}=2`, { mode: "navigate" }))!.text()).toBe("cached index");
    } finally {
      vi.useRealTimers();
    }
  });

  describe("the stored shell follows the page policy", () => {
    const POLICY_OLD = "default-src 'self'; img-src 'self' data: blob: https:";
    const POLICY_NEW = "default-src 'self'; img-src 'self' data: blob:";
    const page = (etag: string | null, policy: string, body = "index") => {
      const headers: Record<string, string> = { "Content-Security-Policy": policy };
      if (etag) headers.ETag = etag;
      return new Response(body, { headers });
    };
    const KEY = "kipple-shell-0000000000001-aaaa";
    const stored = async (w: ReturnType<typeof setup>) => {
      const hit = await w.stores.get(KEY)!.match("/");
      return { csp: hit!.headers.get("Content-Security-Policy"), body: await hit!.text() };
    };
    const setUp = async () => {
      const w = setup(["/"]);
      w.stores.set(KEY, fakeCache());
      await w.stores.get(KEY)!.put("/", page('"h1.http_only"', POLICY_OLD, "stored index"));
      return w;
    };
    const offline = () => {
      throw new TypeError("offline");
    };

    it("replaces the stored shell when the same page comes back under another image mode", async () => {
      const w = await setUp();
      // The server weakens the tag when it compresses the answer.
      w.setNetwork(() => page('W/"h1.all"', POLICY_NEW, "live index"));
      expect(await (await w.fetch("/l/unread", { mode: "navigate" }))!.text()).toBe("live index");
      w.setNetwork(offline);
      expect(await (await w.fetch("/l/unread", { mode: "navigate" }))!.text()).toBe("live index");
      expect(await stored(w)).toEqual({ csp: POLICY_NEW, body: "live index" });
    });

    it("does the same when the answer lands after the worker gave up waiting", async () => {
      vi.useFakeTimers();
      try {
        const w = await setUp();
        w.setNetwork(() => new Promise<Response>((resolve) => setTimeout(() => resolve(page('"h1.all"', POLICY_NEW, "slow index")), 8000)));
        const pending = w.fetch("/l/unread", { mode: "navigate" });
        await vi.advanceTimersByTimeAsync(9000);
        expect(await (await pending)!.text()).toBe("stored index"); // this launch gets the shell
        expect(await stored(w)).toEqual({ csp: POLICY_NEW, body: "slow index" }); // the next one gets the new policy
      } finally {
        vi.useRealTimers();
      }
    });

    it("leaves the shell alone for an answer that is not this build's page under another mode", async () => {
      const w = await setUp();
      const unchanged = { csp: POLICY_OLD, body: "stored index" };
      for (const res of [
        page('"h2.all"', POLICY_NEW, "another build"), // a different index.html
        page(null, POLICY_NEW, "a login page"), // no ETag
        page('"plain"', POLICY_NEW, "a proxy's page"), // an ETag in no known form
        page('"h1.http_only"', POLICY_OLD, "same mode"), // nothing to bring up to date
      ]) {
        w.setNetwork(() => res.clone());
        await w.fetch("/l/unread", { mode: "navigate" });
        expect(await stored(w)).toEqual(unchanged);
      }
      w.setNetwork(() => new Response("gone", { status: 404, headers: { ETag: '"h1.all"' } }));
      await w.fetch("/l/unread", { mode: "navigate" });
      expect(await stored(w)).toEqual(unchanged);
    });

    it("lets go of a late answer that is not a page with a tag, so its connection is released", async () => {
      vi.useFakeTimers();
      try {
        const w = await setUp();
        const late = new Response("a login page", { headers: { "Content-Security-Policy": POLICY_NEW } });
        const cancel = vi.spyOn(late.body!, "cancel");
        w.setNetwork(() => new Promise<Response>((resolve) => setTimeout(() => resolve(late), 8000)));
        const pending = w.fetch("/l/unread", { mode: "navigate" });
        await vi.advanceTimersByTimeAsync(9000);
        expect(await (await pending)!.text()).toBe("stored index");
        expect(cancel).toHaveBeenCalledTimes(1);
        expect(await stored(w)).toEqual({ csp: POLICY_OLD, body: "stored index" });
      } finally {
        vi.useRealTimers();
      }
    });

    it("keeps a newer navigation's policy when an older navigation's answer lands after it", async () => {
      vi.useFakeTimers();
      try {
        const w = await setUp();
        // The first navigation is slow and carries the other mode; the second starts later and is answered at once.
        w.setNetwork(() => new Promise<Response>((resolve) => setTimeout(() => resolve(page('"h1.all"', POLICY_NEW, "old answer")), 8000)));
        const first = w.fetch("/l/unread", { mode: "navigate" });
        await vi.advanceTimersByTimeAsync(1000);
        w.setNetwork(() => page('"h1.http_only"', POLICY_OLD, "newer answer"));
        const second = w.fetch("/l/starred", { mode: "navigate" });
        await vi.advanceTimersByTimeAsync(9000);
        await first;
        await second;
        expect(await stored(w)).toEqual({ csp: POLICY_OLD, body: "stored index" });
      } finally {
        vi.useRealTimers();
      }
    });

    it("does not create a shell cache that precache left out", async () => {
      const w = setup(["/"]); // nothing stored: no shell cache exists
      w.setNetwork(() => page('"h1.all"', POLICY_NEW, "live index"));
      await w.fetch("/l/unread", { mode: "navigate" });
      expect([...w.stores.keys()]).toEqual([]);
    });
  });

  it("does not answer navigations to the API or images with the app", async () => {
    const w = setup();
    expect(await w.fetch("/img/x", { mode: "navigate" })).toBeUndefined();
    expect(await w.fetch("/healthz", { mode: "navigate" })).toBeUndefined();
  });
});

describe("slow and failing networks", () => {
  it("with no copy kept, a slow answer is waited for, not turned into an error", async () => {
    vi.useFakeTimers();
    try {
      const w = setup();
      w.setNetwork(() => new Promise<Response>((resolve) => setTimeout(() => resolve(json({ slow: true })), 8000)));
      const pending = w.fetch("/api/items?view=all");
      await vi.advanceTimersByTimeAsync(9000);
      expect(await (await pending)!.json()).toEqual({ slow: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it("with a copy kept, a slow answer gets the copy now and refreshes it when it lands", async () => {
    vi.useFakeTimers();
    try {
      const w = setup();
      w.setNetwork(() => json({ v: 1 }));
      await w.fetch("/api/bootstrap");
      w.setNetwork(() => new Promise<Response>((resolve) => setTimeout(() => resolve(json({ v: 2 })), 8000)));
      const pending = w.fetch("/api/bootstrap");
      await vi.advanceTimersByTimeAsync(9000);
      const res = (await pending)!;
      expect(res.headers.get("X-Kipple-Cache")).toBe("1");
      expect(await res.json()).toEqual({ v: 1 });
      w.setNetwork(() => {
        throw new TypeError("offline");
      });
      expect(await (await w.fetch("/api/bootstrap"))!.json()).toEqual({ v: 2 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("a read that must be live waits for the network and gets its answer, a server error too, never the copy", async () => {
    vi.useFakeTimers();
    try {
      const w = setup();
      w.setNetwork(() => json({ v: 1 }));
      await w.fetch("/api/items?view=all");
      const fresh = { headers: { "X-Kipple-Fresh": "1" } };
      w.setNetwork(() => new Promise<Response>((resolve) => setTimeout(() => resolve(json({ v: 2 })), 8000)));
      const pending = w.fetch("/api/items?view=all", fresh);
      await vi.advanceTimersByTimeAsync(9000);
      const res = (await pending)!;
      expect(res.headers.get("X-Kipple-Cache")).toBeNull();
      expect(await res.json()).toEqual({ v: 2 });
      w.setNetwork(() => json({ error: "internal" }, 500));
      const failed = (await w.fetch("/api/items?view=all", fresh))!;
      expect(failed.status).toBe(500);
      expect(failed.headers.get("X-Kipple-Cache")).toBeNull();
      // What it brought is the copy kept for the list.
      w.setNetwork(() => {
        throw new TypeError("offline");
      });
      expect(await (await w.fetch("/api/items?view=all"))!.json()).toEqual({ v: 2 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("searches being typed are not kept", async () => {
    const w = setup();
    w.setNetwork(() => json({ n: 1 }));
    await w.fetch("/api/items?view=all&q=ab&typing=1");
    w.setNetwork(() => {
      throw new TypeError("offline");
    });
    await expect(w.fetch("/api/items?view=all&q=ab&typing=1")).rejects.toThrow();
  });

  it("root files such as the manifest are network first", async () => {
    const w = setup(["/manifest.webmanifest"]);
    w.stores.set("kipple-shell-0000000000001-aaaa", fakeCache());
    await w.stores.get("kipple-shell-0000000000001-aaaa")!.put("/manifest.webmanifest", new Response("old"));
    w.setNetwork(() => new Response("new"));
    expect(await (await w.fetch("/manifest.webmanifest"))!.text()).toBe("new");
    w.setNetwork(() => {
      throw new TypeError("offline");
    });
    expect(await (await w.fetch("/manifest.webmanifest"))!.text()).toBe("old");
  });

  it("offline, a root file comes from this build's shell before an older one that kept a sign-in page", async () => {
    const w = setup(["/manifest.webmanifest"]);
    w.stores.set("kipple-shell-0000000000000-old", fakeCache());
    await w.stores.get("kipple-shell-0000000000000-old")!.put("/manifest.webmanifest", new Response("<p>sign in</p>", { headers: { "Content-Type": "text/html" } }));
    w.stores.set("kipple-shell-0000000000001-aaaa", fakeCache());
    await w.stores.get("kipple-shell-0000000000001-aaaa")!.put("/manifest.webmanifest", new Response("manifest"));
    expect(await (await w.fetch("/manifest.webmanifest"))!.text()).toBe("manifest");
  });

  it("an image the cache cannot store still loads, and a partial response is not stored", async () => {
    const w = setup();
    w.setNetwork(() => png());
    await w.fetch("/img/warm"); // creates the images cache
    w.stores.get("kipple-images-2")!.put = async () => {
      throw new Error("QuotaExceededError");
    };
    expect(await (await w.fetch("/img/other"))!.text()).toBe("png");
    w.setNetwork(() => new Response("partial", { status: 206 }));
    expect((await w.fetch("/img/range"))!.status).toBe(206);
  });
});

describe("read-only API answers", () => {
  it("network first; the last good answer, marked, when the network is down", async () => {
    const w = setup();
    w.setNetwork(() => json({ n: 1 }));
    expect(await (await w.fetch("/api/items?view=unread&limit=50"))!.json()).toEqual({ n: 1 });

    w.setNetwork(() => {
      throw new TypeError("offline");
    });
    const off = (await w.fetch("/api/items?view=unread&limit=50"))!;
    expect(off.headers.get("X-Kipple-Cache")).toBe("1");
    expect(await off.json()).toEqual({ n: 1 });
    await expect(w.fetch("/api/items?view=all")).rejects.toThrow("offline"); // nothing kept for it
  });

  it("keeps the saved searches for offline use, by their full address", async () => {
    const w = setup();
    w.setNetwork(() => json({ saved_searches: [{ id: "s1" }] }));
    await w.fetch("/api/saved-searches?counts=0");
    w.setNetwork(() => {
      throw new TypeError("offline");
    });
    const off = (await w.fetch("/api/saved-searches?counts=0"))!;
    expect(off.headers.get("X-Kipple-Cache")).toBe("1");
    expect(await off.json()).toEqual({ saved_searches: [{ id: "s1" }] });
    await expect(w.fetch("/api/saved-searches")).rejects.toThrow("offline"); // the counts were never kept
  });

  it("sends saved-search writes and other saved-searches paths to the network, uncached", async () => {
    const w = setup();
    expect(await w.fetch("/api/saved-searches/s1")).toBeUndefined();
    expect(await w.fetch("/api/saved-searches/reorder")).toBeUndefined();
    expect(await w.fetch("/api/saved-searches-x")).toBeUndefined();
    expect(await w.fetch("/api/saved-searches", { method: "POST" })).toBeUndefined();
    expect(await w.fetch("/api/saved-searches/s1", { method: "DELETE" })).toBeUndefined();
    expect(await w.fetch("/api/saved-searches/reorder", { method: "POST" })).toBeUndefined();
  });

  it("a server error falls back to the copy; a 401 is the answer and is never kept", async () => {
    const w = setup();
    w.setNetwork(() => json({ ok: 1 }));
    await w.fetch("/api/bootstrap");
    w.setNetwork(() => json({ error: "internal" }, 503));
    expect((await w.fetch("/api/bootstrap"))!.headers.get("X-Kipple-Cache")).toBe("1");
    w.setNetwork(() => json({ error: "auth" }, 401));
    expect((await w.fetch("/api/items/9"))!.status).toBe(401);
    w.setNetwork(() => {
      throw new TypeError("offline");
    });
    await expect(w.fetch("/api/items/9")).rejects.toThrow();
  });

  it("include=content is stored as one entry per item and as the plain list", async () => {
    const w = setup();
    const items = [
      { id: "11", title: "A", content_html: "<p>a</p>" },
      { id: "12", title: "B", content_html: "<p>b</p>" },
    ];
    w.setNetwork(() => json({ items, next_cursor: null }));
    await w.fetch("/api/items?view=unread&limit=50&include=content");
    w.setNetwork(() => {
      throw new TypeError("offline");
    });
    expect(((await (await w.fetch("/api/items/12"))!.json()) as { content_html: string }).content_html).toBe("<p>b</p>");
    const list = (await (await w.fetch("/api/items?view=unread&limit=50"))!.json()) as { items: unknown[] };
    expect(list.items).toHaveLength(2);
  });

  it("clear-data drops the API copies and the images, and nothing else", async () => {
    const w = setup();
    w.setNetwork(() => json({ n: 1 }));
    await w.fetch("/api/bootstrap");
    w.setNetwork(() => png());
    await w.fetch("/img/abc");
    w.stores.set("kipple-shell-0000000000001-aaaa", fakeCache());
    await w.message({ type: "clear-data" });
    expect([...w.stores.keys()]).toEqual(["kipple-shell-0000000000001-aaaa"]);
  });
});

describe("skip-waiting", () => {
  it("a waiting worker takes over when the page asks (the Reload button after a rebuild), and only then", async () => {
    const w = setup();
    await w.message({ type: "something-else" });
    expect(w.skipped()).toBe(0);
    await w.message({ type: "skip-waiting" });
    expect(w.skipped()).toBe(1);
  });
});

describe("clear-data while requests are still out", () => {
  async function lateAnswer(path: string, body: () => Response) {
    const w = setup([], undefined, { attached: true });
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    w.setNetwork(async () => {
      await held;
      return body();
    });
    const pending = w.fetch(path);
    await w.message({ type: "clear-data" }); // sign-out lands while the answer is on its way
    release();
    const res = (await pending)!;
    return { w, res };
  }
  const entries = async (w: ReturnType<typeof setup>, name: string) => ((await w.stores.get(name)?.keys()) ?? []).map((k) => k.url);

  it("an API answer from before the clear is returned but not kept", async () => {
    const { w, res } = await lateAnswer("/api/bootstrap", () => json({ user: "old session" }));
    expect(res.status).toBe(200);
    expect(await entries(w, "kipple-data")).toEqual([]);
  });

  it("a prefetched list with content from before the clear keeps no article", async () => {
    const { w } = await lateAnswer("/api/items?view=unread&include=content", () => json({ items: [{ id: "1", content_html: "<p>x</p>" }], next_cursor: null }));
    expect(await entries(w, "kipple-data")).toEqual([]);
  });

  it("an image from before the clear is not kept; one requested after it is", async () => {
    const { w } = await lateAnswer("/img/late", () => png());
    expect(await entries(w, "kipple-images-2")).toEqual([]);
    w.setNetwork(() => png());
    await w.fetch("/img/fresh");
    expect(await entries(w, "kipple-images-2")).toEqual([`${ORIGIN}/img/fresh`]);
  });
});

describe("images and assets", () => {
  it("images are cache first", async () => {
    const w = setup();
    let hits = 0;
    w.setNetwork(() => {
      hits++;
      return png();
    });
    await w.fetch("/img/abc");
    expect(await (await w.fetch("/img/abc"))!.text()).toBe("png");
    expect(hits).toBe(1);
    await w.fetch("/api/feeds/3/icon");
    await w.fetch("/api/feeds/3/icon");
    expect(hits).toBe(2);
  });

  it("an answer that is not meant to last reaches the page but is not kept; a long-lived one is", async () => {
    const w = setup();
    let hits = 0;
    let cc: string | null = "no-cache";
    w.setNetwork(() => {
      hits++;
      return new Response("original", cc === null ? {} : { headers: { "Cache-Control": cc } });
    });
    // The proxy sends the original at a thumbnail address like this while the thumbnail is being made.
    expect(await (await w.fetch("/img/thumb"))!.text()).toBe("original");
    expect(await (await w.fetch("/img/thumb"))!.text()).toBe("original");
    expect(hits).toBe(2); // the second request went to the network

    // no-store, a refusal's remaining minutes, a max-age under a day, and an answer that names no lifetime.
    for (const [i, value] of ["private, no-store", "private, max-age=600", "private, max-age=86399", null].entries()) {
      cc = value;
      const before = hits;
      await w.fetch(`/img/short${i}`);
      await w.fetch(`/img/short${i}`);
      expect(hits, String(value)).toBe(before + 2);
    }

    // A real thumbnail or original (immutable), a feed icon's week and a year are kept.
    for (const [i, value] of ["private, max-age=2592000, immutable", "private, max-age=604800", "private, max-age=31536000, immutable"].entries()) {
      cc = value;
      const before = hits;
      await w.fetch(`/img/long${i}`);
      await w.fetch(`/img/long${i}`);
      expect(hits, value).toBe(before + 1);
    }
  });

  it("assets come from any shell cache first, and are kept once fetched", async () => {
    const w = setup();
    w.stores.set("kipple-shell-0000000000001-old", fakeCache());
    await w.stores.get("kipple-shell-0000000000001-old")!.put("/assets/old.js", new Response("old chunk"));
    w.setNetwork(() => {
      throw new TypeError("offline");
    });
    expect(await (await w.fetch("/assets/old.js"))!.text()).toBe("old chunk");
    w.setNetwork(() => new Response("font"));
    await w.fetch("/assets/f.woff2");
    w.setNetwork(() => {
      throw new TypeError("offline");
    });
    expect(await (await w.fetch("/assets/f.woff2"))!.text()).toBe("font");
  });
});
