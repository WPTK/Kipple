import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_DEVICE_PREFS, SIDEBAR_WIDTH_MIN, parseDevicePrefs, resetDevicePrefs, updateDevicePrefs } from "@/lib/devicePrefs";
import { Segmented } from "./segmented";
import { Switch } from "./kit";
import { columnNeeds, listLimit, maxFor, readerNeed } from "@/lib/useWidth";
import { WIDE_QUERY } from "@/lib/useMedia";
import { ResizeHandle, dragWidth, keyWidth } from "./ResizeHandle";
import { MutedCount, UnreadCount, badgeKind, badgeText, countText, unreadName } from "./UnreadCount";

beforeEach(() => {
  localStorage.clear();
  resetDevicePrefs();
});
afterEach(() => vi.restoreAllMocks());

describe("Segmented", () => {
  it("draws the chosen option as pressed and never lets a focused radio show", async () => {
    const onChange = vi.fn();
    render(<Segmented legend="Text size" value={1} options={[{ value: 0.875, label: "Smaller" }, { value: 1, label: "Default" }]} onChange={onChange} />);
    const on = screen.getByRole("radio", { name: "Default" });
    expect(on.closest("label")).toHaveAttribute("data-pressed", "true");
    expect(screen.getByRole("radio", { name: "Smaller" }).closest("label")).toHaveAttribute("data-pressed", "false");
    // The input stays the visually hidden kind (sr-only-live); only an anchor may appear on focus (index.css).
    expect(on.className).toContain("sr-only-live");
    await userEvent.setup().click(screen.getByText("Smaller"));
    expect(onChange).toHaveBeenCalledWith(0.875);
  });

  it("hovering a choice that is not chosen never draws the chosen fill", () => {
    render(<Segmented legend="Text size" value={1} options={[{ value: 0.875, label: "Smaller" }, { value: 1, label: "Default" }]} onChange={() => {}} />);
    // jsdom has no hover: the classes are the look. The unchosen choice darkens its edge; only the chosen one has the fill.
    const off = screen.getByRole("radio", { name: "Smaller" }).closest("label")!;
    const on = screen.getByRole("radio", { name: "Default" }).closest("label")!;
    expect(off.className).not.toContain("hover:bg-selection");
    expect(off.className).toContain("hover:shadow-[inset_0_0_0_1px_var(--kp-text2)]");
    expect(on.className).toContain("bg-selection");
  });

  it("gives each label 8 px at its sides, and 4 px where five short ones share one row", () => {
    const pad = (labels: string[], wrap = false) => {
      const { unmount } = render(<Segmented legend="Size" value={0} wrap={wrap} options={labels.map((label, value) => ({ value, label }))} onChange={() => {}} />);
      const classes = labels.map((l) => screen.getByText(l).className);
      unmount();
      return [...new Set(classes)];
    };
    expect(pad(["Debug", "Info", "Warnings", "Errors only"])).toEqual(["min-w-11 px-2"]);
    expect(pad(["Every hour", "Every 2 hours", "Every 6 hours", "Every day", "Custom"], true)).toEqual(["min-w-11 px-2"]);
    expect(pad(["Dense", "Snug", "Standard", "Relaxed", "Airy"])).toEqual(["min-w-11 px-1"]);
  });

  it("holds the control where it was on screen when choosing it reflows the page above (text size)", async () => {
    let top = 300;
    function Host() {
      const [v, setV] = useState(1);
      return (
        <div data-testid="scroller" style={{ overflowY: "auto" }}>
          <Segmented
            legend="Text size"
            value={v}
            options={[{ value: 1, label: "Default" }, { value: 1.25, label: "Larger" }]}
            onChange={(n) => {
              top = 340; // everything above grew, so the row is now 40 px lower
              setV(n);
            }}
          />
        </div>
      );
    }
    render(<Host />);
    const scroller = screen.getByTestId("scroller");
    Object.defineProperty(scroller, "scrollHeight", { value: 2000, configurable: true });
    Object.defineProperty(scroller, "clientHeight", { value: 500, configurable: true });
    scroller.scrollTop = 100;
    const row = screen.getByRole("radio", { name: "Default" }).closest("div") as HTMLElement;
    vi.spyOn(row, "getBoundingClientRect").mockImplementation(() => ({ top }) as DOMRect);
    await userEvent.setup().click(screen.getByText("Larger"));
    // The option row moved 40 px down (top 300 -> 340) and the scroll parent made up for it.
    expect(scroller.scrollTop).toBe(140);
  });
});

