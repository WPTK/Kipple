import { useDocumentTitle } from "@/lib/useDocumentTitle";
import { toast } from "@/shell/toasts";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { buttonVariants } from "@/ui/button";
import { NotFoundBlock } from "@/ui/NotFoundBlock";
import { Link, Route, Routes, useLocation, useMatch, useSearchParams } from "react-router";
import { ChevronRight } from "lucide-react";
import { useSettings, type SettingGroup, type SettingMeta } from "@/api/admin";
import { AUTO_READ_PRESETS, autoReadLabel } from "@/api/autoRead";
import { errorMessage } from "@/api/client";
import { cn } from "@/lib/cn";
import { everyLabel } from "@/lib/interval";
import {
  ARTICLE_WIDTHS,
  ARTICLE_WIDTH_LABELS,
  LAYOUT_HINTS,
  LAYOUT_IDS,
  LAYOUT_LABELS,
  PAPER_NAME_MAX,
  UNREAD_BADGES,
  cleanPaperName,
  updateDevicePrefs,
  useDevicePrefs,
  type ArticleWidth,
  type LinkTarget,
  type UnreadBadge,
} from "@/lib/devicePrefs";
import { DEFAULT_PAPER_NAME } from "@/layouts/gazette";
import { resolveLinkTarget } from "@/lib/links";
import { MOTIONS, MOTION_LABELS, RATES, prefsStore, updatePrefs, type Motion } from "@/lib/prefs";
import { listVoices, speechSupported } from "@/lib/speech";
import { useStore } from "@/lib/store";
import { useWide } from "@/lib/useMedia";
import { ThemePicker } from "@/theme/ThemePicker";
import { navItemClass } from "@/ui/navItem";
import { Segmented } from "@/ui/segmented";
import { BackButton } from "@/ui/BackButton";
import { Button } from "@/ui/button";
import { FieldError, Modal, Notice, RadioCard, Section, SectionLevel, Skeleton, Stepper, Switch, inputCls } from "@/ui/kit";
import { DensityControl, FontSelect, SpacingControl, TextSizeControl } from "./AppearanceControls";
import { DevicesSection } from "./DevicesSection";
import { ApplyRetentionNow } from "./RetentionDialog";
import { SyncAppsSection } from "./SyncAppsSection";
import { FiltersSection } from "./filters/FiltersSection";
import { AboutSection } from "./AboutSection";
import { BackupSection, SignInSection, useAccount } from "./AccountSection";
import { ConnectionSection } from "./ConnectionSection";
import { AutoReadCatchUp } from "./AutoReadCatchUp";
import { ImageCachePanel } from "./ImageCachePanel";
import { SavedSearchesSection } from "./SavedSearchesSection";
import { SidebarItemsSection } from "./SidebarItemsSection";
import { SettingField } from "./SettingField";
import { SETTINGS_GROUPS, groupById, type SettingsGroup, type SettingsGroupId } from "./settingsGroups";
import { SettingAnchor } from "./settingsIndex/anchor";
import { SettingsResults, SettingsSearchField, useSearchEntries, useSettingsQuery } from "./SettingsSearch";
import { searchSettings } from "./settingsIndex/search";
import { SavedMark, useSavedMark } from "./settingUi";
import { StatsDataSection } from "./StatsDataDialogs";
import { loadRange } from "@/lib/statsFormat";

/*
 * Settings is master-detail (issue #55): seven groups, each at its own URL (/settings/<group>). On a wide screen a rail
 * of the groups sits beside the chosen group's page, and a bare /settings opens the first group. On a narrow screen
 * /settings is the list of groups and a group is a page of its own with a back button.
 */

const FIRST_GROUP: SettingsGroup = SETTINGS_GROUPS[0];

/**
 * Where a setting is kept: "This device" (only this browser) or "All devices" (the account, on the server). One pair of
 * words, shown once per section, or on a single row where one section holds both.
 */
type Scope = "device" | "all";
const SCOPE_LABELS: Record<Scope, string> = { device: "This device", all: "All devices" };
function ScopeMark({ scope }: { scope: Scope }) {
  return <span className="inline-block self-start rounded-full border border-line px-2 py-0.5 text-xs text-fg2">{SCOPE_LABELS[scope]}</span>;
}

