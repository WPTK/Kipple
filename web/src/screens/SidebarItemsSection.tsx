import { ArrowDown, ArrowUp } from "lucide-react";
import { arrayMove } from "@/lib/dnd";
import { DEFAULT_SIDEBAR_ITEMS, DESTINATIONS, SIDEBAR_ITEM_IDS, type DestinationId } from "@/lib/destinations";
import { updateDevicePrefs, useDevicePrefs } from "@/lib/devicePrefs";
import { announce } from "@/shell/toasts";
import { Button } from "@/ui/button";
import { CheckboxBox } from "@/ui/kit";

/**
 * Settings > Appearance > Sidebar: which of the eight entries the sidebar shows and in what order, kept on this device.
 * Shown entries come first in their order, hidden ones follow in the built-in order; only a shown entry moves, with
 * buttons (no dragging, so the keyboard and a screen reader do the same). The end buttons use aria-disabled so a row moved
 * to an end keeps keyboard focus on its button. Stats and Settings stay in the footer.
 */
export function SidebarItemsSection() {
  const dp = useDevicePrefs();
  const shown: readonly DestinationId[] = dp.sidebarItems ?? DEFAULT_SIDEBAR_ITEMS;
  const rows = [...shown, ...SIDEBAR_ITEM_IDS.filter((id) => !shown.includes(id))];
  const save = (next: DestinationId[]) => updateDevicePrefs({ sidebarItems: next });
  const toggle = (id: DestinationId, on: boolean) => {
    save(on ? [...shown, id] : shown.filter((x) => x !== id));
    announce(`${DESTINATIONS[id].label} ${on ? "shown" : "hidden"}`);
  };
  const move = (i: number, by: -1 | 1) => {
    save(arrayMove(shown, i, i + by));
    announce(`${DESTINATIONS[shown[i] as DestinationId].label} moved ${by < 0 ? "up" : "down"}`);
  };
  const isDefault = dp.sidebarItems === null;
  return (
    <div className="flex flex-col gap-3">
      <p className="text-sm text-fg2">Choose which entries the sidebar shows at the top and in what order. Stats and Settings stay at the bottom, so Settings is always there.</p>
      <ul className="flex flex-col gap-1">
        {rows.map((id, i) => {
          const d = DESTINATIONS[id];
          const on = i < shown.length;
          return (
            <li key={id} className="flex items-center gap-2">
              <label className="hit-row flex min-w-0 flex-1 items-center gap-3">
                <CheckboxBox checked={on} aria-label={`Show ${d.label}`} onChange={(e) => toggle(id, e.target.checked)} />
                <d.icon aria-hidden="true" className="size-5 shrink-0 text-fg2" />
                <span className="truncate">{d.label}</span>
              </label>
              {on ? (
                <>
                  <Button variant="ghost" size="icon" aria-label={`Move ${d.label} up`} aria-disabled={i === 0} onClick={() => move(i, -1)}>
                    <ArrowUp aria-hidden="true" />
                  </Button>
                  <Button variant="ghost" size="icon" aria-label={`Move ${d.label} down`} aria-disabled={i === shown.length - 1} onClick={() => move(i, 1)}>
                    <ArrowDown aria-hidden="true" />
                  </Button>
                </>
              ) : null}
            </li>
          );
        })}
      </ul>
      <div>
        <Button
          disabled={isDefault}
          onClick={() => {
            updateDevicePrefs({ sidebarItems: null });
            announce("Sidebar entries reset to the default");
          }}
        >
          Reset to default
        </Button>
      </div>
    </div>
  );
}