describe("ResizeHandle", () => {
  it("clamps a drag and maps the arrow keys, Shift, Home and End", () => {
    expect(dragWidth(300, 50, 200, 400)).toBe(350);
    expect(dragWidth(300, 500, 200, 400)).toBe(400);
    expect(dragWidth(300, -500, 200, 400)).toBe(200);
    expect(keyWidth("ArrowRight", false, 300, 200, 400)).toBe(316);
    expect(keyWidth("ArrowLeft", true, 300, 200, 400)).toBe(252);
    expect(keyWidth("ArrowRight", true, 390, 200, 400)).toBe(400);
    expect(keyWidth("Home", false, 300, 200, 400)).toBe(200);
    expect(keyWidth("End", false, 300, 200, 400)).toBe(400);
    expect(keyWidth("a", false, 300, 200, 400)).toBeNull();
  });

  it("is a separator with a value, resized by keys, and reset by double-click", () => {
    const onChange = vi.fn();
    const onReset = vi.fn();
    render(<ResizeHandle label="Resize sidebar" value={240} min={200} max={420} onChange={onChange} onReset={onReset} />);
    const s = screen.getByRole("separator", { name: "Resize sidebar" });
    expect(s).toHaveAttribute("aria-valuenow", "240");
    expect(s).toHaveAttribute("aria-valuemin", "200");
    fireEvent.keyDown(s, { key: "ArrowRight" });
    expect(onChange).toHaveBeenCalledWith(256);
    fireEvent.keyDown(s, { key: "Home" });
    expect(onChange).toHaveBeenCalledWith(200);
    fireEvent.doubleClick(s);
    expect(onReset).toHaveBeenCalled();
  });
});

describe("ResizeHandle grip", () => {
  it("draws a grip that is always visible and hidden from assistive technology", () => {
    render(<ResizeHandle label="Resize list" value={300} min={200} max={400} onChange={() => {}} />);
    const grip = screen.getByTestId("resize-grip");
    expect(grip).toHaveAttribute("aria-hidden", "true");
    expect(grip.className).toMatch(/\bbg-fg2\b/);
    expect(grip.className).not.toMatch(/\bopacity-0\b|\bhidden\b/);
    // It sits wholly in the 24 px strip outside the column (docs: 8 px clear of content): inset from the line, never centred on it.
    expect(grip.className).toMatch(/\bleft-0\.5\b/);
    expect(grip.className).not.toMatch(/-translate-x-/);
    expect(grip).toBeVisible();
    expect(grip.parentElement).toHaveAttribute("role", "separator");
  });
});

