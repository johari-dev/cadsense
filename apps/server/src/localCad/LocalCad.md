# Local CAD projects

A local CAD project is a folder project that reviews a CAD file in that folder instead of an Onshape
document. Nothing leaves the machine and there is no API quota, so the first import starts as soon as
the project is created. STEP and IGES files import directly. SolidWorks parts and assemblies import
through the SolidWorks installed on the machine (see [SolidWorks files](#solidworks-files)).

## Flow

1. Add project, then Local CAD file. Pick a folder with the desktop app's folder picker, or type
   its path where there is no picker (a browser, or a remote environment).
2. The dialog lists the STEP and IGES files under it (`localCad.files.list`). Pick one. The project
   name defaults to the folder name.
3. `localCad.projects.create` creates a project whose `localCadSource` is that file, in one
   `project.local-cad.create` command, and starts a sync. A folder holds one project per CAD file
   (see [Projects in one folder](#projects-in-one-folder)), so a second assembly in the folder gets
   its own project. If a project already reviews the file, that project opens instead.
4. The new chat opens with the CAD panel loading. The sync result also carries the folder's file
   list, so project settings can switch to another file without a separate catalog refresh.
5. After editing and re-exporting the file, Sync in the CAD panel header or project settings imports
   the new revision. The header button, which Onshape projects share, is disabled while any chat in
   the project runs, and its tooltip names those chats. A toast reports the result.
6. The panel notices a changed file by itself. When it opens, after each new snapshot, and whenever
   the window comes back into focus, it asks `localCad.source.check` whether the shown root's file
   still hashes to that root's current snapshot. If not, the header button reads **Sync changes**
   in the accent color, as it does for a first sync. `cad_context` gives the agent the same answer
   as `localFileStatus`, since the agent cannot sync while it runs and should tell the user instead.

### Noticing a changed file

`LocalCadImport.sourceStatus` hashes the files the way an import does (`sourceFiles`, then
`localCadFilesMicroversionId`), so for a SolidWorks assembly a change to any part it uses counts, and
a Sync always clears the prompt. It is read only and never fails: a root with no snapshot, an
unknown root, or a file that is missing or unreadable is `unavailable`, and the button stays plain.
A file is read and hashed again only when its size or mtime moved, so checking on every focus costs
a `stat` per file. Saving the same bytes again (a new mtime only) is `unchanged`. There is no file
watcher: a file changed while the window keeps focus shows the prompt at the next focus or snapshot.

### From the CAD panel

Every folder project offers the CAD panel. Until a model is imported (no file linked yet, or the
linked file's import failed, was interrupted, or never started), the panel shows the linked file and
any failure reason above a **Pick a file** button:

- The desktop app opens the native file dialog (`desktopBridge.pickFile`) in the project folder,
  filtered to STEP and IGES. With a WSL backend the dialog browses the distro over
  `\\wsl.localhost` and the chosen path is translated back, the same as the folder picker.
- A browser cannot read a path from a native dialog, so the button lists the folder's CAD files
  instead.

Either way `localCad.projects.setFile` links the file, absolute or workspace-relative, and imports
it. A plain folder project becomes a local CAD project this way.

### Removing and restoring

Removing a local CAD project, from the sidebar or project settings, goes through CAD storage
(`cadStorage.run`), the same as an Onshape project:

1. The dialog asks whether to delete the imported CAD (the project's snapshots). It never offers to
   delete the folder, which belongs to the user. The decider rejects `deleteWorkspace` for any
   project without an Onshape source.
2. The project leaves the sidebar. Its threads, captures, and comments stay. Imported CAD that the
   user deletes goes right away, after the project's open viewers close.
3. Settings > CAD storage lists the removed project. It can delete the kept CAD later, or restore
   the project. Restore refuses while another active project reviews the same file, or while the
   folder has a project with no CAD file. A project restored without its CAD shows the file prompt,
   so the file can be imported again.

### Projects in one folder

A folder holds one project per CAD file, the way an Onshape document holds one project per
element. `findConflictingProject` in `commandInvariants.ts` decides it, and the decider checks it on
create, `project.local-cad.set`, restore, and a folder change:

- Two projects share a folder only when both review a CAD file and the files differ. A project with
  no CAD file, and an Onshape project's managed folder, keep the folder to themselves.
- A file is its path inside the folder. Paths compare the way folders do: without case on Windows
  drive and UNC paths, with case elsewhere, including `/mnt/c` under WSL. The same file reached
  through a different folder, or through a symlink, is a different project.
- Nothing relinks another project. Adding a file that has a project opens that project. When two
  creates for one file race, the decider rejects the second and the service returns the first.
- Projects in one folder share its design brief (`cadsense.json` or `DESIGN.md`) and run agents in
  the same folder. Review learnings stay per project.

`project.delete` rejects a local CAD project, as it rejects a ready Onshape project, so removal is
the only way to take one out of the sidebar. The `project.onshape.remove`, `.cleanup.request`,
`.cleanup.complete`, and `.restore` commands and the `project.onshape.storage-set` event keep their
names because events are persisted.

## How it maps onto the Onshape snapshot model

Everything after import (CAD panel, agent tools, comments, `cad_diff`, retention) reads the same
`CadSnapshotManifest` that Onshape syncs produce. Local files fill the Onshape-shaped identity slots
with content-derived 24-hex IDs, so those consumers work unchanged:

| Slot             | Local value                                                  |
| ---------------- | ------------------------------------------------------------ |
| `host`           | `local`                                                      |
| `documentId`     | hash of the project ID                                       |
| `elementId`      | hash of the workspace-relative file path (one root per file) |
| `microversionId` | hash of the file bytes                                       |
| `configuration`  | `default`, or a SolidWorks configuration chosen in settings  |

The catalog lists one root per CAD file, named by its relative path. Each occt mesh becomes one part
occurrence. Occurrence paths use the STEP product names, with `#2`, `#3` for repeated siblings (skipping
a suffix a sibling's own name already has, so IDs stay unique), so node IDs survive re-export when the
structure does not change.

Tessellation uses [occt-import-js](https://github.com/kovacsv/occt-import-js) (OpenCascade compiled
to WASM, LGPL-2.1, loaded unmodified from its own package) with Onshape's part tolerances: 0.5 mm
chord, 0.1 rad angle, meters. It runs in a worker thread so a large file does not stall the server,
and cancelling terminates the worker.

### Large STEP files

occt-import-js has a hard 2 GiB heap and reads a file on one thread. A 47 MB Onshape assembly fills
that heap and then meshes nothing: OpenCascade drops every face it cannot allocate, so the import
saw the whole part tree with zero triangles after about 85 s, and failed as `no-geometry`.

A STEP file over 8 MiB is therefore split by body (`StepShards.ts`) and tessellated in parallel:

1. Solids are packed into shards of about 4 MiB by size. Each shard keeps the whole file's structure
   (products, placements, colors, names) and the geometry of its own solids.
2. Every other solid in a shard becomes a 1 cm marker tetrahedron. An empty solid would be simpler,
   but occt drops empty solids and lists them after real ones, which reorders a part's meshes, and a
   mesh index is its part ID. Surface models (`SHELL_BASED_SURFACE_MODEL`) stay real in every
   shard: occt makes a mesh per shell of one, and sometimes per face, so no marker matches its mesh
   count. A 2015 SolidWorks drivetrain with five of them never merged while they were split.
3. Each shard runs in its own worker. `mergeShardModels` takes every mesh from the shard where its
   body is real (`isStubMesh` tells a marker from a body by its edge-length ratios, which a placement
   keeps) and checks that all shards have the same tree and mesh names, and the same geometry for
   anything that is real in more than one.
4. While later shards still mesh, the import builds, checks, and measures the GLB of every part that
   is real in a finished shard (`tessellateLocalCad`'s `onShard`). The part loop reuses that GLB
   only for the same mesh object and part name, so a file that falls back to whole builds
   everything again.

The shard count depends on the file size only, so the result is the same on every machine. These
all log a warning and tessellate the whole file, as before the split, so a file that imported whole
still imports:

- a file the split cannot read (no length unit, mixed units, fewer than two solids, text it does not
  expect, mostly structure);
- a shard occt rejects, or one that fills occt's 2 GiB heap (`tessellateStepShard` checks the heap
  size the worker reports), which would otherwise drop faces. The first failure stops the other
  shards and any `onShard` work;
- shards that do not merge.

`LocalCadTessellation.test.ts` truncates one real shard of a padded fixture so occt rejects it, and
checks the import still returns the whole file's model and logs which shard failed.

#### Worker cap

Every occt worker on the server, whether a shard, a whole file, or a part SolidWorks exported,
takes permits from one semaphore in `LocalCadTessellation.ts` (`OCCT_WORKER_PERMITS`), so callers
need no limit of their own. A worker takes one permit per 8 MiB it reads, at most three (its heap
stops at 2 GiB). The server has one permit per CPU but one, between 2 and 8, and no more than half
its memory at 1 GiB a permit: 8 on a 32-CPU, 20 GB machine, 7 on a 16 GB laptop. Before the cap,
`LocalCadImport.ts` allowed two tessellations at once and each split file ran 8 workers, so two
large imports ran 16.

#### Measurements

`scripts/local-cad-import-timing.ts` (end to end, on a fresh store, with the process's peak RSS)
on public FRC SolidWorks exports, 32 CPUs and 20 GB, median of three runs, imports one at a time
unless paired. Both columns store byte-identical part geometry.

| Import                              | main            | split, capped   |
| ----------------------------------- | --------------- | --------------- |
| 7.4 MB climber (under 8 MiB, whole) | 11.9 s, 1.04 GB | 12.0 s, 1.03 GB |
| 22 MB drivetrain, 6 shards          | 28.0 s, 1.28 GB | 14.6 s, 1.32 GB |
| 55 MB swerve module, 14 shards      | 52.9 s, 2.30 GB | 15.1 s, 1.93 GB |
| swerve and drivetrain at once       | 54.0 s, 2.61 GB | 19.3 s, 2.28 GB |
| two swerve imports at once          | 51.0 s, 4.22 GB | 24.6 s, 2.24 GB |

Without the cap (16 workers), the two pairs took 16.1 s at 2.49 GB and 17.5 s at 3.14 GB.
`scripts/local-cad-shard-verify.ts` found the split result identical to one pass over the whole
file for all three: the same tree, part count and names, every mesh byte for byte, so bounding boxes
and triangle counts (2.45, 2.80, and 3.12 million) match exactly.

The 38 MB and 47 MB Onshape exports of one robot took 99.7 s and failed after 85 s as a whole file,
and take 28 s and 34.5 s end to end split, with 8 workers. Memory follows the shards that mesh at
once. Each worker holds its shard's occt heap (300 to 820 MB for a 4 MiB shard of that robot) and
the JS arrays occt returns. The 47 MB file peaks at about 5.2 GB of RSS with 8 workers, and the cap
keeps a second import from adding 8 more. Smaller shards or fewer workers cut that to about 4 GB but
cost 6 to 8 s, because every shard also reads the whole assembly structure (about 2.7 s for this
robot) and real meshing time follows triangles, not bytes, so equal-size shards still finish at
very different times.

## Failure modes

| Failure                                               | Result                                                       |
| ----------------------------------------------------- | ------------------------------------------------------------ |
| Chosen file missing at create                         | `file-not-found`, no project change                          |
| File removed or renamed before a sync                 | Sync fails with a reason; the current snapshot is kept       |
| Path outside the folder (`..`, absolute, symlink out) | `outside-folder`                                             |
| Extension other than STEP or IGES                     | `unsupported-file`, and the file is never listed             |
| Corrupt file or occt parse failure                    | Sync fails; nothing is published                             |
| File parses to no triangles (wireframe only)          | Sync fails with a no-solid-geometry reason                   |
| STEP file over 8 MiB                                  | Split by body and tessellated in parallel shards             |
| A shard fails (occt rejects it, or it fills the heap) | Warning names the shard; the whole file tessellates          |
| Shards do not merge                                   | Warning logged; the whole file tessellates as before         |
| File over 512 MiB                                     | Sync fails before reading it                                 |
| Cancel during import                                  | Worker terminated, outcome `cancelled`, nothing published    |
| Unchanged file synced again                           | Latest snapshot reused; occt does not run                    |
| Changed file synced again                             | New microversion; the previous snapshot becomes the rollback |
| File changed on disk since its snapshot               | Panel Sync reads Sync changes; `cad_context` says so         |
| File saved again with the same bytes                  | Still `unchanged`; no prompt                                 |
| Repeated sibling names (three bolts)                  | Distinct, stable occurrence paths                            |
| File already reviewed by a project in the folder      | That project opens; nothing is created or relinked           |
| Another file in a folder with a local CAD project     | A new project for that file                                  |
| Folder used by a project with no CAD file             | `folder-in-use`; its CAD panel's Pick a file links one       |
| Pick a file chooses a file another project reviews    | `file-in-use`; the project keeps its file                    |
| Folder used by an Onshape project                     | `onshape-project`                                            |
| Agent run or CAD operation active                     | `busy`                                                       |
| `project.delete` on a local CAD project               | Rejected; it is removed through CAD storage                  |
| Removal or cleanup asks to delete the folder          | Rejected; only an Onshape managed workspace can be deleted   |
| Removed with its imported CAD kept                    | Snapshots kept until restore, or a later delete in storage   |
| Removed with its imported CAD deleted                 | Its viewers close and its snapshots are removed right away   |
| Restore while another project reviews the file        | Rejected until that project is removed                       |
| Restore while the folder has a project with no file   | Rejected until that project is removed                       |

## SolidWorks files

Nothing open source reads SolidWorks geometry reliably, but the person reviewing a `.SLDPRT` or
`.SLDASM` usually has SolidWorks. So these files import through the SolidWorks installed on the
machine, driven over COM. Nothing is uploaded. `SolidWorksBridge.ts` runs a PowerShell script that
compiles a small C# bridge against the installed SolidWorks API (found through its COM
registration) and reuses the compiled copy. On Windows the server runs it directly. In WSL it runs
the Windows host's PowerShell through interop and stages files under the Windows temp folder.

1. Collect the files. A part is one file. An assembly needs every file it uses, so
   `SolidWorksFiles.ts` reads the file list SolidWorks keeps inside the assembly
   (`swXmlContents/COMPINSTANCETREE`, which lists the whole hierarchy with each file's original
   path) and finds each one in the project folder by name, preferring the assembly's own
   directory. A missing file fails here, by name, before SolidWorks starts. Virtual components
   (`swIsVirtualComponent="YES"`, kept under a `VC~~` temp path) live inside the assembly, so they
   are never required, but any real file they use still is. The picked file's own size is checked
   before it is read.
2. Hash them. The revision (`microversionId`) is a hash of every file. If the latest snapshot has
   the same revision it is reused as is, and SolidWorks does not start.
3. Copy them, flat, into a job folder under `%TEMP%\cadsense-solidworks`. SolidWorks only ever
   opens these copies, read-only, so it cannot touch the project folder, and it finds each
   reference beside the assembly.
4. In SolidWorks, open the copy, hide its window, show the chosen configuration (see
   [Configurations](#configurations)), resolve lightweight components, and walk the component
   tree: names, referenced configurations, suppression, visibility, and transforms (which
   SolidWorks gives relative to the root assembly). Each part used, in each configuration, is
   exported once to STEP AP214 from memory, which also covers 3D Interconnect inserts and virtual
   components that have no file of their own. Its material and mass are read in that
   configuration too (see [Materials and mass](#materials-and-mass)). Parts the latest snapshot
   of the same root already has, keyed by file hash and configuration, are skipped, and keep the
   metadata that snapshot gave them.
5. Back in the server, occt tessellates each part's STEP at the usual tolerances, and each part's
   bodies merge into one geometry. Meshing starts while SolidWorks still exports the rest: the
   bridge appends each finished export to `out/exported.txt`, and the server reads that list four
   times a second. Every component becomes one part node placed by
   its SolidWorks transform, so the tree matches the SolidWorks feature tree, `cad_diff` sees real
   moves, and repeated components share geometry.

One assembly-wide STEP is not used because occt cannot tessellate a large one: the 151 MB export of
a 312-component robot came back with every mesh empty, while its 87 part exports all tessellate.

Rules the bridge keeps with SolidWorks:

- It opens only its own copies, read-only, and never saves.
- It closes only the documents it opened. If a file with the same name is already open in
  SolidWorks (perhaps with unsaved work), it refuses with a message naming it rather than read or
  close the user's document.
- Some add-ins ask whether to save every document that closes, even an unchanged read-only one.
  SOLIDWORKS CAM does this in a session the user started, and the close waits on the answer. While
  the bridge closes its own copy, it presses No on a SolidWorks dialog that names one of its copies.
  It never answers anything else.
- It sets the STEP export to AP214 with appearances, since the default AP203 drops colors, and
  restores both preferences afterwards, on failure too.
- If SolidWorks was already running, it attaches and leaves it running, visible or not. If Cadsense
  started it, it stays hidden and the server quits it once no conversion is running or waiting. A
  queued conversion inherits it while it is still warm.

The server runs one bridge at a time, and a job holds that slot until its bridge process exits, not
until its caller stops waiting. Cancel and the 30-minute timeout write a `cancel` marker the bridge
checks between parts, and stop waiting after two minutes, so a cancel never hangs. If the bridge is
still stuck (a SolidWorks dialog waiting for an answer), its job folder and marker stay, and the next
SolidWorks import waits for it to exit rather than drive SolidWorks alongside it. A cancel that
lands while the job's files are still being copied finds no folder for its marker yet, so the
server checks again once the copy is done and starts no bridge.

A job folder outlives its bridge process, never the other way round. This holds when the server
stops too. Stopping writes the marker into the running job and waits up to two minutes for its
bridge. A bridge still stuck after that keeps its folder and marker, and the folder goes when that
process exits. If the server process ends first, the folder stays in the job root. A stop during the
first conversion leaves running a SolidWorks that conversion started: the server learns it owns
one only from a finished conversion's result.

The slot only covers one server. The bridge also holds `bridge.lock` in the job root, open with no
sharing, for as long as its process runs, and Windows releases it however the process exits. A
bridge from a restarted Cadsense, or from a second one on the same machine, waits there for the
earlier bridge, checking its own cancel marker every quarter second. A bridge that finds its marker
before it gets the lock exits without a result and without touching SolidWorks. It creates its
`out` folder only once it holds the lock.

Quitting is the server's decision, made while holding the slot. Whenever a job ends or a waiting
import is cancelled, the server takes the slot and checks again. If nothing is waiting and Cadsense
owns the running SolidWorks, it runs the bridge in quit mode. Quit mode attaches with
`CreateInstance`, since `GetActiveObject` cannot see a SolidWorks that COM started, and quits it only
if its process is the one Cadsense started (or one the attach itself had to start) and no document
is open in it. A SolidWorks that COM started does not exit on its own when its last client does. A
graceful server stop runs quit mode once more, in case the last check was cut short.
Job folders are removed when their job ends. One that SolidWorks still holds open is retried after
each later job.

- Opening hidden from the start (`DocumentVisible(false)`) is avoided on purpose: such documents
  have no display data, and exporting their parts crashes SolidWorks. Hiding the window right after
  opening works, so a user's open SolidWorks shows the window for a moment at most.

### Configurations

A SolidWorks file opens in the configuration it was saved in, which Cadsense calls `default`. The
project imports its linked file that way, and a new thread opens that root. Project settings shows
the Configuration field when a SolidWorks file is chosen (never for STEP or IGES). A name typed
there, exactly as SolidWorks spells it, opens that configuration instead: the bridge checks it is
one of the file's own, then shows it before the walk and the exports.

Each configuration is a root of its own, with its own root ID, snapshots, rollback, and comments.
The `default` root ID is the one local files had before configurations, so existing snapshots keep
their root. Reuse stays within a root: unchanged files reuse that configuration's latest snapshot,
and part keys already include each component's configuration. The CAD panel names two roots of one
file `file · configuration`, and its Sync button syncs the shown root in its own configuration.

- A configuration the file does not have fails, naming the file, the configuration, and up to
  five of the file's configurations. Nothing falls back to the saved configuration.
- `default` always means the saved configuration, even in a file with a configuration named
  `default`.
- A sync of a STEP or IGES file in any configuration but `default` is rejected (`invalid-root`).

### Materials and mass

For each part it exports, the bridge reads the material assigned in the configuration its
component uses (`PartDoc.GetMaterialPropertyName2`) into `metadata.material.displayName`, and the
mass of that configuration (`ModelDocExtension.CreateMassProperty`, system units, so kilograms)
into `metadata.massKg`. `cad_hierarchy` and `cad_find_parts` read them as they read Onshape's.

SolidWorks gives every part a mass, even one with no material: it then uses a default density, or
whatever density an old file stored. That mass is a guess, and a missing `massKg` means unknown,
not zero. So the rule is:

- A part with a material gets its mass.
- A part with no material gets a mass only if the user overrode it in Mass Properties.
- Any other part has no `massKg`, even when SolidWorks shows one. In the tutorial samples,
  `bearing.sldprt` stores a steel density but no material, so it has no mass.

A mass that is not a finite, non-negative number is dropped. A failed read leaves the part without
material or mass rather than failing the conversion.

### Failure modes

| Failure                                                | Result                                                              |
| ------------------------------------------------------ | ------------------------------------------------------------------- |
| Not on Windows or WSL, or SolidWorks not installed     | Fails saying SolidWorks is needed, or to save a STEP copy instead   |
| A file the assembly uses is not in the folder          | Fails before SolidWorks starts, naming the missing files            |
| The assembly uses virtual components                   | They are not required as files; real files they use still are       |
| Assembly with no readable file list (pre-2015, broken) | Fails before SolidWorks starts: SolidWorks 2015 or later is needed  |
| Two files in the folder share a referenced name        | The one in the assembly's directory wins, then the first by path    |
| The picked assembly alone is over 512 MiB              | Fails before reading it                                             |
| Files over 512 MiB in total                            | Fails before reading them                                           |
| A same-named file is open in SolidWorks                | Fails asking to close it; the user's document is not touched        |
| SolidWorks cannot open or export the file              | Fails with SolidWorks' error; preferences restored, copies removed  |
| A part with only sketches                              | Left out of an assembly; on its own it fails as having no geometry  |
| Conversion running after 30 minutes                    | The bridge stops between parts and cleans up; fails as timed out    |
| Cancel during the conversion                           | The bridge stops between parts, closes its documents, and cleans up |
| Cancel while SolidWorks stays blocked                  | Cancelled after 2 minutes; the next import waits for the bridge     |
| Cancel while the job's files are being copied          | No bridge starts; the job ends cancelled                            |
| A waiting import is cancelled                          | A SolidWorks Cadsense started quits once the running job ends       |
| The server stops while a bridge runs                   | Marker written; folder kept until the bridge exits (2-minute wait)  |
| A restarted or second Cadsense converts meanwhile      | Its bridge waits for `bridge.lock` until the earlier bridge exits   |
| Unchanged files synced again                           | The latest snapshot is reused; SolidWorks does not start            |
| A configuration the file does not have                 | Fails naming the file, the configuration, and the file's own        |
| A part with no material and no mass override           | No `massKg`: the mass SolidWorks shows comes from a guessed density |
| One part of an assembly changed                        | New revision; only that part is exported and tessellated again      |
| Server killed mid-conversion                           | A SolidWorks Cadsense started and the job folder may stay behind    |

## Limits

- The changed-file check keys its cache on size and mtime, so a rewrite that keeps both (two saves
  in the same mtime tick, with the same length) is missed until either moves.
- Meshes come back in world coordinates, so moving a part between exports reads as
  `geometry-changed` in `cad_diff`, not `moved`. Both outdate comments the same way. SolidWorks
  imports place parts by their component transforms instead, so moves read as moves there.
- Occurrence IDs come from names (STEP product names, SolidWorks component names), so renaming a
  component reads as removed and added in `cad_diff`, not `renamed`, and outdates its comments.
- Mass, materials, and hidden flags are not read from STEP. Part colors are. SolidWorks files
  carry materials and known masses (see [Materials and mass](#materials-and-mass)). SolidWorks
  imports have their own profile (`SOLIDWORKS_IMPORT_PROFILE`), versioned with what the bridge
  reads, so a snapshot converted before materials were read is converted again in full at the next
  Sync instead of being reused.
- A part derived from another part (a mirrored part, Insert Part) converts from the geometry saved
  in it. Only the files an assembly lists are copied and hashed, so a change to the base part shows
  once the derived part is opened and saved in SolidWorks.
- SolidWorks files need SolidWorks on the machine running the Cadsense server (or its Windows host,
  for WSL). Component appearance overrides set in an assembly, and assembly-level features such as
  cuts, are not carried over: each part looks as it does in its own file. Other native formats
  (Fusion, Inventor) are not supported. Export STEP.
- A large assembly takes minutes the first time: the 312-component robot above exports 87 parts
  and tessellates 6.8 million triangles. Later syncs reuse every unchanged part.
- A STEP file over 8 MiB splits into shards. A few large parts can mesh slightly finer in a shard
  than in the whole file, because occt's mesher reads the bounding box of everything it is given.
  The three FRC exports in [Measurements](#measurements) matched byte for byte. A 47 MB Onshape file
  peaks near 5 GB in total across its workers.
- occt workers share `OCCT_WORKER_PERMITS` permits across all imports, shards, and SolidWorks
  parts (see [Worker cap](#worker-cap)). A worker's memory grows with its
  part: that robot's 62 MB power distribution hub export peaks at 2.7 GB on its own, and a whole
  import of it, holding every file and export, passes 3 GB even with one worker.

## Verify

`LocalCadProjects.test.ts` runs the real orchestration engine, projections, snapshot store,
`CadUserOperations`, and occt worker against `testFixtures/dm1-id-214.stp` (CAx-IF test model, see
`testFixtures/README.md`) in a temporary folder. Generated SolidWorks containers cover missing files,
pre-2015 assemblies, and a machine without SolidWorks. A scripted bridge covers configurations as
roots, a missing configuration, and material and mass carried over a skipped part. With
`CADSENSE_SOLIDWORKS_DIR` and `CADSENSE_SOLIDWORKS_ASSEMBLY` (and optionally
`CADSENSE_SOLIDWORKS_EMPTY_PART` and `CADSENSE_SOLIDWORKS_CONFIGURATION`) set, it also drives the
real SolidWorks: a conversion, an unchanged sync, a changed part re-exported alone with every
other part's metadata kept, a missing part, a part with only sketches, and another configuration.
Each part's mass is checked against its material's density times its mesh's volume.
`samples/tutorial/smartcomponents/pillow_block.sldasm` with `NPD-16` has both materials and
configurations. `LocalCadDraft.test.ts` covers how the manifest maps material and mass.

`apps/server/scripts/local-cad-import-timing.ts` times `LocalCadImport.acquire` on a real file with
the real bridge and store, on a fresh data directory, and appends each run to `timings.jsonl`.
Run it on the same file before and after a change to compare.

`apps/server/scripts/local-cad-project-e2e.ts` runs the dev app on a fresh data directory and drives
headless Chromium through the dialog, the first import, the CAD panel and its heading's Open file,
a re-export with Sync, project settings, a second file in the folder that gets its own project,
the first file added again (which opens its chat), and a removal from the sidebar that keeps the
imported CAD, then a restore from CAD storage while the second project shares the folder. With `--ask` and `--model` it also sends a prompt to a real
agent. With `--solidworks` it converts real SolidWorks files, one project folder per case,
including a part converted while a user's SolidWorks session is open and must stay open. It keeps a
screenshot per step, the dev log, and `summary.json` under `--out`. It starts from a corrupt file so
the panel's file prompt has to recover, through the browser file menu. The dev server runs under
`node --watch`, whose workers post their own messages on the parent port; only this run covers that.

`apps/desktop/scripts/local-cad-file-picker-e2e.mjs` covers the native dialog in the dev desktop
app. It stubs Electron's `dialog.showOpenDialog` in the main process, records the options it was
called with, adds a plain folder project, presses Pick a file, and waits for the model. The WSL path
translation is shared with the folder picker but only runs on a Windows host, so this Linux run does
not cover it.
