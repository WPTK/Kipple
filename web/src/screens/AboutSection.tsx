import { useEffect, useRef, useState } from "react";
import { errorMessage } from "@/api/client";
import { useAbout } from "@/api/about";
import { aboutRows, clientRows, debugText, readClientFacts, type ClientFacts } from "@/lib/aboutText";
import { BUNDLE, reloadForUpdate, serverRebuilt } from "@/lib/buildInfo";
import { sameBuildReinstallsStore } from "@/lib/offlineState";
import { useStore } from "@/lib/store";
import { Button } from "@/ui/button";
import { Notice, Skeleton } from "@/ui/kit";
import { openWhatsNew } from "@/shell/WhatsNew";
import { SettingAnchor } from "./settingsIndex/anchor";

type CopyState = "idle" | "copied" | "failed";

/** The keys that do something in Kipple. There are no single-key shortcuts, so every line is a key that moves, opens or closes. */
const KEYBOARD_KEYS: readonly { keys: readonly string[]; does: string }[] = [
  { keys: ["Tab", "Shift+Tab"], does: "Move between controls. A list of articles and the sidebar are each one Tab stop; the arrow keys move within them." },
  { keys: ["Up arrow", "Down arrow"], does: "Move to the previous or next article in a list, the Digest or Latest by feed, or the previous or next item in the sidebar." },
  { keys: ["Home", "End"], does: "Move to the first or last article in a list, or the first or last item in the sidebar." },
  { keys: ["Page up", "Page down"], does: "Move up or down a screenful of articles." },
  { keys: ["Enter", "Space"], does: "In a list, open the article that has focus. In the sidebar, open the list of the feed or folder that has focus. On a button, press it." },
  { keys: ["Right arrow", "Left arrow"], does: "In the sidebar, Right opens a closed folder or moves into an open one; Left closes an open folder or moves to the folder that holds the item." },
  { keys: ["Esc"], does: "Close an open menu or dialog. In the search box, leave the box. Otherwise, leave the article you are reading and return to its list, or leave Search for the screen before it." },
];

function KeyboardList() {
  return (
    <SettingAnchor id="about.keyboard">
    <section aria-labelledby="about-keyboard" className="@container flex flex-col gap-2">
      <h2 id="about-keyboard" className="text-sm font-semibold">
        Keyboard
      </h2>
      {/* The keys stand over their explanation where the two do not fit side by side (a large text size on a phone). */}
      <dl className="grid grid-cols-1 gap-x-4 gap-y-2 text-sm @[20rem]:grid-cols-[auto_1fr]">
        {KEYBOARD_KEYS.map((k) => (
          <div key={k.keys.join("/")} className="contents">
            <dt className="flex flex-wrap items-start gap-1 text-fg2">
              {k.keys.map((key) => (
                <kbd key={key} className="rounded border border-line bg-surface px-1.5 py-0.5 font-sans text-xs text-fg">
                  {key}
                </kbd>
              ))}
            </dt>
            <dd className="min-w-0 pb-2 break-words @[20rem]:pb-0">{k.does}</dd>
          </div>
        ))}
      </dl>
    </section>
    </SettingAnchor>
  );
}

/** The old variables still set on the server: Kipple reads none of them. */
function LegacyEnvNotice({ names }: { names: readonly string[] }) {
  if (names.length === 0) return null;
  return (
    <Notice>
      <div>
        <p>These old variables are still set on your server. Kipple reads none of them, so you can remove them:</p>
        <ul className="mt-1 list-disc pl-5">
          {names.map((n) => (
            <li key={n}>
              <code>{n}</code>
            </li>
          ))}
        </ul>
      </div>
    </Notice>
  );
}

/**
 * Label and value pairs. In a narrow pane (a phone) each label stands over its value, so a value has the whole width; from
 * 28rem the two sit side by side, the labels' column no wider than 40%. A value wraps at its spaces and breaks inside a word
 * only when the word is longer than its line.
 */
