import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import { Suspense, type ReactNode } from "react";
import { MemoryRouter, useLocation, useNavigate } from "react-router";
import { lazyScreen, resetLazyScreensForTests, retryFailedScreens } from "@/lib/lazyScreen";
import userEvent from "@testing-library/user-event";
import App, { makeQueryClient } from "@/App";
import { authStore } from "@/api/client";
import { emptyDraft } from "@/api/filters";
import { initialLive, liveStore } from "@/api/events";
import { bootstrap, card, detail, json, mockFetch, pageOf } from "@/test/mockApi";
import { closeFeedEditor, openFeedEditor } from "@/lib/feedEditor";
import { offlineStore, setOnline, setSessionExpired } from "@/lib/offlineState";
import { closeFilterEditor, openFilterEditor } from "@/lib/similar";
import { QueryClientProvider } from "@tanstack/react-query";
import { useFeedMenu } from "@/screens/feeds/feedMenu";
import { ErrorBoundary, LazyDialog, RoutedErrorBoundary } from "./ErrorBoundary";

// The Feeds screen, the dialogs that open over any screen and the setup steps cannot be downloaded.
const { missing } = vi.hoisted(() => ({
  missing: () => {
    throw new TypeError("Importing a module script failed.");
  },
}));
const signIn = vi.hoisted(() => vi.fn());
vi.mock("@/lib/reload", async (real) => ({ ...(await real<object>()), reloadToSignIn: signIn }));
vi.mock("@/screens/FeedsScreen", missing);
vi.mock("@/screens/filters/FilterEditor", missing);
vi.mock("@/screens/feeds/FeedEditor", missing);
vi.mock("@/screens/feeds/BulkActions", missing);
vi.mock("@/setup/Welcome", missing);

class NoES {
  addEventListener() {}
  close() {}
}

beforeEach(() => {
  authStore.set("unknown");
  liveStore.set(initialLive);
  vi.stubGlobal("EventSource", NoES);
});
afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

describe("a malformed address", () => {
  it("an article opened with a broken ?from= still shows, from the default list", async () => {
    mockFetch({
      "GET /api/bootstrap": () => json(bootstrap),
      "GET /api/items": () => json(pageOf([card(1)])),
      "GET /api/items/1001": () => json(detail(1)),
      "POST /api/items/1001/open": () => json({ session_key: "k", item: detail(1, { read: true }) }),
    });
    // `%25` arrives as a lone `%` in the scope key's search part, which decodeURIComponent refuses.
    window.history.replaceState({ idx: 0 }, "", "/i/1001?from=all|q:%25");
    vi.spyOn(console, "error").mockImplementation(() => {});
    render(<App client={makeQueryClient({ retry: false })} />);
    expect((await screen.findAllByText("Article number 1")).length).toBeGreaterThan(0);
    expect(screen.queryByText("Something went wrong")).toBeNull();
  });
});

