# Changelog

All notable changes to Kipple are documented here. The format follows
[Keep a Changelog 1.1.0](https://keepachangelog.com/en/1.1.0/) and the project adheres to
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

Changes not yet in a release are one file each in [`changes/`](changes/); they are folded into this file when a release is cut.

## [2.0.4] - 2026-12-26

If your Kipple once ran without a password, or its library came from someone else's backup, make a new app password for your sync apps, and look through your feeds and Settings, Advanced, Address and access.

### Added

- Feeds: a message at the top of the app says when Kipple could not save what it fetched, for example because the server's disk is full.

### Changed

- Edit feed: a failing feed on your own network says which option it needs.
- Feed health: of the fetch log entries kept beyond 14 days, such as a moved address, each feed keeps the newest 50.
- Feeds: Kipple keeps at most 10,000 feeds and 1,000 folders, and a library that already has more keeps them. An import lists the feeds it had no room for, and a file with more than 10,000 feeds is refused.
- Settings: in open mode (no password), setting a web password also ends the app password and puts Address and access back to its defaults, in the browser or with `kipple password`. Proxy addresses and Cloudflare Access cannot be set in open mode.
- Settings: for **Days you can restore removed articles**, Kipple keeps up to 64 MB of each feed, the articles removed last. A feed with a lot of text can keep fewer days.
- Command line: `kipple restore` lists what else a backup has before you confirm, such as feeds that may reach your own network, address and access settings, or an account without a password.
- Restore in the setup wizard: the unsafe options of feeds are turned off, and a new password also ends the backup's app password. Turn the options on again in Edit feed where a feed needs them, and make a new app password for your sync apps.
- Restore: the app password of a backup restored with this version ends when you first change the web password. Make a new one for your sync apps then.
- Search: the first 512 KB of an article's text are searched.
- Settings search: the first 12 words you type are used.
- Feeds: an address that a site gives by itself, such as its home page or the place its feed moved to, is kept when it has at most 500 characters. A feed that moved to a longer one is still read there, keeps the address you have, and says so in its fetch log.
- Stats: a range that holds more than 300,000 opened articles is not added up, and the screen asks for a shorter one.
- Library: the HTML of all stored articles is cleaned again in the background after the update, and after a restore, which takes a while in a large library. Until that is done, each article is cleaned as it is opened or synced.

### Fixed

- Feeds: an icon is shared only among feeds of the same site. When a feed's home page leads to another site, the icon found there is used for that feed alone.
- Command line: a `kipple restore` that was cut off while it replaced the library, by a power cut for example, is finished at the next start.
- Restore: a library from a server whose clock was more than two weeks ahead fetches its feeds and does its nightly work on time.
- Status page (`/_status`): **Sign out** also removes what Kipple keeps on the device for reading offline, as it does in the app, and a sign-out that fails says so.
- Sync apps: a star or an unread mark on many removed articles at once brings all of them back. A request that breaks off on the way changes nothing.
- Reader: in some feeds, what follows an embedded video keeps its paragraphs, links and pictures, also in articles already stored. A Google Reader compatible app may list such an article as changed once.

### Security

- Edit feed: a login typed with a new address is saved only for a feed on that server, and never goes from https to plain http. Moving a feed to another server, or from https to http, removes its saved login.
- Settings: changing the web password also renews the sign-in of the browser you change it in.
- Reader: requests for pictures name Kipple and its version, and leave out its public address.
- Restore: the contents of a backup are checked before it replaces anything, and a backup zip from an older Kipple is first upgraded on a copy.
- Feeds, web pages and pictures: a connection to another site has fixed limits for its time and size, and few stay open unused.
- Sync apps: Kipple answers at most 16 requests at a time, and the others wait for their turn. What you change in the web app is saved ahead of a long line of changes from a sync app.

## [2.0.3] - 2026-12-25

### Added

- Command line: `kipple help`, and `--help` with any command, lists the commands and their options, and `kipple --version` prints the version.

### Fixed

- Add feed and Edit feed: the check of an address that leads to a large feed goes before the large feeds that are being refreshed.
- Add feed: a first fetch that takes long says how it ended while the dialog is open.
- Command line: `kipple address clear` says which entries were already empty.
- Command line: `kipple address`, `api-password` and `import` create no folder when the one given with `--data` does not exist.
- Edit feed: Enter saves, also in Edit saved search. An empty Title shows the title the feed gives itself, and Edit address opens with the whole address in view.
- Feeds: on a phone and at larger text sizes, the move, star and edit buttons go under the name of a feed or folder that needs the room. The reason a feed has trouble and the next try are shown whole.
- Feed health: the fetch log gives the reason in the same words as the feed itself.
- Unread: articles marked with **Mark all as read**, **Mark above as read** or **Mark below as read** stay out of the list when they load late.
- Log: a page that is closed or reloaded while it loads writes no errors to the log.
- Reader: the text of a web page that is too long to keep whole ends with a line that says so.
- Lists: a mark or star made while new articles load, or while the article itself loads again, stays.
- New articles: the number leaves out articles beyond the feed's limit.
- Sidebar and article list: dragging the edge saves the width once and works right after a double-click has reset it, and that reset lasts after a reload.
- Reader: the message that a web page could not be loaded goes away when you leave the article. When Undo cannot change how a feed opens, the message names the feed.
- Reader: a screen reader names the Star button Star and says whether it is pressed.
- Reader: with Larger buttons, the article toolbar stays on one row on a phone at the default text size.
- Search: the list beside an article opened from a search is headed "Results for" and the search.
- Cards: the outline of the selected card is whole.
- Sidebar: the feed or folder whose list is open is marked in the tree and in Favorites.
- Account & Devices: a backup's download link that has expired is taken away, with a line saying to export again.
- Keyboard: after a message is answered, or a filter, a saved search or a device is deleted, the focus goes to the list.
- Settings search: the word Found is in view over a setting that is as tall as the screen.
- Settings: "One per line" stands before More, longer choices have more room inside their buttons, and resetting a device no longer names a keyboard setting.
- Large text on a phone: the themes, the keyboard keys in About and the line beside the buttons of a new filter take the full width, each on a row of its own.
- Offline: every screen can be scrolled until its last button is clear of the notice, as the article lists could.
- Offline notice: at large text on a phone, **Show changes** goes under the text, which had one word on each line. A long list of changes scrolls instead of covering the screen.
- Your year, Stats, backups, the fetch log and messages: counts are written with separators, such as 1,437, as in the rest of the app.
- Offline: a screen or dialog that cannot be downloaded leaves everything around it in place, and loads by itself once Kipple answers again.
- Feeds: the Add feed or Import dialog opened from another screen does not open again after Back or a reload.
- Setup: an empty username and an empty password are both named at the first press of Create my account.
- Headers: a word of the title is not broken over two lines, the count stands clear of the Show buttons on a phone held sideways, and Year and Share stand apart in Your year.
- Your year: in the shared picture no label runs out of its tile and no number touches the text beside it, whatever font the device has.
- Text size: at Largest, the titles of screens, the dates in Stats settings and the choices in Edit feed are shown whole.
- Search: Back from an article returns to the same place in the results, also when Enter was not pressed. The screen says why **Mark all results as read** is off until then.
- Unread: Undo, and a mark unread on another device, bring an article back to a list that was loaded again, or further, since. The list stays at the article you were at.
- Unread: a mark that finds no connection no longer replaces a newer mark of the same article.

## [2.0.2] - 2026-12-25

### Changed

- Add a feed: adding a large feed, or changing an address to one, asks you to try again when Kipple is busy with others.
- Feeds: large feeds are read one at a time. Titles and author names are cut after 2,048 bytes, and addresses longer than 4,096 are left out.

### Fixed

- Digest: a page left while a section was loading more is up to date when you open it again.
- Reader: on a phone, a list keeps loading when you open an article from it, go to the next one or go back.
- Lists: an article marked or starred while the list loads more keeps its mark.
- Lists: a reload soon after a picture did not load goes back to the same spot.
- Lists: on a busy phone, going back to the top of a list loads the new articles instead of only counting them.
- Lists: Undo after Mark above goes back to the place the list had, also on a phone when an article or another screen was open in between.

### Security

- Feeds and full text: fixed limits stop a feed or web page built to use up the server's memory or processor. Each web page is read in a separate process, which is stopped when it takes too long or too much memory.

## [2.0.1] - 2026-12-23

### Fixed

- Add feed: Allow addresses on my own network is switched off when you change the address to another site.
- Settings, Generate new app password: a copy that fails is told beside the password, before you close it.
- Phone: Next and Previous stay on screen when an article cannot be opened.
- Settings, Sync & Feeds: the preview for old articles says when nothing would be marked because the setting is off.
- Buttons: a button that turns off while it has keyboard focus, such as Clear image cache or Save, keeps the focus.
- Lists: closing an article puts the keyboard focus on that article in every layout, also after Next or Previous. Clearing the length picked, or the place searched, puts it on the heading.
- Delete dialogs: the one for a filter mentions a choice below only when there is one, and the one for a saved search says it leaves Saved searches.
- Dialogs: a message sent while a dialog is open, such as Copied in Your year, is shown in the dialog, not behind it.
- Digest: opening the page on a phone loads the first six sections, never all of them at once. (#1047)
- Search: Edit saved search updates that search, also with Enter; Save as new is a second button.
- Feed health: the keyboard keeps its place in the list when a repair takes the pressed button away.
- Feed health: the fetch log is in plain words with your local time, and a feed deleted in another tab leaves the list and is not counted as failing.
- Feed health: a long feed name wraps to a second line and leaves the table on the page.
- Feed health: the checkboxes in the table are easier to tap, and with a large text size the title and Search feeds show in full on a phone.
- Feed health: a failed name lookup is not called a missing address, a redirect Kipple refuses says why, and an old error is grey once the feed works.
- Feeds: a paused or gone feed has no Refresh now, which failed with "Something went wrong".
- Feeds: a feed row of several lines, such as one having trouble, has room above and below it.
- Feed health: a waiting feed says until when Kipple waits, and Try now, Refresh now, Retry now and an OPML import say which feeds were not fetched.
- Add feed: errors are in plain words that say what to do next, and the first fetch counts only the articles that are kept.
- Delete feed and Delete folder say how many filters are deleted too, and their button is whole at the largest text size.
- Lists: the articles of a deleted feed are gone when you next open a list, and on a wide screen the list beside an open article says the feed is not found.
- OPML import: the count of fetched feeds moves during setup, repeated feeds are named once, and an import where no feed could be fetched says so.
- JSON feeds: an entry with only an external link opens that link. Articles you already have get it when the feed next changes, if they are still in it.
- Dialogs and Feed health: a button that is busy keeps the keyboard's place, and so do Retry now and Show all.
- Edit feed: a login you save is tried at once, a value Kipple refuses says why at its field, and a feed that asks for a login says where to type it.
- Progress bars look the same everywhere and are readable in every theme and in forced colors.
- Dialogs and sign-in: the message about a field goes away when you edit the field.
- Settings, Filters & Saved Searches: the text, the cards and New filter have an even gap between them.
- Filters: a pattern that is not valid says what is wrong with it in plain words, and Restore in Muted lowers the count by one, without a dip.
- Settings: the two image cache sizes say what each one counts.
- Add feed: the message about an address goes away when you edit the address. (#1028)
- Lists: a shortened article summary ends in an ellipsis. (#1028)
- Search: a search you save shows Saved and Edit saved search at once. (#1028)
- Lists: on a narrow screen the selected Show tab is always in view. (#1028)
- Digest: reopening the page after its top article was read loads no extra sections. (#1029)
- Screen readers: a list that fills or returns to the newest articles after a refresh you asked for says List updated. (#1034)
- Dialogs: the buttons keep the same room below as above. (#1046)
- Gazette: coming back to the list no longer loads more articles before you scroll. (#1047)
- Article lists: an empty list says when no article is of the length you picked, with a link to show any length.
- Phone: coming back to the Gazette no longer pushes the header off the top of the screen.
- Lists: Home shows the top of the list, and End marks nothing read that was not on screen.
- Lists: marking an article unread no longer reloads the open list at the next article.
- Lists: a reload, the way back from an article or another screen, a turned phone and a changed layout setting return to the same article at the same spot in every layout.
- Lists: pulling to refresh is read out once by a screen reader. A feed never fetched offers Refresh now whatever the length picked, and the button keeps the keyboard focus.
- Unread: Undo of Mark above as read, or of Mark all as read, returns to the article you were on, and brings the articles back also after a look at another screen.
- Mark articles read as I scroll: articles you bring back with Undo are not marked read again until you scroll past them again.
- Settings: Enter sends every dialog and form that asks for your password, and Generate new app password has Show too.
- Restore from a backup: the pages say when the restored account opens without a password, and ask for the backup file once the old library is erased.
- Restore from a backup: a file Kipple refuses is described in plain words, with what to do next.
- Sidebar: at a large text size the icon beside Unread keeps its size, and the count takes a line of its own when it has to.
- Sidebar: opening a list with the keyboard leaves the focus on its feed or folder, also when an article was opened in that list before.
- Stats: the first article opened in a new Kipple is counted by its own reading time, and no note speaks of articles read before time was recorded.
- Listen: the whole article is read, a line names what is left out, and the controls stay in view and count paragraphs.
- Listen: an article in another language is read by a voice for that language when the device has one, and the page stops following the voice while you scroll elsewhere.
- Lists: titles and summaries in Hebrew, Arabic and other right-to-left scripts start at the right, and the tails of letters are whole.
- New and Share: a failed load says whether you are offline, and a link that was not copied tells you to use Open original.
- Reader: a wide table's caption is in view at the start of the table.
- Reader: a video without a preview picture has a link that opens its site.
- Reading appearance: Spacing shows no step while lists and reading differ, and the choices fit one row.

## [2.0.0] - 2026-12-14

Kipple 2.0.0 takes its settings from the app and the command line instead of environment variables, and reads feeds with a newer parser.

### Added

- Reader: an article open beside the list has a Close article button, and the list and sidebar resize handles show a grip. (#1004)
- Command line: kipple address shows the public address, host names, proxy addresses and Cloudflare Access, and kipple address clear empties them when a wrong entry locks you out. (#1018)
- Settings: four server settings under Advanced set the log detail, the logging of sync app form values, the number of feeds fetched at once and the number fetched at once from one site. (#1018)
- Feeds: Delete empty folders in the actions menu and in the OPML import result lists every folder with no feeds by its full path, says how many filters go with them, and deletes them in one step. (#1007)
- Sidebar: a feed opens its menu from a right click, a long press, the Menu key or Shift+F10. (#989)
- Feed health: Delete feed is in a feed's menu and asks before it deletes. (#1006)
- Themes: seven more colorways, Legal pad, Celadon and Terracotta for light and Evergreen, Plum, Oxblood and Deep sea for dark, under More themes.
- Reading fonts: nine more, Host Grotesk, Inter Tight, Open Sans, Unbounded and News Cycle (sans-serif) and Neuton, Spectral, Castoro and Gelasio (serif).
- Settings: a search field finds any setting or action by name, description, option or common word, and opens its page with the control marked. (#1005)
- Settings: choose which entries the sidebar shows at the top, put them in your order, and add Feed health, on each device. (#1011)
- Sidebar: the sidebar collapses to the icon rail at every width that has one, and the choice is kept on this device. (#1009)

### Changed

- Feeds: some Atom articles are stored again in a cleaner form, with escaped text shown as written, and a Google Reader compatible app may list them as changed once. (#1000)
- Building from source passes the version, commit and date with `--build-arg` on `docker compose build`; no environment variable is involved. (#1020)
- Settings: Spacing changes only space, in every layout, and each of the five steps is larger than the one before. Dense and Snug lists show two summary lines, Headlines rows at Relaxed and Airy are shorter with a mouse, and Medium article width is a fixed 66 characters. (#1013)
- Feeds: after the upgrade a few articles from unusually written feeds may appear once more as new, such as a podcast episode known only by its file in a feed that sets a base address, an entry whose id or link holds an XML comment, or an id, link or title over 2,048 characters; the rest are rarer forms of the same. Author names that contained an XML comment and links inside some Atom content are corrected once, without marking the article changed. (#1000)
- Feed health: a feed's menu now has the same items as the feed menu elsewhere (Edit feed, Refresh now, Mark all as read, Open website, Move to folder) beside Fetch log, Pause or Resume and Reset trimmed-unread count. (#989)
- Feeds: Feed index is renamed Latest by feed. (#1010)
- Sidebar: a folder with nothing in it says Empty. (#1014)
- Stats and Your year: blocks that repeat their title lose the extra text, Sources has a Stars measure in place of the Most starred sentence, and Your year shows Busiest day, hour and month as one card. (#1012)
- Settings: the Stats group is named Stats settings. (#998)

### Deprecated

- Configuration: refusing a start that still sets the 1.x KIPPLE_DATA or KIPPLE_ADDR, and copying the old tuning and logging variables into Settings, ends in 3.0.0. Remove the old variables from your compose file or .env before then. (#1020)

### Removed

- Configuration: Kipple reads no environment variable; the listen address and data folder are the --listen and --data flags of serve, and the image needs neither. A start that still sets the 1.x KIPPLE_DATA or KIPPLE_ADDR to anything but its default is refused with what to change, and the old tuning and logging variables are copied into Settings once. (#1020)

### Fixed

- Feeds: an article whose link had stray spaces after the address opens at the right page and stays read or starred as it was. (#1000)
- Settings: Tab right after changing the days in "Mark old articles as read" moves to the next control. (#993)
- Digest: a new page counts a folder that gained its first unread article while changes were waiting to be sent. (#990)
- Digest: a folder that has only articles waiting to be counted now shows its error and a Retry when its first load fails. (#990)
- Reader: an empty feed says "No articles yet" on Unread as well as All and offers Refresh now. (#999)
- Reader: links in an empty list, such as Show all articles, are 44 px tall. (#996)
- Feed menu: Mark all as read marks only the articles that were there when you opened the question; one that arrives while it is open stays unread. (#988)
- Forced colors: keyboard focus on a ticked checkbox, an on switch, the current link and a checked menu item shows a ring that differs from the state outline. (#987)
- Reader: a busy answer to a full-text request says the site is busy and for how long. (#991)
- Reader API: a feed whose site address is its own feed file gives an empty htmlUrl, as the web app does. (#992)
- Feed health: in Select mode on a phone the title is shown whole, and every sort button is at least 44 by 44 px. (#997)
- Reader: an empty list says "Loading new articles" while it loads them, and does not count new articles read meanwhile. (#986)
- Reader: the count of new articles has more room above it. (#983)
- Sidebar: the icon rail scrolls on a short landscape screen, so Settings stays reachable. (#994)
- Sidebar: a saved search's results mark only its own row, not Search as well. (#985)
- Settings: a choice you are pointing at, but have not picked, no longer looks picked. (#984)
- Lists: an article whose feed declares only a tiny picture shows the larger lead picture of its page once the page has been read. (#1008)
- Feeds: a picture a feed names at a declared size under 300 px ranks behind the pictures in the article body. (#1008)
- Lists: a lead picture is shown at its own size when it is too small to enlarge cleanly, and a very small one is left out of the large frames. (#1008)
- Reader: on a short screen, the message after switching an article's text is one row and stays clear of the line that switches back. (#995)

### Security

- Built with Go 1.27.5, which fixes security advisories in the standard library, and updated to golang.org/x/net 0.64.0.

## [1.8.1] - 2026-12-05

### Added

- Reader: the article title links to the original page, a new line under the byline links to the site, and Open original is repeated at the end of the text. (#968)
- Feeds: one feed menu (Edit feed, Refresh now, Mark all as read, Open website, Move to folder, Delete feed) is on every feed row of the Feeds screen, on each block of the feed index and in the list of a single feed. A long press on a feed row opens it. (#969)
- Settings: About shows the service worker's state and offers Reload when this page and the server have different web builds. (#967)

### Changed

- Reader: an article its feed cuts short opens on the web page, and a line under the byline says which text is showing. Switching it applies to the whole feed, with Undo. (#970)
- Feed editor: full text can be Automatic, Web page or Feed text. (#970)

### Fixed

- Feed index: going back from an article keeps your place when the page is slow to draw. (#969)
- Feeds: an Atom entry whose title or content is binary data no longer shows garbled text.
- Buttons and choices: a tap or a click leaves no focus ring behind, and the arrow keys show one in Safari. In a row of choices each one has its own rounded corners, and its outlines follow them. (#971)
- List: new articles load by themselves at the top of the list; further down, the title bar counts the ones above you and pressing the title loads them, in place of the floating button. (#966)
- List: opening Kipple, or returning to its tab, after 5 minutes or more away shows the newest articles, unless an article is open: it keeps the list's place however long you were away. A press anywhere on the list's title goes to the top. (#965)
- Stats: the Longest read link has a full-size tap area on a touch screen.
- Updates: Kipple loads a new version by itself when it is opened, or looked at again after 5 minutes, in place of a notice. A sign-in page met during an update is not kept on the device. (#967)
- Reader: reading times count each Chinese or Japanese character as a word; stored articles are recounted once at the first start. After going back to an earlier version and updating again within a few minutes, reading times of articles fetched in between can stay counted the old way until they are fetched again.

### Security

- Reader: the library that cleans article HTML is updated, closing two published security advisories.

## [1.8.0] - 2026-11-16

The database schema changes in this release, so take a backup before updating: going back to an earlier version needs a database restore.

### Added

- Settings: About lists the keys that work, for lists, the sidebar and Esc, and shows them even when the version details cannot be loaded.
- Feeds and sidebar: Collapse all folders and Expand all folders, remembered on the device.
- Digest: in an Unread list, each section heading shows its unread count, and a Mark section read button marks that section read with an Undo.
- Feeds and sidebar: with more than a dozen feeds, a Find a feed field keeps the feeds and folders whose names hold what you type, says how many it shows, and clears with Escape.
- Import: a large file offers Start fresh, which fills Mark older articles as read with 7 days.
- Digest and Gazette: on a device whose only pointer is a finger, every story has a Star, and the first time one opens a caption says to press and hold a story for more actions.
- Windows under 1100 px wide: the sidebar is a narrow rail of icons with a Show sidebar button, and the choice is kept on this device.
- Stats: while no time zone is chosen and this device's zone is not UTC, Settings > Stats and the Stats screen offer to use this device's zone, and "Not now" is remembered on the device. Nothing is saved until you press it.

### Changed

- Reading: article responses of the web app are smaller, since markup is no longer written as escape sequences.
- Feeds and sidebar: folder and feed unread badges show the number, as 1.2k above 999, instead of stopping at 99+. The tab bar keeps 99+.
- Digest: sections cut by reading time load faster on large libraries. This update changes the database schema, so going back to an earlier version needs a database restore.
- Lists: Editorial and Cards rows are shorter on a phone, with a wider, flatter picture and the star and More buttons on the source line. On a touch screen the buttons are out of view, since swiping and long-press do the same, and stay reachable from a keyboard or screen reader.
- Feeds: the web app keeps each feed icon for a year and fetches it again only when the icon changes.
- Feed index: each feed shows its unread count, a menu with Mark feed as read (with Undo), and in sidebar order a Jump to a folder list; the menu button is visible on touch screens.
- Mark as read: marking one feed or folder read is faster for feeds with many removed articles. This update changes the database schema, so going back to an earlier version needs a database restore.
- Feed health: the summary counts each feed once, as needs attention, moved, paused or working, so the numbers add up to the total.
- License: Kipple is under the MIT License, which the Open Source Initiative approves.
- Reader: an open list shows the "N new articles" pill, quietly, when a scheduled check or a newly added feed brings articles it does not hold, and the unread count in the header follows.
- Trimmed-article cleanup: the nightly purge of expired article copies reads less when many older records remain.
- Reader API: feed icons are public and clients keep them for up to a year, also after the icon address setting is turned off, and fetch them again only when the icon changes.
- Reader: below 1100 px wide the article list takes no more than leaves the article 480 px, unless you have dragged it to another width.
- Reading time and the reading-length filters count the text shown: the full-text extraction when full text is on for the article, the feed's own text otherwise.
- Refresh all and retention runs: feeds that are due soonest go first.
- Reader: long lists, the Gazette, the Digest and the sidebar do less work when a count changes, a row menu opens or a page scrolls.
- Saved searches: the sidebar badge shows a count for searches with very many matches too, up to 999+. (#901)
- Lists: an article whose feed date is later than the time it was fetched is listed as of its fetch, not above articles fetched after it. Existing articles are moved to the same rule. (#910)
- Feed list: opens faster on libraries with many starred articles.
- Stats: the chart hint says "Select a bar" instead of "Tap a bar".
- Performance: opening or starring an article, loading the app and the live unread updates do less database work, and the updates are smaller. (#901)
- Settings: Show swipe tips again also shows the press and hold caption of the Digest and Gazette again.
- Your year: the cards stand in two columns on a wide screen. Feeds: the Feed index and Feed health rows end in a chevron. Setup: the account step describes apps that connect to Kipple in plain words.

### Fixed

- Reader: a long unbroken word wraps at the edge of the article, and the article toolbar wraps on a narrow window.
- Reader: marking thousands of articles read does not freeze the tab.
- Server: at most 512 connections are served at once; a new one takes the place of the oldest idle one.
- Offline reading: a page of very large articles is cut at 8 MiB of content and continues with the next page marker.
- Reader: unread counts stay correct after opening an article, without reloading the app's data.
- Settings: devices with the same name show when each was first used, in the row and in the Copy and Forget buttons, and the confirmations name the device by when it was last seen and first used.
- Dialogs: every dialog is marked modal for screen readers, and Apply retention now closes with Close when there is nothing to remove.
- Digest: coming back within thirty minutes shows the page as you left it.
- Lists: the links in an empty list (Show all articles, Add a filter in Settings) are at least 24 px high.
- Feeds: entries with no guid that share one link and have different titles are all kept, and an entry keeps its article, read state and star when other entries start or stop sharing its guid or link; entries that share a link and a title still count as one.
- Feeds: an article dated at or before the very start of 1 January 1970 (UTC), in any time zone, counts as having no date, for articles fetched from then on; stored articles keep their date.
- Events: after a reconnect, every missed event the server still holds (up to 500) is replayed.
- Sidebar and Manage feeds: a favorite folder with hundreds of feeds draws 300 rows at a time, with a Show more button and more as the end of the list comes near.
- Feeds: the retry with a browser User-Agent shares the fetch's 20 second limit.
- Feed index: reloads only after a mute, an un-mute, a restored article, a changed feed or a gap in the stream.
- Feed index: a library of hundreds of feeds draws 300 at a time, with a Show more feeds button and more as the end of the page comes near, so the page opens quickly.
- Feeds: a document with a charset instruction inside it, or with a flood of elements, attributes, entries or namespace declarations, is refused as a parse error instead of being read into memory.
- Feeds: a document with one start or end tag of more than 1 MiB of markup outside its quoted values is refused as a parse error instead of being read into memory.
- The Unread list that a first-time reader lands on fills by itself when the starter feeds finish their first fetch, instead of staying on "All caught up" until it is left and reopened.
- Settings: the reading-font list leaves out fonts of the device that this device does not have; a chosen one that is missing stays, greyed and marked "(not installed)".
- Feed health: Try now is named "Try now, <feed>", long addresses wrap, and Tab goes from a feed's menu to its repair buttons and Details.
- Feed health: a library of hundreds of feeds draws 300 rows at a time, with a Show more feeds button and more as the end of the page comes near. Select all still takes every feed that matches.
- Feeds: a single entry's HTML is cut at 2 MiB before it is cleaned, and an article extracted from a page with more than 60,000 elements is refused without being parsed; a fetch that cuts an entry notes it.
- Lists: scrolling to later pages no longer adds articles that arrived after the list opened; they come in with a reload or the "n new" pill.
- Reader: when a refresh you start ends, the open list looks for articles newer than it loaded with (including ones fetched on schedule since) and offers them in the "n new articles" pill. They load by themselves only when you are at the top with no article open, no row focused or selected and no menu or dialog up. A list you are part-way down, or are working in, is never moved.
- Reader: an article that is not saved on the device and is opened with no connection says "You're offline", with Back and Try again.
- Import: an outline file with very long folder names or deep nesting is read in bounded memory.
- Import: the report lists at most 1000 refused folders and 1000 merged folder spellings, and counts the rest.
- Full text and images: the limits on simultaneous requests count a site, not each host name, and the next full-text slot goes to the feed with the fewest extractions running.
- Show and sort: Pictures is greyed, with the reason beside it, in the layouts and the search it does not change.
- Search: a relevance-ordered content page that is cut at its size limit continues from the rank of its last article without running the search again. (#906)
- Reader API: an article longer than 500,000 bytes is cut before the tag or character reference the limit falls in, so a client never receives a body that ends inside one.
- Reader: at the larger text sizes on a wide screen the article column keeps about 45 characters per line, with the list giving up width to it.
- Reader API: icon addresses carry a signed part, so only addresses from the subscription list are served.
- Reader API: a sign-in attempt waits its turn before its password is checked, including a remembered one.
- Reader API: marking a whole feed or folder as read is done in short batches, so a large mark-all no longer holds up other writes.
- Reader API: a client that downloads item ids or contents slowly no longer holds a database read connection while it does.
- Setup and feed icons: an uploaded backup that breaks the check is refused, and an icon lookup that breaks is recorded as failed and retried later, instead of stopping Kipple.
- Restore: a restore confirmed in the browser is installed only once the backup's record of how its articles were cleaned is removed, so every article is cleaned again at the first start; if the record cannot be removed, the start stops and the restore is tried again at the next one.
- Feeds: a Retry-After from a redirect target delays only the feed that was redirected, not other feeds on the same host.
- Settings and Stats: the focus ring on a choice in a segmented control stays clear of the control's border and reaches 3:1 in every theme.
- Offline launch: the stored app shell follows a change to the images setting.
- Sidebar: Favorites, Saved searches and Feeds are labels, not headings, so a screen reader meets the screen's title first.
- Stats: the JSONL export is compressed for clients that accept it.
- Reader and lists: the loading placeholders for an opening article and for Editorial, Cards and Inbox rows match the height of what replaces them, so the page stays still while it loads.
- Images: an original sent while its thumbnail is still being made, or for a refused one, is no longer kept on the device in the thumbnail's place; copies already kept are cleared once on update.
- Your year no longer says "Nothing read" when your browser's date is behind the statistics time zone. The summary now accepts a start date alone and runs it through today in the statistics time zone, and Your year asks for the current year that way.

### Security

- Feeds: Kipple refuses to connect to the Azure host agent address 168.63.129.16, as it does for other addresses only the machine itself can reach.
- Built with Go 1.27.4, which fixes a vulnerability in the standard library (GO-2026-6859).

## [1.7.0] - 2026-11-08

### Added

- Lists: tapping the list header scrolls back to the newest stories, and a list left in the background for 30 minutes or more opens at the top.

### Fixed

- Lists: the pull-to-refresh indicator has a solid background and no longer shows the rows behind it.
- Server: a Host header with an IPv6 address written without brackets is no longer taken for the https public address.

## [1.6.0] - 2026-10-27

### Added

- Feeds: a Feed health row on the Feeds screen, and a Feed health link in Settings > Sync & Feeds.
- Weekly audit: a Currency section lists whether CI is green, the latest release is signed, the pinned runtimes stay supported for 180 days, and Dependabot and scheduled workflows are current. It appears in the audit issue while an advisory is open, is refreshed in place without a notification, and is always in the run summary. (#820)

### Changed

- Reader: with no feeds, the list header hides Length, Layout, List actions and Oldest first. Settings: the "Try a different number of days" field is a number control with Decrease and Increase buttons. (#627, #617, #686)
- Headers: list, Search, Stats and Your year titles wrap to two lines and the controls drop to their own row for a long name; the list header's controls have tooltips, the feed arrows name the feed they go to, a refresh draws a thin line under the header instead of changing the menu button, the Show tabs scroll sideways at large text instead of wrapping, and Stats sources and Your year show feed names whole. An empty feed says "this feed". (#639, #614, #617, #628)
- API: GET /api/catchup takes an optional mark and counts against it instead of the saved one. (#737)
- Lists: the header filter that keeps one length is named Article length.
- Backup: the export zip is built about twice as fast on a large library, at an archive about 2% larger. (#807)
- Settings: deleting a filter or a saved search names it in the confirmation, every Cancel button looks the same, and the Articles section marks each setting This device or All devices.
- Feeds, Settings: Delete folder and Run setup again use the same danger look as the other destructive actions, and the error text under a failing feed in Feed health opens from the shared Details disclosure, a bordered row taller than the old link. (#851)
- Layouts: the Coffee break is now Reading time, a third choice for the Digest's Sections next to Folders and Feeds. It is available on Unread and greyed with the reason on other lists, which show folders. A device that used the Coffee break as its layout, or as a list's layout, opens the Digest cut by reading time; the update rewrites stored device profiles and the new-device defaults once.
- Escape closes the open article and returns to the list at every screen width; beside the list, focus returns to the article's row.
- Lists: Refresh is in List actions on every screen width, and the Settings icon left the list header on wide screens.
- Interface: icons are one of two sizes, 16 or 20 px, including the tab bar. (#853)
- Settings: the server image group is named Image cache.
- Layouts: the layout menu, named Show and sort, is one list of the seven layouts, each with a small picture of it and a short hint, above Order, Group by and Pictures. Settings and the per-feed and per-folder layout choices list the layouts in the same order with the same hints.
- Loading placeholders: a list waits a moment before showing one, then draws rows in the shape of the layout it is loading, and Stats and Settings show their heading at once. (#612)
- Notices: every notice, the Undo one included, has a Dismiss button.
- Feeds: the OPML import dialog and the first-run button say "Import feeds from a file (OPML)", as the Feeds menu does, and a folder move that fails says what could not be done and why. (#759)
- Layouts: Order and Group by stay in the layout menu in every layout. Where a layout sets its own, they are greyed with the reason, and so is the Oldest first button in the list header.
- Settings: one Pictures setting, Show or Hide, replaces Thumbnails in Inbox and the Digest images switch. It is in Settings, Appearance, Lists and in the layout menu; a device that had either one off keeps pictures hidden, and the update rewrites stored device profiles once. A tab opened before the update shows the old picture setting until you reload it.
- Reader: the row menu and the article's More menu share one action list in one order, Star fills in the row menu when starred, Share is offered only where the browser can share, and Feeds: a folder's Mark all asks first, naming how many it marks. (#613, #656)
- Helper text: descriptions that repeat their label, "tap" or "click" hints and reassurance are gone from Settings, Feeds, Add feed, Import, Filters, Stats and the setup steps. The text of some settings in the API is shorter too. Reasons a control is disabled, limits and what happens to your data stay.
- Container image: built on Node 24 and run on Debian 13 (distroless), both still receiving updates. (#819)
- Edit feed and Show and sort: a value that follows another reads "Same as Settings (Cards)", or "Same as Tech (Cards)" when a folder sets it. (#670)
- Settings: the Forget and Copy buttons of each device and the three resets have different names, and the text size buttons and the sync address wrap without clipping or breaking inside a word. (#632)
- Settings: a setting stored on the server shows "Saved" beside it, text settings save with Save and Revert, and a number that is not valid goes back to the saved one with the reason once you leave the box. Appearance controls that only change this device apply at once and show no mark. (#682)
- Settings: each setting shows one sentence of help with the rest behind More, and Preview under "Mark old articles as read after" opens a dialog that holds the field for trying another number of days. (#685)
- Settings: the theme has a mode control (One theme, Follow device, On a schedule) above swatch grids for the day and night themes. (#684)
- Setup and sign-in: the account step asks for a username and password first, with Restore from a backup as a link under Create my account and the no-password choices under Other ways to sign in. The sign-in form shows the Kipple icon, puts a wrong password under the password field, says how to reset a forgotten password, says You signed out. after you sign out, and focuses the username when you come back. (#699, #702)
- Stats: export and delete are in Settings only; the Stats screen links there.
- Lists: on a tablet or a wide window the rows and the list header sit in one column no wider than 42 rem, in the Digest, Coffee break, New and Feed index pages too, and the Oldest first button stays in the header from 820 px up at any window height. The Gazette's headlines follow the text size, and a picture-lead headline there is now the large heading size (it was a fixed 1.625 rem).
- The time zone is empty until someone chooses one, and Kipple uses UTC meanwhile, so an explicit choice of UTC is no longer mistaken for "not chosen yet" when setup ends.
- Wording: one name each for Spacing (was Density and List spacing), Edit feed (was Manage this feed), Stats (was Statistics) and Your year (was Wrapped). Layout hints say what each layout is for, the Spacing help names the layouts that ignore it, and the folder, row and catch-up Mark all labels share one wording.

### Removed

- Feeds: the Unread, All articles, Starred and Muted rows are gone from the Feeds screen on phones.
- Lists: the default star in the layout menu shows on feed and folder lists only; on the other lists the layout choice is the device default.
- Settings: the Titles only in lists switch is gone; choose the Headlines layout instead.

### Fixed

- Lists: Back focuses the row you opened, not one you only touched to scroll; the Gazette keeps your place through a fling, a context menu or a story that moves; the short Search layout scrolls the screen first with the keyboard, and the swipe tip follows the main pointer. (#710, #736, #749)
- New page: an article opened by address counts what is new after the mark in its link, and going to the page itself starts a fresh visit. (#737)
- Address checks treat an IPv6 address with a zone suffix like the same address without one. (#799)
- Forms: the sign-in error, the filter editor's "Tick at least one part" and word notes use the standard error styling, the Listen speed menu matches other fields, and the Show button of a password field keeps acronyms such as API.
- Sync API: `nt=0` and `c=0` on stream/items/ids and stream/contents mean no upper bound and no cursor, instead of an empty list.
- Sync API: mark-all-as-read ignores a timestamp that rounds to zero. (#799)
- Feed health: Retry now shows its progress and has a Stop button, ends when you leave the screen, disables Resume, Pause and Delete while it runs, and no longer counts a request that never reached Kipple as a failed feed. It says why it is off when only paused feeds are ticked. On a phone the feed names stay put when Select turns on. (#759)
- Phone tab bar: the current tab's bar sits clear of the icon and the unread badge at every text size, and on a short screen the tabs keep their places when the unread count changes. (#778)
- Unread badge: the dot in "Dot only" mode keeps its color in Windows High Contrast (forced colors). (#855)

## [1.5.1] - 2026-10-25

### Added

- Feed health: with no feeds it offers Add a feed in place of an empty table. (#617)

### Changed

- Reading appearance: the theme choice is named Follow system, the smallest text size Small, and the Settings section Reading appearance. (#652)
- Reader: on a touch screen, Reading appearance opens as a short sheet with the start of the article still in view; a tap above it closes it. Beside an open article it is only in the article toolbar. (#652)
- Feeds: the header has Edit, Add feed and a feed actions menu; while editing it has the saved note, Done and the menu. The menu groups its items under Organize and Files. (#668)
- Feeds: a folder's dialog is titled Folder settings, an empty folder says Empty in place of an unread count, and read folders are no longer dimmed. (#672)
- Feed health: the selection bar has Retry now, which fetches the selected feeds one by one and says how many still fail. Delete is red on the selection bars of Feed health and Feeds, and the Feeds bar says Move. (#673)
- Feeds: edit mode has a Show move buttons link beside the reordering help, and hides Add feed until Done. (#675)
- Feeds: the menu items are Import feeds from a file (OPML) and Export feeds to a file (OPML). The import dialog's file picker looks like the other controls and its days field says what it does. (#676)
- Stats: the page keeps one readable column width on a wide window. (#761)
- Stats: a failed refresh or comparison says why, and every empty section uses the same words. (#761)
- Reader: an article ends with its place in the list and a Next button naming the next article, and Next is off at the end of the list. Previous and Next use up and down arrows, and the phone's Back button is named Back. (#650, #653)

### Removed

- Feed health: the database and backup sizes under the table are gone; Storage in Settings has them. (#674)

### Fixed

- Feed health: turning Select on no longer moves the feed names in the table. (#673)
- Your year: with large text the Share sheet's buttons stack and stay inside the window. (#691)
- Add feed: Options stays open while the title is too long. (#735)
- Folder list: a folder's note about one failing feed says when Kipple tries it again. (#735)
- List header: with Large targets or a larger text size, its controls wrap to a second line in a narrow list column. (#757)
- Reader: a picture given only a width keeps its own shape when capped, and a caption starts under its picture. (#757)
- Reader: the feed name line above a right-to-left article sits on the right with its title. (#649)
- Reader: a code block or table that overflows only at a larger text size can be reached with the keyboard. (#757)
- Reader: a table cell of running text keeps a few words to a line on a phone, and the table scrolls sideways. (#757)
- Feed health: the last-success and next-fetch times show in one place on a failing feed's card. (#759)
- Stats: the activity chart for a long range starts at the first day with reading and, past about four months, shows one bar per week. (#779)

## [1.5.0] - 2026-10-25

Kipple gains new ways to read, with a New page, the Digest, Coffee break and Feed index layouts and grouping by day or week, and a design pass across the whole app.

### Added

- Library: a New pill before Unread opens a page of the unread articles that arrived since you last looked, the newest three for each top-level folder, with "N new" in its heading and "N more" to open the rest in place. The page remembers where you left off for the whole account; leaving it moves the mark, while opening one of its articles, reloading or hiding the tab keeps the mark where it was. (#39)
- Layouts: Coffee break groups unread articles by reading time (under 3 minutes, 3 to 7, 8 and up, unknown length), each group opening in place with "N more". Mark above and below work within a group, and rows per section and the image setting are shared with the Digest. (#39)
- Layouts: Digest is a page of sections, one per folder or feed, each with its first few unread articles and an "N more" button that opens the rest in place; sections load independently as you reach them. The layout menu sets, for this device, the section order (sidebar order or Quiet Feeds First), folders or feeds as sections, pictures or text only, and rows per section. (#39)
- Feeds: Feed index lists every feed as a block with its name (a link to the feed), its unread count and its three newest headlines, read ones included, in sidebar order or Quiet Feeds First. A feed that cannot be fetched says so in the words its own list uses; Feed index is a row in the sidebar and a link on the Feeds screen. (#39)
- Feeds: Feed actions has "Show only unread feeds" for the Feeds screen, with a note under the title that brings the full list back, and a folder's menu has "Mark all as read" for the folder and its subfolders, with an undo toast.
- Gazette: a story has the same menu as a list row, without Mark above and below, opened by a long press on a touch screen or, with a mouse, by the More button that shows on hover or the right-click menu. A story stays where it is on the page whatever the menu does, and the Gazette has no swipe. (#314)
- Lists: group articles under headers by day (the default), by week (Today, Yesterday, This week, Earlier) or not at all, under Group by in the list options menu, for this device or for one feed or folder; the choice syncs with the device profile. (#39)
- Site: a page description and a robots.txt that asks every crawler to stay away; the web build ships source maps, which let a stack trace in the browser tools name the real source files. (#466)

### Changed

- Reader: the default article column holds about 66 characters of the reading font at the Standard density, wider for wide fonts and narrower for narrow ones. Narrow and Wide are unchanged. (#616)
- Reader: the feed name above an article's title opens that feed's list; Share is a toolbar button, Mark as read and unread are in the More menu, and More is the last button.
- Reader: one text size looks the same in every reading font, each face sized to a common x-height. (#654)
- Reader: article headings follow one scale from the title (1.75 rem) down to h3, all in a medium-bold weight, and balance their lines. (#646)
- Reader: a tall picture in an article is capped at 70% of the window (40 rem at most) and centred when it stands alone on its line, while icons and pictures inside a line of text keep their own size. (#648)
- Reader: article paragraphs wrap without a one-word last line, table headers start-align, and short and numeric table cells stay on one line, with numbers on the end edge. (#655)
- Errors: failures name the action and the cause in three phrases: "You're offline" (the browser has no network), "Kipple can't be reached" (no answer, or a proxy or tunnel error in front of a Kipple that is not running) and "Kipple's server had a problem" (an error from Kipple itself). Warnings look different from errors, "Try again" is the one retry word, and an error toast clears when the same change later succeeds. (#704)
- Feeds: a feed that can't be fetched gives its reason in plain words, when it last worked and when Kipple tries again, on its empty list and its Feed health row, with Edit address and Try now buttons. Edit feed opens with the same reason and the address field focused, and the server's own error text is behind Details on Feed health. (#666, #667)
- Feeds: Add feed shows "Looking for a feed at..." while it works, keeps Title and Folder under Options, and offers the own-network option as soon as a private-looking address is typed. The empty library's "Add your first feed" opens it in place. (#671)
- Feeds: delete dialogs, in the same words on the Feeds screen, for a folder and in the feed editor, say how many articles go, whether starred articles stay in the Archive or go too, and that it can't be undone. The button names the outcome ("Delete feed and 312 articles"). (#669)
- Feeds: Edit feed is grouped into Basics, This feed's schedule and On this device. Every "use the default" choice reads "Same as Settings (every 30 minutes)" with its real value, Save is always "Save" and stays off until something changes, and the off switch is "Pause this feed". (#670)
- Feeds: a feed the site says is gone switches back on when its address is corrected, and Feed health counts it once.
- Feeds: Feed health has a one-line summary that doubles as the filter ("1 feed needs attention. 10 working.") and "Update list" in the header. (#674)
- Feeds: a plain visit to the Feeds screen shows the list with no help sentence, the header holds Edit, Add feed and the Feed actions menu, and Select is "Select feeds" in that menu. Favorites show a folder icon for folders and no "Feed" or "Folder" labels.
- Launch: when the app can't load, the failed screen stays up and asks again by itself with a "Trying again" line; it stops asking for causes that will not pass (a refusal, a rate limit) and waits as long as the server asks. (#705)
- Reader: Inbox rows lead with the title on up to two lines and put the source on the meta line, which is hidden in a one-feed list. (#657)
- Lists: Mark all as read asks first and names how far it reaches ("Mark all 214 as read", "Mark everything unread as read", "Mark all results as read"). Its dialog says which unread articles it marks, naming the Starred view or a reading-time filter when one narrows it, and reads "Mark all as read" when nothing is unread. (#656)
- Reader: marking the open article read or unread is announced aloud and shows no Undo toast, and the row menu and a swipe still offer Undo; the article says "Unread" only while it is unread. The list header and Feed health menus use the horizontal three-dot icon. (#651, #613)
- Lists: the swipe panel uses the menu's words ("Mark as read", "Mark as unread") and fits narrow phones. (#663)
- Navigation: the current page in the sidebar and the Settings list is marked with an accent bar and semibold text as well as the selection fill, and the current tab in the phone tab bar with an accent bar and a filled icon as well as color. (#610)
- Buttons: destructive buttons (delete, sign out, reset, forget) share one outlined red style whose hover thickens the border, keeping the red text on the page color. (#626)
- Forms: inputs, selects and option cards have a border with 3:1 contrast against the page in every color scheme, and the selected option card and segmented control are marked with tint and weight as well as an outline. (#609 #686)
- Forms: filter, setting and device-name errors, and the messages from the allow-my-own-network import step, show the same warning icon and message style as every other field error. (#609)
- Keyboard: focus is one two-tone ring everywhere, visible on any background and thicker with the high-contrast preference. (#619)
- Passwords: password fields have a Show/Hide button named after the field (for example "Show new password"), and setup, restore and the account settings drop the "password again" field. (#699)
- What's new: opens as a standard dialog sheet, and closing it with nothing focused puts focus on the screen's heading. (#627)
- Reader: Unread and New show their count beside the list title, and every list ends with a line naming it. (#661)
- Navigation: the sidebar and the tab bar use one rule for the current place (a feed's list and Feed health belong to Feeds, Your year to Stats), All articles has its own icon, and the sidebar's link to feeds is named Feeds. The Stats settings group is named Stats, and a source with no folder is called Uncategorized in Stats. (#638)
- Navigation: Back and Forward return focus to the row you left, also between two lists of the same screen. (#641)
- Navigation: the unread count on the landscape tab bar follows the Articles name, and the pane resize handles have a 24 px hit area outside the column. (#643, #631)
- Empty, missing and failed screens share one shape: what this is, why, and a next step. A library with no feeds shows one welcome that the reader pane, sidebar and Search do not repeat, an empty folder says it has no feeds, and an article that is only a title says so and offers the original. (#617, #647)
- Each screen announces its own loading. (#612, #625)
- A missing page, feed, folder, article, list or settings page says "<Thing> not found", with its own tab title and a way out. (#642)
- Settings: how often to check feeds and the days you can restore removed articles are a row of choices with Custom, like the other number settings. (#686)
- Offline: the offline notice says why Kipple is not answering (You're offline, or Kipple can't be reached), floats above the tab bar, and can list the changes waiting to be sent; a picture that fails offline says Picture not available offline. Error toasts show an alert icon, only one toast per kind shows at a time, and on a wide window they sit at the bottom left beside the sidebar. (#708, #709)
- Import: feeds on a private address or a local-network name (such as .lan) are listed once, in one place, with a single button that allows them all and a switch in each feed's settings; a feed on a public name whose file asked to reach your network keeps its own line. Turning on a feed's own-network access, from that button or the feed editor, fetches the feed at once. (#485)
- Phone: the first tab is called Articles and holds Unread, All, Starred and Muted; it opens on Unread and carries the unread count. (#421)
- Phone: held sideways, the list header keeps the title, the Show pills (a Show menu on a narrow screen) and the feed switch on one row, and the tab bar is one row of icon and name. (#420)
- Navigation: Feed health, the Settings groups and Your year go back with the same chevron before the title, which returns to the screen you came from. The Stats range that draws one bar per month is called Monthly. (#424)
- Phone: the list header has no Refresh button; pull the list down, or choose Refresh all feeds in the actions menu, whose icon spins while a refresh runs. (#422)
- Forms: choice cards (the options in Add feed, the filter editor, Delete filter and the setup steps) share one look: the chosen card is tinted, an unchosen one tints on hover, a focused one gets an outline and a disabled one is dimmed. A card with fields under it can be picked by clicking anywhere on it, and the plain choices in Delete folder are dimmed when disabled too. (#561)
- Reader: row buttons stay visible on touch screens and appear on hover with a mouse, decided by the devices you have. (#659)
- Reader: the Gazette layout marks unread articles with the same dot as the other layouts. (#658)
- Search: results use the list rows, show an N results line, offer Saved and Edit, and Mark all names the unread results it will mark. (#664)
- Settings: Layout lists each layout with a short description. (#564)
- Settings: each page has named sections and says once whether a setting is for this device or all devices, and the proxy settings sit in a folded section under Advanced, Address and access, with Other names for this server above it. Technical rows moved from About into the debug text, and the font switch reads "Also use it in lists and the sidebar". (#677, #678, #680)
- Settings: Account & Devices gains Sync apps (the address, your username and a new app password, the one name for what sync apps sign in with) and a Backup and data section with the storage figures (database, backups, image cache, unread total), Restore from a backup and Run setup again as a plain link. Restore from a backup erases the library after a password and phrase check, keeps a safety copy and opens setup on its restore step. (#679, #681, #674)
- Settings: changing the articles kept per feed, or Apply retention now, first shows how many articles would be removed. (#683)
- Setup: two steps, your account and your feeds, with nothing pre-ticked; the time zone comes from your browser and theme, address and app password are in Settings. The Skip buttons and Restore's Feeds only are removed, and a feeds file is imported from the feeds step. (#698, #700, #703)
- Forms: yes-or-no options in forms and dialogs (the feed editor, Add feed, Import OPML, the filter editor, Export statistics, Wrapped sharing and the setup wizard's feed step) are checkboxes that Save or the dialog's button applies. Switches remain for settings that take effect when flipped. (#286)
- Stats: with no feeds it says Add a feed first and opens the add dialog from the button. (#617)
- Stats: an empty library explains what counts as a read, and the daily bars and the heatmap show their day and number on a tap or the arrow keys. (#687, #688, #690, #696)
- Stats: Never opened sits under Sources, Export is the last section, and the Range is a select on narrow screens and large text. (#691, #692, #695)
- Stats: Sources is one list with a unit on every number, and Skimmed, Went to the original and Read rate are in each feed's sheet; folder rows show articles or time only. (#689, #693, #694)
- Menus: on a touch screen every menu (list options, reading time, a row's actions, the reader's more menu, the Feeds and Health menus) opens as a bottom sheet over a dimmed page. A tap on the dimmed page only closes the menu, the press that opens a menu never picks a choice, and menus are unchanged with a mouse. (#423)
- Your year: cards follow the order of the share image, a young year shows totals and one note without Share, and the Share sheet puts its options first. (#697)

### Fixed

- Screen readers: the refresh button says Refreshing as soon as you tap it, the "Marked unread" toast clears when you go to the next article, and empty lists and the Cloudflare Access state are not announced on arrival. After skipping the rest of setup, focus is on the list's heading. (#482, #499)
- Screen readers: a switch is named by its label alone and says why when it is off for a reason; add-feed and sign-in errors attach to their fields, which are marked invalid and take focus. (#497, #498)
- Screen readers: row buttons name their article ("Star: <title>"), article links start with the title, and the sidebar's Unread link reads its count once. (#500)
- Reader: articles in Arabic or Hebrew lay out right to left, with the title, byline and text each following the direction of their script. (#649)
- Reader: bulleted and numbered lists in articles show their bullets and numbers, with open circles for nested bullets. (#645)
- Reader: an article opens at once while list pictures are still loading (pictures load three at a time, near the screen), shows its title, source and picture from the list while its text loads, and after 8 seconds without an answer asks again once and then offers Try again; a failed article read retries once instead of up to three times. (#718, #754)
- Reader: a table in an article keeps its words whole and scrolls sideways when wider than the column (a one-column layout table wraps like text). Code blocks and tables wider than the column can be reached with the keyboard, are named for screen readers and show a shadow where more is hidden. (#621, #477)
- Feeds: deleting many feeds at once is one request; every selected feed leaves Manage feeds and your lists at once and its articles are removed on the server, even if you close the page. The dialog says it keeps going on the server, and "Delete the folder and its feeds" works the same way. (#486)
- Cocoa Mid: the selected row has a darker highlight, and its secondary text meets 4.5:1 contrast. (#491)
- Buttons: a destructive button keeps its hover cue while it has keyboard focus. (#728)
- Settings: the devices list shows a placeholder as tall as the name form, this device and one other while it loads. (#730)
- Feeds: editing a feed saved with an over-long address keeps its private-network and certificate exceptions when you stay on the same site. (#537)
- Settings: the Download data dictionary link in the Export dialog is a 44 px touch target on a phone. (#767)
- Feeds: a feed's or folder's list that still has articles says at the top when a feed in it can't be fetched, with the reason and a link to Feed health. (#511)
- Feeds: a feed address is measured at the length Kipple stores it, with letters outside A to Z in their longer web-encoded form and any fragment or surrounding spaces dropped. An address that fits once cleaned up is accepted, one that does not fit is refused at once with a message that the limit counts the encoded form, and a redirect to an address over the limit is noted in the fetch log. (#519)
- Feeds: a feed Kipple cannot fetch shows why: its row on Manage feeds shows the reason the last fetch failed, and its empty list says the fetch failed, with the reason and a link to Feed health. (#476)
- Feeds: an address over 4,096 characters, or with a server name over 253 characters (or 63 between two dots), is refused when it is added, edited or imported, with a message that says so. An OPML file of very long addresses does not grow the database or memory: none is stored, and each is listed in the import report with its reason. (#470)
- Feeds: when a feed's network exceptions (full-text extraction, image proxying) follow it to its bare or www. twin, a single-label name such as app has no twin, and neither does a public suffix such as co.uk. (#472)
- Reader: every layout draws a feed's icon the same way, a feed with no icon or one that fails to load shows a neutral letter tile, and an unstarred star shows at full strength. (#630)
- Feeds: Manage feeds and the sidebar do less work on a very long library, drawing fewer rows and rebuilding their lists less often, and the Down arrow in the sidebar tree focuses the right row when it draws more. (#516)
- Feeds: favorites on the Feeds screen show unread counts, and the feeds under a favorite folder show theirs. The "Unread badge" setting (Count, Dot, Off) and the 99+ cap apply to every row on the Feeds screen and in the sidebar, and a feed with nothing unread is dimmed.
- Feeds: an empty default folder is hidden on Manage feeds except in Edit, where it says that feeds added without a folder go there. (#469)
- Feeds: Manage feeds and the sidebar open quickly with thousands of feeds, drawing the first few hundred rows and the rest as you scroll, and Select all still selects every feed. Feeds that share a title show their address under it on Manage feeds, in the delete confirmation and in the sidebar, where it is part of the feed's name too. (#463, #484, #516)
- Settings: the device name field reads its error aloud with the field. (#728)
- First run: the pull compose file says to create your account before widening the port and does not call for Compose 2.24 (only the build-from-source file needs it). A password mismatch in setup is announced once, and the Manage feeds and filter-suggestion help says "Click" when you use a mouse. (#490)
- Keyboard: Next article, Previous article, Full text, Refresh all feeds and Oldest first keep focus on the button you pressed; beside the list, the article that arrives is announced. Enter or Space on a feed or folder in the sidebar opens it with focus still on it. (#492, #495)
- Keyboard: in the article list, Home, End, PageUp and PageDown move focus between rows and Space opens the focused row. After Next, Shift+Tab back into the list lands on the open article, and a focused card's ring follows its rounded corners. (#494, #390)
- Keyboard: the Edit feed sheet opens on itself, with Tab reaching its first field before the buttons. (#493)
- Keyboard: ArrowDown in the search field moves into the results, Home and End pick the first and last choice of a segmented setting, and the Reading appearance panel fits the window. (#495)
- Reader: the Full text button shows when it is on with an icon, a page with a check mark, as well as its tint. (#563)
- Gazette: an open article's Previous and Next follow the order the page prints its stories (the lead, the front page, then the sections), on a phone and beside the list. (#315)
- Sign-in: over https the signed-in marker cookie carries the __Host- prefix, which stops a parent-domain cookie of the same name from ending every launch in a 401; signing in or out clears the marker under the old name too. (#553)
- Import: the web import gives its own message for an empty file, a file that is not OPML, a file with only empty folders and a file naming an entity XML and HTML do not define, and a name like "&x;" never becomes a folder. Reader API clients and the import command refuse files with no feeds and files naming an undefined entity too, and a Reader API client importing an empty or folders-only file gets 400 and the reason. (#518, #467, #487)
- Reader: a long Inbox title stays within its row. (#615)
- Menus: open menus leave the rest of the page available to assistive technology and draw above toasts and the save notice. The Saved searches list is a group. (#611)
- Reader: lead pictures are cropped or fitted by their own shape, and rows without a picture keep a minimum height. (#662)
- Reader: reloading the page or reopening the app returns the article list to the article that was at its top, also when Back leads to the list from an article the reload opened and when you opened an article soon after scrolling. A list left at its top, a list whose top article has since left it, lists opened later in the visit and searches start at the top. (#481, #578)
- Reader: Next on the last loaded article says "Couldn't load more articles" when the next page fails to load.
- Import: the report for a feed listed in many folders names at most 20 of the other folders, cuts a path at 200 bytes and lists at most 1,000 such feeds, and counts the rest. (#517)
- Import: the fetch of the feeds an OPML import adds shows its progress in the dialog and under the top of the screen until it ends, also after you close the dialog or finish setup, and ends with how many could not be fetched. The fetches queue behind the fetch workers and do not all start at once. (#464)
- Import: skipped feeds say why in words that fit an import, and a feed listed twice in the file is counted. (#487)
- Feeds: moving selected feeds starts with no folder chosen. (#487)
- Gazette: with mark as read while scrolling, a story you scroll past is marked read even when the page is laid out again at that moment (taller stories in another column, a text size change), and a story the page moves above the top without a scroll is never marked. When the page changes above the screen (smaller or larger text, a failed picture, a removed story, the note about failing feeds), the story at the top stays where it was once you stop scrolling, and at the very top of the list you see what appears there. (#39)
- Sign-in: a malformed saved password hash (zero rounds, trailing text after a number, text before the first $, or a salt or tag too short to be real) is refused as a wrong password. (#471)
- Phone: at the largest text size on a narrow screen the five tabs fit with their names whole and the unread count on the Unread icon's corner, the Feeds title stays visible with its buttons on a row of their own, and the Unread, All and Starred choices wrap. (#480)
- Lists: the end of the article list scrolls clear of the undo message, and List actions turns Mark all as read off in a list with nothing unread and says why Undo is off. In the open article, Read or Unread is plain text and the toolbar holds the toggle. (#483, #425)
- Settings: a setting changed while offline is saved when the connection is back, and shows no "Couldn't save your settings" over the offline notice. (#479)
- Reader: a title with a long unbroken word, such as an address or hashtag, wraps in the article list and the reader, and the one-line Headlines and Inbox layouts end it with an ellipsis. (#478)
- Requests: a definite 4xx answer from the server (any except a timeout or too-many-requests) is final after one request, and Try again on the "Kipple can't let you in from here" screen sends one request. (#572)
- App: a tab left open from an earlier version offers a reload after the upgrade.
- Reader: turning a phone between portrait and landscape, or resizing the window, keeps the article list on the article you were looking at, and Mark as read while scrolling marks no article that the new layout moved above the top. Coming back to a list after changing the text size returns to the same article.
- Reader: a list row's link is named by its title, with "unread" added to its name, and on a narrow screen a title cut short with a search word marked in it matches its accessible name. (#513)
- Search: on a short screen only the search box stays fixed and the header scrolls with the results. (#608)
- Settings: the This device badge wraps on narrow screens. (#615)
- Setup: Run setup again in Settings opens the setup steps in that browser tab only, changes nothing on the server, sends no other device to them and locks nobody out until the steps are finished. The time zone list also finds a zone by its current name when the browser lists it under an old one (Kolkata for Calcutta, Kyiv for Kiev). (#489, #488)
- Menus: on a touch screen, a sheet menu closes when focus moves to the page behind it, and a drag that starts on the dimmed page behind it does not scroll that page. (#727, #567)
- Sign-out: changes made offline that wait to be sent are kept if the sign-out does not go through, and sent then. A sign-out that gets no answer within 10 seconds is given up and says so, and signing out of a session that had already ended still signs the browser out. (#549)
- Sign-out: signing out sends nothing that needs the session it is ending (the reading data, queued changes, other requests), and the browser console logs no 401 error. The sign-in screen shows once this device's offline copies are deleted, even when a request already on its way answers first. (#549)
- Sign-in: a launch while signed out asks the server once and sends no request that answers 401, on the sign-in page and the setup wizard alike; changes saved offline wait for your next sign-in. A no-password Kipple opened from a network it does not allow shows why at once. (#551, #552, #465)
- Progress: a run's progress bar (an import's fetch, a refresh, the auto-read catch-up) leaves the screen when the run finishes and never reports a finished run while it is still going, even when a server reply arrives late or the server is too busy to say which runs are active. When Kipple loses track of how a run ended, the import and the auto-read catch-up say so without claiming a result and show the result if it arrives later; a filter apply cancelled while it counts ends its run. (#536, #539)
- Stats: a screen that fails to load shows one error message, announced once, and when Kipple is offline or not answering the offline notice gives the cause and the screen says only that the numbers did not load. (#624)
- Stats: the three summary tiles and a feed's Read rate show a small chevron that turns over when you open the previous-period figure or the counts behind the rate, and the tile darkens while pressed. (#562)
- Progress: a fetch that ends while the page is still opening is reported with its result right away, and a stream that starts over after a long outage does not skip the events it never received. (#540)
- Notices: the "unread items trimmed" notice counts the unread items trimmed from a feed that already works when one update brings more than 500 new items. A new subscription's first update is never counted, including a first document larger than one trim batch. (#527, #316)

### Security

- Built with Go 1.27.3, which fixes a certificate-verification vulnerability in the standard library (GO-2026-6809).
- Sign-in: over https the session cookie carries the __Host- prefix, which stops a cookie of the same name set for the parent domain by another site on a sibling subdomain from standing in for your session. Everyone is signed out once over https and signs in again, signing in or out ends every session the browser holds a cookie for under either name, and plain http (a LAN address) is unchanged. (#571)

## [1.0.0] - 2026-10-19

### Changed

- Kipple 1.0.0 is the first stable release, the same build as 1.0.0-rc.2. The `latest` image tag now follows the newest stable release, and the README and deploy guide say so.

## [1.0.0-rc.2] - 2026-10-17

### Changed

- Adding a feed: "Allow addresses on my own network" now covers only the site of the address you enter. When a page links its feed on another site, that feed is added without the switch, or refused with a message saying to enter its own address when it is on a private network; the same holds for a feed picked from a page's list and for a page address entered in the feed editor. A feed that redirects to a private address the switch does not cover is refused with a message that names the redirect. Names under wildcard-DNS services that spell an address (such as nip.io or sslip.io) count as one site only for the exact same name.
- Settings: the what-if number of days under mark-all-read now says what it does and that nothing is saved, and the Open links in hint no longer names specific apps.
- Reader API: `subscription/edit` with `ac=subscribe` now accepts an `s` without the `feed/` prefix (as `quickadd` does), and `rename-tag` accepts a bare folder name as `dest`; both used to be ignored with `OK`.
- `kipple restore` now checks a backup the same way the web restore does: a database holding a table, index, trigger or view that Kipple never creates, or a changed one, is refused before anything runs on it, and nothing in the data directory changes. This applies to a backup zip and to a bare database file. (#440)

### Fixed

- Accessibility: a loading or failed article names its tab, the failed article is an h1 on a phone, the sign-in and sign-in error screens name their tab, the open article is the one h1 beside the list in the wide reader, Manage feeds puts focus on its heading once it has loaded, the sidebar's resize handle sits inside the sidebar landmark, and long addresses in list snippets wrap at narrow widths.
- Accessibility audit fixes: every screen now sets the browser tab title to its own heading ("Feeds - Kipple", "Step 2 of 7: Choose your time zone - Kipple", an open article by its title), closing What's new returns focus to the button that opened it, the selected theme card stays readable in Windows High Contrast, the "Page not found" screen has a page heading, and the article's source link has a 24 px target with a mouse.
- Compatibility notes: only `subscription/list` and `tag/list` carry an `ETag` (not every compressed response), a downgrade needs the pre-migration snapshot only when the upgrade changed the schema, and the Reader API edge behaviours (a malformed `ts` on `mark-all-as-read`, `If-None-Match: *`, unprefixed `s` and `dest`, `ClientLogin` not trimming) are written down.
- The sidebar's folder and feed rows, and the Copy its settings here buttons on the Devices page, now have an accessible name that starts with their visible text (WCAG 2.5.3, Label in Name): a feed reads as "Hacker News, 12 unread" and a folder as "Tech, 3 unread" (a dot only reads "Tech, unread"). A folder's row is now its own tree item, with its subfolders in the group it owns, so its name no longer has to cover them. Keyboard use is unchanged. The keyboard focus ring on a folder now wraps only its own row (not its subfolders), and the favorite star shows while the row has the focus.
- Opening a list row's More menu (or long-pressing the row) on a short screen, such as a phone held sideways, no longer pushes the menu off the top of the screen: the menu now fits the room above the tab bar and scrolls, so Star, Mark as read and the other actions can all be reached. (#431)
- The What's new dialog no longer appears on a brand-new install: a new account starts out as having seen the version it was created on, so only an upgrade shows what changed. (#435)

### Security

- Exporting a backup asks for your password: Settings, Account & Devices, Export backup now asks for your web password before it builds the file, the same way generating an API password does (an account without a web password confirms with its Cloudflare Access sign-in; open mode asks for nothing). `POST /api/backup` takes `{"current": "<web password>"}`. The `RESTORE.txt` note in the zip and the export dialog now say that the file contains credentials, including what a Reader app needs to sign in, and should be stored privately. (#448)
- Harden the YouTube and Vimeo embed check: an embedded player is kept only when its address is the player itself (a YouTube video id or a numeric Vimeo id, then an optional query); any other address becomes a plain link. Stored articles are cleaned once more under the new rule after the upgrade. (#450)
- Harden the sign-in cookie and HSTS behind a reverse proxy: a request for the exact origin of an https public URL (its host with no port, or the public URL's own port) now counts as HTTPS even when the proxy is not under Trusted proxies, so the cookie is marked Secure and Strict-Transport-Security is sent. Plain http on a LAN address, or on Kipple's own port, keeps working as before. (#450)
- Harden `kipple restore` run as root: the data-directory lock file and the files it hands back to the data directory's owner must be plain files. A symbolic link or special file under one of those names, or a hard link when running as root, is refused and never followed. (#450)
- Harden the web password rule: a new web password (in the setup wizard, a restore, Settings, `KIPPLE_PASSWORD` or `kipple password`) must now be at least 8 characters, up from 5. A shorter password you already have keeps working for sign-in until you change it. (#450)

## [1.0.0-rc.1] - 2026-10-17

### Changed

- Folders with no feeds are kept everywhere: deleting every feed in a folder no longer deletes the folder (it used to), and the bulk delete dialog no longer mentions folders, matching an OPML import that moves feeds out. A folder is deleted only by deleting the folder, which also deletes its filters. (#373)
- Reader API: a folder label with a slash from a sync app nests below an existing folder, and a label with an empty level (such as `News/`) is refused when it would create a folder; the Reader API notes in the compatibility page now say so. (#242, #243)
- Keyboard: the single-key shortcuts (j and k, s, m, o, x, z, c, r, the g chords, the bracket and brace keys, Shift+A, / and ?), the shortcuts overlay and the Settings option for them are gone. Every action has a visible control, so nothing depends on remembering a key. Selecting several articles with x and acting on them together is gone with no replacement; mark all, mark above and below and the list's Mark all as read menu item cover bulk reads. Tab, Enter and Space work as before; ArrowUp and ArrowDown move between article rows from any control in a row (so a keyboard that skips links in Tab, as Safari does by default, still reaches every row) and in the sidebar trees; Esc closes a menu or dialog, leaves an open article and goes back from the Search screen (not while the search box has focus, where the first Esc leaves the box).
- The Email - Compact layout is now called Headlines; your saved layout choices are unchanged.

### Fixed

- Gazette no longer keeps an empty grey box where a story's picture cannot be shown (a format the image proxy refuses, or a file that is gone); it drops the box as Editorial, Cards and Inbox do, and every layout now shares that rule. (#398)
- In the article list, Shift+Tab from the toolbar lands on the open article after you move between articles with the reader's Previous and Next buttons, not on a row you focused earlier. (#390)
- Muted view: the intro says Restore brings an article back as it was before it was muted (read or unread), matching what Restore does. (#394)
- Deleting a single feed: the dialog now says "Its articles", "this feed" and "This feed holds N starred articles" instead of the plural wording. (#396)
- Reading time and scroll depth are now recorded when you leave an article by reloading the page or typing another address; before, Chromium-based browsers dropped the stats beacon because the service worker was asked about it as the page unloaded, so the time was lost. (#393)
- A toast no longer covers the buttons of a bottom bar: on Feeds and Feed Health the "Folder created" or Undo toast now stands above the selection bar (Select all, Move to folder, Delete) instead of on top of it. (#397)
- Settings, Devices: this device is listed first, and each device shows a phone, tablet or computer icon from its platform instead of always a phone.
- The list options menu on a phone no longer covers the bottom tab bar and the home-indicator area: it stops above them, scrolls when it is taller than the space left (in landscape too), and shows a scrollbar so you can tell. Its labels are also tidier: the Gazette and Inbox descriptions no longer repeat the Order section or each other, "Use device default" and "Use the standard view" are worded apart, and on a feed or folder a note says the choices are for that feed on this device.
- The empty Muted view no longer repeats the sentence above the list, and "Add a filter in Settings" is now a link to the filters page.
- Number fields in Settings no longer show the browser's own up/down spinner inside the field next to the minus and plus buttons.
- On phones 400 to 560 px wide, the Feeds and Feed health titles stay readable: the Edit, Select and Add feed buttons show only their icons until there is room for their labels.
- The list header stays one row on a phone, so it no longer jumps in height when a list has a long title such as All articles or Uncategorized: the title truncates instead, the newest/oldest toggle lives only in the Layout menu there, and Previous and Next feed or folder appear once, beside the Show pills, and no longer also in the List actions menu.
- Stats on a phone no longer scrolls the whole page past the tab bar, leaving a blank band under it; only the report scrolls.
- On a phone the tab bar highlights Feeds, not Unread, while you read a feed's or folder's list opened from Feeds, and also on Feed health; Feed health gains a Back to Feeds button.
- The article title and its body text now share one column width, so the title no longer starts to the right of the text when you read in landscape.
- Settings: the saved searches help text now says where they appear (under Saved searches in the sidebar, and on the Feeds screen on a phone) and no longer describes keyboard-only reordering.

## [0.9.0-beta.1] - 2026-10-11

### Added

- Articles: an image Kipple does not display (an SVG, or a file of a type the image proxy does not pass) is replaced by an "Image not shown" note with its description and a link to the original article, in the space the image would have taken, instead of a blank gap. (#375)
- Mute similar: saving the filter also mutes the article you started it from when the filter matches it, read or unread, and the article leaves every list but Muted at once, Unread included. A starred article stays starred and is not muted. When the article was not muted, the confirmation says why in one sentence: the filter does not mute or is turned off, the article no longer exists, it is starred, its feed is archived, the edited filter no longer matches it, another filter already muted it, or a star filter matches it. The filter is saved in every case. (#374)

### Changed

- The OPML import summary and its move-existing option now say "Folders left empty" for a folder that ends up with no feeds, matching bulk delete. Bulk delete removes such folders; an import that moves feeds keeps them.
- Restore in Muted puts back the read state an article had before it was muted: an article you had read stays read, and an unread one is unread again. Restore used to make every article unread. (#374)

### Fixed

- Keyboard: when the article that has focus leaves the list (marked read in Unread, or muted with Mute similar from its menu), focus moves to the article that takes its place instead of dropping to the top of the page. Focus that is somewhere else, such as on the open article, stays there, so Space and Page Down keep scrolling the article.
- A shortcut pressed right after moving through the list with the article open beside it (for example `k` then `x`) now acts on the row the list shows as selected. Before, a key pressed quickly enough could act on the row selected a moment earlier. (#371)
- Signing out now fails with an error, and keeps you signed in so you can try again, when the server could not end the session. Before, the browser was signed out while the session stayed valid on the server. (#371)
- When the list of saved searches cannot be loaded, the sidebar now says "Couldn't load your saved searches." with a Try again button, instead of leaving out the whole section as if there were none. The saved searches and their unread counts are also kept for offline use: offline, the sidebar shows the last values it saw.
- Cards no longer show one site-wide logo, sponsor mark or newsletter banner on most posts of a feed: a picture that is among the best few images of three or more posts in one refresh is treated as the site's, and those posts show their own next picture or none. A real photo shared by three or more posts (a series banner, a show's art) is treated the same way. Posts already stored keep their picture until their content changes in the feed. (#382)
- Keyboard: the article list is one Tab stop. Tab enters it on the article that last had focus (else the selected one, else the first) and the next Tab presses leave it for the controls after it, such as the open article's toolbar. On a focused article the Down and Up arrow keys move focus to the next or previous article without opening it or marking it read (Enter opens it), also with single-key shortcuts off. The focus ring is drawn inside the article's row, so no edge of it is cut off. Before, every article was its own Tab stop and the list loads more articles as focus moves down, so in a library of any size Tab never got past the list. (#369)
- Undo now always applies to your most recent change, even when you press `z` or Undo before the server has saved it (Shift+A, mark above or below, or a single mark or star): it waits up to 10 seconds for that change, showing "Undoing…", and then undoes it. If the change came to nothing, it says "Nothing to undo" and leaves earlier changes alone; if saving takes longer, it says so and you can try again. The undo toast's 15 seconds now start when the change is saved. Before, Undo pressed while a change was saving could reverse an older change instead.
- Undo never un-mutes an article. Undoing a mark as read or an unstar leaves an article that a filter has muted since muted, also when the mute happened on another device or while the app's live connection was down, and says "Nothing to undo" when that leaves nothing changed. An undo also no longer restores an article that retention has trimmed since. Before, the undo could bring such an article back unread or starred.
- Setup restore: a backup that was uploaded and checked in one browser but never confirmed no longer keeps a second browser out of the setup wizard for up to an hour; an upload from the second browser replaces it, and the first page says its backup was replaced and asks for the file again. (#372)

## [0.8.0-beta.8] - 2026-10-10

### Added

- Feed Health: a feed whose address redirects to a feed you already have now offers Delete this feed (with the usual confirmation) and Keep both; Keep both clears the Moved status and the needs-attention listing, and the choice holds through later fetches. It adds schema 19 (one column, `feeds.redirect_ack`, and `POST /api/feeds/{id}/redirect/keep`); going back to an earlier version means restoring the pre-migration snapshot the first start writes, as with every migration.

### Fixed

- Adding an address that redirects to a feed you already have is refused with a message naming that feed and its folder, instead of creating a duplicate that says "Feed added"; a duplicate that already exists (or arrives through an import or a sync app) now shows in Feed Health which feed it redirects to, and fixing a feed's address names the feed that already uses it.
- The article toolbar now fits the narrowest phones and narrow panes without cutting off the Reading appearance button: Share moved into the More menu, and Next and Previous are hidden for an article opened from a shared link, where there is no list to page through.
- OPML export and the statistics export save the real file however the browser starts them: from a link, a new tab, the address bar, a reload, a bookmark, a download manager or after being sent back from a sign-in page, where some saved a small error file instead. Backup downloads work from the link the page gives (a backup link is single-use). Only one statistics export runs at a time; a second raw export waits for the first (up to 20 seconds, at most three waiting) instead of saving an error as the file, and past that the download answers 503 with no body (Chromium reports a failed download; a WebKit browser may save an empty file; iOS Safari was not checked).
- Feeds: importing a file that is not OPML (an RSS feed, a web page), a damaged OPML or an OPML with no feeds now says which it is instead of "Import finished, 0 feeds added"; a JSON address that is not a JSON Feed (no version URL and no items array) is refused when you add it in the web app (the add dialog and the feed editor; subscribing from another client and importing OPML accept it), while a feed you already follow keeps updating whatever version string it writes as long as it has an items array; Enter creates or renames a folder, and Layout, Order and Opens in in the edit dialogs apply on Save, not before Cancel; a folder you create stays visible while you have no feeds, Select is hidden then, and Select mode ends when the last feed goes; feed address errors in the editor read as sentences and say where the private-network switch is; the help text matches what taps do; Feed Health counts the write-ahead log in the database size, names fetch outcomes in words, has a sort direction button on phones and a labelled Done while selecting, and its tick boxes are full-size touch targets; closing a dialog opened from a menu returns the focus to that menu.
- The filter editor says why Save is off (no word, no place to look, no feed or folder chosen) instead of leaving a dead button.
- Images in articles whose address ends in .svg are no longer requested through the image proxy, which refuses SVG, so opening an article no longer fills the browser console with 415 errors.
- A list that fails with a request the server refuses (for example a place in the list from before an upgrade) now offers Start over instead of a Try again that cannot help, and a list restarts itself when a later page is refused. (#356)
- Opening an article that retention trimmed or that was deleted now says it is no longer available and offers the list, instead of a Try again that can never work.
- Back to the list after paging with Next or Previous now returns to the article you reached, not where the list was when you first opened one.
- A list address for a feed or folder that no longer exists (or a made-up list name) now says so and links to Unread, instead of showing an empty list or claiming the server could not be reached.
- Adding a page that leads to a feed you already have now answers "You already have this feed" in every case (when the first fetch merges the new feed into it, a title or folder you chose is applied to it and the message says so), and says "feed removed while it was being added" instead of a server error when the first fetch is slow; the message says whether the address you entered or the feed it links redirects, and the feed editor checks a page's linked feed the same way adding does, without carrying private-network or insecure-connection exceptions to a feed on another site.
- Refreshing while offline says the same thing from the Refresh button as from pull to refresh: Can't refresh while offline.
- Saving a search you already have saved (the same words, ignoring case and spacing, in the same scope and order) now says so, naming the existing one, instead of adding an identical copy; editing a saved search into a copy is refused the same way. The save dialog also points phones to the Feeds tab. (#356)
- A search with no results no longer suggests searching everything when it already covers the whole library, and Save this search is off until there is a result.
- Setup restore: when another browser already holds an upload, the page now says so (and how to clear it) instead of blaming disk space or a proxy for a dropped connection.
- An unknown address now shows "Page not found" instead of silently opening Unread, Wrapped offers Share only for a year with reading in it, the Stats footnote about older opens is clearer, the setup step title no longer draws a focus box, and Reset shows it is checking while it loads.
- Sign-in: when wrong passwords slow sign-in down (or Kipple is busy), the form now says how long to wait and that even a correct password is refused until then, and a session that ended on its own says "You were signed out" instead of showing a bare form.
- Settings and setup wording: the first setup step no longer offers an OPML file it does not take, the time zone box fits a phone, "Single-key shortcuts" and "Manage feeds and folders" are full-size tap targets, About shows the start time in your own time zone, a private-address feed in an import is explained in plain words, saved searches no longer mention a sidebar, and the Address and access help is shorter.
- Statistics: the screen-reader tables under the daily and monthly charts no longer make the page scroll sideways on a 320 px wide screen.
- Touch targets and text on phones: the source name in an article's header and the Range choices on Stats (on the narrowest phones) are now full-size 44 px touch targets, and each layout's description in the list options menu wraps onto a second line instead of being cut off. The Gazette description reads "Newspaper, always newest first".

## [0.8.0-beta.7] - 2026-10-10

### Added

- Feeds: deleting a folder can now delete its feeds too. You choose Delete the feeds too, see how many feeds and starred articles go, and type the folder's name to confirm; if any feed can't be deleted the folder is kept.

### Changed

- Feeds: deleting feeds also deletes any folder that leaves empty (never the default folder, and never a folder that was already empty); the confirmation lists those folders first.
- The documents for whoever releases Kipple (release steps, test and quality plans, risk register, UI decisions) moved to `docs/maintainers/` and the release tooling to `scripts/maintainers/`; the browser and client compatibility page is now a section of `docs/compatibility.md`, the threat model is listed in the docs index, and the release gates also check that the starter feeds are alive.

### Fixed

- Feeds: while selecting, tapping a feed or folder row ticks it instead of opening it, the screen shows only what selecting needs, and bulk delete and turn on/off show one progress bar instead of changing counters.
- OPML export, the statistics export and backup downloads now work from any browser or download manager, including a link opened in a new tab, long-pressed or typed into the address bar, instead of saving a small error file.

## [0.8.0-beta.6] - 2026-10-09

### Changed

- Cloudflare Access: the signing keys are now fetched the way Kipple fetches feeds (never through an environment proxy, never from a private address, and a redirect is not followed), and the team domain must be a host name, not an IP address.
- Responses that name no caching policy (an error page, a redirect, a plain-text answer) are now marked private and not to be stored, so a shared cache in front of Kipple keeps no copy of them.
- A feed document nested more than 512 elements deep is refused as not a feed, and one fetch keeps at most the newest 2,000 entries of a feed (twice the largest retention setting; unlimited retention included). The feed's Fetch log says when entries were left out.
- Images: an image address Kipple cannot route through its image proxy (not an http or https address, or too long) is now dropped instead of being passed to the browser as it came from the feed, and so is every image when the proxy has no signing secret.
- Article titles are stored as plain text: markup a feed puts in a title is removed and the text between the tags is kept, so a title shows and exports the same way in the web app and in every client of the Google Reader API. A less-than sign that is not markup ("x<y") stays in the title. An article whose title had markup is updated once on its next fetch.
- Every request Kipple makes to another site (feeds, adding a feed, full-text pages, icons, proxied images) now follows one redirect rule: web addresses only, no step from https down to http, and no Referer or embedded credentials passed on. A feed that redirects from https to plain http now fails with a message saying so; if you trust that site, edit the feed to its http address. Adding or editing a feed with the private-network option keeps that option to the feed's own site while following redirects.
- Proxied images: the image proxy's retries with other request headers now share the single 15 second limit instead of getting 15 seconds apiece.
- The server refuses a request whose headers pass 64 KiB, and answers an event stream with 503 and a Retry-After when 64 are already open.
- Article text stored in your library is cleaned again with the current sanitizing rules, once, at the first start after a restore and whenever the rules change, so older rows and rows that came in a backup never keep weaker rules than new ones. This covers an article's extracted text and the copies kept for restoring trimmed articles, and word counts are recounted for rows that change. The pass reads and cleans rows outside the database write lock, so a large library does not pause refreshing while it runs.

### Fixed

- Feed fetches, adding a feed by address, full-text extraction and icon lookup now all refuse a page or feed that comes back compressed in a way Kipple did not ask for (a real compression other than gzip), with a clear message, instead of trying to read the compressed bytes as text.
- The log now names the pre-migration snapshot an upgrade writes (`pre-migration-<from>-<to>-<ns>.db`), so the file to restore for a rollback can be found in the log. (#318)
- Mute similar: the filter editor no longer starts with words already chosen from the title; tap the suggested words to add them (tap again to remove), and common words such as best, apps and alternatives are no longer suggested. Filters also treat a typographic apostrophe as a plain one, so a word like Apple’s matches a title written either way (the modifier-letter apostrophe U+02BC now counts as an apostrophe too, so whole-word rules can match around it). (#320)
- A feed's cache validators (ETag and Last-Modified) are now kept only when they are printable and short, so an odd or oversized value from a site is dropped instead of being stored and sent back on every refresh.

### Security

- Kipple is built with Go 1.27.2 and `golang.org/x/net` v0.60.0, which carry the latest upstream fixes; the image build now refuses a Go release other than the one `go.mod` names.

## [0.8.0-beta.5] - 2026-10-07

This beta adds a Gazette layout that lays a list out as a newspaper, a read rate and a per-feed sheet on the Stats screen, tile comparisons with the previous period and a Months range, and spreads each feed's refresh across the interval. It records how many new items each feed brings in per day, which needs a one-time database migration to schema 18; the first start writes a snapshot you can restore to go back. It also hardens restoring a backup from the setup wizard and keeps more safety copies of a replaced library.

### Added

- Stats: tapping a feed under Sources opens a sheet with that feed's numbers over the same range: items read, active time and days with reading (each compared with the earlier period on a tap), its daily or monthly chart, opens, average read, quick bounce, opened original, stars and reading habits. `GET /api/stats/summary` takes `feed=<id>` for one feed's summary. (#37)
- Stats: each feed under Sources shows its read rate, the share of the new items that arrived on complete days that you read, and the feed's sheet shows it too, with the counts behind it on a tap ("31 of 50 new"). A feed's first batch of articles does not count. A feed with nothing new, or a stretch with no complete record, shows a dash instead of 0%. `GET /api/stats/summary` returns `read_rate`, `read_rate_from` and `read_rate_to`, and each source has its own `read_rate`. (#37)
- A Gazette layout lays a list out as a newspaper: a front page led by the newest picture from your Favorites, then section pages by folder or feed, ending with "That's the Gazette." It is always newest first, whatever order the list is set to; a story you read fades in place instead of leaving the page; in the list, `j` and `k` follow the page's reading order. Mark above and below are off there, because the pages are not in date order. Pick it from the layout menu or as the device default, and rename the paper under Settings, Lists and reading. (#39)
- Statistics: the database now keeps which new unread items each feed brings in per day, which the read rate is built on. A feed's first fetch is its backlog and is not counted. It adds schema 18 (a small table). Going back to an earlier version means restoring the pre-migration snapshot the first start writes, as with every migration. (#37)
- Stats: tap a summary tile to see how that number compares with the previous period (for example "+18% from 120") and which period it was compared with; tap again to hide it. A new Months range shows one bar for every month on record. (#37)

### Changed

- Feeds that were fetched together, for example after a restore, after the server was down, after an import or after refreshing everything, now spread over the refresh interval after one fetch instead of staying bunched together. Each feed gets its own fixed time within the interval, different on every server; one fetch after such a burst may come sooner than the full interval while a feed moves to its time. After a fetch, the next one waits out any cache time the feed asked for that is longer than the interval; lowering the refresh interval can still bring a feed in once before its last cache time ran out. (#289)
- The Settings and setup screens tell you to add a Google Reader compatible account, naming no particular app. (#292)
- Safety copies of a replaced library (`backup/pre-restore-*`) from the last 30 days are kept, up to ten, along with the newest three of any age, so a few resets or restores in a row can no longer delete a recent one.
- Reset Kipple and start over: the confirmation dialog, the page that waits for the restart and the docs now say plainly that, until setup is finished, anyone who can reach Kipple can claim it, so setup should be finished right away.

### Removed

- `GET /api/reset` no longer reports `public_address_set`: the reset dialog always warns that setup stays open until the new account is created.

### Fixed

- A feed's RSS ttl now still counts after the server answers "not modified" or sends the same document again, instead of only after a changed document. A feed last fetched by an earlier version may wait up to its last cache time (at most a day) between fetches until its content next changes. (#289)
- Marking articles read or unread while offline, by opening, swiping, key, scrolling or a bulk mark, now moves the unread counts in the sidebar and badges at once. (#253)
- Closing and reopening the app while offline, with changes still waiting to be sent, keeps the unread counts those changes moved, instead of going back to the counts from before them. (#253)
- A restore whose database redefines a table or index under its real name (other columns, a virtual table, generated columns, or a dropped UNIQUE, a changed CHECK, DEFAULT or foreign key) is refused when it is checked, instead of being accepted and then stopping Kipple at every start.
- Setup wizard restore: an upload that sends nothing for two minutes, averages under 32 KB/s after the first two, or runs longer than two hours or than its size at 128 KB/s (whichever is longer, but never over four hours) is stopped, so it cannot hold the one restore slot for long; the page then says why. A refused upload expires after an hour, like one never confirmed.
- Statistics: comparing a tile with an earlier period no longer reads days when statistics were off, that you deleted, or that a restore replaced, as zero reading ("up from 0"); it says "Not enough history" instead, and Active time waits for the day reading time was first recorded. The comparison also counts complete days only, so today is left out of both periods.

### Security

- Setup wizard restore: an uploaded backup belongs to the page that uploaded it, from its first byte, through a random key the page sends with every restore call. Another browser that can reach setup no longer sees its summary or feed list, cannot confirm it with a password of its own, and cannot cancel it, and a cookie set by another site on the same domain cannot make the owner's page show or confirm an upload it did not start.

## [0.8.0-beta.4] - 2026-10-06

### Added

- Reset Kipple and start over: Settings > Account & Devices > Reset Kipple erases the feeds, folders, history, settings and account and returns Kipple to setup, where you create a new account or restore a backup. It asks for your password and for you to type `reset kipple`, keeps a safety copy of the old library in `backup/pre-restore-*` (restorable with `kipple restore`), keeps your public address, allowed host names, trusted proxies and Cloudflare Access settings, and restarts through your restart policy while the page waits. If your compose file or `.env` sets `KIPPLE_USERNAME` and `KIPPLE_PASSWORD`, Kipple ignores them until you create a new account. Only the newest three safety copies are kept, so repeated resets or restores push older ones out: export a backup first if you want one you keep. A provably empty database is never kept as a safety copy. A restore or reset left pending for more than seven days is discarded instead of applied. (#283)
- Restore a backup from the setup wizard: on a new server with no account yet, the first screen offers "Restore from a backup". Upload the export zip with a progress bar, check its date, counts and the account you will sign in as, then restore everything (Kipple restarts to apply it) or only the feeds; an OPML file from any reader works as feeds only. The zip is checked before anything changes, the public address, allowed host names, trusted proxies and Cloudflare Access settings of the backup are dropped because they describe the old server, and this server's own are kept, and a new password can be set (it is required when the account's sign-in would not work from here). `kipple restore` and its messages now name the Kipple version that made a backup instead of internal numbers, and it refuses a zip with more than ten files. (#246)

### Changed

- Developer tooling: `web/scripts/site-shots.mjs --readme <dir>` captures the four screenshots the README shows, and `node scripts/changelog.mjs` no longer pins an image tag in `README.md`, which now names none.

### Fixed

- The reading font now styles articles only. Lists and the sidebar keep the system font, and a new per-device setting, Use it everywhere (off by default), applies the reading font to them as well.

## [0.8.0-beta.3] - 2026-10-05

### Added

- The public URL, the allowed host names, the trusted proxies and Cloudflare Access are now settings: Settings, Account & Devices has an Address and access section for all four, the setup wizard asks for the public URL, and every change applies at once without a restart. `KIPPLE_PUBLIC_URL`, `KIPPLE_ALLOWED_HOSTS`, `KIPPLE_TRUSTED_PROXY_IPS` and `KIPPLE_ACCESS_TEAM_DOMAIN`/`KIPPLE_ACCESS_AUD` now only give their setting its first value: on upgrade, what they say is stored as the setting, and after that Settings decides (a variable that disagrees is named in a warning at start). On upgrade, a name listed only in `KIPPLE_ALLOWED_HOSTS` is added once to the allowed host names already saved in Settings, so every name allowed before stays allowed; after that Settings alone decides, and a name you remove there stays removed. Changing the trusted proxies or Cloudflare Access asks for your web password. While the account has no web password and signs in through Cloudflare Access, Access cannot be changed or turned off until a password is set. (#265)
- Each feed and folder can have its own order (newest or oldest first) and the view it opens in (Unread or All), set from the list header's options menu or the feed and folder editors. A folder's choice reaches its subfolders and their feeds, and like the layout it is kept per device. (#38)
- Filters: Only show matching keeps the articles that contain a rule's words and mutes the rest, which stay in Muted and can be restored. Narrow it to a feed or a folder to leave other sources alone. (#38)
- A web page or site address added through the Reader API (`quickadd`, `subscription/edit`) or an OPML import now works: its first fetch finds the feed the page links and makes it the subscription's address, and the feed is fetched right after; when that feed is already subscribed, the new entry is removed instead of becoming a duplicate, and the existing feed takes its folder and title. Subscribing still makes no network request during the call. Editing a feed's address to a web page uses the feed the page links, or says the page links several feeds or none. (#266)
- Reader API: browser-based clients on another origin can use it. Every Reader API response allows any origin (no credentials: the API authenticates by token, never by cookie), and an `OPTIONS` preflight is answered `204` without signing in. The web app's own API is unchanged. (#266)
- Reader API: items carry the article as `content.content` as well as `summary.content`, so a client that reads either one gets it. With compression the second copy of an article up to about 30 KB costs almost nothing; a longer one, such as a full-text extraction, about doubles on the wire. (#266)
- A reading-time filter in the list header (5 min or less, 6 to 15 min, over 15 min) shows only articles of that length; Mark all as read then marks only what the filter shows. (#38)
- Responses are gzip-compressed for clients that accept it: JSON, text, scripts and styles of 1400 bytes or more, never images, archives or the live event stream. A page of 50 Reader API items with articles of typical length is about a quarter of its uncompressed size, and the web app's start-up data about an eighth. (#266)
- Settings, Account & Devices, Devices can clear every per-list setting (layout, order and view) of this device at once. When there are too many to save, the notice points there.

### Changed

- The add feed dialog says why an address did not work, in plain words: not a web address, a web page that links no feed, not a feed or a page, the site could not be found or answered with an error, the site took too long, or the address is on a private network. For a private address it offers "Allow addresses on my own network" and adds the feed with that setting on. Enter in the address field adds the feed. (#266)
- A feed you add without a title is named with the title the feed gives itself as soon as its first fetch finishes, and the web app shows that name right away. Until then the feed is shown by its address, in the web app and in sync apps alike. Every feed name, whether it comes from the feed, an OPML file, a sync app or the web app, is cleaned up the same way: a title escaped twice or written over several lines reads as plain text, control and invisible characters are dropped, a name that is blank once cleaned counts as no name, and a very long name is cut to 200 characters without splitting a character. A title you give the feed, when you add it or later, is kept when the feed changes its own title. The one exception: if the title you give at add time is exactly the feed's own title at its first fetch, Kipple keeps following the feed's title from then on. On upgrade, a feed whose title is just its site's domain name loses that title if it has never fetched, or if it is enabled, in which case its next fetch reads the feed again in full and stores the feed's own title if it has one; a disabled feed that has fetched before keeps its title. An OPML export then never writes that domain name as a name, and importing the file again does not keep it as the feed's title. The upgrade takes the usual pre-migration copy of the database first. The Add feed dialog says when the title will be filled in from the feed. (#255)
- The free-space check before a database upgrade reserves room for a migration that rebuilds a table, as this release's does: twice the database size plus 64 MB on the database's volume instead of once, plus 1.1 times the database for the pre-migration snapshot (about 3.1 times the database plus 64 MB when both share a volume, as in the default `/data` layout). When it refuses, the message now says how much more space to free. (#260)
- Reading stats and Feed Health treat every sync app the same: stats from any Reader API client are recorded as `api`, existing rows that named a particular app are rewritten to `api` when the database upgrades (schema 15), and Feed Health shows one "last seen" time for sync apps. After upgrading, reload the web app (or reopen the installed app) so Feed Health loads the new version. Going back to an earlier version means restoring the pre-migration snapshot. (#260)
- When Kipple runs without a password (open mode) and refuses the address a page was opened with, the message now says how to allow that name: open Kipple by its IP address and add the name under Allowed host names in Settings. The deploy guide explains which names open mode answers and why a single-word or `.local`-style name has to be allowed by name: any device on your network could answer it with your computer's address. (#254)
- OPML export writes a folder's subfolders before its own feeds, the order the web app shows; a library without subfolders exports exactly as before. (#244)
- On a feed or folder list, the oldest-first button sets that list's own order; on Unread, All, Starred and Muted it sets the order for the device. (#38)
- Reader API: `mark-all-as-read` on the unread (or kept-unread) stream now marks every unread item read, as on the reading list; it used to change nothing. (#256)
- Search: a search that matches more than 75,000 items is refused as too broad (`422 search_too_broad`) after one bounded walk of its matches, on every page, instead of running until the 500 ms budget, so a common word no longer works on a quiet machine and fails on a busy one; at 150,000 items the refusal takes about 100 to 200 ms. (#229)
- Sync app wording is neutral: the Account and setup screens, the command-line password messages, the Reader API settings text and the unread-cap warning no longer name particular apps, because any client that speaks the Google Reader API can sync.
- Adding a feed accepts an address as people type or paste it, everywhere a feed address goes in (the add dialog, the Reader API, OPML import, editing a feed's address): `example.com`, `example.com/feed`, `//example.com/feed`, `feed://` and `feed:https://` links (and `pcast:`, `itpc:`, `podcast:`, `rss:`), surrounding spaces, a `#fragment` and an uppercase scheme or host. An address without a scheme gets `https://` when it starts with a name under a real top-level domain (`example.com`, `you.github.io`) and `http://` when it starts with `localhost` or an IP address; a relative path, a file name or a local name such as `nas.lan` still needs its scheme typed. (#266)

### Fixed

- Moving a folder whose stored name is longer than 100 characters or holds a control character now answers `400 bad_request` (rename it to move it) instead of a server error. (#236)
- Moving a folder saves its new place and the new folder order in one step, so a move can no longer half-complete, and rapid moves or a refresh in between no longer show a folder in the wrong place. `POST /api/reorder` accepts `{id, parent_id}` in its `folders` list to move a folder; a bare folder id still keeps its parent. (#236)
- Reader API: `stream/contents/feed/<feed URL>` now answers with the feed URL exactly as requested in the response `id`, instead of with the `//` after the scheme reduced to one slash. (#256)
- Reader API: a write whose `T` edit token carries surrounding whitespace, such as the newline that ends the `token` response, is now accepted instead of answered 401. (#256)
- An upgrade that fails the same schema migration on every restart keeps one pre-migration snapshot for that step instead of adding one per start, so the snapshot the previous version needs is no longer pruned. When an older version refuses a newer database, the message names the snapshot in the backup folder that version can open, and it no longer tells you to run the version you are running.
- `KIPPLE_PUBLIC_URL` with an internationalized host (such as `https://rss.bücher.example`) no longer stops the start: it is stored in its `xn--` form, and a value that is not used because the setting is already saved is never judged.

### Security

- Reader API: a folder label longer than any real folder path (807 characters: eight names of 100 characters and the slashes between them) is refused before it is looked up, on subscribe, subscription edit and rename-tag, so one request can no longer cost millions of database probes while holding the writer. The client still gets `OK` and nothing changes. (#241)
- Each release now attaches its software bill of materials (SPDX) as a signed Release asset (`kipple-X.Y.Z.sbom.json` with a cosign bundle you can verify without the registry), and SECURITY.md states a 14-day target for the first response to a security report.
- A trusted proxy range wider than an IPv4 /8 or an IPv6 /20 that covers public addresses (such as `0.0.0.0/0`, `::/0` or `2000::/3`) is refused, per entry, so a provider's published ranges such as Cloudflare's still pass: in Settings, and in `KIPPLE_TRUSTED_PROXY_IPS` when it would be stored as the setting (the start stops and says to list only the address your proxy connects from, or remove the variable). Every address in a trusted range can choose its own client address. (#265)

## [0.8.0-beta.2] - 2026-10-04

### Changed

- Outgoing requests (feeds, article extraction, the image proxy) now reuse connections to the same host instead of opening a new one per request, which saves TLS handshakes on pages with many images.
- Large libraries answer faster: the feed list's starred counts, folder and Starred article pages, and mark-all-as-read read only the rows they need (two new indexes, added by an automatic migration on first start), and a refresh no longer re-counts a feed that is within its retention limit.
- Feed ingest allocates less: a UTF-8 feed body is no longer copied to rewrite its XML declaration, and word counting no longer builds a slice of every word.
- The article list no longer redraws every row when you mark one article read.

### Fixed

- Shutting down now waits for in-flight image thumbnail jobs to finish before the image cache and database close, so a stop during a transcode no longer cuts one off mid-write.

## [0.8.0-beta.1] - 2026-10-04

### Added

- Folders can nest, up to 8 levels: a folder may sit inside another, and a folder's list, search, mark-all-read, unread count and folder filters cover its subfolders too. Reader API clients see each nested folder as one folder named by its full path (`Tech/Apple`), holding that folder's own feeds; a client that files a feed under `Tech/Apple` creates both folders. Deleting a folder deletes its subfolders, and their feeds move to Uncategorized. A library without nested folders looks exactly as before to every client. (#209)
- The web app shows nested folders as a tree: the sidebar and the Feeds screen indent subfolders, collapse them per device and count each folder's unread over its subfolders; a folder can be created inside another, moved by dragging or with Move to…, and every folder picker lists folders by their full path. A folder's layout carries down to its subfolders. OPML import can move feeds you already have into the file's folders (off by default). (#209)

### Changed

- OPML import and export keep the folder tree: nested outlines become subfolders (up to 8 levels; a feed nested deeper, or in a folder whose name cannot be stored, goes into the nearest folder above it and the report says so), folders with the same name under different parents stay apart, and the export writes subfolders as nested outlines. A new import option moves feeds you already have into the file's folders (`kipple import -move-existing`, `POST /api/opml?move_existing=true`). (#209)

### Fixed

- Closing a dialog, the shortcut overlay or a row's More actions menu with Escape now puts the keyboard back on the control that opened it, instead of dropping it to the top of the page; Export backup and Apply retention stay focusable while they work so the backup dialog can return there too.
- A refresh no longer slows down as the library grows: trimming a feed to its retention limit read every item in the database, once for each feed trimmed, so refreshing 500 feeds in a 150,000-item library took about 23 seconds instead of under 4, and the app's own changes (a star, a mark as read) waited behind it. (#237)
- Lowering a retention limit on a large library trims about three times faster: on 150,000 items, trimming 36,000 of them takes about 24 seconds instead of 75, and each step of the trim holds up a star or a mark as read for about a second instead of several. (#228)

## [0.7.0-beta.2] - 2026-10-03

### Changed

- Dependency updates: the feed parser (gofeed 1.5.0) now reads an author written as `Name <email>` into name and email and enforces its response size limit to the end of the body, and the SQLite driver (1.60.1) binds query parameters faster; nothing else changes for you.
- A new Kipple's log line `no account yet` no longer names the address it listens on, which in Docker is the port inside the container and not the one you published; it now just says to open Kipple in a browser, or to set `KIPPLE_USERNAME` and `KIPPLE_PASSWORD` and restart.

## [0.7.0-beta.1] - 2026-10-03

### Changed

- Internal cleanup: schema 11 (migration 0011) deletes six settings rows nothing reads any more (`security.open_lan`, `ui.font_size`, `ui.font_ui`, `ui.layouts`, `stats.api_single_read_is_open` and `sys.legacy_port`) and removes the three `ui.*` ones from any saved per-device appearance profile; nothing changes for you, and rolling back to 0.6 is by the pre-migration snapshot the first start writes, as with every migration.
- A new Kipple opens on the form that creates your account (step 1 of 6 of the setup wizard) instead of asking for a setup code first. Until the account exists only that form, `/api/instance` and `/healthz` answer, sign-in says setup is required, and nothing is fetched.
- Open mode is one rule now: while the account has no password, a request is allowed when its connection comes from a local address (this computer, a link-local or private network address, or a Tailscale device) and carries no proxy or tunnel header, and the setting "Also allow devices on my local network" (`security.open_lan`) is gone. An install that was already in open mode with that setting off (this computer and your tailnet only) now also admits every device on its local network; a stored value of the old setting is ignored and Settings no longer lists it or accepts it. In Docker every connection arrives from the bridge gateway, so Kipple cannot tell your network from the internet there: publish an open-mode Kipple only on your local network or tailnet address, never on a public interface.

### Removed

- The setup code is gone: a new Kipple no longer prints a code, writes `/data/setup-token` or asks for one, and the `kipple setup-token` command is removed. Whoever reaches an unclaimed Kipple first creates the account, so keep the port on 127.0.0.1 until you have, or create the account from `KIPPLE_USERNAME` and `KIPPLE_PASSWORD`.

### Security

- Open mode no longer has a local-network switch, so an existing open-mode install that had it off (this computer and tailnet only) now lets in every device on its local network without a password, and anything that can reach the published port from a private address; set a password under Settings, Account & Devices, or bind the published port to this computer, if that network is not fully yours. A peer in Tailscale's range (100.64.0.0/10, also carrier-grade NAT and cloud overlay space) is still admitted only when it arrived on this machine's own Tailscale address or reached a private address of this machine, and forwarded or proxy headers are still refused, so a request through a proxy or tunnel never counts as local.

## [0.6.0-beta.1] - 2026-10-02

**Before upgrading from 0.5: if your install publishes port 7080 and does not set `KIPPLE_ADDR`, set `KIPPLE_ADDR=:7080` in `.env` first** (or move your mapping to 1919). Without it Kipple listens on 1919 behind a mapping for 7080, the container still reports healthy (the health check probes 1919), and the service looks down with nothing in the log. This release removes workarounds found in a review of the whole codebase and fixes what the review proved: the login lockout that a stranger could use to lock the owner out behind a proxy, offline reads that came back unread, and a release workflow that could leave an unsigned version tag. It is a minor bump because it removes things: the pre-0.5 and fallback listen ports, four unused settings keys and the time zone variable's hold on the setting. Read the Removed and Changed entries before upgrading.

### Changed

- Settings: reading spacing and list spacing now share one vocabulary, the five steps (Dense, Snug, Standard, Relaxed, Airy), and the reading default is `standard`; the first-draft names `compact` and `comfortable` are still accepted and read as `snug` and `standard`. `ui.font_body` now holds the font id (`default`, `literata`, `source-serif`, ...) in every client, as the web prefs do; an empty value or a display name such as "Inter", stored earlier or sent by an older client, reads as its id.
- Stats, Your year and the statistics settings are reworded in plainer, shorter language: empty states, captions, dialog help and setting descriptions lose their explanations, and "events" is now "records" in the export and delete dialogs.
- The `TZ` environment variable now only gives a new install its time zone: on a start where no time zone setting exists yet it is stored as the `tz` setting, and from then on the setting alone decides the zone for statistics, the nightly job, backup file names and log timestamps (at the next start). Settings, Account & Devices no longer shows the time zone read-only, the API no longer refuses a change of `tz` or reports `env_override`, and Kipple no longer logs a WARN at start when `TZ` and the setting differ. Installs that already have a time zone stored, which includes every install upgraded from before 0.5, keep it whatever `TZ` says. If your `TZ` differs from the time zone stored in Kipple, statistics and the nightly job follow the stored zone from this upgrade on (on 0.5.0-beta.2 they followed `TZ`); to check before upgrading, `GET /api/settings` on 0.5.0-beta.2 shows both the `tz` value and `env_override`.
- Setup, Recommended feeds: one Select all / Select none button for the whole list instead of a pair in every category, and the language tag (EN) is no longer shown next to each feed.

### Removed

- Removed four settings keys that nothing read or showed: `ui.font_size` (text size is a per-device choice), `ui.font_ui`, `ui.layouts` (list layouts are per-device profile keys) and `stats.api_single_read_is_open` (reads from sync apps never count as statistics). They no longer appear in `GET /api/settings`, `/api/bootstrap` or device profiles, and `PATCH` refuses them as unknown. Rows an existing database holds for them are left in place and ignored. The unused `css` field of the Spacing option list is gone too, and the favorites fallback that kept pinned folders on one device is removed (favorites that were kept only in a device's local storage, because the server had refused them, are dropped).
- The port handling is finished at its root (0.6.0): the pre-0.5 default 7080 is no longer kept for old installs, and the automatic `:1138` fallback is gone too. An unset `KIPPLE_ADDR` now always means `:1919`, whatever the database says; if that address (or the one you set) is taken, Kipple exits with an error naming it and `KIPPLE_ADDR` instead of choosing another port. `kipple healthcheck` makes one probe of the address the server would use, and a restore no longer carries a listen port. If your install still publishes 7080 without setting it, set `KIPPLE_ADDR=:7080` in `.env` (keeping the `7080:7080` mapping) or move to 1919 before upgrading to 0.6.0, or Kipple will listen on 1919 behind a mapping for 7080 and look down.

### Fixed

- Settings > Appearance & Reading no longer shows Day theme, Night theme and List spacing twice, once as this device's own control and once as an unlabeled account default; only the per-device control is listed.
- Images that a site refuses unless the request looks like a browser are now retried with the same browser User-Agent as feeds, including your custom one if you set it, instead of a separate older built-in string.
- Web sign-in no longer refuses the right password after ten wrong ones: wrong passwords are now slowed per client (five free, then a wait that doubles from two seconds to a minute, cleared by a correct password and forgotten after an hour with no failure), and the client is told apart by one resolver that believes `X-Forwarded-For` (the rightmost hop that is not a listed proxy) or `CF-Connecting-IP` only from a peer in `KIPPLE_TRUSTED_PROXY_IPS`. With that list correct, every visitor is a separate client and a stranger cannot slow your key's pacing; all clients do share one password-hashing slot, so enough distinct addresses can still make sign-in answer "busy, try again" (503), and even one persistent guesser on an address people really share (an unlisted proxy, Docker Desktop's gateway, carrier NAT) can do the same to those people, but nothing is ever a lockout or a 429.
- Refreshing all feeds, importing or exporting OPML, and the status and feed-health views now answer 503 with Retry-After while the search index rebuilds, instead of a 500.
- Offline: an article you read or starred while offline no longer comes back as unread or unstarred when the app is reopened offline, and once the queued changes are sent the open lists show them without waiting for the event stream.
- The `/_status` sign-in now says "Kipple is busy. Try again in a moment." when sign-in answers 503, instead of "Sign-in failed." (it still looked for a 429 that sign-in no longer returns).
- Kipple no longer logs the hourly "proxy headers from an untrusted peer" warning for requests that come through Tailscale Serve, which is a correct setup that is meant to stay out of `KIPPLE_TRUSTED_PROXY_IPS`. The warning uses the same Tailscale Serve test as open mode, and it still fires for any other untrusted proxy sending `X-Forwarded-For`, `CF-Connecting-IP` or `X-Forwarded-Proto`.

### Security

- Open mode: the "Also allow devices on my local network" setting no longer lets in a peer from the Tailscale range (100.64.0.0/10, also carrier-grade NAT and cloud overlay space) that reached Kipple on a CGNAT, public or unknown local address; such a peer is admitted only when it arrives on this machine's Tailscale address or on a private-range address (a LAN or a container's bridge), and the setting's text and docs now say exactly that. (#175)
- `KIPPLE_TRUSTED_PROXY_IPS` now accepts CIDR ranges as well as single addresses, and an `X-Forwarded-For` chain is read from the right, so a client cannot choose its own address by writing the leftmost entry; forwarding headers from a peer outside the list are still ignored. List a range such as a Docker network only when the published port is reachable by the proxy alone: otherwise any client inside the range can write its own `X-Forwarded-For` or `CF-Connecting-IP` and be believed.

## [0.5.0-beta.2] - 2026-10-01

### Fixed

- iOS Safari and the installed app tinted and softened the status-bar strip above the list header, which showed as a blur until you scrolled; a solid, fixed cover in the page colour now gives it one thing to sample. (#163)
- Offline, lists and screens no longer sit loading forever after the connection drops: what the device kept opens, anything else shows its error with Try again and loads by itself when the connection is back, and opening or starring an article offline is saved and sent later instead of being lost on reload. (#167)

## [0.5.0-beta.1] - 2026-09-30

### Added

- Build info: Settings > About shows the version, commit, build date, Go and SQLite versions, database schema, uptime and sign-in mode of the server, plus this page's own build and service worker, with a "Copy debug info" button that puts the same facts (no username, address or data path) into a plain-text block for a bug report; `kipple version -v` prints the same details (plain `kipple version` still prints just the version); the image gains the OCI labels `created`, `url`, `documentation`, `base.name` and `base.digest`; a page loaded before the server was rebuilt now says "A newer version of Kipple is ready" with a Reload button (`GET /api/bootstrap` gains `web_build`, `GET /api/about` is new); after an upgrade "What's new" shows the changelog sections since the last version you saw, once for the whole account (new hidden setting `ui.whats_new_seen`); and a database written by a newer Kipple is still refused, but the message now names the version that last opened it and how to recover. Nothing checks for updates or contacts anything.
- Signed multi-arch images: pushing a release tag now builds, scans and smoke-tests a linux/amd64 and linux/arm64 image and publishes it to `ghcr.io/wptk/kipple` with a cosign signature and build provenance; a prerelease never moves `latest`.
- First-run setup without an `.env` file: a server started without an account prints a one-time setup code on standard error (`kipple setup-token` shows it again), and the browser uses it to create the account with a password, with Cloudflare Access, or with no password at all (open mode: only from this computer or Tailscale, or also the local network when you allow it, which Kipple in Docker needs because it cannot tell this computer from the network there). New endpoints back the setup wizard, onboarding ("Run setup again") and the recommended feeds. Creating the account from `KIPPLE_USERNAME` and `KIPPLE_PASSWORD` works as before.
- A first-run setup wizard in the web app: enter the setup code Kipple prints at start (or open its link), create the account with a password, no password behind Cloudflare Access, or no password at all (open mode, with a plain warning that it is only for this computer or Tailscale and the reasons a network is refused), then choose a time zone (preselected from the browser, searchable), a day and night theme with a live preview, import an OPML file, pick recommended feeds and optionally create the API password for sync apps. Every step after the account can be skipped, and Settings, Account & Devices has Run setup again.
- Sign-in for an account without a password (open mode) is automatic from an address Kipple allows and otherwise explains, in plain words, why it refused and how to get in, instead of showing a broken screen; Settings no longer offers Sign out for such an account, since Kipple would sign the browser straight back in.
- The setup wizard's Recommended feeds step now offers a real starter list of ten feeds in six categories (Design & UI, Art, Tech, Automotive, Books, Aviation), all ticked by default and each one skippable; `starter/feeds.json` is the file to edit, and `scripts/check-starter-feeds.mjs` checks that every feed is still live.

### Changed

- The default port is now 1919 (1138 when 1919 is taken and `KIPPLE_ADDR` is unset). An existing install with `KIPPLE_ADDR` unset keeps listening on 7080 through 0.x, with a warning at every start; that fallback goes away at 1.0, so set `KIPPLE_ADDR=:7080` or move to 1919. With `KIPPLE_ADDR` unset, `kipple healthcheck` tries 1919, 7080 and 1138.
- New installs record reading statistics and run the nightly job in UTC until you choose a time zone; existing installs keep America/New_York. A `TZ` environment variable, when set, now governs statistics and the nightly job too, and the in-app time zone is then shown read-only. Backup download names use the same zone.
- Settings, Account & Devices shows the time zone read-only, with the reason, while the TZ environment variable is set, as the setup wizard's time zone step does.
- Statistics: a read now needs reading time, not just a scroll. An opened article counts as read after 10 seconds of active reading, or after a scroll past a quarter of it with at least 3 seconds of active reading; a quick flick through an article, or paging past it with next and previous, is now a bounce. The rule is applied whenever the statistics are computed, so your existing history is reclassified too: items read, days with reading, streaks, average read length and quick-bounce rates can go down, and nothing stored changes. Articles opened before reading time was recorded still count as read, since there is no way to tell, and the Stats screen and the data dictionary now say so. (#120)

### Fixed

- Settings > About (and its debug text) reports open mode as "open (no password)" instead of "Cloudflare Access only", and shows the time zone in force now (`TZ`, else the zone chosen in Settings) instead of the one the server started with. (#131)
- The pull-and-run compose file (`docker-compose.pull.example.yml`, and its copy in the README) names the container `kipple`, so `docker logs kipple` and `docker exec kipple /kipple setup-token` from the quickstart work. (#124)
- The statistics data dictionary shipped in every export now says that a set `TZ` decides the local date and hour fields and the export's `tz`, not only the time zone setting; the compose example and the design notes describe the current time zone and port rules. (#132)
- `kipple healthcheck` with a `KIPPLE_ADDR` that names a host (such as `kipple-box:1919`) no longer reports a healthy server as unhealthy in setup or open mode, where the Host check answered it 421.
- `kipple password` refuses the example password `change-me`, like the setup wizard and `KIPPLE_PASSWORD` already did.
- Release images: `latest`, `X.Y` and `X` only move onto the highest stable tag (an older patch or a re-run no longer moves them backwards), a published `X.Y.Z` image can never be re-pointed at a new digest, tags with leading zeros are refused, the image's `version` label is the real release version instead of `sha-<commit>`, the binary in an official image now reports its build date, and the `base.digest` label is read from the Dockerfile's `FROM` line instead of a second copy that would go stale. (#125, #126, #127)
- The reading font can be chosen again in Settings > Appearance & Reading (every font, grouped, with a sample paragraph in the chosen font), from the Aa button on the Search screen as well as above every other list and article, and in the setup wizard, whose step 4 is now "Look and feel": a day and night theme plus the reading font, previewed at once and saved as the default for every device, with Skip putting this device's font back. It had been left only in the Aa menu since 0.2.0-alpha.2.
- Restoring a backup from an install on the old port 7080 into a new install that was not set up yet keeps port 1919, instead of moving the server to 7080 behind a 1919 port mapping while the health check still passed; restore says what it kept. (#139)
- Setup: a wrong setup code is tied to its field for screen readers, the password checks on the account step speak once a field is left rather than on every keystroke, and an OPML file over the server's 8 MB limit is refused before it is uploaded (also in Import OPML). (#145, #146, #147)
- Open mode: a browser that does not keep the session cookie now gets a message about cookies instead of signing in over and over, and Try again after the account got a password moves to the sign-in form. (#140, #141)
- The signed-out screen no longer shows the password form when Kipple cannot be reached or answers with a server error: it says so and offers Try again (the form still appears for an older server), and the sign-in form follows a Kipple that has gone into open mode. (#134)
- Setup: Back and Skip are disabled while a step is saving, a second API password warns before it replaces the one shown once, the step 2 password is dropped when setup ends elsewhere, the typed user name survives a timed-out setup session, and the step 7 password field no longer flashes for an account without a password. (#142, #143, #144, #148, #149)
- Setup: trying themes in the look step is only a preview on this device and no longer writes theme overrides to the device profile, whether you continue, skip or end setup. (#135)
- Setup: Skip the rest of setup on the time zone step now keeps the zone shown instead of leaving Kipple on UTC, and a stale /welcome address opened before the account exists no longer carries the new account past that step. (#133)
- Feed icons: the favicon finder no longer tries an icon link whose resolved address is not a valid URL (such as an unbracketed IPv6-style host); it is skipped like any other unusable link. (#157)

### Security

- In open mode an open live-update stream is closed as soon as "Also allow devices on my local network" is turned off (or another security setting stops admitting the device), and at the next heartbeat when the device moves, instead of staying open.
- In open mode a device in Tailscale's address range counts as a tailnet device only when its connection arrives on this machine's own Tailscale address; the same range arriving on the local network interface is treated as a LAN device.
- Open mode no longer takes a request for Tailscale Serve because its Host ends in `.ts.net`: a same-machine reverse proxy that passes the client's Host through could otherwise hand a remote client a session and a Reader API password. Serve is now recognised only by what `tailscaled` itself sends (one tailnet `X-Forwarded-For` address, a matching `X-Forwarded-Host`, `https`) on a machine that has a Tailscale address. (#128)
- During setup Kipple answers only requests addressed to an IP address, localhost, a single-word name, a `.localhost`, `.local`, `.lan`, `.home.arpa`, `.internal` or `.ts.net` name, or a name listed in `KIPPLE_ALLOWED_HOSTS` or in Settings (421 otherwise), which blocks DNS rebinding. Open mode is stricter: an IP address, localhost, a `.localhost` or `.ts.net` name, or a listed name, since other devices on the network can answer single-word and `.local`-style names (#138). Open mode also refuses requests that arrive through a proxy or tunnel. With a password nothing is refused; an unlisted name is only logged.
- An address locked out of the setup code screen after ten wrong codes still has every code checked, so the right code is accepted at once even while another device behind the same Docker gateway keeps sending wrong ones; its wrong codes no longer count towards replacing the code and are answered after a one-second pause. (#156)
- On Windows the setup code file (`setup-token` in the data directory) is now readable only by the user Kipple runs as (plus SYSTEM and Administrators): the 0600 mode it was created with does nothing there, so it could inherit a folder's access list that lets every local user read it.

## [0.3.0-beta.3] - 2026-09-29

Fixes from the beta.2 UAT re-run (Suites 1, 2, 4 and 5): the backup dialog date, the OPML-import announcement, returning to a long list, the offline article screen, Feed Health and list header details, Manage this feed from an open article, a wide row scrolling the list sideways on a phone, and, on the owner's decision, an unsubscribed feed's starred-articles archive is no longer listed anywhere (web and Reader API). No new features; no schema migration.

### Added

- Developer tooling: `web/scripts/site-shots.mjs` captures the four kipple.cc screenshots (and the social preview) from a local instance seeded with `KIPPLE_SEED_SET=site`, and `docs/RELEASING.md` step 12 makes updating the website part of every release.

### Changed

- Reader API: the "Unsubscribed (starred)" archive feed is no longer listed in subscription/list or given unread-count entries, and its articles are no longer in the default folder's label stream. Its starred articles are still served in the starred and reading-list streams with their original feed's name as the origin title, though an app that only shows starred articles of its own subscriptions may no longer show them. (#100)

### Fixed

- The Export backup dialog no longer shows "Invalid Date" for when the backup was made; it now shows the real date and time. (#92)
- Feed Health: after a bulk Delete, Select mode now ends and the selection clears, the same as after Turn on and Turn off, so a feed you had ticked but hidden with the search is no longer left ticked and the Deleted message no longer covers the selection bar. (#96)
- The "Unsubscribed (starred)" holder for starred articles of feeds you unsubscribed from no longer shows up as a feed anywhere: not in the sidebar (nor in its folder's unread count, and a folder holding only it is hidden), not when switching feeds with [ and ], and "Manage this feed" on one of its articles says the feed is gone. The starred articles themselves stay in Starred, All and search under their original feed's name. (#100)
- Importing an OPML file no longer announces "N new articles" when the new feeds' first fetches finish: only a refresh you asked for (all feeds or one feed) announces new articles, as intended since #56. The server's `run.done` event now names the run's kind too, so a tab that missed the run's start still knows what it was. (#93)
- The list header's title is no longer squeezed to an ellipsis ("Al…" for All articles in Email - Compact) beside its buttons: when the pane is too narrow for both, the buttons drop to their own line and the title gets the full width, and it truncates only when it alone is too long. The empty state after marking everything read now says "Load it above" for a single new article instead of "Load them above". (#98, #99)
- Coming back to a long list (from Settings, an article or another screen) no longer leaves gaps between the rows, and puts you back on the row you left instead of a few rows above or below it: the list now remembers how tall its rows were, and measures the rows on screen even when it has just scrolled back into place. (#94)
- A list row with an unbreakable wide piece of content (a long address or word in an article's text) no longer widens its whole column past the screen: on a phone in the Cards layout the list scrolled sideways.
- Opening an article with the browser offline no longer shows a loading skeleton forever: an article saved on the device opens, and one that is not shows "Couldn't open this article" with Try again (without "Read the original", which cannot open offline either). On a phone the top bar with Back is now there while an article loads too, so an installed app always has a way back. (#95)
- "Manage this feed" is now in the More menu of the article you are reading, not only in a list row's menu, so on a phone you can open the feed's settings without going back to the list. (#97)

## [0.3.0-beta.2] - 2026-09-29

Fixes and polish from the beta.1 soak: the lead-image pick, the "N new articles" pill, scroll restore and mark-read-on-scroll, Feed Health and Manage Feeds selection and folders, a check-interval label, and the offline "read the original" button. Settings is split into six groups, Cards gets a real card shell, and a favorited folder can now be collapsed. No schema migration; the changelog is now assembled from `changes/` fragments (see `changes/README.md`).

### Added

- Developer tooling: changelog entries are now one small file each under `changes/` instead of edits to `CHANGELOG.md`, so branches no longer conflict on it; `node scripts/changelog.mjs` checks them (in CI), previews them and folds them into `CHANGELOG.md` at release (`changes/README.md`).
- Manage Feeds: folders collapse (a chevron per folder, remembered per device, same as the desktop sidebar) — this was the only feed-browsing surface on narrow/mobile widths with no way to collapse a folder. (#58)
- An article's ⋯ menu gains "Manage this feed", opening the feed editor (address, folder, layout, check frequency, disable or delete) for that article's feed. (#60)
- Feed Health gains a Select mode: tick feeds (or Select all) to turn several on, off, or delete them at once, with per-feed progress and a failure list, same as Manage Feeds' existing bulk move/delete. (#61)

### Changed

- Settings is no longer one long page. Its sections are sorted into six groups, each with its own address (`/settings/appearance`, `sync`, `statistics`, `filters`, `account`, `advanced`): Appearance & Reading (appearance, accessibility, lists and reading, keyboard, and the reading settings), Sync & Feeds (sync, library and images), Statistics (the statistics settings and your statistics data), Filters & Saved Searches, Account & Devices, and Advanced. On a wide screen a list of the groups stays on the left and the chosen group shows beside it; a bare `/settings` opens Appearance & Reading. On a phone, Settings opens on the list of groups, with the current theme and font, check interval and whether statistics are recorded under the groups they belong to, and a group opens on a page of its own with a back button. Moving between groups puts focus on the group's heading, and going back puts it on the group you came from. Advanced, now on its own page, no longer needs "Show advanced settings" to open. Every setting and its help text is unchanged. The "Settings > Statistics" links on Stats and Wrapped open the Statistics group directly. (#55)
- Cards now has a real card shell (raised surface, border, shadow, an inset lead image with its own rounded corners) so it reads as a card even in the single-column layout narrow viewports fall back to, where it previously looked identical to Editorial. Email - Compact drops its favicon entirely (it only showed past a width breakpoint before), so it stays the clearly terser option next to Compact, which always shows one. (#57)
- Manage Feeds: the drag handle and each feed's edit (pencil) button are hidden by default and appear only in a new Edit mode (a header toggle next to Select), so a plain visit to the screen is just a list, not a wall of reorder/edit affordances. (#59)
- Mobile bottom tab bar: a touch more breathing room above the icons and a soft top shadow in place of a flat hairline, so the boundary against image-forward list content reads as intentional rather than a stray line. First pass pending confirmation on a real device. (#62)

### Fixed

- The "N new articles" pill and its screen-reader announcement no longer fire for a periodic background poll, a newly subscribed feed's first fetch, an OPML import or a retention trim — only for a manual refresh (all feeds or a single feed). (#56)
- Manage Feeds: a folder collapsed on this device (here or in the sidebar) hid its feeds even in Edit and Select mode, where its chevron is replaced by a grip or checkbox, so those feeds could not be edited or ticked — yet Select all and shift-click ranges still included them, so a bulk Delete could remove feeds you never saw ticked. Edit and Select now show every folder open; the collapsed setting is untouched and applies again afterwards. (#58)
- Feed Health: in Select mode, a search or filter that hid feeds you had already ticked left them selected, so "N selected" and Delete, Turn on or Turn off still counted and acted on feeds you could no longer see, and the header checkbox cleared them along with the visible ones. The count and every bulk action now use only the ticked feeds on screen. (#61)
- Card thumbnails no longer come out blurry on feeds whose content leads with a small fixed-size crop (a WordPress featured-image thumbnail, say 300x100) ahead of the real photo further down: the lead image is now picked by size — the largest `srcset` candidate or declared width/height — instead of "the first `<img>` found." (#71)
- Entering a list whose data changed since you last scrolled it (new arrivals, a mark-all-read, a resync) no longer restores your old scroll position over the freshly loaded rows, and "mark as read while scrolling" no longer marks rows that a restored or jumped-to scroll position skipped past without ever actually rendering them on screen. (#72)
- Fixed two regressions in the #71 lead-image fix, caught in code review before they reached anyone: a real photo with no declared size could be beaten by a much smaller sized image (an avatar, a share icon) elsewhere in the same content, and a `srcset` candidate whose URL contained a comma (a common CDN transform pattern, e.g. Cloudinary's `w_300,h_200`) could be split apart into a broken URL. A wide, short strip in the article (a 728x90 ad or a divider) also no longer beats the article's picture as the lead image. (#76)
- Fixed three edge cases in the #72 scroll fix, caught in code review before they reached anyone: the staleness check compared against a page that can itself still be stale right at the moment it's read, so a restored offset could still land over rows about to be replaced — it's now rechecked once the list's own data actually changes, not just once at mount; "seen" rows included the virtualizer's off-screen overscan buffer, which could still mark a few genuinely-unseen rows; and scrolled-past rows were forgotten if you opened an article before the mark-as-read settle timer fired, instead of being flushed immediately. The stale-offset check switches itself off once the list has settled, so a later refetch never scrolls you back to the top mid-read, and turning the setting off no longer marks the rows that were about to be marked. (#77)
- "Couldn't open this article" (the server is unreachable, or the article failed to load) said "you can read the original instead" but had no way to actually do that — only a "Try again" button. It now offers a "Read the original" button, using the article's address from the list it was opened from. (#78)
- Fixed two edge cases in the #56 "N new articles" fix, caught in code review before they reached anyone: a "Refresh all" run announced every one of its own per-feed fetches to the screen reader in addition to its own run-level total, and a person's own refresh request that happened to join an already-running scheduled fetch for that feed was reported as "scheduled" and got no pill or announcement at all for the new items it found. Only a person's own refresh or a "Refresh all" run counts for this: an OPML import run or a new feed's first fetch that joins a scheduled fetch still stays silent. (#79)
- A check interval that isn't a clean multiple of an hour or a day (say, a custom 100-minute per-feed interval) showed as an unrounded decimal, like "Every 1.6666666666666667 hours", in Settings and the per-feed interval picker. It now reads "Every 1 hour 40 minutes." (#81)
- A folder you have favorited can now be collapsed and expanded from the Favorites section, in the sidebar and in Manage Feeds: it gets the same chevron and lists its feeds beneath it, sharing the folder's collapsed state on this device. Edit and Select in Manage Feeds keep favorites as plain rows. (#86)

## [0.3.0-beta.1] - 2026-09-27

Phase 5, release readiness: the full code audit and its follow-up review round, optional Cloudflare Access token
validation with an optional web password, the scheduled auto-night theme, a documentation accuracy pass, and the
UAT plan's scripted and scenario suites. No schema migration. Feature-complete for 1.0: this and any further
`-beta.N`/`-rc.N` builds change only fixes, not features (see `docs/RELEASING.md`).

### Added

- Optional Cloudflare Access token validation: with `KIPPLE_ACCESS_TEAM_DOMAIN` and `KIPPLE_ACCESS_AUD` both set, Kipple verifies the `Cf-Access-Jwt-Assertion` header (RS256 signature against the team's cached key set, issuer, audience, expiry and not-before). It is off when both are unset, and setting only one stops startup. A verified token never replaces the session cookie. `GET /api/auth/me` gains `password_set`, `access_enabled` and `access_email` (the verified token's email, or null) and the bootstrap `user` object gains the first two; Settings shows the Access email. The team's key set is cached for an hour and refreshed in the background, so a slow Cloudflare never stalls a request.
- Optional web password, only with Access validation on: Settings > Remove web password (offered only through a verified Access sign-in, and asking for the current password) leaves an account that signs in with an empty password, and only on requests that carry a verified Access token; a LAN request without one is refused, and a refused token counts toward the login lockout (a missing token does not, and a key set Cloudflare cannot serve answers `503 access_unavailable`). A password sent to such an account is checked against a decoy hash, so it looks exactly like a wrong password. A new account still always gets `KIPPLE_PASSWORD`. An account with a password always needs it. Set a password again from Settings (the Access sign-in stands in for the current one) or with `kipple password`. Startup warns when an account has no password while Access validation is off. The Reader API password is unchanged.
- Scheduled auto-night theme (#32): "On a schedule", next to "Follow system" in Settings > Appearance and in the reading menu's theme select. It uses the same Day and Night theme picks but switches at two times of day set on the device ("Night starts", default 21:00; "Day starts", default 07:00), on the device's own clock and whatever the OS's light or dark setting says. The night window may cross midnight; equal times keep the day theme. The switch happens live (no reload) and is already right at first paint. Per device like the rest of the appearance: new hidden device-scoped settings `ui.theme_schedule` (with `ui.theme` `system`) and `ui.theme_night_start`/`ui.theme_day_start` (24-hour `HH:MM`). An older client or tab reads the schedule as Follow system and leaves it in place; picking a fixed theme (from any client: `PATCH /api/device` or, for the account defaults, `PATCH /api/settings` with a theme id and no `ui.theme_schedule` turns it off, and so does Make default copying a device's fixed theme into the account defaults, which never takes a fixed theme together with a schedule flag that is on) ends the schedule. When an account write leaves a fixed theme with the schedule off (by that rule, or sent that way as the web app and Make default do), a device with its own "Follow system" theme that was showing the account's schedule keeps it: the flag is copied to that device in the same transaction. No schema migration.

- Developer tooling: `npm run uat` (`web/uat/run.mjs`), UAT Suite 1 from `docs/uat-plan.md`. Playwright and axe-core walk every screen (the five list layouts, article, search, feeds, health, settings, stats, Wrapped) in Paper and Midnight at desktop, 768 px and 390 px, and check for console errors, failed `/api/*` requests, WCAG 2.2 AA violations, sideways scroll or content past the right edge, and rendered `undefined`/`NaN`/`[object Object]`/`Invalid Date`, then runs the theme contrast check over all 20 schemes. It writes `report.md` and `report.json` under `web/uat/results/`, takes waivers (each with a reason) from `web/uat/waivers.json`, and refuses anything but a loopback address with the seed's credentials unless `--allow-remote` is given (it opens an article and uses a device of its own, reused across runs). Run by hand before a release (`docs/RELEASING.md` step 2), not in CI. New dev dependency `@playwright/test` (Apache-2.0).

### Changed

- The sign-in form no longer requires the password field, so an account without a web password can sign in through Cloudflare Access. An empty password on an account that has one is still refused, and is no longer counted toward the login lockout.
- Documentation brought up to date with phases 4 and 5: `docs/deploy.md` gains a Cloudflare Access section (and how to get a password back after turning Access off), `docker-compose.example.yml` lists the Access variables, and the README status, design notes (scheduler, Reader API, web API errors, package layout), release, UAT, SQA and risk documents no longer describe shipped work as upcoming or cite files that are not in the repository.

### Security

- Images: a feed's "allow insecure TLS" now applies, like "allow private network", only to images on the feed's own host (its subdomains and bare/www twin included); third-party images in that feed are fetched with TLS verified. The image proxy checks every redirect hop against the image's host, so a feed-host image that redirects to another private address or host is fetched through the guarded transport.
- Feed fetches: "allow private network" and "allow insecure TLS" apply to redirect hops on the feed's own site only; a redirect to another host (loopback, another LAN address, a metadata address) is refused by the address guard.
- Editing a feed's URL to another site resets "allow private network" and "allow insecure TLS" unless the same edit sets them, as a redirect migration does and as the held-redirect note says. Editing the address of a feed with either of them on no longer loses it silently while the switches still look on: the feed editor says so next to the new address and offers "Keep for the new address", which sends both as shown (so a LAN feed moved to another LAN name or address keeps its grant, instead of the save failing or quietly dropping it), and when the server did turn them off, or removed a saved login because the host changed, the confirmation says so. The held-redirect note says they are cleared unless the edit keeps them on.
- Feed fetches: a bare LAN name and a longer name that merely starts with it are no longer the same site. A feed on `http://nas/` with "allow private network" that redirects to `nas.attacker.example` (a public name whose DNS can point at a private address) now has that hop checked by the address guard. A single-label name and its qualified form still count as one site for local suffixes no public registrant can hold only (`nas` and `nas.lan`, `.local`, `.home.arpa`, `.internal`, `.localdomain`, `.home` or `.corp`); the same rule decides whether a permanent redirect or a URL edit moves a feed to another site. Nor do a single-label feed host's subdomains or `www.` twin share its exceptions (redirect hops, full-text extraction, image proxying, favicons) or its HTTP credentials: a LAN name such as `news` or `app` is also a public TLD, so `evil.news` is anyone's. A LAN feed whose search domain is a real domain (`nas` to `nas.home.example.com`) now has that redirect held or refused: edit its address to the full name and choose "Keep for the new address".

### Fixed

- A failed session lookup (a busy database) answers a server error instead of 401, which signed the web app out although the session was valid. Signing in during a search-index rebuild answers 503 maintenance instead of 500.
- The web app retries a change the server refused with 503 maintenance (a search-index rebuild) after its Retry-After, for up to a minute, instead of reverting it; if it still fails, the message says the server is busy rebuilding its search index.
- Deleting a filter no longer stops with the rule disabled but still listed when one round restores nothing without finishing.
- A feed being deleted no longer appears in the feed list, the Reader API subscription list or unread counts (with a `kipple:deleting:` address) while its items are purged, nor in the folder unread counts, the unread total (the badge and the status poll alike), the muted counts (total and per filter), the live per-feed counts, the article lists, search, Mark all read and the Reader API streams (except Starred ones: its starred articles are kept and move to the archive) or an OPML export (including the OPML in a backup), which wrote its placeholder address as the feed URL. The health page still lists it, so an interrupted delete can be finished from there.
- A Reader API folder rename that merges into an existing folder keeps the old folder's filters at the scope they had instead of deleting them: each becomes a feed filter for each feed that was in the old folder (the archive feed aside), so it never starts matching the feeds already in the target folder. The rule itself becomes the first feed's filter with its match count; the copies for the other feeds start with none, and each keeps its feed's muted articles and any reason Kipple switched the rule off for; a merge whose copies would not all run as the rule runs now (past 200 filters, or another set-wide filter limit) is refused with nothing changed (answered `OK`, as a refused folder name is, and logged), and an empty folder's filters go with it. Merging the default folder away no longer moves the archive feed out of it, and an open Filters screen reloads after a merge. `subscription/edit` with one title for several feeds renames none of them instead of giving them all that title, and with one title per feed it applies the whole batch in one transaction, so a failure part-way changes nothing instead of leaving the first feeds edited behind a 500 (titles pair with the `s` values as sent, so an unusable `s` no longer shifts its title onto the next feed, and titles that do not pair one to one with the `s` values rename nothing); an `ot`/`nt` beyond year 2100 (a millisecond value) is logged.
- Scheduler: a second import or retention run no longer hides the first from the status, its progress or the busy signal (the favicon finder could resume mid-run); 500 or more due feeds on one held host (a 429 with a long Retry-After) no longer starve every other feed; a recovered panic in a trim job, or after a fetch committed, no longer backs off a healthy feed.
- Statistics: switching statistics off and back on no longer stops the web app from sending reading statistics until a reload; statistics are kept on the device, not sent and lost, while the access-proxy sign-in has expired; the summary no longer fails with 500 when a statistics delete removes the longest read while it is computed; the data dictionary describes `enabled` correctly for summary exports; the hidden `stats.api_single_read_is_open` setting says it is reserved.
- Web: Escape that closes a menu or dialog no longer also goes back (leaving the article or Search); after the selected row leaves the Unread list, the selection moves to the next row instead of j/k jumping to the top or bottom; Your year shows an error with Try again instead of an endless loading state; Mark this fetch read refreshes loaded article lists; `/` on the Search screen focuses the search box instead of clearing the search; the status fallback poll can no longer run twice at once.
- The image cache no longer deletes a freshly cached copy when an earlier reader found the old file already evicted.
- Web (UAT Suite 2): `/` pressed on another screen opens Search with the caret in the search box instead of on the screen heading (other in-app arrivals at Search still focus the heading, and a page load still puts the caret in the box). A highlight filter in Settings says it marks matching words as you read (or that highlighting is off on this device) instead of always saying it has not matched anything, since highlights are never counted, and says nothing while it is switched off. The OPML import summary no longer mixes singular and plural for one feed ("1 feed was already in Kipple and was left as it is", "1 feed was listed in more than one folder. It stays in the first.").
- Your year and Stats no longer show "Only N day(s) of reading so far" when there were opens but no reads (zero days with reading); the dedicated empty states already say so. The empty Unread list, when new articles have already arrived and are waiting on the "N new articles" pill, now says so instead of claiming they "appear after the next refresh".
- Accessibility (UAT Suite 1): the Manage Feeds Select/Done button keeps its name for screen readers below 400 px, where its text is hidden, and its name alone carries the state (no longer also announced as pressed) (#47). Secondary text on a selected row or option meets 4.5:1 in Midnight (text2 `#9a9a9a` to `#a6a6a6`, was 4.05:1), Graphite (`#a3a3a0` to `#b8b8b5`, was 3.59:1), Carbon (`#a3a8ae` to `#a7acb2`) and Lamplight (`#b89a72` to `#bda078`), and `npm run contrast` now checks secondary text on the selection color; Cocoa Mid (4.00:1) still misses it and is listed as a known gap pending a design call (#48). The Your year content can be focused and scrolled with the keyboard, with its focus ring drawn inside the pane (#49).

## [0.3.0-alpha.7] - 2026-09-27

Wrapped, a yearly summary with an opt-in share sheet (phase 4, fourth and final step). No schema migration of its own.
The first deployed build after 0.3.0-alpha.4: it also ships 0.3.0-alpha.5 and 0.3.0-alpha.6, which were never deployed
or tagged on their own, so an upgrade from alpha.4 runs migration 0009 (from alpha.5).

### Added

- A yearly Wrapped summary at `/stats/wrapped`, linked from the Stats screen as "Your year": a year picker and seven cards (items read, active reading time, days with reading and the longest streak within the year, busiest weekday and hour, busiest month, top sources, and the longest read). A share dialog offers native share, downloading an image, or copying as text, with two toggles, both off by default, to include the top sources' feed names or the longest read's title; leaving them off means a shared summary is aggregate numbers only.
- Settings > Statistics: `stats.wrapped_enabled` (default on) shows or hides the yearly Wrapped summary. It changes only what is shown; statistics are kept and the server stores and shares nothing extra.

## [0.3.0-alpha.6] - 2026-09-27

Statistics export and data controls (phase 4, third step). No schema migration. Not deployed or tagged on its own:
it shipped in 0.3.0-alpha.7.

### Added

- Stats screen: an Export button opens a dialog to choose the format (CSV, JSON, JSON Lines), the contents (raw events or a summary), the range, and whether article titles and links are included, with a link to the data dictionary. Settings > Statistics gets a "Your statistics data" section to export, delete a date range (with a count and a confirming click) and delete all statistics (typed confirmation). Both stay available when reading statistics are off.
- Statistics export: `GET /api/stats/export` downloads the raw events as CSV, JSON or JSON Lines, or a summary of a range as JSON, for a chosen range (default all time), with or without article titles and URLs. Text cells that start with `=`, `+`, `-`, `@`, a tab or a carriage return are prefixed with a single quote so a spreadsheet does not run them as formulas, and a lone carriage return in a title is kept as a line break. It streams in pages and keeps memory small (a million rows in about three seconds).
- Export options and metadata: `bom=1` adds a UTF-8 byte-order mark to a CSV for Excel; raw exports send `X-Kipple-Rows` (the row count at the start, so a shorter CSV or JSON Lines file is known to be cut off), and every export sends `X-Kipple-Titles-Included`, `X-Kipple-TZ` and `X-Kipple-Include-Inferred`; a `titles=0` filename ends in `-no-titles`; a JSON export ends with `event_count`. The range of the summary and the export gains `last_event_date` (the newest date present, which can be after today); the `all` range still ends today, the all summary covers first date through today, and the raw all export includes rows dated after today. Raw exports also send an `X-Kipple-Rows-Sent` trailer, and `X-Kipple-Rows` counts records rather than lines and is now computed from the indexes.
- A summary export (`content=summary`) works while recording is turned off, from the stored rows, and says `recording_enabled: false`. Every JSON export embeds the full data dictionary.
- Deleting statistics no longer changes how the remaining opens are counted: the moment reading time was first recorded is remembered (hidden setting `sys.stats_timed_since`), so deleting the earliest data does not turn kept short visits into reads. A delete that stops partway says how many rows it removed (`deleted`, `complete: false`) and can be run again to finish; it extends its write deadline per batch.
- `GET /api/stats/dictionary` returns a data dictionary (JSON, or Markdown with `?format=md`) that describes every exported column, the event kinds, what counts as a read, local-time handling and how the summary fields are computed. JSON exports embed the same dictionary.
- `POST /api/stats/delete` deletes reading statistics events for a date range, or all of them with a typed confirmation, with a dry run that only counts. It touches only the statistics table, works in bounded batches, and is available while reading statistics are turned off, as are the exports.

## [0.3.0-alpha.5] - 2026-09-27

The Stats screen (phase 4, second step) and its summary endpoint. One schema migration (0009): a rollback goes through the
pre-migration snapshot. Not deployed or tagged on its own: it shipped in 0.3.0-alpha.7.

### Added

- Reading statistics summary: `GET /api/stats/summary` returns totals, a daily series, streaks, a weekday and hour heatmap, reading behavior, per-source figures and feeds that were never opened, for the last week, month, year, all time or a custom date range, in the configured time zone. It is read-only.
- Schema migration 0009: three covering indexes on the statistics table so the summary reads quickly. Building them scans the table once during the upgrade. An older binary refuses the migrated database, so a rollback restores the pre-migration snapshot (docs/deploy.md). The upgrade needs transient disk room (about twice the database plus the indexes at peak), documented in docs/deploy.md.
- Stats screen: a Statistics entry in the navigation (hidden when reading statistics are off) opens `/stats`, with a summary strip, a daily activity chart, streaks, a weekday-by-hour heatmap, reading habits, per-source figures (Items or Minutes, by Feeds or Folders) and the feeds that were never opened, for the last week, month, year, all time or a custom range.
- The summary reports `timed_seconds` and `timed_items` for each source, and `sources_truncated` when more than 300 sources had activity.
- Before a schema migration, Kipple checks the free disk space and refuses to start with a clear message, changing nothing, when there is too little room for the pre-migration snapshot and the migration.

## [0.3.0-alpha.4] - 2026-09-26

The reading statistics sender (phase 4, first step; the Stats screen follows in a later alpha) and its settings. One schema
migration (0008): a rollback goes through the pre-migration snapshot.

### Added

- Reading statistics sender: the web app now records `read_time` (active reading time only: the tab visible and focused, the article open, idle after 2 minutes), `scroll` (how far into an article a reader got, once per opening), `open_original` and `share` events. Every event carries a random `event_id`, and a repeated id is dropped by the server, so a retried or repeated send never counts twice. Unsent events wait in an offline queue that is cleared on sign-out.
- Settings > Statistics: `stats.enabled` (reading statistics on or off) and `stats.week_start` (first day of the week).
- Schema migration 0008: `stats_events.event_id` and a partial unique index on it. Building the index scans the table once during the upgrade. An older binary refuses the migrated database, so a rollback restores the pre-migration snapshot (docs/deploy.md).

### Changed

- With statistics off, the server records nothing, including star and unstar events from sync apps; starring itself still works. Existing statistics are kept, and turning the setting back on resumes recording.
- The stats ingest endpoint reads the statistics setting and the time zone once per request instead of once per event.
- `POST /api/stats/events` decodes each event on its own: a malformed event is dropped instead of rejecting the whole batch.

## [0.3.0-alpha.3] - 2026-09-26

Review fixes across ingestion, auth, images, filters, the web app and operations (from a local deep review of alpha.2), the
favicon finder (schema 6) and unread/unstar reporting for the Reader API `ot` filter (schema 7). Two schema
migrations: a rollback goes through the pre-migration snapshot.

### Added

- Feed icons: a background favicon finder now fills the icon store that the web UI's feed list and article rows, and the Reader API `iconUrl` for sync apps, already read. After a feed's first successful fetch, then at most weekly, and again when its site moves to another host (or, with no site address, its feed does) or its own feed host changes, it looks for the site's `<link rel="icon">`, `shortcut icon` or `apple-touch-icon` (preferring 32 to 180 px), falling back to `/favicon.ico`. A site address that changes only in scheme, path or query (a session id, a tracking parameter, http/https) is the same site: no new lookup and no reset of the retry backoff. It runs one lookup at a time, off the fetch path and not while a refresh-all, import or retention run is active or the scheduler is stopping, through the same address guard as feed fetches. A feed's "allow private network" and "allow insecure TLS" cover only the feed's own host (its subdomains and bare/www twin), checked on every redirect hop: a site page or icon link on any other host goes through the guarded transport. One site is fetched at most once every 10 minutes: feeds of the same site (subreddits, channels) reuse the icon just found for it, or wait. User names and passwords in page, link or redirect URLs are never sent and never stored. Only PNG, JPEG, GIF, WebP and ICO images up to 256 KiB are kept, identified by their bytes (an ICO's first image must itself be a PNG or a bitmap, and at least 8 px); SVG and HTML are refused. An unchanged icon is not rewritten. A failed lookup retries after 6 hours, backing off to weekly, and never counts against the feed's health. Adds schema migration 0006 (`feed_icon_checks`); an older binary refuses the migrated database, so a rollback restores the pre-migration snapshot (docs/deploy.md).
- Schema migration 0007: `items.state_changed_at`, the time an item's read or starred state last changed, with a partial index. Every change after ingest sets it (read, unread, star, unstar, mark-all-as-read, auto-read, a restore from the ledger, a filter mute or un-mute to unread); ingest's initial state does not. Existing rows are backfilled from the read and star times. An older binary refuses the migrated database, so a rollback restores the pre-migration snapshot (docs/deploy.md).

### Security

- A feed's HTTP credentials are no longer sent on a redirect to plain http or to another host (including subdomains). A permanent-redirect migration to a different host clears the feed's HTTP credentials and resets "allow insecure TLS" and "allow private network", with a note in the fetch log.
- A feed's "allow private network" and "allow insecure TLS" now apply only to the feed's own host: during full-text extraction, and for images (cards, articles and extracted pages). Third-party links and images go through the guarded transport.
- The SSRF guard also blocks IPv6 site-local (`fec0::/10`), IPv4-compatible IPv6 (`::/96`) and the 6to4 relay range (`192.88.99.0/24`).
- ClientLogin no longer answers 401 for a password it did not check. Only failures count: after 5 in 10 minutes each further attempt from that client waits 2 s and is then checked, a second concurrent attempt waits for the first (bounded: 4 waiters, 10 s), and a successful sign-in neither counts nor resets the failures. Never a 429. An IPv6 client's whole /64 counts as one client, for ClientLogin and the web login lockout.
- A chosen Reader API password must be at least 16 characters. Generated passwords stay 24.
- A new data directory is created 0700, and a new database, with its -wal and -shm files, 0600.
- OPML import applies the feed URL check every other path uses (a literal private or loopback address is skipped) and the per-feed User-Agent rule (up to 500 characters, no control characters).
- Feed URLs with a user name or password in them are refused; use the feed's HTTP authentication setting.

### Changed

- `greader.ot_includes_user_changes` (default off) now also reports items marked unread or unstarred since `ot`, not only items read or starred, so a sync app hears about every state change made in Kipple. It reads the new `state_changed_at`; with the setting off the `ot` query is unchanged. A star replayed from the offline queue with an earlier `at` still counts as a change at the time the server applied it.
- Regex filters are limited so they cannot stall fetching: a counted repeat can be at most 50 (nested repeats multiplied), one pattern at most 500 instructions (was 5000), and all enabled regex filters together must stay under a cost limit. A stored rule over the new limits is dropped at ingest with a log warning.
- Deleting a filter with a large restore finishes in rounds of about 40 s (HTTP 202 `done:false` until done); the app repeats it automatically. The answer now includes `made_unread`.
- Retention trims at most 2000 items per transaction, oldest first, and a feed delete removes its items in short batches, so a feed with a huge backlog can no longer make every commit or delete time out. `POST /api/maintenance/fts-rebuild` has its own 45 s limit.
- The image cache cap counts each file as whole 4 KiB blocks plus its URL, and downloads in progress; saved hotlink hints are capped at 10,000 hosts.
- Each feed body is decoded once instead of twice.
- Docker images report the real version (`KIPPLE_VERSION` / `KIPPLE_VCS_REF` build args; CI passes `git describe`). Base images and the local CI's gitleaks and Trivy images are pinned by digest; deploys check out the release tag; rollback goes through `kipple restore` and never a copy over `kipple.db`.
- `.dockerignore` keeps `.env` files in subdirectories out of the build context. `npm run seed` only deletes a data directory it created unless `--force` is given. SECURITY.md points to GitHub private vulnerability reporting.
- Up to 50 enabled regex filters, with a set-wide cost cap that fits about 40 typical keyword alternations. A stored filter that no longer meets the limits is switched off with a visible reason (shown in Settings > Filters) instead of blocking other filters or being skipped silently.
- Keyword filters are matched against a fetch's new items before its database write, so costly regex rules no longer hold the single writer; the write re-evaluates if a filter, the feed's folder or its title changed in between.
- A permanent redirect within the same site (same registrable domain, or a LAN name gaining its domain) keeps the feed's credentials and network exceptions; a move to another site while any is set stays pending (`redirect_held_new_site`) instead of migrating.
- OPML import no longer skips feeds on a literal private address; they import with "allow private network" off. Pre-restore directories are named in UTC (`pre-restore-<UTC>Z`); older names are read as local time.

### Fixed

- A panic while fetching a feed no longer crashes the server; it is logged and recorded as an error for that feed.
- Reader API clients can no longer see a full-text item before its hold starts. A feed disabled, deleted or edited while its fetch waited in the queue is no longer fetched with stale settings. An import run no longer silently drops feeds when loading them fails. The publisher Expires hint is measured against the response's Date header.
- `KIPPLE_PASSWORD` and `KIPPLE_API_PASSWORD` are checked against the account length limits when used, and `change-me` is refused; `.env.example` ships an empty password. `KIPPLE_PUBLIC_URL` must be an absolute http(s) URL and `KIPPLE_SCHED_TICK` at least 1s. A trusted proxy written as `::ffff:a.b.c.d` now matches.
- A folder named like `x/state/com.google/read` is a folder, never a state stream. Folder names from the Reader API and OPML import are limited to 100 characters. A multipart form value over 1 MiB is refused with 413 instead of being silently cut.
- `kipple restore` as root also gives `kipple.lock` and a new `backup/` directory to the data directory's owner; pre-restore directories are named in UTC and pruned by time and numeric suffix. The whole shutdown fits one 25 s budget inside the 30 s `stop_grace_period`, and a startup error no longer leaves the scheduler running.
- Integer settings that are not whole numbers or out of range read as their default. Restore refuses a backup declared larger than 4 GiB or than the free disk space. The nightly snapshot fsyncs its directory. Stored user agents are shortened on a character boundary.
- An image source that stalls or drops after its first bytes is remembered as a failure (10 minutes, doubling); a stale card thumbnail is served when its original can no longer be fetched; rotating the secret no longer starts a second image handler; a JPEG with a malformed EXIF length no longer panics; with the cache off, a thumbnail URL is not cached as immutable.
- Filter preview and "apply to existing articles" see every field the other rules read (star rules on content or categories, inverted rules, text beside regex). The preview stops at its budget; an apply stops on cancel; renaming or reordering a filter no longer cancels its apply, and a cancelled apply is reported as `cancelled`. A highlight filter saved with no fields highlights titles. Stats snapshots the feed's display title, and `POST /api/stats/events` accepts `client` in the body.
- YouTube playlist embeds and Vimeo unlisted videos keep their parameters; image-map `<area>` links follow the link rules; the page CSP no longer keeps a stale image mode after a race; an auto-read run cannot start after shutdown began waiting; "Make default" is held to the 8 KB cap.
- The offline queue: an online change made while queued changes are being sent is not overwritten; a change that could not be stored on the device is undone and reported; sign-out waits for offline copies to be deleted; an expired access-proxy sign-in asks to reload instead of saying offline. Marking a list read no longer turns articles read elsewhere back to unread; a malformed article address no longer blanks the app; highlights no longer redraw on every counts update; device settings are not reverted by a stored bootstrap; article and site links open only http and https; the offline notice is announced by screen readers.
- Deleting or unsubscribing a feed can no longer leave it subscribed with its history gone: the feed is marked first and never fetched again, an interrupted delete is finished at the next start (or by deleting it again), and the Reader API unsubscribe is not cut short by a client timeout.
- A feed far over its retention cap is trimmed by follow-up trim jobs queued right after the fetch instead of one batch per later fetch.
- During a search-index rebuild other writes answer 503 with Retry-After instead of timing out with a 500. A filter delete that runs past its budget answers 202 (resumable) instead of 500; creating a filter during shutdown reports the apply as busy instead of failing.
- A basic-auth feed that redirects to a subdomain of its host keeps its credentials (never over an https to http downgrade). Full-text extraction applies a feed's network exceptions to the host's subdomains and its bare/www twin too, and says so when it withholds them.
- Shutdown keeps 3 s for the database close alone; a panic while committing a fetch no longer leaves new items hidden from the Reader API; a queued feed edited or disabled while waiting is checked again before it runs; a panic in a password check no longer holds the only hashing slot; a leftover `KIPPLE_API_PASSWORD` that fails the length rules no longer stops the server (the Reader API stays disabled and the error is logged).
- A large download burst can no longer make one eviction empty the image cache.
- A star replayed from the offline queue can no longer restore a trimmed article whose restore window had already closed when the server received it; a restored read article gets the real time as its read time.
- The sign-in screen says so when the sign-in in front of Kipple has expired (and Reload reaches it even on a slow network) instead of reporting a wrong password. A stalled request sending offline changes no longer holds up opening, starring or marking articles. Articles a bulk mark left unread come back instead of disappearing. Mark-read-on-scroll no longer retries with an error at every scroll pause. A failed background refresh keeps the reader on screen. The error screen clears when you navigate, and Try again re-downloads a screen that failed to load.

## [0.3.0-alpha.2] - 2026-09-26

Phase 3: installable app, offline reading and queued changes, plus the two reserved Reader API settings.

### Added

- `greader.ot_includes_user_changes` (default off, hidden): with it on, `stream/items/ids` with `ot` also returns items read or starred since `ot`, so sync apps hear about changes made in Kipple.
- `greader.subscribe_fetch_now` (default off, hidden): with it on, a feed a sync app adds is fetched at once, waiting up to 8 s per request, instead of on the next scheduler tick.
- `GET /api/items?include=content` returns each item with its full content (as `GET /api/items/{id}`), at most 50 a page, so a client can store a page for offline reading in one request.
- `PUT /api/items/{id}/star` accepts `at` (unix seconds): a star or unstar queued offline is recorded when it happened (up to 30 days back; older is stamped 30 days back).
- Every `/api/*` response carries `X-Kipple-API` (the web API contract version), the server half of the handshake the app uses to notice it is out of date.
- Files at the top of the web build (manifest, service worker, icons) are served at the site root with revalidating cache headers; `sw.js` is sent as JavaScript with `Service-Worker-Allowed: /`.
- Installable app: a web manifest, generated icons (Apple touch icon, maskable icon, favicons) and status-bar meta tags in `index.html`.
- Service worker (`/sw.js`, built with the app): the shell precached for offline launch, network-first with the last good copy for the unread list, item lists and articles, cached images, update on open, and cleanup at sign-out. See design section 7.9.
- Offline changes: star, unstar and mark-read keep working with no network, wait in a queue on the device and are sent, in order, when the connection returns. A line above the app says when it is offline, how many changes wait and when a newer version is ready.
- The app keeps the first page of Unread (with full text) on the device for offline reading, refreshed at most every 15 minutes and never with data-saver on.

### Fixed

- Small font subsets were inlined as `data:` URIs and blocked by the page's `font-src 'self'` policy; the build no longer inlines any asset.
- The changelog no longer repeats the 0.3.0-alpha.1 heading.

### Changed

- Auto-read includes disabled feeds and skips archived ones (unchanged behavior, now pinned by a test).

## [0.3.0-alpha.1] - 2026-09-26

First public build. Adds the Blue Oak license and third-party notices, the container health check and hardened
compose options, fuzz targets and a release checklist, restore and snapshot fixes, and local CI.

### Added

- The project is now licensed under the Blue Oak Model License 1.0.0 (`LICENSE`), with a generated `THIRD_PARTY_NOTICES.md` (bundled fonts, Go and npm dependencies; `scripts/gen-notices.mjs`). Both files ship in the image under `/licenses/`.
- `kipple healthcheck` subcommand: probes `/healthz` on the loopback address of `KIPPLE_ADDR` (3 s timeout, exit 0 only on HTTP 200), for the container `HEALTHCHECK` and for scripts.
- The image declares a `HEALTHCHECK` and OCI labels; `docker-compose.example.yml` shows hardened runtime options.
- `scripts/ci-local.ps1`: runs the CI steps locally (same pinned tools) for when GitHub Actions minutes are unavailable; a green run is what "CI green" means until they return.
- Developer tooling: native Go fuzz targets for the feed parser and charset repair, sanitizer (ingest and serve), OPML import, feed discovery, Reader API parameter reader, image proxy path and WebP cost model, backup extraction and settings validators, run by hand before a release with `scripts/fuzz.ps1` (not in CI); `docs/RELEASING.md` is the release checklist.

### Fixed

- `kipple restore` refuses a backup zip that contains any entry with a directory part (`../x`, `/x`, `a\b`, `C:x`), listed in the manifest or not. Such an entry was never written anywhere, but a Kipple backup is flat, so a zip like that was not made by Kipple and is no longer restored from.
- The pre-migration snapshots (`backup/pre-migration-*.db`) and the nightly `backup/kipple-snapshot.db` are now created `0600`, like the export. They were `0644`, readable by any other user or container that can see the volume, and they hold the password hashes and the account secret. Existing files keep their mode; the nightly one is replaced with `0600` on its next run.
- `kipple restore` into an empty data directory no longer ends with "To undo, restore the file in that pre-restore directory" when it had just said there was no previous database to keep.

## [0.2.0] - 2026-09-26

Everything since 0.2.0-alpha.2, including the alpha.3 and alpha.4 builds (both deployed to Host-A).

### Fixed

- The article list no longer overlaps its rows or clips their text after you open an article and go back, or after the first load: rows are re-measured once the layout settles, instead of keeping their estimated height.
- Live updates: a stream that opens and immediately drops (a proxy that accepts then resets) now reaches the polling fallback after two failures instead of resetting the count on every open.
- Live updates: no misleading "No new articles" toast when a refresh finishes whose start event was missed.
- Sync: the first-run migration of old device settings only sends values that differ from the defaults, so untouched settings no longer override a different server default.
- Favorites: pinning a 501st item now shows the limit message instead of silently dropping it.
- Filters: an inverted highlight rule is now rejected with a clear message instead of being saved and never showing.
- Sanitizer: a self-closing `<video src="http://...">` or `<audio>` no longer keeps its insecure source; it becomes an "Open video" link like the non-self-closing form.
- Thumbnails: a lossy WebP is priced only when its VP8 key frame is exactly the size `DecodeConfig` reported (the VP8X canvas); a frame of another size, or no key frame, is refused and the original served, instead of relying on the decoder's own check.
- Thumbnails: a lossless WebP's prefix code groups are priced at what `golang.org/x/image/vp8l` really allocates: 24 bytes per symbol instead of 16 (the code lengths and canonical codes were left out, about 20% short on group-heavy files), and groups that no tile uses but the decoder still reads are now counted (a 64x64 file naming group 2,599 allocated 33 MiB against an estimate of 1 MiB). The entropy image is decoded during the header walk (up to 65,536 tiles) so the group count is exact rather than bounded by the tile count, which also prices few-group files lower.
- Image proxy: a failure to record a revalidated original or thumbnail in the cache index is now logged at debug level instead of dropped silently.
- Web UI, lists: a relevance search with no hits shows the "No results" message instead of a lone "Best matches first" header; row height estimates follow a change of the text-size setting; remembered scroll positions are capped at 100 lists.
- Web UI, accessibility: turning off "Listen to articles" while an article is being read aloud now stops the speech.
- Web UI, settings: turning off "Titles only in lists" returns to the layout you had before, even after a reload (kept in this device's prefs).
- Web UI, OPML import: the result now lists feeds that were skipped (bad addresses), settings in the file that were not applied (private-network and certificate-check flags are never taken from an import) and settings with unusable values; merged folder names were shown as "[object Object]" and now read "news into News".
- Web UI, search: typing a character and deleting it again no longer turns an Entered search back into a wider "still typing" search.
- Web UI, themes: if the server narrows the offered themes and this device's stored theme is no longer among them, the picker shows the default theme selected (with a note) and the Day and Night lists show what is really in force.
- Web UI: the feed editor is loaded on demand from the Health screen too, and error codes are read through `ApiError`.

Phase 2 (reading UI: backend and web app) so far. Schema 4 and 5 (migrations 0004, 0005) are here, not in the alpha tags.

### Added

- API: optional `expect_total` in `POST /api/library/auto-read/run`: when the total recounted at run time exceeds it by more than `max(100, 10%)` the run answers `409 total_changed` `{total, expect_total, message}` and marks nothing (the frontend will send the total its preview showed, so running feed by feed cannot slip a moved library past the confirm rule).
- API: device-profile key `client.search_order` (`relevance|newest|oldest`, default `relevance`) so the search order syncs per device; an unusable items cursor (unparseable, the old relevance form, or from another ordering) is now `400 {"error":"bad_cursor","message"}` instead of `bad_request` so the client can restart the list; new SSE event `folder.changed {folder_id?}` after every folder mutation (web create, rename, reposition, delete, reorder, feed moves, OPML import, and the Reader API rename-tag, disable-tag, subscription edit and import).
- Web UI, search: results mark the words you searched for (in fallback mode, the words it fell back to) and show "No exact matches: showing partial matches" when only partial matches exist; sort by relevance, newest or oldest (synced per device through `client.search_order`); a search that matches too much shows the server's message; "Mark all results as read" for a submitted search; a syntax help popover.
- Web UI, saved searches: save the current search from the Search screen; they appear in the sidebar with unread counts, and Settings > Saved searches edits, deletes and reorders them.
- Web UI, auto-read: Settings > Library has "Mark old articles as read after…" with presets and each feed can set its own; a preview and a confirmed "Mark N older articles as read now" handle what is already older. Changing a setting never marks anything.
- Web UI, images: Settings > Images has a cache size preset row, a stats card and Clear image cache; feed health shows the image cache size. A browser the server could not register keeps its settings locally and no longer retries failing saves.
- Web UI: appearance settings sync per device to the server profile (with Retry on failure and a one-time migration of old local values); Settings > Devices (name, list, copy, make default, forget, reset).
- Web UI: Settings > Filters (create and edit with a live preview, apply to existing articles with progress, delete with a restore choice), the Muted view with Restore and Edit rule, "Mute similar…" from rows and articles, and keyword highlighting in lists and articles with a reading-menu toggle.
- Schema 4 (`0004_filters_devices.sql`), schema only (filters, muted items, devices and auto-read all use it now, see below): table `filters` (keyword rules: scope, kind, action, terms, fields, options, hit counters), `items.muted_by` with the partial index `idx_items_muted`, `items.muted_was_read` (the read state before a mute), `categories_json` on `item_content` and `trimmed_content`, `feeds.auto_read_days`, and table `devices` (per-device appearance profiles). Additive and O(1); the runner takes its usual pre-migration snapshot first, and an older binary refuses a schema-4 database. Rehearsed on a copy of the real phase 1 database: schema 1 to 4 in 0.3 s (5,600 items, 138 feeds, 52.9 MB snapshot), integrity and foreign-key checks clean, row counts unchanged. Trim and restore now copy `categories_json` through the retention stub.
- `internal/filter`, the keyword rules engine (wired into ingest and the filters API below): text rules (single words, phrases with any whitespace between the words, whole-word boundaries, case and diacritic folding, CJK as substrings) and RE2 regex rules over title, author, content, URL, categories and feed title; global, folder and feed scope; invert; deterministic precedence (star beats mute, mute implies read, lowest mute id wins). Bounded work: at most 200 rules, 25 enabled regex rules, 2,000 enabled text terms, regexes rejected when empty-matching or over 5,000 instructions, and scanned text truncated (content 32 KiB for text and 8 KiB for regex, other fields 4 KiB). A required-literal prefilter keeps case-insensitive regexes fast. Measured: 10,000 items x 50 rules in about 1.7 s; 25 regex rules on a full scan in about 8 ms per item. Table, fuzz (four targets, seeds committed) and benchmark tests.
- Keyword filters at ingest. New items are evaluated against the enabled rules in the fetch commit (no network, a cheap in-memory evaluation, the compiled set cached per filter-write generation, so an unchanged rule set costs one atomic load): `mute` marks the item read and sets `items.muted_by` to the lowest matching mute rule, `mark_read` marks it read, `star` stars it (and beats a mute), `highlight` is drawn by the client. Reeder and NetNewsWire need nothing: a muted item is an ordinary read item, so unread counts and `xt=read` agree with the web. Muted items are skipped by full-text extraction (never queued, never held by the Reader hold), left out of `fetch.done.new_item_ids` (which gains `muted_items`), and counted against the retention cap but kept under their own allowance (the newest `min(muted, max(N/5, N - real))` muted items; real items keep the rest). Each fetch_log row notes `filters: muted N, marked_read N, starred N`; rule hit counts count only matches whose action took effect. Item categories are now stored at ingest (`item_content.categories_json`, at most 20 of 100 runes) so `category` rules work for new items. With no rules nothing changes.
- Marking an item unread, or starring it (web or Reader API), clears its mute; a plain mark-unread is the restore.
- Filters API: `GET/POST /api/filters`, `PATCH/DELETE /api/filters/{id}` (validation errors are `400 {"error":"bad_filter","field","message"}`), `POST /api/filters/preview` (a bounded dry run with counts and up to 20 sample cards, no writes), `POST /api/filters/{id}/apply` (explicit retroactive apply as a run with `run.start`, `run.progress` and `run.done` events, writes in batches of 500 behind the commit gate) and `DELETE /api/filters/{id}?unmute=keep|read|unread` (restores what the rule muted, in batches). `POST /api/filters` accepts `apply_existing`. Filter changes publish `filters.changed`.
- `GET /api/items?view=muted` (the Muted view, cards carry `muted_by` and `muted_by_name`); `view=all` and search now exclude muted items; mark-read `scope.view:"muted"` is accepted. Bootstrap gains `counts.muted` and `highlights`; the `counts` event gains `muted`; `items.state` may carry `muted`.
- Per-device appearance profiles (backend plan step 12). The HttpOnly `kipple_device` cookie (128-bit random id, `SameSite=Lax`, `Secure` when https, 400-day `Max-Age`, never accepted by the Reader API and never required) is issued by the first bootstrap or device request and selects a row of the `devices` table; its `settings` object holds overrides only (at most 8 KB). The effective value of a key is the device override, else the account default (the `ui.*` settings row), else the built-in default. New endpoints (session and same-origin like the rest): `GET`/`PATCH /api/device`, `PUT /api/device/name`, `GET /api/devices`, `POST /api/device/copy-from/{id|defaults}`, `POST /api/device/make-default` and `DELETE /api/devices/{id}` (not the current one). `PATCH /api/device` validates device-scoped settings with the same validators as `PATCH /api/settings`, and the web client's former localStorage keys (layout, per-feed and per-folder layout overrides, order, article and sidebar widths, link target, unread badge, text size, spacing, motion, shortcuts, and so on, named `client.*`) with whitelisted validators; unknown keys, wrong types and out-of-range values are `400 invalid_settings`, and an over-size profile is `413`. Bootstrap gains `device` (`id`, `name`, `profile`, `merged`). `GET /api/settings` metadata gains `scope` (`global`, `device` or `both`). At most 50 devices (only devices unseen for 30 days are evicted, see Changed), and the nightly job purges devices unseen for 400 days. Layout ids stay `magazine` and `headlines` (labels Editorial and Email - Compact).
- Settings: `ui.theme` now takes the twenty round-2 scheme ids (plus `system`); the ids of the first draft (`white`, `off-white`, `sepia`, `soft-green`, `brown`, `dark`, `oled`) still validate and are stored and read as `paper`, `linen`, `parchment`, `directory`, `cocoa-kraft`, `graphite` and `midnight` (and the retired `fern` and `cocoa` names, read as `directory` and `cocoa-kraft`), with no data migration. New `ui.theme_day` and `ui.theme_night` (defaults `paper`, `midnight`), `ui.list_density`, the spacing steps `dense`/`snug`/`standard`/`relaxed`/`airy` for `ui.reading_density`, the font Atkinson Hyperlegible Next, and the hidden `ui.device_defaults` (the account defaults of the `client.*` keys). A test keeps the Go scheme list in step with `web/src/theme/schemes.json`.
- Auto-read after N days (backend plan step 17, F5). New setting `library.auto_read_days` ("Mark old articles as read after…", group Library, Settings screen, days, 0 to 365, default 0 = off) and a per-feed `auto_read_days` (`PATCH /api/feeds/{id}`: null inherits, 0 is off for the feed, 1 to 365; reported in bootstrap feeds and the feed detail; this is the first use of the column from schema 4). A new `auto_read` step in the nightly job marks read the unread, unstarred, unmuted, unheld articles whose crawl time crossed the threshold since the last run (the window `(lastRun - N days, now - N days]`, unix arithmetic, so DST changes nothing), plus the matching trimmed-ledger rows the Reader API still lists as unread. Each item crosses once, so a manual mark-unread sticks; a server that was down resumes from the last completed run; and switching the feature on never marks history by itself. Batches of 500 behind the commit gate, no stats, `items.state` (`source:"auto_read"`) and `counts` events. No schema change (the recorded run is the system key `sys.auto_read_last_run`).
- `POST /api/library/auto-read/preview` (`{feed_id?, days?}` gives per-feed and total counts of what a catch-up would mark, "what if" without saving) and `POST /api/library/auto-read/run` (an explicit catch-up of everything already older: `202` run with `run.start`/`run.progress`/`run.done` of kind `auto_read`, one at a time, `409 confirm_required` above 100 articles unless `confirm:true`, `409 busy`); the active run is in bootstrap and `/api/status` `runs`.
- Saved searches (backend plan step 17, F4). The hidden setting `library.saved_searches` (group Library, default `[]`, at most 100 `{id, name, q, scope?, order?}` with a feed, folder or view scope, strictly validated) and the routes `GET/POST /api/saved-searches`, `PATCH/DELETE /api/saved-searches/{id}` and `POST /api/saved-searches/reorder`, which edit the list atomically (server-made ids, no lost updates between tabs) and answer with a live unread count from the same search as `GET /api/items?q=`, computed lazily, capped at 999 (`unread_capped`), budgeted at 200 ms per search (`unread:null` when it ran out). `saved_searches.changed` SSE event; bootstrap gains `saved_searches`. Deleting a feed or folder drops the scope of any saved search that named it (the search stays, over the whole library).
- Device profile key `client.highlight_keywords` (bool, default true): a device can turn off the drawing of keyword highlights.
- Image cache (backend plan steps 13 and 14). Images now go through Kipple and are cached on disk, bounded: the new package `internal/imgcache` keeps one file per image under `<data>/imgcache/` with its own SQLite index (`index.db`, never the main database), a size cap with least-recently-used eviction down to 90% (setting `imgproxy.cache_mb`, default 1024, 0 turns it off, range 64 to 20480, a lower value evicts at once), expiry of images not seen for 60 days, remembered failures (404, 410, 403, unsupported type and oversize for 24 h; 5xx, 429 and timeouts for 10 minutes doubling to 24 h), a free-disk floor (nothing is written below max(2 GiB, 5% of the volume)), atomic writes, startup repair of orphan, missing and half-written files, and a rebuild of a corrupt index. The proxy tees a miss to the cache while streaming it (a partial or oversize body is never cached), serves hits from disk with `ETag`, `Last-Modified`, `Range` and `Cache-Control: private, max-age=2592000, immutable`, revalidates stale entries (a slow or failing source serves the stale copy), makes one upstream call per image however many clients ask (single flight), and limits fetches to 4 per host on top of the global 8. The nightly job sweeps the cache and vacuums its index (`imgcache_sweep`). Backups and snapshots never include it.
- Card thumbnails (backend plan step 15). List cards now load an 800 px wide version of their lead image: the proxy URL gains a signed flag bit (`FlagThumb`, value 4, so every URL signed before it still verifies) and the thumbnail is generated on demand from the cached original and stored as a separate cache entry that counts toward `imgproxy.cache_mb` and is evicted by the same least-recently-used rule. JPEG, PNG and static WebP over 800 px wide and 150 KB become a JPEG at quality 80, or a PNG when they have transparency (there is no pure-Go WebP encoder, so WebP is decoded, never produced); EXIF orientation is applied and all metadata dropped; nothing is upscaled. Animated GIF and WebP, AVIF, small images and anything that cannot be decoded are served as the original and remembered for a day, so they are not retried. One transcoder (2 workers, queue of 16) with a 24 megapixel header check before decoding, a per-decode memory ceiling and a shared decode budget; when the queue is full or a thumbnail takes over 4 s the original is served and the worker finishes for next time. Measured: a 12 MP photo of 3.4 MB becomes 54 KB in 0.2 s. Article bodies and the open article's lead image keep the original. `GET /api/imgcache` gains `thumbnails`. New dependency `golang.org/x/image` (`draw`, `webp`).
- Hotlink retries in the image proxy: a 401, 403 or 429 (with no `Retry-After` or Cloudflare challenge) is retried once with a plain browser `User-Agent` and no `Referer`, then once with the image's own origin as the `Referer`; Kipple's address, the article URL and cookies are never sent. The shape that worked is remembered per host.
- `GET /api/imgcache` (`enabled, mode, cache_mb, max_bytes, used_bytes, entries, neg_entries, hits, misses, evictions, failures, since, oldest_access_at, disk_free_bytes, disk_floor_bytes, low_disk`) and `POST /api/imgcache/clear` (`{cleared}`). Settings `imgproxy.cache_mb` ("Image cache size", MB) and `imgproxy.mode` ("Load images through Kipple") join the Settings screen (group `images`). `GET /api/health/feeds` now fills `db.imgcache_bytes`.
- Search with stemming (backend plan step 16). Schema 5 (`0005_fts_porter.sql`) rebuilds the FTS5 index with `tokenize = 'porter unicode61 remove_diacritics 2'` and a persistent `bm25(4.0, 2.0, 1.0)` rank (title 4x, author 2x, body 1x): `running` finds `run` and `runs`, accents fold both ways, and a title hit outranks repeats in the body. The five FTS triggers and the `item_search` view are unchanged. It runs once in `BEGIN IMMEDIATE` behind the pre-migration snapshot (a failure rolls back and the old index survives). Rehearsed on a copy of the real phase 1 database (5,600 items): the rebuild took about 0.6 s (linear in the text, so roughly 10 s at 100,000 items), the whole schema 1 to 5 open 0.95 s, integrity checks clean, every hit of the old index is still a hit. Porter also merges words that share a stem (for example `news` now also finds `new`).
- Search query syntax (`q` on `GET /api/items` and `scope.q` of mark-read, one shared builder): `"exact phrase"`, `-word` or `NOT word` to exclude (needs at least one positive term), `title:word` and `author:"jane doe"` column filters (those two columns only; any other `x:y` stays literal text), `word*` prefix. With `typing=1` (search-as-you-type) the last word (at least 3 runes, 2 for CJK) is a prefix while the text does not end in a space. User text still never reaches FTS5 outside quotes, so it cannot cause a syntax error or an unlisted column filter (fuzz test with seeds).
- Search fallback: a search with no exact match in its scope is retried once as an OR of prefix matches, and the response says so with `fallback: true` (every page of that result; `false` otherwise), so the UI can show "No exact matches: showing partial matches". Mark-read by search picks the same mode the list showed.
- Web UI: Settings ask before a lower image cache size (which purges) or a lower retention (which trims); segmented settings apply on Enter, Space or click, not on arrow focus.
- A basic `README.md` and the `docs/HF` human-feedback folder.

### Changed

- Web UI, Settings: a choice in a segmented control applies on Enter, Space or click, not on each arrow key. Lowering the image cache, turning it off, lowering the days restore stubs are kept (they are removed that night for good) and keeping fewer articles per feed each ask first, and Reset asks too when it lowers.
- Web UI, auto-read: the catch-up sends the total its preview showed as `expect_total` (Settings and the feed editor); a `409 total_changed` refreshes the number and asks again, on top of the existing client-side recount of a preview older than a minute.
- Web UI, search: highlighting follows the server's parser exactly; opening a saved search never uses the search-as-you-type match; "Mark all" while typing a search explains why it waits.
- Web UI, saved searches: counts no longer show a dash while loading; a failed count retries, then offers Try again.
- Search prefixes: the unfinished last word is a prefix only when the request says `typing=1` (`GET /api/items`, sent by the search box while the user types), or as an explicit `word*`. FTS5's porter tokenizer stems a prefix query too (measured on the real library: `"running"*` and `"run"*` both return 988 rows), so the old rendering `("w" OR "w"*)` meant `stem*` and widened every search (`apple` 518 items became 851, `police` 36 became 173). Saved-search unread counts and mark-read `scope.q` were inflated by it; both, and any request without `typing`, now use the plain stemmed words. Prefixes need at least 3 runes (2 for CJK), at most 3 per query, at most 12 terms; the partial-match fallback drops words under 3 runes.
- Search cost: `snippet()` and bm25 are computed for the returned page only (ids first, then the page is decorated), and a search has a 500 ms budget; past it `GET /api/items` answers `422 {"error":"search_too_broad"}`. Pathological queries (`a b c … p`, a typo plus one-letter words, `a* b* … p*`) took 1.6 to 3.3 s per page on the 5,600-item real library and now take about 1 ms.
- Mark-read `scope` accepts `fallback` (bool): the list's own `fallback` flag echoed back, so "mark all results read" marks the set the list showed even when an exact match arrived after the list was fetched. Without it the server probes again, as before.
- Device registration is guarded: at most 5 new devices per login session per day (then the session keeps its last device), concurrent first loads share one device, the 50-device cap only evicts devices unseen for 30 days and never the session's own, and when it cannot make room the client is served defaults as an unsaved device (empty `id`, no cookie) instead of evicting recent profiles. `TouchDevice` decides on the reader pool and takes the writer only when the daily update is due.
- `store.GlobalAutoReadDays` and `store.AutoReadLastRun` return an error (`AutoReadLastRun` gains a third result).
- Relevance cursors (`order=rank`) changed form with the new rank basis: cursors issued before this version are a 400 (start the search again). Date cursors are unchanged and every cursor now also records the fallback mode. `GET /api/items` always returns `fallback`.
- Search text is no longer trimmed of trailing spaces before it is parsed (a trailing space means "finished word": no prefix on the last word).
- `imgproxy.mode` now defaults to `all`: every image goes through Kipple, so the page policy needs no `https:` in `img-src`. A stored `imgproxy.mode` value (an existing deployment that chose `http_only`) is kept. With the cache on it no longer forwards a browser's conditional request headers to the source.
- Store internals (no behavior change): the gate + write transaction boilerplate of `CommitFetchError`, `CommitSkip` and `TrimOnly` is now the shared `gated`/`batch` helper; every JSON column and `json_each` argument is encoded by one helper (`jsonText`) that returns the marshal error; the two uid lookups of a fetch chunk (live items and ledger tombstones) are one `UNION ALL` query; feed URL normalization and key come from one parse (`feedurl.KeyAndNormalize`) in `AddFeed`, `ValidateFeedURL` and the redirect decision. Benchmarks added (`BenchmarkApplyItemsRefetch`, `BenchmarkUIDLookup`).

### Fixed

- Live updates: a stream that opens and immediately drops (a proxy that accepts then resets) now reaches the polling fallback after two failures instead of resetting the count on every open.
- Live updates: no misleading "No new articles" toast when a refresh finishes whose start event was missed.
- Sync: the first-run migration of old device settings only sends values that differ from the defaults, so untouched settings no longer override a different server default.
- Favorites: pinning a 501st item now shows the limit message instead of silently dropping it.
- Image proxy: every image response (cold miss, first view, cache disabled) now carries `Cross-Origin-Resource-Policy: same-origin`, not only cache hits.
- Image proxy: rotating the account secret closes the old image handler and its thumbnail workers instead of leaking them; the stale-revalidation bound now covers the whole hotlink retry ladder; learned host hints are evicted one at a time instead of all at once; card image flags are looked up once per feed.
- Image cache: evictions are cancelled by shutdown, and long stored URLs are cut on a character boundary so they stay valid UTF-8.
- `kipple restore -` (read the backup from standard input, as RESTORE.txt and the docs say) no longer fails with "unknown option". A restore whose swap fails no longer leaves an empty `pre-restore-*` directory, and empty ones no longer count toward the three kept, so they cannot push out a real safety copy.
- Status page: the event log names each run by its kind (a filter apply or auto-read run no longer shows as "refresh", and reports articles changed), and logs `folder.changed` and `saved_searches.changed`.
- Reordering saved searches quickly no longer loses moves.
- The search box no longer undoes a scope or sort change made while you type.
- The auto-read catch-up reports the true number marked, shows a run immediately, recounts a stale preview and refuses to mark more than the preview showed; the what-if number can no longer be used to mark articles.
- Settings changed while this browser is unregistered are kept and sent once it registers.
- Device settings changed in another tab or browser are no longer overwritten by a stale value on the next save; the Unread badge (Dot/Off) and "Highlight keywords" now sync with the device profile and survive a reload; the first-run migration no longer turns the account's "mark read on scroll" into a per-device override; settings the server refused clear once you change them and can be discarded.
- Filter names are limited by bytes (CJK), "Mute similar…" splits spaceless titles, delete and apply dialogs handle stale counts and a busy apply, and keyword highlights match the rule engine (accent folding, retry after a whole-word miss, scan window).
- The article toolbar fits 375 px: Open original and Mute similar… moved into a More menu (the `o` shortcut still opens the original); auto-read runs show a quiet status line.
- Card thumbnails could crash-loop the container: the decode-memory estimate (3 bytes per pixel for baseline JPEG, 8 for progressive and PNG) was far below what the decoders allocate (a 24 MP CMYK JPEG was admitted at 72 MiB and needs about 214 MiB; progressive 4:4:4 JPEG costs 15 bytes per pixel, progressive CMYK 24, 16-bit interlaced PNG 16), so an OOM kill recorded nothing and every list render retried it. The estimate is now read from the file's own headers (JPEG components, sampling, Adobe transform and progressive mode; PNG bit depth, color type, tRNS and interlace; WebP chunk types) and covers every allocation including the halving and encode buffers, with a 5/4 margin; tests build 24 MP worst cases and check the real allocation against it (1.27x to 1.46x headroom for JPEG and PNG). The per-transcode ceiling drops from 96 to 80 MiB and the shared budget from 128 to 96 MiB, so the transient heap stays under 100 MiB. Before a decode starts, an `in progress` marker is written on the thumbnail key (10 minutes, doubling per repeat, not counted as a failure); a process that dies mid-decode leaves it behind and the next start serves the original instead of retrying. Scaling no longer allocates a boxed color per pixel for transparent, CMYK, 16-bit, paletted or 4:1:1 sources (everything is scaled into premultiplied RGBA).
- The image cache's eviction and idle-expiry loops ignored a failing index (a full disk, an I/O error) and re-selected the same rows forever while holding the cache lock, freezing every image request. They now stop at the first error or a batch that frees nothing, honor cancellation, and warn at most once per back-off (1 minute, doubling to 1 hour).
- A slow client could permanently break an image: the 15 s upstream timeout also ran while the proxy waited on the client, so a phone on a slow link reading a large image cut the upstream mid-body on every attempt. The body is now read into the cache file at the source's speed and the client is served from the file as it grows (fixed memory; the entry is committed and the fetch slot and flight released as soon as the source is done), and the 15 s only counts time spent waiting on the source, also when the cache is off.
- A thumbnail request whose original could not be cached (disk guard, failed commit) fetched the original a second time to answer, and with no free fetch slot queued twice (20 s) before its 503. The original is now streamed to the client from the one fetch, and a failure is answered once.
- A stale image whose revalidation got a 304 after its file had been evicted answered 502; it now fetches the image once more, unconditionally.
- Revalidating a stale image replaced the good cached copy with a failure entry when the source answered a 4xx (including a hotlink ladder ending in 403) or a page that is not an image (a CDN soft 404). The stale copy is now served and kept, and the next revalidation is put off (10 minutes, doubling to 24 h, also after a 5xx or timeout).
- The first response for an image carried the source's `ETag` while every later cached response carried the cache's checksum tag, so browser revalidation never matched after the first fill. A response that fills the cache now sends only `Last-Modified` (which the cache also serves); hits keep the checksum tag.
- A panic in the thumbnail leader leaked its single-flight entry, so later requests for that image waited 4 s and never got a thumbnail; the flight is now released on every path.
- `GET /api/health/feeds` walked and stat-ed every image-cache file on each call; `db.imgcache_bytes` now comes from the cache's own byte counter plus its index files.
- Thumbnails, decode-memory model (adversarial re-review): the JPEG header walk stopped at the first scan and read a stray `FF 00` as a segment, so a file could show it a fake grayscale frame inside a comment while `image/jpeg` decoded the real progressive CMYK frame (a 4000x2666 file estimated at 37.7 MiB needs about 245 MiB to decode), and an Adobe marker after the first scan (which still turns on the RGB conversion) was not priced. JPEGs are now walked strictly from SOI to EOI and anything that is not a well-formed stream (stray bytes or `FF 00` between segments, a second frame header, unsupported markers or sampling, no scan, no EOI) is not thumbnailed; the size must also match `image.DecodeConfig`. Lossless WebP (the image or a compressed alpha plane) is walked through its transforms, and a file with meta prefix codes (up to 2,600 Huffman groups, about 200 MiB for an 801x1000 picture) or a prefix code the walk cannot follow exactly is not thumbnailed (the meta prefix code refusal was later relaxed: such files are now priced with an upper bound and refused only over the ceiling, see below); the transform sub-images, the color cache and the trees are now priced. Such images are served as the original and the refusal remembered for a day.
- An original served at a thumbnail URL (queue full, a slow transcode, a crashed one, low disk, a refusal) carried the thumbnail's `Cache-Control: private, max-age=2592000, immutable`, pinning the full original under the thumbnail URL for 30 days. It now carries `no-cache`, or for a refusal `private, max-age=` the time left on the refusal; only real thumbnails are immutable.
- A revalidation that got a chunked body over 15 MiB replaced the good cached copy with a failure entry; it now keeps the copy and puts the next revalidation off, like every other failed revalidation.
- A thumbnail whose `in progress` marker could not be written (a full disk, a failing index) was decoded anyway, without its crash protection; now it is not decoded and the original is served.
- Past 20,000 failure rows, pruning removed the earliest-expiring rows first, which are the `in progress` markers, silently resetting the crash protection. Markers now have their own cap (5,000, the oldest go first), and failures go expired first, then least recently replayed.
- With the image body streaming straight through (cache off, low disk, a failed cache write), a slow client held its fetch slots for as long as the server's write timeout allowed, so eight slow phones could starve every other image. An exchange now gives its slots back after the upstream timeout plus 30 s (`SlotHold`), cutting a client that has not taken the body by then; a client reading from the cache file is unaffected.
- The nightly auto-read step read a failed settings lookup as "off" or "never ran", so a transient read error produced an empty window that the recorded run then closed for good. It now fails the step and records nothing; the next night repeats the window.
- `feedurl.KeyAndNormalize` did not equal `Key(Normalize(x))` for a query ending in whitespace before a fragment (`http://h/p?a=b #x`) or an IPv6 zone that does not survive a re-parse; the key is now taken from the normalized string, and a differential fuzz test (seeds committed, 60 s run) keeps them equal.
- `TestRestoreRefusesBadInput` failed about one run in five: it flipped a raw byte of the zip, which can land in a compressed stream and leave the decompressed bytes unchanged. It now rewrites the `kipple.db` entry with one changed byte and the manifest's checksum stale (200 runs clean).
- `DB.HoldPending` encoded the pending full-text ids in map order, so its JSON array was not deterministic (the CI flake `TestHoldPendingEncoding` saw `[42,7]`). The ids are sorted before encoding.
- A failed settings read (cancelled context, disk I/O error) was taken for "not set". Inside a write transaction it now fails the transaction (`LoadFetchSettingsErr`): retention trimming, restore of trimmed items, the stub and ledger purges, the full-text guard in saves and mark-all-as-read, and `PullInSchedule` no longer act on a compiled-in default (a wrong retention cap or restore window) and the batch retries. Outside a transaction the loaders log a warning and use defaults for that pass only; nothing caches them. A JSON value that cannot be encoded now fails with its own error instead of tripping the `json_valid` CHECK.
- Review of keyword filters (migration 0004, `internal/filter`, ingest, filters API):
  - A feed at its retention cap no longer trims the muted items its own fetch just added. Muted items now count against the cap but are kept under their own allowance (the newest `max(N/5, N - real)` of them, real items keep the rest), so the Muted view and delete-with-unmute keep working on busy feeds.
  - Deleting a filter un-mutes first and removes the row last (the rule is disabled meanwhile), the restore no longer depends on the request context, and a repeated `DELETE` finishes a cut-off one, including for an id whose row is already gone but that left muted orphans.
  - `?unmute=unread` restores only the items that were unread when they were muted (new `items.muted_was_read`, set at ingest and by a retroactive apply); items read earlier keep their read state and `read_at`. The aliases `?unmute=1` and `?unmute=true` now mean `read`, the safe mode.
  - A retroactive apply stops writing when its rule is deleted, disabled or edited: delete and patch cancel and wait for a running apply of that filter, and each write batch checks the rule is still stored, enabled and unchanged.
  - A rule that scans the `category` field never fires on an item without categories, so an inverted category rule no longer mutes every article fetched before categories were stored (ingest, preview and apply); the `category_new_items_only` warning says so.
  - The filter cache generation is bumped inside the write transaction, so a fetch commit taking the writer right after a filter write cannot use the stale rule set.
  - The full-text pre-pick predicts mutes with the same feed title fallback as the commit (the fetched document's title for a brand-new subscription).
  - Reader `disable-tag` repair: a correctly form-encoded label followed by a stray `&` is no longer glued into the folder name.
  - `GET /api/status` now carries the filter apply run in `runs` and the `muted` count.
- The hidden archive feed keeps its starred items: deleting it while it holds any (`DELETE /api/feeds/{id}`) answers 409 `archive_has_starred` (pass `?delete_starred=1` to really delete; `DeleteFeed` returns `ErrArchiveHasStarred`), and a Reader `unsubscribe` of it is skipped, logged and still answers OK, so the Reader API keeps the archive silently. Unsubscribing a batch that included it used to delete it (and cascade away every archived starred item, including ones just moved into it); it is now processed last and skipped while it holds starred items (`UnsubscribeSkipped` reports it). Starred items are only ever destroyed by `delete_starred=1`. Tests cover both batch orders, the archive alone and the `delete_starred` path.
- The nightly ledger purge used a fixed 180 days regardless of `retention.restore_days`, so a stub could vanish before its restore window ended if the setting grew. The horizon is now `max(180, restore_days + 7)` days, and `MaxRestoreDays <= LedgerDays` is a compile-time assertion.
- Sanitizer (review of phase 1): in-page links whose fragment held `&`, `'`, `(`, `)`, `*`, `+`, `,`, `;`, `=`, `@`, `/`, `?` (for example `#footnote's-1`) lost their href, because only a narrow set of fragments was shielded from the no-relative-URL policy. Every `#...` href is now kept, restored exactly. The shield placeholder carries a per-call random nonce, so a literal `https://fragment.kipple.invalid/#...` link in feed HTML is no longer rewritten to a bare fragment.
- Status page (`/_status.js`): when the event stream closes for good (a 401 after the session expires) it now says "events: signed out" and shows the sign-in form, or retries with backoff, instead of "reconnecting" forever; it shows liveness from the `heartbeat` event ("events: stalled" after 45 s of silence) and describes `counts`, `fulltext.ready`, `feed.changed` and `filters.changed` events.
- OPML import parsed every outline URL twice; `feedurl.KeyAndNormalize` parses once (`Key` and `Normalize` stay as wrappers).
- Reader API: NetNewsWire sends a folder id raw (`&` and `+` unencoded) only for `disable-tag`, so the repair now runs on the POST body of `disable-tag` alone; `subscription/edit`, subscribe and `rename-tag` parse exactly as in phase 1 (NNW encodes `&` and `+` there), so a stray `&` after a label can no longer create and file into a garbage folder. In `disable-tag` the glued tail stops at real parameter keys: identifiers, percent-encoded identifiers (`%54=`) and vendor keys with dashes or dots (`x-client=`, `client.id=`) are never swallowed; a name may start with `&` (`&Co`); merged names decode leniently (`My%20News&100%`); and it deletes only the folder that matches the fullest raw name (`AT&T` beats `AT`, a missing `AT&T` never deletes `AT`). Linear time, 64-part cap. Every other endpoint and every query string parses exactly as in phase 1. Internal: one `parseUserPath` replaces the duplicate label/state id parsers.
- Fetch pipeline (review of phase 1): a large feed committed in several chunks no longer shares one 10 s window across the chunks (each chunk gets its own budget); the backoff after a failed commit now escalates (in-memory count, capped like any failure backoff) instead of retrying at the first step forever; a UTF-32LE BOM is no longer mistaken for UTF-16LE (all UTF-32 and UTF-16 BOMs are decoded); the "response too large" message names the configured limit rather than always 10 MiB; `Cache-Control: private` now contributes no publisher refresh hint, as documented; the charset fixture generator no longer carries two no-op string replacements (fixtures unchanged).
- Thumbnails: the decode-memory model refused most libwebp lossless files and most lossy+alpha files (the compressed alpha plane is itself a lossless stream that libwebp writes with meta prefix codes): 16 of 179 real WebP files were wrongly refused. Meta prefix codes are now priced with an upper bound (the entropy image walked, at most one group per tile of it, capped at 2,600, times the per-group tree cost) and refused only over the decode ceiling; the 2,600-group 801x1000 crafted file is still refused, a few groups are admitted, and the memory tests gained multi-group cases proving estimate >= real allocation. Now 0 of the same 179 are refused.
- Auto-read: a nightly run that failed or was cut short at feed k left `sys.auto_read_last_run` alone although feeds 1 to k-1 had committed, so the next night repeated their window and marked read again an article the reader had marked unread in between. Each feed now keeps its own high-water mark (`sys.auto_read_feed_marks`, no schema change), cleared when a run completes.
- Auto-read: the nightly step took two commit-gate write transactions per enabled feed even when nothing qualified (about 276 for 138 feeds). A feed with nothing to mark now costs two reader-pool probes and no gate.
- `PATCH /api/settings` replacing or resetting `library.saved_searches` published no `saved_searches.changed`, and stored a scope naming a feed or folder that does not exist; it now publishes and answers `400 invalid_settings` for such a scope.
- Saved searches: a feed or folder deleted between the endpoint's scope check and the commit could leave a dead scope; new or changed scopes are now checked inside the write transaction.
- Saved searches: exactly 999 unread showed as "999+"; the cap now applies only when there is more.
- Saved searches: names and search text now also reject U+0085 and the other C1 control characters, U+2028 and U+2029 (they were the only line-break characters let through).
- Image cache: pruning ran only when failures plus markers passed 25,000, so `in progress` markers could grow past their 5,000 cap while failures were few, and failures past 20,000 while markers were few; each count is now checked against its own cap.

## [0.2.0-alpha.2] - 2026-09-25

Phase 2 alpha 2: real-device testing fixes and the second review round. Schema 3 (migrations 0001-0003). Deployed to Host-A.

### Added

- Web UI, from real-device testing: one font choice in the Aa menu that applies everywhere except Settings and menus; pressed-style segmented controls that hold their place; "Text spacing" (was "Reading spacing"); a smooth new-articles pill; themed, longer-lasting toasts (info 8 s, undo 15 s, errors stay).
- Web UI: layouts renamed Editorial and Email - Compact (saved choices keep working), a star to set the device default layout, and an open article always keeps its list beside it on wide screens.
- Web UI: collapsible folders, a Favorites section (folders and feeds), a resizable sidebar and list column, an Article width setting, a Settings gear next to the list controls.
- Web UI, Manage Feeds: drag to reorder (with a Saved note), favorites, multi-select with bulk move and delete.
- Web UI: rows marked read leave the Unread list after 1.5 s (undo cancels), a Share button, and device settings for Open links in (same tab on iPhone, so app handoff leaves no blank page), the Unread badge (count, dot or off, capped at 99+), and single-key shortcuts (off by default on touch-first devices).
- Setting `fetch.fulltext_all` ("Fetch the full article for every feed", group Library, Settings screen, default off): every new article of every feed is extracted, whatever the feed's own full-text flag says. It needs no schema change: an item's effective full-text mode is now `COALESCE(items.fulltext_mode, CASE WHEN fetch.fulltext_all THEN 1 ELSE feeds.fulltext END)`, computed in one place (`store.EffectiveFulltext` / `store.FulltextModeSQL`) for the ingest pick, the guarded save, `POST /api/items/{id}/fulltext`, item detail, the Reader API hold and content, and bootstrap. Flipping it takes effect at once, without a restart, and never backfills old items (they extract on demand when opened). A per-article mode of on or off still wins, and a feed's own flag being off does not opt it out. Bootstrap feeds gain `fulltext_effective` (the feed flag, or true while the switch is on); `fulltext` stays the feed's own flag.
- Setting `library.favorites` (hidden, group Library, default `[]`): the sidebar favorites, stored server-side as an array of at most 500 `{"t":"folder"|"feed","id":"<digits>"}` objects, strictly validated (shape, kind, digit ids, no duplicates). Returned by `GET /api/settings` and bootstrap; a deleted folder or feed is dropped from it in the same transaction.

### Changed

- `greader.icon_urls` ("Send feed icons to sync apps") now defaults to ON. Existing databases have no stored row for it, so they pick the new default up at once (sync apps receive `iconUrl` once `KIPPLE_PUBLIC_URL` is set, and the unauthenticated icon endpoint is served); an explicitly stored `false` stays off. No migration.

### Fixed

- Live updates: a stream that opens and immediately drops (a proxy that accepts then resets) now reaches the polling fallback after two failures instead of resetting the count on every open.
- Live updates: no misleading "No new articles" toast when a refresh finishes whose start event was missed.
- Sync: the first-run migration of old device settings only sends values that differ from the defaults, so untouched settings no longer override a different server default.
- Favorites: pinning a 501st item now shows the limit message instead of silently dropping it.
- Undo of a mark-read after opening an article on a phone now brings the row back; a saved "shortcuts off" from a touch device no longer blocks the hardware-keyboard auto-enable.
- Press-and-hold drag on feed rows works on touch (needs real-device confirmation); keyboard and button reorder keep focus; a focused Settings switch stays in view.
- Favorites keep syncing after a rejected save (latest save wins; a failure reverts only favorites); column resizing is smooth, saves on release, and can't squeeze the article below 320 px; Editorial's row-height estimate follows the list width.
- Review fixes for the full-text and favorites backend: `fetch.fulltext_all` (and the image mode) can no longer be pinned to the wrong value by one cancelled request (a failed load is never cached and loads on a detached 5 s context); merging a label into another and deleting a label from a Reader client now drop its favorite like every other delete path; favorite ids must be positive int64s and are stored canonically (`"007"` is `"7"`, `"0"` is refused, repeats in either spelling are refused), and stored lists are normalised on read; an article whose fetch snapshotted the mode before the switch or feed flag changed is now queued (and left alone when turned off) according to the current mode; the Reader API now holds only articles that are really pending in the extraction pool, so deferred ones are served at once instead of waiting 30 s for text that never comes; with the switch on the per-fetch cap is 50 and the queue 2000 (still 4 at a time, 2 per host); `stream/items/contents` reads the switch once per request; the pool concurrency test no longer depends on sleep timing.
- A right swipe from an open trailing panel now closes it and commits Read/Unread instead of snapping back.

## [0.2.0-alpha.1] - 2026-09-25

Phase 2 alpha 1: web UI, review fixes, backup export and migrations 0002-0003 (schema 3). An intermediate deploy to Host-A.

### Added

- Web UI: five list layouts (Editorial, Cards, Compact, Inbox, Email - Compact; ids `magazine` and `headlines` unchanged) with per-device, per-feed and per-folder choice; iOS Mail-style row swipes, long-press menu, swipe back, pull to refresh, a 15-second merging undo toast, and a full keymap with a shortcuts overlay.
- Web UI: click-to-load YouTube and Vimeo embeds, in-article footnote scrolling, newest/oldest order toggle, previous/next feed buttons.
- Web UI: settings screen rendered from the API metadata, the "Aa" reading menu (theme, font, size, density), an accessibility section (text size, easy-to-read font, reading spacing, reduce motion, large targets, read aloud, prefers-contrast and forced-colors support), and all bundled fonts.
- Web UI: feed add, edit (including changing a feed's URL), delete, folders, OPML import and export, a feed health view, password and API-password screens, and Export backup.
- Live updates: the event stream reconnects with backoff, polls while disconnected, resyncs on return, and a heartbeat watchdog detects a hung stream.
- `GET /api/feeds/{id}` returns the full feed detail (what PATCH returns; never the HTTP credentials),
  so the feed editor no longer sends a no-op PATCH to load it.
- `POST /api/reorder` sets folder and feed positions (and feed folder moves) for a whole list in one
  transaction; any bad id aborts it with nothing written. Replaces one PATCH per item when renumbering.
- SSE `heartbeat` event (`{t}`, no id) every 15 s next to the `: ping` comment, so `EventSource` clients
  can detect a hung stream.
- Web UI foundation: React shell with a phone tab bar and desktop panes, 20 reading themes with a
  follow-system day/night pair, the Magazine list, the article view, live updates over SSE. `/` now serves
  the app; the status page stays at `/_status`.
- Security headers (`internal/httpx`): a strict Content-Security-Policy for pages (no
  inline script; `img-src` follows `imgproxy.mode`), `default-src 'none'` for API responses, `Referrer-Policy: no-referrer`, `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY` and HSTS (https only) on every response, `Permissions-Policy` and
  `Cross-Origin-Opener-Policy` on pages, `Cross-Origin-Resource-Policy: same-origin` on `/api/` and `/img/`, and `upgrade-insecure-requests` only when the effective scheme is https.
- UI API: items list (card lists), item detail, open, star, mark-read by scope, bootstrap read
  and live unread counts over SSE.
- `GET /api/items?order=oldest` lists oldest first (search too) with an order-tagged keyset cursor;
  a cursor from another ordering is rejected with 400, and old untagged cursors keep meaning newest first.
- `min_minutes` / `max_minutes` on `GET /api/items`: reading-time filters ("quick reads").
- Mark above/below: `POST /api/items/mark-read` scopes take `bound` (side, the list's order, an anchor
  `sort_at`/`id`, optional `inclusive`), `q` (search results) and reading-time limits; the `max_id`
  guard still keeps later arrivals out. The response adds `count` and `undoable`; above 10,000 changed
  ids the list is withheld and there is no undo. Bounded and filtered scopes leave the trimmed ledger alone.
- Stats API and recorder: validated reading events; star/unstar from the Reader API edit-tag
  are recorded too.
- FTS5 item search with safe query building, rank keyset cursors and snippets; `POST /api/maintenance/fts-rebuild` (a manual
  index rebuild).
- Full-text extraction (readability) through the guarded client: `POST /api/items/{id}/fulltext`
  with stored results and errors.
- Full-text extraction at ingest: for feeds whose full-text mode is on, the new items are committed
  first and then extracted in a bounded background pool (newest first, at most 20 per fetch, 4 at
  once overall, 2 per article host, 10 s each, 500 queued), through the guarded client with the
  feed's network flags. Each result is stored with one small write, only while the item still
  exists with the same URL, and announced with a `fulltext.ready` SSE event. A failure never fails
  the fetch and polling does not retry it. Items past the caps are left for the on-demand endpoint
  and counted in the fetch log note (`fulltext_picked: n`, `fulltext_deferred: n`). The queue is in
  memory: items queued at a restart are extracted on demand instead.
- Migration 0003: `item_fulltext.error_class` (`transient` or `permanent`); errors stored before it
  read as permanent.
- Signed streaming image proxy at `/img` with SSRF-guarded transports; card, detail and open
  images are rewritten to it at serve time.
- Feed icons at `/api/feeds/{id}/icon`.
- Feed and folder CRUD: `POST`/`PATCH /api/feeds` with guarded feed discovery and URL editing,
  delete, `POST /api/archive/purge-unstarred`, refresh, mark-fetch-read, `POST /api/feeds/{id}/trimmed-unread/reset`, fetch log and folder endpoints.
- CI security tooling: govulncheck, staticcheck, gosec (gated on high severity and confidence),
  gitleaks and a Trivy image scan; gofmt check; Dependabot for Go, npm, Actions and Docker.
- `CHANGELOG.md`, pull request template and `SECURITY.md`.
- Settings API: `GET`/`PATCH /api/settings` with per-key validation (unknown and `sys.*` keys
  answer 400 naming the key; `null` resets to the default). A `retention.default` change starts
  a retention run; a changed refresh interval pulls due times in and wakes the scheduler.
  `POST /api/retention/apply` ("Apply retention now").
- Account API: `POST /api/account/password` (signs out other sessions, keeps the caller's) and
  `POST /api/account/api-password` (generate or set; revokes the Reader token at once and clears
  the login memo). Both verify the current password under the login lockout.
- Settings `greader.ot_includes_user_changes`, `greader.subscribe_fetch_now` (both stored and validated, not yet read by any code: reserved) and `ui.*` defaults.
- `GET`/`PATCH /api/settings` now describe every user-visible key for the UI: label, one-sentence
  help, group, kind, options, range, step, unit and surface (`reader_menu`, `settings` or
  `hidden`), plus the current value and default. The response is `{settings: [...], values: {...}}`.
- `ui.reading_density` (`compact`, `comfortable`, `relaxed`; later extended, see `ui.theme` under Unreleased) with its CSS mapping (line height and
  column width) served in the option metadata.
- `oled` theme (true black, for battery savings on OLED screens; now an alias of `midnight`).
- `fetch.user_agent_mode`: `default`, `browser_on_failure` (the default) or `browser_always`.
  With `browser_on_failure` a feed that answers 403/406 (or a Cloudflare 503 challenge) is retried
  once with a browser User-Agent; if that works the feed remembers it (`feeds.ua_fallback`,
  migration 0002) and uses the browser UA from then on. A per-feed User-Agent still wins.
- Reader API full-text hold: a new item still pending in the full-text extraction pool (effective mode on) is left out of `stream/items/ids`,
  `stream/contents`, `stream/items/contents`, `unread-count` and the default `mark-all-as-read`
  until its extraction finishes (a result or a stored error) or 30 s have passed since its
  crawl time (capped at 60 s, inside the `ot` slack, so a client that synced meanwhile still gets
  it next time). Decided in SQL, so paging is exact. The web UI is not held. No setting.
- Cards and item details carry `origin_title` (the feed an archived starred item came from) and `source` (`origin_title`, else the feed title), so unsubscribed starred items show where they came from.
- Startup self-check: the store probes JSON1 and FTS5 (porter over unicode61 with diacritic folding, `snippet`, `bm25`, `rank`) in the temp schema before migrating and refuses to start, naming every missing feature, so a driver swap cannot silently lose search.
- Backup export: `POST /api/backup` builds `kipple-backup-YYYYMMDD-HHMMSS.zip` (a consistent
  snapshot of the database, `feeds.opml`, `settings.json`, `manifest.json` with SHA-256 checksums,
  `RESTORE.txt`) and returns a single-use, 5-minute token; `GET /api/backup/{token}` streams it
  as an attachment (session and same-origin rule too), then deletes it. One export at a time and
  never alongside the nightly snapshot (`409 busy` with a retry hint); refused with `507` when the
  volume has under 2.2 times the database size free and with `413` above 4 GiB; temporary files
  are removed on completion, failure, expiry and startup. The response carries a `warning` about
  what the file contains (password hashes, the account secret, hashed session ids, feed logins).
  Fetch commits are not blocked: the snapshot only holds a read view.
- `kipple restore <backup.zip|kipple.db|-> [--yes]`: verifies the checksums, integrity and schema
  version (a newer schema is refused), keeps the current database under
  `backup/pre-restore-<timestamp>/` (newest 3), swaps in the backup, and signs every web session
  out. Without `--yes` it only verifies. It refuses while the server runs.
- `kipple password [--stdin]`: resets the web password (no-echo prompt, or one line on standard
  input; 5 to 256 characters), signs out every web session and revokes every Reader API token.
  Safe while the server runs.
- `kipple serve` holds an exclusive lock on `<data>/kipple.lock`; a second server on the same data
  directory refuses to start. The lock goes with the process, so there is no stale lock file.
- `docs/deploy.md`: where backups live, the export, password reset and restore runbooks, the
  extra steps for the phase 2 deploy (an off-box copy first) and how to roll back to phase 1.
- `GET /api/events` accepts `?last_event_id=` as well as the `Last-Event-ID` header, so a client that recreates its `EventSource` can still replay what it missed.
- Web UI: mark read on scroll (setting `ui.mark_read_on_scroll`), a warnings banner for the bootstrap `warnings` (clock skew, failing or stale snapshot, over 10,000 unread), and a first-run screen with Add feed and Import OPML.

### Changed

- Article HTML served to the web UI goes through one serve-time pass (`sanitize.ServeHTML`): links open in a
  new tab with `rel="noopener noreferrer"` and lose tracking parameters (new setting `links.strip_tracking`,
  default on; card and detail `url` too), ids and in-page anchors get a `kp-` prefix, YouTube and Vimeo iframes become
  click-to-load placeholders with a proxied thumbnail, and audio and video get controls, `preload="none"` and no autoplay.
  Stored HTML and Reader API output are unchanged.
- At ingest, an iframe that is not YouTube or Vimeo becomes a link ("Embedded content from host") instead of
  vanishing; Vimeo player iframes are now kept. New items only.
- The status page script moved to `/_status.js` so the page runs under the strict CSP.
- Full-text extraction runs through one shared runner (`internal/ftrun`) for the ingest pool and
  `POST /api/items/{id}/fulltext`: opening an item the pool is extracting joins that run instead of
  fetching twice, and the per-article-host limit of 2 covers both. The outcome is saved inside the
  run, before joined requests are released, so they no longer each save. The endpoint's fetch now
  uses the same outgoing User-Agent as ingest.
- A background full-text save also requires the effective mode to still be on, so switching it off
  mid-extraction skips the save and the `fulltext.ready` announcement.
- The fetch log note `fulltext_queued` is now `fulltext_picked` (it is chosen before the commit);
  items picked but not queued are logged with the real counts. A closed queue at shutdown is logged
  as shut, not as full.
- The post-commit lookup of new item ids has its own 5 s deadline and, if it fails, leaves the items
  to on-demand with a warning.
- Full-text extraction now classes transport failures like feed fetches: a blocked address, an
  unverifiable certificate, an unknown host and a redirect loop are permanent (no hourly retry);
  timeouts, resets, refused connections, 5xx, 429 and HTTP 408 stay transient.
- `fetch.user_agent` is now an optional custom User-Agent that replaces the built-in browser
  string; it no longer applies when the mode is `default`.
- Account passwords may be 5 to 256 characters (was 12 to 256).
- CI runs `go test -race -shuffle=on` with a 15 minute timeout and on `phase-2` pushes; the
  Docker job loads the image so it can be scanned.
- Cleanups from staticcheck: removed dead code and a dead test field, named HTTP status constants.
- Feed health statuses are one shared rule (`store.FeedStatus`) used by `/api/bootstrap` and `/api/health/feeds`: `archive`, `dead` (was `gone`), `disabled` (was `user`, and any disabled feed), `failing` (14 or more consecutive failures), `erroring` (1 to 13), `throttled` (the host is held by a Retry-After), `redirecting` (a permanent redirect is pending; a temporary redirect is only a notice), `silent` (healthy but no new items for 90 days) and `ok`. A single blip is now `erroring`, not `failing`.
- `GET /api/health/feeds` adds `snapshot` (`last_at`, `last_error`), `clock` (`ahead_s`), `db` (`db_bytes`, `wal_bytes`, `backup_bytes`, `imgcache_bytes`) and per feed `host_throttled_until`; `migrated` is renamed `redirect_pending`.
- The nightly maintenance job (purge, optimize, snapshot, Sunday FTS check) now runs at 04:10 in the `tz` setting instead of the container `TZ`, and a changed `tz` takes effect at the next minute check. The `TZ` environment variable now only affects log timestamps. The `tz` help text says so.
- The `retention.default` help text now says that the newest N articles are kept whether read or unread (starred articles are always kept).
- `GET /api/opml` (and the future stats CSV) now needs only the same-origin rule (`Sec-Fetch-Site`, or `Origin` when that is absent), not `X-Kipple-Client`, so a plain download link works. Every other route keeps the header rule.
- A `Retry-After` given as an HTTP date is measured against the response's own `Date` header (falling back to our clock), so a publisher whose clock is off still gets the wait it meant.
- One unusable feed entry no longer costs the whole fetch: an empty entry, or one whose conversion fails, is dropped and counted in the fetch log note `skipped_malformed_items: n/total`, and the rest of the document commits.
- An item's enclosures are deduplicated by resolved URL at ingest.
- Known one-time effect after deploying phase 2: the ingest iframe pass (and the stored iframe sandbox) changes the stored HTML of existing items that contain a YouTube/Vimeo/other iframe the next time their feed is fetched, so their content and text hashes change once and Reader clients (Reeder, NetNewsWire) receive those items again as updated. Nothing is lost and it does not repeat; it is not suppressed on purpose, since the stored content really did change.
- The image-proxy signing secret is cached for one second instead of being read for every image in a list; a rotation still takes effect within that second.
- Internal: one outgoing User-Agent string, one control-character rule for titles, folder names and header values (tab allowed, as HTTP header values allow), the scheduler reuses the full-text runner's extractor type and host key, and `RecordStars` is part of the stats recorder interface.
- Web UI: Settings, Feeds, Health and the feed dialogs load on demand (main bundle 483 kB, 154 kB gzip, was 672/209).
- CI: the web job runs lint, tests, the build, a theme contrast check and `npm audit --omit=dev --audit-level=high`.
- `POST /api/backup` is now an asynchronous job, and `GET /api/backup/jobs/{id}` is new: it answers 200 with the token as before when the build
  finishes within about 5 s, otherwise `202 {job_id, status:"building"}`, and `GET /api/backup/jobs/{id}`
  reports `building`, `ready` (the token payload) or `failed`. The build no longer dies with the client
  connection or a Cloudflare 524 on a big database. Still one export at a time (409 busy).

### Removed

- `ui.line_height` and `ui.content_width`, replaced by `ui.reading_density`. Stored rows are
  deleted by migration 0002.

### Fixed

- Live updates: a stream that opens and immediately drops (a proxy that accepts then resets) now reaches the polling fallback after two failures instead of resetting the count on every open.
- Live updates: no misleading "No new articles" toast when a refresh finishes whose start event was missed.
- Sync: the first-run migration of old device settings only sends values that differ from the defaults, so untouched settings no longer override a different server default.
- Favorites: pinning a 501st item now shows the limit message instead of silently dropping it.
- Bulk mark (mark all, above/below) now uses the server's `as_of`, so it covers every unread item in oldest-first lists and with backdated new items; undo only touches what the server changed and restores ledger rows.
- Undo of merged swipe-stars reverts all of them; a failed undo no longer says "Undone".
- Unread badge no longer drops twice when opening an article; failed next-page loads keep the list; the skip link is visible on focus; toasts are announced to screen readers; pinch-zoom works from a list row.
- Nightly maintenance read the `tz` setting in its goroutine while the start time was taken in `Start`; a tz change right after start could pick a different baseline (flaky `TestTzChangeBeforeTheRunDoesNotSkipTheDate` in CI). The zone is now read in `Start` too.
- Nightly job after a time zone change: the last run is recorded as an absolute instant and read in the
  new zone's calendar, so moving `tz` to a zone further behind no longer skips about a day (the old zone's
  date string compared as "tomorrow"). A night missed while the server was down now runs 5 minutes after
  startup instead of on the first tick, so it no longer overlaps the startup fetch burst.
- `kipple restore` from a bare `.db` now applies a `-wal` beside it, so undoing a restore from a
  `pre-restore-*` copy no longer drops the transactions that were only in the WAL after an unclean stop.
- Two `kipple restore` runs within one second no longer share a `pre-restore-*` directory (`-2`, `-3`
  suffixes). Running restore as root warns and hands the database to the data directory's owner; the
  deploy guide says to run it as Kipple's own user.
- Image proxy links follow a rotated account secret: `kipple password` changes the secret from another
  process, and the running server used to keep signing and verifying image URLs with the old one.
- Backup exports: the download token now lives 5 minutes from when the export is ready; a build near
  the 10-minute allowance used to hand out a token that had already expired.
- `HEAD /api/backup/{token}` no longer spends the single-use token (405) and HEAD on the download
  routes gets the same-origin rule.
- Export snapshot files are owner-only: the `export/` directory is 0700 and the database copy 0600 from
  the moment it is created.
- `GET /api/items` now returns `as_of` (the committed max id, a string) on every response; clients send it as
  mark-read `max_id`. The highest id on the first page was wrong for oldest-first lists and for
  backdated new-feed items, so mark-all could miss items or sweep ones the list never showed.
- Bulk mark-read undo now restores the trimmed-ledger rows it read: the response carries `ledger_ids`, and
  `{ids, ledger_ids, read:false}` flips them back (flag only, no stub resurrected), so the Reader API
  no longer keeps seeing them read after an undo.
- A panic while parsing a hostile article page no longer crashes the process: it is stored as a
  permanent extraction error and logged with its stack.
- `POST /api/feeds/{id}/refresh` on a full-text feed no longer waits for article extraction (it used
  to run inside the fetch worker for up to 60 s, so the refresh often answered 202 pending and slow
  article hosts could tie up the worker pool).
- `POST /api/items/{id}/fulltext` retries a stored transient failure (timeout, connection error,
  5xx, 429) by itself once the last attempt is over an hour old; permanent failures (404, 410, 403,
  not readable) stay sticky and `?refresh=1` always retries.
- A per-feed refresh request keeps its intent when the feed is already in flight.
- A fetch commit for a feed whose URL was edited mid-flight is dropped.
- `feed_id` in SSE events is a string; `trim_only` runs on disabled feeds.
- Reader API: a password change no longer leaves the old token valid for a few seconds when an
  account lookup was in flight during the invalidation.
- The custom user agent setting rejects control characters (other than tab) and DEL, which would
  otherwise make every fetch fail.
- A fetch made stale by a URL edit no longer teaches the feed the browser user agent; editing a
  feed's URL or its own user agent resets the learned browser-UA flag.
- Lowering the refresh interval no longer pulls a feed ahead of its publisher refresh hint when
  following publisher hints is on.
- Full-text extraction is capped at 4 articles at once across all workers (`Options.FulltextGlobal`, the extraction pool size),
  so refreshing many full-text feeds cannot spike memory.
- Discovery reads up to the 10 MiB fetch limit and sniffs the body instead of trusting
  `text/html`.
- Full-text flights are panic-safe, counts publishes are ordered and bulk-star stats are batched.
- The time zone setting is stored under `tz` as the design says (it was read as `settings.tz`).
- A changed `imgproxy.mode` no longer leaves cached pages with the old CSP `img-src`: the mode is folded into the ETag of `/` and `/_status`, so the next load revalidates with a full 200 and the new policy (a 304 cannot carry headers).
- The `/_status` page uses the real feed status vocabulary (`dead`, `failing`, `erroring`, `throttled`, `redirecting`, `silent`, `archive`, `disabled`, `ok`) and the `redirect_pending` field, instead of the retired `migrated`/`gone`/`user` names; it also shows the disabled reason and a held host.
- Stored YouTube and Vimeo iframes carry `sandbox="allow-scripts allow-same-origin allow-presentation allow-popups"` instead of bluemonday's empty `sandbox=""`, which showed a blank player in Reader clients (Reeder, NetNewsWire). A feed cannot widen the tokens (design 4.4 step 2a, 7.8).
- Serve-time HTML: an unclosed `<video src="http://...">` or `<audio>` keeps its "Open video"/"Open audio" fallback link (written at the end of the input); the id-reference attributes `headers`, `for`, `aria-describedby`, `aria-labelledby`, `aria-controls` and `usemap` are prefixed `kp-` along with the ids they point at, so table headers, labels and image maps keep working.
- Enclosure-only entries (podcast or photo feeds with no text) are no longer dropped as empty: they are kept, titled after the media file name (or the feed title), with the first media URL as their guid. Truly empty entries are still skipped and counted.
- Nightly maintenance follows the `tz` setting without doubling or skipping a day: the local date of the last run is kept (`sys.last_nightly_date`, survives restarts) and the job runs once per local date once 04:10 has passed. An unknown `tz` name keeps the previous zone and logs a warning instead of being treated as a change to UTC.
- A full refresh or trim requested for a feed whose fetch was still waiting for a worker could be lost when its host became rate-limited: the waiting fetch was dropped with the request's follow-up on it, and the API call timed out. A waiting fetch is now upgraded in place to a full refetch, and a fetch that anything is waiting on is never dropped.
- Refresh-all and import no longer count a feed as fetched when the job that was in flight for it was only a trim or a skip: the run now fetches it after that job.
- Adding a feed from the web works for sites that refuse Kipple's User-Agent (403, 406, Cloudflare challenge): discovery follows `fetch.user_agent_mode` and retries once as a browser, as the fetcher does. Full-text extraction does the same, and honors the per-feed User-Agent, the remembered browser fallback and `browser_always`, so a feed that only loads with a browser User-Agent no longer gets a permanent 403 on its article pages.
- A folder deleted while a feed is being added now answers `folder_not_found` (400) instead of a 500.
- The health view's `backup_bytes` counts the whole backup tree (`pre-restore-*` copies and the `export/` scratch files), not just the top-level files.
- A large fetch (over 500 items) cut short by a URL edit now reports exactly the items that committed and still queues full text for them; the remembered browser-User-Agent flag is bound to the URL that was fetched.
- SSE ids are strings (`run_id`, `run_ids`, `new_item_ids`), as everywhere else in the API.
- Serve-time HTML: inline event-handler attributes are recognized explicitly (`on` plus letters), so lookalike attributes such as `<details open>` are never touched.

### Security

- Open event streams end when their session is gone: "sign out other sessions" (password change, `kipple password`) and session expiry now close a stream at the next heartbeat instead of leaving it open.
- Changing a feed's URL to a different host clears its stored HTTP credentials unless the same edit sets new ones, so a Basic-auth password is never sent to a host it was not entered for.
- CI: the gitleaks download is verified against its published SHA-256, and every GitHub Action (including the Trivy image scan) is pinned to a commit SHA with the version in a comment; Dependabot keeps them current.

## [0.1.0] - 2026-09-25

Phase 1: fetch, store and Reader API.

### Added

- Feed fetching with a guarded HTTP client, conditional requests, backoff and a scheduler.
- SQLite (WAL) store with migrations and single-writer commits.
- Retention (newest N per feed, starred never trimmed) with tombstones and a maintenance job.
- Google Reader API for Reeder Classic and NetNewsWire.
- OPML import and export.
- One-file status page at `/_status` with login, feed health, refresh and live events.
- Multi-stage Docker image and CI.

[Unreleased]: https://github.com/WPTK/Kipple/compare/v2.0.4...HEAD
[2.0.4]: https://github.com/WPTK/Kipple/compare/v2.0.3...v2.0.4
[2.0.3]: https://github.com/WPTK/Kipple/compare/v2.0.2...v2.0.3
[2.0.2]: https://github.com/WPTK/Kipple/compare/v2.0.1...v2.0.2
[2.0.1]: https://github.com/WPTK/Kipple/compare/v2.0.0...v2.0.1
[2.0.0]: https://github.com/WPTK/Kipple/compare/v1.8.1...v2.0.0
[1.8.1]: https://github.com/WPTK/Kipple/compare/v1.8.0...v1.8.1
[1.8.0]: https://github.com/WPTK/Kipple/compare/v1.7.0...v1.8.0
[1.7.0]: https://github.com/WPTK/Kipple/compare/v1.6.0...v1.7.0
[1.6.0]: https://github.com/WPTK/Kipple/compare/v1.5.1...v1.6.0
[1.5.1]: https://github.com/WPTK/Kipple/compare/v1.5.0...v1.5.1
[1.5.0]: https://github.com/WPTK/Kipple/compare/v1.0.0...v1.5.0
[1.0.0]: https://github.com/WPTK/Kipple/compare/v1.0.0-rc.2...v1.0.0
[1.0.0-rc.2]: https://github.com/WPTK/Kipple/compare/v1.0.0-rc.1...v1.0.0-rc.2
[1.0.0-rc.1]: https://github.com/WPTK/Kipple/compare/v0.9.0-beta.1...v1.0.0-rc.1
[0.9.0-beta.1]: https://github.com/WPTK/Kipple/compare/v0.8.0-beta.8...v0.9.0-beta.1
[0.8.0-beta.8]: https://github.com/WPTK/Kipple/compare/v0.8.0-beta.7...v0.8.0-beta.8
[0.8.0-beta.7]: https://github.com/WPTK/Kipple/compare/v0.8.0-beta.6...v0.8.0-beta.7
[0.8.0-beta.6]: https://github.com/WPTK/Kipple/compare/v0.8.0-beta.5...v0.8.0-beta.6
[0.8.0-beta.5]: https://github.com/WPTK/Kipple/compare/v0.8.0-beta.4...v0.8.0-beta.5
[0.8.0-beta.4]: https://github.com/WPTK/Kipple/compare/v0.8.0-beta.3...v0.8.0-beta.4
[0.8.0-beta.3]: https://github.com/WPTK/Kipple/compare/v0.8.0-beta.2...v0.8.0-beta.3
[0.8.0-beta.2]: https://github.com/WPTK/Kipple/compare/v0.8.0-beta.1...v0.8.0-beta.2
[0.8.0-beta.1]: https://github.com/WPTK/Kipple/compare/v0.7.0-beta.2...v0.8.0-beta.1
[0.7.0-beta.2]: https://github.com/WPTK/Kipple/compare/v0.7.0-beta.1...v0.7.0-beta.2
[0.7.0-beta.1]: https://github.com/WPTK/Kipple/compare/v0.6.0-beta.1...v0.7.0-beta.1
[0.6.0-beta.1]: https://github.com/WPTK/Kipple/compare/v0.5.0-beta.2...v0.6.0-beta.1
[0.5.0-beta.2]: https://github.com/WPTK/Kipple/compare/v0.5.0-beta.1...v0.5.0-beta.2
[0.5.0-beta.1]: https://github.com/WPTK/Kipple/compare/v0.3.0-beta.3...v0.5.0-beta.1
[0.3.0-beta.3]: https://github.com/WPTK/Kipple/compare/v0.3.0-beta.2...v0.3.0-beta.3
[0.3.0-beta.2]: https://github.com/WPTK/Kipple/compare/v0.3.0-beta.1...v0.3.0-beta.2
[0.3.0-beta.1]: https://github.com/WPTK/Kipple/compare/v0.3.0-alpha.7...v0.3.0-beta.1
[0.3.0-alpha.7]: https://github.com/WPTK/Kipple/compare/271fd23...v0.3.0-alpha.7
[0.3.0-alpha.6]: https://github.com/WPTK/Kipple/compare/5b0db7d...271fd23
[0.3.0-alpha.5]: https://github.com/WPTK/Kipple/compare/v0.3.0-alpha.4...5b0db7d
[0.3.0-alpha.4]: https://github.com/WPTK/Kipple/compare/v0.3.0-alpha.3...v0.3.0-alpha.4
[0.3.0-alpha.3]: https://github.com/WPTK/Kipple/compare/v0.3.0-alpha.2...v0.3.0-alpha.3
[0.3.0-alpha.2]: https://github.com/WPTK/Kipple/compare/v0.3.0-alpha.1...v0.3.0-alpha.2
[0.3.0-alpha.1]: https://github.com/WPTK/Kipple/compare/v0.2.0...v0.3.0-alpha.1
[0.2.0]: https://github.com/WPTK/Kipple/compare/v0.2.0-alpha.2...v0.2.0
[0.2.0-alpha.2]: https://github.com/WPTK/Kipple/compare/v0.2.0-alpha.1...v0.2.0-alpha.2
[0.2.0-alpha.1]: https://github.com/WPTK/Kipple/compare/v0.1.0...v0.2.0-alpha.1
[0.1.0]: https://github.com/WPTK/Kipple/releases/tag/v0.1.0