/** One setting with its own scope mark, in a section that holds settings of both kinds. */
function Scoped({ scope, children }: { scope: Scope; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-3">
      <ScopeMark scope={scope} />
      {children}
    </div>
  );
}

/** Every number setting is a row of presets, and "Custom" opens the stepper for a value that is not one of them. */
export const PRESETS: Record<string, readonly { value: number; label: string }[]> = {
  "refresh.interval_minutes": [15, 30, 60, 120, 360, 720, 1440].map((value) => ({ value, label: everyLabel(value) })),
  "retention.restore_days": [0, 7, 30, 90, 180].map((value) => ({ value, label: value === 0 ? "Off" : `${value} days` })),
  "library.auto_read_days": AUTO_READ_PRESETS.map((value) => ({ value, label: autoReadLabel(value) })),
  "imgproxy.cache_mb": [
    { value: 256, label: "256 MB" },
    { value: 512, label: "512 MB" },
    { value: 1024, label: "1 GB" },
    { value: 2048, label: "2 GB" },
    { value: 0, label: "Off" },
  ],
};

/**
 * Under "Mark old articles as read after": Preview opens a dialog that counts the older unread articles with the saved
 * number, and holds the field for trying another number (nothing is saved) and the button that marks them.
 */
function AutoReadPanel({ days }: { days: number }) {
  const first = useRef(days);
  const [changed, setChanged] = useState(false);
  const [open, setOpen] = useState(false);
  const [whatIf, setWhatIf] = useState<number | undefined>(undefined);
  useEffect(() => {
    if (days !== first.current) setChanged(true);
  }, [days]);
  const trial = whatIf;
  return (
    <div className="flex flex-col gap-2">
      {changed && days > 0 ? <p className="text-sm">Nothing was marked yet. Articles already older than this stay unread until you preview and mark them.</p> : null}
      <Button
        className="self-start"
        onClick={() => {
          setWhatIf(undefined);
          setOpen(true);
        }}
      >
        Preview
      </Button>
      {open ? (
        <Modal open onOpenChange={setOpen} title="Mark old articles as read" footer={<Button onClick={() => setOpen(false)}>Close</Button>}>
          <AutoReadCatchUp
            autoPreview
            limit={trial ?? days}
            days={trial}
            // A what-if number was never saved: marking with it would clear articles the saved setting keeps.
            runBlocked={trial !== undefined && trial !== days ? "That number is only a preview. Save it as the setting first, then mark." : undefined}
          />
          <div className="flex flex-col gap-1 text-sm">
            <span className="font-semibold">Try a different number of days</span>
            <Stepper label="Try a different number of days" value={trial ?? days} min={0} max={365} step={1} onChange={setWhatIf} />
          </div>
        </Modal>
      ) : null}
    </div>
  );
}

/**
 * The settings of one server group shown on the Settings screen, in the server's order. A device-scoped key is only the
 * account default for devices; this device's own value has its own control (the theme picker, spacing, mark as read), so
 * listing the key here would show every one of those twice.
 */
function settingsOf(settings: SettingMeta[], group: SettingGroup): SettingMeta[] {
  return settings.filter((s) => s.group === group && s.surface === "settings" && s.scope !== "device" && s.kind !== "json");
}

function SettingRows({ list, all, rowScope }: { list: SettingMeta[]; all: SettingMeta[]; rowScope?: Scope }) {
  const imgWatch = `${all.find((s) => s.key === "imgproxy.cache_mb")?.value}|${all.find((s) => s.key === "imgproxy.mode")?.value}`;
  const extra = (s: SettingMeta): ReactNode =>
    s.key === "library.auto_read_days" ? <AutoReadPanel days={Number(s.value) || 0} /> : s.key === "imgproxy.cache_mb" ? <ImageCachePanel watch={imgWatch} /> : s.key === "retention.default" ? <ApplyRetentionNow /> : null;
  return (
    <>
      {list.map((s) => (
        <SettingAnchor key={s.key} id={`server.${s.key}`}>
          <div className="flex flex-col gap-3">
            {rowScope ? <ScopeMark scope={rowScope} /> : null}
            <SettingField meta={s} presets={PRESETS[s.key]} />
            {extra(s)}
          </div>
        </SettingAnchor>
      ))}
    </>
  );
}

