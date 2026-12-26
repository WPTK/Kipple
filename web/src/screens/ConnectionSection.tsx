import { useId, useLayoutEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { settingsIssues, useSettings, usePatchSettings, type SettingMeta } from "@/api/admin";
import { ApiError, errorMessage } from "@/api/client";
import { useBootstrap } from "@/api/queries";
import { handFocusOn } from "@/lib/handFocusOn";
import { focusFromScript } from "@/lib/lastInput";
import { useErrorAbout } from "@/lib/useErrorAbout";
import { accountError } from "./AccountSection";
import { keys } from "@/api/queries";
import { SavedMark, useSavedMark } from "./settingUi";
import { Button } from "@/ui/button";
import { HelpText } from "./settingUi";
import { Disclosure, Field, Notice, PasswordField, Skeleton, inputCls } from "@/ui/kit";
import { SettingAnchor, useFindId } from "./settingsIndex/anchor";
import { CONNECTION_KEYS } from "./settingsIndex/server";

interface AccessValue {
  team_domain?: string;
  aud?: string;
}

/** A typed list (one entry per line, or separated by commas or spaces) as the list the server takes. */
export function parseList(text: string): string[] {
  return text
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter((s) => s !== "");
}

/** What the server's access_in_use refusal means for the person. */
const ACCESS_IN_USE =
  "This account has no web password and signs in through Cloudflare Access. Set a web password first (Settings, Account & Devices, Sign-in), then change or turn off Access.";

/** What the server's password_required refusal means for the person. */
const PASSWORD_REQUIRED =
  "Set a web password first (Settings, Account & Devices, Sign-in). Without one, Kipple refuses requests through a proxy or tunnel, and anyone who can reach this address could change this setting.";

/**
 * Whether a write to the trusted proxies or Cloudflare Access must carry the web password: an account with one. Without
 * one, the server takes the Cloudflare Access sign-in as the proof, and in open mode it only lets them be emptied.
 */
function useNeedsPassword(): boolean {
  const user = useBootstrap().data?.user;
  return user?.password_set === true && user.auth_mode !== "open";
}

/**
 * The web password a guarded write asks for. Its form keeps it as long as it holds something: the settings show a new value
 * before the server has taken it, and a password that is refused must still be there to correct. When it goes and Enter in
 * it is what saved, the focus it holds goes to the form's own first field, not to the page.
 */
function CurrentPassword({ what, value, onChange }: { what: string; value: string; onChange: (v: string) => void }) {
  const input = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => {
    const el = input.current;
    return () => {
      if (el && el === document.activeElement) focusFromScript(el.form?.querySelector<HTMLElement>("input, textarea"));
    };
  }, []);
  return (
    <PasswordField inputRef={input} label={`Your web password, to save ${what}`} help="Kipple asks for it before it changes who may sign in or name a visitor's address." autoComplete="current-password" value={value} onChange={onChange} />
  );
}

const listText = (v: unknown): string => (Array.isArray(v) ? v.map(String).join("\n") : "");

/**
 * Saves one setting and reports the server's answer: the message of its issue for a refused value, or the error's
 * own message (such as access_in_use) for anything else. `about` is what the form's fields hold (see useErrorAbout).
 */
function useSaveSetting(meta: SettingMeta, about: readonly unknown[]) {
  const patch = usePatchSettings();
  const qc = useQueryClient();
  const [error, setError] = useErrorAbout(about);
  const mark = useSavedMark();
  const save = async (value: unknown, current?: string): Promise<boolean> => {
    setError(null);
    mark.hide();
    try {
      await patch.mutateAsync(current === undefined ? { [meta.key]: value } : { [meta.key]: value, current });
      mark.flash();
      // Whether Access validation is on is part of the account summary (Settings, Account).
      if (meta.key === CONNECTION_KEYS.access) void qc.invalidateQueries({ queryKey: keys.me });
      return true;
    } catch (e) {
      const bad = settingsIssues(e)?.issues.find((i) => i.key === meta.key);
      if (bad) setError(bad.message);
      else if (e instanceof ApiError && e.code === "access_in_use") setError(ACCESS_IN_USE);
      else if (e instanceof ApiError && e.code === "password_required") setError(PASSWORD_REQUIRED);
      else setError(accountError(e));
      return false;
    }
  };
  return { save, error, busy: patch.isPending, saved: mark.saved };
}

