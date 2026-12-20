# Extension architecture

The browser extension has no UI of its own. It frames the Cadsense web app in a toolbar tab and in
a sidebar beside Onshape. The app comes from the server the Cadsense desktop app runs, so the
extension and the desktop app show one database: the same projects, threads and review comments.
That server reads Onshape through the user's signed-in browser when it can, so the extension
needs no Onshape API key. The extension's background makes those calls with the browser's
Onshape cookies. No Onshape tab has to be open, and a tab that is frozen or reloading does not
matter.

This is a prototype. A packaged desktop app ships the native host and registers it, but only
with `CADSENSE_REGISTER_EXTENSION_HOST=1` (see "Desktop app").

## Pieces

```text
cad.onshape.com tab                               toolbar tab
  content.js                                        desktop.html (desktop.ts)
    button, sidebar frame, resize, tab following      frames the web app
    sidebar frame: desktop.html > web app             |
        |  "onshape_tab_opened"                       |  runtime.sendMessage
        +------- background.js (broker.ts) -----------+
                     |  makes Onshape calls: fetch with the browser's cookies,
                     |  no tab (onshape-calls.ts) -----------------> cad.onshape.com/api
                     |  native messaging (stdin/stdout, JSON), open while the browser runs
                host/host.ts
                     |  reads <base dir>/runtime/server.json, proves the server,
                     |  PUT /api/onshape/session-relay
                     v
        Cadsense desktop app --> its Cadsense server (apps/server), its one database
                     |  OnshapeConnections: the browser first, else an API key
                     +--> relay socket or named pipe --> host --> background --> Onshape
```

One database:

- The desktop app owns the server and its data folder. The host starts nothing. It finds the
  server through the file the desktop publishes. The extension's pages load the app from that
  address, with a credential the server issued for them. The file's token stays with the host.
- The host is still the server's way to the browser: it gives the running server a relay, and the
  server sends Onshape calls through it. The host runs, and the relay is there, from the moment
  the browser starts until it closes. No Onshape tab and no Cadsense page has to be open for it,
  and a desktop that starts later gets the relay from the running host.
- A second mode, standalone, keeps the earlier design for development and one end-to-end run: the
  host starts a server of its own on its own data folder. See "Native host".

### Content script (`src/content.ts`)

Runs in every `https://cad.onshape.com/*` page.

- Adds the Cadsense button on a document tab and opens the sidebar at the right edge. The sidebar
  is an iframe of `desktop.html?embed=sidebar&onshape=<tab url>&title=<tab name>`.
- Gives the sidebar the tab's address with the configuration the tab was opened in
  (`tab-address.ts`). Onshape opens a tab in the configuration a link names (`?configuration=`)
  and takes it out of the address once the tab is up, so the script reads it from the address
  the page was loaded at, which the browser keeps.
- Squeezes the Onshape page into the space beside the sidebar instead of covering it
  (`SQUEEZE_CSS`).
- Resizes the sidebar from its left edge, between 360 and 900 px, and keeps the width in
  `chrome.storage.local`.
- Polls the page once a second. When Onshape moves to another tab or document, it tells the open
  sidebar (`cadsenseTab`). `tab-follow.ts` decides when a move goes out and whether it carries the
  tab's name yet. A press of the Cadsense button sends the tab marked `opened`, so the sidebar
  reviews it.
- Asks Onshape's `sessioninfo` whether the page is signed in, and as whom
  (`src/onshape-session.ts`): when the page first shows a document, and when the user comes back
  to the page. The sidebar gets the answer in `cadsenseTab`, with the name only.
- Makes no Onshape call for the server. The background makes them (see "Background").
- When the page first shows a document, also with no sidebar open, sends the background
  `onshape_tab_opened` once (`src/content-messages.ts`). That wakes a background that had
  stopped, and starts the native host if it does not run. It carries nothing else.
- Removes its button and sidebar when the extension is reloaded or removed.

### Background (`src/background.ts`)

The service worker. It holds the one native messaging port and makes the server's Onshape
calls. What it decides is in `src/broker.ts`, which knows nothing of Chrome and is tested with
stand-ins for the port, the calls and the timer. `background.ts` gives it Chrome's port,
`fetch`, `chrome.cookies` and `setTimeout`, and checks each sender's origin.

- Answers `open_backend` from extension pages with the server's address and the pages' credential
  (see "The pages' credential" under "Native host"), or with why
  there is none (`not_installed`, `desktop_not_running`, `host_stopped`, `server_failed`). It asks
  the host each time, because the desktop may have closed or restarted its server. It answers only
  senders whose origin is the extension's own, so a content script never gets the credential. A
  page that rechecks its server sends the credential it has (`credential`). The host answers with
  it again, marked `stale` when the server no longer accepts it.
- Sends the host one `open_backend` at a time. The host's answers name no ask, and a recheck and
  a fresh ask can finish out of order, so the next page's ask goes out only once the one before
  it is answered. An answer with no ask on its way is dropped. An error answer fails only its
  own page, and a host that goes away mid-open fails only the ask on its way: the next one
  starts a host at once.
- Says `hello` first to every host it starts, with this extension's protocol, capabilities and
  version, and decides from the host's `hello` what is on (see "The handshake" under
  "Contracts"). A host that answers a page, or asks for an Onshape call, before any `hello` is
  from before the handshake: what it sent is dropped, and the page shows "Cadsense desktop needs
  an update". So does a page whose desktop is too old, and a page whose extension is too old
  shows "The Cadsense extension needs an update". The background lets such a host go at once
  and makes no call it asks for, then starts a host again as after one that exited soon (below),
  so a desktop updated while the browser stays open is reached on the next start: Try again, an
  Onshape tab that opens, or the wait. With a desktop that is older and still works, the page is
  told what is off. Who is signed in (`onshape_user`) goes only to a host that ties calls to a
  user.
- Accepts `onshape_tab_opened` only from the `https://cad.onshape.com` origin, and answers it
  with nothing. It opens no port to a page and accepts none.
- The host's lifetime follows the browser and the desktop, not tabs or pages:
  - It starts the host when the worker starts: at its top level, and on `chrome.runtime.onStartup`
    and `onInstalled`, which register the worker to run when the browser starts. They report one
    start, and only one host runs. A connected native port keeps an MV3 worker alive, so the
    worker and the host then run until the browser closes. The browser closing closes the port,
    and the host takes its relay back and exits.
  - A host in attach mode gives a running desktop's server its relay as it starts, and a desktop
    that starts later gets it from the host, which watches the runtime file. So a sync started in
    the desktop app goes through this browser with no Onshape tab, no sidebar and no toolbar
    page open.
  - The background lets a host go only when the handshake did not find it compatible. A reload
    of the Onshape tab, or closing the last one, changes nothing for the relay.
  - A host that exits is started again after a wait: 1 second after a host that ran for 30
    seconds or more, and twice the last wait after one that went sooner, up to 5 minutes. A host
    that exits at once is therefore not started again and again. A worker stops 30 seconds after
    its last event when no port holds it, and a timer does not hold it: a longer wait ends with
    the worker, and the next start of the worker, an Onshape tab that opens, or a page that asks
    tries again.
  - A host the browser did not find is not tried on a timer. A page that asks, an Onshape tab
    that opens (`onshape_tab_opened`), and the next start of the worker try again, since the
    person may have installed Cadsense desktop since.
  - A page that asks while a wait is on starts the host now, and the wait is called off.