/**
 * The server-driven part of a group page, with its own loading and error states. Each entry is one server group;
 * a `title` draws it as a titled section, no title draws its settings straight under the page heading (for a group
 * whose name the page heading already says). A group with nothing to show is left out; `empty` is said when every
 * one of them is empty (a page with no other content). `inline` draws the rows bare, for use inside a Section.
 * A failed refetch keeps the settings already loaded on screen under the error, as the single page did.
 */
function ServerPart({
  groups,
  empty,
  inline = false,
  scope,
  rowScope,
}: {
  groups: { id: SettingGroup; title?: string }[];
  empty?: string;
  inline?: boolean;
  /** Where every setting shown here is kept, said once per section. */
  scope?: Scope;
  /** Where each setting is kept, said on its own row (a section that also holds settings of the other kind). */
  rowScope?: Scope;
}) {
  const settings = useSettings();
  if (settings.isPending) return <Skeleton rows={3} label="Loading settings" />;
  const error = settings.isError ? (
    <div className={inline ? undefined : "py-5"}>
      <Notice tone="error">
        Couldn't load your settings. {errorMessage(settings.error)}{" "}
        <Button variant="link" onClick={() => void settings.refetch()}>
          Try again
        </Button>
      </Notice>
    </div>
  ) : null;
  if (!settings.data) return error;
  const all = settings.data.settings;
  const parts = groups.map((g) => ({ ...g, list: settingsOf(all, g.id) })).filter((g) => g.list.length > 0);
  return (
    <>
      {error}
      {parts.length === 0 && empty ? <p className="py-5 text-sm text-fg2">{empty}</p> : null}
      {parts.map((g) =>
        g.title ? (
          <Section key={g.id} stack title={g.title} aside={scope ? <ScopeMark scope={scope} /> : undefined}>
            <SettingRows list={g.list} all={all} rowScope={rowScope} />
          </Section>
        ) : inline ? (
          <SettingRows key={g.id} list={g.list} all={all} rowScope={rowScope} />
        ) : (
          <div key={g.id} className="flex flex-col gap-5 border-b border-line py-5">
            {scope ? <ScopeMark scope={scope} /> : null}
            <SettingRows list={g.list} all={all} rowScope={rowScope} />
          </div>
        ),
      )}
    </>
  );
}

/**
 * The Gazette's name on this device. Blank prints the default name. Only a name the profile key accepts is saved
 * (cleanPaperName, the server's rule); anything else stays in the field with the reason, and the saved name is kept.
 */
function PaperNameField() {
  const dp = useDevicePrefs();
  const id = useId();
  const [refused, setRefused] = useState<string | null>(null);
  const mark = useSavedMark();
  return (
    <SettingAnchor id="appearance.paper-name">
    <div className="flex flex-col gap-1">
      <label htmlFor={id} className="text-sm font-semibold">
        Name of the Gazette
      </label>
      <input
        id={id}
        type="text"
        value={refused ?? dp.paperName}
        maxLength={PAPER_NAME_MAX}
        placeholder={DEFAULT_PAPER_NAME}
        autoComplete="off"
        onChange={(e) => {
          const v = e.target.value;
          if (cleanPaperName(v) !== v) return setRefused(v);
          setRefused(null);
          updateDevicePrefs({ paperName: v });
          mark.flash();
        }}
        aria-invalid={refused !== null || undefined}
        aria-describedby={refused !== null ? `${id}-error ${id}-hint` : `${id}-hint`}
        className={`${inputCls} max-w-sm`}
      />
      {refused !== null ? (
        <FieldError id={`${id}-error`} className="text-xs">
          The name must fit on one line: no tabs, line breaks or other control characters. It was not saved.
        </FieldError>
      ) : null}
      <span id={`${id}-hint`} className="flex flex-wrap items-center gap-x-3 text-xs text-fg2">
        Empty uses {DEFAULT_PAPER_NAME}.
        <SavedMark show={mark.saved} />
      </span>
    </div>
    </SettingAnchor>
  );
}

