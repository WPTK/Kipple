import { describe, expect, it } from "vitest";
import { resultPlace, searchSettings } from "./search";
import { allEntries, STATIC_ENTRIES } from "./index";
import { serverEntries } from "./server";
import type { SettingEntry } from "./types";
import type { SettingMeta } from "@/api/admin";

const entry = (e: Partial<SettingEntry> & Pick<SettingEntry, "id" | "label">): SettingEntry => ({ group: "appearance", section: "Reading appearance", kind: "setting", ...e });

const ENTRIES: SettingEntry[] = [
  entry({ id: "a.font", label: "Reading font", keywords: ["typeface"] }),
  entry({ id: "a.size", label: "Text size", options: ["Small", "Largest"] }),
  entry({ id: "a.badge", label: "Unread badge", options: ["Count", "Dot only", "Off"], help: "The unread number beside a feed" }),
  entry({ id: "a.theme", label: "Theme", group: "sync", section: "Checking feeds" }),
  entry({ id: "a.cafe", label: "Café menu" }),
];

const ids = (q: string, list = ENTRIES) => searchSettings(q, list).map((e) => e.id);

describe("searchSettings", () => {
  it("finds nothing for an empty or blank query", () => {
    expect(ids("")).toEqual([]);
    expect(ids("   ")).toEqual([]);
  });

  it("ignores case and accents", () => {
    expect(ids("READING FONT")).toEqual(["a.font"]);
    expect(ids("cafe")).toEqual(["a.cafe"]);
    expect(ids("café")).toEqual(["a.cafe"]);
  });

  it("needs every word to match, in any order", () => {
    expect(ids("font reading")).toEqual(["a.font"]);
    expect(ids("typeface badge")).toEqual([]);
  });

  it("matches a keyword, an option label, the description, the section and the group title", () => {
    expect(ids("typeface")).toEqual(["a.font"]);
    expect(ids("dot only")).toEqual(["a.badge"]);
    expect(ids("beside")).toEqual(["a.badge"]);
    expect(ids("checking")).toEqual(["a.theme"]);
    expect(ids("sync")).toEqual(["a.theme"]);
  });

  it("ranks a label above a keyword above an option above the description", () => {
    const list = [
      entry({ id: "help", label: "One", help: "the unread thing" }),
      entry({ id: "option", label: "Two", options: ["Unread"] }),
      entry({ id: "keyword", label: "Three", keywords: ["unread"] }),
      entry({ id: "label", label: "Unread" }),
    ];
    expect(ids("unread", list)).toEqual(["label", "keyword", "option", "help"]);
  });

  it("keeps page order among equal matches", () => {
    const list = [entry({ id: "b", label: "Size b" }), entry({ id: "a", label: "Size a" })];
    expect(ids("size", list)).toEqual(["b", "a"]);
  });

  it("uses the synonym list for words that cross groups, ranked below the person's own words", () => {
    const list = [entry({ id: "theme", label: "Theme" }), entry({ id: "size", label: "Text size" }), entry({ id: "dark", label: "Dark corners" })];
    expect(ids("dark mode", list)).toEqual(["theme"]);
    expect(ids("dark", list)).toEqual(["dark", "theme"]);
    expect(ids("font size", list)).toEqual(["size"]);
  });

  it("counts the first 12 words", () => {
    expect(ids("font ".repeat(11) + "nothing")).toEqual([]);
    expect(ids("font ".repeat(12) + "nothing")).toEqual(["a.font"]);
  });
});

describe("the written entries", () => {
  it("have unique ids that start with their group and a section and label to show", () => {
    const seen = new Set<string>();
    for (const e of STATIC_ENTRIES) {
      expect(seen.has(e.id), `duplicate id ${e.id}`).toBe(false);
      seen.add(e.id);
      expect(e.id.startsWith(`${e.group}.`) || e.id.startsWith("accessibility."), e.id).toBe(true);
      expect(e.label.trim()).not.toBe("");
      expect(e.section.trim()).not.toBe("");
    }
  });

  it("find OPML through the Feeds and folders link", () => {
    expect(ids("opml", [...STATIC_ENTRIES])).toEqual(["appearance.feeds-link"]);
    expect(ids("import feeds", [...STATIC_ENTRIES])[0]).toBe("appearance.feeds-link");
  });
});

describe("server settings", () => {
  const meta = (m: Partial<SettingMeta> & Pick<SettingMeta, "key" | "kind" | "group">): SettingMeta => ({
    value: null,
    default: null,
    label: m.key,
    description: `About ${m.key}`,
    surface: "settings",
    ...m,
  });

  it("are indexed from their metadata: the same filter as the page, plus the address and access group", () => {
    const list = [
      meta({ key: "a", kind: "bool", group: "reading", label: "Remove tracking", description: "Strips utm", options: undefined }),
      meta({ key: "b", kind: "enum", group: "stats", label: "First day of the week", options: [{ value: "sunday", label: "Sunday" }, { value: "monday", label: "Monday" }] }),
      meta({ key: "c", kind: "text", group: "advanced", surface: "hidden" }),
      meta({ key: "d", kind: "text", group: "advanced", scope: "device" }),
      meta({ key: "e", kind: "json", group: "advanced" }),
      meta({ key: "security.trusted_proxies", kind: "json", group: "connection", label: "Proxy addresses" }),
      // A connection setting the Address and access section does not draw is not listed.
      meta({ key: "security.extra", kind: "text", group: "connection", label: "Something new" }),
    ];
    const got = serverEntries(list);
    expect(got.map((e) => e.id)).toEqual(["server.a", "server.b", "server.security.trusted_proxies"]);
    expect(got[1]).toMatchObject({ group: "statistics", options: ["Sunday", "Monday"], kind: "setting" });
    expect(got[2]).toMatchObject({ group: "advanced", section: "Address and access" });
    expect(ids("monday", allEntries(list))).toEqual(["server.b"]);
    expect(ids("utm", allEntries(list))).toEqual(["server.a"]);
  });

  it("are found by the words people use for the common sync settings", () => {
    const list = [
      meta({ key: "refresh.interval_minutes", kind: "int", group: "sync", label: "How often to check feeds", description: "Kipple looks for new articles this often." }),
      meta({ key: "retention.default", kind: "int", group: "library", label: "Articles to keep per feed", description: "Only the newest articles of each feed are kept." }),
    ];
    for (const q of ["refresh", "refresh interval", "poll"]) expect(ids(q, allEntries(list)), q).toContain("server.refresh.interval_minutes");
    for (const q of ["retention", "old articles"]) expect(ids(q, allEntries(list)), q).toContain("server.retention.default");
  });
});

describe("resultPlace", () => {
  it("names the place once when the section has the group's name", () => {
    expect(resultPlace({ group: "advanced", section: "Advanced" })).toBe("Advanced");
    expect(resultPlace({ group: "statistics", section: "Stats settings" })).toBe("Stats settings");
  });
  it("keeps both when they differ", () => {
    expect(resultPlace({ group: "appearance", section: "Reading appearance" })).toBe("Appearance, Reading appearance");
  });
});
