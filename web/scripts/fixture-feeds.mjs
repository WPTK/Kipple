// A tiny local feed server, so a throwaway Kipple can be seeded with no outside network (CI, offline work).
//
//   node scripts/fixture-feeds.mjs [--port 1994]       serves http://127.0.0.1:1994/feed/<name>.xml
//   KIPPLE_SEED_FEEDS_URL=http://127.0.0.1:1994 npm run seed      imports those feeds instead of the public ones
//
// Five RSS feeds with a dozen dated articles each (newest first, dated from now, so nothing is old), each entry whole and
// with a longer web page behind its link, and under /design/ the design review's library (design-feeds.mjs). Loopback
// only, and read-only: it never writes anything.
import { createServer } from "node:http";
import { parseArgs } from "node:util";
import { designRoute } from "./design-feeds.mjs";

export const FIXTURE_FEEDS = [
  ["Go Blog", "go-blog"],
  ["Hacker News", "news"],
  ["xkcd", "comics"],
  ["Ars Technica", "tech"],
  ["NASA", "space"],
];
const TOPICS = ["compilers", "gardens", "satellites", "maps", "bridges", "weather", "type systems", "rivers", "clocks", "libraries", "engines", "harbors"];

const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;");
// Long enough that Kipple takes the entry for a whole one and fetches no page unless asked.
const body = (topic, title) =>
  `The long read about ${topic}, from ${title}. A paragraph of text so the article has a body, and a second sentence about the same thing. ` +
  "It goes on for long enough to be a whole article of its own, with a third sentence that says what the first two said in other words, and a fourth that rounds it off. " +
  "A last sentence keeps every entry well past the length under which an entry is taken for only the start of one.";
/** The web page behind an entry's link: the entry's words and more, so the page is worth reading. */
function page(title, topic) {
  const more = [1, 2, 3, 4].map((n) => `<p>Part ${n} of the web page about ${topic}, which the feed did not send. ${body(topic, title)}</p>`).join("");
  return `<!doctype html><html lang="en"><head><title>The story of ${esc(topic)}</title></head><body><article><h1>The story of ${esc(topic)}</h1><p>${esc(body(topic, title))}</p>${more}</article></body></html>`;
}
function feed(name, title, base) {
  const now = Date.now();
  const items = TOPICS.map((topic, i) => {
    const when = new Date(now - (i * 3 + 1) * 3600_000).toUTCString();
    const t = `The story of ${topic} in ${title}`;
    return `<item><title>${esc(t)}</title><link>${base}/${name}/${i}</link><guid isPermaLink="false">${name}-${i}</guid><pubDate>${when}</pubDate><description>${esc(`<p>${body(topic, title)}</p>`)}</description></item>`;
  }).join("");
  return `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>${esc(title)}</title><link>${base}/${name}</link><description>${esc(title)} (test feed)</description>${items}</channel></rss>`;
}

export function serve(port) {
  const server = createServer((req, res) => {
    if (designRoute(req, res, `http://127.0.0.1:${server.address().port}`)) return;
    const a = /^\/page\/([a-z-]+)\/(\d+)$/.exec(req.url ?? "");
    const of = a && FIXTURE_FEEDS.find(([, n]) => n === a[1]);
    if (of && TOPICS[Number(a[2])]) {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(page(of[0], TOPICS[Number(a[2])]));
      return;
    }
    const m = /^\/feed\/([a-z-]+)\.xml$/.exec(req.url ?? "");
    const f = m && FIXTURE_FEEDS.find(([, n]) => n === m[1]);
    if (!f) {
      res.writeHead(404).end("not found");
      return;
    }
    res.writeHead(200, { "Content-Type": "application/rss+xml; charset=utf-8" }).end(feed(f[1], f[0], `http://127.0.0.1:${port}/page`));
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve(server));
  });
}

if (process.argv[1]?.endsWith("fixture-feeds.mjs")) {
  const { values } = parseArgs({ options: { port: { type: "string", default: "1994" } } });
  await serve(Number(values.port));
  console.log(`fixture feeds at http://127.0.0.1:${values.port}/feed/<name>.xml (${FIXTURE_FEEDS.map(([, n]) => n).join(", ")})`);
}