- Makes each `onshape_request` from the host itself (`src/onshape-calls.ts`), with no tab:
  - `fetch(url, { credentials: "include" })` from the worker. The browser sends its Onshape
    cookies with the extension's request, because the extension may reach
    `https://cad.onshape.com` (`host_permissions`, and the content script's match). Signed out,
    Onshape answers it as it answers any visitor: `sessioninfo` is 204, a public document reads,
    and its geometry is 401.
  - `allowedOnshapeCall` checks each call before it runs, and the address and body it returns
    are the ones sent. A refused call is answered status 0.
  - A POST, the 3MF translation, carries Onshape's XSRF header (`X-XSRF-TOKEN`), as Onshape's own
    client sends it on each POST, from the `XSRF-TOKEN` cookie that `chrome.cookies` reads. A
    read does not wait for it. See "XSRF" in "Known limits".
  - The answer goes back as `onshape_response` (status, content type, retry-after), then the
    body in `onshape_chunk` pieces of 3 MB each, in base64, the last one marked.
  - A call is made once: an id that is already running is ignored.
- Answers "who is signed in" itself (`src/onshape-session.ts`): it asks Onshape's `sessioninfo`
  when the worker starts, when a call names a user it does not know or does not match, and
  after a call Onshape answered 401 or 403. It tells the host each change (`onshape_user`), and
  a host that starts later what is known by then.
- Makes a call that names the Onshape user it must run as (`asUser`) only while the browser is
  signed in as that user. Otherwise it answers status 0 with `refused: "wrong-user"`, and makes
  no request. A read goes by the last answer, if that is under 30 seconds old, and asks Onshape
  once more before it refuses. A call that changes something asks Onshape first, every time.
  The person can still sign in as someone else between that answer and the call.
- Never answers `no-tab`: no tab takes part. A signed-out browser shows up as Onshape's own 204
  or 401.
- Ties each call to the host connection that asked for it. The answer goes to that connection
  only. A late answer for a call whose host has gone is dropped, also when another host has
  connected since: that host never made the call.
- Stops a call (aborts its `fetch`) when the host says the server stopped waiting for it
  (`onshape_cancel`), and when the host that asked for it has gone. It forgets the call first,
  and the call sends nothing after it.
- Opens a full tab of the app when the sidebar asks (`open_desktop_tab`). The new tab is
  `desktop.html?embed=off&path=<route>`, so it gets a credential again.
- Opens `desktop.html` when the user clicks the toolbar button.

### `desktop.html` (`src/desktop.ts`)

The page the toolbar button opens, and the page the sidebar frames.

- Shows the desktop's loading mark, asks the background for the server, then frames the web app
  from it with the pages' credential in the URL fragment (`embeddedAppUrl`).
- With no server it shows a card instead:
  - "Cadsense desktop isn't installed", with a "Get Cadsense desktop" link to the site's download
    page.
  - "Cadsense desktop isn't running": "Open Cadsense on this computer, then try again." The
    extension does not start the desktop app.
  - "Cadsense desktop is installed, but its server did not start", with the host's reason. Only a
    standalone host starts a server.
  - "Cadsense desktop stopped before it answered".
  - "Cadsense desktop needs an update": "This extension needs Cadsense desktop <min> or later.
    This computer has <found>. Update it, then try again.", with the "Get Cadsense desktop" link.
    A desktop version that is not known (a host from before the handshake says none) drops the
    "This computer has" sentence.
  - "The Cadsense extension needs an update": "Cadsense desktop <found> needs extension <min> or
    later. This browser has <version>. Update it on your browser's extensions page, then try
    again."
  - The words of those two are in `update-card.ts`.
  - Each card has Try again, and in the Onshape sidebar also Close, so a card never traps the page.
- With a desktop older than the extension that still works, the app's address gets
  `desktopUpdate=<the desktop's version>` (`withDesktopUpdate` in contracts' `desktopUpdate.ts`), and the
  sidebar says to update it (see "Web app in embed mode").
- A page that shows the app learns from the app when its server is gone. The app holds a
  connection to the server, and tells this page `cadsenseServer: "connected"` once it has it, and
  `"lost"` when it has been gone for 10 seconds. That is past the app's own first two reconnects,
  3 and 7 seconds after a drop, so a blip sends nothing. On "lost" the page asks the host again
  (`recheckServer`) with the credential it has. Unless the host still proves the same server, and
  that server still accepts the credential, the page starts over. It then shows the desktop's
  new server, or the card. So a desktop that closes or restarts leaves no dead frame. A server
  process that the desktop starts again in the same place has forgotten every credential, so the
  page starts over then too. The reload loses the page's place in the app.
- A frame whose app never says "connected" within 20 seconds of loading gets that check once.
  That is a browser error page in the frame, when the server went away between the host's answer
  and the load.
- The page sends the server nothing and runs no repeating timer. An idle sidebar costs the
  desktop's server no requests.
- Passes sidebar messages between the Onshape page and the app. It checks each message's source
  window and origin.

### Native host (`host/`)

`host.ts`, `attach.ts`, `relay.ts`, and for standalone mode `backend.ts`, `server-lock.ts` and
`server-lifeline.ts`.

Chrome starts the host when the background calls `connectNative`. It lives as long as that port:
from the browser's start until it closes, with or without Onshape tabs and Cadsense pages, and
it is started again after a wait if it exits (see "Background"). It has two modes (`hostMode` in
`attach.ts`).

**Attach, the default.** The server is the desktop app's.

- On each `open_backend` the host reads the desktop's runtime file, `runtime/server.json` under
  the desktop's base folder (`httpUrl`, `token`, `pid`). The file is the one `--runtime-file <path>`
  names, which the desktop's launcher passes. Without that argument it is under `CADSENSE_HOME`,
  else under `~/.cadsense`. With the argument and no path after it, the host exits with an error
  and makes no folder: it does not fall back to the default, which is another database.
- The file alone is not trusted. Its `pid` must be a running process, and the server must pass
  `provesToken`: it is on `http://127.0.0.1`, refuses a random token, and accepts its own. The
  real token is sent only after the random one was refused.
- Then the host gives the server its relay: `PUT /api/onshape/session-relay` with the relay's
  socket path and secret. It does this on every `open_backend`, which also makes this browser
  the first the server tries. A server that will not take the relay still serves the app, so
  that failure is only logged.
- The host does the same once when it starts, as soon as its relay listens, with no page
  asking. The browser starts the host when it starts, and a desktop that already runs must have
  this browser's relay then.
- A server keeps its relays in memory, so one that starts has none, and not every start has a
  page that asks. The desktop's server process can stop and start again on the same port with
  the same token: the app in an open page reconnects by itself and asks nothing. So the host
  also watches the runtime file's folder (`fs.watch`, an event from the file system, with no
  timer and no request). The desktop removes its file when its server stops and writes it each
  time a server is ready (`DesktopBackendPool.ts`). At each write the host proves that server
  the same way and gives it the relay, and tells the browser nothing. So a desktop that was not
  running when the browser started gets the relay as soon as it starts, with no tab and no page.
  The e2e run's first step checks that.
- It answers with the file's `httpUrl` and a credential for the pages (below), never the file's
  `token`.
- No file, a `pid` that is gone, a token the server refuses, or a server that does not answer:
  the host answers `backend_failed` with reason `desktop_not_running`. It starts nothing.
- When the browser closes the port, the host takes its relay back (`DELETE` on the same route,
  with a 2 second limit) and exits. It first waits for a registration that is still on its way,
  so a host that exits just after it started leaves none behind. A host that is killed leaves the
  relay. The server drops it when a call next finds its socket gone.
- It writes one thing, its log: `extension-host.log` beside the runtime file, in the
  desktop's `runtime` folder, which the host makes (mode 0700) when the desktop has not yet. The
  log names servers and Onshape documents, and never a token or a secret. When it has passed
  1 MiB, the next line starts a new one and the old one becomes `extension-host.log.1`, in place
  of the one before, so the two hold about 2 MiB at most. The host keeps no database, no
  settings and no lock.

**Standalone, when `CADSENSE_POC_HOME` is set and the launcher names no runtime file.** For
development and the standalone end-to-end run. Only `scripts/install-host.ts` and that run set
the variable, in launchers that name no runtime file. A `--runtime-file` always wins, and the
desktop's launcher unsets the variable too, so a user who exported it once still gets the
desktop's host. The host never looks for the desktop.

- On `open_backend` it starts the Cadsense server (`apps/server/src/bin.ts`) on a free loopback
  port with a fresh random token, or attaches to the server another host already runs on the same
  data folder. The token goes to the server on stdin in the desktop's bootstrap envelope, never on
  the command line. The envelope also holds the relay's socket and secret (`onshapeSessionRelay`).
- One server per data folder. `<home>/app/extension-host.lock` names the owning host's pid and,
  once it is ready, its server. A second host uses that server only after `provesToken`. A lock
  whose host is gone is taken over.
- The server gets a lifeline pipe on fd 3. When the host process goes away for any reason, the
  pipe closes and the server stops itself. The same pipe carries `listening <port>`, so the host
  sends the token only after it knows the server holds the port.
- The data folder (`<home>`) is `CADSENSE_POC_HOME`. The server's data is in `<home>/app`, apart
  from the desktop app's, so this mode is two databases. The host logs to `<home>/host.log`, with
  the server's stdout and stderr in it.

**The pages' credential, in both modes** (`credential.ts`). The host holds the server's own
token: the runtime file's in attach mode, the one it started its server with in standalone mode.
That token never goes to the browser.

- For each `open_backend` the host asks the server for a credential for the extension's pages
  (`POST /api/auth/extension-session` with its token) and answers with that. A page that rechecks
  its server sends the credential it has. The host answers with it again, marked `stale` when
  the server no longer accepts it, and issues nothing for the check. A page with a stale one
  starts over and asks for a new one.
- A server that issues none makes the host answer `backend_failed`. It never falls back to its
  own token.
- When the browser closes the port, the host closes its relay, then at the same time revokes
  every credential it issued (`DELETE` on the same route) and takes its relay back. Each request
  has 2 seconds, so a server that answers nothing holds the exit for 2 seconds. A credential the
  server issues once the host has started to exit goes to no page, and is revoked with the rest.
  A host that is killed revokes
  nothing: those credentials end when they go unused, or with the server. What a credential may
  do and how long it lives is the server's (see "Extension credentials" under "Server").

**The handshake, in both modes.** The host answers the extension's `hello` with its own: this
build's protocol and capabilities, and the version of the desktop that wrote its launcher
(`--desktop-version`, null for a development install). That version is the one the pages show
and compare: the host looks up nothing more for a page's ask.

- It decides with the same `negotiate` as the background. An extension from before the
  handshake, or one too old for it, gets `backend_failed` with text that says to update the
  extension, and no server and no credential.
- No server gets the relay until the extension's `hello` says the two work together. Until then
  the relay has no secret, so it takes no call, and the host gives it to no server: not as it
  starts, and not when the desktop writes its runtime file. A compatible `hello` that comes late
  gives it then.
- The relay does only what the extension can do (`relay.useExtension`). Without
  `onshape-call-binding` a call that names its user gets 409 `wrong-user` and goes nowhere,
  and `GET /relay` names no user. Without `onshape-cancel` it sends no `onshape_cancel`.

**In both modes**, the host runs the Onshape relay (`relay.ts`).

- It is an HTTP server on a Unix socket in a fresh temp folder, or a named pipe on Windows. The
  server sends each Onshape call there as `<method> /?url=<Onshape URL>`, with the relay's secret
  in `x-cadsense-relay-secret`.
- The host makes the secret: one for its life in attach mode, and a new one for each server it
  starts in standalone mode.
- For each call, the relay first compares the secret (SHA-256 of each side, then
  `timingSafeEqual`). A call without the right secret gets 502 with
  `x-cadsense-relay: unauthorized`, goes nowhere, and is logged. Then it checks the call with
  `allowedOnshapeCall`. A refused call gets 502 with `x-cadsense-relay: refused`. An allowed call
  goes to the background as `onshape_request`, and the background's answer goes back. An
  extension from before the background made the calls answers 503 with
  `x-cadsense-relay: no-tab` when its browser has no Onshape tab. The host still reads that, and
  this extension never sends it.
- Each relay has a random id, made when its host process starts. A call's id is
  `<relay id>:<count>`, and it names the call on every hop to the background and back. A host
  that starts again has another relay id, and so does another browser's host, so a late answer
  to an old call never has the id of a new one.
- The relay says who it is: `GET /relay`, with the secret, answers `{ "id", "userId" }`, the
  relay's id and the Onshape user the background last reported, or null. The browser is not
  asked.
- A call can be tied to one relay and one Onshape user, with two request headers.
  `x-cadsense-relay-id` names the relay: a relay with another id answers 421 with
  `x-cadsense-relay: wrong-relay` and passes the call on to nothing. `x-cadsense-onshape-user`
  names the user: it goes to the background as `asUser`, and when the background refuses, the
  answer is 409 with `x-cadsense-relay: wrong-user`. The path, the headers and the status shape
  are in `packages/contracts/src/browserExtension.ts`.
- A call the server stops waiting for (its 60 second deadline, an operation that was stopped,
  or the server went away) is forgotten when its request closes, and the host tells the
  background to stop it (`onshape_cancel`). The background aborts its `fetch`, so a download
  nobody waits for is not read to its end. What the background still has for the call is
  dropped at each step: the call sends nothing after the cancel, the background has forgotten
  the call, and so has the host.
- stdout is the native messaging channel, so nothing else may write there.

### Server (`apps/server`)

The server the desktop app runs. In standalone mode the host starts the same server, with
`CADSENSE_TELEMETRY_ENABLED=false` and a bootstrap envelope on stdin.

**Extension credentials** (`EnvironmentAuth.ts`, routes in `auth/extensionSessionHttp.ts`).

- The desktop's token (the bootstrap envelope's) has every scope, `extension:host` and
  `environment:admin` among them. `extension:host` is the native host's acts: giving the server a
  relay and taking it back, and issuing and revoking credentials for the extension's pages.
  `environment:admin` is what reaches past the app's projects (below).
