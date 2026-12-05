import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MutationObserver, QueryClient } from "@tanstack/react-query";
import { authStore, signingOutStore } from "@/api/client";
import { keys } from "@/api/queryKeys";
import { BUNDLE, noteServerBuild, serverBuildStore } from "./buildInfo";
import { offlineStore } from "./offlineState";
import { clearToasts, toast } from "@/shell/toasts";
import { resetUndo, undoStore } from "./undo";
import { RELOADED_FOR, startQuietUpdates, type QuietUpdateOptions } from "./quietUpdate";

const MINUTE = 60_000;
const realBuild = BUNDLE.build;
const stops: Array<() => void> = [];
let clock = 0;

/** One life of the page with the quiet updates running. */
function launch(opts: Partial<QuietUpdateOptions> = {}) {
  serverBuildStore.set(null);
  const qc = new QueryClient();
  const reload = vi.fn();
  const asked = vi.spyOn(qc, "invalidateQueries");
  const stop = startQuietUpdates(qc, { unsent: async () => false, reload, now: () => clock, ...opts });
  stops.push(stop);
  return { qc, reload, asked, stop };
}

/** A live bootstrap named the server's web build; whatever it set off has run when this returns. */
async function answer(build: string) {
  noteServerBuild(build);
  await new Promise((r) => setTimeout(r, 0));
}

function setVisible(v: "visible" | "hidden") {
  vi.spyOn(document, "visibilityState", "get").mockReturnValue(v);
  document.dispatchEvent(new Event("visibilitychange"));
}

/** Hidden for `ms`, then looked at again. */
function away(ms: number) {
  setVisible("hidden");
  clock += ms;
  setVisible("visible");
}

beforeEach(() => {
  BUNDLE.build = "page000000";
  clock = 1_000_000;
  authStore.set("in");
  signingOutStore.set(false);
  offlineStore.set({ online: true, pending: 0, updateReady: false, sessionExpired: false });
  sessionStorage.removeItem(RELOADED_FOR);
  window.history.replaceState(null, "", "/l/unread");
  clearToasts();
  resetUndo();
});
afterEach(() => {
  stops.splice(0).forEach((s) => s());
  BUNDLE.build = realBuild;
  document.body.innerHTML = "";
  Reflect.deleteProperty(navigator, "serviceWorker");
  vi.restoreAllMocks();
});

/** A field the reader typed in and then left. */
function typedIn(html: string, text: string): HTMLInputElement {
  document.body.innerHTML = html;
  const field = document.body.firstElementChild as HTMLInputElement;
  field.value = text;
  field.dispatchEvent(new Event("input", { bubbles: true }));
  return field;
}

describe("at launch", () => {
  it("reloads when the first server answer names another build and the page is untouched", async () => {
    const { reload } = launch();
    await answer("server0001");
    expect(reload).toHaveBeenCalledOnce();
  });

  it("is decided by the first answer: a difference that shows up later waits for the next fresh start", async () => {
    const { reload } = launch();
    await answer("page000000");
    await answer("server0001");
    expect(reload).not.toHaveBeenCalled();
  });

  it.each(["pointerdown", "touchstart", "keydown", "wheel"])("leaves a page the reader has touched alone (%s)", async (type) => {
    const { reload } = launch();
    document.body.dispatchEvent(new Event(type, { bubbles: true }));
    await answer("server0001");
    expect(reload).not.toHaveBeenCalled();
  });

  it("gives up when the reader starts while the queue is being read", async () => {
    let read!: (v: boolean) => void;
    const { reload } = launch({ unsent: () => new Promise<boolean>((r) => (read = r)) });
    await answer("server0001");
    window.dispatchEvent(new Event("keydown"));
    read(false);
    await new Promise((r) => setTimeout(r, 0));
    expect(reload).not.toHaveBeenCalled();
  });

  it("gives up when the reader starts while the browser is asked about the worker", async () => {
    let found!: () => void;
    const getRegistration = () => new Promise<undefined>((r) => (found = () => r(undefined)));
    Object.defineProperty(navigator, "serviceWorker", { value: { getRegistration }, configurable: true });
    const { reload } = launch();
    await answer("server0001");
    window.dispatchEvent(new Event("pointerdown"));
    found();
    await new Promise((r) => setTimeout(r, 0));
    expect(reload).not.toHaveBeenCalled();
    expect(sessionStorage.getItem(RELOADED_FOR)).toBeNull();
  });
});

describe("coming back", () => {
  it("after five minutes hidden asks the server again, and reloads on an answer naming another build", async () => {
    const { reload, asked } = launch();
    window.dispatchEvent(new Event("pointerdown"));
    await answer("server0001"); // noticed while the reader was at work
    expect(reload).not.toHaveBeenCalled();
    away(5 * MINUTE);
    expect(asked).toHaveBeenCalledWith({ queryKey: keys.bootstrap });
    expect(reload).not.toHaveBeenCalled(); // not on what was known before
    await answer("server0001");
    expect(reload).toHaveBeenCalledOnce();
  });

  it("sooner than that changes nothing", async () => {
    const { reload, asked } = launch();
    await answer("page000000");
    away(5 * MINUTE - 1);
    await answer("server0001");
    expect(asked).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
  });

  it("counts from when the page was hidden, also for one that was launched hidden", async () => {
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    const { reload } = launch();
    await answer("page000000");
    clock += 6 * MINUTE;
    setVisible("visible");
    await answer("server0001");
    expect(reload).toHaveBeenCalledOnce();
  });

  it("leaves the page alone once the reader touches it", async () => {
    const { reload } = launch();
    await answer("page000000");
    away(10 * MINUTE);
    window.dispatchEvent(new Event("touchstart"));
    await answer("server0001");
    expect(reload).not.toHaveBeenCalled();
  });
});

