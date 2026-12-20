# Onshape download request experiments

September 22, 2026. Baseline commit: `a15db1a2847f0de18bcfa7103fb015b763007628`.

The supplied assembly now downloads in **9 live API requests**, down from the
intermediate 56-request implementation and the original 222-request replay.
An unchanged live sync uses **1 request** and returns the same snapshot.
The cold acquisition took 54.9 seconds. This excludes browser rendering.

## Input and request counts

The source is document `e5fd6dd412a8653a52ad3252`, workspace
`1cc3344ea68c679223cb7558`, element `e46921a75b1bb6cff79888e0`.
Every comparison uses microversion `00bc99fc702d682d31e0d064`.

| Cold acquisition operation                     | Requests |
| ---------------------------------------------- | -------: |
| Pin and verify the workspace revision          |        2 |
| Read assembly identities and placements        |        1 |
| Read expanded BOM appearance, material, mass   |        1 |
| Submit, poll, and download one 3MF export      |        3 |
| Fetch ambiguous geometry in two studio batches |        2 |
| Total                                          |    **9** |

The real acquisition, connection, signer, transport, parsers, and disk store ran
against Onshape with empty experiment storage. No responses were replayed in the
live cold run. Counts exclude the runner's separate connection-verification call.
Credentials stayed in memory. The experiments did not write to the Onshape
document, production storage, or daily-driver state.

The runner's first live comparison rejected `-0` versus `0` in transforms after
the importer had published successfully. The comparison now treats these as the
same number. A complete replay of that live recording passes the nine-request
assertion. A separate live unchanged sync took 0.416 seconds and returned the
published snapshot `7b69a5ed-442a-4a23-8404-b98702b7f5f6`.

## Changes from the PoC comparison

The `AadiJo/cadsense` PoC at commit
`e65516921a5843c3c5413f71fd585fa846c45bd7` downloads one grouped, coarse,
meter-unit 3MF archive. Replaying its actual sync service used four requests:
one submission, two polls, and one download. It does not acquire native occurrence
identities, repair missing opacity, or fetch ambiguous source geometry.

The production importer now uses the same single-export approach. It keeps the
existing per-face color parser and obtains source identities separately. Names or
array order never resolve ambiguous source parts.

- `OnshapeSnapshotMetadata.ts` reads one expanded BOM, requesting name, appearance,
  material, and mass columns. The live response supplies all 153 required parts exactly.
  Rows must match document, pinned revision, element, part ID, and configuration.
  `distinctConfigurations` handles BOM rows that collapse metadata-equivalent
  configurations. Ambiguous, malformed, conflicting, or missing rows retain the
  studio fallback. Authentication and quota errors stop acquisition.
- `OnshapeBulkAcquisition.ts` extracts 100 source geometries directly from 3MF.
  It downloads the remaining 53 in two source-ID studio batches instead of starting
  another whole-assembly export. Failed or partial batches fall back only for their
  unresolved parts. Batches retain the existing synchronous angle and chord
  tolerances, immutable source revisions, and face appearances.
- New exports wait 20 seconds before the first status poll. Resumed jobs are
  checked immediately. Polling remains bounded and checkpoints remain resumable.
- A first sync submits the export before the BOM read, then reads the BOM and downloads
  composite parts' source geometry while Onshape exports. The requests stay the same, with
  at most two in flight. A job submitted this way is saved with `metadataPending`, so a
  sync that resumes it reads the BOM again instead of exporting again. When a previous
  snapshot's assets could be reused, metadata decides whether to export, so the BOM is
  read first as before.
- Source batches for bodies the archive lacks download two studios at a time, and one
  studio's batches in turn. Which bodies those are is known only after the download. On
  December 20, 2026, two batches of one 96-part studio took 13.8 s and 20.5 s side by side.
  One after the other, in an earlier sync, they took 11.2 s and then 1.0 s.
