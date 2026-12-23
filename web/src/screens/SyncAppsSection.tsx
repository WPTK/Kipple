import { Fragment, useRef, useState, type ReactNode } from "react";
import { generateApiPassword, useSettings } from "@/api/admin";
import { useBootstrap } from "@/api/queries";
import { useErrorAbout } from "@/lib/useErrorAbout";
import { announce, toast } from "@/shell/toasts";
import { Button } from "@/ui/button";
import { Modal, Notice, PasswordField } from "@/ui/kit";
import { accountError } from "./AccountSection";
import { SettingAnchor } from "./settingsIndex/anchor";

/** The path a Google Reader compatible app is pointed at. */
const SYNC_PATH = "/api/greader.php";

/** A long address with a break allowed after each slash and dot, so it wraps between parts and not in the middle of one. */
function breakable(value: string): ReactNode {
  return value.split(/(?<=[/.])/).map((part, i) => (
    <Fragment key={i}>
      {i > 0 ? <wbr /> : null}
      {part}
    </Fragment>
  ));
}

/** One value for a sync app's form, with the button that copies it. */
function CopyRow({ label, value }: { label: string; value: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      announce(`${label} copied`);
    } catch {
      setCopied(false);
      toast(`Couldn't copy. Select the ${label.toLowerCase()} and copy it by hand.`, "error");
    }
  };
  return (
    <div className="flex flex-col gap-1">
      <span className="text-sm font-semibold">{label}</span>
      <div className="flex items-center gap-2">
        <code data-testid={`sync-${label.toLowerCase()}`} className="min-w-0 flex-1 rounded-lg border border-line bg-surface px-3 py-2 font-mono text-sm break-words select-all">
          {breakable(value)}
        </code>
        <Button aria-label={`${copied ? "Copied" : "Copy"} ${label.toLowerCase()}`} onClick={() => void copy()}>
          {copied ? "Copied" : "Copy"}
        </Button>
      </div>
    </div>
  );
}

/** Makes a new app password, shown once with a Copy button. Asks for the web password first when the account has one. */
function AppPasswordDialog({ hasPassword, onClose }: { hasPassword: boolean; onClose: () => void }) {
  const [cur, setCur] = useState("");
  const [pw, setPw] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useErrorAbout([cur]);
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  const shown = useRef<HTMLElement>(null);
  const generate = async () => {
    setBusy(true);
    setError(null);
    try {
      setPw((await generateApiPassword(cur)).api_password);
    } catch (e) {
      setError(accountError(e));
    } finally {
      setBusy(false);
    }
  };
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(pw ?? "");
      setCopied(true);
      setCopyFailed(false);
      announce("App password copied");
    } catch {
      // Said beside the password, which is on screen this once, with the password selected.
      setCopied(false);
      setCopyFailed(true);
      if (shown.current) document.getSelection()?.selectAllChildren(shown.current);
    }
  };
  return (
    <Modal
      open
      onOpenChange={(o) => !o && onClose()}
      title={pw ? "Your new app password" : "Generate a new app password"}
      description={pw ? "Copy it now. Kipple can't show it again." : "Your sync apps are signed out until you enter the new one."}
      onSubmit={pw ? undefined : () => void generate()}
      footer={
        pw ? (
          <Button variant="solid" onClick={onClose}>
            Done
          </Button>
        ) : (
          <>
            <Button onClick={onClose}>Cancel</Button>
            <Button type="submit" variant="solid" disabled={(hasPassword && !cur) || busy}>
              Generate
            </Button>
          </>
        )
      }
    >
      {error ? <Notice tone="error">{error}</Notice> : null}
      {pw ? (
        <>
          <div className="flex items-center gap-2">
            <code ref={shown} data-testid="api-password" className="min-w-0 flex-1 rounded-lg border border-line bg-surface px-3 py-2 font-mono text-sm break-all select-all">
              {pw}
            </code>
            <Button onClick={() => void copy()}>{copied ? "Copied" : "Copy"}</Button>
          </div>
          {copyFailed ? <Notice tone="error">Couldn't copy. Copy the password above by hand before you close this.</Notice> : null}
        </>
      ) : hasPassword ? (
        <PasswordField label="Your web password" help="Kipple asks for it before making a new app password." autoComplete="current-password" value={cur} onChange={setCur} />
      ) : null}
    </Modal>
  );
}

/**
 * Settings, Account: what a sync app needs, always on screen. The address is the public address when one is set (an app
 * on another device cannot use the one this browser happens to be on), else this page's own.
 */
export function SyncAppsSection({ hasPassword }: { hasPassword: boolean }) {
  const boot = useBootstrap();
  const settings = useSettings();
  const [open, setOpen] = useState(false);
  const publicUrl = settings.data?.settings.find((s) => s.key === "server.public_url")?.value;
  const base = typeof publicUrl === "string" && publicUrl.trim() !== "" ? publicUrl.trim().replace(/\/+$/, "") : window.location.origin;
  return (
    <div className="flex flex-col gap-4">
      <p className="text-sm text-fg2">In a sync app, add a Google Reader compatible account with this address and username, and an app password.</p>
      <SettingAnchor id="account.sync-address">
        <CopyRow label="Address" value={`${base}${SYNC_PATH}`} />
      </SettingAnchor>
      <SettingAnchor id="account.sync-username">
        <CopyRow label="Username" value={boot.data?.user.username ?? ""} />
      </SettingAnchor>
      <SettingAnchor id="account.app-password">
        <Button onClick={() => setOpen(true)}>Generate new app password</Button>
        <p className="mt-1 text-xs text-fg2">A new app password signs your sync apps out until you enter it.</p>
      </SettingAnchor>
      {open ? <AppPasswordDialog hasPassword={hasPassword} onClose={() => setOpen(false)} /> : null}
    </div>
  );
}
