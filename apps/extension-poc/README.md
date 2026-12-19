# Cadsense browser extension (prototype)

A Chrome extension that shows the Cadsense web app in a toolbar tab and in a sidebar beside
Onshape. A native messaging host attaches it to the server the Cadsense desktop app runs, so the
extension and the desktop app share one database: the same projects, threads and review comments.
The server reads Onshape through the user's signed-in browser when it can, with no API key: the
extension's background makes those calls with the browser's Onshape cookies, with no tab.
[ARCHITECTURE.md](ARCHITECTURE.md) has the design, the security model and what is not built yet.

## The host's two modes

- **Attach, the default.** The host starts nothing. It finds the running desktop app's server
  through `<base dir>/runtime/server.json`, proves it, and gives it this browser's relay. With no
  desktop running, the extension says "Cadsense desktop isn't running".
- **Standalone, when the launcher sets `CADSENSE_POC_HOME` and names no runtime file.** The host
  starts a server of its own on that data folder, apart from the desktop app's. This is for
  development without a desktop app, and for `scripts/e2e-desktop.ts`. The desktop's launcher
  names a runtime file and unsets the variable, so a user who exported it once still gets the
  desktop's host.

## Build

```sh
pnpm install
pnpm --filter @cadsense/web build            # the server serves apps/web/dist
pnpm --filter @cadsense/extension-poc build  # writes apps/extension-poc/dist
```

A host installed for development runs `host/host.ts` from this checkout with Node, and in
standalone mode `apps/server/src/bin.ts` too, so it needs the repo's `node_modules`. Rebuild the
web app after web changes, and the extension after extension changes.

