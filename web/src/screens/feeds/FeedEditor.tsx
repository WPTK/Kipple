import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ApiError, errorMessage, failed } from "@/api/client";
import { deleteFeed, invalidateFeeds, loadFeedDetail, patchFeed, useDeleteArticleCount, type FeedDetail } from "@/api/admin";
import { forgetFeedText, useBootstrap } from "@/api/queries";
import type { Feed, FeedTextMode } from "@/api/types";
import { sentence } from "./AddFeedDialog";
import { AUTO_READ_PRESETS, autoReadLabel } from "@/api/autoRead";
import { Button } from "@/ui/button";
import { AutoReadCatchUp } from "../AutoReadCatchUp";
import { FiltersLost } from "./FiltersLost";
import { ListOverrideFields, useListOverrideDraft } from "./ListOverrideFields";
import { Checkbox, Disclosure, Field, Modal, Notice, PasswordField, Skeleton, inputCls, phraseSelectCls } from "@/ui/kit";
import { FolderSelect } from "@/ui/FolderSelect";
import { Segmented } from "@/ui/segmented";
import { StarredChoice, deleteCopy } from "./BulkActions";
import { refreshNow } from "./feedMenu";
import { toast } from "@/shell/toasts";
import { everyLabel } from "@/lib/interval";
import { wantsLogin } from "@/lib/feedStatus";
import { focusFromScript } from "@/lib/lastInput";
import { fetchAfterSave } from "@/lib/refreshResult";
import { FeedReason } from "../FeedRepair";

const INTERVALS = [15, 30, 60, 120, 360, 720, 1440, 10080];
const RETENTIONS = [50, 100, 250, 500, 1000, 0];
const retentionLabel = (n: number) => (n === 0 ? "Unlimited" : `Newest ${n}`);
const TEXT_CHOICES: readonly { value: FeedTextMode; label: string }[] = [
  { value: "adapt", label: "Automatic" },
  { value: "web", label: "Web page" },
  { value: "feed", label: "Feed text" },
];

interface Form {
  title: string;
  url: string;
  folder: string;
  interval: string; // "" = default
  retention: string; // "" = default
  autoRead: string; // "" = follow the global setting, "0" = off, else days
  text: FeedTextMode;
  enabled: boolean;
  dedup: FeedDetail["dedup_mode"];
  userAgent: string;
  auth: string;
  clearAuth: boolean;
  ignoreCache: boolean;
  noHttp2: boolean;
  insecureTls: boolean;
  privateNet: boolean;
  /** With a new address: send both unsafe options as shown, so the server keeps them even on another site. */
  keepGrants: boolean;
}

const fromDetail = (d: FeedDetail): Form => ({
  title: d.custom_title ?? "",
  url: d.url,
  folder: d.folder_id,
  interval: d.interval_minutes == null ? "" : String(d.interval_minutes),
  retention: d.retention == null ? "" : String(d.retention),
  autoRead: d.auto_read_days == null ? "" : String(d.auto_read_days),
  // A server older than 1.8.1 names no choice: its on and off are the web page and the feed's text.
  text: d.fulltext_mode ?? (d.fulltext ? "web" : "feed"),
  // A gone feed (the site answered 410) is off for its address, not paused by choice: its form does not show it paused.
  enabled: d.enabled || d.disabled_reason === "gone",
  dedup: d.dedup_mode,
  userAgent: d.user_agent ?? "",
  auth: "",
  clearAuth: false,
  ignoreCache: d.ignore_http_cache,
  noHttp2: d.disable_http2,
  insecureTls: d.allow_insecure_tls,
  privateNet: d.allow_private_net,
  keepGrants: false,
});

