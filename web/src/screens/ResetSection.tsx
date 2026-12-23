import { useState } from "react";
import { resetKipple } from "@/api/admin";
import { wipeOfflineData } from "@/lib/offline";
import { useErrorAbout } from "@/lib/useErrorAbout";
import { UNCLAIMED_NOTICE } from "@/setup/RestoreWaiting";
import { openRestoreAfterReset, resetting } from "@/setup/session";
import { Button } from "@/ui/button";
import { Field, Modal, Notice, PasswordField, inputCls } from "@/ui/kit";
import { accountError } from "./AccountSection";
import { SettingAnchor } from "./settingsIndex/anchor";

/** The phrase that confirms a reset (the server compares it without regard to case or surrounding spaces). */
const RESET_PHRASE = "reset kipple";

/** What the dialog is for: erasing and starting over, or erasing to restore a backup. Both end in the same setup screens. */
type Purpose = "reset" | "restore";

const TITLES: Record<Purpose, string> = { reset: "Reset Kipple and start over", restore: "Restore from a backup" };

function ResetDialog({ purpose, hasPassword, onClose }: { purpose: Purpose; hasPassword: boolean; onClose: () => void }) {
  const [password, setPassword] = useState("");
  const [phrase, setPhrase] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useErrorAbout([password, phrase]);
  const ready = phrase.trim().toLowerCase() === RESET_PHRASE && (!hasPassword || password !== "");
  const restoring = purpose === "restore";

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await resetKipple({ password, phrase: phrase.trim() });
      // The erased library's offline copies must not outlive it in this browser.
      await wipeOfflineData().catch(() => undefined);
      if (restoring) openRestoreAfterReset();
      resetting.set(restoring ? { estimateSeconds: r.estimate_seconds, restoring } : { estimateSeconds: r.estimate_seconds });
    } catch (e) {
      setError(accountError(e));
      setBusy(false);
    }
  };

  return (
    <Modal
      open
      onOpenChange={(o) => !o && !busy && onClose()}
      title={TITLES[purpose]}
      description={
        restoring
          ? "A backup takes the place of everything in this Kipple: feeds, folders, reading history, settings and your account. Kipple erases your current library first and keeps a safety copy on the server, then asks you to choose the backup file."
          : "This erases all your feeds, folders, reading history, settings and your account, and returns Kipple to setup, where you create a new account or restore a backup."
      }
      onSubmit={() => void submit()}
      footer={
        <>
          <Button disabled={busy} onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" variant="danger" disabled={!ready || busy}>
            {restoring ? "Erase and choose a backup" : "Erase and start over"}
          </Button>
        </>
      }
    >
      {error ? <Notice tone="error">{error}</Notice> : null}
      <p className="text-sm text-fg2">
        Kipple keeps a safety copy of your library on the server. Export a backup first if you want one you can keep elsewhere. Your address and sign-in protection settings are kept.
      </p>
      <Notice tone="warn">{UNCLAIMED_NOTICE}</Notice>
      {hasPassword ? (
        <PasswordField label="Your web password" autoComplete="current-password" value={password} onChange={setPassword} />
      ) : null}
      <Field label={`Type "${RESET_PHRASE}" to confirm`}>
        {(a) => <input {...a} type="text" autoComplete="off" autoCapitalize="none" spellCheck={false} value={phrase} onChange={(e) => setPhrase(e.target.value)} className={inputCls} />}
      </Field>
    </Modal>
  );
}

/** Opens a ResetDialog. */
function useResetDialog(purpose: Purpose, hasPassword: boolean) {
  const [open, setOpen] = useState(false);
  return {
    start: () => setOpen(true),
    dialog: open ? <ResetDialog purpose={purpose} hasPassword={hasPassword} onClose={() => setOpen(false)} /> : null,
  };
}

/** Settings, Backup and data: restoring a backup. Kipple restores only while it is in setup, so this first erases the library (a safety copy is kept). */
export function RestoreRow({ hasPassword }: { hasPassword: boolean }) {
  const r = useResetDialog("restore", hasPassword);
  return (
    <SettingAnchor id="account.restore-backup">
      <Button onClick={r.start}>Restore from a backup</Button>
      <p className="mt-1 text-xs text-fg2">Replaces everything here with a backup file.</p>
      {r.dialog}
    </SettingAnchor>
  );
}

/** Settings, Backup and data: the danger block that returns Kipple to setup. */
export function ResetSection({ hasPassword }: { hasPassword: boolean }) {
  const r = useResetDialog("reset", hasPassword);
  return (
    <SettingAnchor id="account.reset">
    <section aria-labelledby="reset-heading" className="mt-2 flex flex-col gap-2 rounded-xl border border-danger px-4 py-3">
      <h3 id="reset-heading" className="text-sm font-semibold text-danger">
        Danger zone
      </h3>
      <p className="text-xs text-fg2">Erases your feeds, folders, history, settings and account, and starts over in setup. A safety copy is kept.</p>
      <Button variant="danger" className="self-start" onClick={r.start}>
        Reset Kipple and start over
      </Button>
      {r.dialog}
    </section>
    </SettingAnchor>
  );
}
