# Kipple

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/desktop-dark.webp">
    <img src="docs/screenshots/desktop-light.webp" alt="Kipple in a desktop browser, with feeds on the left, a list of articles with thumbnails in the middle and an article open on the right." width="74%">
  </picture>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/phone-dark.webp">
    <img src="docs/screenshots/phone-light.webp" alt="Kipple on a phone, with article cards and large photos in one column above a tab bar." width="22%">
  </picture>
</p>

## Another RSS reader?

I realized I liked some features from some readers, but not one of them "wowed" me. Someone suggested I use Claude Code to roll my own, so I did. This is my idea of an RSS reader. I've done my best to make sure it's not slop-coded junk. I use it every day. You may not like it; that's fine. Roll your own!

## Why Kipple?

> **kip·ple** /ˈkɪp.əl/ *noun*
>
> Useless things that pile up by themselves: junk mail, gum wrappers, yesterday's newspaper. Left alone, kipple makes more kipple.
>
> Coined by Philip K. Dick in *Do Androids Dream of Electric Sheep?* (1968).

My feed eternally grows when I'm not looking, just like kipple.

## What you get

- Seven layouts: dense rows, one line per headline, an inbox, big photos with a short summary, a grid of pictures, a front page like a printed paper, and sections by folder, feed or reading time.
- Each device, folder and feed can have its own layout.
- Light, dark, color and high-contrast themes.
- Separate themes for day and night, switched by your device or on a schedule.
- A choice of reading fonts.
- Folders, search and saved searches.
- Filters that mute, star, highlight or mark articles as read.
- Reading stats and a summary of your year. They stay in your own database.
- Installs on your phone from the browser and opens like an app.
- Recent unread articles, and ones you have opened, still read offline.
- Syncs with many RSS apps on your phone or computer.
- One-file backups from Settings. A new Kipple can start from one.
- Imports the feeds from your old reader, or starts you with a list of recommended ones.

<p align="center">
  <img src="docs/screenshots/clip-themes.webp" alt="An Airport Spotting article with a photo of an airliner, open beside its list of photos on a desktop, changes colour theme six times from the reading appearance panel, light to dark and back." width="100%">
</p>
<p align="center">
  <img src="docs/screenshots/clip-layouts.webp" alt="Unread on a desktop changes from photo cards to a newspaper page, then opens an article and shows it beside three more layouts, one with a section per category, before going back to the cards." width="100%">
</p>
<p align="center">
  <img src="docs/screenshots/clip-fonts.webp" alt="A 9to5Mac article on a phone changes reading font four times from the reading appearance panel: monospace, serif, easy to read and slab, then back to the default." width="30%">
  <img src="docs/screenshots/clip-scrolling.webp" alt="A dark list of Electrek photos on a phone scrolls down, one article opens with its photo and its text scrolls, and Back returns to the list." width="30%">
</p>

## Anti-features

- No AI features (yeah, I know. I made it with AI. That doesn't mean I like AI enshittifying everything.)
- No notifications
- No social features
- No telemetry

Note: there is stats gathering, but it stays on your own server. You can turn it off, too.

## Install

Kipple runs in Docker. If you don't have [Docker](https://docs.docker.com/get-started/get-docker/) yet, install it first. Then run this:

```
docker run -d --name kipple --restart unless-stopped -p 127.0.0.1:1919:1919 -v kipple_data:/data ghcr.io/wptk/kipple:latest
```

Open <http://127.0.0.1:1919> in your browser. The first screen creates your account, or restores a backup if you are moving from another Kipple. The next one offers some feeds to start with.

<p align="center">
  <img src="docs/screenshots/clip-starter-feeds.webp" alt="Unread on a desktop, full of articles and photos from the ten recommended feeds: the list scrolls, an article opens and scrolls, and the Design &amp; UI folder opens with its own. Then the feed picker of a new Kipple selects all ten feeds and adds them." width="100%">
</p>

That address only works on the computer running Docker. If you have a separate Docker box, change `127.0.0.1:1919:1919` to `1919:1919` in the command and open that box's address instead. Either way, create your account right away. Until you do, whoever reaches Kipple first can claim it.

To read on your phone, put Kipple behind HTTPS with a [reverse proxy](docs/reverse-proxy.md). A private network works too, but installing Kipple on your phone and reading offline need HTTPS. I mean, you can put it out to the world, but I wouldn't recommend it.

## Read in another app

Kipple works with apps that sync over the Google Reader API.

First make an app password under Settings, Account & Devices, Sync apps. Press Generate new app password. Kipple shows it once, so copy it then.

Then add a Google Reader compatible account in the app:

- Server: your Kipple address plus `/api/greader.php`
- Username: the one you chose during setup
- Password: the app password, not your web password

All your apps share that one app password. Generating a new one signs them all out.

## More

[Changelog](CHANGELOG.md)

Found a bug? Open an [issue](https://github.com/WPTK/Kipple/issues).

## License

[MIT](LICENSE). Third-party licenses are in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

*Articles and photos in the screenshots belong to their publishers, Wikipedia and Wikimedia Commons contributors.*