- `POST /api/auth/extension-session` with the desktop's token issues a credential:
  `{ "token", "sessionId", "idleTimeoutMs" }`. `DELETE` on the same path with `{ "sessionId" }`
  revokes one, and answers 204 also for one that has already ended. Both need `extension:host`,
  so a request with a page's credential gets 403 on them and on the relay routes. The path and
  bodies are in `packages/contracts/src/browserExtension.ts`.
- A credential has `orchestration:read` and `orchestration:operate` and not `environment:admin`,
  so it runs the app inside the app's projects (`auth/RpcAuthorization.ts`):
  - The file RPCs (`projects.readFile`, `writeFile`, `listEntries`, `searchEntries`,
    `searchContents`, and `localCad.files.list`) take only a `cwd` that is an active project's
    root, as the project records it. A root whose real path holds the server's base dir, or sits
    inside it outside `managed-workspaces`, is refused too. So `runtime/server.json` is out of
    reach.
  - Inside a root, a path with `..`, an absolute path, or a symlink out is refused, for every
    credential: a read checks the target's real path, and a write the real path of the deepest
    part that exists (`WorkspaceFileSystem.ts`).
  - Refused outright: registering a folder (`project.create`, a `project.meta.update` that moves
    the root, over the websocket or `POST /api/orchestration/dispatch`, and
    `localCad.projects.create`), `filesystem.browse`, `shell.openInFileManager`,
    `server.getProcessDiagnostics` (it lists command lines) and `server.signalProcess`.
  - Full access: a `thread.create`, `thread.runtime-mode.set` or `thread.turn.start` (its own
    mode, or the thread its bootstrap creates) in `full-access` is refused. The server runs a turn
    in the thread's stored mode, not the mode the command names, so a `thread.turn.start`,
    `thread.approval.respond` or `thread.user-input.respond` on a thread stored in `full-access`
    (archived or not) is refused too, whatever mode it names (`makeCommandAuthorization` in
    `apps/server/src/auth/RpcAuthorization.ts`). The refusal's message
    is "Full access runs only from Cadsense desktop. Pick another mode, or send this from the
    desktop.", which the sidebar shows as it is, in the thread's error banner. The other modes
    pass. The desktop is not asked to confirm anything.
  - `server.updateSettings` is refused when it sets a provider's binary, home or launch
    arguments, the provider instances (they carry environment variables), the trace export
    URLs, or turns the agents' browser on. Other settings pass. The app shows "Do this in
    Cadsense desktop." for that refusal (`settingsSaveRefusalMessage` in
    `apps/web/src/hooks/useSettings.ts`), and drops the change.
  - A refusal is the RPC's `EnvironmentAuthorizationError` (HTTP: 403) naming
    `environment:admin`.
  - Still allowed, because the sidebar uses them: threads and turns in a project in any mode but
    Full access (the agent runs shell commands there), the project's files, the Onshape and CAD
    RPCs, provider sign-in and install, previews, keybindings, Onshape API-key connections
    (create, rename, replace keys, remove; keys are never read back), and feedback. See "Known
    limits".
