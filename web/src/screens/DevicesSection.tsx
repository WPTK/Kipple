import { useId, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Monitor, Smartphone, Tablet } from "lucide-react";
import { ApiError, errorMessage } from "@/api/client";
import { describeUserAgent, deleteDevice, deviceKind, devicesKey, renameDevice, useDevices, type DeviceRow } from "@/api/devices";
import { clearListOverrides, useDevicePrefs } from "@/lib/devicePrefs";
import { copySettingsFrom, makeThisDeviceDefault, syncStore } from "@/lib/deviceSync";
import { handFocusOn } from "@/lib/handFocusOn";
import { useStore } from "@/lib/store";
import { whenLabel } from "@/lib/format";
import { announce, toast } from "@/shell/toasts";
import { SavedMark, useSavedMark } from "./settingUi";
import { Button } from "@/ui/button";
import { FieldError, Modal, Notice, inputCls } from "@/ui/kit";
import { SettingAnchor } from "./settingsIndex/anchor";

const KIND_ICON = { phone: Smartphone, tablet: Tablet, computer: Monitor };

const label = (d: DeviceRow): string => d.name || describeUserAgent(d.user_agent, d.client);
/** When a device was first used, to the minute, for telling apart devices that share a name and were last seen about the same time. */
const firstUsed = (d: DeviceRow): string =>
  new Date(d.created_at * 1000).toLocaleString(undefined, { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" });
/** What tells two devices of the same kind apart: that it is this one or when it was last seen (and, where another device has the same name, when it was first used). */
const detail = (d: DeviceRow, twin: boolean): string => `${d.current ? "this device" : `last seen ${whenLabel(d.last_seen_at).toLowerCase()}`}${twin ? `, first used ${firstUsed(d)}` : ""}`;
const tagged = (d: DeviceRow, twin: boolean): string => `${label(d)}, ${detail(d, twin)}`;
/** A device named in a confirmation, always with when it was last seen and first used, so the one being acted on is plain. */
const described = (d: DeviceRow): string => `${label(d)} (${detail(d, true)})`;

type Confirm = { kind: "copy"; from: DeviceRow } | { kind: "delete"; device: DeviceRow } | { kind: "default" } | { kind: "reset" } | { kind: "lists" };

function ThisDeviceName({ device }: { device: DeviceRow }) {
  const qc = useQueryClient();
  const id = useId();
  // What has been typed and not yet saved; null shows the saved name.
  const [typed, setTyped] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const mark = useSavedMark();
  const value = typed ?? device.name;
  const dirty = typed !== null && typed.trim() !== device.name;
  const save = async () => {
    setBusy(true);
    setError(null);
    mark.hide();
    try {
      await renameDevice(typed?.trim() ?? "");
      setTyped(null);
      await qc.invalidateQueries({ queryKey: devicesKey });
      mark.flash();
    } catch (e) {
      setError(e instanceof ApiError && typeof e.body?.message === "string" ? e.body.message : errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <SettingAnchor id="account.device-name">
    <form
      className="flex flex-col gap-1"
      onSubmit={(e) => {
        e.preventDefault();
        if (dirty) void save();
      }}
    >
      <label htmlFor={id} className="text-sm font-semibold">
        This device's name
      </label>
      <div className="flex gap-2">
        <input
          id={id}
          value={value}
          maxLength={64}
          placeholder={describeUserAgent(device.user_agent, device.client)}
          aria-describedby={error ? `${id}-h ${id}-e` : `${id}-h`}
          aria-invalid={error ? true : undefined}
          onChange={(e) => {
            setTyped(e.target.value);
            setError(null);
            mark.hide();
          }}
          className={inputCls}
        />
        <Button type="submit" disabled={!dirty || busy}>
          Save name
        </Button>
        {dirty ? (
          <Button
            ref={handFocusOn}
            variant="ghost"
            onClick={() => {
              setTyped(null);
              setError(null);
            }}
          >
            Revert
          </Button>
        ) : null}
      </div>
      <SavedMark show={mark.saved} />
      <p id={`${id}-h`} className="text-xs text-fg2">
        Leave empty to use a description of the browser.
      </p>
      {error ? <FieldError id={`${id}-e`}>{error}</FieldError> : null}
    </form>
    </SettingAnchor>
  );
}

function DeviceItem({ d, twin = false, unsaved, onCopy, onForget }: { d: DeviceRow; twin?: boolean; unsaved: boolean; onCopy: () => void; onForget: () => void }) {
  const Icon = KIND_ICON[deviceKind(d.user_agent)];
  return (
    <li ref={handFocusOn} className="flex flex-col gap-2 rounded-xl border border-line bg-surface p-3">
      <div className="flex items-start gap-3">
        <Icon aria-hidden="true" className="mt-0.5 size-5 shrink-0 text-fg2" />
        <div className="min-w-0 flex-1">
          <p className="flex flex-wrap items-center gap-x-2 gap-y-1 font-semibold">
            <span className="min-w-0 [overflow-wrap:anywhere]">{label(d)}</span>
            {d.current ? <span className="rounded-full border border-accent px-2 py-0.5 text-xs font-medium">This device</span> : null}
          </p>
          <p className="text-xs text-fg2">
            {d.current ? "Using it now" : `Last seen ${whenLabel(d.last_seen_at).toLowerCase()}`} ·{" "}
            {twin ? `First used ${firstUsed(d)} · ` : ""}
            {d.overrides === 0 ? "uses the defaults" : `${d.overrides} setting${d.overrides === 1 ? "" : "s"} of its own`}
          </p>
          {d.name ? <p className="truncate text-xs text-fg2">{describeUserAgent(d.user_agent, d.client)}</p> : null}
        </div>
      </div>
      {d.current ? null : (
        <div className="flex flex-wrap gap-2">
          {unsaved ? null : (
            <Button onClick={onCopy} aria-label={`Copy its settings here, from ${tagged(d, twin)}`}>
              Copy its settings here
            </Button>
          )}
          <Button variant="danger" onClick={onForget} aria-label={`Forget ${tagged(d, twin)}`}>
            Forget
          </Button>
        </div>
      )}
    </li>
  );
}

const STAND_IN: DeviceRow = { id: "", name: "", current: true, user_agent: "", client: "", created_at: 0, last_seen_at: 0, overrides: 0 };

/**
 * While the devices load: the name form, this device and one other, drawn by the same components the loaded list uses
 * (so each is as tall as the real one at this width, and wraps where it wraps), hidden and inert under one pulsing box.
 * Only the other devices after the first move what is below.
 */
function DevicesLoading() {
  return (
    <div role="status" aria-busy="true" data-skeleton className="relative">
      <span className="sr-only-live">Loading devices</span>
      <div aria-hidden="true" inert className="invisible flex flex-col gap-5">
        <ThisDeviceName device={STAND_IN} />
        <ul className="flex flex-col gap-2">
          <DeviceItem d={STAND_IN} unsaved={false} onCopy={() => {}} onForget={() => {}} />
          <DeviceItem d={{ ...STAND_IN, current: false }} unsaved={false} onCopy={() => {}} onForget={() => {}} />
        </ul>
      </div>
      <div aria-hidden="true" className="absolute inset-0 animate-pulse rounded-xl bg-surface" />
    </div>
  );
}
function confirmCopy(c: Confirm): { title: string; body: string; action: string } {
  switch (c.kind) {
    case "copy":
      return {
        title: "Copy settings here?",
        body: `This replaces this device's own settings with the ones ${described(c.from)} has. Anything you changed on this device is lost.`,
        action: "Copy settings",
      };
    case "delete":
      return {
        title: "Forget this device?",
        body: `${described(c.device)} and its settings are removed. If it opens Kipple again it starts over as a new device.`,
        action: "Forget device",
      };
    case "default":
      return {
        title: "Use these settings as the default?",
        body: "Devices that have no settings of their own yet will start from this device's theme, font, layout and other choices. Devices that already have their own settings keep them.",
        action: "Use as default",
      };
    case "reset":
      return {
        title: "Reset this device's settings?",
        body: "This clears every choice made on this device (theme, font, layout, keyboard and the rest) so it uses the defaults again. Your feeds, articles and other devices are not touched.",
        action: "Reset this device's settings",
      };
    case "lists":
      return {
        title: "Clear per-list settings?",
        body: "This clears the layout, order and view you chose for single feeds and folders on this device, so every list follows this device's defaults again. Your other settings, feeds and articles are not touched.",
        action: "Clear per-list settings",
      };
  }
}

/** Settings > Devices: this device's name, every device with when it was last seen, and copy, default, reset and forget. */
export function DevicesSection() {
  const qc = useQueryClient();
  const devices = useDevices();
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The server could not register this browser (docs/design.md 7.1c): its settings stay local and nothing is sent.
  const unsaved = useStore(syncStore).status === "unsaved";
  const overrides = useDevicePrefs().overrides;
  const lists = Object.keys(overrides.feed).length + Object.keys(overrides.folder).length;
  // This device first, then the others in the order the server gave.
  const list = [...(devices.data ?? [])].sort((a, b) => Number(b.current) - Number(a.current));
  const me = unsaved ? undefined : list.find((d) => d.current);
  const others = list.filter((d) => !d.current);
  // Devices that share a name (two browsers of one kind, left unnamed) also show when each was first used.
  const names = list.map(label);
  const twins = new Set(names.filter((n, i) => names.indexOf(n) !== i));

  const run = async () => {
    if (!confirm) return;
    setBusy(true);
    setError(null);
    try {
      if (confirm.kind === "copy") {
        await copySettingsFrom(confirm.from.id);
        toast("Settings copied to this device");
      } else if (confirm.kind === "reset") {
        await copySettingsFrom("defaults");
        toast("This device is back to the defaults");
      } else if (confirm.kind === "lists") {
        clearListOverrides();
        toast("Per-list settings cleared");
      } else if (confirm.kind === "default") {
        await makeThisDeviceDefault();
        toast("New devices will start from this device's settings");
      } else {
        await deleteDevice(confirm.device.id);
        announce("Device forgotten");
      }
      await qc.invalidateQueries({ queryKey: devicesKey });
      setConfirm(null);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const c = confirm ? confirmCopy(confirm) : null;
  return (
    <>
      <p className="text-sm text-fg2">
        Each browser or installed app is a device with its own appearance choices. They are saved on the server, so clearing the browser keeps them.
      </p>
      {unsaved ? (
        <Notice tone="warn" role="status">
          This browser can't save its own settings yet. Older browsers will be forgotten automatically. Until then it keeps using the settings stored in this browser.
        </Notice>
      ) : null}
      {devices.isPending ? <DevicesLoading /> : null}
      {devices.isError ? (
        <Notice tone="error">
          Couldn't load your devices. {errorMessage(devices.error)}{" "}
          <Button variant="link" onClick={() => void devices.refetch()}>
            Try again
          </Button>
        </Notice>
      ) : null}
      {me ? <ThisDeviceName key={me.id} device={me} /> : null}
      {list.length ? (
        <ul aria-label="Your devices" tabIndex={-1} data-search-skip="" className="flex flex-col gap-2">
          {list.map((d) => {
            return <DeviceItem key={d.id} d={d} twin={twins.has(label(d))} unsaved={unsaved} onCopy={() => setConfirm({ kind: "copy", from: d })} onForget={() => setConfirm({ kind: "delete", device: d })} />;
          })}
        </ul>
      ) : null}
      {others.length === 0 && me ? <p className="text-xs text-fg2">This is the only device so far.</p> : null}
      {unsaved ? null : (
        <>
          <SettingAnchor id="account.device-default">
            <div className="flex flex-col items-start gap-1">
              <Button onClick={() => setConfirm({ kind: "default" })}>Use this device's settings as the default for new devices</Button>
              <p className="text-xs text-fg2">A device that has never changed a setting follows the default, so it stays in step when you update it.</p>
            </div>
          </SettingAnchor>
          <SettingAnchor id="account.device-reset">
          <div className="flex flex-col items-start gap-1">
            <Button variant="danger" onClick={() => setConfirm({ kind: "reset" })}>
              Reset this device's settings
            </Button>
            {lists > 0 ? (
              <Button variant="link" className="min-h-11 px-0" onClick={() => setConfirm({ kind: "lists" })}>
                Clear per-list settings ({lists} {lists === 1 ? "list" : "lists"})
              </Button>
            ) : null}
          </div>
          </SettingAnchor>
        </>
      )}
      {confirm && c ? (
        <Modal
          open
          onOpenChange={(o) => {
            if (!o && !busy) {
              setConfirm(null);
              setError(null);
            }
          }}
          title={c.title}
          description={c.body}
          footer={
            <>
              <Button onClick={() => setConfirm(null)} disabled={busy}>
                Cancel
              </Button>
              <Button variant={confirm.kind === "delete" || confirm.kind === "reset" ? "danger" : "solid"} onClick={() => void run()} disabled={busy}>
                {busy ? "Working" : c.action}
              </Button>
            </>
          }
        >
          {error ? <Notice tone="error">{error}</Notice> : null}
        </Modal>
      ) : null}
    </>
  );
}
