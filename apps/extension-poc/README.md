# Extension PoC (prototype)

A browser extension that shows the Cadsense desktop app inside the browser, on the same server and
web app as the desktop. It has no UI of its own. It keeps only what needs a browser: the Onshape
button, the sidebar frame, and reading Onshape through the tab's signed-in session, with no API
key. [ARCHITECTURE.md](ARCHITECTURE.md) has the design and its status.

## How it works

```
cad.onshape.com tab                          toolbar tab
  content.js: the Cadsense button,             desktop.html
    the sidebar frame (desktop.html),               |
    and Onshape API calls with the page's session   |
        |                                           |
        +-------------- background.js --------------+
                              |
                      native messaging
                              |
                      host/host.ts -- starts --> the Cadsense server (apps/server)
                              ^                        |
                              +---- Onshape relay -----+
```

1. **`desktop.html`** (`src/desktop.ts`) asks the background for the server, then frames the
   desktop's web app from it. The server's token goes in the URL fragment, which never reaches the
   server or its logs. Until the server answers, the page shows the desktop's loading mark.
2. **The toolbar button** opens `desktop.html` in a tab: the whole desktop app.
3. **The Onshape sidebar** (`src/content.ts`). On an assembly or part studio tab, the content script
   adds a Cadsense button under Onshape's top bar. The button opens
   `desktop.html?embed=sidebar&onshape=<tab url>` in a frame at the right edge. That is the web
   app's one-column layout, bound to the tab's document. The Onshape page is squeezed into the
   space beside the sidebar, not covered, and the sidebar's left edge drags to resize it.
4. **The background** (`src/background.ts`) holds the native host connection. Chrome starts the
   host when the background connects, and pipes JSON over its stdin and stdout. No port is open to
   the extension.
5. **The native host** (`host/host.ts`, `host/backend.ts`) starts the real Cadsense server on a
   free loopback port with a fresh random token, and stops it when the host exits.
6. **Onshape calls go through the tab.** The host starts the server with
   CADSENSE_ONSHAPE_SESSION_SOCKET, so the server's `OnshapeTransport` sends each Onshape call to
   the host, then the background, then the content script. The content script makes the call from
   the Onshape page, where it carries the user's session. It only calls URLs under
   `https://cad.onshape.com/api/`.

`src/protocol.ts` holds every message to and from the host, as Effect schemas both sides decode.

## Run it

```sh
pnpm --filter @cadsense/extension-poc build
pnpm --filter @cadsense/web build   # the server serves the web build
cd apps/extension-poc
node scripts/e2e-desktop.ts [--out <dir>] [--file <cad file>] [--prompt <text>] [--model <name>]
```

`scripts/e2e-desktop.ts` is the end-to-end test, with no fakes. Headless Chromium loads the built
extension with the host registered for a throwaway profile. The run opens `desktop.html`, adds a
STEP file as a model through the setup screen, picks a model (default Opus 5.5), sends a prompt
and waits for the server's agent to answer. It then opens the same thread in the sidebar layout
and checks the Comments tab, Discuss and Resolve. A review spends a little of the signed-in Claude
plan.

`--onshape-url <public tab url>` also opens the sidebar inside that Onshape page. The script's
profile is signed out of Onshape, so that part ends at the import step asking to sign in.

Each run writes `.cadsense/e2e-desktop/<timestamp>/` (or `--out`): `started.png`, `model.png`,
`answer.png`, `sidebar-*.png`, `summary.json` with pass or fail for each check, and `home/`, the
host's data with the server's under `app/`. It exits non-zero when a check fails.

## Use it by hand

On Windows in Chrome or a Chromium-branded browser such as Helium, with the host in WSL:

```sh
pnpm --filter @cadsense/extension-poc install-host --windows
```

That writes `host.bat`, the host manifest and a copy of the extension to
`%LOCALAPPDATA%\CadsenseExtensionPoc`, and adds two HKCU registry values. The removal commands are
at the top of `scripts/install-host.ts`. Load the `extension` folder there at `chrome://extensions`
with Developer mode on. Then press the toolbar button, or open an Onshape tab while signed in and
press the Cadsense button. If the page says Cadsense could not start, run `host.bat` in a terminal
to see why.

A browser starts the host without the shell's environment. Where `claude` only signs in through
`ANTHROPIC_*` variables, run `node scripts/lend-claude-env.ts` in a shell that has them and leave
it running. It serves them to the host on a unix socket only that user can open, and writes
nothing to disk.

## Other scripts

- `scripts/demo-video.ts` records the `desktop.html` flow in headless Chromium with a drawn
  cursor, to `.cadsense/demos/<label>/`.
- `scripts/drive-host.ts` runs one prompt through the host with no browser, standing in for the
  background.
- `scripts/open-bench.ts` and `scripts/mesh-compare.ts` time a first open and compare meshes
  through a host that a browser already started.
- `scripts/capture-window.ps1` records one real browser window as a time-lapse.

## Not proven

- **A signed-in Onshape import and review through the sidebar.** The end-to-end run is signed out.
- **Private documents.** Every Onshape run used a public document.
- **The squeeze in a signed-in session.** Onshape's menus, dialogs and dragging were not tried
  with the sidebar open. If Onshape moves its layout off fixed boxes or stops listening to
  resize, the squeeze breaks.
- **Onshape's terms.** Its API terms do not clearly allow automated calls through a browser
  session. Check them before building a product on this.