- It has a session id of its own (`browser-extension-<uuid>`) and the subject
  `browser-extension`, so the server's view of who is connected (the client leases of
  `BackgroundPolicy`) tells it apart from the desktop (`desktop-local`). A websocket ticket it
  gets opens a socket for that session, not the desktop's.
- It lives in the server's memory only, so it ends with the server process: a desktop that stops
  or starts its server again leaves every credential dead. It ends when revoked, and when nothing
  used it for 10 minutes (`EXTENSION_SESSION_IDLE_MS`). A request with it is a use, and a
  websocket open with a ticket it got keeps it alive for as long as the socket is open. So an
  open sidebar keeps its credential, and one that closed loses it 10 minutes later.
- Revoking it ends its requests, its unused websocket tickets, and its open websockets, which the
  server closes.
- `/oauth/token` exchanges only the desktop's own token.

**Relays** (`OnshapeBrowserSession` in `OnshapeTransport.ts`, routes in `sessionRelayHttp.ts`).

- A host registers its relay with `PUT /api/onshape/session-relay` and the JSON body
  `{ "socketPath", "secret" }`, and removes it with `DELETE` on the same path and
  `{ "socketPath" }`. Both need the desktop's token, with the `extension:host` scope, and answer 204. A body of another shape gets 400. The path and the two body schemas are
  in `packages/contracts/src/browserExtension.ts`.
- The server keeps relays in memory only: not on disk, not in its environment, not in a log.
  A PUT on a socket it already holds replaces that relay.
- Several browsers can each run a host, so the server keeps the relays in order, the most recent
  first. A call goes to the first. If that host answers `no-tab` (only an older extension does),
  the call goes to the next. A relay whose socket cannot be reached, or which refuses the
  secret, is dropped, and the call goes to the next. The browser's own answer, whatever its
  status, is the call's answer.
- A call is never sent twice. It moves to another relay only in those cases, where it provably
  reached no tab. Once a relay took the connection, the call may have been delivered: if the
  answer then does not come (the host died, the deadline passed), the call fails and no other
  browser gets it. Each call has a connection of its own (`agent: false` in
  `OnshapeSessionRelay.ts`), so the HTTP client never sends one again on a kept connection
  either. This is what keeps a POST from running in two browsers.
- When no relay hands a call to a tab, the call fails as `OnshapeResponseError` with reason
  `no-browser-tab`: "Open the document in Onshape in this browser, then try again."
- The relay in a standalone server's bootstrap envelope is that server's first registration.
- A relayed call has the size limits and metrics of a direct call. A relayed read gets 60
  seconds instead of 15, because the answer crosses the host and a busy tab.

**One browser, one account** (`relays` and `executeOn` on `OnshapeBrowserSession`). An operation
that must stay in the browser it started in, and under the Onshape account it started as, does
not use `execute`, which lets each call find a browser.

- `relays` lists the browsers the server can reach now, the most recent first: each relay's id,
  and the Onshape user that browser reports (null when signed out or not known). It asks each
  relay (`GET /relay`). A relay that has gone is left out and dropped.
- `executeOn({ relayId, userId? }, request)` sends the call to that relay and to no other. With
  `userId`, the browser makes it only while it is signed in as that user.
- It fails with a typed error, so the caller can tell what happened:
  - `OnshapeRelayGone`, "The browser that started this went away.": the relay is not held,
    cannot be reached, refuses the server, or its socket now belongs to another host. The call
    ran nowhere. Every later call with that relay id fails the same way, so the operation ends
    and never goes on in another browser.
  - `OnshapeRelayWrongUser`: the browser is there and is signed in as another user, as none, or
    does not know. The call ran nowhere.
  - `OnshapeTransportFailure` with reason `no-browser-tab`: the browser is there and has no tab
    for the call (only an older extension says so). No other browser is asked.
  - Any other `OnshapeTransportFailure`: the call may have run, and is not sent again.
- The browser's own answer, an Onshape 401 or 403 included, comes back as a response with its status.
- This is independent of routes and connections. Nothing calls it yet:
  `OnshapeConnections.begin` still sends each call with `execute`.

**Connections.** Each call travels by the connection it names. The built-in connection
`BROWSER_SESSION_ONSHAPE_CONNECTION_ID` goes through a relay, unsigned. Every API-key connection
signs its calls and goes straight to Onshape. The built-in connection is listed only while the
server holds a relay, and it cannot be renamed, re-keyed or removed. Calls through it count on
its own row, never on a key.

**The route of an operation** (`OnshapeConnections.begin`). A catalog refresh and a CAD sync are
each one operation. Its first read goes through `begin`, which decides the route once and makes
that read on it.

- The browser first. The browser can read the document when the operation's first read answers
  through a relay. When an API key could be used instead, it must also be signed in, which
  the server asks Onshape's `sessioninfo` through the relay. That check is needed because a
  signed-out browser can list a public document and is then refused its geometry. It has 5
  seconds to answer it (`SESSION_CHECK_DEADLINE`). A browser that takes the call and never
  answers would otherwise add the relay's full minute to every operation. The background makes
  the check itself now, so a frozen Onshape tab no longer stalls it, and a signed-out browser
  answers 204, which this reads as not signed in.
- Else an API key: the connection the project saved. For a project saved on the built-in
  connection (made in the sidebar) it is the one saved connection for the project's Onshape
  host. With none or several, the operation fails and says what to do: sign in or open the
  document in the browser, add an API key, or choose a saved connection.
