import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { contrast } from "@/theme/contrast";
import { SCHEMES } from "@/theme/schemes";

// Vitest runs with css:false, so the stylesheet is checked as text.
const css = readFileSync("src/index.css", "utf8");

function rules(): { sel: string; body: string }[] {
  return [...css.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({ sel: m[1]!.trim(), body: m[2]! }));
}

describe("article headings", () => {
  for (const h of ["h1", "h2", "h3", "h4", "h5", "h6"]) {
    it(`${h} has a non-zero size`, () => {
      const sel = `.article-body ${h}`;
      const matching = rules().filter((r) => r.sel.split(",").some((s) => s.trim() === sel));
      const sizes = matching.flatMap((r) => [...r.body.matchAll(/font-size:\s*([^;]+);/g)].map((m) => m[1]!.trim()));
      expect(sizes.length).toBeGreaterThan(0);
      expect(sizes.at(-1)).toMatch(/^0?\.\d+em$|^[1-9]\d*(\.\d+)?em$/);
      expect(parseFloat(sizes.at(-1)!)).toBeGreaterThan(0);
    });
  }
  it("are balanced once, with everything inside them", () => {
    const all = rules();
    const balanced = all.findIndex((r) => r.sel.startsWith(".article-body h1,") && /text-wrap-style:\s*balance;/.test(r.body));
    const inside = all.findIndex((r) => r.sel === ".article-body :is(h1, h2, h3, h4, h5, h6) *");
    expect(balanced).toBeGreaterThan(-1);
    expect(all[inside]?.body).toMatch(/text-wrap-style:\s*auto;/);
    expect(inside).toBeGreaterThan(balanced); // of the same weight, so the later one counts
  });
});

describe("room under the offline notice", () => {
  it("is kept at the end of whatever scrolls a screen", () => {
    expect(rules().find((r) => r.sel === "[data-pill] .kp-end-room")?.body).toMatch(/padding-bottom:\s*min\(10rem, 40vh\);/);
    const scrollers = readdirSync("src/screens")
      .filter((f) => f.endsWith("Screen.tsx"))
      .flatMap((f) => [...readFileSync(`src/screens/${f}`, "utf8").matchAll(/^.*min-h-0 flex-1 overflow-y-auto.*$/gm)].map((m) => ({ f, line: m[0] })));
    expect(scrollers.length).toBeGreaterThan(6);
    // What stands for a screen that could not be downloaded is there exactly while the notice is.
    const f = "shell/ErrorBoundary.tsx";
    scrollers.push(...[...readFileSync(`src/${f}`, "utf8").matchAll(/^.*<div ref=\{handFocusOn\}.*$/gm)].map((m) => ({ f, line: m[0] })));
    expect(scrollers.at(-1)?.line).toContain("overflow-y-auto");
    expect(scrollers.filter((s) => !s.line.includes("kp-end-room"))).toEqual([]);
  });
});

describe("top safe-area inset", () => {
  it("is taken once per column: banners after the first, and the screen header under them, drop it", () => {
    const r = rules().find((x) => x.sel.includes(".kp-stack > .pt-safe ~ .pt-safe"));
    expect(r?.sel).toMatch(/\.kp-stack > \.pt-safe ~ \.pt-safe,\s*\.kp-stack > \.pt-safe ~ main \.pt-safe$/);
    expect(r?.body).toMatch(/padding-top:\s*0;/);
  });
});

