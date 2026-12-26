import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createElement, createRef } from "react";
import { ListenBar } from "@/screens/ListenBar";
import { LiveRegion } from "@/shell/toasts";
import { DEFAULT_PREFS, prefsStore } from "@/lib/prefs";
import { Narrator, narratorStore, readingOf, splitText } from "./speech";

class FakeUtterance {
  onend: (() => void) | null = null;
  onerror: ((e: { error: string }) => void) | null = null;
  rate = 1;
  voice: unknown = null;
  lang = "";
  constructor(public text: string) {}
}

function fakeSynth() {
  const spoken: FakeUtterance[] = [];
  const synth = {
    speaking: false,
    speak: vi.fn((u: FakeUtterance) => {
      spoken.push(u);
      synth.speaking = true;
    }),
    cancel: vi.fn(() => {
      synth.speaking = false;
    }),
    pause: vi.fn(),
    resume: vi.fn(),
    getVoices: () => [] as { voiceURI: string; name: string; lang: string }[],
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  };
  return { synth, spoken };
}

let env: ReturnType<typeof fakeSynth>;
beforeEach(() => {
  env = fakeSynth();
  vi.stubGlobal("speechSynthesis", env.synth);
  vi.stubGlobal("SpeechSynthesisUtterance", FakeUtterance);
  Object.defineProperty(window, "speechSynthesis", { configurable: true, value: env.synth });
  prefsStore.set({ ...DEFAULT_PREFS, listen: true });
});
afterEach(() => {
  vi.unstubAllGlobals();
  Reflect.deleteProperty(window, "speechSynthesis");
  narratorStore.set({ status: "idle", index: 0, total: 0 });
  cleanup();
  document.body.replaceChildren();
});

describe("splitText", () => {
  it("keeps short paragraphs whole and splits long ones at sentences", () => {
    expect(splitText("Short one.")).toEqual(["Short one."]);
    const long = Array.from({ length: 12 }, (_, i) => `This is sentence number ${i} of a long paragraph.`).join(" ");
    const parts = splitText(long, 100);
    expect(parts.length).toBeGreaterThan(3);
    expect(parts.every((p) => p.length <= 100)).toBe(true);
    expect(parts.join(" ")).toBe(long);
  });
  it("breaks an unpunctuated run at spaces", () => {
    const parts = splitText("word ".repeat(100), 60);
    expect(parts.every((p) => p.length <= 60)).toBe(true);
  });
  it("goes over a long run of marks once", () => {
    const text = `${".".repeat(40_000)}x and the rest.`;
    const start = performance.now();
    expect(splitText(text).join("").replaceAll(" ", "")).toBe(text.replaceAll(" ", ""));
    expect(performance.now() - start).toBeLessThan(1000);
  });
  it("cuts a long run of accents no shorter than other text", () => {
    expect(splitText("\u0301".repeat(1000), 100).length).toBeLessThanOrEqual(20);
    // A letter still keeps the accents it has.
    expect(splitText("e\u0301\u0302\u0303".repeat(100), 50).every((p) => p.startsWith("e"))).toBe(true);
  });
});

/** The Listen bar over an article with this markup, reading it. */
async function listen(html: string) {
  const ref = createRef<HTMLDivElement>();
  const host = document.createElement("div");
  host.innerHTML = html;
  document.body.append(host);
  ref.current = host;
  render(createElement("div", null, createElement(ListenBar, { bodyRef: ref, articleId: "1" }), createElement(LiveRegion)));
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Listen" }));
  const endPiece = () => act(() => env.spoken.at(-1)?.onend?.());
  const toTheEnd = () => {
    while (narratorStore.get().status !== "idle") endPiece();
    return env.spoken.map((u) => u.text);
  };
  return { host, user, endPiece, toTheEnd };
}

