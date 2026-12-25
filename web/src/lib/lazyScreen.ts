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
/** Whether "Try again" already had an answer from the server since the last success. */
let retried = false;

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
          retried = false;
          return m;
        },
        (e: unknown) => {
          failed.add(reset);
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

/** What "Try again" came to: the screen is drawn again, Kipple does not answer, or it answers without the screen. */
export type Retried = "again" | "unreachable" | "other";

/**
 * "Try again" after a failed screen download. The files of a screen and of what it shares with others are named in the
 * page's preload links. They are asked of the server first: WebKit keeps a script that failed and answers the next import
 * with that failure, after a reload of the page too, until something else has fetched it. While the server does not answer
 * nothing more is done. Then the screen is downloaded again in place, and if that has failed before, or the server no
 * longer has a file (a build that has been replaced), the whole app is loaded again.
 */
export async function retryFailedScreens(reload: () => void = () => window.location.reload()): Promise<Retried> {
  const files = [...document.querySelectorAll<HTMLLinkElement>('link[rel="modulepreload"]')];
  let whole: boolean;
  try {
    whole = (await Promise.all(files.map((l) => fetch(l.href, { cache: "no-cache" })))).every((r) => r.ok);
  } catch {
    return "unreachable";
  }
  if (retried) {
    reload();
    return "other";
  }
  retried = true;
  if (!whole) return "other";
  resetFailedScreens();
  return "again";
}

/** Tests: forget earlier failures. */
export function resetLazyScreensForTests(): void {
  failed.clear();
  retried = false;
}