describe("hit-row tap target", () => {
  it("is 44px on coarse pointers", () => {
    expect(css).toMatch(/@media \(any-pointer: coarse\) \{\s*\.hit-row \{ min-width: 44px; min-height: 44px; \}/);
  });
});

describe("hit-pad tap target", () => {
  it("grows a text link to a 24px box with a mouse and 44px on coarse pointers, without moving the text", () => {
    const all = rules().filter((x) => x.sel === ".hit-pad::before");
    expect(all).toHaveLength(2);
    const [base, coarse] = all;
    expect(base?.body).toMatch(/width:\s*max\(100%, 24px\);/);
    expect(base?.body).toMatch(/height:\s*max\(100%, 24px\);/);
    expect(base?.body).toMatch(/position:\s*absolute;/);
    expect(css).toMatch(/\.hit-pad \{ position: relative; \}/);
    expect(css).toMatch(/@media \(any-pointer: coarse\) \{\s*\.hit-pad::before/);
    expect(coarse?.body).toMatch(/width:\s*max\(100%, 44px\);/);
    expect(coarse?.body).toMatch(/height:\s*max\(100%, 44px\);/);
  });
});

describe("choice rows keep a 44px touch size", () => {
  const read = (p: string) => readFileSync(p, "utf8");
  it("segmented choices are 44px wide at least and wrap rather than squeeze", () => {
    const src = read("src/ui/segmented.tsx");
    // The label is at least as wide as its text, and its text box is at least 44px (min-w-11).
    expect(src).toMatch(/min-h-11 min-w-fit flex-1/);
    expect(src).toMatch(/min-w-11"/);
    expect(src).toMatch(/flex w-full flex-wrap/);
  });
  it("the layout menu's descriptions wrap instead of being cut off", () => {
    const src = read("src/screens/LayoutMenu.tsx");
    const radio = src.slice(src.indexOf("function Radio"));
    expect(radio).not.toContain("truncate");
  });
});

describe("status-bar cover", () => {
  it("is a solid, fixed, touch-through strip the height of the notch inset, in the page background", () => {
    const r = rules().find((x) => x.sel.endsWith("#top-cover"));
    expect(r?.body).toMatch(/position:\s*fixed;/);
    expect(r?.body).toMatch(/top:\s*0;/);
    expect(r?.body).toMatch(/height:\s*env\(safe-area-inset-top\);/);
    expect(r?.body).toMatch(/background:\s*var\(--kp-bg\);/);
    expect(r?.body).toMatch(/pointer-events:\s*none;/);
    // below dialogs and menus (z-50)
    expect(Number(/z-index:\s*(\d+);/.exec(r?.body ?? "")?.[1])).toBeLessThan(50);
  });

  it("is in the page before the app root, hidden from assistive technology", () => {
    const html = readFileSync("index.html", "utf8");
    expect(html).toMatch(/<div id="top-cover" aria-hidden="true"><\/div>\s*<div id="root">/);
  });

  it("has no id an article can have: the server puts kp- before every id and name in an article", () => {
    expect(css).not.toMatch(/#kp-[\w-]+[^;{}]*\{/);
    expect(readFileSync("index.html", "utf8")).not.toMatch(/\bid="kp-/);
  });
});

/** The condition every rule that draws a ring carries: it stands off after a press (lib/lastInput.ts). */
const KEYBOARD = ":where(:root:not([data-pointer-focus]))";

/** What `@utility <name>` declares, which is all under that condition. */
function ringUtility(name: string): string {
  const bare = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const m = new RegExp(`@utility ${name} \\{\\s*([^{}]*&)\\s*\\{([^{}]*)\\}\\s*\\}`).exec(bare);
  expect(m?.[1]?.trim(), `${name} is not all under the keyboard condition`).toBe(`${KEYBOARD} &`);
  return m![2]!;
}

describe("a focus ring is the keyboard's (#971)", () => {
  it("every rule that draws one stands off after a press", () => {
    const draws = rules().filter((r) => /:focus\b/.test(last(r.sel)) && /(^|[;\s])outline:(?!\s*none)/.test(r.body));
    expect(draws.length).toBeGreaterThanOrEqual(4); // the ring, a row link's, a code block's or table's, forced colors
    for (const r of draws) for (const sel of selectors(r.sel).filter((s) => /:focus\b/.test(s))) expect(sel).toContain(KEYBOARD);
  });

  it("the selector splitter keeps a comma inside :is(...) in one selector, and still sees an unguarded branch", () => {
    const guarded = `${KEYBOARD} label:is([a], :has(b)):has(:focus)`;
    expect(selectors(guarded)).toEqual([guarded]);
    const mixed = selectors(`${KEYBOARD} .a:focus, .b:focus`).filter((s) => /:focus\b/.test(s));
    expect(mixed).toHaveLength(2);
    expect(mixed.filter((s) => !s.includes(KEYBOARD))).toEqual([".b:focus"]);
  });

  it("a radio's follows :focus, since WebKit calls no focus the arrow keys move to visible", () => {
    const wrappers = [
      ["src/ui/segmented.tsx", "has-[:focus]:kp-ring-inset"],
      ["src/theme/ThemePicker.tsx", "has-[:focus]:kp-ring"],
      ["src/ui/kit.tsx", "has-[[type=radio]:focus]:kp-ring"],
    ] as const;
    for (const [file, cls] of wrappers) expect(readFileSync(file, "utf8"), file).toContain(cls);
    const radio = `${KEYBOARD} input[type="radio"]:focus`;
    const drawn = rules().filter((r) => selectors(r.sel).includes(radio)).map((r) => r.body);
    expect(drawn.join(" ")).toMatch(/outline: var\(--kp-ring-w\) solid/);
  });

  it("the shared utilities stand off too", () => {
    for (const name of ["kp-ring", "kp-ring-inset"]) expect(ringUtility(name)).toMatch(/outline:/);
  });

  it("a link marks keyboard focus with the ring alone: no focus-visible underline, which a press would leave behind", () => {
    const files = readdirSync("src", { recursive: true, encoding: "utf8" }).filter((f) => /\.tsx?$/.test(f) && !/\.test\./.test(f));
    expect(files.length).toBeGreaterThan(50);
    for (const f of files) expect(readFileSync(`src/${f}`, "utf8"), f).not.toMatch(/focus-visible:underline/);
  });

  it("takes the browser's own ring away after a press", () => {
    const r = rules().find((x) => last(x.sel) === ":where(:root[data-pointer-focus]) :focus-visible");
    expect(r?.body.trim()).toBe("outline: none;");
  });
});

describe("the ring of a selected card", () => {
  it("is drawn inside the card, which its swipe container clips, and the focus ring starts inside it", () => {
    const selected = /selected && "([^"]*)"/.exec(readFileSync("src/layouts/cards.tsx", "utf8"))?.[1]?.split(" ");
    expect(selected).toEqual(expect.arrayContaining(["outline-2", "-outline-offset-2", "[--kp-ring-sel:3px]"]));
    const focus = rules().find((r) => last(r.sel).endsWith(".row-link:focus-visible::before"));
    expect(focus?.body).toMatch(/outline-offset:\s*calc\(var\(--kp-ring-w\) \* -1 - var\(--kp-ring-sel, 0px\)\)/);
  });
});

describe("the focus ring inside a segmented control", () => {
  const inset = () => ringUtility("kp-ring-inset");

  it("sits one ring width inside a band of the page color, with another band inside it", () => {
    // outline: 2w..3w from the edge is not allowed to touch the edge: outer band w, ring w, inner band w.
    expect(inset()).toMatch(/outline-offset:\s*calc\(var\(--kp-ring-w\) \* -2 - var\(--kp-ring-sel, 0px\)\)/);
    expect(inset()).toMatch(/inset 0 0 0 calc\(var\(--kp-ring-w\) \* 3 \+ var\(--kp-ring-sel, 0px\)\) var\(--kp-bg\)/);
  });

  it("starts inside a selected ring and draws that ring itself, so neither replaces the other", () => {
    // The first shadow in the list is on top: the selected ring over the band that begins at the same edge.
    expect(inset()).toMatch(/box-shadow:\s*inset 0 0 0 var\(--kp-ring-sel, 0px\) var\(--kp-accent\),/);
    const src = readFileSync("src/ui/segmented.tsx", "utf8");
    const selected = /on \? "([^"]*)"/.exec(src)?.[1] ?? "";
    const width = /shadow-\[inset_0_0_0_(\d+px)_var\(--kp-accent\)\]/.exec(selected)?.[1];
    expect(width).toBeDefined();
    expect(selected).toContain(`[--kp-ring-sel:${width}]`);
  });

  it("each choice has its own corners, concentric with a group that clips nothing", () => {
    const src = readFileSync("src/ui/segmented.tsx", "utf8");
    const group = /<div ref=\{box\} className="([^"]*)"/.exec(src)?.[1]?.split(" ") ?? [];
    // 12 px outside, 4 px of border and padding, 8 px inside.
    expect(group).toEqual(expect.arrayContaining(["rounded-xl", "border", "p-0.75", "bg-bg"]));
    expect(group.join(" ")).not.toMatch(/overflow-/);
    expect(src).toMatch(/min-h-11 min-w-fit flex-1[^"]* rounded-lg /);
  });

  it("is the accent against the page color on both sides, 3:1 in every theme, and the page color is 3:1 against the field boundary", () => {
    for (const s of SCHEMES) {
      expect(contrast(s.tokens.accent, s.tokens.bg), `${s.name} ring/bg`).toBeGreaterThanOrEqual(3);
      expect(contrast(s.tokens.bg, s.tokens.field), `${s.name} band/field`).toBeGreaterThanOrEqual(3);
    }
  });

  it("is used by the segmented control", () => {
    expect(readFileSync("src/ui/segmented.tsx", "utf8")).toContain("has-[:focus]:kp-ring-inset");
  });

  it("is not all that sets a choice off: each has an edge in the field color, 3:1 against the page in every theme", () => {
    expect(readFileSync("src/ui/segmented.tsx", "utf8")).toContain(': "bg-surface text-fg shadow-[inset_0_0_0_1px_var(--kp-field)]');
    for (const s of SCHEMES) expect(contrast(s.tokens.field, s.tokens.bg), s.name).toBeGreaterThanOrEqual(3);
  });
});

describe("a native radio", () => {
  it("is round, so the ring drawn around it is too", () => {
    expect(readFileSync("src/ui/kit.tsx", "utf8")).toMatch(/const radioBox = "[^"]*\brounded-full\b/);
  });
});