function VoicePicker() {
  const p = useStore(prefsStore);
  const id = useId();
  const [voices, setVoices] = useState(() => listVoices());
  useEffect(() => {
    const load = () => setVoices(listVoices());
    load();
    speechSynthesis.addEventListener?.("voiceschanged", load);
    return () => speechSynthesis.removeEventListener?.("voiceschanged", load);
  }, []);
  return (
    <div className="flex flex-col gap-1">
      <label htmlFor={id} className="text-sm font-semibold">
        Voice
      </label>
      <select id={id} value={p.voice} onChange={(e) => updatePrefs({ voice: e.target.value })} className={inputCls}>
        <option value="">Device default</option>
        {voices.map((v) => (
          <option key={v.voiceURI} value={v.voiceURI}>
            {v.name} ({v.lang})
          </option>
        ))}
      </select>
      <p className="text-xs text-fg2">On iPhone, better voices are in Settings, Accessibility, Spoken Content, Voices.</p>
    </div>
  );
}

function AccessibilitySection() {
  const p = useStore(prefsStore);
  const supported = speechSupported();
  return (
    <Section stack title="Accessibility" aside={<ScopeMark scope="device" />}>
      <p className="text-sm text-fg2">Kipple also follows your device's text, motion and contrast settings.</p>
      <SettingAnchor id="appearance.text-spacing">
        <SpacingControl />
      </SettingAnchor>
      <SettingAnchor id="appearance.motion">
        <Segmented<Motion>
          legend="Reduce motion"
          value={p.motion}
          onChange={(motion) => updatePrefs({ motion })}
          options={MOTIONS.map((m) => ({ value: m, label: MOTION_LABELS[m] }))}
        />
      </SettingAnchor>
      <SettingAnchor id="appearance.mark-read-on-scroll">
        <Switch
          label="Mark articles read as I scroll"
          checked={p.markReadOnScroll}
          onChange={(markReadOnScroll) => updatePrefs({ markReadOnScroll })}
        />
      </SettingAnchor>
      <SettingAnchor id="appearance.listen">
      <div className="flex flex-col gap-5">
      <Switch
        label="Listen to articles"
        help={supported ? undefined : "This browser can't read aloud."}
        checked={p.listen && supported}
        disabled={!supported}
        onChange={(listen) => updatePrefs({ listen })}
      />
      {p.listen && supported ? (
        <>
          <VoicePicker />
          <Segmented<number>
            legend="Reading speed"
            value={p.rate}
            onChange={(rate) => updatePrefs({ rate })}
            options={RATES.map((r) => ({ value: r, label: `${r}x` }))}
          />
        </>
      ) : null}
      </div>
      </SettingAnchor>
      <SettingAnchor id="appearance.large-targets">
        <Switch
          label="Larger buttons"
          checked={p.largeTargets}
          onChange={(largeTargets) => updatePrefs({ largeTargets })}
        />
      </SettingAnchor>
    </Section>
  );
}

/* ---------- The seven group pages ---------- */

