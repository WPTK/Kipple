import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import { Suspense, type ReactNode } from "react";
import { MemoryRouter, useLocation, useNavigate } from "react-router";
import { lazyScreen, resetLazyScreensForTests, retryFailedScreens } from "@/lib/lazyScreen";
import userEvent from "@testing-library/user-event";
import App, { makeQueryClient } from "@/App";
import { authStore } from "@/api/client";
import { initialLive, liveStore } from "@/api/events";
import { bootstrap, card, detail, json, mockFetch, pageOf } from "@/test/mockApi";
import { setOnline } from "@/lib/offlineState";
import { ErrorBoundary, RoutedErrorBoundary } from "./ErrorBoundary";

// The Feeds screen cannot be downloaded.
vi.mock("@/screens/FeedsScreen", () => {
  throw new TypeError("Importing a module script failed.");
});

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
      <MemoryRouter initialEntries={["/bad"]}>
        <Back />
        <RoutedErrorBoundary>
          <Page />
        </RoutedErrorBoundary>
      </MemoryRouter>,
    );
    expect(screen.getByRole("alert")).toHaveTextContent("Something went wrong");
    await userEvent.setup().click(screen.getByRole("button", { name: "Back" }));
    expect(screen.getByText("Page /l/unread")).toBeInTheDocument();
  });

  describe("a screen that could not be downloaded", () => {
    beforeEach(() => resetLazyScreensForTests());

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
      expect(await screen.findByRole("alert")).toHaveTextContent("Kipple can't be reached");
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
      await userEvent.setup().click(await screen.findByRole("button", { name: "Try again" }));
      await waitFor(() => expect(load).toHaveBeenCalledTimes(2));
      expect(await screen.findByRole("alert")).toHaveTextContent("Kipple can't be reached");
      const reload = vi.fn();
      await retryFailedScreens(reload); // what the button does next
      expect(reload).toHaveBeenCalledTimes(1);
    });

    describe("with its files named in the page", () => {
      let link: HTMLLinkElement;
      beforeEach(() => {
        link = Object.assign(document.createElement("link"), { rel: "modulepreload", href: "/assets/FeedsScreen-1.js" });
        document.head.append(link);
        vi.spyOn(console, "error").mockImplementation(() => {});
      });
      afterEach(() => {
        link.remove();
        setOnline(true);
      });
      const failing = () => {
        const load = vi.fn(async (): Promise<{ default: () => ReactNode }> => {
          throw new TypeError("Importing a module script failed.");
        });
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
        expect(asked).toHaveBeenCalledWith(link.href, { cache: "no-cache" });
      });

      it("neither downloads nor reloads while Kipple does not answer, however often it is pressed", async () => {
        vi.stubGlobal("fetch", async () => Promise.reject(new TypeError("Load failed")));
        const load = failing();
        await screen.findByRole("alert");
        const reload = vi.fn();
        for (let i = 0; i < 3; i++) expect(await retryFailedScreens(reload)).toBe("unreachable");
        expect(load).toHaveBeenCalledTimes(1);
        expect(reload).not.toHaveBeenCalled();
      });

      it("reloads the app on the second press when the server no longer has them", async () => {
        vi.stubGlobal("fetch", async () => new Response("", { status: 404 }));
        failing();
        await userEvent.setup().click(await screen.findByRole("button", { name: "Try again" }));
        await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Kipple got an answer it didn't expect."));
        const reload = vi.fn();
        await retryFailedScreens(reload);
        expect(reload).toHaveBeenCalledTimes(1);
      });

      it("downloads the screen by itself once Kipple answers again", async () => {
        vi.stubGlobal("fetch", async () => new Response(""));
        act(() => setOnline(false));
        const load = failing();
        // The offline notice says the cause, so the message does not.
        expect(await screen.findByRole("alert")).toHaveTextContent("This screen didn't load");
        expect(load).toHaveBeenCalledTimes(1);
        act(() => setOnline(true));
        await waitFor(() => expect(load).toHaveBeenCalledTimes(2));
      });
    });

    it("leaves the navigation and the offline notice of the app around it", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      mockFetch({ "GET /api/bootstrap": () => json(bootstrap), "GET /api/items": () => json(pageOf([card(1)])) });
      window.history.replaceState({ idx: 0 }, "", "/feeds");
      render(<App client={makeQueryClient({ retry: false })} />);
      expect(await screen.findByText("Kipple can't be reached")).toBeInTheDocument();
      expect(screen.getByRole("link", { name: "Settings" })).toBeInTheDocument();
      expect(screen.getByTestId("offline-notice")).toBeInTheDocument();
    });
  });
});
