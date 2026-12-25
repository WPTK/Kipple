import { createElement, lazy, type ComponentProps, type ComponentType, type LazyExoticComponent } from "react";

/** A screen of the app (a lazy chunk) could not be downloaded: offline, or a build that has since been replaced. */
export class ChunkLoadError extends Error {
  constructor(cause: unknown) {
    super("a screen of Kipple could not be downloaded", { cause });
    this.name = "ChunkLoadError";
  }
}

/** Screens whose download failed, each with the way to start a fresh one. */
const failed = new Set<() => void>();
/** Whether a retry already had an answer from the server since the last success. */
let retried = false;
/** Whether a download failed after such an answer: only then does loading the whole app again help. */
let failedAgain = false;

/**
 * React.lazy for a screen, with a way back after a failed download. React.lazy keeps a rejected load for good, so
 * the same component would throw the same error on every later render; this one swaps in a fresh React.lazy after
 * a failure (resetFailedScreens), and the next render downloads the chunk again.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the props of any screen pass through unchanged
export function lazyScreen<T extends ComponentType<any>>(load: () => Promise<{ default: T }>): ComponentType<ComponentProps<T>> {
  type P = ComponentProps<T>;
  const make = (): LazyExoticComponent<T> =>
    lazy(() =>
      load().then(
        (m) => {
          retried = failedAgain = false;
          return m;
        },
        (e: unknown) => {
          failed.add(reset);
          failedAgain = retried;
          throw new ChunkLoadError(e);
        },
      ),
    );
  let current = make();
  function reset(): void {
    current = make();
  }
  function Screen(props: P) {
    return createElement(current as ComponentType<P>, props);
  }
  return Screen;
}

/** Let every screen whose download failed try again on its next render. Returns whether there was one. */
export function resetFailedScreens(): boolean {
  if (failed.size === 0) return false;
  for (const reset of [...failed]) reset();
  failed.clear();
  return true;
}

/**
 * What "Try again" came to: the screen is drawn again, Kipple does not answer, the sign-in in front of it has expired
 * (only a reload into its login page helps), or the whole app is being loaded again.
 */
export type Retried = "again" | "unreachable" | "signedOut" | "reloading";

/**
 * "Try again" after a failed screen download. The files of a screen and of what it shares with others are named in the
 * page's preload links. They are asked of the server first: WebKit keeps a script that failed and answers the next import
 * with that failure, after a reload of the page too, until something else has fetched it. While the server does not answer
 * (or what stands in front of it answers 502 and the like) nothing more is done, nor when that sends the request to its
 * login page, a redirect that is not followed (see api/client.ts). When the server no longer has one of them, its
 * build has been replaced, and the whole app is loaded again at once: the new page names the new files. Otherwise the
 * screen is downloaded again in place, and the app is loaded again only if that has failed before.
 *
 * The page names no files of a small screen or dialog, so this file itself is always asked for too: by HEAD, which the
 * service worker leaves alone, where it would answer a GET with its own copy while Kipple is away.
 */
export async function retryFailedScreens(reload: () => void = () => window.location.reload()): Promise<Retried> {
  const files = [...document.querySelectorAll<HTMLLinkElement>('link[rel="modulepreload"]')];
  let answers: Response[];
  try {
    answers = await Promise.all([
      fetch(import.meta.url, { method: "HEAD", cache: "no-cache", redirect: "manual" }),
      ...files.map((l) => fetch(l.href, { cache: "no-cache", redirect: "manual" })),
    ]);
  } catch {
    return "unreachable";
  }
  if (answers.some((r) => r.type === "opaqueredirect")) return "signedOut";
  if (answers.some((r) => r.status >= 500)) return "unreachable";
  if (failedAgain || !answers.every((r) => r.ok)) {
    reload();
    return "reloading";
  }
  retried = true;
  resetFailedScreens();
  return "again";
}

/** Tests: forget earlier failures. */
export function resetLazyScreensForTests(): void {
  failed.clear();
  retried = failedAgain = false;
}
