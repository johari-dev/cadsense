# Extension architecture

The browser extension has no UI of its own. It frames the Cadsense web app, served by a real
Cadsense server, in a toolbar tab and in a sidebar beside Onshape. The server reads Onshape through
the user's signed-in browser tab, so the extension needs no Onshape API key.

This is a prototype. The native host runs from this repo, and no packaged build ships it.

## Pieces

```text
cad.onshape.com tab                               toolbar tab
  content.js                                        desktop.html (desktop.ts)
    button, sidebar frame, resize, tab following      frames the web app
    makes Onshape calls with the page's session       |
    sidebar frame: desktop.html > web app             |
        |  port "onshape-tab"                         |  runtime.sendMessage
        +---------------- background.js --------------+
                               |  native messaging (stdin/stdout, JSON)
                          host/host.ts
                               |  starts or attaches, fd 3 lifeline
                               v
                     Cadsense server (apps/server)
                               |  OnshapeTransport, browser-session connection
                               +--> relay socket or named pipe --> host --> background --> tab
```

### Content script (`src/content.ts`)

Runs in every `https://cad.onshape.com/*` page.

- Adds the Cadsense button on a document tab and opens the sidebar at the right edge. The sidebar
  is an iframe of `desktop.html?embed=sidebar&onshape=<tab url>&title=<tab name>`.
- Squeezes the Onshape page into the space beside the sidebar instead of covering it
  (`SQUEEZE_CSS`).
- Resizes the sidebar from its left edge, between 360 and 900 px, and keeps the width in
  `chrome.storage.local`.
- Polls the page once a second. When Onshape moves to another tab or document, it tells the open
  sidebar (`cadsenseTab`). `tab-follow.ts` decides when a move goes out and whether it carries the
  tab's name yet. A press of the Cadsense button sends the tab marked `opened`, so the sidebar
  reviews it.
- Asks Onshape's `sessioninfo` whether the page is signed in, and as whom: at load, after a relayed
  call answered 401 or 403, and when the user comes back to the page. It sends the answer to the
  background and, in `cadsenseTab`, to the sidebar.
- Keeps a port to the background while the page shows a document tab, also with no sidebar open.
  Over it, it reports the tab's address, title and Onshape sign-in, and makes the Onshape calls the
  server asks for. Each call runs as a same-origin `fetch` from the page, so it carries the user's
  Onshape cookies. The script checks each call with `allowedOnshapeCall` before it runs it, and
  sends the answer back in 3 MB base64 pieces.
- Removes its button and sidebar when the extension is reloaded or removed.

### Background (`src/background.ts`)

The service worker. It holds the one native messaging port.

- Answers `open_backend` from extension pages with the server's address and token, or with why
  there is none (`not_installed`, `host_stopped`, `server_failed`). It answers only senders whose
  origin is the extension's own, so a content script never gets the token.
- Accepts a port named `onshape-tab` only from the `https://cad.onshape.com` origin. It
  disconnects every other port.
- Sends each `onshape_request` from the host to one tab, chosen by `relayTab` in
  `src/onshape-relay.ts`. It picks a tab that shows the called document, else a signed-in tab. With
  neither it answers status 0 with `noTab`. A call that
  names no document goes to any tab, a signed-in one first.
- Opens a full tab of the app when the sidebar asks (`open_desktop_tab`). The new tab is
  `desktop.html?embed=off&path=<route>`, so it gets the token again.
- Opens `desktop.html` when the user clicks the toolbar button.

### `desktop.html` (`src/desktop.ts`)

The page the toolbar button opens, and the page the sidebar frames.

- Shows the desktop's loading mark, asks the background for the server, then frames the web app
  from it with the token in the URL fragment (`embeddedAppUrl`).
- With no server it shows a card instead:
  - "Cadsense desktop isn't installed", with a "Get Cadsense desktop" link to the site's download
    page.
  - "Cadsense desktop is installed, but its server did not start", with the host's reason.
  - "Cadsense desktop stopped before it answered".
  - Each card has Try again, and in the Onshape sidebar also Close, so a card never traps the page.
- Passes sidebar messages between the Onshape page and the app. It checks each message's source
  window and origin.

### Native host (`host/`)

`host.ts`, `backend.ts`, `relay.ts`, `server-lock.ts` and `server-lifeline.ts`.

Chrome starts the host when the background calls `connectNative`. It lives as long as that port.

- On `open_backend` it starts the Cadsense server (`apps/server/src/bin.ts`) on a free loopback
  port with a fresh random token, or attaches to the server another host already runs on the same
  data folder. The token goes to the server on stdin in the desktop's bootstrap envelope, never on
  the command line.
