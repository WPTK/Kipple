import { useEffect, useRef, useState, type RefObject } from "react";
import { Headphones, Pause, Play, SkipBack, SkipForward, Square } from "lucide-react";
import { RATES, prefsStore, updatePrefs } from "@/lib/prefs";
import { Narrator, chunksOf, narratorStore, speechSupported } from "@/lib/speech";
import { useStore } from "@/lib/store";
import { Button } from "@/ui/button";
import { inputCls } from "@/ui/kit";
import { cn } from "@/lib/cn";
import { announce } from "@/shell/toasts";

/**
 * Listen controls for the open article: play, pause, stop, previous and next paragraph, and speed. Hidden when
 * the browser has no speech synthesis or the Accessibility setting "Listen to articles" is off. The article
 * stops when you leave it.
 */
export function ListenBar({
  bodyRef,
  articleId,
  body,
}: {
  bodyRef: RefObject<HTMLElement | null>;
  articleId: string;
  /** The body's markup: reading stops when it is replaced (the web page arriving), so it never reads text that is gone. */
  body?: string;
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

  // When reading stops (Stop, the end, the text replaced), the controls that had focus are gone: focus goes to Listen.
  const groupRef = useRef<HTMLDivElement>(null);
  const focusInside = useRef(false);
  useEffect(() => {
    if (st.status !== "idle" || !focusInside.current) return;
    const at = document.activeElement;
    if (!at || at === document.body || !at.isConnected) groupRef.current?.querySelector("button")?.focus(); // Listen, the first control when idle
  }, [st.status]);

  // Turning "Listen to articles" off mid-playback hides the bar: the speech must stop with it.
  useEffect(() => {
    if (!prefs.listen) n.stop();
  }, [prefs.listen, n]);

  if (!prefs.listen || !speechSupported()) return null;
  const idle = st.status === "idle";

  const play = () => {
    const root = bodyRef.current;
    if (!root) return;
    const chunks = chunksOf(root);
    if (chunks.length === 0) return announce("Nothing to read aloud in this article");
    n.start(chunks);
    announce("Reading aloud");
  };

  return (
    <div
      ref={groupRef}
      role="group"
      aria-label="Listen to this article"
      onFocus={() => (focusInside.current = true)}
      // A control removed while focused may leave without a next target: that is not leaving the bar.
      onBlur={(e) => {
        if (e.relatedTarget && !e.currentTarget.contains(e.relatedTarget)) focusInside.current = false;
      }}
      className="kp-ui mx-auto mb-4 flex max-w-[min(var(--kp-col),100%)] flex-col gap-2 rounded-xl border border-line bg-surface px-3 py-2">
      <div className="flex flex-wrap items-center gap-1">
        {idle ? (
          <Button onClick={play}>
            <Headphones aria-hidden="true" />
            Listen
          </Button>
        ) : (
          <>
            {st.status === "playing" ? (
              <Button onClick={() => n.pause()}>
                <Pause aria-hidden="true" />
                Pause
              </Button>
            ) : (
              <Button onClick={() => n.resume()}>
                <Play aria-hidden="true" />
                Resume
              </Button>
            )}
            <Button variant="ghost" size="icon" aria-label="Previous paragraph" disabled={st.index === 0} onClick={() => n.skip(-1)}>
              <SkipBack aria-hidden="true" />
            </Button>
            <Button variant="ghost" size="icon" aria-label="Next paragraph" disabled={st.index >= st.total - 1} onClick={() => n.skip(1)}>
              <SkipForward aria-hidden="true" />
            </Button>
            <Button variant="ghost" onClick={() => n.stop()}>
              <Square aria-hidden="true" />
              Stop
            </Button>
            <span className="text-xs text-fg2" aria-hidden="true">
              {st.index + 1} of {st.total}
            </span>
          </>
        )}
        <label className="ml-auto flex items-center gap-2 text-sm">
          Speed
          <select
            value={prefs.rate}
            onChange={(e) => updatePrefs({ rate: Number(e.target.value) })}
            className={cn(inputCls, "w-auto px-2")}
          >
            {RATES.map((r) => (
              <option key={r} value={r}>
                {r}x
              </option>
            ))}
          </select>
        </label>
      </div>
      {idle ? (
        <p className="text-xs text-fg2">On iPhone, reading stops if the screen locks or you leave the app.</p>
      ) : null}
    </div>
  );
}