function AppearancePage() {
  const dp = useDevicePrefs();
  return (
    <>
      <Section stack title="Reading appearance" aside={<ScopeMark scope="device" />}>
        <SettingAnchor id="appearance.theme">
          <ThemePicker />
        </SettingAnchor>
        <SettingAnchor id="appearance.font">
          <FontSelect preview="large" />
        </SettingAnchor>
        <SettingAnchor id="appearance.text-size">
          <TextSizeControl />
        </SettingAnchor>
        <SettingAnchor id="appearance.density">
          <DensityControl />
        </SettingAnchor>
      </Section>

      <Section stack title="Lists" aside={<ScopeMark scope="device" />}>
        <SettingAnchor id="appearance.layout">
        <fieldset className="min-w-0" aria-describedby="layout-hint">
          <legend className="text-sm font-semibold">Layout</legend>
          <p id="layout-hint" className="mb-2 text-xs text-fg2">Each feed and folder can override it from the Show and sort button in its list.</p>
          <div className="flex flex-col gap-2">
            {LAYOUT_IDS.map((id) => (
              <RadioCard key={id} name="default-layout" value={id} checked={dp.layout === id} onSelect={() => updateDevicePrefs({ layout: id })} title={LAYOUT_LABELS[id]} help={LAYOUT_HINTS[id]} />
            ))}
          </div>
        </fieldset>
        </SettingAnchor>
        <SettingAnchor id="appearance.pictures">
        <Segmented<"show" | "hide">
          legend="Pictures"
          hint="Thumbnails in the Inbox and images in the Digest. Editorial and Cards always show pictures."
          value={dp.listImages ? "show" : "hide"}
          onChange={(v) => updateDevicePrefs({ listImages: v === "show" })}
          options={[
            { value: "show", label: "Show" },
            { value: "hide", label: "Hide" },
          ]}
        />
        </SettingAnchor>
        <SettingAnchor id="appearance.unread-badge">
        <Segmented<UnreadBadge>
          legend="Unread badge"
          hint="Rows show the number, with thousands as 1.2k. The tab bar stops at 99+."
          value={dp.unreadBadge}
          onChange={(unreadBadge) => updateDevicePrefs({ unreadBadge })}
          options={UNREAD_BADGES.map((b) => ({ value: b, label: b === "count" ? "Count" : b === "dot" ? "Dot only" : "Off" }))}
        />
        </SettingAnchor>
        <PaperNameField />
        <SettingAnchor id="appearance.swipe-tips">
          <Button onClick={() => updateDevicePrefs({ peekSeen: false, pageTipSeen: false })} className="self-start">
            Show swipe tips again
          </Button>
        </SettingAnchor>
        <SettingAnchor id="appearance.feeds-link">
          <Link to="/feeds" className="inline-flex min-h-11 items-center self-start text-sm text-link underline underline-offset-2">
            Feeds and folders
          </Link>
        </SettingAnchor>
      </Section>

      <Section stack title="Sidebar" aside={<ScopeMark scope="device" />}>
        <SettingAnchor id="appearance.sidebar-items">
          <SidebarItemsSection />
        </SettingAnchor>
      </Section>

      <Section stack title="Articles">
        <SettingAnchor id="appearance.article-width">
        <Scoped scope="device">
          <Segmented<ArticleWidth>
            legend="Article width"
            value={dp.articleWidth}
            onChange={(articleWidth) => updateDevicePrefs({ articleWidth })}
            options={ARTICLE_WIDTHS.map((w) => ({ value: w, label: ARTICLE_WIDTH_LABELS[w] }))}
          />
        </Scoped>
        </SettingAnchor>
        <SettingAnchor id="appearance.open-links">
        <Scoped scope="device">
          <Segmented<LinkTarget>
            legend="Open links in"
            hint="Same tab lets a link that an installed app claims open in the app, and Back returns here."
            value={resolveLinkTarget(dp.linkTarget)}
            onChange={(linkTarget) => updateDevicePrefs({ linkTarget })}
            options={[
              { value: "new", label: "New tab" },
              { value: "same", label: "Same tab" },
            ]}
          />
        </Scoped>
        </SettingAnchor>
        <ServerPart groups={[{ id: "reading" }]} inline rowScope="all" />
      </Section>

      <AccessibilitySection />
    </>
  );
}

function SyncPage() {
  return (
    <>
      <ServerPart
        scope="all"
        groups={[
          { id: "sync", title: "Checking feeds" },
          { id: "library", title: "Storage" },
          { id: "images", title: "Image cache" },
        ]}
        empty="No sync or feed settings to change yet."
      />
      <SettingAnchor id="sync.feed-health">
        <div className="py-3">
          <Link to="/health" className="inline-flex min-h-11 items-center text-sm text-link underline underline-offset-2">
            Feed health
          </Link>
        </div>
      </SettingAnchor>
    </>
  );
}

function StatisticsPage() {
  return (
    <>
      <ServerPart scope="all" groups={[{ id: "stats" }, { id: "account" }]} />
      {/* A fixed slot after the server part, whether settings are loading, failed or loaded: it never remounts, so an open dialog survives. */}
      <Section stack title="Your stats data" aside={<ScopeMark scope="all" />}>
        <StatsDataSection defaultRange={loadRange()} />
      </Section>
    </>
  );
}

function FiltersPage() {
  return (
    <>
      <Section stack title="Filters" aside={<ScopeMark scope="all" />}>
        <SettingAnchor id="filters.filters">
          <FiltersSection />
        </SettingAnchor>
      </Section>
      <Section stack title="Saved searches" aside={<ScopeMark scope="all" />}>
        <SettingAnchor id="filters.saved-searches">
          <SavedSearchesSection />
        </SettingAnchor>
      </Section>
    </>
  );
}