describe("forced colors", () => {
  it("the selected card's muted lines follow HighlightText", () => {
    expect(css).toMatch(/label:has\(input:checked\) \* \{ color: HighlightText; \}/);
  });
});

/** A rule's selector without the comment above it (the rules() text keeps everything since the last brace). */
const last = (sel: string): string => sel.split("*/").at(-1)!.trim();
/** The selectors of a list, splitting only at top-level commas: those inside (...) or [...] belong to one selector. */
const selectors = (sel: string): string[] => {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  const text = last(sel);
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "(" || c === "[") depth++;
    else if (c === ")" || c === "]") depth--;
    else if (c === "," && depth === 0) {
      out.push(text.slice(start, i).trim());
      start = i + 1;
    }
  }
  out.push(text.slice(start).trim());
  return out;
};

describe("long words", () => {
  it("the article body breaks a long word only where it would overflow, so table cells keep their words whole (#477)", () => {
    const r = rules().find((x) => last(x.sel) === ".article-body");
    expect(r?.body).toMatch(/overflow-wrap:\s*break-word;/);
    expect(r?.body).not.toMatch(/overflow-wrap:\s*anywhere/);
  });

  it("a one-column (layout) table wraps its text instead of scrolling the article", () => {
    expect(rules().find((x) => last(x.sel) === ".article-body table:not(:has(tr > :nth-child(2))) td")?.body).toMatch(/overflow-wrap:\s*anywhere;/);
  });

  it("a list title's long word wraps in every layout (#478)", () => {
    expect(rules().find((x) => last(x.sel) === ".row-link")?.body).toMatch(/overflow-wrap:\s*anywhere;/);
  });

  it("a row link's hit area is its ::before and an unread row's name word is its ::after, drawn from data-row-unread (#513)", () => {
    expect(rules().find((x) => last(x.sel) === ".row-link::before")?.body).toMatch(/position:\s*absolute;/);
    expect(rules().find((x) => last(x.sel) === ".row-link[data-row-unread]::after")?.body).toMatch(/content:\s*", " attr\(data-row-unread\);/);
    expect(rules().some((x) => last(x.sel) === ".row-link::after")).toBe(false);
  });
});