function Rows({ rows }: { rows: readonly { label: string; value: string }[] }) {
  return (
    <div className="@container">
      <dl className="flex flex-col gap-2 text-sm @[28rem]:grid @[28rem]:grid-cols-[fit-content(40%)_1fr] @[28rem]:gap-x-4">
        {rows.map((r) => (
          <div key={r.label} className="flex flex-col @[28rem]:contents">
            <dt className="text-fg2">{r.label}</dt>
            <dd className="min-w-0 font-medium break-words">{r.value}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

/**
 * Settings > About: the version and build of the server and of this page (with Reload when the two web builds differ),
 * the state of the service worker, and a "Copy debug info" button that builds a plain-text block for a bug report,
 * shows it, and copies it. The block holds no username, address or path. Nothing on this screen contacts anything
 * outside Kipple.
 */
export function AboutSection() {
  const about = useAbout();
  const [client, setClient] = useState<ClientFacts | null>(null);
  const [text, setText] = useState<string | null>(null);
  const [copy, setCopy] = useState<CopyState>("idle");
  const area = useRef<HTMLTextAreaElement>(null);

  const sameBuildReinstalls = useStore(sameBuildReinstallsStore);
  // A new controller (another build taking over, or the same one installed again) changes the worker row: read it again.
  const [controllerChanges, setControllerChanges] = useState(0);
  useEffect(() => {
    const sw = navigator.serviceWorker;
    if (!sw) return;
    const changed = () => setControllerChanges((n) => n + 1);
    sw.addEventListener("controllerchange", changed);
    return () => sw.removeEventListener("controllerchange", changed);
  }, []);
  useEffect(() => {
    let live = true;
    void readClientFacts(BUNDLE, sameBuildReinstalls).then((c) => live && setClient(c));
    return () => {
      live = false;
    };
  }, [sameBuildReinstalls, controllerChanges]);

  if (about.isPending || !client) return <Skeleton rows={6} label="Loading" />;
  if (about.isError) {
    // What this browser knows still shows; the Reload comparison and the debug block need the server's answer.
    return (
      <>
        <Notice tone="error">{`Couldn't load the version details: ${errorMessage(about.error)}`}</Notice>
        <SettingAnchor id="about.version">
          <Rows rows={clientRows(client)} />
        </SettingAnchor>
        <KeyboardList />
      </>
    );
  }

  const a = about.data;
  const rows = aboutRows(a, client);

  async function copyDebug() {
    const block = debugText(a, client!);
    setText(block); // shown first, so there is something to copy by hand if the browser refuses
    try {
      await navigator.clipboard.writeText(block);
      setCopy("copied");
    } catch {
      setCopy("failed");
      requestAnimationFrame(() => area.current?.select());
    }
  }

  return (
    <>
      <SettingAnchor id="about.version">
        <div className="flex flex-col gap-5">
          <Rows rows={rows} />
          {serverRebuilt(a.web_build, client.bundleBuild) ? (
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <p>This page and the server have different web builds.</p>
              <Button variant="solid" onClick={() => void reloadForUpdate()}>Reload</Button>
            </div>
          ) : null}
        </div>
      </SettingAnchor>
      <div className="flex flex-wrap gap-2">
        <SettingAnchor id="about.copy-debug">
          <Button variant="solid" onClick={() => void copyDebug()}>Copy debug info</Button>
        </SettingAnchor>
        <SettingAnchor id="about.whats-new">
          <Button onClick={openWhatsNew}>
            What's new
          </Button>
        </SettingAnchor>
      </div>
      <p role="status" aria-live="polite" className="text-sm text-fg2">
        {copy === "copied" ? "Copied. Paste it into your bug report." : copy === "failed" ? "Your browser would not copy it. Select the text below and copy it." : ""}
      </p>
      {text !== null ? (
        <textarea
          ref={area}
          readOnly
          data-search-skip=""
          aria-label="Debug info"
          value={text}
          rows={Math.min(text.split("\n").length + 1, 22)}
          onFocus={(e) => e.currentTarget.select()}
          className="w-full rounded-lg border border-field bg-surface p-3 font-mono text-xs text-fg"
        />
      ) : null}
      <LegacyEnvNotice names={a.legacy_env} />
      <KeyboardList />
      <p className="text-sm text-fg2">
        Kipple never checks for updates and never contacts anyone about this screen. To see what a newer version is, look at its release notes.
      </p>
    </>
  );
}
