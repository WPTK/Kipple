# Accessibility checklist (web)

Source: `docs/maintainers/ui-decisions.md`.
Status is what the code does today. Anything not verified on a real device is listed at the end.

## Structure and focus

- [x] Landmarks: `nav` (tab bar or sidebar), `main`, an `h1` on every screen (in the wide reader the open article's title is the `h1` and the list's name is an `h2` beside it; the sidebar's "Feeds", "Favorites" and "Saved searches" labels are plain labels, not headings, so nothing before the `h1` outranks it; the trees are named by them), the sidebar's width handle inside its `nav`, articles as `<article>`, real buttons and links. axe runs on login, list, article, settings, feeds, add-feed, feed editor and health, and on search, filters, devices, muted, saved searches and article embeds.
- [x] Skip link; every screen sets the tab title to its visible heading plus " - Kipple" (the title mirrors the heading because it shows in history and window switchers; the few headings that begin with "Kipple" stand alone instead of repeating it) (`useDocumentTitle`: lists, Search, Feeds, Feed health, Stats, Wrapped, each Settings section as "<section> - Settings", an open article by its title, or "Loading article" / "Couldn't open this article" while it has none (the loading screen has no heading, only a status line; a failed article's h1 takes focus), "Page not found", "Sign in to Kipple", and each setup step as "Step N of 2: <step>"); focus moves to the screen heading on navigation (a lazily loaded screen such as Feeds gets it as soon as its heading mounts, unless you have already moved focus) and to the article title when an article opens full screen (in the wide reader pane focus stays on its list row); Radix dialogs and popovers trap and restore focus, and a dialog says `aria-modal="true"` (What's new, which has no trigger element, returns it to the About button that opened it, else the screen heading).
- [x] Visible focus ring (2 px, 3 px in high-contrast and in Signal, Inkwell and Teletype; system `Highlight` in forced colors) on everything reached with the keyboard, via `:focus-visible`. A tap or a click draws none, whatever the browser's `:focus-visible` says, except on a field that is typed into (`src/lib/lastInput.ts`); focus that script puts back follows the same rule. A radio is ringed on `:focus`, because WebKit calls none of the focuses the arrow keys move through a group visible. A ring follows the corners of the control around which it is drawn. Inside a segmented control it is drawn on the choice, inside the selected ring on a selected one, with a band of the page color on both sides, so it is the accent against the page color (3:1 in every theme) and never touches the control's boundary color.
- [x] Live regions: persistent regions (polite for announcements such as "n new articles", "Reading aloud", "Saved", for the list title bar's count of what arrived, and for the undo toast; assertive `role="alert"` for errors), never one per item; toasts pause on hover and focus, info toasts last 8 s and errors stay until dismissed. A toast that is answered, a row that is deleted and a button that has nothing left to do hand the focus they held to the list, the dialog or the setting around them (`src/lib/handFocusOn.ts`). Toast colors are checked in every theme by `npm run contrast`.
- [x] Form errors are `role="alert"` next to the field and linked with `aria-describedby`.

## Filters, devices, muted and highlights

- [x] The filter editor is a labelled dialog (focus trapped and restored); every control has a visible label, help linked with `aria-describedby`, and a server or limit error shown next to its field as `role="alert"`. Terms are a list of chips, each with a "Remove <term>" button; Enter adds.
- [x] The live preview count is a polite live region that changes only after the 600 ms debounce; the footer copy of it is `aria-hidden` so it is not read twice. Warnings are status notices.
- [x] Apply progress is a `progressbar` (value, max, text); its visible counts are hidden from assistive technology and a polite status changes only every quarter, so it is not read twice a second. The finish is announced once ("Filter applied: n articles changed").
- [x] Filter and device rows are named by their rule or device (the switch is the name; Edit, Delete, Copy and Forget carry it in their labels). Replacing and destructive actions are confirm dialogs; deleting a filter that muted articles asks what should happen to them and defaults to the safe choice.
- [x] "Couldn't save your settings" is announced politely and has a Retry button.
- [x] Muted: each row says "Muted by <rule>" in text, with Restore and Edit rule as real buttons (also in the row menu and on the article); Restore is announced.
- [x] Highlights use the semantic `<mark>` plus a solid underline, so they are never color alone; text on the tint is 4.5:1 and the underline 3:1 in every theme (`npm run contrast`); forced colors use `Mark`. The setting can be turned off in the Aa menu.

## Color and contrast

- [x] Every theme checked by `npm run contrast` (text 4.5:1, UI 3:1, color-blind separation).
- [x] "On a schedule" theme: "Night starts" and "Day starts" are native time inputs with visible labels; the switch changes only colors, so every state keeps its non-color cue below.
- [x] Never color alone: unread = dot plus bold title; read = normal weight and dimmed; starred = filled star plus `aria-pressed`; feed status = icon plus text label; errors = icon plus text; the paragraph being read aloud has a start bar as well as a background.
- [x] `prefers-contrast: more`: full-strength borders and secondary text, thicker focus ring, underlined links.
- [x] `forced-colors: active`: system colors for focus, checked controls and the unread dot; a focus ring on a control that is also in a state (a ticked checkbox, an on switch, the current link, a checked menu item) is drawn in the text color, so it differs from the state's `Highlight` outline (`web/uat/forced-focus.mjs`); the selected theme card uses `HighlightText` for all of its lines; nothing meaningful sits in a background image.

## Text and spacing

- [x] All text in `rem`; in-app text size (5 steps) scales `html` and follows browser zoom; pinch zoom is never disabled.
- [x] Text spacing (Less, Default, More: "Adds extra space between letters, words and lines") and Spacing steps; no fixed-height text boxes, so WCAG 1.4.12 user overrides (line height 1.5, paragraph spacing 2x, letter 0.12em, word 0.16em) do not clip.
- [x] One font choice (the Aa menu, Settings > Appearance & Reading and the setup wizard, all the same setting) for the whole app except Settings and menus: Atkinson Hyperlegible Next ("Easy to read") and 25 more, applied at once.
- [x] Layouts reflow down to 320 CSS px; the article column follows Article width (Narrow 34rem, Medium the density's measure capped at 46rem, Wide 62rem, Full).

## Motion

- [x] Reduce motion: Follow system, On or Off. The in-app choice wins over the OS in CSS (`data-motion`) and in JS (`prefersReducedMotion()` in `lib/prefs.ts`, used by swipe, back-swipe, row collapse and smooth scroll).

## Pointer and keyboard

- [x] 44 px minimum targets on touch; "Larger buttons" raises controls to 56 px. Links in a line of text (the article's source link) get a 24 px target with a mouse through `hit-pad`; a link in an empty state (Show all articles, Add a filter in Settings) is a box at least 24 px high. Exceptions with a mouse (a fine pointer): row controls (star, More) and dense headline rows are 32 px (rows 28 to 36 px), and the Remove button on a filter term chip is 32 px at every pointer type. All are above WCAG 2.5.8's 24 px minimum; only the chip button falls short of 44 px on touch.
- [x] Every swipe has a button and a key; long-press is never required; no drag-only interaction (folders, feeds and favorites reorder by dragging OR with the grip's arrow keys OR with Move up and Move down buttons; bulk move and delete use checkboxes). The sidebar and list width handles are keyboard-operable, named separators (the sidebar's sits in its `nav`, the list's in `main`) (arrows, Shift, Home, End).
- [x] Segmented controls are native radio groups drawn as pressed buttons; a focused radio never shows its native circle, and the control keeps its place when the page above reflows.
- [x] Undo toast (15 s) for read, unread, swipe-star and bulk marks. Destructive or irreversible actions confirm instead: deleting feeds (with the starred count), filters or saved searches, device copy, forget or reset, clearing the image cache, a large auto-read catch-up, and settings that warn.
- [x] The sidebar trees (Favorites, Feeds) follow the WAI-ARIA tree pattern with the row as the tree item: one tab stop, `aria-level`, `aria-expanded` on a folder that has contents, and the subfolders in a `role=group` the folder row owns (`aria-owns`), so a folder's name covers its own row and not its subtree. The name is set by hand because the favorite star inside the row would otherwise be part of it, and it leads with the visible text (WCAG 2.5.3 Label in Name): "Hacker News, 12 unread", "Tech, 3 unread", "Tech, unread" with the dot-only badge, and just the name with the badge off or nothing unread. A feed row opens the shared feed menu from a right click, a long press, the Menu key or Shift+F10 (the key opens it from the focused row); its trigger is `aria-hidden` and `tabindex=-1`, so the tree keeps one tab stop and no button is added, and closing the menu (Esc) puts the focus back on the row.
- [x] No single-key shortcuts (WCAG 2.1.4 holds by construction); every action is a control reachable with Tab, the arrow keys move focus within the list and the sidebar trees, and `Esc` closes menus and dialogs.
- [x] Mark as read while scrolling is off by default and never counts as a read for stats.

## Cognitive

- [x] Plain language: sentence case, no "please", no exclamation points; errors say what happened and what to do.
- [x] "Titles only in lists" (Accessibility; it switches the device to the Headlines layout) reduces clutter; per-feed and per-folder layout overrides.
- [x] Predictable navigation; new items load only while you are at the top of a list with nothing in hand. Anywhere else the title bar counts them, no row moves, and a press on the title loads them. A page hidden for five minutes or more comes back at the top with the newest articles, and a list left for another screen meanwhile opens at its top; an open article stays open, and going back from it finds the list where it was, however long it was open.

## Read aloud

- [x] Web Speech API: every text of the article in order, whatever its tags, in paragraphs (long ones are spoken in pieces cut at sentence ends, of any script; the counter and the previous and next buttons go by paragraph), the current paragraph highlighted, play, pause, stop, speed 0.8x to 1.5x and a device voice picker. A text in another language than the chosen voice is given to a voice of that language when the device has one. Code, tables of values (their captions are read; a table that lays out text is read like any text), videos, audio players and closed sections are left out: a line on the page and the live region say so, and also when nothing can be read or the device has no voice for the article's language. Hidden when the browser has no speech synthesis or "Listen to articles" is off.
- [x] While it reads, the controls stay at the edge of the article's window, above the text and clear of the other bars; focus and links scrolled into view keep clear of them, Tab through them does not scroll the page, and the highlight does not move the text. The page follows the voice until the reader scrolls, and again when they are back at the words or press a control.
- [x] The Listen bar says reading stops if the screen locks or the app closes; Settings > Accessibility names the iOS path to better voices (Settings, Accessibility, Spoken Content, Voices). Pause is best effort (resume restarts the current paragraph if the engine ignored it) and there is no word highlighting; neither of those two is stated in the app.

## Search, saved searches, auto-read, image cache (step F5)

- [x] The search box is a `role="search"` form with a visible-to-AT label; the sort control is a native select with a visible label; the syntax help is a labelled popover button ("Search tips") that opens with Enter or Space and closes with Esc.
- [x] Fallback ("No exact matches: showing partial matches") and the 422 "search too broad" message are polite `role="status"` text, not colour; a restarted search is announced ("Search restarted").
- [x] Query words are marked with the same `<mark class="kp-hl">` as keyword highlights (theme-checked contrast, star underline, so never colour alone). Relevance order has one "Best matches first" h2 in place of the day headers, so heading levels stay in sequence.
- [x] Mark above and below are disabled (`aria-disabled`) in a relevance-sorted search; "Mark all results as read" is disabled while the box is still being typed, with a title saying why.
- [x] Saved searches in the sidebar: a disclosure button (`aria-expanded`, `aria-controls`), a list of links, `aria-current="page"` on the one being run; an uncounted entry shows a dash with the hidden text "Unread count unavailable". Settings > Saved searches reorders by drag, by arrow keys on the grip, or with Move up / Move down buttons; the move is announced.
- [x] Settings search: a `role=search` form with one `input type=search` named "Search settings" (a label, not only a placeholder); the count or "No settings match ..." is said once in a polite status that is always on the page; results are a list of links; Escape clears the words, Enter opens the best result and the Down arrow moves into the list. A chosen result takes focus on its control's wrapper (`tabindex=-1`), is announced as "Found <name>" and is marked by an outline and the word "Found", with a Highlight outline in forced colors.
- [x] The auto-read catch-up shows its preview as text and a list, asks before more than 100 articles in a dialog that says there is no Undo, and reports progress in a polite status line.
- [x] The image cache bar is a `progressbar` with `aria-valuetext` ("312 MB of 1.00 GB"); the low-disk warning is text with an icon.
- [x] The devices notice for a browser that cannot save its settings is a status message.

## Setup wizard (`src/setup`)

- [x] Every step is one page: "Step N of 2" (the restore screen counts as step 1 of 2 inside the wizard and shows no counter from Settings) as text (the bar is decorative), one `h1` that takes focus when the step appears, and errors in `role="alert"` regions (field errors beside their field, wired with `aria-describedby`). The step is in the address (`/welcome/<step>`), so Back and a reload land where you were.
- [x] The recommended feeds step is one `fieldset` per category with real checkboxes and per-category Select all / Select none buttons that name the category.
- [x] The account step's sign-in choice is a native radio group; a choice Kipple cannot offer here (open mode from a proxied address, Access without an Access sign-in) is disabled with the reason as text, never colour alone. The open-mode warning and its confirmation checkbox are text.
- [x] axe-core (WCAG 2.0, 2.1 and 2.2 A and AA) runs on every step in Vitest and in a real browser at the desktop and phone sizes (`web/uat/wizard.mjs`).

## Not verified here

- VoiceOver, Larger Text, Increase Contrast and the focus ring after a tap or with a hardware keyboard on a real iPhone (Full Keyboard Access moves focus without sending keys to the page, so after a tap the app likely draws no ring of its own there until a key arrives. The limit: on a touch screen with a keyboard, the first stop after focus returns from the browser's own controls may show no ring until a key reaches the page, because the page cannot see a key that goes to the browser, and keeping a finger press across a blur is what stops a tap from drawing one); Windows High Contrast; a real speech engine (jsdom has none, so the narrator is tested against a fake).
- Mark-as-read-while-scrolling has no jsdom test (the virtualizer has no layout there); it was not exercised in the browser pane either.