- `begin` returns the connection the operation runs on. `OnshapeCadRoots` and
  `OnshapeSnapshotAcquisition` pass it to every later read, and `OnshapeBulkAcquisition` picks
  its fetch profile and geometry key from it. No caller chooses a route.
- The route is fixed for the operation. A read through the built-in connection never falls back
  to a key: the browser's fetch profile reads every Part Studio, 16 at a time, and would spend
  hundreds of metered calls on a key. An operation whose route fails mid-way fails, and the next
  one decides again.
- Onshape limits each route by itself. After a 429 with Retry-After the server makes no call
  on that route until the time has passed, and the other route goes on. A limited tab counts as
  a tab that cannot read, so the operation runs on the key. A project is held back from its
  next start (`retryAt`) only for a limit on a key.
- A sync does not get stuck on the tab. A tab can pass both checks and still be refused a later
  read: its user may view a shared document and not export it. When Onshape answers a read
  through the tab with 401 or 403, the server remembers that document, in memory, for 12 hours
  or until a browser registers a relay. `begin` leaves the tab out for it while a key can be
  used instead, so the next sync runs on the key. With no key the tab is still tried, because
  its refusal is what the user must see. A 404, a 5xx, a timeout and a missing tab are not
  remembered.
- The two routes tessellate differently, so the same part has other geometry keys and other
  bytes on each. Three rules keep a change of route from looking like a change of the model.
  - A model that did not change gets no second snapshot. A sync that finds the other route
    already made a snapshot of this revision keeps it, for the one call that told the revision
    (`OnshapeBulkAcquisition`). Nothing the user sees changes but the time of the sync
    (`syncedAt` on the root, which the settings show).
  - Each route keeps its own sync checkpoint for a root. A key sync after a browser sync of an
    edit carries the unchanged parts forward from the key's last snapshot, and an export the key
    had not finished is not submitted again. This holds while the store still has that
    snapshot, which is while it is the root's current or rollback snapshot: after one sync on
    the other route, and not after two that both changed the root. Then the route syncs in
    full.
  - A snapshot's parts carry `shapeKeys`, names for the shape that do not depend on the
    tessellation: the source at its document microversion, and for a part of the root's own
    workspace its Part Studio at the studio's revision. The diff (`diffCadManifests`) uses them
    for two snapshots of different tessellations, where bytes prove nothing. So after an edit
    synced on the other route, `cad_diff` and the outdated mark on comments name the parts of
    the studios that changed, and no others. Snapshots made before the field have none, and
    such a pair reads all changed, as bytes say.
- The operation's outcome records its route (`CadOperationApiCalls.route`). The sync toast says
  "Through your browser, not metered" or "With your API key", with that key's remaining calls.
- Only `https://cad.onshape.com` goes to a relay. A document on another Onshape host uses its
  key.

**The project of an Onshape tab** (`OnshapeProjects.findForTab` and `openForTab`). Only the
server says which project an Onshape tab belongs to. A client sends the tab's address, and the
server reads its source with the identity that refuses a duplicate project
(`onshapeProjectSourceIdentity`): the Onshape host, the document, the workspace, version or
microversion, the tab, and the configuration. The saved connection is not part of it, so a
project the desktop app made with an API key is its tab's project in the sidebar too.

- `findForTab` answers with the project, or with none. It writes nothing, so the sidebar asks
  it for every tab it comes to.
- `openForTab` answers with the tab's project, and makes one on the built-in connection when
  the tab has none. Two callers at once get one project. The engine takes one command at a
  time, so the second add is refused as a duplicate source, and that caller then gets the
  first one's project, with no error.
- An address that names no one source fails with `OnshapeTabNotDocumentError`. The sidebar
  shows its message.

**Also.**

- `OnshapeConnections.readJson` refuses any POST that is not an allowed export
  (`allowedOnshapeExport`), before it chooses a transport.
- `serverOnlyEnvironment.ts` removes `CADSENSE_BOOTSTRAP_FD` from `process.env` before anything
  spawns. Nothing about a relay is in the server's environment.
- In `http.ts`, a server bound to loopback answers 421 to a request whose Host is a DNS name other
  than `localhost` (DNS rebinding). The app's HTML responses send
  `frame-ancestors 'self' chrome-extension://<this extension's ID> https://cad.onshape.com`, so only
  this extension's pages and the Onshape page may frame them.

### Web app in embed mode (`apps/web/src/embed`)

- `embedMode.ts`: `?embed=sidebar` switches the app to the sidebar layout for the frame's session.
  `?embed=off` clears it, for a full tab.
- `desktopAuth.ts` (in `environments/primary`) takes the pages' credential from the fragment,
  keeps it in the frame's session storage, and removes it from the address. The app uses it as it
  would the desktop's token. It needs no change for a credential it did not have before.
- `EmbedDesktopUpdate.tsx`, under the sidebar's tabs: "Update Cadsense desktop for every
  feature.", with "Get update" (the desktop's download page) and a dismiss, while the extension
  says the desktop lacks something. It reads `desktopUpdate` from the frame's first address when
  the sidebar's code loads, as `onshapeTabStore.ts` reads the tab, and the frame's session keeps
  it for the app's own reloads. A dismissal is kept in local storage for that desktop version
  (`desktopUpdate.logic.ts`): a newer desktop shows nothing, and another older one shows the row
  again. Only the sidebar's lazily loaded shell imports it, and the contract it reads
  (`@cadsense/contracts/desktopUpdate`) is outside the package's index, so the app's startup
  code did not grow for it.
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
  or the user pressed Review. Another configuration of a tab counts as another tab (`tabKey`),
  because the server keeps a project for each.
- `OnshapeTabBinding.tsx`: asks the server which project the tab belongs to
  (`useOnshapeTabProject`), and compares no Onshape ids of its own. For an asked-for tab with no
  project it asks the server to open one, which the server makes on the built-in
  browser-session connection. Then it runs the desktop's import step and opens the project's
  latest thread or a new one. A tab the sidebar only followed to shows "Review <tab>" in the
  import card's place, and nothing downloads until the user presses it.
- `EmbedSetup.tsx`: the import card shown in the Chat tab until the thread is open.
- `EmbedServerReport.tsx`, mounted at the app's root in both layouts when an extension page
  frames it: tells `desktop.html` that the app has connected, and when its connection has been
  gone for 10 seconds (`embedServerReport.logic.ts`). It reads the connection the app already
  keeps. It is in the desktop's startup code too, so it imports nothing heavy.
- `embedHost.ts`: messages to `desktop.html` (ready, close, open a full tab, the server
  connection). It only talks to a
  `chrome-extension://` parent.
- `apps/web/src/platform`: the extension's frame uses the browser platform. It has no native
  pickers, and `openExternal` needs a click (`openExternalNeedsUserGesture`), so sign-in shows a
  button and a copyable link.

### Desktop app (`apps/desktop/src/extension`)

- `DesktopServerRuntimeFile.ts` writes `<baseDir>/runtime/server.json` (`httpUrl`, `token`, `pid`,
  mode 0600) while the primary server is ready, and removes it when the server stops. Like host
  registration, it runs only with `CADSENSE_REGISTER_EXTENSION_HOST=1` (`extensionCompanion.ts`),
  so a desktop user without the extension never has the token on disk. The host reads it.
- `NativeHostRegistration.ts` writes a launcher and host manifest for Chrome, Edge and Chromium. It
  runs only when `CADSENSE_REGISTER_EXTENSION_HOST=1` is set. It leaves a manifest alone when that
  manifest names another launcher that still exists.
