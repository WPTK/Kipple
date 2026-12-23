import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { Headphones, Pause, Play, SkipBack, SkipForward, Square } from "lucide-react";
import { LISTEN_BAR_H } from "@/lib/articleDom";
import { RATES, prefsStore, updatePrefs } from "@/lib/prefs";
import { Narrator, narratorStore, readingOf, speechSupported, voiceGap, type Reading } from "@/lib/speech";
import { useStore } from "@/lib/store";
import { Button } from "@/ui/button";
import { inputCls } from "@/ui/kit";
import { cn } from "@/lib/cn";
import { announce } from "@/shell/toasts";

const listed = new Intl.ListFormat("en-GB", { type: "conjunction" });

const VOICE_NOTE = {
  none: "This device has no voice for this article's language. Add one in the device's settings.",
  unknown: "If this sounds wrong, choose a voice for its language in Settings, Appearance.",
};

/** What the reader is told about a reading: nothing to read, the parts left out, a voice to add or choose. "" when there is nothing to say. */
function noteOf(r: Reading, voiceURI: string): string {
  const parts = listed.format(r.leftOut);
  const gap = r.paragraphs.length ? voiceGap(r, voiceURI) : null;
  return [
    r.paragraphs.length ? parts && `Not read aloud: ${parts}.` : parts ? `This article has no text to read aloud, only ${parts}.` : "Nothing to read aloud in this article.",
    gap && VOICE_NOTE[gap],
  ]
    .filter(Boolean)
    .join(" ");
}

/**
 * Listen controls for the open article: play, pause, stop, previous and next paragraph, and speed. Hidden when
 * the browser has no speech synthesis or the Accessibility setting "Listen to articles" is off. The article
 * stops when you leave it. While it reads, the controls are a bar that stays at the edge of the article's window.
 */
