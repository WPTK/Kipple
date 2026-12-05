import { createStore } from "@/lib/store";

/** Id of the row whose menu is open (long-press, swipe "More", or the More button). One at a time. */
export const rowMenuStore = createStore<string | null>(null);

let givesFocusBack = false;
/**
 * Opens the menu of row `id`. `fromFocus`: opened from its own button or a key, so it gives focus back to its button
 * when it closes. A long press or a swipe opens it from the row with focus elsewhere, and it gives focus back nowhere.
 */
export function openRowMenu(id: string, fromFocus = false): void {
  givesFocusBack = fromFocus;
  rowMenuStore.set(id);
}
/** Whether the menu last opened with openRowMenu was opened from its button or a key. */
export const rowMenuFromFocus = () => givesFocusBack;
export function closeRowMenu(): void {
  rowMenuStore.set(null);
}
