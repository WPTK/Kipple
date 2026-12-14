import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// Spacing means space only (#1013): every density token grows from one step to the next, so no two steps look alike in
// any layout, and none of the tokens that used to change a picture's size or a line count is left.
const css = readFileSync(join(process.cwd(), "src", "index.css"), "utf8");
const STEPS = ["dense", "snug", "standard", "relaxed", "airy"] as const;

/** The declarations of `[data-list-density="<step>"] { ... }` as name to rem (or em) number. */
function stepTokens(attr: string, step: string): Record<string, number> {
  const block = new RegExp(`\\[${attr}="${step}"\\]\\s*\\{([^}]*)\\}`).exec(css);
  expect(block, `${attr}=${step} block`).not.toBeNull();
  const out: Record<string, number> = {};
  for (const m of block![1]!.matchAll(/(--[\w-]+):\s*([\d.]+)(rem|em|ch)?\s*;/g)) out[m[1]!] = Number(m[2]);
  return out;
}

describe("density step table", () => {
  const list = STEPS.map((s) => stepTokens("data-list-density", s));
  const listTokens = ["--row-py", "--row-gap", "--row-min", "--compact-row", "--head-row", "--block-gap"];

  it("matches the frozen table", () => {
    const col = (k: string) => list.map((t) => t[k]);
    expect(col("--row-py")).toEqual([0.25, 0.5, 0.75, 1, 1.25]);
    expect(col("--row-gap")).toEqual([0.125, 0.1875, 0.25, 0.3125, 0.375]);
    expect(col("--row-min")).toEqual([2.75, 3, 3.5, 4, 4.5]);
    expect(col("--compact-row")).toEqual([2.75, 3, 3.5, 4, 4.5]);
    expect(col("--head-row")).toEqual([1.75, 2, 2.25, 2.75, 3.25]);
    expect(col("--block-gap")).toEqual([0.5, 0.75, 1, 1.25, 1.5]);
  });

  for (const k of listTokens) {
    it(`${k} is strictly larger at every step`, () => {
      const v = list.map((t) => t[k]);
      for (const x of v) expect(x, k).toBeTypeOf("number");
      for (let i = 1; i < v.length; i++) expect(v[i]!, `${k} at ${STEPS[i]}`).toBeGreaterThan(v[i - 1]!);
    });
  }

  it("reading steps never shrink as the step grows", () => {
    const reading = STEPS.map((s) => stepTokens("data-reading-density", s));
    for (const k of ["--kp-lh", "--kp-pgap", "--kp-hgap"]) {
      const v = reading.map((t) => t[k]);
      for (let i = 1; i < v.length; i++) expect(v[i]!, `${k} at ${STEPS[i]}`).toBeGreaterThan(v[i - 1]!);
    }
    for (const t of reading) expect(t).not.toHaveProperty("--kp-measure");
  });

  it("the step owns no picture size, line count or width", () => {
    for (const gone of ["--thumb", "--title-lines", "--snippet-lines"]) expect(css).not.toContain(gone);
    expect(css.match(/--kp-measure:/g)).toHaveLength(1);
    expect(css).toMatch(/--kp-measure:\s*66ch/);
  });

  it("Text spacing adds to the step and never replaces it", () => {
    const snug = /:root\[data-spacing="snug"\] \.article-body \{([^}]*)\}/.exec(css)![1]!;
    const roomy = /:root\[data-spacing="roomy"\] \.article-body \{([^}]*)\}/.exec(css)![1]!;
    for (const body of [snug, roomy]) expect(body).not.toMatch(/--kp-(lh|pgap|hgap|ls):/);
    expect(roomy).toMatch(/--kp-lh-add:\s*0\.15/);
    expect(snug).toMatch(/--kp-lh-add:\s*-0\.1/);
  });
});