function AccountPage() {
  const { hasPassword } = useAccount();
  return (
    <>
      <Section stack title="Devices">
        <DevicesSection />
      </Section>
      <Section stack title="Sign-in">
        <SignInSection />
      </Section>
      <Section stack title="Sync apps (Google Reader compatible)">
        <SyncAppsSection hasPassword={hasPassword} />
      </Section>
      <Section stack title="Backup and data" aside={<ScopeMark scope="all" />}>
        <BackupSection />
      </Section>
    </>
  );
}

function AdvancedPage() {
  return (
    <>
      <ServerPart scope="all" groups={[{ id: "advanced" }]} empty="No advanced settings to change yet." />
      <Section stack title="Address and access" aside={<ScopeMark scope="all" />}>
        <ConnectionSection />
      </Section>
    </>
  );
}

function AboutPage() {
  return (
    <div className="flex flex-col gap-5 py-5">
      <AboutSection />
    </div>
  );
}

const PAGES: Record<SettingsGroupId, () => ReactNode> = {
  appearance: AppearancePage,
  sync: SyncPage,
  statistics: StatisticsPage,
  filters: FiltersPage,
  account: AccountPage,
  advanced: AdvancedPage,
  about: AboutPage,
};

/* ---------- Navigation ---------- */

/** Wide: the rail of groups beside the page, with the app sidebar's own item look. */
function Rail({ shown }: { shown: SettingsGroupId }) {
  return (
    <nav aria-label="Settings sections" className="kp-end-room min-h-0 flex-1 overflow-y-auto px-2 py-3">
      <ul className="flex flex-col gap-1">
        {SETTINGS_GROUPS.map(({ id, label, icon: Icon }) => (
          <li key={id}>
            {/* Active by the group shown, not the URL: a bare /settings shows the first group. */}
            <Link to={`/settings/${id}`} aria-current={shown === id ? "page" : undefined} className={navItemClass({ isActive: shown === id })}>
              <Icon aria-hidden="true" className="size-5 shrink-0" />
              {label}
            </Link>
          </li>
        ))}
      </ul>
    </nav>
  );
}

/** Narrow: the list of groups, each with its current value where that is cheap. Focus returns to the group just left. */
function GroupList({ returnTo }: { returnTo: SettingsGroupId | undefined }) {
  return (
    <nav aria-label="Settings sections" className="mx-auto w-full max-w-[720px] px-4 py-3">
      <ul className="flex flex-col">
        {SETTINGS_GROUPS.map(({ id, label, icon: Icon }) => (
          <li key={id} className="border-b border-line last:border-b-0">
            <Link
              to={`/settings/${id}`}
              data-route-focus={returnTo === id ? "" : undefined}
              className="-mx-2 flex min-h-14 items-center gap-3 rounded-lg px-2 py-2 hover:bg-selection"
            >
              <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-surface">
                <Icon aria-hidden="true" className="size-5 text-accent" />
              </span>
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="text-base font-medium">{label}</span>
              </span>
              <ChevronRight aria-hidden="true" className="size-5 shrink-0 text-fg2" />
            </Link>
          </li>
        ))}
      </ul>
    </nav>
  );
}

/** One group's page. Wide: its heading is an h2 under "Settings", and it takes focus when you move between groups. */
function GroupPage({ group, wide, focusHeading }: { group: SettingsGroup; wide: boolean; focusHeading: boolean }) {
  const Page = PAGES[group.id];
  return (
    <div className="mx-auto w-full max-w-[720px] px-4 pb-10 in-data-pill:pb-0">
      {wide ? (
        <h2 tabIndex={-1} data-route-focus={focusHeading ? "" : undefined} className="pt-5 text-xl font-bold outline-none">
          {group.label}
        </h2>
      ) : null}
      <SectionLevel.Provider value={wide ? 3 : 2}>
        <Page />
      </SectionLevel.Provider>
    </div>
  );
}