- A packaged app ships the host as one self-contained script. `vp pack` in this package
  (`pnpm build:host`) bundles `host/host.ts` and everything it imports into
  `dist-host/extension-host.mjs`, with no `node_modules` lookup at run time. The desktop build
  depends on that task, and `scripts/build-desktop-artifact.ts` puts the file in the app's
  resources as `native-host/extension-host.mjs` on macOS, Windows and Linux
  (`BROWSER_EXTENSION_HOST_BUNDLE` in contracts). The bundle has no standalone mode: the
  desktop's launcher always names a runtime file, and with `__CADSENSE_HOST_E2E_HOOKS__` off the
  host ignores `CADSENSE_POC_HOME` and the bundler leaves the server start (`backend.ts`) and
  `icacls` out. `host/bundle.test.ts` checks that.
- At registration a packaged app copies that script into `<stateDir>/native-host`, beside the
  launcher, and the launcher runs it with the app's own executable as Node
  (`ELECTRON_RUN_AS_NODE=1`), as the app runs its server. The copy is there because an
  AppImage's resources exist only while it is mounted. An AppImage's launcher starts the
  AppImage file (`APPIMAGE`). Its `AppRun` puts `--no-sandbox` before the arguments on a system
  without user namespaces, and Node refuses that flag, so the launcher passes `--no-sandbox`
  after the script, where `AppRun` sees it and adds none. A development app runs `host/host.ts`
  from its checkout with the first `node` on the PATH.
- A browser starts the launcher with arguments of its own and an environment the app does not
  control. The launcher sets `ELECTRON_RUN_AS_NODE=1`, clears `NODE_OPTIONS` and every
  development and end-to-end variable the host knows
  (`BROWSER_EXTENSION_HOST_DEVELOPMENT_VARIABLES`), and passes the
  host `--runtime-file` with this app's own `runtime/server.json` and `--desktop-version` with
  its version (`BROWSER_EXTENSION_HOST_FLAGS`). A development app keeps its data in a folder of
  its checkout, which the host could not guess. Every word is quoted for sh or for cmd.exe
  (`@cadsense/shared/launcherQuoting`). A path cmd.exe cannot quote registers nothing. No window
  or dock icon opens: Electron as Node starts no app.
- `apps/desktop/scripts/cad-packaged-smoke.mjs` checks the packaged host on each system in CI
  (`extension-host-smoke.mjs`): a launch with the switch on, `server.json` and the manifest
  written, and the launcher started as a browser starts it, which must answer `open_backend`
  with the running server.
- The web app hides its extension entries in settings and onboarding while
  `BROWSER_EXTENSION_OFFERED` (`apps/web/src/browserExtension.ts`) is false. It is false until a
  store listing exists.

## Contracts

Each channel has one file that owns its shapes. A message is decoded once, where it arrives.

- **Native messaging (background and host).** `src/protocol.ts` (`ExtensionMessage`,
  `HostMessage`). The host and the background decode with Effect schemas. A call's `id` is a
  string, `<relay id>:<count>`, the same on every hop. Beside a call and its answer in pieces
  there are `onshape_cancel` (host to background: stop this call) and `onshape_user`
  (background to host: who the browser is signed in as). An answer with status 0 says in
  `refused` when the browser did not make the call: `wrong-user`, or `no-tab` from an extension
  older than this one.
- **No message changed when the background took the calls over from the tabs.** The host sends
  the same `onshape_request` and `onshape_cancel`, and gets the same answers. The background
  simply never says `no-tab`. So the handshake has no new capability for it: a host of either
  kind works with an extension of either kind, and the host still reads `no-tab` from an older
  extension.
- **The handshake.** The same file. The extension comes from the Chrome Web Store and the host
  from the desktop's updater, so they are often of different releases. The background's first
  message on each port is `hello`, and the host answers with its own before anything else. Each
  says `protocol` (`PROTOCOL_VERSION`, 1 is the first with the handshake), `oldestPeerProtocol`
  (the oldest of the other side it works with), `minPeerVersion` (the release of the other side
  with that protocol, for a card), `capabilities`, and its `version`. The capabilities are
  `onshape-call-binding`, `onshape-cancel` and `page-credential`. A name a side does not know is
  ignored.
