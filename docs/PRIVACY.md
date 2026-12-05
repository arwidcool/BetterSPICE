# Privacy

BetterSPICE does not collect usage data, has no accounts, and sends nothing about you or your circuits anywhere on its own.
This page says what does leave your computer, so you can check it.

## The desktop app

The only thing the desktop app sends by itself is the **update check**.

- **What it does.** At most once a day (the time and result of the last check are kept in the settings folder; a start
  inside that day makes no request, and a failed check is tried again after an hour), the app reads
  `https://bspicesim.com/update/latest.json` and its signature file: a small signed file that names the newest version. The
  signature is checked against the key in the app. Only if that site cannot answer does it ask the project's GitHub release list
  (`api.github.com`). Help > Check for updates always asks when you choose it.
- **What each request contains.** An ordinary HTTPS GET with the program name `BetterSPICE-Update` (no version number, no
  system name, no identifier) and the standard `Accept` header; the GitHub request adds GitHub's API-version header. No
  token is sent to bspicesim.com. The GitHub request is anonymous unless you yourself put an access token in the app's
  `update.json`. No circuit, file name, setting or part of your library is in any of them. The server you ask sees what
  every web server sees: your IP address and the time.
- **How to turn it off.** Help > Check for updates automatically (also on the first-run Welcome card, and in the Updates
  dialog). With it off the app never makes the daily check by itself; Help > Check for updates still asks when you choose it.
- **Updates you install** are downloaded from the project's GitHub releases and checked against a signature before use.
- **Help > BetterSPICE website** and **Help > Report a problem > Open the issue page** open your own web browser on the
  project's website or its GitHub issue page. Nothing is sent until you press Submit there.
- **Help > Report a problem > Send** sends a bug report you wrote, only when you press Send (see Report a problem below).
- **Help > Suggest a feature > Send** sends a suggestion you wrote, with up to 3 pictures you chose, only when you press Send (see Suggest a feature).

Everything else stays on your PC: circuits, settings, the model library, the log (`betterspice.log` in the settings
folder; Help > Open log folder shows it). The agent and MCP interface listens on `127.0.0.1` only and needs a token that
stays on this PC.

## Suggest a feature

Help > Suggest a feature works like Report a problem and goes to the same service under the same rules: nothing is sent
until you press **Send**, and the dialog shows everything it will send.

- **Always in a sent suggestion:** the one line and the text you wrote, the app version, the build (desktop app or web
  app) and the system name. **No diagnostics, log or part list** are sent.
- **Only when you add or tick it (each starts off):** up to 3 pictures you choose (PNG, JPEG or WebP, at most 2 MB each;
  the app shrinks each below 1 MB, as PNG or JPEG, before sending, and shows them in the dialog), the open circuit file,
  a picture of the schematic, and an address you type so the developer can answer.
- **Where it goes and how long it stays:** as for a report, below. The pictures are stored with the suggestion and deleted
  with it.

## Report a problem

Help > Report a problem lets you write what happened and send it to the developer. Nothing is sent when the dialog opens
or when you tick a box: only the **Send** button sends, once, and the dialog shows everything it will send before you
press it.

- **Always in a sent report:** what you wrote in the box, the app version, the build (desktop app or web app), the system
  name, and the diagnostics text shown in the dialog: engine and WebView versions, graphics and memory information, how
  many parts the open circuit has, and (desktop app) the last 200 lines of the log, which you can untick.
- **Only when you tick it (each box starts off):** the open circuit file (the whole `.bsc` text, shown in the dialog
  under "Show the circuit file"), a picture of the schematic as you see it on screen (shown in the dialog), the part
  list of the open circuit (names, kinds and values, no wires), and an address you type so the developer can answer.
- **Where it goes.** To the BetterSPICE report service at `https://report.bspicesim.com`, a Cloudflare Worker that keeps
  the report in a Cloudflare D1 database until the developer's PC fetches it (about a minute), then deletes it there. A
  report that is never fetched is deleted after 30 days. Only the developer can read reports: reading needs a secret
  token that stays on the developer's PC. The developer keeps the reports on their own PC to fix the problem, and does not
  publish them or pass them on.
- **What the request contains besides the report.** The desktop app sends it from its own process with the program name
  and version (`BetterSPICE/1.0.0`); the web app sends it from the page. No cookie, account or identifier is sent. Like
  any web server, the service sees your IP address: it is used only to count reports per day (at most 10 from one
  address) through a one-way hash with a secret salt and the date, is never stored with the report, and the counters are
  deleted the next day.
- **Without sending anything.** **Copy the report** copies the same text to the clipboard, and **Open the issue page**
  opens the project's GitHub issue page in your own browser with the text filled in, where you press Submit yourself.

## The web app (app.bspicesim.com)

- **Your circuits stay in your browser.** Simulation runs in the page (WebAssembly). Autosave, recent files, settings and
  your own models are kept in this browser's local storage and IndexedDB, on your device. Clearing site data removes them.
- **Long share links** hold the whole circuit after the `#` in the address. A browser never sends the part after `#` to any
  server.
- **Short share links** (the Share dialog) store the compressed circuit on the project's Cloudflare Worker, in a D1 database:
  the circuit text, a random 8-character id and the creation time. To limit abuse, the Worker counts links per day against a
  one-way hash of your IP address mixed with a secret salt and the date; the address itself is not stored, and those counters
  are deleted after the day. A short link expires after one year and is then deleted. Anyone who has the link can open it, so
  do not share a circuit you want private as a short link.
- **Deleting a short link.** Each new short link comes with its own random delete key. Only the browser that made the link
  gets it: it is kept in that browser's local storage, and the Worker stores only a one-way hash of it. To delete a link,
  open File > Share link in the same browser, open **Your short links**, and press **Delete** next to it. The circuit text and
  the link are then removed from the database, and the link no longer opens. A copy Cloudflare cached at another location may
  still open for up to a day. Clearing the site's data in your browser loses the keys: those links can then no longer be
  deleted from the app and stay until they expire. Links made before deleting was possible (before version 1.0.0) have no
  key: ask in an issue on GitHub if one of them must go sooner.
- **Connect Claude** (Help menu, optional) pairs one browser tab with an AI assistant you choose. While paired, the assistant's
  tool calls pass through the project's Worker to your tab, and circuit data they read or write travels the same way. It
  starts only when you pair a tab and ends when you close the tab or unpair.
- **Analytics.** The site uses **Cloudflare Web Analytics**, which counts page views and performance without cookies and
  without following people across sites. Cloudflare sees what any host sees (IP address, browser, page).
- **Bug reports and feature suggestions** you send with Help > Report a problem > Send or Help > Suggest a feature > Send go to `report.bspicesim.com`, as described above.
- **Hosting.** Cloudflare serves the pages and processes the requests above.

## Websites and mirrors

`bspicesim.com` is static pages with the same Cloudflare Web Analytics. The source is on GitHub, which has its own privacy
policy for anything you do there (issues, downloads).

## Changes

This page is versioned with the app. A change to what leaves your PC would be listed in the release notes.
