import { browserOnlineStore, noteResponse, setOnline, setSessionExpired } from "@/lib/offlineState";
import { createStore } from "@/lib/store";

/** ApiError code for a request the access proxy in front of Kipple redirected to its login page. */
export const SESSION_EXPIRED = "session_expired";

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  /** The parsed JSON error body, when there was one (settings 400s carry `keys` and `issues`). */
  readonly body: Record<string, unknown> | null;
  /** Retry-After of an error answer, in milliseconds (0 when absent). */
  readonly retryAfterMs: number;
  /** The answer came from Kipple itself (it carries Kipple's API header), not from a proxy or tunnel in front of it. */
  fromKipple = false;
  constructor(status: number, code: string, body: Record<string, unknown> | null = null, retryAfterMs = 0) {
    super(`${status} ${code}`);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.body = body;
    this.retryAfterMs = retryAfterMs;
  }
}

/** Whether the session is signed in. `unknown` until the first API answer. */
export type AuthState = "unknown" | "in" | "out";
export const authStore = createStore<AuthState>("unknown");

/**
 * True once a signed-in session was ended by the server (a 401 on a request that was signed in: the cookie expired, was
 * cleared, or the password was changed on another device). The sign-in form says so. A sign-out you chose never sets it.
 */
export const sessionLostStore = createStore<boolean>(false);

/**
 * True after a sign-out you chose: the signed-in app became signed out without the server ending the session. The
 * sign-in form says "You signed out." Signing in clears it.
 */
export const signedOutStore = createStore<boolean>(false);
{
  let was = authStore.get();
  authStore.subscribe(() => {
    const now = authStore.get();
    if (was === "in" && now === "out" && !sessionLostStore.get()) signedOutStore.set(true);
    was = now;
  });
}

/**
 * True while a sign-out you chose is under way: from just before it asks the server until the sign-in screen shows
 * (or the server refuses it). The server may already have ended the session, so api() sends no signed-in request
 * meanwhile except the sign-out itself (SIGN_OUT_PATH), and a 401 of a request already on its way neither ends the
 * sign-in early nor counts as a lost session.
 */
export const signingOutStore = createStore<boolean>(false);
/** The sign-out request: the one signed-in request api() still sends while a sign-out is under way. */
export const SIGN_OUT_PATH = "/api/auth/logout";
/** How long the sign-out waits for the server before it is given up and the app carries on signed in. */
export const SIGN_OUT_MS = 10_000;

/**
 * What api() throws for a signed-in request it does not send during a sign-out. It is an AbortError, so it reads as a
 * cancelled request everywhere; the offline queue tells it apart to keep the change for later.
 */
export class NotSentWhileSigningOut extends DOMException {
  constructor() {
    super("not sent: a sign-out is under way", "AbortError");
  }
}
export function chooseSignOut(chosen: boolean) {
  signingOutStore.set(chosen);
}

/** The one place the app becomes signed in: a lost-session note and a sign-out intent end with it. */
export function setSignedIn() {
  signingOutStore.set(false);
  sessionLostStore.set(false);
  signedOutStore.set(false);
  authStore.set("in");
}

/**
 * Set when a signed-in request is refused by the open gate (an account with no password, reached from an address or
 * network the server does not allow: 403 open_refused). The app then shows why instead of a broken screen. Cleared by
 * the next request that goes through.
 */
export const openRefusedStore = createStore<{ reason: string | null } | null>(null);

/** X-Kipple-Client doubles as the stats attribution: pwa when installed. */
export function clientKind(): "web" | "pwa" {
  try {
    const nav = navigator as Navigator & { standalone?: boolean };
    if (nav.standalone === true || window.matchMedia("(display-mode: standalone)").matches) return "pwa";
  } catch {
    /* fall through */
  }
  return "web";
}