export function ListenBar({
  bodyRef,
  articleId,
  body,
  scroller = null,
  pane = false,
}: {
  bodyRef: RefObject<HTMLElement | null>;
  articleId: string;
  /** The body's markup: reading stops when it is replaced (the web page arriving), so it never reads text that is gone. */
  body?: string;
  /** What the article scrolls in: the page follows the voice there. */
  scroller?: HTMLElement | null;
  /** Beside the list the Close article button floats over the article's top right corner: the bar keeps clear of it. */
  pane?: boolean;
}) {
  const prefs = useStore(prefsStore);
  const st = useStore(narratorStore);
  const [n] = useState(() => new Narrator());
  const lastRate = useRef(prefs.rate);

  useEffect(() => {
    n.setOptions({ rate: prefs.rate, voiceURI: prefs.voice });
    if (lastRate.current !== prefs.rate) {
      lastRate.current = prefs.rate;
      n.refresh();
    }
  }, [prefs.rate, prefs.voice, n]);

  useEffect(() => () => n.stop(), [articleId, n]);
  // The same article's text replaced while it is read: reading stops, and is said to, since the controls change under the reader.
  const lastBody = useRef(body);
  useEffect(() => {
    if (lastBody.current === body) return;
    lastBody.current = body;
    if (narratorStore.get().status === "idle") return;
    n.stop();
    announce("Reading stopped: the article text changed");
  }, [body, n]);

  // The first control is one button throughout (Listen, Pause, Resume), so focus on it stays when reading starts and
  // ends. When reading stops (Stop, the end, the text replaced), the other controls are gone: one that had focus hands
  // it to the first control, without scrolling the page to the bar.
  const groupRef = useRef<HTMLDivElement>(null);
  const focusInside = useRef(false);
  useEffect(() => {
    if (st.status !== "idle" || !focusInside.current) return;
    const at = document.activeElement;
    if (!at || at === document.body || !at.isConnected) groupRef.current?.querySelector("button")?.focus({ preventScroll: true });
  }, [st.status]);

  // Turning "Listen to articles" off mid-playback hides the bar: the speech must stop with it.
  useEffect(() => {
    if (!prefs.listen) n.stop();
  }, [prefs.listen, n]);

  const idle = st.status === "idle";
  // The bar covers the top of the scroller while it reads: what is scrolled into view (the words being spoken, a link that
  // takes focus, a footnote) keeps clear of it. Not by padding on the scroller: the bar's own controls lie in that, so each
  // of them that took focus would scroll the page.
  useLayoutEffect(() => {
    const bar = groupRef.current;
    if (idle || !bar || !scroller) return;
    const measure = () => scroller.style.setProperty(LISTEN_BAR_H, `${bar.offsetHeight}px`);
    measure();
    n.reveal();
    const ro = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(measure);
    ro?.observe(bar);
    return () => {
      ro?.disconnect();
      scroller.style.removeProperty(LISTEN_BAR_H);
    };
  }, [idle, scroller, n]);

  // Kept with the text it is about, so it goes when the text does.
  const [told, setTold] = useState<{ articleId: string; body: string | undefined; text: string } | null>(null);
  const note = told?.articleId === articleId && told.body === body ? told.text : "";

  if (!prefs.listen || !speechSupported()) return null;

  const play = () => {
    const root = bodyRef.current;
    if (!root) return;
    const r = readingOf(root);
    const text = noteOf(r, prefs.voice);
    setTold({ articleId, body, text });
    if (r.paragraphs.length === 0) return announce(text);
    n.start(r.paragraphs, scroller);
    announce(text ? `Reading aloud. ${text}` : "Reading aloud");
  };

  // While it reads there is one row on a phone too: the icons say what the wider bar writes out.
  const wide = idle ? undefined : "hidden @[30rem]:inline";
  const main = idle ? "Listen" : st.status === "playing" ? "Pause" : "Resume";
  const MainIcon = idle ? Headphones : st.status === "playing" ? Pause : Play;
  return (
    <>
      <div
        ref={groupRef}
        role="group"
        aria-label="Listen to this article"
        onFocus={() => (focusInside.current = true)}
        // A control removed while focused may leave without a next target: that is not leaving the bar.
        onBlur={(e) => {
          if (e.relatedTarget && !e.currentTarget.contains(e.relatedTarget)) focusInside.current = false;
        }}
        // Reading: across the article's whole frame (ARTICLE_FRAME's side padding taken back), at whichever edge of the
        // window it would otherwise leave by. One pixel over the top, where its line would double the toolbar's.
        className={idle ? "kp-ui mb-4" : "kp-ui @container sticky -top-px bottom-0 z-[5] [--kp-listen-h:0px] -mx-4 mb-4 border-y border-line bg-bg px-4 md:-mx-6 md:px-6"}
      >
        <div className={cn("mx-auto flex max-w-[min(var(--kp-col),100%)] flex-col gap-2", idle ? "rounded-xl border border-line bg-surface px-3 py-2" : ["py-1", pane && "pr-12"])}>
          <div className="flex flex-wrap items-center gap-1">
            <Button aria-label={main} className={idle ? undefined : "px-3"} onClick={idle ? play : st.status === "playing" ? () => n.pause() : () => n.resume()}>
              <MainIcon aria-hidden="true" />
              <span className={wide}>{main}</span>
            </Button>
            {idle ? null : (
              <>
                <Button variant="ghost" size="icon" aria-label="Previous paragraph" aria-disabled={st.index === 0 || undefined} onClick={() => n.skip(-1)}>
                  <SkipBack aria-hidden="true" />
                </Button>
                <Button variant="ghost" size="icon" aria-label="Next paragraph" aria-disabled={st.index >= st.total - 1 || undefined} onClick={() => n.skip(1)}>
                  <SkipForward aria-hidden="true" />
                </Button>
                <Button variant="ghost" aria-label="Stop" className="px-3" onClick={() => n.stop()}>
                  <Square aria-hidden="true" />
                  <span className={wide}>Stop</span>
                </Button>
                <span className="text-xs whitespace-nowrap text-fg2 tabular-nums" aria-hidden="true">
                  {st.index + 1} of {st.total}
                </span>
              </>
            )}
            <label className="ml-auto flex items-center gap-2 text-sm">
              <span className={wide}>Speed</span>
              <select aria-label="Speed" value={prefs.rate} onChange={(e) => updatePrefs({ rate: Number(e.target.value) })} className={cn(inputCls, "w-auto px-2")}>
                {RATES.map((r) => (
                  <option key={r} value={r}>
                    {r}x
                  </option>
                ))}
              </select>
            </label>
          </div>
          {idle && note ? <p className="text-sm">{note}</p> : null}
          {idle ? <p className="text-xs text-fg2">On iPhone, reading stops if the screen locks or you leave the app.</p> : null}
        </div>
      </div>
      {!idle && note ? <p className="kp-ui mx-auto mb-4 max-w-[min(var(--kp-col),100%)] text-sm text-fg2">{note}</p> : null}
    </>
  );
}
