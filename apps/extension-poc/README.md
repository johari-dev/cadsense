# Extension PoC (prototype, throwaway)

Not product code. It answers one question:

> Can a browser extension sit inside Onshape, run the user's local Claude Code CLI, and have that
> agent review the open tab with the real Cadsense tools, using the Onshape session already in the
> browser instead of an API key?

**Verdict: yes.** In Helium on Windows, signed in to Onshape, the agent reviewed a public assembly
from a panel inside the Onshape tab and published a comment. Every Onshape call went through the
tab's session, with no API key. See [what the runs proved](#what-the-runs-proved) and
[what they did not](#not-proven).

## How it works

```
cad.onshape.com tab                              pop-out tab
  content.js: the Cadsense button,                 app.html: the desktop app's main page
    and Onshape API calls with the page's session        |
  panel.html: the sidebar, docked in the page            |
        |                 |                              |
        +--- view port ---+------- background.js --------+
              tab port ---+   (service worker: owns the session)
                                      |
                              native messaging
                                      |
                              host/host.ts  -- spawns -->  claude -p (built-in tools off)
                                      |                         |
                              `cadsense mcp` child  <-- MCP over host/mcp-relay.ts
                              (the real backend, Onshape calls relayed through the tab)
```

1. On an Onshape assembly or part studio tab, the content script adds a Cadsense button at the top
   right, under Onshape's top bar. It opens the sidebar, `panel.html`, at the right edge, and
   squeezes the Onshape page into the space beside it instead of covering it: a transform on
   `<body>` makes Onshape's fixed layout boxes fit the narrower body, and Onshape resizes its 3D
   view on the resize event that follows.
2. The background service worker owns the one review session. It holds the native host connection
   and the session state. The sidebar and the pop-out tab are views: each gets a snapshot when it
   connects and then the same events, so both show the same review, live.
3. Chrome starts the host when the background connects, and pipes JSON messages over its stdin and
   stdout. No port is open.
4. A prompt from the sidebar reviews the tab it sits in. The host runs
   `claude -p --output-format stream-json` with every built-in tool off and one MCP server, `cad`.
5. That MCP server is the host. It passes the traffic to a `cadsense mcp` child, which downloads
   the tab from Onshape and renders it in headless Chromium.
6. The child has no Onshape API key. The host starts it with CADSENSE_ONSHAPE_SESSION_SOCKET, so
   the server's `OnshapeTransport` uses its browser-session adapter: each Onshape call goes to the
   host, then to the background, then to the content script of the tab under review. The content
   script makes the call from the Onshape page, where it carries the user's signed-in session.
7. The host reads each tool answer on its way back to Claude. It sends every picture the agent
   gets and, after each publication, the comments with the picture that verified each one. It
   also keeps a list of the reviews it has run, which the pop-out tab shows as Models.

The two pages copy the desktop app's look. `src/cadsense.css` repeats the theme colors from
`apps/web/src/index.css` and loads the same two fonts, Inter and JetBrains Mono. `src/icons.ts`
takes its icons from Material Symbols Rounded at weight 700, the set and the glyphs the desktop app
uses, plus the app's Claude mark. The Cadsense logo in `public/icons/` is resized from
`assets/cadsense/logo-1024.png`, and `public/onshape.svg` is the app's Onshape mark.
`src/review-ui.ts` draws the conversation, the comment card and the composer for both pages, and
the start of a conversation with the desktop app's three starting tasks. The pop-out shows them
centered under the model's name, as the desktop does. The sidebar shows them as one list just
above the composer, each with a line on what it does, and no picture or name: the model is on
screen in Onshape beside it.

The host saves every review's conversation. While a run is in progress it records what it sends
the page: the prompt, the agent's text and steps, Onshape calls, pictures and comment
publications. When the run ends it appends them to `extension-history/<review id>/` in the data
directory, pictures as files. Opening an earlier review sends that history back, and the
background rebuilds the conversation with the same `applyEvent` the live session runs, so an
earlier review reads as it did live. A review that ran before this was added shows its comments
only.

The composer has the desktop app's model picker (`src/model-picker.ts`): the trigger shows the
model and its reasoning level, and the panel has Favorites and Claude tabs, search, starred rows,
older models folded under "More models", and option rows such as Reasoning level and Context
Window. `src/models.ts` reads the models, options and defaults from the desktop app's
`apps/server/src/provider/model-manifest.json`, and turns a pick into Claude Code flags the same
way the desktop's Claude adapter does: `--model` with the context-window suffix, `--effort`
through the profile's effort map, an `Ultrathink:` prompt prefix, and fast mode as a setting. The
host checks every pick against the manifest, so a page cannot pass other flags. Ultracode is left
out, because its orchestration needs tools the host turns off. The pick and the starred models
live in the extension's localStorage, shared by the sidebar and the pop-out tab.

`node scripts/ui-shot.ts --label <name>` screenshots both pages with a fixed review, with no
extension, host or agent, so a change to the look can be compared with the desktop app's
screenshot at the same 1440 x 900. `--onshape <tab url>` adds the button and the sidebar inside a
real Onshape page. Pictures go to `.cadsense/ui-hillclimb/<name>/`.

- **Sidebar (`panel.html`).** The desktop chat column: the conversation, with the agent's pictures
  and its comment cards in the stream, and the composer.
- **Pop-out tab (`app.html`).** The desktop main page: the models with their reviews under them,
  the same conversation, and a right panel with the review's model in 3D, the agent's pictures in
  a strip under it, and the comment list. An earlier review opens read-only with its comments.

The 3D view (`src/scene-view.ts`) runs the desktop app's own renderer,
`packages/cad-viewer/src/CadSceneRenderer.ts`, which the pop-out bundles. You can orbit, pan and zoom,
each comment location has a numbered pin, and Fit frames the whole model. Selecting a comment
frames its locations, and clicking a pin replays the view the agent captured that location in, as
the desktop's comments card does. The host reads the scene from `cadsense mcp`'s data directory:
the review's current scene from the server's database (read-only), its manifest, each comment's
locations from the report, and the captured views. It sends the document, then each model file
when the renderer asks for it, in pieces under the 1 MB message limit. It only reads model files
by their SHA-256 and only for reviews it ran.

`src/session-state.ts` holds the session's state and the one function that changes it, which the
background and both pages run. `src/protocol.ts` holds every message to and from the host, as
Effect schemas both sides decode.

`viewer.html` is the earlier, smaller flow, kept for comparison: a three.js viewer in the extension
that the agent drives with four toy tools the page runs itself. It keeps its own host connection.

## Run it

```sh
pnpm --filter @cadsense/extension-poc build
pnpm --filter @cadsense/web build   # `cadsense mcp` renders with the web build
cd apps/extension-poc
```

- `node scripts/e2e.ts --onshape-url <tab url>` runs the real flow on an Onshape tab, read through
  the browser session. The script's fresh profile is signed out, so the run ends at Onshape's 401.
- `ONSHAPE_CREDENTIAL_FILE=key.json node scripts/e2e.ts --onshape-url <tab url>` does the same with
  an API key in place of the session, and completes without sign-in.
- `node scripts/e2e.ts --file part.step` runs the same panel and review path on a local STEP file,
  with no Onshape.
- `node scripts/e2e.ts --file model.stp --then-replace-file changed.stp` tests a return visit to a
  changed model. After the first review it swaps the file and asks what changed.
  `node scripts/moved-nuts-step.ts changed.stp` writes a changed copy of the sample assembly.
- `node scripts/e2e.ts` runs the viewer flow with the toy tools.
- `--pick "Claude Opus 5.5" --effort Low` picks a model and reasoning level in the composer's
  picker before the first prompt, and checks that Claude Code ran that model.

`key.json` holds `accessKeyId` and `secretKey` for a key with read access from
<https://dev-portal.onshape.com/keys>. A first import of an assembly costs about 13 of the
account's yearly Onshape API calls. Onshape's API limits page says calls made with a browser session
do not count toward that limit. Its API terms do not clearly allow automated calls through a
browser session, so check them before building a product on this.

Each run starts headless Chromium with the extension, registers the host for that throwaway
profile, and writes `.cadsense/e2e/<timestamp>/`: `page.png`, `popout.png` (the pop-out tab, opened
after the review), each `capture-N.png` the agent took, `log.json`, `summary.json` with the checks,
and `home/`, the `cadsense mcp` data directory with its own report. A review of the 7-part sample spends about 25 cents of the signed-in Claude plan.

Pass `--prompt` more than once to send follow-up turns in the same conversation, and `--video` to
also record the page to `demo.webm`.

To use it by hand on Windows in Chrome or a Chromium-branded browser such as Helium, with the host
in WSL:

```sh
pnpm --filter @cadsense/extension-poc install-host --windows
```

That writes `host.bat`, the host manifest and a copy of the extension to
`%LOCALAPPDATA%\CadsenseExtensionPoc`, and adds two HKCU registry values (the removal commands are
at the top of `scripts/install-host.ts`). Then load the `extension` folder there at
`chrome://extensions` with Developer mode on, open an Onshape tab while signed in, and press the
Cadsense button. If the panel says the host exited, run `host.bat` in a terminal to see why.

The host runs `claude` with no shell profile and none of the caller's environment, so plain
`claude` must be able to sign in for the WSL user. Where it only signs in through `ANTHROPIC_*`
variables, run `node scripts/lend-claude-env.ts` in a shell that has them and leave it running.
It serves them to the host on a unix socket only that user can open, and writes nothing to disk.

`scripts/capture-window.ps1` records a run in a real browser as a time-lapse, one window only.

`node scripts/demo-video.ts --label <name> --scenes <scene,…>` records a demo of the extension in
headless Chromium with a drawn cursor, to `.cadsense/demos/<name>/demo.mp4` and `demo.mov`. Each
scene's video starts after its page has loaded. The script lists its scenes.

Two scripts test a host or server change against a signed-in session without reloading the
extension. Both send their Onshape calls through a host that a browser already started, so they
need an Onshape tab with its Cadsense button pressed.

- `node scripts/open-bench.ts --url <tab url> --scenario <name> --label <label>` times a first
  open with no agent, and can time `cad_checks` and `cad_capture` after it. Each run appends a line
  to `.cadsense/open-hillclimb/runs.jsonl`.
- `node scripts/drive-host.ts --url <tab url> --prompt "..."` runs one prompt through the real
  host, Claude and `cadsense mcp`, standing in for the extension's background.
- `node scripts/mesh-compare.ts --url <tab url> --home <dir> --name <label> --part "<name>"` saves
  close-up pictures of named parts, and with `--checks` every finding of the automatic checks, so
  two ways of reading a model can be compared. Results go to `.cadsense/mesh-compare/`.

## What the runs proved

- **Conversations survive the browser.** After a live review of the sample STEP file, a second,
  fresh browser on the same data directory opened the pop-out on that review with its prompt,
  the agent's answer, all four pictures and its comment card. All 15 checks of the run passed.
- **The pop-out shows the review in 3D.** On the sample STEP file, after a live review, the
  pop-out loaded the model, pinned the comment's three locations, framed them when the comment was
  selected, and replayed the agent's captured view from a pin, labelled "Showing the agent's view".
  All 14 checks of the run passed. On the stored robot review, 1,273 parts from 462 model files
  loaded in 14 to 15 s and used about 400 MB of page memory. Its comment framed both locations.
- **The model picker drives Claude Code.** On the sample STEP file, picking Claude Opus 5.5 at
  Low in the sidebar's picker started `claude --model claude-opus-5-5[1m] --effort low`, and
  Claude reported that model. All 11 checks of the run passed.
- **The sidebar no longer covers Onshape.** On a public assembly at 1440 px, opening the sidebar
  narrowed the page to 960 px: Onshape's top bar, toolbar, tab strip and view cube reflowed, and
  its 3D view went from 1194 to 714 px wide and kept rendering.
- **The sidebar and the pop-out tab show one session.** After a review from the sidebar, the
  pop-out tab opened with the same comments and the same pictures, on Linux and in Helium.
- **The panel works inside a real Onshape page.** On a public document the content script added the
  button and the panel, the panel named the open tab, and it reached the native host from an iframe
  in Onshape's page. Onshape's content security policy did not block it.
- **Cadsense's Onshape calls go through the browser tab.** With no API key, `cad_open` on a public
  document sent its first Onshape call through the host, the panel and the content script. Onshape
  answered 401 because the test browser was signed out, and the agent told the user to sign in.
  The server code did not change.
- **A signed-out session cannot do the import.** From a signed-out tab on a public document,
  Onshape answers 401 for the document list, the current microversion and the assembly definition.
- **The agent reviews with the real Cadsense tools.** On the sample STEP file it ran `cad_open`,
  `cad_checks`, `cad_capture`, `cad_measure` and the comment tools, and published one comment with
  three verified locations. 13 turns, 35 s.
- **The panel shows the review as it happens.** Four pictures and the comment reached the panel.
  Pictures cross the port in 512 KB pieces, under Chrome's 1 MB limit per message.
- **Native messaging reaches the local CLI**, and follow-up prompts continue the same CLI session.
- **The page cannot escalate.** It only supplies prompt text and a CAD source. The host fixes the
  tool list (`--tools ""`, `--allowedTools mcp__cad`) and skips user settings. The content script
  only calls URLs under `https://cad.onshape.com/api/`, and only for the extension's background.
  It passes GET, POST and DELETE, so the local host can change Onshape data with the user's
  session. Cadsense only reads. The scratch-copy test is the one thing here that wrote.
- **STEP tessellation works inside the extension, but only in a sandboxed page.** occt's Emscripten
  glue builds functions from strings, which Manifest V3 forbids on normal extension pages. The
  viewer flow runs it in `sandbox.html`.
- **The host needs absolute paths.** A browser starts it without the shell PATH, so the installer
  writes a launcher that names `node` and `claude` in full.
- **The Windows to WSL bridge carries the framing.** `wsl.exe -d Ubuntu --exec run-host.sh` passed
  the 4-byte length header and JSON in both directions with no byte changes.
- **It installs and connects in Helium on Windows.** Helium reads the host from
  `HKCU\Software\Chromium\NativeMessagingHosts`. It starts the launcher with a PATH that has no
  `wsl.exe`, so `host.bat` names it in full.
- **A signed-in session downloads the model, and the review completes.** In Helium, signed in to
  Onshape, `cad_open` on a public 4-instance assembly made 8 Onshape calls through the tab: the
  document list, the element lists, the assembly definition, the bill of materials, and three
  per-part glTF downloads. All answered 200. The agent then took pictures, verified a location and
  published one comment, which the panel showed with its picture. 12 turns, 36 s.

- **A full robot comes through the browser session.** Team 1678's public 2024 robot has 1,273 part
  instances in 89 subassemblies. Signed in, in Helium, with nothing cached: 28 Onshape calls, all
  answered, 140 MB in total. That includes the export request, which is a POST, and its 39 MB
  download. Opening the model took 3 min 12 s, the automatic checks 2 min 45 s, and seven pictures
  and two comments 1 min 37 s. The whole first look took 7 min 42 s.
- **Returning to an unchanged robot is quick.** In a new browser session, opening the same robot
  took 2.6 s and 3 Onshape calls, one of them the host's own check for changes.
- **The host notices a changed model.** Every prompt checks the source's revision first: the
  workspace's current microversion for Onshape, the time and size for a local file. The check
  also works after a browser restart, because the host saves the revision with each review. On a
  changed local file the host said so, the agent opened the model again, compared the two
  versions with `cad_diff`, and correctly reported that only the three nuts had moved.
- **A return visit to a changed Onshape document works.** In Helium, on a scratch copy of the
  Kraken assembly: after a first review, one standoff was moved and two were removed through
  Onshape's API. On the next prompt the host saw the new microversion, restarted `cadsense mcp`,
  and the agent reported exactly that change and published a comment on the moved standoff.
  Reopening took 1.4 s and 3 Onshape calls, because no part's shape had changed. The whole turn
  took 29 s. The scratch copy was deleted afterwards.

- **One STEP export does not open a model sooner.** Tried as an alternative to Cadsense's own
  Onshape reader, with the sharded STEP import from the browser-export prototype: Onshape
  translates the tab to one STEP file and Cadsense imports it as a local file. Opening a 541-part
  assembly took 132 s that way against 62 s. The 1,273-part robot's STEP was 137 MB, took 287 s,
  and then failed as too large a scene, where the reader opens it in 192 s. A STEP also arrives
  with generic part names. It stays behind `CADSENSE_POC_ONSHAPE_ACQUIRE=step` for comparison.
- **Skipping Onshape's export opens a model much sooner.** Opening the robot spent about 65 s
  waiting for Onshape's bulk 3MF export and 55 s reading 19 leftover Part Studio batches one after
  another. Session calls are not metered, so the host now starts the server with
  `CADSENSE_ONSHAPE_CALLS=unmetered`, and the reader then fetches every Part Studio directly, 16
  at a time. The robot opens in 20 to 38 s against 140 to 147 s, the 541-instance assembly in 15
  to 23 s against 42 to 44 s. It costs more calls: 114 against 28 for the robot.
- **Direct reads need coarser settings, or the review gets slower.** At the reader's usual
  tolerances a direct scene had 27% to 60% more triangles, and the robot's automatic checks went
  from 331 s to over 516 s. At angle 0.2 rad and chord 1 mm each part has about the triangles of
  its 3MF export, the robot's checks take about 70 s, and pictures take about half as long.
  `.cadsense/open-hillclimb/hillclimb.md` has every experiment, including the rejected ones.
- **The coarser mesh shows only up close, and the checks still find the same problems.** At a
  view that fits one part the two scenes look the same. At 4x, parts that were read directly
  before show polygon corners on holes and round housings. Gears, sprockets and bearings do not
  change. On the 541-instance assembly the automatic checks gave the same 20 drivetrain findings
  and the same 7 draft comments, and lost only overlaps under 0.001 in³.
- **The session scene is more correct than the export scene on the robot.** The export path gives
  12 of the robot's 467 parts the geometry of several bodies: one screw's box is 100 mm wide. That
  produces false "99% overlap" findings and hides a 50T gear from the drivetrain check. Direct
  reads have every part as one body. This is a defect in the reader's export path, which API-key
  users have today. Its cause is not traced.
- **Editing during a review could fail the first open.** With an export, Cadsense's reader stops
  with `revision-changed` when the workspace changes while the export is in flight. Seen once in
  real use: 37 s lost, and the agent's retry then worked. Direct reads are pinned to the
  microversion and have no such step, but no run has edited a document during one.
- **A document opened through a share link is refused.** The Onshape page uses another workspace
  id than the one in its URL, and the API answers 403 for the URL's.

## Not proven

- **Memory of earlier reviews.** `cadsense mcp` starts a new review for every process and every
  changed model, and the agent only sees the comments of the review it is in. On both changed-model
  return visits it could compare the two versions but could not see or resolve its earlier
  comment, and in a new browser session it said it had no record of the robot. The fix belongs in `cadsense mcp`,
  which would have to reopen a project's last review instead of starting another.
- **Models larger than this robot.** The biggest single answer was 39 MB, and the most calls for
  one open was 114 with 16 in flight. Onshape refused none. A larger model or two tabs at once may
  meet a rate limit.
- **A clean robot timing through the whole real path.** The benchmark has no agent in it. The one
  robot run through the real host and Claude took 256 s on a machine that was out of memory.
- **A changed part shape.** The Onshape change moved and removed parts. No test edited a part's
  geometry, which is the case that downloads again.
- **A stored Claude sign-in.** In this machine's WSL, `claude` only authenticates with environment
  variables that the calling session provides. Every passing run used those, the Helium run through
  `scripts/lend-claude-env.ts`. A plain stored `claude` login has not been tested.
- **Private documents.** The reviewed document was public. A private one should work the same way
  for an account that can open it, but no run tried it.
- **Resolving comments.** A card has Discuss, which starts a message about that comment. Resolve
  and Dismiss are not wired: `cadsense mcp` gives the agent no tool for a user's review decision.
- **Continuing an earlier review.** Its conversation is saved and shown read-only. A new prompt
  starts a new Claude session and a new Cadsense review, which does not see the earlier comments.
- **Comments inside Onshape's own UI.** Comments show in the panel. Posting them as native Onshape
  comments is one more session call, not yet tried.
- **The 3D view in a real browser.** Every 3D run was headless Chromium with software rendering.
  Helium with a GPU was not tried. Comment pins are placed every frame; no run measured that cost
  on a large model.
- **A 3D view in the sidebar.** Left out on purpose: Onshape already shows the model there, and
  its tab uses about 1.6 GB.
- **Codex.** Only `claude` is wired up, so the picker has only a Claude tab. Codex takes the same
  MCP server.
- **Fast mode.** The host passes `{"fastMode":true}` as the desktop app does, but in a test run
  Claude Code still reported fast mode off. Possibly this account or gateway lacks it.
- **The squeeze in a signed-in session.** The squeeze was measured headless on a signed-out
  public document. Onshape's menus, dialogs and dragging in a signed-in session were not tried
  with it. If Onshape moves its layout off fixed boxes or stops listening to resize, it breaks.
