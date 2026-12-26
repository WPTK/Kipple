import { describe, expect, it } from "vitest";
import { fetchNotes } from "./fetchNote";

const started = new Date(2026, 8, 24, 15, 50).getTime() / 1000;
const until = new Date(2026, 8, 24, 17, 47, 45);

describe("the notes of the fetch log, in words", () => {
  it("tells a wait in the reader's own time", () => {
    const note = `skipped: host retry-after until ${until.toISOString().replace(".000", "")}`;
    expect(fetchNotes(note, started)).toEqual([`The site was busy, so Kipple waits until ${until.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })} before it asks again.`]);
    // "At least" is never more than the site asked for.
    for (const [s, words] of [[7200, "2 hours"], [5400, "1 hour 30 minutes"], [9000, "2 hours 30 minutes"], [3660, "1 hour 1 minute"], [119, "1 minute"], [45, "45 seconds"]])
      expect(fetchNotes(`retry_after=${s}s`, started)).toEqual([`Kipple waits at least ${words} before it asks this site again.`]);
  });

  it("tells every note the server writes, each on its own, and leaves no code in it", () => {
    const all: [string, string][] = [
      ["items_over_limit: kept 2000 of 5000", `The feed holds ${(5000).toLocaleString()} articles. Kipple reads the newest ${(2000).toLocaleString()}.`],
      ["skipped_malformed_items: 2/40", "Kipple couldn't read 2 of 40 articles."],
      ["item_html_cut: 1/40", "1 of 40 articles was too long and was cut short."],
      ["guid_duplicates: 3/40", "3 of 40 articles have the same ID as another one in the feed."],
      ["guid_churn_suspected", "The site seems to have given its articles new IDs, so ones you already have can show as new."],
      ["initial_read: 12", "12 older articles came in as read."],
      ["filters: muted 2, marked_read 0, starred 1", "Your filters: 2 muted, 1 starred."],
      ["rekeyed: 5", "Kipple matched 5 articles you already have."],
      ["legacy_keys: 5", "Kipple matched 5 articles saved by an older version."],
      ["legacy_key_refused: 1", "1 article saved by an older version couldn't be matched and came in again."],
      ["discovered: http://x.test/ -> http://x.test/feed", "The address was a web page. Kipple found its feed at http://x.test/feed"],
      ["redirect_migrated: http://x.test/a -> https://x.test/a", "The feed moved. Kipple uses the new address: https://x.test/a"],
      ["redirect_target_owned_by_feed 7", "The feed moved to the address of another feed you have, so its address was left as it is."],
      ["redirect_held_new_site: https://y.test/a;b is on another site; the feed's HTTP credentials or network exceptions apply only to x.test, so the move is not automatic: edit the feed URL to accept it (they are then cleared unless the edit keeps them on)", "The feed moved to another site: https://y.test/a;b. Its login or unsafe options are only for x.test, so Kipple didn't change the address. Edit the feed to accept the move."],
      ["redirect_not_recorded: the server name redirected to is longer than DNS allows", "The feed moved to an address that can't be right, so its address was left as it is."],
      ["redirect_not_recorded: the address redirected to is longer than 500 characters", "The feed moved to an address longer than 500 characters, so its address was left as it is."],
      ["fulltext: skipped (re-key pending)", "Full text was not fetched while duplicate detection was being applied again."],
      ["fulltext: skipped (could not check existing items)", "Full text was not fetched because Kipple couldn't check the articles it has."],
      ["fulltext_picked: 20", "20 articles were queued for their full text."],
      ["fulltext_deferred: 1", "1 article gets its full text when you open it."],
    ];
    for (const [note, text] of all) expect(fetchNotes(note, started)).toEqual([text]);
    expect(fetchNotes(all.map(([n]) => n).join("; "), started)).toEqual(all.map(([, t]) => t));
  });

  it("shows a note it does not know as it is, and nothing for none", () => {
    expect(fetchNotes("something_new: 4; and more", started)).toEqual(["something_new: 4; and more"]);
    expect(fetchNotes(null, started)).toEqual([]);
  });
});