- One server per data folder. `<home>/app/extension-host.lock` names the owning host's pid and,
  once it is ready, its server. A second host uses that server only after `provesToken` checks
  that it is on `http://127.0.0.1`, refuses a random token, and accepts its own. A lock whose host
  is gone is taken over.
- The server gets a lifeline pipe on fd 3. When the host process goes away for any reason, the
  pipe closes and the server stops itself. The same pipe carries `listening <port>`, so the host
  sends the token only after it knows the server holds the port.
- Runs the Onshape relay (`relay.ts`), an HTTP server on a Unix socket in a fresh temp folder, or
  a named pipe on Windows. The server sends each Onshape call there as
  `<method> /?url=<Onshape URL>`, with the relay's secret in `x-cadsense-relay-secret`. The host
  makes a new random secret for each server it starts, and sends it with the socket's path in the
  bootstrap envelope on the server's stdin.
- For each call, the relay first compares the secret (SHA-256 of each side, then
  `timingSafeEqual`). A call without the right secret gets 502 with
  `x-cadsense-relay: unauthorized`, goes nowhere, and is logged. Then it checks the call with
  `allowedOnshapeCall`. A refused call gets 502 with `x-cadsense-relay: refused`. An allowed call
  goes to the background as `onshape_request`, and the tab's answer goes back. When the browser
  has no Onshape tab for it, the answer is 503 with `x-cadsense-relay: no-tab`.
- A call the server stops waiting for (its 60 second deadline, or the server went away) is
  forgotten when its request closes. A tab's late answer to it is dropped.
- Writes `<home>/host.log`, with the server's stdout and stderr in it. stdout is the native
  messaging channel, so nothing else may write there.
- The data folder (`<home>`) is `CADSENSE_POC_HOME` if the launcher sets it, else
  `%LOCALAPPDATA%\CadsenseExtensionPoc\home` on Windows and `~/.cadsense-extension-poc`
  elsewhere. The server's data is in `<home>/app`.

### Server (`apps/server`)