describe("ResizeHandle drag", () => {
  it("selects nothing on a double-click: the browser would drag a selection in place of the edge", () => {
    render(<ResizeHandle label="Resize x" value={300} min={200} max={400} onChange={() => {}} />);
    expect(screen.getByRole("separator", { name: "Resize x" }).className).toMatch(/(^| )select-none( |$)/);
  });

  const p = (type: "pointerDown" | "pointerMove" | "pointerUp" | "pointerCancel", el: Element, x: number) =>
    fireEvent[type](el, { pointerId: 1, clientX: x, button: 0 });

  it("previews while dragging, shows the live value, and reports once on release", () => {
    const onChange = vi.fn();
    const onPreview = vi.fn();
    render(<ResizeHandle label="Resize x" value={300} min={200} max={400} onChange={onChange} onPreview={onPreview} />);
    const s = screen.getByRole("separator", { name: "Resize x" });
    p("pointerDown", s, 100);
    p("pointerMove", s, 130);
    p("pointerMove", s, 150);
    expect(onPreview.mock.calls).toEqual([[330], [350]]);
    expect(s).toHaveAttribute("aria-valuenow", "350");
    expect(onChange).not.toHaveBeenCalled();
    p("pointerUp", s, 150);
    expect(onChange.mock.calls).toEqual([[350]]);
  });

  it("a cancelled drag puts the saved width back and saves nothing", () => {
    const onChange = vi.fn();
    const onPreview = vi.fn();
    render(<ResizeHandle label="Resize x" value={300} min={200} max={400} onChange={onChange} onPreview={onPreview} />);
    const s = screen.getByRole("separator", { name: "Resize x" });
    p("pointerDown", s, 100);
    p("pointerMove", s, 160);
    p("pointerCancel", s, 160);
    expect(onChange).not.toHaveBeenCalled();
    expect(onPreview).toHaveBeenLastCalledWith(null);
    expect(s).toHaveAttribute("aria-valuenow", "300");
  });

  it("dragging the sidebar writes the device preference once, on release, and never past what the window allows", () => {
    const onChange = vi.fn();
    render(<ResizeHandle label="Resize x" value={300} min={200} max={320} onChange={onChange} />);
    const s = screen.getByRole("separator", { name: "Resize x" });
    p("pointerDown", s, 0);
    p("pointerMove", s, 500);
    expect(s).toHaveAttribute("aria-valuenow", "320");
    p("pointerUp", s, 500);
    expect(onChange).toHaveBeenCalledOnce();
    expect(onChange).toHaveBeenCalledWith(320);
  });
});

describe("column limits", () => {
  it("leaves the rest of the row its minimum, keeps the fixed limits when nothing is measured, and floors at min", () => {
    expect(maxFor(0, 320, 260, 720)).toBe(720);
    expect(maxFor(1000, 320, 260, 720)).toBe(680);
    expect(maxFor(2000, 320, 260, 720)).toBe(720);
    expect(maxFor(400, 320, 260, 720)).toBe(260);
    expect(maxFor(900, 580, 200, 420)).toBe(320);
  });

  it("fits the sidebar, the list and the article, each with its gutter, at the narrowest wide screen", () => {
    const breakpoint = Number(/\d+/.exec(WIDE_QUERY)?.[0]);
    const need = columnNeeds(16, false);
    // The main area and the article column each start one gutter to the right of their neighbour, so the sidebar, at its
    // narrowest, leaves exactly what the list and the article need (seven 44 px buttons in the toolbar and in the header).
    expect(need).toEqual({ article: 316, list: 336, gutter: 24 });
    expect(maxFor(breakpoint, need.list + need.article + 2 * need.gutter, SIDEBAR_WIDTH_MIN, 420)).toBe(SIDEBAR_WIDTH_MIN);
    expect(SIDEBAR_WIDTH_MIN + need.list + need.article + 2 * need.gutter).toBeLessThanOrEqual(breakpoint);
  });

  it("the list leaves the article room for a readable line while its own controls stay whole", () => {
    const floor = (n: ReturnType<typeof columnNeeds>) => Math.max(260, n.list);
    // The default text size in a wide window: the list keeps the width its layout asks for (28 rem at most) and the article has far more than a line needs.
    const def = columnNeeds(16, false);
    expect(listLimit(1180, def, 16, floor(def), 260, 720)).toBeGreaterThanOrEqual(28 * 16);
    // At the default size and below the split is the earlier one: the article keeps its toolbar's room and the list takes the rest.
    for (const rem of [14, 16]) {
      const n = columnNeeds(rem, false);
      for (const total of [700, 900, 1180]) expect(listLimit(total, n, rem, floor(n), 260, 720)).toBe(maxFor(total, n.article + n.gutter, 260, 720));
    }
    // The largest text size (a root font of 24 px) in the same window: the list used to take everything but the toolbar's need and left
    // the article about 400 px of text; it now stops at its own controls' width, and the article keeps the room for about 45 characters.
    const big = columnNeeds(24, false);
    const total = 1180;
    expect(maxFor(total, big.article + big.gutter, 260, 720)).toBe(670);
    const limit = listLimit(total, big, 24, floor(big), 260, 720);
    expect(limit).toBe(big.list);
    expect(total - limit - big.gutter).toBeGreaterThanOrEqual(600); // was 474
    expect(total - limit - big.gutter).toBeLessThanOrEqual(readerNeed(24)); // the list's controls stop it short of the full ideal
    // Where the window cannot hold both, the list's controls win, then the article's toolbar: the old limit is the floor of the new one.
    expect(listLimit(700, big, 24, floor(big), 260, 720)).toBe(260);
    expect(readerNeed(24)).toBeGreaterThan(readerNeed(16));
    // Largest text with Large targets, where the list's controls and the article's toolbar cannot both be whole: the article's
    // toolbar still wins, exactly as it did before, and the reading room adds nothing on top of it.
    const bigTargets = columnNeeds(24, true);
    expect(listLimit(1180, bigTargets, 24, floor(bigTargets), 260, 720)).toBe(maxFor(1180, bigTargets.article + bigTargets.gutter, 260, 720));
  });

  it("what the columns need follows the size of the controls: the text size scales it and Large targets raise it", () => {
    expect(columnNeeds(16, true)).toEqual({ article: 400, list: 408, gutter: 24 }); // 56 px buttons, and the Settings link stays 44 px
    expect(columnNeeds(18, false)).toEqual({ article: 356, list: 378, gutter: 27 }); // Large text: 1rem is 18 px, and the 1.5rem gutters grow with it
    expect(columnNeeds(24, true).article).toBeGreaterThan(columnNeeds(24, false).article);
  });
});

