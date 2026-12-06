// The web app is embedded in the kipple binary when `go build` runs, so a binary built while web/dist is missing serves
// only the server's placeholder page, and one built over a stale web/dist serves old screens. seed.mjs and
// scripts/maintainers/readme-clips.mjs both call buildWebIfStale before they build Kipple.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

/** The newest modification time under `path` (a file or a folder), or 0 when it does not exist. */
function newest(path) {
  if (!existsSync(path)) return 0;
  const st = statSync(path);
  if (!st.isDirectory()) return st.mtimeMs;
  return readdirSync(path).reduce((m, e) => Math.max(m, newest(join(path, e))), st.mtimeMs);
}

/** Whether web/dist is missing or older than any of the web app's sources. `root` is the repository's root folder. */
export function webBuildStale(root) {
  const built = newest(join(root, "web", "dist", "index.html"));
  if (built === 0) return true;
  const sources = ["src", "public", "sw", "index.html", "package.json", "package-lock.json", "vite.config.ts", "tsconfig.json"];
  return sources.some((p) => newest(join(root, "web", p)) > built);
}

/** Runs `npm run build` in web/ when web/dist is missing or stale. Returns 0 when web/dist is current, else npm's exit code. */
export function buildWebIfStale(root) {
  if (!webBuildStale(root)) return 0;
  console.log("building the web app (web/dist is missing or older than its sources) ...");
  const web = spawnSync("npm", ["run", "build"], { cwd: join(root, "web"), stdio: "inherit", shell: process.platform === "win32" });
  if (web.error) console.error(`could not run npm: ${web.error.message} (is Node's npm on PATH?)`);
  return web.status ?? 1;
}
