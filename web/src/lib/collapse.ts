// Rows that leave the Unread list collapse over COLLAPSE_MS. Rows scrolled out of view above the
// viewport cannot animate (the virtualizer has unmounted them). Either way the first row that stays is kept
// where it is on screen (rowsLeave in screens/usePlace.ts): the list never jumps under the reader's thumb.

export const COLLAPSE_MS = 180;