/** Only what changed, in the shape PATCH /api/feeds/{id} takes. */
export function diffForm(d: FeedDetail, f: Form): Record<string, unknown> {
  const o = fromDetail(d);
  const out: Record<string, unknown> = {};
  if (f.title.trim() !== o.title) out.custom_title = f.title.trim() === "" ? null : f.title.trim();
  if (f.url.trim() !== o.url) out.url = f.url.trim();
  if (f.folder !== o.folder) out.folder_id = f.folder;
  if (f.interval !== o.interval) out.interval_minutes = f.interval === "" ? null : Number(f.interval);
  if (f.retention !== o.retention) out.retention = f.retention === "" ? null : Number(f.retention);
  if (f.autoRead !== o.autoRead) out.auto_read_days = f.autoRead === "" ? null : Number(f.autoRead);
  // A server older than 1.8.1 refuses a key it does not know and has only the on/off flag.
  if (f.text !== o.text) Object.assign(out, d.fulltext_mode ? { fulltext_mode: f.text } : { fulltext: f.text === "web" });
  if (f.enabled !== o.enabled) out.enabled = f.enabled;
  if (f.dedup !== o.dedup) out.dedup_mode = f.dedup;
  if (f.userAgent.trim() !== o.userAgent) out.user_agent = f.userAgent.trim() === "" ? null : f.userAgent.trim();
  if (f.clearAuth) out.http_auth = null;
  else if (f.auth.trim() !== "") out.http_auth = f.auth.trim();
  if (f.ignoreCache !== o.ignoreCache) out.ignore_http_cache = f.ignoreCache;
  if (f.noHttp2 !== o.noHttp2) out.disable_http2 = f.noHttp2;
  // The server keeps the unsafe options on a move within the feed's site and clears the ones it is not sent on
  // a move to another site. "Keep for the new address" sends both as shown, so they stay wherever it points.
  const resend = "url" in out && f.keepGrants;
  if (resend || f.insecureTls !== o.insecureTls) out.allow_insecure_tls = f.insecureTls;
  if (resend || f.privateNet !== o.privateNet) out.allow_private_net = f.privateNet;
  return out;
}

/** What the unsafe options on for this feed allow, for the new-address notice. */
export function grantNotice(f: Pick<Form, "privateNet" | "insecureTls">): string {
  const what = [f.privateNet ? "reach addresses on your own network" : "", f.insecureTls ? "accept an invalid security certificate" : ""].filter(Boolean).join(" and ");
  return `This feed can ${what}. If the new address is on another site, that is turned off unless you keep it.`;
}

/** Whether a save turned off an unsafe option the form still showed on (a new address on another site). */
export function grantsDropped(f: Pick<Form, "privateNet" | "insecureTls">, saved: Pick<FeedDetail, "allow_private_net" | "allow_insecure_tls">): boolean {
  return (f.privateNet && !saved.allow_private_net) || (f.insecureTls && !saved.allow_insecure_tls);
}

/** The confirmation after a new address, saying what the server dropped: the unsafe options (another site) or the saved login (another host, or no https). */
export function savedAddressMessage(
  before: Pick<FeedDetail, "has_http_auth">,
  held: Pick<Form, "privateNet" | "insecureTls">,
  saved: Pick<FeedDetail, "enabled" | "allow_private_net" | "allow_insecure_tls" | "has_http_auth">,
): string {
  const login = before.has_http_auth && !saved.has_http_auth;
  const lost = [grantsDropped(held, saved) ? "its unsafe options were turned off" : "", login ? "its saved login was removed" : ""].filter(Boolean);
  const where = login ? "another site or host, or has no secure connection" : "another site";
  return ["Feed address updated.", lost.length ? `It is on ${where}, so ${lost.join(" and ")}.` : "", fetchAfterSave(saved)].filter(Boolean).join(" ");
}

/** The preset numbers, plus the feed's own stored value when it is not one of them, in ascending order. */
function withCustom(presets: readonly number[], custom: string): number[] {
  const n = Number(custom);
  return custom && !presets.includes(n) ? [...presets, n].sort((x, y) => x - y) : [...presets];
}

/** The field a failed save is about; "form" for none of them. */
type ErrorField = "title" | "url" | "userAgent" | "auth" | "form";
const FIELD_OF: Record<string, ErrorField | undefined> = { custom_title: "title", url: "url", user_agent: "userAgent", http_auth: "auth" };

/** Turn a failed save into a message next to the field it belongs to. */
function saveError(e: unknown): { field: ErrorField; message: string } {
  if (e instanceof ApiError) {
    const msg = typeof e.body?.message === "string" ? e.body.message : "";
    if (e.code === "invalid_url") return { field: "url", message: msg ? sentence(msg) : "That address isn't a valid feed URL." };
    if (e.code === "url_exists") return { field: "url", message: msg ? sentence(msg) : "Another feed already uses that address." };
    // A page address: it links no feed, several (the message lists them), or one at a private address (it says which box to tick).
    if ((e.code === "no_feed" || e.code === "several_feeds" || e.code === "private_address") && msg) return { field: "url", message: msg };
    if (e.code === "archive_feed") return { field: "form", message: "The archive feed can't be edited." };
    if (e.status === 400 && msg) return { field: FIELD_OF[String(e.body?.field)] ?? "form", message: sentence(msg) };
  }
  return { field: "form", message: errorMessage(e) };
}

/** A titled group of fields in the editor. */
function Group({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section aria-label={title} className="flex flex-col gap-4">
      <h3 className="border-b border-line pb-1 text-xs font-semibold tracking-wide text-fg2 uppercase">{title}</h3>
      {children}
    </section>
  );
}