describe("Unread badge", () => {
  it("caps the fixed-width tab bar badge at 99+ and follows Count, Dot only and Off", () => {
    expect(badgeText(7)).toBe("7");
    expect(badgeText(99)).toBe("99");
    expect(badgeText(100)).toBe("99+");
    expect(badgeText(4321)).toBe("99+");
    expect(badgeKind(0, "count")).toBeNull();
    expect(badgeKind(5, "off")).toBeNull();
    expect(badgeKind(5, "dot")).toBe("dot");
    expect(badgeKind(5, "count")).toBe("count");
  });

  it("shows a row's count as the number up to 999 and thousands as 1.2k, cut down never up", () => {
    expect([7, 99, 100, 999, 1000, 1234, 1999, 9999, 10_000, 12_345, 999_999, 1_000_000, 1_234_567, 9_999_999, 12_345_678].map(countText)).toEqual(["7", "99", "100", "999", "1k", "1.2k", "1.9k", "9.9k", "10k", "12k", "999k", "1m", "1.2m", "9.9m", "12m"]);
  });

  it("draws a row's badge with the exact number for a screen reader, and the tab bar's capped", () => {
    const { rerender } = render(<UnreadCount n={4321} />);
    const badge = screen.getByTestId("unread-count");
    expect(badge.querySelector("[aria-hidden]")).toHaveTextContent("4.3k");
    expect(badge).toHaveTextContent("4,321 unread");
    rerender(<UnreadCount n={4321} cap />);
    expect(screen.getByTestId("unread-count")).toHaveTextContent("99+");
    expect(screen.getByTestId("unread-count")).not.toHaveTextContent("4,321");
  });

  it("keeps the muted count at 99+", () => {
    render(<MutedCount n={1234} />);
    expect(screen.getByTestId("muted-count")).toHaveTextContent("99+");
  });

  it("names a row by its visible text first, then the unread state", () => {
    expect(unreadName("Hacker News", 12, "count")).toBe("Hacker News, 12 unread");
    expect(unreadName("Hacker News", 400, "count")).toBe("Hacker News, 400 unread");
    expect(unreadName("Hacker News", 1234, "count")).toBe("Hacker News, 1,234 unread"); // the exact number, not the badge's 1.2k
    expect(unreadName("Hacker News", 12, "dot")).toBe("Hacker News, unread");
    expect(unreadName("Hacker News", 12, "off")).toBe("Hacker News");
    expect(unreadName("Hacker News", 0, "count")).toBe("Hacker News");
  });

  it("renders the setting", () => {
    const { rerender } = render(<UnreadCount n={999} />);
    expect(screen.getByTestId("unread-count")).toHaveTextContent("999");
    rerender(<UnreadCount n={999} cap />);
    expect(screen.getByTestId("unread-count")).toHaveTextContent("99+");
    rerender(<UnreadCount n={999} />);
    act(() => updateDevicePrefs({ unreadBadge: "dot" }));
    rerender(<UnreadCount n={999} />);
    expect(screen.queryByTestId("unread-count")).toBeNull();
    expect(screen.getByTestId("unread-dot")).toHaveTextContent("unread"); // labelled for a screen reader
    expect(screen.getByTestId("unread-dot")).toHaveClass("kp-badge-dot"); // the class the forced-colors rule in index.css draws
    rerender(<UnreadCount n={999} noun="" />);
    expect(screen.getByTestId("unread-dot")).toHaveTextContent("articles waiting"); // beside the word Unread: still says there is something
    act(() => updateDevicePrefs({ unreadBadge: "off" }));
    rerender(<UnreadCount n={999} />);
    expect(screen.queryByTestId("unread-dot")).toBeNull();
    expect(screen.queryByTestId("unread-count")).toBeNull();
  });
});