describe("what is read", () => {
  it.each([
    ["headings, paragraphs, a quote and a list", "<h2>Title</h2><p>One.</p><blockquote><p>Quoted.</p></blockquote><ul><li>Item</li></ul>", ["Title", "One.", "Quoted.", "Item"]],
    ["loose text with empty lines between", "First part.<br><br>Second <b>part</b>,<br>on two lines.<br> <br>Third.", ["First part.", "Second part, on two lines.", "Third."]],
    ["divs, and text beside a paragraph in one", "<div>A div.</div><div><p>A paragraph.</p>and loose text after it.</div>", ["A div.", "A paragraph.", "and loose text after it."]],
    ["nested lists and a definition list", "<ul><li>Fruit<ul><li>Apple</li></ul></li><li>Bread</li></ul><dl><dt>Term</dt><dd>What it means.</dd></dl>", ["Fruit", "Apple", "Bread", "Term", "What it means."]],
    ["a quote with text around a paragraph", "<blockquote>Before <p>inside</p> after</blockquote>", ["Before", "inside", "after"]],
    ["a newsletter laid out with a table", "<table><tr><td><table><tr><td>Hello.</td></tr><tr><td><p>News.</p></td></tr></table></td></tr></table>", ["Hello.", "News."]],
    ["a newsletter with the date beside its name, over the letter", "<table><tr><td>The Weekly</td><td>May 4</td></tr><tr><td colspan=\"2\"><h1>Big news</h1><p>First.</p><p>Second.</p></td></tr></table>", ["The Weekly", "May 4", "Big news", "First.", "Second."]],
    ["a newsletter with a note beside its story", "<table><tr><td><h2>Letter</h2><table><tr><td><p>The story of the week.</p><p>It goes on.</p></td><td>A side note.</td></tr></table></td></tr></table>", ["Letter", "The story of the week.", "It goes on.", "A side note."]],
    ["a newsletter whose cells hold bare text", `<table><tr><td>The Weekly</td><td>May 4</td></tr><tr><td colspan="2">${"A line of news. ".repeat(20).trim()}<br><br>The end.</td></tr></table>`, ["The Weekly", "May 4", "A line of news. ".repeat(15).trim(), "A line of news. ".repeat(5).trim(), "The end."]],
    ["a word without its pronunciation marks", "<p><ruby>\u6f22<rp>(</rp><rt>\u304b\u3093</rt><rp>)</rp></ruby>\u5b57</p>", ["\u6f22\u5b57"]],
  ])("%s", async (_, html, spoken) => {
    const { toTheEnd, host } = await listen(html);
    const before = host.innerHTML;
    expect(toTheEnd()).toEqual(spoken);
    expect(before).toContain("kp-speaking");
    host.querySelectorAll("[class='']").forEach((e) => e.removeAttribute("class"));
    expect(host.innerHTML).toBe(html.replace(/<table>/g, "<table><tbody>").replace(/<\/table>/g, "</tbody></table>"));
  });

  it("highlights the text itself where it has no block of its own, on one line with its links", async () => {
    const { host, endPiece } = await listen("One <a href='#x'>link</a>.<br><br>Two.");
    const lit = () => [...host.querySelectorAll(".kp-speaking")].map((e) => e.textContent).join("");
    expect(lit()).toBe("One link.");
    endPiece();
    expect(lit()).toBe("Two.");
  });

  it("says on the screen what is left out, and reads a table's caption", async () => {
    const { toTheEnd } = await listen("<p>Before.</p><pre>a := 1</pre><table><caption>Sales</caption><tr><th>A</th><th>B</th></tr><tr><td>1</td><td>2</td></tr></table><details><summary>More</summary>hidden</details><p>After.</p>");
    const note = "Not read aloud: code, tables and closed sections.";
    expect(screen.getByText(note, { selector: "p" })).toBeVisible();
    expect(screen.getByTestId("live-region")).toHaveTextContent(`Reading aloud. ${note}`);
    expect(toTheEnd()).toEqual(["Before.", "Sales", "More", "After."]);
  });

  it("leaves out a table of values, also when each value has a paragraph of its own", async () => {
    const cell = (tag: string, text: string) => `<${tag}><p>${text}</p></${tag}>`;
    const { toTheEnd } = await listen(`<p>Before.</p><table><tr>${cell("th", "Year")}${cell("th", "Length")}</tr><tr>${cell("td", "2025")}${cell("td", "6,650 km")}</tr></table>`);
    expect(screen.getByText("Not read aloud: tables.", { selector: "p" })).toBeVisible();
    expect(toTheEnd()).toEqual(["Before."]);
  });

  it("says on the screen when there is nothing to read", async () => {
    await listen("<pre>a := 1</pre>");
    expect(screen.getByText("This article has no text to read aloud, only code.", { selector: "p" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Listen" })).toBeInTheDocument();
    cleanup();
    await listen("<p><img alt=''></p>");
    expect(screen.getByText("Nothing to read aloud in this article.", { selector: "p" })).toBeVisible();
  });
});

describe("paragraphs and pieces", () => {
  const long = "This sentence is one of many in a long paragraph. ".repeat(12).trim();

  it("counts and steps through paragraphs, however many pieces each is spoken in", async () => {
    const { user, endPiece } = await listen(`<p>${long}</p><p>Second. ${long}</p><p>Third.</p>`);
    expect(screen.getByText("1 of 3")).toBeInTheDocument();
    endPiece();
    expect(screen.getByText("1 of 3")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Next paragraph" }));
    expect(env.spoken.at(-1)!.text).toMatch(/^Second\./);
    expect(screen.getByText("2 of 3")).toBeInTheDocument();
    endPiece();
    await user.click(screen.getByRole("button", { name: "Previous paragraph" }));
    expect(env.spoken.at(-1)!.text).toBe(env.spoken[0]!.text);
    expect(screen.getByText("1 of 3")).toBeInTheDocument();
  });

  it("cuts a long text at the sentence ends of its own script", () => {
    const ja = "\u3053\u308c\u306f\u65e5\u672c\u8a9e\u306e\u6587\u3067\u3059\u3002";
    const parts = splitText(ja.repeat(12), 60);
    expect(parts.join("")).toBe(ja.repeat(12));
    expect(parts.every((p) => p.endsWith("\u3002") && p.length <= 60)).toBe(true);
    const hi = "\u092f\u0939 \u090f\u0915 \u0935\u093e\u0915\u094d\u092f \u0939\u0948\u0964 ";
    expect(splitText(hi.repeat(12), 60).every((p) => p.endsWith("\u0964"))).toBe(true);
    // No full stop at all: after a comma, and never inside a character.
    const commas = "\u9577\u3044\u6587\u5b57\u5217\u3001";
    expect(splitText(commas.repeat(20), 40).every((p) => p.endsWith("\u3001"))).toBe(true);
    expect(splitText("\ud842\udfb7".repeat(50), 33).every((p) => [...p].every((c) => c === "\ud842\udfb7"))).toBe(true);
  });

  it("does not take the point in a number or an address for the end of a sentence", () => {
    const text = `${"word ".repeat(9)}costs 3.14 at example.com today. ${"word ".repeat(9)}`.trim();
    expect(splitText(text, 80)[0]).toMatch(/today\.$/);
  });
});

describe("the page follows the voice", () => {
  /** Ten paragraphs of 400 px in a window of 600 px, laid out by hand: jsdom has no layout. */
  function page() {
    const sc = document.createElement("div");
    const root = document.createElement("div");
    root.innerHTML = Array.from({ length: 10 }, (_, k) => `<p>Paragraph ${k + 1}.</p>`).join("");
    sc.append(root);
    document.body.append(sc);
    Object.defineProperty(sc, "clientHeight", { value: 600 });
    sc.getBoundingClientRect = () => new DOMRect(0, 0, 375, 600);
    [...root.children].forEach((p, k) => (p.getBoundingClientRect = () => new DOMRect(0, k * 400 - sc.scrollTop, 375, 400)));
    const n = new Narrator();
    n.setOptions({ rate: 1, voiceURI: "" });
    n.start(readingOf(root).paragraphs, sc);
    /** One movement of the reader's, long after the one before it. */
    const scrollTo = (top: number) => {
      now += 5000;
      sc.scrollTop = top;
      sc.dispatchEvent(new Event("scroll"));
    };
    const next = () => env.spoken.at(-1)!.onend!();
    const shown = () => {
      const r = document.querySelector(".kp-speaking")!.getBoundingClientRect();
      return r.top >= 0 && r.bottom <= 600;
    };
    return { n, sc, scrollTo, next, shown };
  }
  let now = 0;
  beforeEach(() => void vi.spyOn(performance, "now").mockImplementation(() => now));
  afterEach(() => void vi.restoreAllMocks());

  it("until the reader scrolls away, and again when they are back at the words", () => {
    const { scrollTo, next, shown, sc } = page();
    for (let k = 0; k < 4; k++) {
      next();
      expect(shown()).toBe(true);
    }
    scrollTo(0);
    next();
    next();
    expect(sc.scrollTop).toBe(0); // the words are at paragraph 7 now
    scrollTo(2300);
    next();
    expect(shown()).toBe(true);
  });

  it("not after a small scroll that keeps the words in sight either, until a control is pressed", () => {
    const { n, scrollTo, next, shown, sc } = page();
    next();
    const was = sc.scrollTop;
    scrollTo(was + 100);
    next();
    next();
    expect(sc.scrollTop).toBe(was + 100);
    n.skip(1);
    expect(shown()).toBe(true);
    next();
    expect(shown()).toBe(true);
  });

  it("clear of the bar that covers the top of the window", () => {
    const { n, sc, next } = page();
    sc.style.setProperty("--kp-listen-h", "50px");
    next();
    n.skip(-1);
    n.skip(1);
    expect(document.querySelector(".kp-speaking")!.getBoundingClientRect().top).toBeGreaterThanOrEqual(50);
  });
});

describe("the language spoken", () => {
  const en = { voiceURI: "en", name: "Alice", lang: "en-US" };
  const ja = { voiceURI: "ja", name: "Bunko", lang: "ja_JP" };
  const kana = "<p>\u3053\u308c\u306f\u65e5\u672c\u8a9e\u3067\u3059\u3002</p>";

  it("is the one the letters show, when the device has a voice for it, over a voice chosen for another", async () => {
    env.synth.getVoices = () => [en, ja];
    prefsStore.set({ ...prefsStore.get(), voice: "en" });
    await listen(kana);
    expect(env.spoken[0]).toMatchObject({ lang: "ja", voice: null });
    expect(screen.queryByText(/choose a voice/)).toBeNull();
  });

  it("is the one the article's markup gives", async () => {
    env.synth.getVoices = () => [en, { ...en, voiceURI: "fr", lang: "fr-FR" }];
    const { toTheEnd } = await listen('<div lang="fr"><p>Bonjour.</p></div><p lang="english">Hello.</p>');
    toTheEnd();
    expect(env.spoken.map((u) => u.lang)).toEqual(["fr", ""]);
  });

  const chooseOne = "If this sounds wrong, choose a voice for its language in Settings, Appearance.";
  const addOne = "This device has no voice for this article's language. Add one in the device's settings.";

  it("is left to the device when it has no voice for it, and the reader is told to add one, whatever voice is chosen", async () => {
    env.synth.getVoices = () => [en];
    await listen(kana);
    expect(env.spoken[0]!.lang).toBe("");
    expect(screen.getByText(addOne)).toBeVisible();
    cleanup();
    prefsStore.set({ ...prefsStore.get(), voice: "en" });
    await listen('<p lang="fr">Bonjour.</p>');
    expect(screen.getByText(addOne)).toBeVisible();
    expect(screen.queryByText(chooseOne)).toBeNull();
  });

  it("is left to the device when the letters do not tell, with a word about choosing a voice until one is chosen", async () => {
    env.synth.getVoices = () => [en];
    const russian = "<p>\u042d\u0442\u043e \u043f\u043e-\u0440\u0443\u0441\u0441\u043a\u0438.</p>";
    await listen(russian);
    expect(env.spoken[0]!.lang).toBe("");
    expect(screen.getByText(chooseOne)).toBeVisible();
    cleanup();
    prefsStore.set({ ...prefsStore.get(), voice: "en" });
    await listen(russian);
    expect(screen.queryByText(chooseOne)).toBeNull();
    expect(screen.queryByText(addOne)).toBeNull();
  });

  it.each([
    ["no", "nb-NO"],
    ["iw", "he-IL"],
    ["zh-Hant", "cmn-Hant-TW"],
  ])("knows an article in %s and a voice for %s for one language", async (article, voice) => {
    env.synth.getVoices = () => [en, { ...en, voiceURI: "v", lang: voice }];
    await listen(`<p lang="${article}">Text.</p>`);
    expect(env.spoken[0]!.lang).toBe(article);
    expect(screen.queryByText(addOne)).toBeNull();
  });

  it("says nothing about an English article", async () => {
    env.synth.getVoices = () => [en];
    await listen("<p>Plain English.</p>");
    expect(screen.queryByText(/voice/)).toBeNull();
    expect(env.spoken[0]!.lang).toBe("");
  });
});

describe("Narrator", () => {
  it("speaks chunk by chunk, highlights the current paragraph, and stops cleanly", () => {
    const root = document.createElement("div");
    root.innerHTML = "<p>First.</p><p>Second.</p>";
    document.body.appendChild(root);
    const n = new Narrator();
    n.setOptions({ rate: 1.2, voiceURI: "" });
    n.start(readingOf(root).paragraphs);
    expect(env.spoken[0]?.text).toBe("First.");
    expect(env.spoken[0]?.rate).toBe(1.2);
    expect(root.children[0]?.classList.contains("kp-speaking")).toBe(true);
    env.spoken[0]?.onend?.();
    expect(env.spoken[1]?.text).toBe("Second.");
    expect(root.children[1]?.classList.contains("kp-speaking")).toBe(true);
    expect(root.children[0]?.classList.contains("kp-speaking")).toBe(false);
    expect(narratorStore.get()).toMatchObject({ status: "playing", index: 1, total: 2 });
    n.pause();
    expect(narratorStore.get().status).toBe("paused");
    n.resume();
    expect(narratorStore.get().status).toBe("playing");
    env.spoken[1]?.onend?.();
    expect(narratorStore.get().status).toBe("idle");
    expect(root.querySelector(".kp-speaking")).toBeNull();
  });

  it("reads on at a speed picked while paused", () => {
    const root = document.createElement("div");
    root.innerHTML = "<p>A.</p><p>B.</p>";
    const n = new Narrator();
    n.setOptions({ rate: 1, voiceURI: "" });
    n.start(readingOf(root).paragraphs);
    n.pause();
    n.resume();
    expect(env.spoken).toHaveLength(1); // nothing changed: the same piece goes on where it stopped
    n.pause();
    n.setOptions({ rate: 1.5, voiceURI: "" });
    n.refresh();
    expect(env.spoken).toHaveLength(1); // and nothing is said while paused
    n.resume();
    expect(env.spoken.at(-1)).toMatchObject({ text: "A.", rate: 1.5 });
    expect(narratorStore.get()).toMatchObject({ status: "playing", index: 0 });
  });

  it("waits at the next piece when Pause is pressed as one ends, until Resume", () => {
    // As browsers do: what is spoken while the engine is paused is heard once it resumes, and cancel() leaves it paused.
    let paused = false;
    const heard: string[] = [];
    let queue: string[] = [];
    const say = () => {
      if (!paused) heard.push(...queue.splice(0));
    };
    const engine = window.speechSynthesis;
    vi.spyOn(engine, "pause").mockImplementation(() => void (paused = true));
    vi.spyOn(engine, "resume").mockImplementation(() => {
      paused = false;
      say();
    });
    vi.spyOn(engine, "cancel").mockImplementation(() => void (queue = []));
    vi.spyOn(engine, "speak").mockImplementation((u) => {
      env.spoken.push(u as unknown as FakeUtterance);
      queue.push(u.text);
      env.synth.speaking = true;
      say();
    });
    const root = document.createElement("div");
    root.innerHTML = "<p>A.</p><p>B.</p>";
    const n = new Narrator();
    n.start(readingOf(root).paragraphs);
    n.pause();
    env.spoken[0]!.onend!(); // the end of A was already on its way
    expect(narratorStore.get().status).toBe("paused");
    expect(heard).toEqual(["A."]);
    n.resume();
    expect(narratorStore.get()).toMatchObject({ status: "playing", index: 1 });
    expect(heard).toEqual(["A.", "B."]);
    // And a new start is heard however the last one was left.
    n.pause();
    n.start(readingOf(root).paragraphs);
    expect(heard).toEqual(["A.", "B.", "A."]);
    n.stop();
  });

  it("skips backward and forward", () => {
    const root = document.createElement("div");
    root.innerHTML = "<p>A.</p><p>B.</p><p>C.</p>";
    const n = new Narrator();
    n.start(readingOf(root).paragraphs);
    n.skip(1);
    n.skip(1);
    expect(env.spoken.at(-1)?.text).toBe("C.");
    n.skip(1); // past the end: ignored
    n.skip(-1);
    expect(env.spoken.at(-1)?.text).toBe("B.");
    n.stop();
  });
});

describe("ListenBar", () => {
  it("shows Listen, then play, pause and stop controls, and the iOS caveat", async () => {
    const ref = createRef<HTMLDivElement>();
    const host = document.createElement("div");
    host.innerHTML = "<p>Hello there.</p>";
    ref.current = host;
    render(createElement(ListenBar, { bodyRef: ref, articleId: "1" }));
    const user = userEvent.setup();
    expect(screen.getByText(/On iPhone, reading stops/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Listen" }));
    await user.click(await screen.findByRole("button", { name: "Pause" }));
    expect(await screen.findByRole("button", { name: "Resume" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Stop" }));
    expect(screen.getByRole("button", { name: "Listen" })).toBeInTheDocument();
  });

  it("turning the setting off mid-playback stops the speech", async () => {
    const ref = createRef<HTMLDivElement>();
    const host = document.createElement("div");
    host.innerHTML = "<p>Hello there.</p>";
    ref.current = host;
    render(createElement(ListenBar, { bodyRef: ref, articleId: "1" }));
    await userEvent.setup().click(screen.getByRole("button", { name: "Listen" }));
    expect(narratorStore.get().status).toBe("playing");
    env.synth.cancel.mockClear();
    act(() => prefsStore.set({ ...prefsStore.get(), listen: false }));
    expect(env.synth.cancel).toHaveBeenCalled();
    expect(narratorStore.get().status).toBe("idle");
  });

  it("stops reading when the article's text is replaced, so it never reads text no longer on screen", async () => {
    const ref = createRef<HTMLDivElement>();
    const host = document.createElement("div");
    host.innerHTML = "<p>The feed's teaser.</p>";
    ref.current = host;
    const { rerender } = render(createElement(ListenBar, { bodyRef: ref, articleId: "1", body: "<p>The feed's teaser.</p>" }));
    await userEvent.setup().click(screen.getByRole("button", { name: "Listen" }));
    expect(narratorStore.get().status).toBe("playing");
    host.innerHTML = "<p>The web page.</p>";
    rerender(createElement(ListenBar, { bodyRef: ref, articleId: "1", body: "<p>The web page.</p>" }));
    expect(narratorStore.get().status).toBe("idle");
    expect(screen.getByRole("button", { name: "Listen" })).toBeInTheDocument();
  });

  it("keeps focus in the bar and says reading stopped when the text is replaced under a focused control", async () => {
    const ref = createRef<HTMLDivElement>();
    const host = document.createElement("div");
    host.innerHTML = "<p>One.</p><p>Two.</p><p>Three.</p>";
    ref.current = host;
    const bar = (body: string) => createElement("div", null, createElement(ListenBar, { bodyRef: ref, articleId: "1", body }), createElement(LiveRegion));
    const { rerender } = render(bar("<p>teaser</p>"));
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Listen" }));
    screen.getByRole("button", { name: "Next paragraph" }).focus();
    rerender(bar("<p>page</p>"));
    expect(narratorStore.get().status).toBe("idle");
    expect(screen.getByRole("button", { name: "Listen" })).toHaveFocus();
    expect(screen.getByTestId("live-region")).toHaveTextContent("Reading stopped: the article text changed");
    // Stop pressed from the keyboard leaves focus on Listen too.
    await user.click(screen.getByRole("button", { name: "Listen" }));
    screen.getByRole("button", { name: "Stop" }).focus();
    await user.keyboard("{Enter}");
    expect(screen.getByRole("button", { name: "Listen" })).toHaveFocus();
  });

  it("keeps focus on the one first control from Listen to the end, and moves focus back without scrolling", async () => {
    const ref = createRef<HTMLDivElement>();
    const host = document.createElement("div");
    host.innerHTML = "<p>One.</p><p>Two.</p>";
    ref.current = host;
    render(createElement(ListenBar, { bodyRef: ref, articleId: "1" }));
    const user = userEvent.setup();
    const first = screen.getByRole("button", { name: "Listen" });
    await user.click(first);
    expect(screen.getByRole("button", { name: "Pause" })).toBe(first);
    expect(first).toHaveFocus();
    // Reading ends on its own: focus stays where it was, so the page does not move to the bar.
    while (narratorStore.get().status !== "idle") act(() => env.spoken.at(-1)!.onend!());
    expect(screen.getByRole("button", { name: "Listen" })).toBe(first);
    expect(first).toHaveFocus();
    // A focused control taken away: focus goes back to the first control, and the page stays where it is.
    const focus = vi.spyOn(HTMLElement.prototype, "focus");
    await user.click(first);
    screen.getByRole("button", { name: "Stop" }).focus();
    await user.keyboard("{Enter}");
    expect(first).toHaveFocus();
    expect(focus).toHaveBeenLastCalledWith({ preventScroll: true });
  });

  it("says nothing about the text when the reader moves to another article", async () => {
    const ref = createRef<HTMLDivElement>();
    const host = document.createElement("div");
    host.innerHTML = "<p>One.</p>";
    ref.current = host;
    const bar = (articleId: string, body: string) => createElement("div", null, createElement(ListenBar, { bodyRef: ref, articleId, body }), createElement(LiveRegion));
    const { rerender } = render(bar("1", "<p>one</p>"));
    await userEvent.setup().click(screen.getByRole("button", { name: "Listen" }));
    rerender(bar("2", "<p>two</p>"));
    expect(narratorStore.get().status).toBe("idle");
    expect(screen.getByTestId("live-region")).not.toHaveTextContent("Reading stopped");
  });

  it("renders nothing when speech is unsupported or the setting is off", () => {
    const ref = createRef<HTMLDivElement>();
    prefsStore.set({ ...DEFAULT_PREFS, listen: false });
    const { container, unmount } = render(createElement(ListenBar, { bodyRef: ref, articleId: "1" }));
    expect(container).toBeEmptyDOMElement();
    unmount();
    prefsStore.set({ ...DEFAULT_PREFS, listen: true });
    Reflect.deleteProperty(window, "speechSynthesis");
    vi.stubGlobal("SpeechSynthesisUtterance", undefined);
    const r2 = render(createElement(ListenBar, { bodyRef: ref, articleId: "1" }));
    expect(r2.container).toBeEmptyDOMElement();
  });
});