`pnpm build:host` bundles the host into one script, `dist-host/extension-host.mjs`, which needs
no `node_modules`. The desktop build runs it and ships the script in the app's resources. A
packaged desktop app registers it and runs it with its own runtime (see "Through the desktop
app").

## Install the host for development

The host manifest allows only this extension's ID, which the `key` in `public/manifest.json`
fixes. Each install below writes that manifest and a launcher with the full path to Node, because a
browser starts the host without the shell's PATH.

Each install is of a standalone host unless you add `--attach`:

```sh
node scripts/install-host.ts --user-data-dir <dir> --attach [--runtime-file <path>]
```

`--runtime-file` is the `runtime/server.json` of the desktop app to attach to. Without it the host
looks under `CADSENSE_HOME`, else `~/.cadsense`. A desktop app run from this repo registers such a
host by itself (see "Through the desktop app").

**Run the install again if your launcher is from before the host had two modes.** Such a launcher
sets `CADSENSE_POC_HOME` only if the variable was set when you ran the script. The host then kept
its own data in `~/.cadsense-extension-poc` by default. Now a launcher without the variable
starts an attached host, so the extension shows the real desktop app's database under
`~/.cadsense` (or "Cadsense desktop isn't running"), and the data in `~/.cadsense-extension-poc`
is no longer shown. It is not deleted. `install-host.ts` now writes the variable into every
standalone launcher, so one more run of the command you used gives the old behavior back.

### Linux

```sh
cd apps/extension-poc
node scripts/install-host.ts --user-data-dir ~/.config/google-chrome
```

`--user-data-dir` is the browser's profile folder. The script writes
`<dir>/NativeMessagingHosts/app.cadsense.extension_poc.json` and the launcher `<dir>/run-host.sh`. Use `~/.config/chromium` for Chromium, or the folder you pass to
`--user-data-dir` when you start a browser with its own profile. A standalone host keeps its data
in `CADSENSE_POC_HOME` as set when you run the script, else `~/.cadsense-extension-poc`.

### macOS

Not tried. The same command with the browser's profile folder should work, because Chrome reads
`<profile folder>/NativeMessagingHosts` on macOS too:

```sh
node scripts/install-host.ts --user-data-dir "$HOME/Library/Application Support/Google/Chrome"
```

### Windows

Use a clone on a Windows drive, with `pnpm install` and both builds run there by Windows Node and
pnpm. Then, from that clone:

```sh
pnpm --filter @cadsense/extension-poc install-host --windows
```

The script refuses a WSL path such as `\\wsl.localhost\...`, because Windows Node cannot follow
the Linux symlinks pnpm made there. It does this:

- Downloads Playwright's `chromium-headless-shell`, which the server uses for pictures.
- Writes `host.bat`, the host manifest and a copy of `dist` to
  `%LOCALAPPDATA%\CadsenseExtensionPoc`.
- Adds the manifest under `HKCU\Software\Chromium\...` and `HKCU\Software\Google\Chrome\...`.
  Helium and other Chromium-branded browsers read the first, Chrome the second.

Set `CADSENSE_POC_HOME` when you run it to keep a standalone host's data somewhere other than
`%LOCALAPPDATA%\CadsenseExtensionPoc\home`. The importer wants 2 GiB free there. Set
`PLAYWRIGHT_BROWSERS_PATH` to keep the headless Chromium out of `%LOCALAPPDATA%\ms-playwright`.

To undo it, remove the extension in the browser, delete `%LOCALAPPDATA%\CadsenseExtensionPoc`, and
run:

```bat
reg delete "HKCU\Software\Chromium\NativeMessagingHosts\app.cadsense.extension_poc" /f
reg delete "HKCU\Software\Google\Chrome\NativeMessagingHosts\app.cadsense.extension_poc" /f
```

Run inside WSL, `install-host --windows` instead registers a host that runs in WSL through
`wsl.exe`. Its launcher is `apps/extension-poc/.cadsense/run-host.sh`, and a standalone host's
data is in `apps/extension-poc/.cadsense/home`. A host in WSL attaches only to a desktop app that
also runs in WSL: it checks the runtime file's process and its `127.0.0.1` address there.

### Through the desktop app

A desktop app registers the host for Chrome, Edge and Chromium when you start it with
`CADSENSE_REGISTER_EXTENSION_HOST=1`. With that variable it also publishes
`<base dir>/runtime/server.json` while its server runs. Its launcher sets no data folder and
passes `--runtime-file` with that file's path, so the host attaches to that app's server,
whichever folder the app keeps its data in. It leaves alone a registration that points at
another file that still exists, such as one `install-host.ts` wrote.

- A packaged app runs the bundled host (`native-host/extension-host.mjs` in its resources, copied
  to `<state dir>/native-host`) with its own executable as Node. No Node install is needed.
- A desktop app run from this repo runs `host/host.ts` with the first `node` on its PATH.

## Load the extension

1. Open `chrome://extensions` and turn on Developer mode.
2. Click "Load unpacked" and pick `apps/extension-poc/dist`. On Windows pick
   `%LOCALAPPDATA%\CadsenseExtensionPoc\extension`, which `install-host --windows` copies there.
   Run the install again after each extension build to refresh that copy.
3. With an attached host, start the Cadsense desktop app first.
4. Click the toolbar button for the app in a tab, or open a part studio or assembly on
   cad.onshape.com and click the Cadsense button under Onshape's top bar.

## Run the end-to-end tests

There is one run for each of the host's modes. Both run on Linux. They need both builds and a
full Chromium from Playwright's cache (`~/.cache/ms-playwright/chromium-*`), or
`CADSENSE_CHROMIUM_PATH`. Headless Chromium loads `dist` with the host registered for a throwaway
profile. Each run exits non-zero when a check fails, and writes screenshots and `summary.json`
(pass or fail for each check) under `--out`. The header of each script lists every file.

### Attach mode: one server, one database

```sh
cd apps/extension-poc
pnpm e2e:attach [--out <dir>] [--file <cad file>]
```

The package script passes `--onshape-url` with a public document. `node scripts/e2e-attach.ts`
without that argument stops at once and exits non-zero: a run that skipped the Onshape parts would
pass without the relay.

The real desktop app is Electron and needs a display, so the script stands in for it. It starts
the server with the desktop's bootstrap envelope on a new base folder under `--out`, and writes
`runtime/server.json` there as the desktop does. The host is registered as the desktop registers
it, with `--runtime-file`. The server, the web app, the host and the extension are real. No agent
runs, so it spends nothing of a Claude or Codex plan. It takes about three minutes, one of
which is the wait for the server's deadline.

- The browser's relay, in a browser and a base folder of their own (`cold-base/`), with no
  Cadsense page. The host starts with the browser, before any tab and before the stand-in. The
  stand-in starts after it and gets the relay from that host, which watched its runtime file.
  The browser opens an Onshape document tab. A model made from the document's link in a plain
  tab on the server's address is read through the relay with no API key, and the extension's
  background makes the read, not the tab. Then the server's reads of that model still get
  Onshape's answer through the background with the Onshape tab frozen (the CDP freeze, with the
  page's script paused, since headless Chromium keeps a visible page running), while the tab
  reloads, and with no Onshape tab open. The host neither exits nor takes its relay back through
  the reload and the close. When the browser closes, the host takes its relay back and exits.
- With no desktop running, the toolbar page and the Onshape sidebar show "Cadsense desktop isn't
  running". After the stand-in starts, Try again reaches the app. The page runs on a credential
  the server issued for it, not the runtime file's token, and the relay route refuses that
  credential. The refusal keeps the pages from that act by mistake and is not a security
  boundary: anything that can drive the app can act as the user (see "Security model" in
  ARCHITECTURE.md).
- A model and a thread made in a plain browser tab on the server's own address show in the
  extension's toolbar page and in the Onshape sidebar's Threads tab. The extension's API calls go
  to the runtime file's address.
- The attached server reads the document through the relay, which the host's log shows, and the
  model the sidebar makes shows in the plain tab. The profile is signed out of Onshape.
- The stand-in's server stops and starts again on the same port with the same token, as the
  desktop restarts a server process that crashed. The host gives the new server its relay with no
  page asking, and that server's read of the document goes through the relay. The new server has
  forgotten the page's credential, and the page gets a new one.
- The script holds a read in the background until the server's deadline of a minute has passed.
  The host logs that the server stopped waiting, and the background's `fetch` is aborted.
- The host is killed while a read is in the background, which the script holds there. The
  background's `fetch` for it is aborted, and no host gets an answer to it. The background starts
  a new host a second later, and the next read is answered by Onshape through it, under an id
  the old host never used.
- The stand-in closes: an open page ends on the card, and so does a page whose frame never got
  the app. It starts again on another port with another token: Try again reaches the new server,
  and that server's read of the document goes through the relay too.
- No host has started a process, at the first card and at the end (read from `/proc`).
- The extension's own page sends the server no request, from start to end. A page left alone for
  20 seconds sends none that asks whether the server is there.
- The extension and a desktop of another release, each in a browser of its own. A host from
  before the handshake (the last such commit's, written out of git) ends the page on "Cadsense
  desktop needs an update". A host that needs a newer extension ends it on "The Cadsense
  extension needs an update". A host that lacks one feature runs the sidebar, which says "Update
  Cadsense desktop for every feature." until that is dismissed.
- No token a stand-in server ran with reached the browser: not in any message a host sent it
  (`host-to-browser.ndjson`, which the host writes for this run only), and not in any request of
  the extension's pages or the Onshape tab.

Output goes to `--out`, default `apps/extension-poc/.cadsense/e2e-attach/<timestamp>/`, with the
stand-in's base folder in `base/`.

### Standalone mode

```sh
cd apps/extension-poc
node scripts/e2e-desktop.ts [--out <dir>] [--file <cad file>] [--prompt <text>] [--model <name>]
                            [--onshape-url <public Onshape tab url>] [--first-run-only]
```

The host starts its own server here. There are no fakes.

- It checks the toolbar page with no host ("isn't installed") and with a host whose server cannot
  start.
- It checks that the host's relay refuses traversal addresses, other origins, DELETE, PUT and
  non-export POSTs, and passes a read and an export, which the background makes with no tab.
- It checks the data folder modes (0700, 0600 for the lock and log).
- It adds a STEP file as a model, picks `--model` (default Opus 5.5), sends a prompt and waits for
  the agent. This spends a little of the signed-in Claude plan on this machine.
- It then checks the same thread in the sidebar layout: tabs, Threads, Comments, Discuss, Resolve,
  settings, copy, and "Open in a full tab".

`--onshape-url` adds two parts on a public document:

- A first run: a second browser and server with no AI provider ready. The import card must offer
  the reviewer sign-in up to its link, and drop it once a provider is ready. It never finishes a
  sign-in. `--first-run-only` stops after this part.
- The sidebar in the Onshape page: the background makes the relayed reads, not the tab, binding
  to the document, resize, tab
  following, close and reopen, full tab, and an extension reload. The profile is signed out of
  Onshape, so the import ends at "Sign in to Onshape".
- Calls tied to one browser and one account, sent to the relay as the server would send them:
  the relay says who it is, a call that names it goes through the browser, a call that names
  another relay goes nowhere, and the signed-out browser refuses a call that names an Onshape
  user.

Output goes to `--out`, default `apps/extension-poc/.cadsense/e2e-desktop/<timestamp>/`, with
`home/`, the host's data with the server's under `app/`.

## Logs

An attached host:

- `extension-host.log` beside the desktop's `runtime/server.json`: the host's own lines (which
  server it found, or why none) and the Onshape calls it relayed and refused. Past 1 MiB the
  host starts a new one and keeps the old one as `extension-host.log.1`.
- The desktop app's own logs have the server's output.

A standalone host:

- `<home>/host.log`: the host's own lines, Onshape calls relayed and refused, and the server's
  stdout and stderr.
- `<home>/app/userdata/logs/`: the server's own logs.
- `<home>` is the `CADSENSE_POC_HOME` its launcher sets. `install-host.ts` uses
  `~/.cadsense-extension-poc` on Linux and macOS, `%LOCALAPPDATA%\CadsenseExtensionPoc\home` on
  Windows, and `apps/extension-poc/.cadsense/home` for a WSL host.

Either:

- The background's console: click "service worker" on the extension's card in
  `chrome://extensions`.

## Troubleshooting

- **"Cadsense desktop isn't installed".** The browser found no host manifest. Check that the
  install wrote it for this browser, and that the extension was loaded from this repo's build (its
  ID comes from the manifest `key`).
- **"Cadsense desktop isn't running".** The host found no desktop server to attach to.
  `extension-host.log` says which check failed: no runtime file, a file whose desktop process is
  gone, or a server that does not answer as that file's. Open the desktop app, started with
  `CADSENSE_REGISTER_EXTENSION_HOST=1`, and press Try again. If the app runs and the log names a
  file in another folder, the host's launcher is not the one this app wrote: start the app again
  to register it, or pass `--runtime-file` to `install-host.ts --attach`.
- **"Cadsense desktop stopped before it answered".** The host started and exited. Its log says
  why. To see errors from before the log opens, run its launcher in a terminal: `run-host.sh`
  prints them, and for `host.bat` run its node command by hand without `2>nul`.
- **"Cadsense desktop is installed, but its server did not start".** A standalone host's server
  failed. The card shows the reason, and `host.log` has the server's output. "Another Cadsense
  host ... holds ..." means another browser's host owns the data folder and its server does not
  answer. Close that browser, or delete the lock file the message names.
- **"Cadsense desktop needs an update".** The desktop's host is older than this extension works
  with, or from before the handshake (a development install from an older checkout). Update the
  desktop app, or for development run the desktop from this checkout to register its host again.
  `extension-host.log` says what the extension sent.
- **"The Cadsense extension needs an update".** The desktop needs a newer extension. Update it on
  `chrome://extensions`, or for development build and reload this one.
- **"Update Cadsense desktop for every feature." in the sidebar.** The desktop works, but lacks
  something this extension can do. The row stays away for that desktop version once dismissed.
- **The import fails with "Sign in to Onshape".** Sign in on cad.onshape.com in this browser, then
  click Try again.
- **A sync in the desktop app says to open the extension or add an API key.** The project was
  made in the sidebar, no browser with the extension is connected, and the server will not pick
  an API key: it has none saved for the project's Onshape host, or several. Open the document in
  Onshape in a browser with the extension, or choose a connection in the project's settings.
- **An Onshape call fails with a 502.** Look in the host's log. "refused onshape call" means the
  call broke the allowed-call rule. Otherwise no Onshape tab was open to make it, or the tab
  could not.
- **A page answers 421 "only answers requests addressed to this computer".** Open the server by
  `127.0.0.1`, `localhost` or an IP address, not a DNS name.

## Package a release

```sh
vp run build
node scripts/package.ts --release 1.2.3
node scripts/verify-package.ts --zip release/cadsense-extension-1.2.3-sideload.zip --out release/evidence
```

`scripts/package.ts` writes one zip per target into `release/`, with the release's version in the
manifest:

- `cadsense-extension-<release>-store.zip` is for the Chrome Web Store. It has no `key`, because
  the store refuses an upload with one.
- `cadsense-extension-<release>-sideload.zip` is for "Load unpacked" after unzipping. It keeps
  `key`, so it has the ID the native host allows.

Chrome takes one to four integers as a version. A stable `1.2.3` stays `1.2.3`. A nightly
`1.2.3-nightly.<date>.<run>` becomes `1.2.3.<run>`. The manifest's `version_name` holds the
release version as written.

`scripts/verify-package.ts` loads a zip in a real Chromium and checks that the service worker
starts, the running manifest has the package's version, the ID is right, and the toolbar page
settles. It writes a JSON file and a screenshot per zip.

### In CI and in a release

- **Every pull request.** The `Extension Package` job in `ci.yml` builds, packages and verifies
  both zips, and uploads them with the evidence as the `browser-extension` artifact.
- **Every release.** The `extension` job in `release.yml` does the same at the release's version.
  The desktop release does not wait on it.
- **Publishing is off.** The `publish_extension` job adds the sideload zip to the GitHub release
  only when the repository variable `RELEASE_BROWSER_EXTENSION` is `true`. Leave it off until the
  desktop's side is on by default: without it, an installed extension can only say that Cadsense
  desktop isn't installed.

### Before the first store release

- **Turn the desktop's side on.** The desktop publishes `runtime/server.json` and registers the
  host only with `CADSENSE_REGISTER_EXTENSION_HOST=1` (`extensionCompanion.ts`). Without both, the
  extension says the desktop isn't running.
- **Create the store item, then adopt its ID.** Upload the store zip once by hand. The store gives
  the item its own ID and public key. Put that key in `public/manifest.json` and its ID in
  `BROWSER_EXTENSION_ID` (`packages/contracts/src/browserExtension.ts`), so the sideload zip, the
  store's copy and the host all agree on one ID.
- **Add the store upload to `publish_extension`.** It needs the Chrome Web Store API's client ID,
  client secret and refresh token as repository secrets.
- **Set the install link.** `BROWSER_EXTENSION_INSTALL_URL` in `apps/web/src/browserExtension.ts`
  is a placeholder, and `BROWSER_EXTENSION_OFFERED` hides the offer until it is real.

## Other scripts

- `scripts/demo-video.ts` records the toolbar flow in headless Chromium with a drawn cursor, to
  `.cadsense/demos/<label>/`.
- `scripts/capture-window.ps1` saves pictures of one browser window on Windows, to make a
  time-lapse of a hand run.