describe("never", () => {
  const focused = (html: string) => {
    document.body.innerHTML = html;
    (document.body.firstElementChild as HTMLElement).focus();
  };

  it.each<[string, (qc: QueryClient) => void]>([
    ["while an article is open", () => window.history.replaceState(null, "", "/i/42?from=unread")],
    ["while a text field has focus", () => focused('<input type="search">')],
    ["while a text area has focus", () => focused("<textarea></textarea>")],
    ["while editable text has focus", () => focused('<div contenteditable="true" tabindex="0">x</div>')],
    ["over a field that still holds typing nobody saved", () => void typedIn('<input type="text">', "half a name")],
    ["over a text area that still holds typing nobody saved", () => void typedIn("<textarea></textarea>", "half a note")],
    ["while a dialog is open", () => void (document.body.innerHTML = '<div role="dialog"></div>')],
    ["while a menu is open", () => void (document.body.innerHTML = '<div role="menu"></div>')],
    ["while changes wait to be sent", () => offlineStore.set((s) => ({ ...s, pending: 2 }))],
    ["while a change is on its way", (qc) => void new MutationObserver(qc, { mutationFn: () => new Promise(() => {}) }).mutate()],
    ["while the app is offline", () => offlineStore.set((s) => ({ ...s, online: false }))],
    ["while the browser is offline", () => void vi.spyOn(navigator, "onLine", "get").mockReturnValue(false)],
    ["while the sign-in has expired", () => offlineStore.set((s) => ({ ...s, sessionExpired: true }))],
    ["during a sign-out", () => signingOutStore.set(true)],
    ["when signed out", () => authStore.set("out")],
    ["while a message offers Undo", () => undoStore.set({ toast: { id: 1, text: "3 articles marked read" }, canUndo: true })],
    ["while a message offers a way back", () => void toast("This feed now opens on the web page.", "info", { label: "Undo", run: () => {} })],
  ])("%s", async (_name, arrange) => {
    const { qc, reload } = launch();
    arrange(qc);
    await answer("server0001");
    expect(reload).not.toHaveBeenCalled();
    expect(sessionStorage.getItem(RELOADED_FOR)).toBeNull(); // the build is still to be tried
  });

  it("over a queue that holds changes, or cannot be read", async () => {
    const held = launch({ unsent: async () => true });
    await answer("server0001");
    held.stop();
    const broken = launch({ unsent: () => Promise.reject(new Error("blocked")) });
    await answer("server0001");
    expect(held.reload).not.toHaveBeenCalled();
    expect(broken.reload).not.toHaveBeenCalled();
  });

  it.each<[string, (field: HTMLInputElement) => void]>([
    ["emptied again", (field) => void (field.value = "")],
    ["gone", (field) => field.remove()],
  ])("but a field that was typed in and is %s holds nothing", async (_name, after) => {
    const { reload } = launch();
    after(typedIn('<input type="text">', "half a name"));
    await answer("server0001");
    expect(reload).toHaveBeenCalledOnce();
  });

  it("but a message that offers nothing is no reason to wait", async () => {
    const { reload } = launch();
    toast("Feed saved");
    await answer("server0001");
    expect(reload).toHaveBeenCalledOnce();
  });

  it("but a focused button or checkbox is no text field", async () => {
    const { reload } = launch();
    focused('<input type="checkbox">');
    await answer("server0001");
    expect(reload).toHaveBeenCalledOnce();
  });
});

describe("once for each server build", () => {
  it("does not reload again when the reload lands on the same old page, on any later fresh start", async () => {
    const first = launch();
    await answer("server0001");
    expect(first.reload).toHaveBeenCalledOnce();
    first.stop();
    const again = launch();
    await answer("server0001");
    away(10 * MINUTE);
    await answer("server0001");
    expect(again.reload).not.toHaveBeenCalled();
    away(10 * MINUTE);
    await answer("server0002"); // the next build is a new one
    expect(again.reload).toHaveBeenCalledOnce();
  });

  it("cannot be kept reloading by two servers that take turns", async () => {
    const one = launch();
    await answer("server0001");
    expect(one.reload).toHaveBeenCalledOnce();
    one.stop();
    BUNDLE.build = "server0001"; // the reload brought the second server's page, and the first one answers it
    const two = launch();
    await answer("page000000");
    expect(two.reload).toHaveBeenCalledOnce();
    two.stop();
    BUNDLE.build = "page000000";
    const three = launch();
    await answer("server0001");
    expect(three.reload).not.toHaveBeenCalled();
  });

  it("is remembered by each tab on its own, so every open tab takes the new build once", async () => {
    const first = launch();
    await answer("server0001");
    expect(first.reload).toHaveBeenCalledOnce();
    first.stop();
    sessionStorage.clear(); // another tab of the same browser: same localStorage, its own sessionStorage
    const second = launch();
    await answer("server0001");
    expect(second.reload).toHaveBeenCalledOnce();
  });

  it("does not reload at all where it cannot remember having done so", async () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("full", "QuotaExceededError");
    });
    const { reload } = launch();
    await answer("server0001");
    expect(reload).not.toHaveBeenCalled();
  });
});