The same server the desktop app runs. The host starts it with `CADSENSE_TELEMETRY_ENABLED=false`
and a bootstrap envelope on stdin that holds its port, its token and `onshapeSessionRelay` (the
relay's socket and secret).

- `onshapeSessionRelay` turns on the browser-session transport
  (`OnshapeTransport.layerBrowserSessionFromConfig`). It sends requests through the relay
  (`OnshapeSessionRelay.ts`), with the secret on each, and with the same size limits and metrics
  as a direct call. A relayed read gets 60 seconds instead of 15, because the answer crosses the
  host and a busy tab. A server started without it has no browser-session transport.
- A relay answer of `no-tab` fails the call as `OnshapeResponseError` with reason
  `no-browser-tab`. The import shows "Open the document in Onshape in this browser, then try
  again." instead of the network message.
- The connection id decides how a call travels, not the process. Only the built-in connection
  `BROWSER_SESSION_ONSHAPE_CONNECTION_ID` uses the relay. The server creates its row at startup
  when it has a relay, and hides it when it has none. Every API-key connection still signs its
  calls and goes straight to Onshape. The built-in connection cannot be renamed, re-keyed or
  removed.
- `OnshapeConnections.readJson` refuses any POST that is not an allowed export
  (`allowedOnshapeExport`), before it chooses a transport.
- `serverOnlyEnvironment.ts` removes `CADSENSE_BOOTSTRAP_FD` from `process.env` before anything
  spawns. Nothing about the relay is in the server's environment.
- In `http.ts`, a server bound to loopback answers 421 to a request whose Host is a DNS name other
  than `localhost` (DNS rebinding). The app's HTML responses send
  `frame-ancestors 'self' chrome-extension://<this extension's ID> https://cad.onshape.com`, so only
  this extension's pages and the Onshape page may frame them.

### Web app in embed mode (`apps/web/src/embed`)

- `embedMode.ts`: `?embed=sidebar` switches the app to the sidebar layout for the frame's session.
  `?embed=off` clears it, for a full tab.
- `desktopAuth.ts` (in `environments/primary`) takes the token from the fragment, keeps it in the
  frame's session storage, and removes it from the address.
- `SidebarEmbedShell.tsx`: a header (document name, the open thread's title, which opens the
  thread's menu, New thread, a gear for settings, Open in a full tab, Close), then tabs: Chat,
  Model, Comments, Threads. While the Model tab shows a drawing or file, the header drops the
  document name for the Back row.
  - Chat is the app's routed chat view.
  - Model is the desktop CAD panel with the comments list docked below.
  - Comments is list-first, with a picture per comment and "Open in model".
  - Threads is the desktop's thread sidebar, with this document's project first.
- `onshapeTabStore.ts`: the Onshape tab the page shows, and the page's Onshape sign-in. The sidebar
  follows the tab, except while the agent works on the open thread. Then it asks "Switch to ...?".
  A tab is asked for when the sidebar first opened on it, the Cadsense button was pressed on it,
  or the user pressed Review.
- `OnshapeTabBinding.tsx`: finds or creates the document's project on the built-in browser-session
  connection, runs the desktop's import step, then opens the project's latest thread or a new one.
  It creates a project only for an asked-for tab. A tab the sidebar only followed to shows
  "Review <tab>" in the import card's place, and nothing downloads until the user presses it.
- `EmbedSetup.tsx`: the import card shown in the Chat tab until the thread is open.
- `embedHost.ts`: messages to `desktop.html` (ready, close, open a full tab). It only talks to a
  `chrome-extension://` parent.
- `apps/web/src/platform`: the extension's frame uses the browser platform. It has no native
  pickers, and `openExternal` needs a click (`openExternalNeedsUserGesture`), so sign-in shows a
  button and a copyable link.

### Desktop app (`apps/desktop/src/extension`)

- `DesktopServerRuntimeFile.ts` writes `<baseDir>/runtime/server.json` (`httpUrl`, `token`, `pid`,
  mode 0600) while the primary server is ready, and removes it when the server stops. Like host
  registration, it runs only with `CADSENSE_REGISTER_EXTENSION_HOST=1` (`extensionCompanion.ts`),
  so a desktop user without the extension never has the token on disk. No reader uses it yet.
- `NativeHostRegistration.ts` writes a launcher and host manifest for Chrome, Edge and Chromium. It
  runs only when `CADSENSE_REGISTER_EXTENSION_HOST=1` is set, and it skips packaged builds
  (`host-not-packaged`), because no build bundles the host. It leaves a manifest alone when that
  manifest names another launcher that still exists.
- The web app hides its extension entries in settings and onboarding while
  `BROWSER_EXTENSION_OFFERED` (`apps/web/src/browserExtension.ts`) is false. It is false until a
  store listing exists.

## Contracts

Each channel has one file that owns its shapes. A message is decoded once, where it arrives,
except on the content script's port.

- **Native messaging (background and host).** `src/protocol.ts` (`ExtensionMessage`,
  `HostMessage`). The host and the background decode with Effect schemas.
- **Content script port (tab and background).** `src/protocol.ts` (`TabMessage`, `TabRequest`).
  These are typed, not decoded. The background accepts the port only from the Onshape origin, and
  the host decodes each answer as `ExtensionMessage`.
- **Sidebar messages (Onshape page, `desktop.html`, app).** `SidebarEmbedMessage` in
  `packages/contracts/src/browserExtension.ts`. The app decodes with the Schema. `content.ts` and
  `desktop.ts` use `decodeSidebarEmbedMessage` from `sidebarEmbed.ts`, which tests hold to the
  same answers.
- **Sidebar and full-tab addresses, and the token fragment.**
  `packages/contracts/src/sidebarEmbed.ts` (`sidebarEmbedSearch`, `fullTabSearch`,
  `embeddedAppUrl`, `readEmbedSearch`, `takeEmbedToken`).
- **Onshape addresses and the allowed-call rule.** `packages/contracts/src/onshapeUrls.ts`. The
  server, the host, the content script and the web app all read Onshape addresses through it.
- **Desktop and host.** `packages/contracts/src/browserExtension.ts` (`server.json` shape, host
  name, extension ID). Only the desktop uses `server.json` today.

`onshapeUrls.ts` has no runtime imports, and `sidebarEmbed.ts` imports only it, so the content
script can bundle both into the Onshape page without Effect. `HOST_NAME` in `src/protocol.ts` must
equal `BROWSER_EXTENSION_NATIVE_HOST_NAME` in contracts.

## Security model

- **The relay passes only reads and one kind of export.** `allowedOnshapeCall` allows a GET with no
  body under `https://cad.onshape.com/api/v17/`, and a POST that starts a 3MF translation of an
  assembly or part studio with `storeInDocument: false` and `notifyUser: false`. It parses the
  address first, so `/api/../signout` and encoded `..` are refused. The server checks exports, the
  host checks every call, and the content script checks again where the call runs.
- **Only the extension's pages get the token.** The background answers `open_backend` only to the
  extension's own origin. The token reaches the app in the URL fragment, which never goes to the
  server or its logs, and the app removes it from the address. Script in the Onshape page never
  sees it.
- **Only Onshape pages make Onshape calls.** The background accepts tab ports only from
  `https://cad.onshape.com`.
- **A loopback server answers only loopback names.** The Host check stops a DNS-rebinding page.
- **The relay answers only the server the host started.** Its socket's path is easy to find in
  the temp folder, so the path protects nothing. Each call must carry the secret the host made for
  that server. The host keeps the secret in memory and gives it to the server on the server's
  stdin, a pipe. It is never in an environment (any process of the same user can read
  `/proc/<pid>/environ`), on a command line, or in a file. A call without it never reaches a tab.
- **This does not stop a program that runs as the user.** Such a program can still read the
  browser profile, with its Onshape cookies. It can read the server's token in
  `<home>/app/extension-host.lock` and ask the server to import any document the user can open.
  It can edit the host's launcher. The secret closes the relay socket, not those.
- **The end-to-end run's secret is not secret.** `scripts/e2e-desktop.ts` sets the host's
  `CADSENSE_POC_E2E_RELAY_SECRET` in the launcher it writes, so it can call the relay as the server
  does. That puts the secret in a file and in the host's environment. A real launcher never sets
  it.
- **The host trusts a server only after a token proof.** It never sends the token to a port until
  the server it started has reported that port, and it reuses another host's server only after
  `provesToken`.
- **Only the user can read the data folder.** The host sets `<home>` and `<home>/app` to 0700, and
  the lock (which holds the token) and `host.log` (which names documents) to 0600. Windows ignores
  modes, so when the host creates `<home>` it runs `icacls` to give the user alone full control. A
  folder that already existed keeps its access list.
- **Only this extension may start the host.** The host manifest's `allowed_origins` lists one
  extension ID, fixed by the `key` in `public/manifest.json`.

## User journeys

### Extension only, no desktop

The toolbar page shows "Cadsense desktop isn't installed" with a download link. The browser found
no native host, so the background answers `not_installed`.

### Desktop only

Nothing points the user to the extension today. `BROWSER_EXTENSION_OFFERED` is false, so settings
and onboarding hide the install entries, and the desktop does not register the native host unless
`CADSENSE_REGISTER_EXTENSION_HOST=1` is set.

### Both

Today the host starts its own server, with its own data folder. It does not attach to the
desktop's server, so the extension and the desktop app keep separate projects and threads.

On the first open of an Onshape document:

1. The user presses the Cadsense button on a part studio or assembly tab. The sidebar slides in
   with a loading mark.
2. `desktop.html` asks the background for the server. The host starts it, or reuses a running one.
3. The app loads in the sidebar layout, bound to the tab's document. It finds the document's
   project, or creates one on the built-in browser-session connection, named after the tab.
4. The Chat tab shows the import card ("Importing <name>"). It lists:
   - "Onshape session": "Signed in as <name>", "Signed in" or "Signed out", from the page's
     `sessioninfo`.
   - The import's read and download, with a retry on failure. Onshape's refusal says "Sign in to
     Onshape in this browser, then try again.", with a "Sign in to Onshape" link to Onshape's
     sign-in page in a new tab.
   - "Sign in to a reviewer", while no Claude or Codex provider is ready.
5. When the CAD is in and a reviewer is ready, the card goes and the chat opens on a new thread. A
   document with threads opens its latest thread at once, with its history.

Sign-in:

- Onshape uses the user's own browser session. The extension asks for no API key. A signed-out
  tab can read a shared document, but the download fails with a "Sign in to Onshape" link and a
  Try again button. The user signs in to Onshape in that browser, then tries again. The card's
  Onshape session step updates when the user comes back to the page.
- The AI reviewer signs in with "Sign in to Claude" or "Sign in to Codex" in the import card. The
  frame cannot open a page by itself, so it shows a button that opens the sign-in page in a browser
  tab, and "Copy link". A device-code sign-in also shows the code with "Copy code".

The gear in the sidebar header opens the app's settings over the sidebar. "Open in a full tab"
opens the same thread in the desktop layout in a new tab. The close button hides the sidebar and
brings back the Cadsense button.

### Not built yet

- The host reading the desktop's `server.json` to attach to the desktop's server.
- Shipping the host in packaged desktop builds. `NativeHostRegistration` skips packaged apps.
- The store listing and the upload to it. Releases already build, verify and keep the store zip
  (see "Package a release" in the README), but nothing sends it to the store, and
  `BROWSER_EXTENSION_INSTALL_URL` is a placeholder.

## Known limits

- Windows has had one hand run in a scratch setup. The end-to-end run is Linux only.
- On Windows the server's stop is a hard kill, so its orderly shutdown, which stops its agents,
  does not run.
- Only `https://cad.onshape.com` works. The content script, the relay rule and the built-in
  connection are all fixed to that origin, so enterprise Onshape hosts are unsupported.
- The end-to-end run uses a fresh, signed-out profile. Signed-in Onshape import and review, and
  private documents, are not covered.
- Two browsers on one data folder share one server. Its Onshape calls go through the browser whose
  host started it.
- Onshape's API terms do not clearly allow automated calls through a browser session. Check them
  before shipping this.