- **`negotiate(extension, host)`** decides, on both sides, from what each said, null for one
  that said none. The desktop's card comes first, because without the desktop nothing runs:
  - "update the desktop": the host said no `hello`, or its protocol is older than the
    extension's `oldestPeerProtocol`, or it lacks `page-credential`.
  - "update the extension": the extension said no `hello`, or its protocol is older than the
    host's `oldestPeerProtocol`, or it lacks `page-credential`.
  - Otherwise compatible: `on` is what both can do, `desktopLacks` what only the extension can
    do (the sidebar's update row), `extensionLacks` what only the host can do.
  - A side newer than the other (a higher protocol) is judged by its protocol only: it is not
    found lacking `page-credential`, and nothing is reported as what it lacks, because its
    capabilities may have names or a shape the older side cannot read. What is on is still only
    what both list.
    `src/protocol.test.ts` holds it to a table.
- **Each side reads the other's `hello` leniently first** (`readHello`): the protocol number,
  which every release keeps, and of the rest what it can read. A newer side that changed a
  field's type is then judged by its protocol, not taken for one from before the handshake.
- **The versions the cards name.** `MIN_DESKTOP_VERSION` and `MIN_EXTENSION_VERSION` in
  `src/protocol.ts`. Null means the side's own release, because the desktop and the extension
  ship from one release at one version, and protocol 1 first ships in this release. They must be
  set to that release's version once it is out, or a later release names itself as the minimum.
- **An old host is found without a timer.** A host from before the handshake cannot read
  `hello`, logs it, and answers `open_backend` as it always did. An answer before any `hello` is
  how the background knows it.
- **Content script to background.** One message, the string `onshape_tab_opened`
  (`src/content-messages.ts`), accepted only from the Onshape origin. The content script opens
  no port.
- **Sidebar messages (Onshape page, `desktop.html`, app).** `SidebarEmbedMessage` in
  `packages/contracts/src/browserExtension.ts`. The app decodes with the Schema. `content.ts` and
  `desktop.ts` use `decodeSidebarEmbedMessage` from `sidebarEmbed.ts`, which tests hold to the
  same answers.
- **Sidebar and full-tab addresses, and the token fragment.**
  `packages/contracts/src/sidebarEmbed.ts` (`sidebarEmbedSearch`, `fullTabSearch`,
  `embeddedAppUrl`, `readEmbedSearch`, `takeEmbedToken`). A desktop older than the extension, and
  where to get Cadsense desktop: `packages/contracts/src/desktopUpdate.ts` (`withDesktopUpdate`,
  `readDesktopUpdate`, `CADSENSE_DESKTOP_DOWNLOAD_URL`).
- **Onshape addresses and the allowed-call rule.** `packages/contracts/src/onshapeUrls.ts`. The
  server, the host, the background, the content script and the web app all read Onshape
  addresses through it.
- **Desktop and host.** `packages/contracts/src/browserExtension.ts` (`server.json` shape, host
  name, extension ID, the launcher's flags `BROWSER_EXTENSION_HOST_FLAGS`, and where the bundled
  host ships, `BROWSER_EXTENSION_HOST_BUNDLE`). The desktop writes `server.json` and the launcher,
  and the host reads them.
- **Host and server.** The same file: `BROWSER_EXTENSION_SESSION_PATH` with the pages'
  credential (`BrowserExtensionSessionGrant`, `BrowserExtensionSessionRevocation`), the scope it
  needs (`AuthExtensionHostScope` in `auth.ts`), and `ONSHAPE_SESSION_RELAY_PATH` and the bodies
  of its PUT and DELETE (`OnshapeSessionRelayRegistration`, `OnshapeSessionRelayRemoval`). In
  standalone mode
  the relay goes in the bootstrap envelope instead (`desktopBootstrap.ts`). On the relay's own
  socket: `ONSHAPE_RELAY_STATUS_PATH` with `OnshapeSessionRelayStatus`, and the two headers
  that tie a call to a relay and a user (`ONSHAPE_RELAY_ID_HEADER`,
  `ONSHAPE_RELAY_USER_HEADER`). The secret and verdict headers are spelled out on each side,
  in `OnshapeSessionRelay.ts` and `host/relay.ts`.

`onshapeUrls.ts` has no runtime imports, and `sidebarEmbed.ts` imports only it, so the content
script can bundle both into the Onshape page without Effect. `HOST_NAME` in `src/protocol.ts` must
equal `BROWSER_EXTENSION_NATIVE_HOST_NAME` in contracts.

## Security model

- **The relay passes only reads and one kind of export.** `allowedOnshapeCall` allows a GET with no
  body under `https://cad.onshape.com/api/v17/`, and a POST that starts a 3MF translation of an
  assembly or part studio with `storeInDocument: false` and `notifyUser: false`. It parses the
  address first, so `/api/../signout` and encoded `..` are refused. The server checks exports, the
  host checks every call, and the background checks again where the call runs.
- **The extension may reach cad.onshape.com and its cookies, and nothing else.** It asks for
  `host_permissions: ["https://cad.onshape.com/*"]`, which the content script's match already
  showed the user, and `cookies`, which Chrome lets it use only on that host. It reads one
  cookie, `XSRF-TOKEN`, for the POST. Its `fetch` carries the browser's Onshape session, so it
  can do what an Onshape page can. `allowedOnshapeCall` is what keeps it to reads and the one
  export.
- **The pages' credential runs the app inside its projects.** It lacks `environment:admin`, so
  the server refuses it file RPCs outside a registered project's root (and any root that holds
  the server's base dir), registering a folder as a project, folder browsing, the file manager,
  process command lines and signals, threads and turns in Full access, and the settings that
  decide what the server launches or where it sends traces (see "Server"). The file RPCs cannot
  reach `runtime/server.json`, so the credential does not lead to the desktop's token that way.
  Changing a project's folder and provider setup stay in the desktop.
  `apps/server/src/auth/extensionSessionScope.test.ts` checks this through a real server.
- **It still drives agents.** Starting a thread and a turn in a project is what the sidebar is
  for, and an agent runs shell commands as the user. Full access is refused, but a turn in
  another mode that the user or an automatic reviewer approves can still read any file the user
  can, `runtime/server.json` included. So script that holds the credential can still reach the
  user's authority through an agent, more slowly and visibly in the thread. See "Known limits".
- **The desktop's long-lived token never sits in the browser.** The host reads it from
  `server.json` and uses it only to prove the server, give it the relay, and issue and revoke the
  pages' credentials. No message to the browser and no address of a page holds it. The
  end-to-end run checks every message the host sent the browser and every request of its pages
  for it.
- **The pages' credential can be revoked, ends when idle, and is told apart from the desktop.**
  The host revokes what it issued when the browser closes. The server ends a credential
  unused for 10 minutes, and every credential when it stops. It has a session of its own in the
  server's view of who is connected. The relay and credential routes refuse it. With the file
  RPCs held to projects, that refusal holds unless an agent turn reads the token for the page.
- **Only the extension's pages get their credential.** The background answers `open_backend`
  only to the extension's own origin. The credential reaches the app in the URL fragment, which
  never goes to the server or its logs, and the app removes it from the address. Script in the
  Onshape page never sees it.
- **Only the host's calls run, and only the background makes them.** No page and no content
  script can ask the background to make an Onshape call: calls come only from the native port.
  The one message the background takes from an Onshape page, `onshape_tab_opened`, starts the
  host and carries nothing.
- **A loopback server answers only loopback names.** The Host check stops a DNS-rebinding page.
- **The relay answers only the server the host gave its secret to.** Its socket's path is easy to
  find in the temp folder, so the path protects nothing. Each call must carry the secret the host
  made. The host keeps the secret in memory. In attach mode it sends it in the body of the PUT,
  to a server on `127.0.0.1` that has just passed `provesToken`. In standalone mode it sends it
  on the server's stdin, a pipe. The secret is never in an environment (any process of the same
  user can read `/proc/<pid>/environ`), on a command line, or in a file, and the server keeps it
  in memory only. A call without it never reaches the browser.
- **A relay needs the desktop's token.** The relay routes need it, with `extension:host`.
  Without that, any local program that knows nothing could point the server's Onshape calls at a
  socket of its own. Whatever can read the token can register one: a program that runs as the
  user (next item), or an agent turn that reads the runtime file.
