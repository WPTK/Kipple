import { LINE_BREAKERS, NOT_SHOWN_CLASS, SHORT_CELL, listenBarHeight } from "./articleDom";
import { createStore } from "./store";

// Read aloud through the Web Speech API. Client only, no server cost. The article is read paragraph by paragraph: that
// is what is highlighted (word boundary events are unreliable on iOS), counted and stepped through. A long paragraph is
// spoken in pieces, because long utterances get cut off on older iOS; the pieces show nowhere.

const MAX_PIECE = 240;

export function speechSupported(): boolean {
  return typeof window !== "undefined" && "speechSynthesis" in window && typeof SpeechSynthesisUtterance !== "undefined";
}

/**
 * Where a sentence ends, in any script. The Latin marks end one only before a space (3.14, example.com); the marks of
 * other scripts (the ideographic full stop, the Arabic question mark, the danda) end one wherever they stand. A run of
 * Latin marks counts as one: it is looked at from its first mark only.
 */
const SENTENCE_END = /(?<![.!?])[.!?]+["'\p{Pe}\p{Pf}]*(?=\s|$)|[^\P{Sentence_Terminal}.!?]+["'\p{Pe}\p{Pf}]*/gu;

function sentences(text: string): string[] {
  const out: string[] = [];
  let from = 0;
  for (const m of text.matchAll(SENTENCE_END)) {
    out.push(text.slice(from, m.index + m[0].length));
    from = m.index + m[0].length;
  }
  if (from < text.length) out.push(text.slice(from));
  return out;
}

/** Where to cut a sentence longer than `max`: at a space, else after a comma or its like, else between two whole characters. */
function cutAt(s: string, max: number): number {
  const space = s.lastIndexOf(" ", max);
  if (space >= max / 2) return space;
  const comma = [...s.slice(0, max).matchAll(/\p{Terminal_Punctuation}/gu)].at(-1);
  if (comma && comma.index >= max / 2) return comma.index + comma[0].length;
  let at = max;
  while (at > max / 2 && /^[\p{M}\uDC00-\uDFFF]/u.test(s.slice(at))) at--;
  return at;
}

/** Split text into pieces of at most `max` characters, breaking at sentence ends, then as `cutAt` says. */
export function splitText(text: string, max = MAX_PIECE): string[] {
  const clean = text.replace(/\s+/g, " ").trim();
  if (!clean) return [];
  const out: string[] = [];
  let cur = "";
  const flush = () => {
    if (cur.trim()) out.push(cur.trim());
    cur = "";
  };
  for (const s of clean.length <= max ? [clean] : sentences(clean)) {
    if ((cur + s).trimEnd().length > max) flush();
    cur += s;
    while (cur.trimEnd().length > max) {
      const cut = cutAt(cur, max);
      out.push(cur.slice(0, cut).trim());
      cur = cur.slice(cut);
    }
  }
  flush();
  return out;
}

export interface Paragraph {
  /** The text nodes it is made of. */
  texts: Text[];
  /** The block that holds it and nothing else; null when it shares its block with other text. */
  block: Element | null;
  /** What is spoken, each piece short enough for one utterance. */
  pieces: string[];
  /** The language the article's own markup gives it, "" when it gives none. */
  lang: string;
}

export interface Reading {
  paragraphs: Paragraph[];
  /** What the article has that is not read, in the reader's words. */
  leftOut: string[];
}

/** More than a value: a block of text (a heading, a paragraph, a list), or as much text as one. */
function holdsText(cell: Element): boolean {
  const length = (cell.textContent ?? "").trim().length;
  return length > MAX_PIECE || (length > SHORT_CELL && cell.querySelector("p, h1, h2, h3, h4, h5, h6, ul, ol, dl, blockquote, div") !== null);
}

/** A table of values, as opposed to one that lays out text (a newsletter's columns), which is read. */
function isDataTable(table: Element): boolean {
  if (table.querySelector("table") || [...table.querySelectorAll("td, th")].some(holdsText)) return false;
  return [...table.querySelectorAll("tr")].some((r) => [...r.children].filter((c) => (c.textContent ?? "").trim()).length > 1);
}

/** What is not read because hearing it makes no sense, with the name the reader is told; undefined for anything read. */
function unreadable(el: Element, tag: string): string | undefined {
  if (tag === "PRE") return "code";
  if (tag === "TABLE") return isDataTable(el) ? "tables" : undefined;
  if (tag === "VIDEO" || tag === "IFRAME" || el.matches("figure.kp-embed")) return "videos";
  if (tag === "AUDIO") return "audio players";
  // Its text is not on the screen: what is read is what can be seen.
  if (tag === "DETAILS" && !el.hasAttribute("open")) return "closed sections";
  return undefined;
}

/** Not part of the text: nothing is said about these. (RT and RP repeat the word under them, as its pronunciation.) */
const SILENT = new Set(["SCRIPT", "STYLE", "TEMPLATE", "NOSCRIPT", "SVG", "BUTTON", "RT", "RP"]);

const isBlock = (tag: string): boolean => LINE_BREAKERS.has(tag) || tag === "TD" || tag === "TH";

/** An attribute value that is a language tag, not a word such as "english". */
const LANG_TAG = /^[a-z]{2,3}(-[a-z0-9]{2,8})*$/i;

/**
 * The article's text in reading order, whatever elements hold it: every run of text between two breaks (the edge of a
 * block, or an empty line made of two <br>) is a paragraph.
 */
export function readingOf(root: Element): Reading {
  const found: { texts: Text[]; said: string; holder: Element }[] = [];
  const leftOut = new Set<string>();
  // How many paragraphs, and parts left out, each block holds, at any depth.
  const holds = new Map<Element, number>();
  const count = (from: Element) => {
    for (let e: Element | null = from; e && e !== root; e = e.parentElement) holds.set(e, (holds.get(e) ?? 0) + 1);
  };
  let texts: Text[] = [];
  let said = "";
  let breaks = 0;
  const end = () => {
    const holder = texts[0]?.parentElement;
    if (holder) {
      let block: Element = holder;
      while (block !== root && !isBlock(block.tagName.toUpperCase())) block = block.parentElement ?? root;
      found.push({ texts, said, holder: block });
      count(block);
    }
    texts = [];
    said = "";
    breaks = 0;
  };
  const walk = (parent: Element) => {
    for (const n of parent.childNodes) {
      if (n.nodeType === Node.TEXT_NODE) {
        const t = n as Text;
        if (t.data.trim()) {
          if (breaks > 1) end();
          breaks = 0;
          texts.push(t);
        }
        said += t.data;
        continue;
      }
      if (n.nodeType !== Node.ELEMENT_NODE) continue;
      const el = n as Element;
      const tag = el.tagName.toUpperCase();
      if (tag === "BR") {
        breaks++;
        said += " ";
        continue;
      }
      if (SILENT.has(tag) || el.classList.contains(NOT_SHOWN_CLASS)) continue;
      const name = unreadable(el, tag);
      const edge = isBlock(tag) || name !== undefined;
      if (edge) end();
      if (name === undefined) walk(el);
      else {
        leftOut.add(name);
        count(el);
        // What names the part is text like any other.
        const label = el.querySelector(":scope > caption, :scope > summary");
        if (label) walk(label);
      }
      if (edge) end();
    }
  };
  walk(root);
  end();
  return {
    leftOut: [...leftOut],
    paragraphs: found.map(({ texts, said, holder }) => {
      const lang = holder.closest("[lang]");
      const tag = lang && root.contains(lang) ? (lang.getAttribute("lang") ?? "") : "";
      return { texts, block: holder !== root && holds.get(holder) === 1 ? holder : null, pieces: splitText(said), lang: LANG_TAG.test(tag) ? tag : "" };
    }),
  };
}

/** Scripts that one language is written in, or nearly so. Arabic letters that only other languages use rule Arabic out. */
const ONE_LANGUAGE: readonly [string, RegExp][] = [
  ["ko", /\p{Script=Hangul}/gu],
  ["he", /\p{Script=Hebrew}/gu],
  ["ar", /\p{Script=Arabic}/gu],
  ["th", /\p{Script=Thai}/gu],
  ["el", /\p{Script=Greek}/gu],
];
const NOT_ARABIC = /[\u067E\u0679\u0686\u0688\u0691\u0698\u06A9\u06AF\u06BA\u06BE\u06C1\u06CC\u06D2]/;

/**
 * The language a text's own letters show: "" for the page's (Latin letters, which many languages share), null when they
 * show only that it is another one (Cyrillic, Devanagari).
 */
function langOfLetters(text: string): string | null {
  const count = (re: RegExp) => text.match(re)?.length ?? 0;
  const half = count(/\p{L}/gu) / 2;
  if (count(/\p{Script=Latin}/gu) >= half) return "";
  const kana = count(/[\p{Script=Hiragana}\p{Script=Katakana}]/gu);
  const han = count(/\p{Script=Han}/gu);
  if (kana + han > half) return kana * 10 > han ? "ja" : "zh";
  const lang = ONE_LANGUAGE.find(([, script]) => count(script) > half)?.[0];
  return !lang || (lang === "ar" && NOT_ARABIC.test(text)) ? null : lang;
}

const LETTERS_READ = 4000;
const articleLang = (paragraphs: readonly Paragraph[]) => langOfLetters(paragraphs.map((p) => p.pieces.join(" ")).join(" ").slice(0, LETTERS_READ));

/** The language of a tag, one name for each: Android writes ja_JP, and iw is he, cmn is zh, nb is no. */
function languageOf(tag: string): string {
  const name = tag.toLowerCase().split(/[-_]/)[0]!;
  const lang = /^[a-z]{2,3}$/.test(name) ? new Intl.Locale(name).language : name;
  return lang === "nb" || lang === "nn" ? "no" : lang;
}

const speaks = (v: SpeechSynthesisVoice, lang: string) => languageOf(v.lang) === languageOf(lang);

/** Why the voice may be wrong for an article: the device has "none" for its language, or that language is "unknown" and no voice was chosen. */
export function voiceGap(r: Reading, voiceURI: string): "none" | "unknown" | null {
  const given = r.paragraphs.filter((p) => p.lang);
  const lang = given.length * 2 > r.paragraphs.length ? given[0]!.lang : articleLang(r.paragraphs);
  if (lang === null) return voiceURI ? null : "unknown";
  const voices = speechSynthesis.getVoices();
  return lang !== "" && voices.length > 0 && !voices.some((v) => speaks(v, lang)) ? "none" : null;
}

export interface NarratorState {
  status: "idle" | "playing" | "paused";
  /** The paragraph being read, from 0, and how many there are. */
  index: number;
  total: number;
}

export const narratorStore = createStore<NarratorState>({ status: "idle", index: 0, total: 0 });

const CLASS = "kp-speaking";
/** On the spans that hold a paragraph which has no block of its own, while it is read. */
const RUN = "data-kp-run";

export interface SpeakOptions {
  rate: number;
  voiceURI: string;
}

/** Scroll events closer together than this are one movement: a flick and its glide, or a few turns of a wheel. */
const ONE_SCROLL_MS = 1000;

/** Queue-and-highlight controller around speechSynthesis. One instance per article view. */
export class Narrator {
  private paragraphs: Paragraph[] = [];
  private i = 0;
  private piece = 0;
  private gen = 0;
  private lang = "";
  private opts: SpeakOptions = { rate: 1, voiceURI: "" };
  private marked: Element[] = [];

  // The page follows the voice until the reader scrolls. It follows again once the reader has come back: the words being
  // spoken are in the window again after being out of it, or where they were when the reader left them.
  private scroller: HTMLElement | null = null;
  private following = true;
  private home = 0;
  private last: { top: number; seen: boolean; width: number } | null = null;
  private lastScroll = 0;
  private wentAway = false;

  private queuedWith: SpeakOptions | null = null;

  setOptions(o: SpeakOptions): void {
    this.opts = o;
  }

  start(paragraphs: Paragraph[], scroller: HTMLElement | null = null): void {
    this.stop();
    if (!speechSupported() || paragraphs.length === 0) return;
    this.paragraphs = paragraphs;
    this.lang = articleLang(paragraphs) ?? "";
    this.scroller = scroller;
    scroller?.addEventListener("scroll", this.onScroll, { passive: true });
    this.goTo(0);
  }

  private speak(): void {
    const gen = ++this.gen;
    const p = this.paragraphs[this.i];
    const text = p?.pieces[this.piece];
    if (!p || text === undefined) return this.stop();
    this.mark(p);
    this.reveal();
    const u = new SpeechSynthesisUtterance(text);
    this.queuedWith = this.opts;
    u.rate = this.opts.rate;
    this.voice(u, p.lang || this.lang);
    u.onend = () => {
      if (gen !== this.gen) return;
      if (this.piece + 1 < p.pieces.length) this.piece += 1;
      else if (this.i + 1 < this.paragraphs.length) {
        this.i += 1;
        this.piece = 0;
        narratorStore.set((s) => ({ ...s, index: this.i }));
      } else return this.stop();
      this.speak();
    };
    u.onerror = (e) => {
      if (gen !== this.gen) return;
      // "canceled" and "interrupted" come from our own cancel(); anything else ends the session.
      if (e.error !== "canceled" && e.error !== "interrupted") this.stop();
    };
    speechSynthesis.cancel();
    // cancel() leaves a paused engine paused, and it would say nothing. A piece that follows a press of Pause waits in it.
    if (narratorStore.get().status === "playing") speechSynthesis.resume();
    speechSynthesis.speak(u);
  }

  /** The chosen voice, unless the text is in another language that the device has a voice for: then the device picks that one. */
  private voice(u: SpeechSynthesisUtterance, lang: string): void {
    const voices = speechSynthesis.getVoices();
    const chosen = this.opts.voiceURI ? voices.find((v) => v.voiceURI === this.opts.voiceURI) : undefined;
    if (lang && !(chosen && speaks(chosen, lang)) && (voices.some((v) => speaks(v, lang)) || voices.length === 0)) u.lang = lang;
    else if (chosen) {
      u.voice = chosen;
      u.lang = chosen.lang;
    }
  }

  private mark(p: Paragraph | null): void {
    if (p && this.marked[0]?.isConnected && (p.block ? this.marked[0] === p.block : p.texts[0]?.parentElement === this.marked[0])) return;
    for (const m of this.marked) {
      if (m.hasAttribute(RUN)) m.replaceWith(...m.childNodes);
      else m.classList.remove(CLASS);
    }
    this.marked = !p
      ? []
      : p.block
        ? [p.block]
        : p.texts
            .filter((t) => t.isConnected)
            .map((t, n) => {
              const span = t.ownerDocument.createElement("span");
              span.setAttribute(RUN, n === 0 ? "first" : "");
              t.replaceWith(span);
              span.append(t);
              return span;
            });
    for (const m of this.marked) m.classList.add(CLASS);
  }

  /** Where the words being spoken are in the scroller's window: the paragraph, or its piece when it is taller than the window. */
  private place(): { top: number; bottom: number; room: number; width: number; seen: boolean } | null {
    const first = this.marked[0];
    const sc = this.scroller;
    if (!first || !sc) return null;
    const inset = listenBarHeight(sc);
    const room = sc.clientHeight - inset - (parseFloat(getComputedStyle(sc).scrollPaddingBottom) || 0);
    const from = sc.getBoundingClientRect().top + inset;
    let top = first.getBoundingClientRect().top - from;
    let bottom = this.marked.at(-1)!.getBoundingClientRect().bottom - from;
    if (bottom - top > room) {
      const pieces = this.paragraphs[this.i]?.pieces ?? [];
      const chars = (n: number) => pieces.slice(0, n).join("").length;
      const each = (bottom - top) / chars(pieces.length);
      bottom = top + each * chars(this.piece + 1);
      top += each * chars(this.piece);
    }
    return { top, bottom, room, width: sc.clientWidth, seen: bottom > 0 && top < room };
  }

  /** Bring the words being spoken into the window when they are not wholly in it, while the page follows the voice. */
  reveal(): void {
    let at = this.place();
    if (!at || !this.scroller) return;
    if (this.following && (at.top < 0 || at.bottom > at.room)) {
      this.scroller.scrollTop += Math.min(at.top, (at.top + at.bottom - at.room) / 2);
      at = this.place()!;
    }
    this.last = at;
    if (this.following) this.home = at.top;
  }

  private onScroll = (): void => {
    const was = this.last;
    const now = this.place();
    if (!was || !now) return;
    this.last = now;
    // The words did not move in the window (our own scroll, or the browser holding the place while a picture above loads),
    // or the window was resized: not the reader's doing.
    if (Math.abs(now.top - was.top) < 2 || now.width !== was.width) return;
    const t = performance.now();
    if (t - this.lastScroll > ONE_SCROLL_MS) this.wentAway = !was.seen;
    this.lastScroll = t;
    if (!now.seen) this.wentAway = true;
    this.following = now.seen && (this.wentAway || Math.abs(now.top - this.home) < 24);
  };

  pause(): void {
    if (narratorStore.get().status !== "playing") return;
    speechSynthesis.pause();
    narratorStore.set((s) => ({ ...s, status: "paused" }));
  }

  resume(): void {
    if (narratorStore.get().status !== "paused") return;
    narratorStore.set((s) => ({ ...s, status: "playing" }));
    this.following = true;
    this.reveal();
    // A piece keeps the speed and voice it was queued with, so one changed during the pause needs the piece again.
    if (this.queuedWith !== this.opts) this.speak();
    else {
      speechSynthesis.resume();
      // iOS sometimes ignores resume(): if nothing is speaking, restart the current piece.
      if (!speechSynthesis.speaking) this.speak();
    }
  }

  /** Read from this paragraph on. */
  private goTo(i: number): void {
    this.i = i;
    this.piece = 0;
    this.following = true;
    narratorStore.set({ status: "playing", index: i, total: this.paragraphs.length });
    this.speak();
  }

  /** To the next or the previous paragraph. */
  skip(delta: 1 | -1): void {
    if (narratorStore.get().status !== "idle" && this.paragraphs[this.i + delta]) this.goTo(this.i + delta);
  }

  /** Restart the current piece with new options (a rate or voice change while playing). */
  refresh(): void {
    if (narratorStore.get().status !== "playing") return;
    this.following = true;
    this.speak();
  }

  stop(): void {
    this.gen += 1;
    if (speechSupported()) speechSynthesis.cancel();
    this.mark(null);
    this.scroller?.removeEventListener("scroll", this.onScroll);
    this.scroller = null;
    this.last = null;
    this.paragraphs = [];
    this.i = 0;
    this.piece = 0;
    narratorStore.set({ status: "idle", index: 0, total: 0 });
  }
}

/** English voices first (Kipple's readers are English), then the rest. */
export function listVoices(): SpeechSynthesisVoice[] {
  if (!speechSupported()) return [];
  const vs = [...speechSynthesis.getVoices()];
  const en = (v: SpeechSynthesisVoice) => (v.lang.toLowerCase().startsWith("en") ? 0 : 1);
  return vs.sort((a, b) => en(a) - en(b) || a.name.localeCompare(b.name));
}
