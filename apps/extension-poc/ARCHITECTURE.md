# Extension architecture: one server, one UI

The browser extension is a client of the same Cadsense server and web app as the desktop app. It
keeps only what needs a browser: the Onshape button, the sidebar frame, and reading Onshape
through the tab's signed-in session.

The design follows deep modules (Ousterhout, as Matt Pocock applies it to AI-assisted code): a lot
of behaviour behind a small interface, at a seam where something really varies, tested through
that interface. Terms below: a module's interface is everything a caller must know; a seam is
where that interface lives; an adapter fills a seam. One adapter is a hypothetical seam, two are a
real one.

## Modules

| Module                                                                  | Interface                                                                        | What it hides                                                                                                  | Callers                                               |
| ----------------------------------------------------------------------- | -------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| Cadsense server (`apps/server`)                                         | The RPC contracts in `packages/contracts`                                        | Agent providers (Claude, Codex), threads in SQLite, CAD import and rendering, comments, Onshape sync           | Desktop web app, extension (through the same web app) |
| `OnshapeTransport` (`apps/server/src/onshape`)                          | `execute(request)`                                                               | Size limits, timeouts, metrics, and which way a request travels                                                | `OnshapeConnections`                                  |
| Primary credential (`apps/web/src/environments/primary/desktopAuth.ts`) | `readDesktopPrimaryBearerToken()`                                                | Where the server's token comes from                                                                            | The web app's connection layer                        |
| Backend launcher (`apps/extension-poc/host/backend.ts`)                 | `startBackend({ baseDir, sessionSocket, log })` gives `{ httpUrl, token, stop }` | Free port, random token, the bootstrap envelope on stdin, readiness, the Onshape relay, stopping with the host | The native host                                       |
| Extension pages                                                         | `desktop.html`, the Onshape sidebar                                              | Framing the web app with the token, and relaying Onshape calls from the tab                                    | The user                                              |

## Seams and their adapters

- **`OnshapeTransport`**: an API-key adapter goes straight to Onshape (the desktop). A
  browser-session adapter sends each call through a relay socket to a tab signed in to Onshape
  (the extension). Tests provide in-memory adapters. CADSENSE_ONSHAPE_SESSION_SOCKET selects
  the browser-session adapter for the whole process.
- **Primary credential**: the Electron bridge (the desktop), or `#cadsense-token=` in the URL
  fragment (the extension frames the app with it). A fragment never reaches the server or its logs.

Removed: the `fetch` preload that patched `globalThis` inside the server. It was a seam in the
wrong place, invisible to the server's own tests.

## Shared packages

The two apps live side by side and share code through workspace packages, not through one app
importing another's source.

| Package                                                               | Holds                                                                                                                                                                     | Used by                                         |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------- |
| `@cadsense/cad-viewer`                                                | The 3D renderer (`CadSceneRenderer`), scene model, comment geometry and focus, thumbnails. No React.                                                                      | Web app's CAD panel, extension's pop-out        |
| `@cadsense/ui`                                                        | The UI kit (buttons, dialogs, menus, inputs and so on), `cn`, the icon set, and `theme.css`: fonts, color tokens, Tailwind theme mapping and the kit's surface utilities. | Web app. Ready for the extension's React pages. |
| `@cadsense/contracts`, `@cadsense/shared`, `@cadsense/client-runtime` | Schemas, shared logic, and the client's connection and state.                                                                                                             | Both, and the server                            |

Still in `apps/web`, and the next candidates: the chat (`components/chat`, `ChatView.tsx`,
`ChatMarkdown.tsx`), the composer, the model picker and the CAD panel's React components. They
depend on the web app's state modules, so they move when the sidebar is rebuilt on them (step 3).
`toast` and `sidebar` stay in `apps/web/src/components/ui`: they depend on app state.

## Status

1. Done. Browser-session `OnshapeTransport` adapter. The extension's Onshape flow runs on it
   (`scripts/e2e.ts --onshape-url`: the calls go through the tab).
2. Done. Backend launcher, token in the fragment, and `desktop.html`, which the toolbar button
   opens: the desktop app in a tab, on the real server. `scripts/e2e-desktop.ts` adds a STEP file
   as a model through setup, picks a model, and checks the server's agent answers.
3. Done, except a signed-in run. The Onshape page's sidebar frames the web app's sidebar layout
   (`apps/web/src/embed`, `?embed=sidebar&onshape=<tab url>`), bound to the tab's document. The
   server has a built-in keyless connection for this (`BROWSER_SESSION_ONSHAPE_CONNECTION_ID`),
   created at startup when it reads Onshape through the relay. `OnshapeTabBinding` finds or
   creates the document's project on it, runs the desktop's import step, then opens a thread.
   `scripts/e2e-desktop.ts --onshape-url` checks this on a public document. Its browser is signed
   out, so it ends at the import step asking to sign in. A signed-in import and review has not
   been run. `scripts/e2e.ts --onshape-url` tested the old sidebar and no longer applies.
4. Then. Bring the old sidebar's chat design into the web app's chat (live header, tool stack,
   steer, paced text), and delete the extension's own UI and agent runner: `review-ui.ts`,
   `session-state.ts`, `model-picker.ts`, `comments-dock.ts`, `scene-view.ts`, most of
   `cadsense.css`, and the agent half of `host/host.ts`.

Until step 3 the extension runs both: the sidebar on the `cadsense mcp` child and the old UI, and
the toolbar tab on the real server. They keep separate data (`home/` and `home/app/`).