describe("<ErrorBoundary />", () => {
  it("shows a message with a way out instead of a blank page, and Try again re-renders", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    let boom = true;
    function Child() {
      if (boom) throw new Error("render failed");
      return <p>Back again</p>;
    }
    render(
      <ErrorBoundary>
        <Child />
      </ErrorBoundary>,
    );
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("Something went wrong");
    expect(alert).toHaveFocus();
    expect(screen.getByRole("button", { name: "Go to Unread" })).toBeInTheDocument();
    boom = false;
    await userEvent.setup().click(screen.getByRole("button", { name: "Try again" }));
    expect(screen.getByText("Back again")).toBeInTheDocument();
  });

  it("clears itself when the address changes", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    function Child({ path }: { path: string }) {
      if (path === "/bad") throw new Error("render failed");
      return <p>Page {path}</p>;
    }
    const { rerender } = render(
      <ErrorBoundary resetKey="/bad">
        <Child path="/bad" />
      </ErrorBoundary>,
    );
    expect(screen.getByRole("alert")).toHaveTextContent("Something went wrong");
    rerender(
      <ErrorBoundary resetKey="/feeds">
        <Child path="/feeds" />
      </ErrorBoundary>,
    );
    expect(screen.getByText("Page /feeds")).toBeInTheDocument();
  });

  it("the routed boundary clears itself on navigation (the browser's Back, say)", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    function Page() {
      const { pathname } = useLocation();
      if (pathname === "/bad") throw new Error("render failed");
      return <p>Page {pathname}</p>;
    }
    function Back() {
      const navigate = useNavigate();
      return <button onClick={() => void navigate("/l/unread")}>Back</button>;
    }
    render(
      <QueryClientProvider client={makeQueryClient({ retry: false })}>
        <MemoryRouter initialEntries={["/bad"]}>
          <Back />
          <RoutedErrorBoundary>
            <Page />
          </RoutedErrorBoundary>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(screen.getByRole("alert")).toHaveTextContent("Something went wrong");
    await userEvent.setup().click(screen.getByRole("button", { name: "Back" }));
    expect(screen.getByText("Page /l/unread")).toBeInTheDocument();
  });

  describe("a screen that could not be downloaded", () => {
    beforeEach(() => {
      resetLazyScreensForTests();
      vi.stubGlobal("fetch", async () => new Response("")); // Kipple answers
    });

    it("a dialog is downloaded afresh each time it is opened, and one that fails while drawn is not called a download", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const load = vi.fn(async (): Promise<{ default: () => ReactNode }> => {
        throw new TypeError("Failed to fetch dynamically imported module");
      });
      const Editor = lazyScreen(load);
      const close = vi.fn();
      const first = render(<LazyDialog onClose={close}><Editor /></LazyDialog>);
      await userEvent.setup().click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Close" }));
      expect(close).toHaveBeenCalledTimes(1);
      first.unmount();
      load.mockImplementation(async () => ({
        default: () => {
          throw new Error("render failed");
        },
      }));
      render(<ErrorBoundary><LazyDialog onClose={close}><Editor /></LazyDialog></ErrorBoundary>);
      expect(await screen.findByRole("alert")).toHaveTextContent("Something went wrong");
      expect(load).toHaveBeenCalledTimes(2);
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    it("Try again downloads it again instead of repeating the remembered failure", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      let fail = true;
      const load = vi.fn(async () => {
        if (fail) throw new TypeError("Failed to fetch dynamically imported module");
        return { default: () => <p>Settings loaded</p> };
      });
      const Screen = lazyScreen(load);
      render(
        <ErrorBoundary>
          <Suspense fallback={<p>Loading</p>}>
            <Screen />
          </Suspense>
        </ErrorBoundary>,
      );
      // Nobody has asked the server yet, so no cause is named.
      expect(await screen.findByRole("alert")).toHaveTextContent(/^This screen didn't loadTry again$/);
      fail = false;
      await userEvent.setup().click(screen.getByRole("button", { name: "Try again" }));
      expect(await screen.findByText("Settings loaded")).toBeInTheDocument();
      expect(load).toHaveBeenCalledTimes(2);
    });

    it("when the second download fails too, the next Try again reloads the app", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const load = vi.fn(async (): Promise<{ default: () => null }> => {
        throw new TypeError("Failed to fetch dynamically imported module");
      });
      const Screen = lazyScreen(load);
      render(
        <ErrorBoundary>
          <Suspense fallback={<p>Loading</p>}>
            <Screen />
          </Suspense>
        </ErrorBoundary>,
      );
      const asked = vi.fn(async (_url: string, _init?: RequestInit) => new Response(""));
      vi.stubGlobal("fetch", asked);
      await userEvent.setup().click(await screen.findByRole("button", { name: "Try again" }));
      await waitFor(() => expect(load).toHaveBeenCalledTimes(2));
      expect(await screen.findByRole("alert")).toHaveTextContent("This screen didn't load");
      // The page names no files of this one. Kipple is asked all the same, past the service worker, which answers a GET
      // with its own copy: loading the page again while Kipple is away would leave the browser's error page.
      expect(asked).toHaveBeenCalledWith(expect.any(String), { method: "HEAD", cache: "no-cache", redirect: "manual" });
      const reload = vi.fn();
      vi.stubGlobal("fetch", async () => Promise.reject(new TypeError("Load failed")));
      expect(await retryFailedScreens(reload)).toBe("unreachable");
      expect(reload).not.toHaveBeenCalled();
      vi.stubGlobal("fetch", asked);
      expect(await retryFailedScreens(reload)).toBe("reloading"); // what the button does next
      expect(reload).toHaveBeenCalledTimes(1);
    });

    describe("with its files named in the page", () => {
      let link: HTMLLinkElement;
      beforeEach(() => {
        link = Object.assign(document.createElement("link"), { rel: "modulepreload", href: "/assets/FeedsScreen-1.js" });
        document.head.append(link);
        vi.spyOn(console, "error").mockImplementation(() => {});
        reload.mockClear();
        vi.stubGlobal("location", { ...window.location, reload });
      });
      afterEach(() => {
        link.remove();
        setOnline(true);
      });
      const refuse = async (): Promise<{ default: () => ReactNode }> => {
        throw new TypeError("Importing a module script failed.");
      };
      const reload = vi.fn();
      const failing = () => {
        const load = vi.fn(refuse);
        const Screen = lazyScreen(load);
        render(
          <ErrorBoundary>
            <Suspense fallback={<p>Loading</p>}>
              <Screen />
            </Suspense>
          </ErrorBoundary>,
        );
        return load;
      };

      it("asks the server for them past the browser's copies before it downloads the screen again", async () => {
        const asked = vi.fn(async () => new Response(""));
        vi.stubGlobal("fetch", asked);
        const load = failing();
        await userEvent.setup().click(await screen.findByRole("button", { name: "Try again" }));
        await waitFor(() => expect(load).toHaveBeenCalledTimes(2));
        expect(asked).toHaveBeenCalledWith(link.href, { cache: "no-cache", redirect: "manual" });
      });

      it("neither downloads nor reloads while Kipple does not answer, however often it is pressed", async () => {
        vi.stubGlobal("fetch", async () => Promise.reject(new TypeError("Load failed")));
        const load = failing();
        await screen.findByRole("alert");
        for (let i = 0; i < 3; i++) expect(await retryFailedScreens(reload)).toBe("unreachable");
        expect(load).toHaveBeenCalledTimes(1);
        expect(reload).not.toHaveBeenCalled();
      });

      it("says Kipple can't be reached once it has been asked and did not answer", async () => {
        const proxy = vi.fn(async () => new Response("", { status: 502 }));
        vi.stubGlobal("fetch", proxy);
        const load = failing();
        await userEvent.setup().click(await screen.findByRole("button", { name: "Try again" }));
        await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Kipple can't be reached"));
        expect(load).toHaveBeenCalledTimes(1);
      });

      it("reloads the app at once when the server no longer has them", async () => {
        vi.stubGlobal("fetch", async () => new Response("", { status: 404 }));
        const load = failing();
        await screen.findByRole("alert");
        expect(await retryFailedScreens(reload)).toBe("reloading"); // what the button does
        expect(reload).toHaveBeenCalledTimes(1);
        expect(load).toHaveBeenCalledTimes(1);
      });

      it("downloads the screen by itself once Kipple answers again", async () => {
        vi.stubGlobal("fetch", async () => new Response(""));
        act(() => setOnline(false));
        const load = failing();
        // No offline notice is around it, so the message says the cause.
        expect(await screen.findByRole("alert")).toHaveTextContent("Kipple can't be reached");
        expect(load).toHaveBeenCalledTimes(1);
        act(() => setOnline(true));
        await waitFor(() => expect(load).toHaveBeenCalledTimes(2));
      });

      it("a sign-in in front of Kipple that has expired is said for what it is, and only a press leaves for it", async () => {
        signIn.mockClear();
        vi.stubGlobal("fetch", async () => ({ type: "opaqueredirect", status: 0, ok: false }) as Response);
        act(() => setOnline(false));
        const load = failing();
        await screen.findByRole("alert");
        act(() => setOnline(true));
        await waitFor(() => expect(offlineStore.get().sessionExpired).toBe(true));
        expect(signIn).not.toHaveBeenCalled();
        const again = screen.getByRole("button", { name: "Try again" });
        await waitFor(() => expect(again).toBeEnabled());
        expect(screen.getByRole("alert")).not.toHaveTextContent("Kipple can't be reached");
        await userEvent.setup().click(again);
        await waitFor(() => expect(signIn).toHaveBeenCalledTimes(1));
        expect(load).toHaveBeenCalledTimes(1);
        expect(reload).not.toHaveBeenCalled();
        act(() => setSessionExpired(false));
      });

      it("two messages at once are both downloaded again when Kipple is back, without loading the page again", async () => {
        vi.stubGlobal("fetch", async () => new Response(""));
        act(() => setOnline(false));
        const loads = [failing(), failing()];
        await waitFor(() => expect(screen.getAllByRole("alert")).toHaveLength(2));
        for (const load of loads) load.mockImplementation(async () => ({ default: () => <p>Here</p> }));
        act(() => setOnline(true));
        await waitFor(() => expect(screen.getAllByText("Here")).toHaveLength(2));
        expect(reload).not.toHaveBeenCalled();
      });

      it("Kipple coming back while a press waits for its answer does not load the page again", async () => {
        const answers: ((r: Response) => void)[] = [];
        vi.stubGlobal("fetch", () => new Promise<Response>((r) => answers.push(r)));
        act(() => setOnline(false));
        const load = failing();
        await userEvent.setup().click(await screen.findByRole("button", { name: "Try again" }));
        act(() => setOnline(true));
        await waitFor(() => expect(answers).toHaveLength(4)); // the app's file and the screen's, for each
        load.mockImplementation(async () => ({ default: () => <p>Here</p> }));
        await act(async () => answers.forEach((r) => r(new Response(""))));
        expect(await screen.findByText("Here")).toBeInTheDocument();
        expect(reload).not.toHaveBeenCalled();
      });

      it.each([
        ["closed", 0],
        ["still open", 1],
      ])("a dialog that is %s when the server no longer has its files loads the page again %i times", async (state, times) => {
        const answers: ((r: Response) => void)[] = [];
        vi.stubGlobal("fetch", () => new Promise<Response>((r) => answers.push(r)));
        const Editor = lazyScreen(refuse);
        const { unmount } = render(<LazyDialog onClose={() => {}}><Editor /></LazyDialog>);
        await userEvent.setup().click(await screen.findByRole("button", { name: "Try again" }));
        if (state === "closed") unmount();
        await act(async () => answers.forEach((r) => r(new Response("", { status: 404 }))));
        expect(reload).toHaveBeenCalledTimes(times);
        unmount();
      });
    });

    describe("in the app", () => {
      const open = (path: string, boot = bootstrap) => {
        vi.spyOn(console, "error").mockImplementation(() => {});
        mockFetch({ "GET /api/bootstrap": () => json(boot), "GET /api/items": () => json(pageOf([card(1)])) });
        window.history.replaceState({ idx: 0 }, "", path);
        render(<App client={makeQueryClient({ retry: false })} />);
      };
      afterEach(() =>
        act(() => {
          setOnline(true);
          closeFilterEditor();
          closeFeedEditor();
        }),
      );

      it("leaves the navigation and the offline notice of the app around it", async () => {
        open("/feeds");
        expect(await screen.findByText("This screen didn't load")).toBeInTheDocument();
        expect(screen.getByRole("link", { name: "Settings" })).toBeInTheDocument();
        expect(screen.getByTestId("offline-notice")).toBeInTheDocument();
        // The notice says the cause, so the message does not.
        act(() => setOnline(false));
        expect(within(screen.getByRole("main")).getByRole("alert")).toHaveTextContent(/^This screen didn't loadTry again once you're back\.Try again$/);
      });

      it.each([
        ["filter editor", () => openFilterEditor({ mode: "create", seed: { draft: emptyDraft() } })],
        ["feed editor", () => openFeedEditor("1")],
      ])("the %s says so in a dialog, over the screen it was opened from", async (_, openEditor) => {
        open("/l/unread");
        const article = await screen.findByText("Article number 1");
        act(() => {
          setOnline(false);
          openEditor();
        });
        const user = userEvent.setup();
        const dlg = await screen.findByRole("dialog", { name: "Kipple can't be reached" });
        expect(within(dlg).getByRole("button", { name: "Try again" })).toBeInTheDocument();
        expect(article).toBeInTheDocument();
        await user.click(within(dlg).getByRole("button", { name: "Close" }));
        await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
        expect(article).toBeInTheDocument();
        expect(screen.getByRole("link", { name: "Settings" })).toBeInTheDocument();
      });

      it("so do the dialogs of a feed's menu, which the sidebar draws beside the screen", async () => {
        vi.spyOn(console, "error").mockImplementation(() => {});
        function Menu() {
          const { actions, dialogs } = useFeedMenu();
          return (
            <>
              <button onClick={() => actions.move(bootstrap.feeds[0]!, "")}>Move to folder</button>
              {dialogs}
            </>
          );
        }
        mockFetch({ "GET /api/bootstrap": () => json(bootstrap) });
        render(
          <QueryClientProvider client={makeQueryClient({ retry: false })}>
            <MemoryRouter>
              <Menu />
            </MemoryRouter>
          </QueryClientProvider>,
        );
        const user = userEvent.setup();
        const button = screen.getByRole("button", { name: "Move to folder" });
        await user.click(button);
        const dlg = await screen.findByRole("dialog", { name: "This didn't load" });
        await user.keyboard("{Escape}");
        await waitFor(() => expect(dlg).not.toBeInTheDocument());
        expect(button).toHaveFocus();
      });

      it("the setup steps, which have no navigation around them, name the cause and offer Unread", async () => {
        open("/welcome/feeds");
        await screen.findByText("This screen didn't load");
        act(() => setOnline(false));
        expect(screen.getByRole("alert")).toHaveTextContent("Kipple can't be reached");
        await userEvent.setup().click(screen.getByRole("button", { name: "Go to Unread" }));
        expect(await screen.findByText("Article number 1")).toBeInTheDocument();
      });

      it("they do not offer Unread before the first setup is done: it would lead back to them", async () => {
        const fresh = { ...bootstrap, user: { ...bootstrap.user, setup_pending: true } };
        open("/l/unread", fresh);
        expect(await screen.findByRole("alert")).toHaveTextContent("This screen didn't load");
        expect(window.location.pathname).toMatch(/^\/welcome/);
        expect(screen.getByRole("button", { name: "Try again" })).toBeInTheDocument();
        expect(screen.queryByRole("button", { name: "Go to Unread" })).toBeNull();
      });
    });
  });
});