export function SettingsScreen() {
  const wide = useWide();
  const location = useLocation();
  const match = useMatch("/settings/:group");
  const [params, setParams] = useSearchParams();
  const finding = params.has("find");
  const findId = params.get("find");
  const settingsLoaded = !!useSettings().data;
  const { query, text, setText } = useSettingsQuery();
  const current = groupById(match?.params.group);
  // The group on screen: the URL's, or on a wide screen with a bare /settings the first one (shown in place, not by
  // a redirect, so the /settings history entry is never rewritten under a back button that expects the list there).
  const shown = current ?? (wide ? FIRST_GROUP : undefined);
  const unknownPage = (
    <NotFoundBlock
      noun="settings page"
      why="Kipple has no settings page at this address."
      action={
        <Link to="/settings" replace className={buttonVariants({ variant: "solid" })}>
          Go to Settings
        </Link>
      }
    />
  );

  // The group shown before the last navigation (state adjusted during render, so it is already right in the render
  // the shell's focus effect reads). Arrival focus then goes to the new group's heading (wide), or back to the row
  // of the group just left (narrow list). Arriving from another screen, or from the list, leaves it to the h1.
  const [trail, setTrail] = useState({ path: location.pathname, shown: shown?.id, from: undefined as SettingsGroupId | undefined });
  if (trail.path !== location.pathname) setTrail({ path: location.pathname, shown: shown?.id, from: trail.shown });
  else if (trail.shown !== shown?.id) setTrail({ ...trail, shown: shown?.id });
  const cameFrom = trail.from;

  const drilled = !wide && current;
  // The results take the place of the list (narrow) or the page (wide) while there are words in the field.
  const searching = query.trim() !== "" && (wide || !current);
  const entries = useSearchEntries();
  // An address that names a setting no entry has (an old bookmark, a server key that was removed) opens the page and says so.
  const unknownFind = !!findId && settingsLoaded && !entries.some((e) => e.id === findId);
  useEffect(() => {
    if (!unknownFind) return;
    toast("That setting was not found");
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.delete("find");
        return next;
      },
      { replace: true },
    );
  }, [unknownFind, setParams]);
  const found = searching ? searchSettings(query, entries) : null;
  const field = <SettingsSearchField text={text} setText={setText} count={found ? found.length : null} className={wide ? "px-2 pt-3" : "mx-auto w-full max-w-[720px] px-4 pb-2"} />;
  // The tab names the page on screen: the group when one is shown (wide always shows one), else the list.
  useDocumentTitle(shown && (wide || current) ? `${shown.label} - Settings` : "Settings");
  const page = (group: SettingsGroup) => <GroupPage group={group} wide={wide} focusHeading={wide && !finding && cameFrom !== undefined && cameFrom !== group.id} />;

  return (
    <div className="ui-font flex h-full min-h-0 flex-col">
      <header className="pt-safe shrink-0 border-b border-line">
        {drilled ? (
          <div className="mx-auto flex w-full max-w-[720px] items-center gap-1 px-2 py-1">
            <BackButton to="/settings" ariaLabel="Back to Settings" />
            <h1 className="min-w-0 flex-1 text-xl font-bold [overflow-wrap:anywhere]" tabIndex={-1} data-route-heading>
              {drilled.label}
            </h1>
          </div>
        ) : (
          <h1 className={cn("w-full px-4 pt-2 pb-2 text-xl font-bold", !wide && "mx-auto max-w-[720px]")} tabIndex={-1} data-route-heading>
            Settings
          </h1>
        )}
        {!wide && !drilled ? field : null}
      </header>
      <div className="flex min-h-0 flex-1">
        {shown && wide ? (
          <div className="flex w-60 shrink-0 flex-col border-r border-line">
            {field}
            <Rail shown={shown.id} />
          </div>
        ) : null}
        {/* Keyed by group so each page starts at the top and with fresh state. */}
        <div key={found ? "search" : (shown?.id ?? "list")} className="kp-end-room min-h-0 flex-1 overflow-y-auto">
          {found ? (
            <SettingsResults found={found} query={query} />
          ) : (
            <Routes>
              <Route index element={wide ? page(FIRST_GROUP) : <GroupList returnTo={cameFrom} />} />
              <Route path=":group" element={current ? page(current) : unknownPage} />
              <Route path="*" element={unknownPage} />
            </Routes>
          )}
        </div>
      </div>
    </div>
  );
}