describe("article lists", () => {
  it("get their bullets and numbers back from the base reset", () => {
    const style = (sel: string) =>
      rules().filter((r) => r.sel.split(",").some((s) => s.trim() === sel)).flatMap((r) => [...r.body.matchAll(/list-style:\s*([^;]+);/g)].map((m) => m[1]!.trim())).at(-1);
    expect(style(".article-body ul")).toBe("disc");
    expect(style(".article-body ol")).toBe("decimal");
    expect(style(".article-body ul ul")).toBe("circle");
  });
});

describe("progress bars", () => {
  it("have one look, drawn from the theme's colors in every engine, and a frame in forced colors", () => {
    const base = css.slice(css.indexOf("  progress { appearance: none;"), css.indexOf("@keyframes kp-progress-slide"));
    // The track is not the border color, which is as strong as the accent color in the high-contrast themes.
    expect(css).toContain(':is(progress, [role="progressbar"]) { background-color: color-mix(in srgb, var(--kp-text) 10%, transparent); }');
    for (const part of ["::-webkit-progress-value", "::-moz-progress-bar"]) expect(base).toContain(`progress${part} { background: var(--kp-accent); }`);
    expect(css).toMatch(/:is\(progress, \[role="progressbar"\]\) \{ forced-color-adjust: none; --kp-accent: Highlight; background-color: Canvas; outline: 1px solid CanvasText; \}/);
  });
});