- **This does not stop a program that runs as the user.** Such a program can still read the
  browser profile, with its Onshape cookies. It can read the server's token in the desktop's
  `runtime/server.json` (or a standalone host's `<home>/app/extension-host.lock`) and ask the
  server to import any document the user can open, or register a relay of its own. It can edit
  the host's launcher. The secret closes the relay socket, not those.
- **The end-to-end run's secret is not secret.** `scripts/e2e-desktop.ts` sets the host's
  `CADSENSE_POC_E2E_RELAY_SECRET` in the launcher it writes, so it can call the relay as the server
  does. That puts the secret in a file and in the host's environment. A real launcher never sets
  it. The end-to-end variables (this one, `CADSENSE_POC_E2E_WIRE_LOG` and
  `CADSENSE_POC_E2E_HOST_HELLO`) work only in a host run from source: the bundle the desktop
  ships is built with them off (`__CADSENSE_HOST_E2E_HOOKS__` in `vite.config.ts`), and the
  desktop's launcher unsets them.
- **The host trusts a server only after a token proof.** In attach mode it uses the runtime
  file's server, and gives it the relay's secret, only after `provesToken`. In standalone mode
  it never sends the token to a port until the server it started has reported that port, and it
  reuses another host's server only after `provesToken`.
- **Only the user can read the token and the logs.** The desktop writes `server.json` with mode
  0600 in a 0700 folder, and an attached host writes `extension-host.log` (which names
  documents) there with mode 0600. A standalone host sets `<home>` and `<home>/app` to 0700, and
  the lock (which holds the token) and `host.log` to 0600. Windows ignores modes, so when a
  standalone host creates `<home>` it runs `icacls` to give the user alone full control. A folder
  that already existed keeps its access list.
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

### Both, and the desktop is closed

The toolbar page and the sidebar show "Cadsense desktop isn't running". The user opens Cadsense
and presses Try again. Nothing starts the desktop app for them.

### Both

The extension shows the desktop app's own server. A project, thread or review comment made in one
shows in the other, because there is one database.

- A project made in the sidebar is saved on the built-in connection. In the desktop app it syncs
  through the browser while a browser with the extension runs, with or without the document
  open. Without one it syncs with the saved API-key connection for its Onshape host, when there
  is exactly one.
- A project made in the desktop app with an API key syncs through the browser when the browser
  is signed in to Onshape and can read its document, and spends nothing of the key's yearly
  allowance. Otherwise it uses its key, as before.
- The desktop closing, or restarting its server, sends an open extension page to the card or to
  the new server.
- The browser is that route from the moment it starts. The user does not have to open an
  Onshape tab, press the Cadsense button or open the toolbar page: the browser starts the host,
  and the host gives the desktop's server its relay, also a desktop that starts later.

On the first open of an Onshape document:

1. The user presses the Cadsense button on a part studio or assembly tab. The sidebar slides in
   with a loading mark.
2. `desktop.html` asks the background for the server. The host finds the desktop's, proves it,
   and gives it this browser's relay.
3. The app loads in the sidebar layout, bound to the tab. It asks the server for the tab's
   project. When the tab has none, the server makes one on the built-in browser-session
   connection, named after the tab.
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
  browser can read a shared document, but the download fails with a "Sign in to Onshape" link
  and a Try again button. The user signs in to Onshape in that browser, then tries again. The card's
  Onshape session step updates when the user comes back to the page.
- The AI reviewer signs in with "Sign in to Claude" or "Sign in to Codex" in the import card. The
  frame cannot open a page by itself, so it shows a button that opens the sign-in page in a browser
  tab, and "Copy link". A device-code sign-in also shows the code with "Copy code".

The gear in the sidebar header opens the app's settings over the sidebar. "Open in a full tab"
opens the same thread in the desktop layout in a new tab. The close button hides the sidebar and
brings back the Cadsense button.

### Not built yet

- Turning the desktop's side on by default. The runtime file and host registration still need
  `CADSENSE_REGISTER_EXTENSION_HOST=1`.
- Starting the desktop app from the extension. With the desktop closed, the card asks the user
  to open it.
- The store listing and the upload to it. Releases already build, verify and keep the store zip
  (see "Package a release" in the README), but nothing sends it to the store, and
  `BROWSER_EXTENSION_INSTALL_URL` is a placeholder.

## Known limits

- Windows has had one hand run in a scratch setup, of standalone mode. Attach mode has not run
  on Windows. The end-to-end runs are Linux only.
- The host and the desktop app must run on the same side of WSL. The host checks the runtime
  file's `pid` and its `127.0.0.1` address in its own system, so a host in WSL does not find a
  desktop app on Windows.
- The real desktop app (Electron) has not run against the extension here. `scripts/e2e-attach.ts`
  stands in for it: it starts the server with the desktop's bootstrap envelope and writes the
  runtime file as the desktop does.
- On Windows a standalone host's server stop is a hard kill, so its orderly shutdown, which stops
  its agents, does not run.
- Only `https://cad.onshape.com` works. The content script, the relay rule and the built-in
  connection are all fixed to that origin, so enterprise Onshape hosts are unsupported in the
  browser. A project on such a host syncs with its API key.
- The end-to-end runs use a fresh, signed-out profile. Signed-in Onshape import and review, and
  private documents, are not covered. Nor is a sync that falls back from the browser to an API
  key against Onshape itself: tests cover that decision with a stand-in for Onshape.
- A change of route costs a full import in one case only (see "The route of an operation"). A
  model that did not change keeps the snapshot the other route made, for one call. A model that
  changed carries its unchanged parts forward from this route's own last snapshot. That snapshot
  is gone once two syncs on the other route have both changed the root, because the store keeps
  a root's current and rollback snapshots. Then the route reads all its geometry again, under
  its own fetch profile.
- The sidebar knows the configuration a tab was opened in, and not one the user picks later.
  Onshape keeps a tab's configuration out of its address, and a change in its Configurations
  panel reaches a Part Studio only over Onshape's own websocket, which a content script cannot
  read. After such a change the sidebar stays on the project of the configuration the tab was
  opened in. The sidebar's header names the tab, and not its configuration.
- With several browsers, a call goes to the one whose host registered last, and that browser
  answers it, whatever it is signed in as. When Onshape refuses it, such as in a signed-out
  browser, that is the answer, and no other browser is asked. Only an older extension's browser,
  with no Onshape tab for the call, passes it on (`no-tab`).
- XSRF. A POST carries `X-XSRF-TOKEN` from the `XSRF-TOKEN` cookie, as Onshape's own client
  does on each POST (its bundle reads the names from `/api/clientinfo/xsrf`, which answers
  `X-XSRF-TOKEN` and `XSRF-TOKEN`). A signed-out browser has no such cookie, and Onshape answers
  the POST 401 with or without the header, so the end-to-end runs cannot show whether Onshape
  needs the header from a signed-in browser, or takes the extension's origin on a POST. A
  signed-in 3MF export through the browser has not run.
- Who is signed in is asked when the worker starts, when a call names a user, and after a call
  Onshape refused (401 or 403). A sign-in or sign-out in between is not seen until one of those,
  so the user the host reports (`GET /relay`) can be out of date. A call that names a user still
  looks again before it is refused.
- No operation is tied to one browser and one account yet. The server can do it (`relays`,
  `executeOn`), and `OnshapeConnections.begin` does not use it: each call of a sync still finds
  a browser by itself. Until it does, a sync that starts in one browser can go on in another.
- The signed-in user's id has only been seen in Onshape's API description (the `id` of
  `BTUserOAuth2SummaryInfo`), not in a live answer: the end-to-end runs are signed out. They
  show that a signed-out browser refuses a call that names a user, not that a signed-in one
  makes it.
- A call that names its user can still run as another: the background asks Onshape who is
  signed in and then makes the call, and the person can change accounts in between. For a read,
  an answer up to 30 seconds old also counts.
- A call the server gave up on may still have run. The server stops waiting and the
  background's `fetch` is aborted, and Onshape may have done the work by then. The server never
  sends such a call again, so a caller that must know has to ask Onshape what happened.
- A host that is killed leaves its relay at the server until a call finds its socket gone. The
  background starts a new host a second later, and that host's relay is tried first.
- The background has run in the headless Chromium of the end-to-end runs and, as a separate
  test extension, in a signed-in Helium. Headless Chromium keeps a visible page running through
  CDP's freeze, so the end-to-end run also pauses the Onshape page's script to stand in for a
  frozen tab.
- A page whose server went away starts over, and loses its place in the app. So does a page whose
  server the desktop started again in the same place: the new server process knows none of the
  pages' credentials. The app's first reconnect is refused (401), it tells the page the server is
  lost 10 seconds after the drop, and the page gets a new credential.
- A host from before the handshake still sends the desktop's token to the background, which
  drops it and shows the update card. Such a host shipped in no packaged build, so only a
  development install can have one.
- The sidebar's update row keeps its dismissal in the local storage of the server's origin. The
  desktop's server is on port 3773 unless that port is taken. On another port the row shows
  again.
- The pages' credential still starts agent turns, which run shell commands as the user, in every
  mode but Full access. The desktop does not confirm them. An agent whose command the user or an
  automatic reviewer approves can read `runtime/server.json` and so the desktop's token. The
  other allowed acts that matter: provider install and sign-in run the vendor's fixed commands,
  and an Onshape API-key connection can be created or have its keys replaced (never read), so
  script in a page could point a project at another account's key.
- A thread the desktop set to Full access runs no turn from the sidebar, and the sidebar cannot
  answer its agent's approvals or questions. The server checks the thread's stored mode, so the
  user must pick another mode first. The check reads the thread before the engine queues the
  command, so a Full access the desktop sets in that gap still lets that one command through.
- The settings the page may not change are refused by key. The settings screen, which the
  sidebar can open, sends a provider's whole entry when it resets or adds one, so those fail
  from the sidebar with "Do this in Cadsense desktop." and work in the desktop. Changing a
  project's folder is refused too. The app has no control that sends it, so nothing shows.
- The root check and the file RPC run one after the other, and a write checks real paths before
  it writes. A folder swapped for a symlink in between can still lead out. That needs a program
  that runs as the user, which can read the token anyway.
- Onshape's API terms do not clearly allow automated calls through a browser session. Check them
  before shipping this.