- Bulk geometry uses two-sided materials, including synchronous fallback geometry.
  Profile `onshape-3mf-coarse-meters-z-up-opacity-v3` distinguishes the changed
  representation from cached older snapshots. Historical snapshots stay immutable.

The BOM does not supply Part Studio `isHidden`, `isMesh`, or `configurationId`.
These optional metadata values remain null. Occurrences still determine assembly
visibility. The BOM does supply `partIdentity`. Suppressed-part metadata can remain
null. No rendering or review identity depends on the omitted fields in this checkout.

## Part mass

September 27, 2026. Adding the BOM Mass column (`57f3fb8efa3416c06701d626`) kept the
live cold import at 9 requests and the unchanged sync at 1. The BOM response grew from
284 KB to 291 KB. Onshape returns mass as text in document units, such as `0.903691 lb`,
from material density or a manual override. The importer stores kilograms and omits
blank, malformed, or unknown-unit values.

94 of 153 required parts have a mass, including vendor parts with overrides and no
material. The other 59 have neither a material nor an override, so no API route can
supply their mass. `cad_hierarchy` reports mass for 353 of 419 unsuppressed part
occurrences, totaling 14.04 kg (30.95 lb) of known mass. Subassembly BOM rollups are
null when any child lacks mass, so the importer does not store them. Center of mass
and inertia columns were null for every row and are not requested.

Snapshots acquired earlier have no mass. An unchanged sync reuses them, so mass appears
after the document next changes. This run's artifacts are in
`.cadsense/request-experiments/part-mass-live/`, with `hierarchy.json` from walking
`cad_hierarchy` over the stored manifest. The earlier `bom-targeted-live` recording no
longer replays, because the BOM query now includes the Mass column.

## Changed syncs

November 8–9, 2026. Document `09b200c27afe613145d0d59f`, workspace `5aa10df555892630f7d012b9`,
element `8b00bbb271a79c94ff741d94`, microversion `4b1c2dbc4a5dfc928f452d30`.

The installed app spent 11 requests on every sync after a document edit, the same as a cold
import. A new microversion discarded the whole checkpoint. The first Sync click also ran a
2-request catalog discovery, so a first import cost 13.

| Sync                              | Before | After | Requests after                                          |
| --------------------------------- | -----: | ----: | ------------------------------------------------------- |
| Catalog discovery                 |      2 |     1 | elements                                                |
| Cold                              |     11 |    11 | definition, BOM, elements, export (4), 4 studio batches |
| Unchanged                         |      1 |     1 | definition                                              |
| Assembly-only edit                |     11 |     2 | definition, elements                                    |
| Edit to a 6-part studio           |     11 |     4 | definition, elements, BOM, 1 studio batch               |
| Edit to the 96-part studio        |     11 |     5 | definition, elements, BOM, 2 studio batches             |
| Edit affecting every studio       |     11 |     7 | definition, elements, BOM, 4 studio batches             |
| Cold, another project, same links |     11 |     7 | definition, BOM, elements, 4 studio batches             |
| Subassembly root, same revision   |     11 |     2 | definition, BOM                                         |

The export is submit, poll, revision check, and download.

How each saving works:

- A workspace assembly definition reports `rootAssembly.documentMicroversion`, so it replaces
  the first revision check. The live `/w/` and `/m/` responses were byte-identical.
- Geometry keys pin each source revision. Linked documents are versioned, so their keys survive
  workspace edits and are shared by every project.
- Each Part Studio's element `microversionId` is its revision. A scratch-document experiment
  (`element-revision-lab/`) measured what changes it. Renaming a part, changing its appearance,
  editing the Feature Studio its feature uses, and adding a feature each changed that studio
  and the studio deriving from it. Nothing changed unrelated elements. Across this document's
  last 50 edits, all assembly edits, only the assembly and its BOM element changed.
- Acquisition records a revision per root-document studio. It also folds in element kinds not
  measured, such as Variable Studios and imported files. Parts of unchanged studios carry their
  previous geometry and metadata forward. Part properties change the studio revision and linked
  versions never change, so when every part carries forward, the BOM is not read.