/** The public URL: one address, saved with its own button. */
function PublicUrlField({ meta }: { meta: SettingMeta }) {
  const saved = typeof meta.value === "string" ? meta.value : "";
  const [typed, setTyped] = useState<string | null>(null);
  const { save, error, busy, saved: justSaved } = useSaveSetting(meta, [typed]);
  const draft = typed ?? saved;
  const changed = draft.trim() !== saved;
  const submit = async () => {
    if (await save(draft.trim())) setTyped(null);
  };
  return (
    <form
      className="flex flex-col gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        if (changed) void submit();
      }}
    >
      <Field label={meta.label} help={<HelpText text={meta.description} label={meta.label} />} error={error}>
        {(a) => (
          <input
            {...a}
            type="text"
            inputMode="url"
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
            placeholder="https://rss.example.com"
            value={draft}
            onChange={(e) => setTyped(e.target.value)}
            className={inputCls}
          />
        )}
      </Field>
      <div className="flex flex-wrap gap-2">
        <Button type="submit" aria-label={`${busy ? "Saving" : "Save"} ${meta.label}`} disabled={busy || !changed}>
          {busy ? "Saving" : "Save"}
        </Button>
        {changed ? (
          <Button ref={handFocusOn} type="button" variant="ghost" aria-label={`Revert ${meta.label}`} onClick={() => setTyped(null)}>
            Revert
          </Button>
        ) : null}
        <SavedMark show={justSaved} />
        {saved !== "" ? (
          <Button
            ref={handFocusOn}
            type="button"
            variant="ghost"
            aria-label={`Remove the ${meta.label.toLowerCase()}`}
            disabled={busy}
            onClick={() => {
              void save("").then((ok) => ok && setTyped(null));
            }}
          >
            Remove
          </Button>
        ) : null}
      </div>
    </form>
  );
}

/**
 * A list setting (allowed host names, trusted proxies): one entry per line. `guarded`: the write carries the web
 * password (the trusted proxies), asked for when the account has one.
 */
function ListField({ meta, placeholder, guarded = false }: { meta: SettingMeta; placeholder: string; guarded?: boolean }) {
  const saved = listText(meta.value);
  const [typed, setTyped] = useState<string | null>(null);
  const [current, setCurrent] = useState("");
  const { save, error, busy, saved: justSaved } = useSaveSetting(meta, [typed, current]);
  const askPassword = useNeedsPassword() && guarded;
  const draft = typed ?? saved;
  const changed = parseList(draft).join("\n") !== parseList(saved).join("\n");
  return (
    <form
      className="flex flex-col gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        void save(parseList(draft), askPassword ? current : undefined).then((ok) => {
          if (ok) {
            setTyped(null);
            setCurrent("");
          }
        });
      }}
    >
      <Field label={meta.label} help={<HelpText text={meta.description} label={meta.label} note="One per line." />} error={error}>
        {(a) => (
          <textarea
            {...a}
            rows={3}
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
            placeholder={placeholder}
            value={draft}
            onChange={(e) => setTyped(e.target.value)}
            className={`${inputCls} font-mono text-sm`}
          />
        )}
      </Field>
      {askPassword && (changed || current !== "") ? <CurrentPassword what={meta.label.toLowerCase()} value={current} onChange={setCurrent} /> : null}
      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" aria-label={`${busy ? "Saving" : "Save"} ${meta.label}`} disabled={busy || !changed || (askPassword && current === "")}>
          {busy ? "Saving" : "Save"}
        </Button>
        {changed ? (
          <Button
            ref={handFocusOn}
            variant="ghost"
            aria-label={`Revert ${meta.label}`}
            onClick={() => {
              setTyped(null);
              setCurrent("");
            }}
          >
            Revert
          </Button>
        ) : null}
        <SavedMark show={justSaved} />
      </div>
    </form>
  );
}