export interface RequestOptions {
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  /** A plain value is sent as JSON; FormData is sent as multipart (the browser sets the boundary). */
  body?: unknown;
  params?: Record<string, string | number | undefined | null>;
  signal?: AbortSignal;
  /** A background request: a network failure is not evidence that the app is offline. */
  quiet?: boolean;
  /**
   * A request made before there is a sign-in (the setup and sign-in screens): its answer never changes the sign-in
   * state, so a 401 does not flip the app to signed out and a success does not flip it to signed in.
   */
  anon?: boolean;
  /** With `anon`: a success is a sign-in (setup account creation, open-mode sign-in), so it does turn the app to signed in. */
  signsIn?: boolean;
  /** Extra request headers. */
  headers?: Record<string, string>;
  /** Filled in with what the answer was: `cached` when the service worker served its stored copy (X-Kipple-Cache). */
  meta?: { cached?: boolean };
}

export function buildPath(path: string, params?: RequestOptions["params"]): string {
  if (!params) return path;
  const usp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== "") usp.set(k, String(v));
  }
  const qs = usp.toString();
  return qs ? `${path}?${qs}` : path;
}

/** How long a request keeps retrying while the server answers 503 maintenance (a search-index rebuild, up to 45 s). */
const MAINTENANCE_WAIT_MS = 60_000;

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new DOMException("Aborted", "AbortError"));
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(new DOMException("Aborted", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Same-origin JSON fetch. Adds X-Kipple-Client (required on every write, see
 * design section 7), returns parsed JSON (undefined for 204) and throws
 * ApiError. A 401 also flips authStore to "out", which shows the login screen.
 * A 503 maintenance answer (the server's search index is being rebuilt) is
 * retried after its Retry-After for up to MAINTENANCE_WAIT_MS, so a change made
 * meanwhile is applied rather than lost.
 */
export async function api<T = void>(path: string, opts: RequestOptions = {}): Promise<T> {
  const deadline = Date.now() + MAINTENANCE_WAIT_MS;
  for (;;) {
    try {
      return await apiOnce<T>(path, opts);
    } catch (e) {
      if (!(e instanceof ApiError) || e.status !== 503 || e.code !== "maintenance") throw e;
      const wait = Math.min(Math.max(e.retryAfterMs || 5_000, 1_000), 15_000);
      if (Date.now() + wait > deadline) throw e;
      await sleep(wait, opts.signal);
    }
  }
}

async function apiOnce<T>(path: string, opts: RequestOptions): Promise<T> {
  // During a sign-out a signed-in request would only answer 401. It is not sent, and fails as a cancelled one does.
  if (signingOutStore.get() && !opts.anon && path !== SIGN_OUT_PATH) throw new NotSentWhileSigningOut();
  const method = opts.method ?? "GET";
  const headers: Record<string, string> = { ...opts.headers, Accept: "application/json", "X-Kipple-Client": clientKind() };
  let body: string | FormData | undefined;
  if (opts.body instanceof FormData) {
    body = opts.body;
  } else if (opts.body !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(opts.body);
  }
  let res: Response;
  try {
    res = await fetch(buildPath(path, opts.params), {
      method,
      headers,
      body,
      credentials: "same-origin",
      // Kipple's API never redirects. A redirect is the access proxy in front of it sending an expired session to
      // its login page: followed, that cross-origin hop fails like a dropped network and the app would say
      // "offline" and queue changes. Kept manual, it arrives as an opaque redirect and is said for what it is.
      redirect: "manual",
      signal: opts.signal,
    });
  } catch (e) {
    if (e instanceof DOMException && e.name === "AbortError") throw e;
    if (!opts.quiet) setOnline(false);
    throw new ApiError(0, "network");
  }
  if (res.type === "opaqueredirect") {
    setOnline(true); // something answered: the network is fine
    setSessionExpired();
    throw new ApiError(401, SESSION_EXPIRED);
  }
  const cached = !!res.headers.get("X-Kipple-Cache");
  if (opts.meta) opts.meta.cached = cached;
  // A live answer (not the worker's stored copy) proves the proxy lets requests through again.
  if (!cached) setSessionExpired(false);
  noteResponse(res, opts.quiet);
  if (res.status === 401 && !opts.anon) {
    // During a sign-out you chose, the sign-out itself shows the sign-in screen once the offline copies are gone.
    if (!signingOutStore.get()) {
      if (authStore.get() === "in") sessionLostStore.set(true);
      authStore.set("out");
    }
    throw new ApiError(401, "auth");
  }
  if (!res.ok) {
    let code = "http_" + res.status;
    let body: Record<string, unknown> | null = null;
    try {
      body = (await res.json()) as Record<string, unknown>;
      if (typeof body.error === "string") code = body.error;
    } catch {
      /* non-JSON error body */
    }
    if (res.status === 403 && code === "open_refused" && !opts.anon && !path.startsWith("/api/auth/open") && !path.startsWith("/api/setup/")) {
      openRefusedStore.set({ reason: typeof body?.reason === "string" ? body.reason : null });
    }
    const ra = Number(res.headers.get("Retry-After"));
    const err = new ApiError(res.status, code, body, Number.isFinite(ra) && ra > 0 ? ra * 1000 : 0);
    err.fromKipple = res.headers.has("X-Kipple-API");
    throw err;
  }
  if ((!opts.anon || opts.signsIn) && authStore.get() !== "in") setSignedIn();
  if ((!opts.anon || opts.signsIn) && openRefusedStore.get()) openRefusedStore.set(null);
  if (res.status === 204) return undefined as T;
  const text = await res.text();
  return (text ? JSON.parse(text) : undefined) as T;
}

/** A wait the server asked for, in words: 5 s when none was given, at least 1 s, minutes from 90 s. */
function waitWords(ms: number): string {
  const s = Math.max(1, Math.round((ms || 5_000) / 1000));
  return s >= 90 ? `${Math.ceil(s / 60)} minutes` : s === 1 ? "1 second" : `${s} seconds`;
}

/**
 * What a 503 "busy" answer to a password check means. The server gives one answer for two causes (its password checker
 * is occupied, or this address typed several wrong passwords and is being slowed down) and refuses even a correct
 * password until the wait is over, so the message names both and the wait the server asked for.
 */
export function busyMessage(e: ApiError): string {
  return `Sign-in is paused for about ${waitWords(e.retryAfterMs)}: Kipple is busy, or there were several wrong passwords from this address. A correct password is refused until then.`;
}

/** Why a request failed, in the three words a reader needs: no network, no answer, or an answer that was an error. */
export type FailureCause = "offline" | "unreachable" | "server";

/** The reader's phrase for each cause. */
export const CAUSE_PHRASE: Record<FailureCause, string> = {
  offline: "You're offline",
  unreachable: "Kipple can't be reached",
  server: "Kipple's server had a problem",
};

/**
 * The cause of a failure, or null when it is none of the three (a refusal, a 404, an expired sign-in). No answer is
 * "offline" only when the browser itself says it has no network. An error answer is the server's problem only when it
 * came from Kipple (it carries Kipple's API header); a 502, 503, 504 or 530 from a proxy or tunnel in front of a Kipple
 * that is not running is "can't be reached".
 */
export function failureCause(e: unknown): FailureCause | null {
  if (!(e instanceof ApiError)) return null;
  if (e.status === 0) return browserOnlineStore.get() ? "unreachable" : "offline";
  if (e.status >= 500 && e.code !== "maintenance") return e.fromKipple ? "server" : "unreachable";
  return null;
}

/** Human message for an error: one sentence, no retry advice (the screen's "Try again" button carries that). */
export function errorMessage(e: unknown): string {
  if (e instanceof ApiError && e.status === 503 && e.code === "busy" && e.fromKipple) {
    return `Kipple is busy with other feeds and pages. Try again in about ${waitWords(e.retryAfterMs)}.`;
  }
  const cause = failureCause(e);
  if (cause) return `${CAUSE_PHRASE[cause]}.`;
  if (e instanceof ApiError) {
    if (e.code === "range_too_big" && typeof e.body?.message === "string") return e.body.message;
    if (e.code === SESSION_EXPIRED) return "Your sign-in has expired. Reload Kipple to sign in again.";
    if (e.status === 429) return "Too many attempts. Wait a few minutes.";
    if (e.code === "maintenance") return "Kipple is busy rebuilding its search index. Wait a minute.";
    if (e.code === "disabled") return "The feed is paused or gone. Resume it in Feed health first.";
    if (e.status === 404) return "That item is no longer available.";
  }
  return "Something went wrong.";
}

/** A failure told once: what could not be done, then why. `failed("star this article", e)`; `cause` replaces the generic reason. */
export function failed(action: string, e: unknown, cause: string = errorMessage(e)): string {
  return `Couldn't ${action}. ${cause}`;
}