- A changed revision keeps the last completed checkpoint until a newer one replaces it, and a
  failed or outdated export writes it back, so a failed sync does not lose what it can reuse.
- Element revisions are read whenever a root has a baseline to keep, even when another root
  already stored every part at this revision. Versioned instances of root-document parts carry
  forward by geometry key, never by studio.
- When the parts still missing span few studios, acquisition fetches them directly: one request
  per studio, in batches of at most 64 parts. It does this whenever that costs no more than an
  export's submit, poll, download, and workspace revision check. Larger groups no longer fall
  back to one request per part.
- Discovery lists elements at the workspace and derives its unused catalog revision from them.

Every phase matched the original snapshot's nodes, parts, metadata, and dependencies. Assets are
byte-identical except refetched studios, which use the synchronous tessellation: after an edit
to every studio, 1,263,720 triangles and 44.6 MB instead of 1,072,754 and 37.5 MB.

Rejected:

- A BOM read at `/w/` cannot replace the post-export revision check. It reports no
  `documentMicroversion`, and its rows use `wvmType: "w"`, so no metadata matched.
- Translation status responses carry no microversion. The connection policy allows exports only
  at `w` or `v`, as Onshape documents, so exporting at the pinned microversion was not tried.
- `documenthistory` at a microversion returns 400.
- Recording discovery's element list on a cold sync saved one request, but that list can predate
  the pinned revision. If an undo then restored an earlier element revision, a later sync could
  carry newer geometry forward. Recorded revisions now always come from the pinned revision.

Artifacts: `target-baseline-live/` (11 and 1), `target-v6-live/` (every row above),
`target-v6-replay/` (the same counts offline), `element-revision-lab/` (the scratch-document
edits), and `element-mv-research/`. Earlier runs are kept for comparison.

## Merged bodies in archive objects

November 14, 2026. Document `05760c4d8b40fba37db8fa48`, workspace `f31b499c519e8471cced93dc`,
element `b53dde24ab8b46d679af9944`, microversion `de54642171d191b245abc54f`. 467 required parts,
1,362 nodes.

Onshape's 3MF export can write several bodies of one Part Studio as a single object named after
one of them. In this archive the object `Screw, 10-32 X 2.25, 91251A354_91251A354_2` holds three
screws. The parts `…91251A354` and `…91251A354_1` have the same placement and no object. The
importer matched the object to `…_2` by name and placement and stored all three screws as that
part. 12 of 467 assets were wrong this way, in two imported vendor studios. Each merged object
holds copies of one shape, with per-body triangle counts within 10 of each other. Copies alone do
not cause it: two brass inserts of equal size and triangle count in the same studio have an
object each.

`readOnshapeThreeMf` now accepts an object as a part only when every part of the same Part Studio
at that placement has an object of its own. The other parts of that studio at that placement use
the pinned Part Studio read. That read already runs for the part without an object, so the rule
adds a request only when a batch passes 64 parts.

|                                         |    Before |     After |
| --------------------------------------- | --------: | --------: |
| Parts taken from the archive            |       278 |       214 |
| Parts read from Part Studios            |       189 |       253 |
| Assets holding another part's bodies    |        12 |         0 |
| Requests, with the connection check     |        28 |        29 |
| Unique-asset triangles                  | 5,196,940 | 5,419,132 |
| `cad_checks` mesh-interference findings |       708 |       569 |
| `cad_checks` gear-mesh findings         |        18 |        22 |

Exactly 12 bounding boxes changed, and each now matches a direct read of its Part Studio. The
other 52 parts that moved to a studio read kept their bounding boxes within 0.6 mm, and 403
assets are byte-identical. Profile `onshape-3mf-coarse-meters-z-up-opacity-composite-source-v5`
keeps the old assets from being reused.

The rule assumes a merged object only holds bodies of one Part Studio. All 12 did. Parts of other
studios at the same placement stay on the archive.

## Geometry and appearance