/** Cloudflare Access: the team domain and the audience tag, saved together (both or neither). */
function AccessField({ meta }: { meta: SettingMeta }) {
  const v = (meta.value ?? {}) as AccessValue;
  const saved = { team: v.team_domain ?? "", aud: v.aud ?? "" };
  const on = saved.team !== "" && saved.aud !== "";
  const [team, setTeam] = useState<string | null>(null);
  const [aud, setAud] = useState<string | null>(null);
  const [current, setCurrent] = useState("");
  const { save, error, busy, saved: justSaved } = useSaveSetting(meta, [team, aud, current]);
  const askPassword = useNeedsPassword();
  const errorId = useId();
  const teamDraft = team ?? saved.team;
  const audDraft = aud ?? saved.aud;
  const changed = teamDraft.trim() !== saved.team || audDraft.trim() !== saved.aud;
  const headingId = useId();
  const reset = (ok: boolean) => {
    if (ok) {
      setTeam(null);
      setAud(null);
      setCurrent("");
    }
  };
  const sendCurrent = askPassword ? current : undefined;
  /** The inputs point at the error notice too, so a screen reader says why the save failed. */
  const describe = (a: { "aria-describedby"?: string }) => ({
    "aria-describedby": [a["aria-describedby"], error ? errorId : ""].filter(Boolean).join(" ") || undefined,
    "aria-invalid": error ? true : undefined,
  });
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void save({ team_domain: teamDraft.trim(), aud: audDraft.trim() }, sendCurrent).then(reset);
      }}
    >
    <fieldset className="flex flex-col gap-3" aria-labelledby={headingId}>
      <legend id={headingId} className="text-sm font-semibold">
        {meta.label}
      </legend>
      <p className="text-xs text-fg2">
        <HelpText text={meta.description} label={meta.label} />
      </p>
      <p className="text-sm">
        {on ? (
          <>
            On: Kipple checks the Access token of <span className="font-mono break-all">{saved.team}</span>.
          </>
        ) : (
          "Off: Kipple does not check Access tokens."
        )}
      </p>
      {error ? (
        <div id={errorId}>
          <Notice tone="error">{error}</Notice>
        </div>
      ) : null}
      <Field label="Team domain">
        {(a) => (
          <input
            {...a}
            {...describe(a)}
            type="text"
            inputMode="url"
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
            placeholder="yourteam.cloudflareaccess.com"
            value={teamDraft}
            onChange={(e) => setTeam(e.target.value)}
            className={inputCls}
          />
        )}
      </Field>
      <Field label="Application audience (AUD) tag">
        {(a) => (
          <input
            {...a}
            {...describe(a)}
            type="text"
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
            value={audDraft}
            onChange={(e) => setAud(e.target.value)}
            className={`${inputCls} font-mono text-sm`}
          />
        )}
      </Field>
      {askPassword && (changed || on || current !== "") ? <CurrentPassword what={meta.label} value={current} onChange={setCurrent} /> : null}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" aria-label={`${busy ? "Saving" : "Save"} ${meta.label}`} disabled={busy || !changed || (askPassword && current === "")}>
          {busy ? "Saving" : "Save"}
        </Button>
        {changed ? (
          <Button ref={handFocusOn} variant="ghost" aria-label={`Revert ${meta.label}`} onClick={() => reset(true)}>
            Revert
          </Button>
        ) : null}
        <SavedMark show={justSaved} />
        {on ? (
          <Button ref={handFocusOn} variant="ghost" aria-label={`Turn off ${meta.label}`} disabled={busy || (askPassword && current === "")} onClick={() => void save({}, sendCurrent).then(reset)}>
            Turn off
          </Button>
        ) : null}
      </div>
    </fieldset>
    </form>
  );
}

/**
 * Settings, Advanced, "Address and access": the public URL, the allowed host names, the trusted proxies and
 * Cloudflare Access. Each saves on its own, and the server applies it at once.
 */
export function ConnectionSection() {
  const settings = useSettings();
  if (settings.isPending) return <Skeleton rows={3} label="Loading settings" />;
  if (!settings.data) {
    return (
      <Notice tone="error">
        Couldn't load your settings. {errorMessage(settings.error)}{" "}
        <Button variant="link" onClick={() => void settings.refetch()}>
          Try again
        </Button>
      </Notice>
    );
  }
  const all = settings.data.settings;
  const meta = (key: string) => all.find((s) => s.key === key);
  const url = meta(CONNECTION_KEYS.publicUrl);
  const hosts = meta(CONNECTION_KEYS.allowedHosts);
  const proxies = meta(CONNECTION_KEYS.trustedProxies);
  const access = meta(CONNECTION_KEYS.access);
  return (
    <div className="flex flex-col gap-6">
      <p className="text-sm text-fg2">Changes apply at once.</p>
      {url ? (
        <SettingAnchor id={`server.${url.key}`}>
          <PublicUrlField meta={url} />
        </SettingAnchor>
      ) : null}
      {hosts ? (
        <SettingAnchor id={`server.${hosts.key}`}>
          <ListField meta={hosts} placeholder="For example nas.local" />
        </SettingAnchor>
      ) : null}
      <ProxyDisclosure proxies={proxies} access={access} />
    </div>
  );
}

/**
 * The proxy and Cloudflare Access fields, folded away until one has a value. The fold is unmounted while closed, so a
 * search result that names one of them opens it first, and the anchor is there for the arrival.
 */
function ProxyDisclosure({ proxies, access }: { proxies?: SettingMeta; access?: SettingMeta }) {
  const find = useFindId();
  const named = find !== null && (find === `server.${proxies?.key}` || find === `server.${access?.key}`);
  const hasValue = [proxies, access].some((m) => m && m.value !== null && m.value !== undefined && JSON.stringify(m.value) !== "[]" && JSON.stringify(m.value) !== "{}");
  const [open, setOpen] = useState(hasValue || named);
  // A later result that names one of the fields opens it too (state adjusted during render).
  const [seen, setSeen] = useState(find);
  if (seen !== find) {
    setSeen(find);
    if (named) setOpen(true);
  }
  return (
    <Disclosure label="For servers behind a proxy" open={open} onOpenChange={setOpen}>
      {proxies ? (
        <SettingAnchor id={`server.${proxies.key}`}>
          <ListField meta={proxies} placeholder="For example 192.0.2.10" guarded />
        </SettingAnchor>
      ) : null}
      {access ? (
        <SettingAnchor id={`server.${access.key}`}>
          <AccessField meta={access} />
        </SettingAnchor>
      ) : null}
    </Disclosure>
  );
}
