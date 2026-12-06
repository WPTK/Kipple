import type { About } from "@/api/about";

/** The service worker as this page sees it. */
interface WorkerFacts {
  /** The web build of the worker in control: null when none is, "" when it does not say (an older worker). */
  build: string | null;
  installing: boolean;
  waiting: boolean;
}

/** What only this browser knows. */
export interface ClientFacts {
  bundleVersion: string;
  bundleBuild: string;
  /** Null where there is no service worker to ask (an insecure origin, some private windows); "unread" when asking failed. */
  worker: WorkerFacts | "unread" | null;
  /** How many times a worker took control with the same web build as the one it replaced, since this page loaded. */
  sameBuildReinstalls: number;
  standalone: boolean;
  userAgent: string;
}

/** "3 h 12 min", "4 d 2 h", "45 s": the two biggest units that are not zero. */
export function uptimeText(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d > 0) return `${d} d ${h} h`;
  if (h > 0) return `${h} h ${m} min`;
  if (m > 0) return `${m} min`;
  return `${s} s`;
}

/** "Oct 1, 2026, 9:00 AM EDT": the start time in this browser\'s own time zone (the server reports UTC). */
export function startedText(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(undefined, { year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short" });
}

const yes = (b: boolean) => (b ? "yes" : "no");

const AUTH_LABELS: Record<About["auth_mode"], string> = {
  password: "password",
  access: "Cloudflare Access only (no web password)",
  open: "open (no password)",
};

/** The worker's state in one line, readable on a phone. */
export function workerText(c: Pick<ClientFacts, "worker">): string {
  const w = c.worker;
  if (!w) return "not available in this browser";
  if (w === "unread") return "could not be read";
  const control = w.build === null ? "none" : w.build === "" ? "a worker that does not report its build" : `build ${w.build}`;
  return `In control: ${control}. Installing: ${yes(w.installing)}. Waiting: ${yes(w.waiting)}.`;
}

/** One fact about this Kipple. `technical` rows are for a bug report: the debug text has them, the screen does not. */
interface Row {
  label: string;
  value: string;
  technical?: boolean;
}

/** Every row, in order. */
function allRows(a: About, c: ClientFacts): Row[] {
  return [
    { label: "Version", value: a.version },
    { label: "Commit", value: a.commit },
    { label: "Built", value: a.build_date },
    { label: "Go", value: `${a.go_version} (${a.os_arch})`, technical: true },
    { label: "Database schema", value: a.schema_version === a.schema_latest ? String(a.schema_version) : `${a.schema_version} (this build expects ${a.schema_latest})` },
    { label: "SQLite", value: a.sqlite_version || "unknown", technical: true },
    { label: "Running for", value: `${uptimeText(a.uptime_s)} (since ${startedText(a.started_at)})` },
    { label: "Time zone", value: a.tz },
    { label: "Data folder writable", value: yes(a.data_dir_writable) },
    { label: "Sign-in", value: AUTH_LABELS[a.auth_mode] ?? a.auth_mode },
    { label: "Cloudflare Access validation", value: a.access_enabled ? "on" : "off" },
    { label: "Public URL set", value: yes(a.public_url_set) },
    { label: "Web build on the server", value: a.web_build || "unknown" },
    ...browserRows(c),
  ];
}

/** The rows only this browser knows, which need no answer from the server. */
function browserRows(c: ClientFacts): Row[] {
  return [
    { label: "Web build in this page", value: `${c.bundleVersion} (${c.bundleBuild})` },
    { label: "Service worker", value: workerText(c) },
    ...(c.worker && c.worker !== "unread" ? [{ label: "Same-build reinstalls since this page loaded", value: String(c.sameBuildReinstalls) }] : []),
    { label: "Opened as", value: c.standalone ? "installed app" : "browser tab", technical: true },
    { label: "Browser", value: c.userAgent },
  ];
}

/** The rows the About screen shows, in order. */
export function aboutRows(a: About, c: ClientFacts): { label: string; value: string }[] {
  return allRows(a, c).filter((r) => !r.technical);
}

/** The rows the About screen shows when the server's details cannot be loaded. */
export function clientRows(c: ClientFacts): { label: string; value: string }[] {
  return browserRows(c).filter((r) => !r.technical);
}

/** The plain-text block for a bug report. Nothing in it identifies the person or where Kipple runs. */
export function debugText(a: About, c: ClientFacts): string {
  // The exact start time stays in UTC: a local rendering alone is ambiguous in a bug report.
  return ["Kipple debug info", ...allRows(a, c).map((r) => `${r.label}: ${r.value}`), `Started (UTC): ${a.started_at}`].join("\n");
}

/** How long the About screen waits for the browser or the worker before it says what it has. */
const WORKER_ANSWER_MS = 1000;

const within = <T>(p: Promise<T>, fallback: T): Promise<T> =>
  new Promise((resolve, reject) => {
    const t = setTimeout(() => resolve(fallback), WORKER_ANSWER_MS);
    p.then(resolve, reject).finally(() => clearTimeout(t));
  });

/** Ask a worker for its web build (web/sw/sw.js answers on the port it is handed); "" when it does not. */
export async function askBuild(worker: Pick<ServiceWorker, "postMessage">): Promise<string> {
  const { port1, port2 } = new MessageChannel();
  const answer = new Promise<string>((resolve) => {
    port1.onmessage = (e) => resolve(typeof e.data === "string" ? e.data : "");
  });
  try {
    worker.postMessage({ type: "build" }, [port2]);
    return await within(answer, "");
  } finally {
    port1.close();
  }
}

type Workers = Pick<ServiceWorkerContainer, "controller" | "getRegistration">;

async function readWorker(sw: Workers | undefined): Promise<ClientFacts["worker"]> {
  if (!sw) return null;
  try {
    const reg = await within<ServiceWorkerRegistration | undefined>(sw.getRegistration(), undefined);
    const build = sw.controller ? await askBuild(sw.controller) : null;
    return { build, installing: !!reg?.installing, waiting: !!reg?.waiting };
  } catch {
    return "unread";
  }
}

/** The browser-side facts, read when the About screen opens and again when a same-build reinstall is counted. Never throws. */
export async function readClientFacts(
  bundle: { version: string; build: string },
  sameBuildReinstalls: number,
  sw: Workers | undefined = typeof navigator === "undefined" ? undefined : navigator.serviceWorker,
): Promise<ClientFacts> {
  const worker = await readWorker(sw);
  let standalone = false;
  try {
    standalone = window.matchMedia("(display-mode: standalone)").matches || (navigator as { standalone?: boolean }).standalone === true;
  } catch {
    // matchMedia is missing in some test environments
  }
  return { bundleVersion: bundle.version, bundleBuild: bundle.build, worker, sameBuildReinstalls, standalone, userAgent: navigator.userAgent };
}