/** What a setting that follows Settings says it is following, e.g. "Same as Settings (every 30 minutes)". */
const sameAsSettings = (value: string) => `Same as Settings (${value})`;

export function FeedEditor({ feed, onClose, focusAddress }: { feed: Feed; onClose: () => void; /** Open with the address field focused: the way to repair a feed that can't be fetched, unless what it wants is a login. */ focusAddress?: boolean }) {
  const qc = useQueryClient();
  const boot = useBootstrap();
  const q = useQuery({ queryKey: ["feed", feed.id], queryFn: () => loadFeedDetail(feed), staleTime: 0, gcTime: 0, retry: false });
  const lists = useListOverrideDraft("feed", feed.id);
  const [edits, setEdits] = useState<Partial<Form>>({});
  const [err, setErr] = useState<{ field: ErrorField; message: string } | null>(null);
  const [advanced, setAdvanced] = useState(false);
  const form = useRef<HTMLDivElement>(null);
  // A long form: the field the save was refused for comes into view, with its message.
  useLayoutEffect(() => {
    if (!err) return;
    focusFromScript(form.current?.querySelector<HTMLElement>('[aria-invalid="true"]'));
    form.current?.querySelector('[role="alert"]')?.scrollIntoView({ block: "nearest" });
  }, [err]);
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [alsoStarred, setAlsoStarred] = useState(false);
  const articles = useDeleteArticleCount([feed.id], confirmDelete) ?? null;
  const copy = deleteCopy(1, feed.starred_count, alsoStarred, articles);
  const f: Form | null = q.data ? { ...fromDetail(q.data), ...edits } : null;

  const patch = useMemo(() => (q.data ? diffForm(q.data, { ...fromDetail(q.data), ...edits }) : {}), [q.data, edits]);
  const set = <K extends keyof Form>(k: K, v: Form[K]) => {
    setEdits((cur) => ({ ...cur, [k]: v }));
    // The message under a field is about what was sent in it; the one above the form is about any of them.
    setErr((e) => (e && (e.field === "form" || e.field === (k === "clearAuth" ? "auth" : k)) ? null : e));
  };
  const changedUrl = q.data && f && f.url.trim() !== q.data.url;
  // The unsafe options the feed has now and the form still keeps on: what a new address could lose. One
  // ticked in this edit is sent anyway (it changed), so it needs no notice.
  const heldGrants = { privateNet: !!(q.data?.allow_private_net && f?.privateNet), insecureTls: !!(q.data?.allow_insecure_tls && f?.insecureTls) };

  const nothingToSave = busy || !f || (Object.keys(patch).length === 0 && !lists.dirty);
  const save = async () => {
    if (!q.data || nothingToSave) return;
    if (Object.keys(patch).length === 0) {
      lists.apply();
      return onClose();
    }
    setBusy(true);
    setErr(null);
    try {
      const saved = await patchFeed(feed.id, patch);
      lists.apply();
      invalidateFeeds(qc);
      if ("fulltext_mode" in patch || "fulltext" in patch) forgetFeedText(qc, feed.id);
      // A login this edit replaced or removed itself is not news.
      const loginBefore = { has_http_auth: q.data.has_http_auth && !("http_auth" in patch) };
      toast(changedUrl ? savedAddressMessage(loginBefore, heldGrants, saved) : patch.http_auth ? `Login saved. ${fetchAfterSave(saved)}` : "Feed saved");
      onClose();
    } catch (e) {
      const problem = saveError(e);
      if (problem.field === "userAgent" || problem.field === "auth") setAdvanced(true);
      setErr(problem);
    } finally {
      setBusy(false);
    }
  };

  const refresh = async () => {
    setBusy(true);
    await refreshNow(qc, feed);
    setBusy(false);
  };

  const remove = async () => {
    setBusy(true);
    try {
      await deleteFeed(feed.id, alsoStarred);
      invalidateFeeds(qc);
      void qc.invalidateQueries({ queryKey: ["items"] });
      toast(`Deleted ${feed.title}`);
      setConfirmDelete(false);
      onClose();
    } catch (e) {
      toast(failed("delete this feed", e), "error");
      setBusy(false);
    }
  };

  const fulltextAll = boot.data?.settings?.["fetch.fulltext_all"] === true;
  // What "Same as Settings" follows, so each choice names its real value.
  const st = boot.data?.settings;
  const defaults = { interval: Number(st?.["refresh.interval_minutes"] ?? 30), retention: Number(st?.["retention.default"] ?? 250), autoRead: Number(st?.["library.auto_read_days"] ?? 0) };

  if (confirmDelete) {
    return (
      <Modal
        open
        onOpenChange={(o) => !o && setConfirmDelete(false)}
        title={`Delete ${feed.title}?`}
        description={copy.consequence}
        footer={
          <>
            <Button onClick={() => setConfirmDelete(false)}>Cancel</Button>
            <Button variant="danger" disabled={busy} onClick={() => void remove()}>
              {copy.button}
            </Button>
          </>
        }
      >
        {feed.starred_count > 0 ? (
          <StarredChoice count={1} starred={feed.starred_count} alsoStarred={alsoStarred} onAlsoStarred={setAlsoStarred} />
        ) : (
          <p className="text-sm text-fg2">{copy.noStarred}</p>
        )}
        <FiltersLost feeds={[feed.id]} />
      </Modal>
    );
  }

  return (
    <Modal
      open
      onOpenChange={(o) => !o && onClose()}
      title="Edit feed"
      description={feed.title}
      onSubmit={() => void save()}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="solid" type="submit" disabled={nothingToSave}>
            Save
          </Button>
        </>
      }
    >
      {q.isPending ? <Skeleton rows={4} label="Loading feed settings" /> : null}
      {q.isError ? <Notice tone="error">Couldn't load this feed's settings. {errorMessage(q.error)}</Notice> : null}
      {f && q.data ? (
        <div ref={form} className="contents">
          {err?.field === "form" ? <Notice tone="error">{err.message}</Notice> : null}
          {feed.last_error ? <FeedReason feed={feed} /> : null}
          <Group title="Basics">
            <Field label="Title" help="Empty uses the feed's own title." error={err?.field === "title" ? err.message : null}>
              {(a) => <input {...a} type="text" value={f.title} placeholder={q.data.own_title} onChange={(e) => set("title", e.target.value)} className={inputCls} />}
            </Field>
            <Field
              label="Feed address"
              help={q.data.url_original && q.data.url_original !== q.data.url ? `Originally ${q.data.url_original}. Articles you already have are kept.` : "Articles you already have are kept."}
              error={err?.field === "url" ? err.message : null}
            >
              {/* WebKit scrolls a focused field only as far as its text cursor, which leaves the field cut off on a low screen. */}
              {(a) => (
                <input {...a} type="url" inputMode="url" autoCapitalize="none" spellCheck={false} autoFocus={focusAddress && !wantsLogin(feed)} onFocus={(e) => e.currentTarget.scrollIntoView({ block: "nearest" })} value={f.url} onChange={(e) => set("url", e.target.value)} className={`${inputCls} scroll-my-2`} />
              )}
            </Field>
            {changedUrl && (heldGrants.privateNet || heldGrants.insecureTls) ? (
              <>
                <Notice tone="warn">{grantNotice(heldGrants)}</Notice>
                <Checkbox
                  label="Keep for the new address"
                  help="Only for an address you trust, such as another server in your home."
                  checked={f.keepGrants}
                  onChange={(v) => set("keepGrants", v)}
                />
              </>
            ) : null}
            <Field label="Folder">{(a) => <FolderSelect {...a} value={f.folder} onChange={(id) => set("folder", id)} />}</Field>
          </Group>
          <Group title="This feed's schedule">
            <Field label="Check for new articles">
              {(a) => (
                <select {...a} value={f.interval} onChange={(e) => set("interval", e.target.value)} className={phraseSelectCls}>
                  <option value="">{sameAsSettings(everyLabel(defaults.interval).toLowerCase())}</option>
                  {withCustom(INTERVALS, f.interval).map((m) => (
                    <option key={m} value={m}>
                      {everyLabel(m)}
                    </option>
                  ))}
                </select>
              )}
            </Field>
            <Field label="Articles to keep" help="Starred articles are always kept.">
              {(a) => (
                <select {...a} value={f.retention} onChange={(e) => set("retention", e.target.value)} className={phraseSelectCls}>
                  <option value="">{sameAsSettings(retentionLabel(defaults.retention).toLowerCase())}</option>
                  {RETENTIONS.map((n) => (
                    <option key={n} value={n}>
                      {retentionLabel(n)}
                    </option>
                  ))}
                </select>
              )}
            </Field>
            <Field
              label="Mark as read after"
              help="Starred and muted articles are never touched. Changing this marks nothing at once."
            >
              {(a) => (
                <select {...a} value={f.autoRead} onChange={(e) => set("autoRead", e.target.value)} className={phraseSelectCls}>
                  <option value="">{sameAsSettings(autoReadLabel(defaults.autoRead).toLowerCase())}</option>
                  {withCustom(AUTO_READ_PRESETS, f.autoRead).map((n) => (
                    <option key={n} value={n}>
                      {n === 0 ? "Off for this feed" : autoReadLabel(n)}
                    </option>
                  ))}
                </select>
              )}
            </Field>
            <AutoReadCatchUp
              feedId={feed.id}
              limit={Number(f.autoRead === "" ? defaults.autoRead : f.autoRead)}
              days={f.autoRead !== fromDetail(q.data).autoRead && f.autoRead !== "" ? Number(f.autoRead) : undefined}
              blockedReason={f.autoRead === "" && q.data.auto_read_days != null ? "Save this change to preview it." : undefined}
              runBlocked={f.autoRead !== fromDetail(q.data).autoRead ? "Save the feed, then open it again to mark these now." : undefined}
            />
            <Segmented
              legend="Full text"
              hint={
                !q.data.fulltext_mode
                  ? undefined
                  : fulltextAll
                    ? 'Automatic follows "Fetch the full article for every feed" in Settings > Sync & Feeds, which is on.'
                    : "Automatic opens an article on its web page when the feed sends only the start of it."
              }
              value={f.text}
              // A server older than 1.8.1 stores only on and off.
              options={q.data.fulltext_mode ? TEXT_CHOICES : TEXT_CHOICES.filter((c) => c.value !== "adapt")}
              onChange={(v) => set("text", v)}
            />
            <Checkbox label="Pause this feed" help="Stops checking until you resume it. Its articles stay." checked={!f.enabled} onChange={(v) => set("enabled", !v)} />
          </Group>
          <Group title="On this device">
            <ListOverrideFields kind="feed" id={feed.id} draft={lists} />
          </Group>

          <Disclosure label="Advanced" open={advanced} onOpenChange={setAdvanced}>
            <Field label="Duplicate detection">
              {(a) => (
                <select {...a} value={f.dedup} onChange={(e) => set("dedup", e.target.value as Form["dedup"])} className={inputCls}>
                  <option value="auto">Automatic</option>
                  <option value="link">Same link</option>
                  <option value="link_title">Same link and title</option>
                </select>
              )}
            </Field>
            {q.data.rekey_pending ? <Notice>Duplicate detection is being re-applied to this feed.</Notice> : null}
            <Field label="User agent" help="Only for feeds that refuse to load. Leave empty for the default." error={err?.field === "userAgent" ? err.message : null}>
              {(a) => <input {...a} type="text" value={f.userAgent} onChange={(e) => set("userAgent", e.target.value)} className={inputCls} />}
            </Field>
            <PasswordField
              label="Login for this feed"
              help={q.data.has_http_auth ? "A login is saved. Type a new one as user:password to replace it." : "Only for private feeds. Type it as user:password."}
              error={err?.field === "auth" ? err.message : null}
              autoComplete="off"
              value={f.auth}
              disabled={f.clearAuth}
              placeholder={q.data?.has_http_auth ? "Saved" : ""}
              onChange={(v) => set("auth", v)}
            />
            {q.data.has_http_auth ? <Checkbox label="Remove the saved login" checked={f.clearAuth} onChange={(v) => set("clearAuth", v)} /> : null}
            <Checkbox label="Ignore HTTP caching" help="Download the whole feed every time, even when the site says nothing changed." checked={f.ignoreCache} onChange={(v) => set("ignoreCache", v)} />
            <Checkbox label="Don't use HTTP/2" help="Try this if a feed fails with connection or stream errors." checked={f.noHttp2} onChange={(v) => set("noHttp2", v)} />
          </Disclosure>

          <Disclosure label="Unsafe options" tone="warn">
            <Notice tone="warn">These weaken protections that keep Kipple safe. Tick them only for a feed you trust.</Notice>
            <Checkbox
              label="Allow an invalid security certificate"
              help="The connection is still encrypted, but Kipple can't tell whether it is talking to the real site."
              checked={f.insecureTls}
              onChange={(v) => set("insecureTls", v)}
            />
            <Checkbox
              label="Allow addresses on my own network"
              help="Lets this feed point at a private or local address, such as a server in your home. Other feeds can't."
              checked={f.privateNet}
              onChange={(v) => set("privateNet", v)}
            />
          </Disclosure>

          <div className="flex flex-wrap gap-2">
            {q.data.enabled ? (
              <Button disabled={busy} onClick={() => void refresh()}>
                Refresh now
              </Button>
            ) : null}
            <Button variant="danger" disabled={busy} onClick={() => setConfirmDelete(true)}>
              Delete feed
            </Button>
          </div>
        </div>
      ) : null}
    </Modal>
  );
}
