# Cadsense browser extension (prototype)

A Chrome extension that shows the Cadsense web app in a toolbar tab and in a sidebar beside
Onshape. A native messaging host starts a real Cadsense server, and the server reads Onshape
through the user's signed-in tab, with no API key. [ARCHITECTURE.md](ARCHITECTURE.md) has the
design, the security model and what is not built yet.

## Build

```sh
pnpm install
pnpm --filter @cadsense/web build            # the server serves apps/web/dist
pnpm --filter @cadsense/extension-poc build  # writes apps/extension-poc/dist
```

The host runs `apps/server/src/bin.ts` and `host/host.ts` from this checkout with Node, so it needs
the repo's `node_modules`. Rebuild the web app after web changes, and the extension after
extension changes.

## Install the host for development

The host manifest allows only this extension's ID, which the `key` in `public/manifest.json`
fixes. Each install below writes that manifest and a launcher with the full path to Node, because a
browser starts the host without the shell's PATH.

### Linux

```sh
cd apps/extension-poc
node scripts/install-host.ts --user-data-dir ~/.config/google-chrome
```

`--user-data-dir` is the browser's profile folder. The script writes
`<dir>/NativeMessagingHosts/app.cadsense.extension_poc.json` and the launcher `<dir>/run-host.sh`. Use `~/.config/chromium` for Chromium, or the folder you pass to
`--user-data-dir` when you start a browser with its own profile.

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

Set `CADSENSE_POC_HOME` when you run it to keep the host's data somewhere other than
`%LOCALAPPDATA%\CadsenseExtensionPoc\home`. The importer wants 2 GiB free there. Set
`PLAYWRIGHT_BROWSERS_PATH` to keep the headless Chromium out of `%LOCALAPPDATA%\ms-playwright`.

To undo it, remove the extension in the browser, delete `%LOCALAPPDATA%\CadsenseExtensionPoc`, and
run:

```bat
reg delete "HKCU\Software\Chromium\NativeMessagingHosts\app.cadsense.extension_poc" /f
reg delete "HKCU\Software\Google\Chrome\NativeMessagingHosts\app.cadsense.extension_poc" /f
```

Run inside WSL, `install-host --windows` instead registers a host that runs in WSL through
`wsl.exe`. Its launcher is `apps/extension-poc/.cadsense/run-host.sh`, and its data is in
`apps/extension-poc/.cadsense/home`.

### Through the desktop app

A desktop app run from this repo (not a packaged build) registers the host for Chrome, Edge and
Chromium when you start it with `CADSENSE_REGISTER_EXTENSION_HOST=1`. Its launcher sets no data
folder, so the host uses its default. It leaves alone a registration that points at another file
that still exists, such as one `install-host.ts` wrote.

## Load the extension

1. Open `chrome://extensions` and turn on Developer mode.
2. Click "Load unpacked" and pick `apps/extension-poc/dist`. On Windows pick
   `%LOCALAPPDATA%\CadsenseExtensionPoc\extension`, which `install-host --windows` copies there.
   Run the install again after each extension build to refresh that copy.
3. Click the toolbar button for the app in a tab, or open a part studio or assembly on
   cad.onshape.com and click the Cadsense button under Onshape's top bar.

## Run the end-to-end test

```sh
cd apps/extension-poc
node scripts/e2e-desktop.ts [--out <dir>] [--file <cad file>] [--prompt <text>] [--model <name>]
                            [--onshape-url <public Onshape tab url>] [--first-run-only]
```

It runs on Linux. It needs both builds and a full Chromium from Playwright's cache
(`~/.cache/ms-playwright/chromium-*`), or `CADSENSE_CHROMIUM_PATH`. Headless Chromium loads `dist`
with the host registered for a throwaway profile. There are no fakes.

- It checks the toolbar page with no host ("isn't installed") and with a host whose server cannot
  start.
- It checks that the host's relay refuses traversal addresses, other origins, DELETE, PUT and
  non-export POSTs, and passes a read and an export.
- It checks the data folder modes (0700, 0600 for the lock and log).
- It adds a STEP file as a model, picks `--model` (default Opus 5.5), sends a prompt and waits for
  the agent. This spends a little of the signed-in Claude plan on this machine.
- It then checks the same thread in the sidebar layout: tabs, Threads, Comments, Discuss, Resolve,
  settings, copy, and "Open in a full tab".

`--onshape-url` adds two parts on a public document:

- A first run: a second browser and server with no AI provider ready. The import card must offer
  the reviewer sign-in up to its link, and drop it once a provider is ready. It never finishes a
  sign-in. `--first-run-only` stops after this part.
- The sidebar in the Onshape page: relay through the tab, binding to the document, resize, tab
  following, close and reopen, full tab, and an extension reload. The profile is signed out of
  Onshape, so the import ends at "Sign in to Onshape".

Output goes to `--out`, default `apps/extension-poc/.cadsense/e2e-desktop/<timestamp>/`:
screenshots, `summary.json` with pass or fail for each check, and `home/`, the host's data with
the server's under `app/`. The header of `scripts/e2e-desktop.ts` lists every file. The run exits
non-zero when a check fails.

## Logs

- `<home>/host.log`: the host's own lines, Onshape calls relayed and refused, and the server's
  stdout and stderr.
- `<home>/app/userdata/logs/`: the server's own logs.
- The background's console: click "service worker" on the extension's card in
  `chrome://extensions`. It warns when a call goes through a tab that shows another document.

`<home>` is `~/.cadsense-extension-poc` on Linux and macOS,
`%LOCALAPPDATA%\CadsenseExtensionPoc\home` on Windows, `apps/extension-poc/.cadsense/home` for a
WSL host, or `CADSENSE_POC_HOME` if the launcher sets it.

## Troubleshooting

- **"Cadsense desktop isn't installed".** The browser found no host manifest. Check that the
  install wrote it for this browser, and that the extension was loaded from this repo's build (its
  ID comes from the manifest `key`).
- **"Cadsense desktop stopped before it answered".** The host started and exited. `host.log` in its
  data folder says why. To see errors from before the log opens, run its launcher in a terminal:
  `run-host.sh` prints them, and for `host.bat` run its node command by hand without `2>nul`.
- **"Cadsense desktop is installed, but its server did not start".** The card shows the reason.
  `host.log` has the server's output. "Another Cadsense host ... holds ..." means another browser's
  host owns the data folder and its server does not answer. Close that browser, or delete the lock
  file the message names.
- **The import fails with "Sign in to Onshape".** Sign in on cad.onshape.com in this browser, then
  click Try again.
- **An Onshape call fails with a 502.** Look in `host.log`. "refused onshape call" means the call
  broke the allowed-call rule. Otherwise no Onshape tab was open to make it, or the tab could not.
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
  desktop app ships the native host: without the host, an installed extension can only say that
  Cadsense desktop isn't installed.

### Before the first store release

- **Ship the host in the desktop app.** Today the host is TypeScript that runs from this repo.
  Packaged desktop builds register nothing (`host-not-packaged` in `NativeHostRegistration.ts`).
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
