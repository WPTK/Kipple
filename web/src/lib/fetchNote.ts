import { waitLine } from "@/lib/feedStatus";

// The notes of a feed's fetch log (docs/design.md 2.2) are stored as codes; this is what a reader sees of them.

const count = (n: string): string => Number(n).toLocaleString();
const articles = (n: string): string => `${count(n)} article${n === "1" ? "" : "s"}`;
/** "1 of 40 articles was", "3 of 40 articles were". */
const share = (n: string, all: string, one: string, many: string): string => `${count(n)} of ${articles(all)} ${n === "1" ? one : many}`;

const units = (n: number, unit: string): string => (n ? `${n} ${unit}${n === 1 ? "" : "s"}` : "");
/** Hours and minutes, never more than `s` seconds: it is said as "at least". */
function duration(s: number): string {
  if (s < 60) return units(s, "second");
  return [units(Math.floor(s / 3600), "hour"), units(Math.floor((s % 3600) / 60), "minute")].filter(Boolean).join(" ");
}

const NOTES: readonly [code: RegExp, words: (m: string[], at: number) => string][] = [
  [/^skipped: host retry-after until (\S+)$/, ([until], at) => waitLine(Date.parse(until!) / 1000 || null, at * 1000)],
  [/^retry_after=(\d+)s$/, ([s]) => `Kipple waits at least ${duration(Number(s))} before it asks this site again.`],
  [/^items_over_limit: kept (\d+) of (\d+)$/, ([kept, all]) => `The feed holds ${articles(all!)}. Kipple reads the newest ${count(kept!)}.`],
  [/^skipped_malformed_items: (\d+)\/(\d+)$/, ([n, all]) => `Kipple couldn't read ${count(n!)} of ${articles(all!)}.`],
  [/^item_html_cut: (\d+)\/(\d+)$/, ([n, all]) => `${share(n!, all!, "was", "were")} too long and ${n === "1" ? "was" : "were"} cut short.`],
  [/^guid_duplicates: (\d+)\/(\d+)$/, ([n, all]) => `${share(n!, all!, "has", "have")} the same ID as another one in the feed.`],
  [/^guid_churn_suspected$/, () => "The site seems to have given its articles new IDs, so ones you already have can show as new."],
  [/^initial_read: (\d+)$/, ([n]) => `${count(n!)} older article${n === "1" ? "" : "s"} came in as read.`],
  [
    /^filters: muted (\d+), marked_read (\d+), starred (\d+)$/,
    ([muted, read, starred]) => `Your filters: ${[[muted, "muted"], [read, "marked read"], [starred, "starred"]].filter(([n]) => n !== "0").map(([n, what]) => `${count(n!)} ${what}`).join(", ")}.`,
  ],
  [/^rekeyed: (\d+)$/, ([n]) => `Kipple matched ${articles(n!)} you already have.`],
  [/^legacy_keys: (\d+)$/, ([n]) => `Kipple matched ${articles(n!)} saved by an older version.`],
  [/^legacy_key_refused: (\d+)$/, ([n]) => `${articles(n!)} saved by an older version couldn't be matched and came in again.`],
  [/^discovered: \S+ -> (\S+)$/, ([to]) => `The address was a web page. Kipple found its feed at ${to}`],
  [/^redirect_migrated: \S+ -> (\S+)$/, ([to]) => `The feed moved. Kipple uses the new address: ${to}`],
  [/^redirect_target_owned_by_feed \d+$/, () => "The feed moved to the address of another feed you have, so its address was left as it is."],
  [
    /^redirect_held_new_site: (\S+) is on another site; the feed's HTTP credentials or network exceptions apply only to (\S+), so .*$/,
    ([to, host]) => `The feed moved to another site: ${to}. Its login or unsafe options are only for ${host}, so Kipple didn't change the address. Edit the feed to accept the move.`,
  ],
  [/^redirect_not_recorded: the address redirected to is longer than (\d+) characters$/, ([n]) => `The feed moved to an address longer than ${count(n!)} characters, so its address was left as it is.`],
  [/^redirect_not_recorded: .*$/, () => "The feed moved to an address that can't be right, so its address was left as it is."],
  [/^fulltext: skipped \(re-key pending\)$/, () => "Full text was not fetched while duplicate detection was being applied again."],
  [/^fulltext: skipped \(could not check existing items\)$/, () => "Full text was not fetched because Kipple couldn't check the articles it has."],
  [/^fulltext_picked: (\d+)$/, ([n]) => `${articles(n!)} ${n === "1" ? "was" : "were"} queued for ${n === "1" ? "its" : "their"} full text.`],
  [/^fulltext_deferred: (\d+)$/, ([n]) => `${articles(n!)} ${n === "1" ? "gets its full text when you open it" : "get their full text when you open them"}.`],
];

// The server joins a row's notes with "; ", which the text of one note can hold too: a new note starts at a known code.
const NEXT_NOTE =
  /; (?=(?:skipped: host|retry_after=|items_over_limit:|skipped_malformed_items:|item_html_cut:|guid_duplicates:|guid_churn_suspected|initial_read:|filters:|rekeyed:|legacy_keys:|legacy_key_refused:|discovered:|redirect_(?:migrated|target_owned_by_feed|held_new_site|not_recorded)|fulltext(?::|_picked:|_deferred:)))/;

/** A log row's notes in words, times in the reader's zone beside the row's own (`startedAt`, unix seconds). A note without words here is shown as it is. */
export function fetchNotes(note: string | null, startedAt: number): string[] {
  if (!note) return [];
  return note.split(NEXT_NOTE).map((n) => {
    for (const [code, words] of NOTES) {
      const m = code.exec(n);
      if (m) return words(m.slice(1), startedAt);
    }
    return n;
  });
}