describe("device prefs added for this round", () => {
  it("keeps the layout ids stable (Magazine and Headlines were only renamed) and parses defensively", () => {
    const p = parseDevicePrefs(JSON.stringify({ layout: "magazine", overrides: { feed: { "3": { layout: "headlines" } }, folder: {} } }));
    expect(p.layout).toBe("magazine");
    expect(p.overrides.feed).toEqual({ "3": { layout: "headlines" } });
    expect(p.articleWidth).toBe("medium");
    expect(p.linkTarget).toBeNull();
    expect(p.unreadBadge).toBe("count");
    const bad = parseDevicePrefs(
      JSON.stringify({ articleWidth: "huge", listWidth: 99999, sidebarWidth: 5, linkTarget: "popup", unreadBadge: "loud", collapsedFolders: ["1", 2] }),
    );
    expect(bad).toMatchObject({ articleWidth: "medium", listWidth: 720, sidebarWidth: 200, linkTarget: null, unreadBadge: "count", collapsedFolders: ["1"] });
    expect(DEFAULT_DEVICE_PREFS.sidebarWidth).toBe(240);
  });
});

describe("visually hidden inputs stay where their control is", () => {
  it("every sr-only-live input sits in a positioned label, so focusing it scrolls its control into view (WCAG 2.4.11)", () => {
    // .sr-only-live is absolute at top/left 0: without a positioned ancestor a focused input is pinned to the
    // viewport corner, scroll-into-view has nothing to scroll to and the focus ring is drawn off screen.
    const { container } = render(
      <div>
        <Switch label="Shortcuts" checked={false} onChange={() => {}} />
        <Segmented legend="Size" value={1} options={[{ value: 1, label: "One" }, { value: 2, label: "Two" }]} onChange={() => {}} />
      </div>,
    );
    const inputs = container.querySelectorAll("input.sr-only-live");
    expect(inputs.length).toBe(3);
    for (const i of inputs) expect(i.closest("label")?.className).toMatch(/(^| )relative( |$)/);
  });
});
