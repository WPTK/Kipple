import { groupById } from "../settingsGroups";
import type { SettingEntry } from "./types";

/**
 * Words people use that an entry may not say, for words that cross groups. Each key is a word or phrase of the query;
 * the query is also tried with that key replaced by each alternative. An entry's own `keywords` cover the rest.
 */
const SYNONYMS: Readonly<Record<string, readonly string[]>> = {
  backup: ["export backup", "restore"],
  dark: ["theme"],
  "dark mode": ["theme"],
  "font size": ["text size"],
  password: ["web password", "app password"],
  "sync app": ["sync apps"],
  "time zone": ["timezone", "tz"],
};

/** Lower case with accents folded, so "Café" is found by "cafe". */
const fold = (s: string): string => s.normalize("NFD").replace(/\p{M}+/gu, "").toLowerCase();
const words = (s: string): string[] => fold(s).split(/[^\p{L}\p{N}]+/u).filter(Boolean);

/** Higher is a better place to match: label, keywords, options, help, section, group title. */
const WEIGHTS = { label: 6, keywords: 5, options: 4, help: 3, section: 2, group: 1 } as const;

interface Fields {
  label: string;
  keywords: string;
  options: string;
  help: string;
  section: string;
  group: string;
}

const fieldsOf = (e: SettingEntry): Fields => ({
  label: fold(e.label),
  keywords: fold((e.keywords ?? []).join(" ")),
  options: fold((e.options ?? []).join(" ")),
  help: fold(e.help ?? ""),
  section: fold(e.section),
  group: fold(groupById(e.group)?.label ?? ""),
});

/** The best weight at which `word` appears in a field, or 0. */
function weightOf(word: string, f: Fields): number {
  let best = 0;
  for (const k of Object.keys(WEIGHTS) as (keyof Fields)[]) if (f[k].includes(word) && WEIGHTS[k] > best) best = WEIGHTS[k];
  return best;
}

/** Only the first words of a query count, as in the article search: each synonym in it is one more version of the query to try. */
const MAX_WORDS = 12;

/** The query as words, and the same query with each synonym phrase it contains swapped for its alternatives. */
function variants(query: string): string[][] {
  const base = words(query).slice(0, MAX_WORDS);
  const out = [base];
  for (const [key, alts] of Object.entries(SYNONYMS)) {
    const k = words(key);
    for (let i = 0; i + k.length <= base.length; i++) {
      if (!k.every((w, j) => base[i + j] === w)) continue;
      for (const alt of alts) out.push([...base.slice(0, i), ...words(alt), ...base.slice(i + k.length)]);
    }
  }
  return out;
}

/**
 * The entries a query finds, best first. Case and accents do not matter, and every word of the query must match
 * somewhere in the entry. A word in the label ranks above one in its keywords, option labels, description, section
 * heading and group title, in that order. A synonym match ranks just below the same match in the person's own words.
 * Entries that tie keep their page order. An empty query finds nothing.
 */
export function searchSettings(query: string, entries: readonly SettingEntry[]): SettingEntry[] {
  const options = variants(query).filter((v) => v.length > 0);
  if (options.length === 0) return [];
  const scored: { e: SettingEntry; score: number; at: number }[] = [];
  entries.forEach((e, at) => {
    const f = fieldsOf(e);
    let best = 0;
    options.forEach((v, i) => {
      const ws = v.map((w) => weightOf(w, f));
      if (ws.some((w) => w === 0)) return;
      const score = ws.reduce((a, b) => a + b, 0) * 2 - (i === 0 ? 0 : 1);
      if (score > best) best = score;
    });
    if (best > 0) scored.push({ e, score: best, at });
  });
  return scored.sort((a, b) => b.score - a.score || a.at - b.at).map((s) => s.e);
}

/** Where a result lives, in words: the group, and the section after it unless the section only repeats the group's name. */
export function resultPlace(e: Pick<SettingEntry, "group" | "section">): string {
  const group = groupById(e.group)?.label ?? "";
  return group === e.section ? group : `${group}, ${e.section}`;
}