Both versions retain **577 scene nodes, 196 source-part records, and 153 assets**.
Occurrence IDs, parents, source references, configurations, transforms, suppression,
and visibility match. Geometry keys change only with the explicit profile version.
Names, body types, materials, and authored appearance match for every required part.
The transparent Origin Cube retains opacity `64/255`. The 3MF archive alone makes
that cube opaque, so removing the appearance read would regress the model.

The geometry checks use Three.js's glTF loader and actual stored assets:

- 101 assets have exactly equivalent decoded geometry, normals, and materials.
- 45 retain their geometry and colors, with back-face rendering enabled to match
  the archive's two-sided behavior.
- Six receive denser tessellation. Bidirectional tests sample every vertex, edge
  midpoint, and triangle centroid by material. The largest sampled surface
  difference is **0.062756 mm**, below the existing 0.5 mm synchronous chord tolerance.
- One asset changes because the old assembly glTF assigned a complete composite
  mesh to constituent `KFDE`. The studio response supplies that constituent's
  actual 252-triangle mesh instead of the duplicated 9,388-triangle mesh.

The composite check compares the removed mesh against the retained source parts
at the same placement, parent, and visibility. Same-color surfaces agree within
0.041509 mm. Its 1,952 exporter-default gray triangles overlap the unchanged,
authored blue `KFrE` geometry within 0.001415 mm. Removing the duplicate exposes
that existing authored color. This is **not pixel-identical output**, nor a loss
of those surfaces. The report retains the failed per-part comparison alongside
the scene-coverage evidence instead of hiding the difference.

Total unique-asset triangles increase from 775,351 to 863,327. These are mesh
comparison results, not manufacturing accuracy guarantees or a browser benchmark.
Sampling does not establish an exact surface-distance bound between sample points.
Other assemblies can require more batches, polls, or metadata fallbacks.

## Rejected approaches

The earlier `/assembly-debug` metadata request returned either 184 nodes or only
43 for the same revision. The incomplete response caused the 56-request run.
Expansion flags and linked-subassembly probes did not make that tree reliable.
The expanded BOM returned all required appearance in one response.

Adding `includeExportIds` did not provide usable source IDs in 3MF. The importer
therefore keeps the native assembly definition and targeted source-ID geometry.
The PoC parser also discards triangle-level color overrides already present in
the archive. That parser behavior was not adopted.

Nine is the measured count for this assembly, not a universal minimum. This
implementation cannot reduce a cold export to one call: it submits and downloads
an asynchronous job, and retains revision, identity, and appearance checks.

## Verification and evidence

Importer regressions were run red before their implementation. They cover BOM
configuration matching, partial or conflicting metadata, revision mismatches,
opacity, targeted geometry, oversized and partial batches, quota failures,
poll timing, interruption recovery, and unchanged sync.

Final checks pass: 175 Onshape tests, 124 CAD tests, 219 contract tests, server and
web typechecks, scoped lint, and formatting.

The ignored `.cadsense/request-experiments/` directory retains:

- `bom-targeted-live/`: all nine live requests, responses, manifest, and assets.
- `bom-targeted-live-unchanged/`: the one-request live unchanged-sync result.
- `bom-final-replay/`: successful cold and unchanged replay with a nine-request assertion.
- `bom-targeted-live/fidelity.json`: strict decoded geometry comparison for all assets.
- `bom-targeted-live/surface-fidelity.json`: sampled surface, material, and duplicate-coverage checks.
- `surface-fidelity.mjs` and `geometry-tools/`: the local surface audit and its
  Three.js and `three-mesh-bvh` dependencies.
- `poc-replay/`: execution of the PoC's actual sync service and parser.

Artifacts contain CAD data, not credentials or authorization headers. Earlier
`baseline-offline`, `optimized-live`, and `bulk-first-live-complete` directories
retain the 222-, 78-, and 56-request comparisons. None is presented as the final result.

See [the runner reference](../../scripts/onshape-request-experiment.md) for commands.
