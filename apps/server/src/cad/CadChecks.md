# CAD checks

`cad_checks` is the deterministic pass that runs before the agent looks. Like a linter feeding a code review, it scans the pinned snapshot of the selected root and returns candidate findings with occurrence IDs. The agent verifies each lead visually and writes comments with evidence; the tool never proves interference on its own.

## Checks

Every finding carries the check name, the involved occurrence IDs and names, numbers in meters, and a one-line explanation of what it does and does not prove.

- `drivetrain`: gear center distances, belt and chain lengths, shafts without bearings, shafts modeled inside shafts, and the power path from each motor, read from vendor part names and fitted mesh axes. See [the drivetrain analysis](CadDrivetrain.md). Its findings come first, `problem: true` ones before traced facts.
- `mesh-interference`: pairs of unsuppressed part occurrences whose solids actually intersect by more than one cubic millimeter, computed with exact mesh booleans on the stored triangles. Reports the intersection volume, its fraction of the smaller solid, `withinSubassembly`, and a plain-language `reading`. Pairs that share a parent subassembly other than the root (a vendor kit's screw and nut, a motor and its own shaft) are usually the kit author's modeling choice, so they sort after every cross-subassembly pair. Pairs with a game piece (usually an intended squeeze), then pairs with a fastener (usually modeled threads), then gears the drivetrain analysis reads as meshing (tessellated teeth overlap at every mesh; `drivetrain` judges their spacing) sort after those. Each group is ordered by volume, largest first. This is the default overlap check.
- `overlapping-bounds`: pairs of unsuppressed part occurrences whose world-space axis-aligned bounding boxes overlap by more than one cubic millimeter. Reports the overlap box size, volume, the overlap fraction of the smaller box, and whether one box lies fully inside the other. Findings are ordered by overlap volume, largest first. Fasteners in holes and parts in pockets overlap too, so the explanation says the result is a lead, not proof.
- `coincident-instances`: two occurrences of the same source part whose transforms differ by at most one micron per element, which usually means a duplicate insertion.
- `degenerate-geometry`: part occurrences whose bounds are unavailable (`size: null`) or thinner than 0.1 micron on some axis. Surface bodies trigger this on purpose.
- `compression`: how far each recognized roller or wheel presses into a modeled game piece, or the gap when it stops short of one by less than a quarter inch. With a stated `compression` range, each finding says whether it falls inside. See [Assembly checks](#assembly-checks).
- `travel`: sweeps a mechanism through a range of motion the agent states from the design brief or the user, and reports parts it runs into inside that range and what stops it past each end. Runs only with `travel` input. See [Assembly checks](#assembly-checks).

Suppressed occurrences and everything under a suppressed assembly are skipped. Explosion is ignored; boxes use the original placement.

## Bounds

The manifest caches no bounds, so `CadChecks.ts` reads them from each stored GLB once per asset hash and keeps them for the activation. It composes the glTF default scene's node matrices (or TRS) onto each `POSITION` accessor's `min`/`max`, so no vertex data is decoded. Assets over the 128 MiB per-part limit, normalized accessors, cyclic node graphs, and unreadable containers produce unknown bounds; those occurrences count in `summary.boundsUnknown` and appear in `degenerate-geometry`. `mesh-interference`, `overlapping-bounds`, and `degenerate-geometry` read bounds; only `mesh-interference` also reads triangles, per pass rather than cached, since they are needed only while intersecting. A `coincident-instances`-only call touches no assets. `cad_find_parts` reads the same cache through the same loader to report each returned part's world box, placed with the same `worldCadBounds` and rounded like findings, so a part measured by either tool is never read again in that activation.

## Mesh interference

Bounding boxes overlap for shafts in holes, parts in pockets, and every part near a tilted game piece, so on an 88-part transfer `overlapping-bounds` returns 312 leads and agents skip the real ones. Exact intersection still left 65 pairs there, and a small model dismissed the whole list as noise ("including intended assemblies and the modeled game piece"). The `reading` and the game-piece and fastener ranks exist for that: the duplicate plate, the doubled roller shafts, and the gear and shafts running into the tube and motor controller now lead the page in words, with the game piece and fastener pairs at the end. `mesh-interference` uses the bounding-box sweep only as the broad phase, then intersects the two solids with `manifold-3d` (WASM, Apache-2.0). Intended fits touch at zero volume, so on the same transfer 70 pairs remain and the overlapping duplicate plate and the duplicated roller shafts lead the list.

`CadChecks.ts` reads each stored GLB's indexed triangles once per pass, composes the glTF node transforms, then applies each occurrence transform, so repeated instances of one asset are placed separately. A part whose triangles do not form a closed, consistently oriented solid after merging coincident vertices cannot be intersected exactly; it counts in `summary.meshUnknown`, its pairs are never reported as clear, and the agent can request `overlapping-bounds` for leads on those parts. The coarse tessellation limits accuracy to roughly the chord error of the export, so a contact of a few thousandths of an inch can read as a tiny intersection or as none.

`manifold-3d` loads `manifold.wasm` from its package directory, so it is a server runtime external (`scripts/lib/server-bundle-externals.ts`) rather than bundled.

## Worker thread

A pass runs in a worker thread (`CadChecksWorker.ts`), started by `readCadChecks` once the bounds and triangles are read. Mesh booleans on an 807-part, 4.6M-triangle chassis take about 15 s, and on the main thread they stopped the server answering HTTP and WebSocket pings: the desktop client gave up after 10 s and showed "Failed to connect". The worker loads its own `manifold-3d` instance, so a heap the pass fills dies with the worker. Structured cloning copies the inputs and the result, and keeps the findings that key `placements` and `comments` the same objects. Interrupting the tool call (a stopped turn) terminates the worker, and a worker that exits without a result is a defect. Bundled builds ship it as `dist/cad-checks-worker.mjs` beside the server's chunks (`apps/server/vite.config.ts`); from source it runs as TypeScript.

Ways this can fail, each covered by `CadChecks.test.ts`:

- Two solids that intersect are missed, or their volume is wrong.
- Solids that only touch at a face are reported.
- Solids whose boxes overlap but whose volumes do not (a part in the gap of another) are reported. This is the noise the check exists to remove.
- glTF node transforms or occurrence rotations are ignored, placing a solid in the wrong spot.
- Placed copies or intersection results outlive their pair, so WASM memory grows with every pair checked. A full robot (1,208 parts, 6,389 candidate pairs, threaded screws near 250k triangles each) fills manifold's 4 GB heap partway through and the pass never returns. Only the per-asset solids live for the whole call; each pair places, intersects, and frees its own copies.
- Repeated instances of one asset collapse into one placement.
- An open or unreadable mesh is reported as clear instead of unknown, or throws.
- Non-triangle primitives or unsupported index types are silently misread.
- Suppressed occurrences are checked.
- A pair inside one subassembly outranks a cross-subassembly pair, or the flag is wrong for parts two levels apart.
- Default selection still returns bounding-box leads, or an explicit `overlapping-bounds` request no longer works.
- Two gears the drivetrain analysis reads as meshing, such as a pinion inside a ring gear's internal teeth, read as "runs into" and rank with real collisions.

## Assembly checks

The other checks look at one placement of the model. These two check the assembly against what the designer meant it to do, as a human double check. Mates do not reach Cadsense (Onshape metadata is read with `includeMateConnectors=false`, and STEP files carry none), so neither check can find a mechanism's range itself. Compression measures what the model already shows against a stated number. Travel takes the range from the agent, which reads it from the design brief or the user's message, and moves the parts itself.

Both checks report findings for the user to confirm. They make no drafts, so the backstop never publishes them: the numbers they judge come from the agent's reading of intent, and a misread range would put a confident blocker on a correct design. `CAD_REVIEW_INSTRUCTIONS` tells the agent to ask the user about each one.

### Compression

A game piece is a part whose name matches `GAME_PIECE`, has no drivetrain role, and is not a placement cube (`isGamePiece`), so `Plastic Ball Bearing` is not a ball and an `Origin Cube` or `Reference cube` placed to locate parts is not a cube. Only cubes are left out that way: a `Reference Note` is the game piece, placed for reference. `mesh-interference` still ranks overlaps by `GAME_PIECE` alone, since reading a placement cube's overlap as intended is right there too. For each recognized roller or wheel (`cadDrivetrainRole` kind `roller`, which includes wheels), `depth` is the roller's fitted radius minus the distance from its axis to the piece's triangles, measured only between the roller's two end planes, so a roller pressing into the middle of a flat face counts even with no piece vertex near it, and a piece that sits past the roller's end does not. Rollers more than `CAD_CHECK_LIMITS.compressionGap` (a quarter inch) from every piece are left out. `compression: {minimumMeters, maximumMeters}` is the stated per-roller depth; `withinIntent` is null without it. Findings outside the stated range come first, then by depth, deepest first. `summary.gamePieces` tells the agent whether any piece was modeled at all.

The radius is the largest distance from the axis to any vertex of the roller, so a roller with a flange or pulley larger than its tread reads the flange. Depth is per roller: two opposed rollers each pressing 0.25 in into a note squeeze it 0.5 in in total, and the stated range must be per roller too.

Ways this can fail, each covered by `CadChecks.test.ts`:

- A roller pressing into the middle of a flat face, away from every piece vertex, reads as clear.
- A roller just short of the piece is left out, or one far from it is reported.
- A bearing named "Ball Bearing", or another drivetrain part with a game-piece word, is treated as a game piece.
- An origin or reference cube is treated as a game piece, so `summary.gamePieces` counts it and a roller touching it reads as a squeeze.
- A game piece named for reference ("Reference Note") is left out with the placement cubes, so compression reports nothing and says no piece is modeled.
- A piece beside a roller's end face, closer to the end of its axis than the roller's radius, is reported as pressed although nothing of it lies along the roller.
- A depth inside the stated range is marked outside, or the reverse; or findings outside the range do not come first.
- `withinIntent` is true or false when no range was stated.
- A model with no game piece reports `summary.gamePieces` other than zero, so the agent cannot tell "no piece modeled" from "no roller touches it".

### Travel

Each `travel` entry names the parts that move (`movingOccurrenceIds`, assemblies or parts), the motion, and the stated range relative to the modeled pose, with its two ends in either order. Its optional `name` labels the entry's findings; agents name the mechanism ("the arm") or the range ("Below stow check"), so summaries lead with it as a label and never use it as the subject of a sentence. A `rotate` entry names a pivot part and a world `axis`; the hinge is whichever of the pivot's three fitted principal axes lies closest to `axis`, flipped to agree with it, so positive angles follow the right-hand rule about the axis the agent gave. If none lies within about 25° of it, the sweep reports that instead of guessing. A `slide` entry gives a world `direction`.

The check samples the range at most every 5° or half inch (more coarsely for long ranges, capped at `travelPositions` positions), plus 10° or one inch past each end. At each position it moves every unsuppressed part under the moving occurrences, intersects each one whose box meets a part that stays put with the same exact solids as `mesh-interference`, and compares the volume with the same pair at the modeled pose. A contact counts only when the shared volume grows past both one cubic millimeter and twice what it was at the modeled pose: bearings on their shaft and bolts in their holes are already in contact there, and those that stay in contact are not news. Static parts coaxial with a rotate entry's hinge (the pivot shaft, its bearings and spacers) never count. Game pieces and placement cubes are not parts of the robot, so they are left out on both sides: they neither stop the mechanism nor move with it. Moving parts against each other are never checked; they move as one body.

A rotate entry also leaves out every contact that wraps the hinge: one whose shared solid spans 170° or more around the hinge line. A round boss, tube, or bearing that turns in a round hole is drawn as two polygons of one circle, and once one of them turns they overlap in slivers all the way around, at every position. A part the motion runs into sits to one side of the hinge. The cost is a real hit that surrounds the hinge, such as a hex shaft turning in a hex bore that stays put, which is not reported.

Parts left out of `movingOccurrenceIds` stay put, so a sprocket or motor that rides on the mechanism but is not listed reads as a collision with the fasteners that hold it. The check's explanation tells the agent to list everything that moves.

Findings for one entry, in order:

- `sweep`: what moved, about what, over which range, how many positions, how many parts that stay put are hit inside the range, and how many parts could not be checked because their meshes are not closed solids. It also says where the mechanism ends up: how far, in world x, y, and z, the moving part farthest from the hinge has gone at each end of the range. An angle's sign is easy to read backwards, and "moved 23 in down" for an arm that should rise shows it at once. It also says when the intersection budget (`travelIntersections`) ran out, which leaves later positions unchecked.
- `collision`, `problem: true`: the mechanism runs into a part that stays put somewhere inside the stated range, with the first and last positions it does and the largest shared volume. One per part hit, earliest first, however many moving parts reach it: a frame tube an arm swings into is one finding, not one for each plate, bearing, and screw of the arm. Its occurrences are the part hit, then up to five of the moving parts that reach it, deepest first.
- `stop` or `no-stop`, once for each end: the first part the motion meets past that end (the part, then the moving part that reaches it), or that nothing in the model stops it within the margin. A stop past the limit is a fact. A `no-stop` is a lead for the user: the stop may be a soft limit in code or a part not modeled yet.

Cost grows with the number of moving parts near fixed ones. A 419-part telescoping arm swept 180° about its pivot (251 moving parts) takes under 3 seconds and reports two parts hit, the frame tubes at each end of its swing, and no stop past either end. On a 1,208-part robot, swinging its 206-part AMP subassembly 90° and lifting its 57-part climber 12 in took about four minutes together, under the intersection budget; those ranges were made up, and the sweeps report 226 and 121 parts hit, which is what a wrong range looks like. `apps/server/scripts/cad-assembly-checks-probe.ts` reruns either from a stored snapshot and an intent file. Like other passes, the activation keeps the result, so paging does not sweep again.

Positions use degrees for rotation and inches for slides in the summaries. Sampling can step over a collision narrower than one step, such as a thin plate hit only between two positions, so a clear sweep is a strong lead, not proof.

Ways this can fail, each covered by `CadChecks.test.ts`:

- A part that runs into the moving parts partway through the range is missed, or reported at the wrong position.
- The sign of the motion is ignored: flipping `axis` or `direction` does not change which side gets hit.
- The agent reads the turn direction backwards, and nothing in the result shows which way the mechanism went, so a sound arm is reported as running into the frame.
- The pivot's own bearings, shaft, or spacers, or any pair already touching at the modeled pose without growing, is reported at every position.
- A round boss or tube that moves with the mechanism and turns in a round hole of a part that stays put is reported as a collision at every position and as the stop past both ends, hiding that nothing stops the motion.
- The wrap rule hides a part the mechanism swings into beside the hinge.
- A game piece or an origin cube in the path of the motion is reported as a collision or as the stop, or one inside the moving assembly is swept along and reported as what hit a part.
- One part hit by several moving parts is reported once for each of them, so a single frame tube fills a page.
- A part hit only past the end of the range is reported as a collision inside it, or not reported as the stop.
- Nothing stops the motion past an end and the check says nothing, so the user never hears there is no hard stop.
- A pivot whose axes are all far from `axis` is used anyway.
- A part that is not a closed solid is reported clear instead of counted as unchecked.
- Moving parts under a suppressed assembly, or the moving parts themselves, are treated as static.
- `travel` selected without ranges, a range whose two ends are equal, a zero axis, or an occurrence ID not in the snapshot is accepted, or is rejected only after geometry was read.
- A range stated from its high end to its low end ("from 0 to -15") is refused or swept differently, costing the agent a failed call.
- An entry's `name` is used as the subject of its summaries, so a range named "Below stow check" reads "Below stow check first meets the frame tube".
- Two calls with different ranges share a cursor or a cached pass.
- A call that states intent without `checks` runs every default check again, so the follow-up call an agent makes once it knows the part IDs repeats the whole first pass (minutes on a full robot) and returns its findings a second time.

## Budget and paging

The overlap check sorts boxes by minimum X and sweeps, so a 577-part assembly evaluates a few thousand candidate pairs instead of 166k. Candidate evaluations stop at `summary.pairBudget` (250k) and `summary.budgetExhausted` tells the agent the pass was partial. Findings are deterministic for a given snapshot and check selection, so cursors are plain offsets bound to `snapshotId` and the selected checks, the same scheme as `cad_hierarchy`. The activation keeps each full pass under that same key (`CadCheckRuns` in `CadViewing.ts`), so later pages and repeat calls slice the stored findings instead of intersecting again; on a full robot one pass takes about 8 minutes, in the worker thread. Pages default to 50 findings and cap at 100. `expectedRevision` must match the private view revision.

Every page must come back inline. Claude saves an MCP result over its output limit to a file, and reading that file takes a shell command that waits on a permission prompt; a 100-finding `overlapping-bounds` page was 68 KB and stalled a review for 57 minutes that way. So each page states each selected check's explanation once in `explanations` instead of on every finding (that alone was 20 KB), rounds its numbers to four significant digits, and stops adding findings before its JSON passes `CAD_CHECK_LIMITS.pageBytes` (32 KiB). A capped page holds fewer findings than `limit` and its `nextCursor` continues from the first one left out.

Ways paging can fail, each covered by `CadChecks.test.ts`:

- A page, even at `limit: 100` with long part names, serializes past `pageBytes`.
- Explanation text repeats on every finding.
- Numbers carry float noise such as `0.00012500001117587118`.
- The byte cap drops or repeats a finding across pages, or returns an empty page when one finding alone is large.

## Drafts, reminders, and the backstop

The first page returns `drafts`: one ready `cad_comments_publish` item for each defect the checks
prove outright (drivetrain problems and near-total duplicates). Smaller models found these
defects but published one or two of six, citing "WIP" for the rest, so `CadProviderTools.ts`
follows the drafts through the turn:

- A draft is written for the student, since agents publish many as offered and the backstop publishes the rest as drafted. Its body names parts the way a student would ("the 40T gear", "the 13 in. Hex Shaft", "Part 20", "the SPARK Flex"), states the problem once even when it covers several parts ("in 3 places"), and ends with a next step that names the parts to change. Where the check knows more than its kind, the title says it ("84T belt has no pulleys", "7T and 40T gears are too close"), and the unpowered-roller draft says where power stops instead of listing the rollers' CAD names. The finding's `summary` keeps exact CAD names for the agent. Drivetrain problems drafted one per finding carry their wording from `CadDrivetrain.ts` (`comment`), where the numbers are; `draftCadComments` words merged drafts (shafts without bearings, doubled shafts, collisions into one part) and duplicates from part names.
- Drafts that would read the same, word for word in title and body, and share no part become one draft that targets every part they name and says how many places it covers ("In 2 places, the 34T gear runs into..."). One finding repeated across instances of one subassembly (the same belt in each of six kicker stages) otherwise reads as one comment posted several times.
- A draft's `publicationKey` is a digest of its kind, parts, and snapshot, so every `cad_checks` call on a snapshot gives a defect the same key whichever other checks ran, and the turn's ledger merges later calls' drafts into earlier ones by key. A new snapshot gives new keys, so a later review in the chat never reuses a published key.
- Drafts whose spot the checks prove (collisions, gears set too close, bare belt ends) arrive with an inspected point target and its image; see "Check-placed points" in [CadComments.md](CadComments.md).
- After each publication it lists the drafts no comment in this chat covers yet as `remainingDrafts`, and other CAD tool results carry `pendingDrafts` until they are covered or declined. `publishDrafts` publishes drafts as offered.
- An agent can decline a draft with `declinedDrafts: [{publicationKey, explanation}]` in `cad_comments_publish` when the user said that part is a placeholder or not modeled yet, the user asked for no CAD comments, the user asked only a question rather than for a review, the user explicitly asked it to skip that part in this request ("skip the drivetrain"), one of its published comments already covers it, it asked the user about that part in its reply, or it inspected the parts and the draft is wrong for this model. A plan to rework, move, or merge parts later, calling the design a work in progress, or saying a part is unfinished or hard to place is never a reason, alone or together; only an explicit request to skip the part is. A placeholder excuses only the draft that its unfinished state explains, such as a stand-in belt with no pulleys: a second copy of that part, or another part running into it, is still a finding. When the user said a part is not modeled yet and the model has it, the agent publishes its drafts and tells the user the two disagree. The defect is in the model as drawn. Before that sentence, GPT-6-Sol declined the duplicate plate on the transfer because the student planned to consolidate the plates, and GPT-6-Luna declined the motor mount because the student was still finding a place for the motor. Before the placeholder sentence, Opus 5.5 dropped the duplicate side plate in 4 of 4 runs whose design brief said "The side plates are stand-ins too"; with it, 4 of 4 published it and still excused the stand-in belt ("Decline cases" in [CadDesignBriefSpec.md](CadDesignBriefSpec.md)). `CAD_DRAFT_DECLINE_RULE` in `CadChecks.ts` states the rule once for every agent-facing text.
- When the main agent's turn completes, it publishes every draft that is neither covered nor declined, worded as drafted, with a note that Cadsense's checks found it, and always with whole-part targets: no agent looked at a check-placed point the backstop would publish. A turn the user stopped, a turn that failed before any follow-up, a turn that ends while child agents or background agents are still working, a child agent's turn, and an app session that shuts down publish nothing, since nobody finished reviewing those drafts. A turn whose follow-up failed does publish them: the review had finished. Over `cadsense mcp` the session is the review, so closing it publishes the leftovers, even when the client quits mid-review: the server cannot tell a quit from a finished review. The backstop is a finalizer on the turn's activation scope, added after the activation starts and armed by `end` (see `CadTurnOutcome`) or, over MCP, from the start, so it runs while the activation is still alive.

Declines last the session, so a draft declined because the user asked only a question is not
offered again if a later turn asks for a review of the same snapshot: `cad_checks` still lists it
and the agent can publish it, but the reminders, follow-up, and backstop skip it.

Draft wording has known limits, none of which the stored models hit. Copies are decided by part
name, so two different parts that share an Onshape default name ("Part 1 <1>" from one Part Studio
and "Part 1 <2>" from another) are called copies. A group of doubled shafts that mixes a stack
with a shaft overlapping only one of its members counts each of its pairs as a place. A repeated
part reads "the 40T gear (2 of them) run into", not "two 40T gears run into".

A comment covers a draft when it targets any part the draft targets. That errs toward skipping
a draft: a comment about the 40T gear hitting a tube also covers the gear-spacing draft. A
model that comments on everything, as Opus does, gets no backstop comments.

Ways this can fail, each covered by `CadCheckBackstop.test.ts`, `CadViewing.test.ts`, `CadChecks.test.ts`, `CadCheckPlacement.test.ts`, or `CodexFollowUpRuntime.integration.test.ts`:

- A draft states a defect without a next step, so a backstop comment tells the student what is wrong but not what to do.
- A draft whose parts already have a comment in this chat is published again.
- A draft the agent declined is published anyway, including in a later turn that drafts it again.
- A decline cannot be taken back, so when the user later asks for the comments, `publishDrafts` refuses them.
- A draft published by key is offered again with different targets (a render that failed, then worked), so publishing it again conflicts instead of replaying.
- The main agent's turn ends while its child agents or background agents are still working, and the backstop publishes before their work is in.
- A draft nobody commented on is not published when the turn ends.
- The turn end runs twice (end, then close at shutdown) and publishes twice.
- The owner's scope closes without `end` or `close` (MCP shutdown), the activation stops first, and the backstop cannot read the chat's comments.
- Drafts from an earlier snapshot are published after a later `cad_checks` call.
- A later `cad_checks` call that runs fewer checks forgets the drafts it did not reproduce, so neither the follow-up nor the backstop publishes them.
- A model with dozens of duplicates puts so many drafts on the first page that it passes the byte cap; drafts get at most half the page, drivetrain problems first, and the findings still list every problem.
- Two `cad_checks` calls at once place the same draft twice, so a key published from one result conflicts with the other's offer.
- A draft's key depends on which checks ran, so one defect gets two keys, or a later review in the chat reuses a key already published for another comment and gets `idempotency-conflict`.
- A failed backstop publication fails the turn or the shutdown instead of being logged.
- More than 20 leftover drafts, the most one publication takes, and the rest are never published.
- A draft reads like tool output: raw CAD names with instance tags (`<1>`) or specs in parentheses, a lowercase first word, or one sentence repeated for each part it covers. GPT-6-Sol published such drafts word for word in four of five reviews.
- A merged draft leaves out one of its parts or the gear a bare shaft carries, or cuts its next step to fit 4000 characters.
- A draft calls two different parts copies because their short names match ("Side Plate (0.25 in)" and "Side Plate (0.50 in)"), or counts three copies of one shaft in one spot as three places, or calls three shafts in a row that overlap only their neighbors one place and says to remove two.
- A long list of parts (forty rollers no motor reaches), or a list inside a list (six shafts without bearings, each carrying six rollers), cuts a comment off mid-name, before its next step. Lists name six parts and count the rest, a list inside a list names two, and a place of doubled shafts names three, so the longest names and lists still fit.
- A body near 4000 characters pushes the backstop's note off the end, so an automatic comment reads as the agent's own.
- A cut splits an emoji in a long part name or title, and the half character reaches the follow-up, whose turn/start JSON Codex cannot parse, so the follow-up is dropped 30 seconds late. Every cut goes through `clip` from `@cadsense/shared/String`, and the follow-up is made well formed.
- A stack of copies of one part is drafted once per overlapping pair, so seven copies become 21 comments; or parts that are not copies (a spacer inside two bearings, two parts inside one plate) are called one stack and the student is told to delete all but one. Only same-named parts that all overlap one another stack.
- A merged draft lists one part name several times, so the student cannot tell its targets apart. Target labels use the body's names ("40T gear"), different parts with one short name keep their specs, and copies of one part are numbered ("Deadaxle Tube 9.75 in (2 of 3)"), since each roller kit's part can be instance <1> of its own kit.
- One finding repeated across instances of one subassembly is drafted once per instance with the same title and body, so the student reads one comment posted several times; or drafts that differ in any word, or share a part (a spacer inside two copies), are merged.
- `remainingDrafts` lists a draft that is covered or declined.
- One child agent's turn end publishes drafts from another child's `cad_checks` call.
- Stopping a turn, a failed turn, or closing the app publishes drafts no agent reviewed.
- A user who asks only a question ("what's the ratio?") or leaves part of the model out ("skip the drivetrain, my teammate is redoing it") gets drafts on those parts published, because no decline reason fits and the backstop publishes what is left. Tested end to end with Opus in the app; see CadReviewEvaluation.md.
- A child agent's turn end publishes drafts for the whole model before the main agent publishes its own comments.

### The follow-up

Smaller models often stop with drafts still pending even after reading `pendingDrafts` on several
results. When the main agent tries to end its turn with drafts that no comment covers and it did
not decline, the app sends it back once with a message naming them, inside the same turn, and the
backstop runs only when that turn really ends. `CadProviderTools.followUp` decides: it returns the
message at most once per activation and null otherwise, and it never ends the activation. The
adapters only deliver it:

- Claude: a `Stop` hook answers `{decision: "block", reason}`, so the SDK continues the same turn with the message as hook feedback.
- Codex: the app-server cannot reopen a finished turn, so `CodexSessionRuntime.ts` holds back the native turn's `turn/completed`, starts a second native turn with the message and the first turn's settings, and reports that turn's events and completion under the first turn's id. Its `turn/start` holds a lock `sendTurn` also takes, so no turn the user sends can interleave, and waits up to 30 seconds; a turn Codex starts while it waits is the follow-up. If Codex starts it only after the deadline, with no start before, it runs as a separate turn.

Child agents get no follow-up and no backstop. While Claude background agents or Codex child agents
are still working, the main agent gets no follow-up either, and its turn's leftovers are not
published, since that work may cover the drafts. Monitors, inert plan-mode tasks, housekeeping
hidden from the transcript, and Codex memory upkeep do not count as such work.
Over plain MCP the server cannot start a turn, so outside the app only the e2e harness
(`--follow-up`) sends one.

Ways this can fail, each covered by `CadViewing.test.ts` or `CodexFollowUpRuntime.integration.test.ts` unless noted:

- The agent ends its turn with uncovered, undeclined drafts and is never asked to finish them.
- The follow-up is sent when every draft is covered or declined, or twice in one turn, so a model that will not publish loops.
- Asking for the follow-up ends the activation, so the backstop publishes before the agent's own comments and duplicates them.
- Asking for a follow-up on a turn with no CAD activity, an ended turn, or a child agent's turn starts an activation or reads the wrong drafts.
- A failed chat read fails the turn end instead of skipping the follow-up.
- Codex: the first native turn's completion reaches the app, so the app ends the turn before the follow-up.
- Codex: the follow-up appears as a second turn, its events carry a turn id the app never saw, or its completion never completes the app's turn.
- Codex: CAD calls in the follow-up open a new activation with an empty ledger.
- Codex: Stop during the follow-up interrupts the finished first turn, so the agent keeps running.
- Codex: Stop arrives as the first native turn finishes, and the follow-up starts anyway.
- Codex: a follow-up is sent after an interrupted or failed turn, or while another turn the user sent is already queued.
- Codex: a follow-up that fails to start leaves the app's turn running forever.
- Codex: Stop with no turn id, or a turn the user sends, arrives while the follow-up is being decided, and the follow-up starts anyway.
- The follow-up fails, and the review it continues loses its backstop. The failure is still reported on both adapters.
- Codex: the deferred interrupt of a follow-up never answers and holds up every later notification.
- Claude: a running monitor skips the follow-up but still lets the backstop publish, or the reverse. No test drives the Claude adapter here; the Stop hook and the turn end call the one predicate `reviewWorkRunning`, and the SDK's Stop contract (block, continue in the same query, `stop_hook_active` on the next stop) was checked against the real SDK and model.
- Codex: `turn/start` for the follow-up answers late or never, and a turn the user sent meanwhile is taken for the follow-up, or the follow-up's turn shows up as a separate turn.
- Codex: Stop lands between deciding the follow-up and naming its native turn, and is lost.

## Registration

`CAD_TOOL_INPUTS` in `packages/contracts/src/cadTools.ts` declares the input; `CadProviderTools.ts` describes it, lists it as read-only, and routes it to `CadAgentTools.checks`, which `CadViewing.ts` implements inside the activation. Codex and Claude receive it with the other CAD tools; `CAD_REVIEW_INSTRUCTIONS` tells agents to run it early, explain each exact interference finding, and never publish an interference comment from bounds overlap alone. Without `checks`, a call runs `drivetrain`, `mesh-interference`, `coincident-instances`, `degenerate-geometry`, and `compression`; `overlapping-bounds` runs only on request, and `travel` only with `travel` ranges. A call that states intent (`compression` or `travel`) without `checks` runs only the checks that read it: an agent needs part IDs before it can state a range, so that call follows the default one and must not repeat it. With `checks`, stated intent adds its check to the selection. Stated intent is part of a pass's identity, so a cursor carries a digest of it and a call with other ranges runs a new pass.

## Verification

- `CadChecks.test.ts` covers the mesh interference failure list above against real triangle GLBs and the WASM kernel, plus glTF matrix and TRS composition, unreadable containers, overlap size and volume, touching faces, containment, occurrence rotation, suppressed subtrees, duplicate and near-miss placements, flat and unknown bounds, the sweep against brute force on 300 random boxes, the budget cutoff and its determinism, bounds caching, cursor binding, revision conflicts, and malformed input.
- `CadViewing.test.ts` runs `cad_checks` through the real activation and provider tool path with a stored GLB, checking the default exact finding, that bounds are read once per activation while triangles are read once per pass, that a repeat call reuses the pass, and that stale revisions conflict.
- `cadHttp.test.ts` and `CodexCadTools.test.ts` enumerate the twelve registered tools and the read-only set.
