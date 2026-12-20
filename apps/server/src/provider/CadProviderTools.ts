import {
  NATIVE_FEATURES,
  CAD_CAPTURE_SIZE,
  CAD_TOOL_INPUTS,
  CadCheckFinding,
  CadChecksResult,
  CadCommentsListResult,
  CadHash,
  type CadFindPartsEntry,
  CadViewError,
  type CadViewState,
  type ThreadId,
  type TurnId,
} from "@cadsense/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import type * as JsonSchema from "effect/JsonSchema";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import { CAD_DRAFT_DECLINE_RULE } from "../cad/CadChecks.ts";
import { CadViewing, type CadAgentTools } from "../cad/CadViewing.ts";
import { placeCadDrafts } from "./CadCheckPlacement.ts";
import {
  type CadDraftLedger,
  makeCadDraftLedger,
  presentRemaining,
  recordCadChecks,
  remainingDrafts,
  settleDrafts,
  preparePublication,
  currentCatalogVersion,
  presentPending,
  followUpMessage,
  recordPublished,
} from "./CadCheckBackstop.ts";
import { acceptShortIds, makeCadShortIds } from "./CadShortIds.ts";

// cad_update_view bumps the view revision, so agents that keep cad_context's revision fall behind.
const REVISION_NOTE =
  "expectedRevision is the view's current revision: cad_context's at first, then the revision the latest cad_update_view returned. A revision-conflict error names the current revision and snapshot; retry with them.";

const descriptions = {
  cad_comments_list:
    "List this chat's CAD findings, including reviewed findings, before publishing. Paginate with the returned catalogVersion/cursor. Reuse unchanged findings without reopening them. A comment with outdated set describes a part that was removed, moved, or reshaped in the current model: re-verify it before proposing resolution or a follow-up.",
  cad_comment_locate: `Pick candidate surface locations from a specific retained capture. Input: {captureId,picks:[{pickKey:"hole-1",intendedOccurrenceId,x:530,y:456}]}. All four pick fields are required. x/y are original-image pixels with top-left origin (${CAD_CAPTURE_SIZE.width} by ${CAD_CAPTURE_SIZE.height}), not pixelX/pixelY. A pick that misses moves to the nearest pixel within 64 where the intended part is visible; the result's pixel says where. Use the occurrence ID from cad_hierarchy. A hit is not semantic verification: an opening may hit an inner wall. Inspect candidates before publishing precise targets; if input is rejected, correct the fields identified in details and retry.`,
  cad_comment_inspect:
    "Receive an annotated alternate view of candidate locations. Visually verify each surface and depth. Publish verified screw holes as separate precise comments; do not group them into a whole-part finding because other candidates are occluded. Inspect remaining candidates individually to choose a better angle, or capture a closer alternate view and locate a reliable rim. Render errors require retry, not a claim that precise location is unavailable. Use a whole-part target when the issue concerns the whole part, such as a duplicate or misplaced part, or after attempts to locate and verify the specific spot remain uncertain. This does not move the user view.",
  cad_comments_publish: [
    "Before publishing, check each comment against the CAD review instructions: one useful issue at its marked location, consistent with the intended motion, supported by observations rather than assumptions, and written so the user understands the next decision without the chat. Rewrite comments that fail this check; drop only findings you cannot support.",
    'Publish complete verified findings incrementally. Input: {expectedCatalogVersion,items:[{kind:"new",publicationKey,inspectedSnapshotId,title,body,severity,category,targets:[{kind:"point",label,candidateId,inspectionId,confirmationReason}]}]}. Each new item requires all eight fields shown. Use expectedCatalogVersion from cad_comments_list and inspectedSnapshotId from the inspected cad_capture.snapshotId (or cad_context.state.snapshotId for a whole-part finding).',
    "severity rates the consequence to the mechanism: blocker breaks function or safety, concern likely causes a problem, question needs the designer's answer, nit is cosmetic. category names the lifecycle stage the finding affects: interference (parts collide or rub), access (tools, service, or removal), assembly (fastening and build order), wiring (cable routing and strain), structure (stiffness, load, or mounting), manufacturing (making the part), or other.",
    'Precise targets require successful cad_comment_locate then cad_comment_inspect and your visual confirmation of the alternate image. When the precise location cannot be verified, targets may instead contain {kind:"part",label,occurrenceId,preciseLocationLimitation}. The limitation belongs inside each target. Use targets (an array), not target; valid target kinds are point and part, not whole-part. Do not invent coordinates or verification IDs.',
    'To reuse: {expectedCatalogVersion,items:[{kind:"reuse",publicationKey,inspectedSnapshotId,reuseCommentId}]}. A new finding may also include link:{kind:"correction"|"follow-up",commentId,explanation} for materially new evidence. Published content and review state cannot be edited by the agent.',
    'When a newer model shows an open comment was addressed, propose resolution: {kind:"propose-resolve",publicationKey,inspectedSnapshotId,commentId,explanation}. The inspected snapshot must be newer than the comment\'s and the explanation must cite what you verified in the new geometry. The user confirms; the comment stays open until then. Comments listed with outdated set need this re-verification first.',
    `Only when the user asks for a fix, attach one to an open comment of this chat: {kind:"propose-fix",publicationKey,inspectedSnapshotId,commentId,options:[{runId,title,tradeoff?,recommended?}] (3 at most),question?}. Publish the finding first if no comment covers it. Each runId is a cad_featurescript_preview run from this chat whose feature ran and whose checks all passed, at least one of them failing or having no reading before the fix (otherwise the item is refused with checks-prove-nothing). title (160 characters at most) is the instruction the student follows in Onshape: the edit or feature, the part, the values, and which edges or faces to select in words they can find, such as "Fillet the 4 inside corners of the pocket to 3 mm". The card and preview letter each selection of the last step (a, b, ...), so the title can refer to them: "select face a". The user's card lists each step's inputs in the Onshape dialog's words, so when the title is an edit of an existing feature, say in the title or tradeoff that the Move face fields only reproduce the check. Offer a second option only when a real tradeoff decides between them, and ask the user which: every option then needs its tradeoff (500 at most) and its own run, the item a question (1000 at most) saying what the user decides, and the option you would choose recommended:true, listed first. A fix stores only the script's own file, so a custom script that imports workspace modules or is over 64 KB is refused, as is an option over about 256 KiB: prefer native steps. The fix is stored on the comment for the user to review and preview on the model; nothing changes in their CAD. A later propose-fix on the same comment replaces its fix.`,
    "To publish cad_checks drafts exactly as offered, pass publishDrafts:[publicationKey]; expectedCatalogVersion and items may then be left out. Results list remainingDrafts: proven defects no comment covers yet.",
    CAD_DRAFT_DECLINE_RULE,
    "Check every result: tool completion does not mean publication succeeded. For invalid-input, correct the fields identified in details and retry; failed items did not publish. Retry identical successful requests with stable publicationKey values. Empty holes alone do not prove screws are required: describe the evidence and uncertainty accurately.",
  ].join(" "),
  cad_context:
    'Read your private CAD view revision, state, and locally available scene roots. Start CAD reviews here and inspect the downloaded model with the CAD tools. For a local CAD file, localFileStatus "changed" means the file on disk was saved or re-exported after this model was imported: say so before reviewing, and ask the user to press Sync in the CAD panel once you finish, since CAD cannot sync while you run.',
  cad_hierarchy:
    "Read a bounded page of the selected CAD component tree with occurrence visibility. Input: {parentOccurrenceId?, cursor?, limit?}; omit parentOccurrenceId for the top level. Every entry on a page is a direct child of the page's parentOccurrenceId. A page may hold fewer entries than limit to stay small, so follow nextCursor. Part entries include material and massKg when the CAD source records them; a missing massKg means unknown, not zero. Mass is per occurrence, so sum parts yourself and say which have no mass.",
  cad_checks: [
    'Run deterministic checks over every unsuppressed part in the selected root and read a page of findings with occurrence IDs. Input: {expectedRevision, checks?:["drivetrain","mesh-interference","overlapping-bounds","coincident-instances","degenerate-geometry","compression","travel"], compression?, travel?, cursor?, limit?}. Default: everything except overlapping-bounds and travel.',
    REVISION_NOTE,
    "drivetrain findings come first. They trace power from each motor through recognized gears, belts, chains, and shafts, check gear center distances and belt or chain lengths, and find shafts with no bearing. A drivetrain finding with problem: true is a verified defect in the model as drawn: comment on each one.",
    "The first page also returns drafts: one ready cad_comments_publish item per proven defect (drivetrain problems, spinning parts running into other parts, and near-total duplicates). Where the checks prove the spot, the draft already has an inspected point target, and draftImages names the image attached to this result that shows its marker: look at it before publishing. Other drafts have whole-part targets as a fallback. Reword them for the student, replace a whole-part target with a located and inspected point when the problem sits at one spot, add expectedCatalogVersion from cad_comments_list, and publish them.",
    CAD_DRAFT_DECLINE_RULE,
    "mesh-interference lists part pairs whose solids actually intersect, with a plain-language reading of each, ordered so likely duplicates and real collisions come before overlaps inside one subassembly, squeezed game pieces, and fastener threads. Intended fits touch at zero volume. coincident-instances lists duplicate placements of one part; degenerate-geometry lists parts with unknown or near-zero bounds.",
    "Treat each duplicate or collision reading as a problem to explain, not a hint: capture the pair isolated and say what is wrong or ask why it is intended. summary.meshUnknown counts parts that are not closed solids; request overlapping-bounds for bounding-box leads on those. Read summary.budgetExhausted to know whether every pair was evaluated. Each page states every selected check's explanation once in explanations; a page may hold fewer findings than limit to stay small, so follow nextCursor.",
    'compression and travel check the assembly against intent the designer stated, as a double check for the user. compression measures how far each roller or wheel presses into a modeled game piece; when the brief or the user states the compression, pass it per roller as compression:{minimumMeters,maximumMeters}. Cadsense cannot read mates, so travel moves parts only when you state the range: when the brief or the user gives one, pass travel:[{motion:"rotate",name?,movingOccurrenceIds,pivotOccurrenceId,axis:[x,y,z],fromDegrees,toDegrees}] (a pivot shaft or bearing, a world hinge direction, positive by the right-hand rule) or [{motion:"slide",name?,movingOccurrenceIds,direction:[x,y,z],fromMeters,toMeters}], positions relative to the modeled pose, with assembly or part IDs from cad_hierarchy. List everything that moves with the mechanism: a part left out stays put and reads as hit. A call with compression or travel and no checks runs only those checks, so make it after the default call. It reports each part that stays put and is hit inside the range (collision, problem: true), the first part met past each end (stop), and ends nothing stops (no-stop). These checks never draft comments: ask the user to confirm each finding, since the range you passed is your reading of their intent.',
  ].join(" "),
  cad_diff:
    "Compare two retained snapshots of the selected root and list what changed: added, removed, moved (placement relative to the parent), geometry-changed, renamed, suppression-changed, and visibility-changed occurrences with IDs on both sides. targetSnapshotId defaults to the current snapshot; baseSnapshotId defaults to the newest earlier retained snapshot, such as the one earlier comments inspected, and baseSelection explains the choice. retainedSnapshots lists the bases available with createdAt and microversion. Page with nextCursor. Use it when earlier comments exist to focus on changed components and reuse unchanged findings; it changes no view state.",
  cad_measure: `Read bounded measurements at {expectedRevision,snapshotId}. ${REVISION_NOTE} Pick one mode and pass its fields: point-distance takes from and to; surface-clearance takes fromOccurrenceId and toOccurrenceId. A missing field for the chosen mode is invalid input; the other mode's fields are ignored. For points use {mode:"point-distance",from:{space:"world",point:[x,y,z]},to:{space:"part",occurrenceId,point:[x,y,z]}}. Coordinates are meters in original assembled Z-up world or part CAD coordinates before the occurrence transform. Points are caller-specified and unverified; never copy exploded display coordinates. For approximate unsigned triangle-surface separation use {mode:"surface-clearance",fromOccurrenceId,toOccurrenceId}, with part occurrence IDs from cad_hierarchy. Geometry uses original assembled placements regardless of visibility or explosion. Check status: unknown has no measurement. Positive surface distance does not exclude solid containment, and zero does not prove penetration. Results provide mesh provenance and uncertainty, not manufacturing tolerance.`,
  cad_find_parts: `Search the selected cached snapshot by its snapshotId. ${REVISION_NOTE} nameQuery and materialName are case-insensitive substrings; bodyType is a case-insensitive exact match. sourcePartKey finds repeated instances of the same source/configuration. kind defaults to part; use all to include assemblies. visibility defaults to all and uses effective visibility, including hidden ancestors, isolation and suppression. All supplied filters combine. Results contain stable occurrence IDs, sourcePartKey, material name, assembly paths, and bounds, the part's world box {min,max,size} in meters at its assembled placement (Z up, explosion ignored; null when suppressed, not a part, or unknown). No filters returns a bounded page. limit defaults to 25, maximum 50. Serialized results are capped at 64 KiB, so pages may contain fewer entries than limit. Continue with nextCursor and the same filters, limit, snapshot and revision; a view update voids the cursor, so search again without it. Order follows the immutable manifest. material is null when unknown; massKg is per occurrence and null means unknown, not zero. Text fields are capped at 256 characters; paths retain the nearest 16 ancestors, with truncation indicators. Reads only stored part bounds, never the network; the view is unchanged.`,
  cad_drive_options: [
    "Find stock FRC gears, pulleys and belts, or sprockets and chain that reach a target ratio, sized to the model. Call it whenever the user asks what ratio, gears, belts, or chain to use or how fast something will spin, even when the model has no drive parts yet; do not work out ratios or center distances yourself.",
    'Input: {expectedRevision, target, driverOccurrenceId?, drivenOccurrenceId?, centerInches?, motor?, rollerDiameterInches?, families?, driverBore?, maxStages?, tolerancePercent?, limit?}. target is {kind:"reduction",reduction} (above 1 slows the output), {kind:"output-rpm",rpm}, or {kind:"surface-speed",feetPerSecond}. Speed targets use the motor\'s free speed, from motor or from the driver part\'s name.',
    REVISION_NOTE,
    "Pass the motor, or the shaft it drives, as driverOccurrenceId and the driven shaft or roller as drivenOccurrenceId, both part occurrence IDs from cad_find_parts. The tool measures the center distance between their axes, which must be parallel, reads the roller's diameter for a surface speed, and keeps only drives that fit that center the way cad_checks judges gear spacing and belt length once they are modeled. Without parts, centerInches fixes the center; with neither, gears get their center and belt and chain stages are left open.",
    "Options that fit come first, fewest stages and closest ratio first. Single stages that miss a fixed center by under 0.5 in come last with fits:false and centerErrorInches, for a user who can move a shaft. Two-stage options at a center from the model give jackshaftPositions: the two places, in world meters, where the jackshaft axis can go. families defaults to all of gear-20dp, gear-32dp, htd-5mm, gt2-3mm, rt25, chain-25, and chain-35; driverBore keeps only first wheels sold in that bore, such as a motor shaft's (SplineXS, Falcon, 8mm).",
    "Parts come from ReCalc's current vendor catalog, downloaded from GitHub on first use and refreshed daily; capability-unavailable with details means it could not be downloaded and no earlier copy is saved, so tell the user rather than working out a drive yourself.",
    "Each stage gives the center distance to model, the belt's teeth or the chain's links, vendor parts with SKUs and URLs, and a ReCalc link that opens the same stage. Answer in chat with the top options, their centers, parts, and links, and the free-speed note; these are design suggestions, not CAD comments. Reads only the pinned snapshot; the view is unchanged.",
  ].join(" "),
  cad_update_view: [
    'Atomically update your private CAD view at expectedRevision. operations is an ordered array of tagged objects: {type:"select-root",rootId}, {type:"camera-preset",preset} with preset isometric (or iso), front, back, left, right, top, or bottom, {type:"camera-pose",pose}, {type:"fit",occurrenceIds:[]}, {type:"show"|"hide"|"isolate",occurrenceIds:[id]}, {type:"reset-visibility"}, or {type:"explode",amount:0..1}.',
    'You can use arbitrary camera angles and origins beyond the toolbar presets. camera-pose accepts {position:[x,y,z],target:[x,y,z],up:[x,y,z],projection:"perspective"|"orthographic",zoom:number}. Coordinates are CAD world coordinates in meters, with Z up. position is the camera eye; target is the point centered in the image and the orbit pivot. up controls image roll and must not be parallel to target-position.',
    "For relative adjustments, use state.camera.pose only when camera.kind is pose and camera.fit is null; otherwise capture first and use the returned cameraPose. To center on a point while preserving angle and distance, translate position by newTarget-oldTarget and set target to newTarget. To look at a point from a fixed eye, change only target. To zoom in/out, multiply/divide zoom (positive, at most 100000).",
    'For example: {expectedRevision:0,operations:[{type:"camera-pose",pose:{position:[0.2,-0.3,0.15],target:[0.02,0,0.01],up:[0,0,1],projection:"perspective",zoom:2}}]}. A camera-pose disables automatic fitting. A later fit recenters on the requested visible components (or all visible geometry for []) and resets zoom to 1, preserving the viewing direction and projection.',
    'Inspection operations replace their previous selection: {type:"highlight",occurrenceIds:[id]} applies amber highlighting; {type:"ghost",occurrenceIds:[id],opacity?:0.05..0.95} makes those subtrees translucent; opacity defaults to 0.2. Empty occurrenceIds clears that effect, and ghost needs no opacity then. {type:"section",planes:[{normal:[1,0,0],constant:0}]} replaces up to 6 clipping planes; [] clears sections. Normals must have unit length; constants are meters, bounded to ±1e9. A point remains visible when dot(normal,point)+constant>=0 for every plane. Planes use displayed world coordinates after explosion. Sections are uncapped mesh clipping, not CAD cuts or measurable geometry. Transparent front surfaces make point picking ambiguous; hide them or reset ghosting before locating a precise comment. {type:"reset-inspection"} clears highlight, ghosting, and sections without changing camera, explosion, or visibility.',
    "Use the returned revision for the next update, capture, or read that takes expectedRevision; the returned state lists hidden parts in hiddenOccurrenceIds. Changes remain private until captured.",
    "An invalid-operation error includes details naming the field or operation to correct; fix it and retry.",
  ].join(" "),
  cad_featurescript_preview: [
    "Run one of Onshape's own features, or a custom feature (FeatureScript), locally and see what it does, without calling Onshape. Use it after writing or editing a .fs file, to try a native feature, and, only when the user asks for a fix, to check that fix before a propose-fix.",
    `Input: {native or path, feature?, parameters?, before?, base?, view?, checks?}. native runs one of Onshape's own features by name: ${NATIVE_FEATURES.join(", ")}. path is a .fs file in the project workspace instead; feature names its defineFeature constant (default: the first one). parameters maps input ids to FeatureScript expressions evaluated in the script, for example {count:"8", diameter:"6 * millimeter", oppositeDirection:"true", face:'qContainsPoint(qCreatedBy(makeId("Base"), EntityType.FACE), vector(50, 30, 10) * millimeter)'}; unset inputs take their defaults. Run a native feature with only the inputs you know to read the rest from the summary.`,
    'Native inputs, named as in std. fillet: entities (edges), radius. chamfer: entities (edges), width. Locally a fillet is circular and a chamfer equal-distance: a conic or asymmetric fillet and a two-distance chamfer fail. shell: entities (the faces to remove), thickness, oppositeDirection ("false", the default, puts the wall inside the part; "true" adds it outside); isHollow "true" hollows parts, with no opening, instead of entities. moveFace: moveFaces, in one of two modes. moveFaceType "MoveFaceType.TRANSLATE" moves a face or a whole hole translationDistance along direction, a query for a straight edge or a flat face (its normal); oppositeDirection "true" reverses it. The default, OFFSET, moves each face offsetDistance (never negative) along its outward normal, which thickens a wall and shrinks a hole; oppositeDirection "true" sinks a wall and grows a hole. When unsure which way a direction points, preview both ways and keep the one whose check passes.',
    'before lists features to run first as Feature1, Feature2, ...; the previewed feature is the next one (Feature1 with no before), so qCreatedBy(makeId("Feature1"), EntityType.FACE) selects the faces a fix made. base is a STEP file in the workspace (exported from the Part Studio) whose bodies are created by makeId("Base"). For a fix, use the project STEP file the displayed model was loaded from: the viewer draws a fix on the model only when its base is the revision on screen. view picks the returned image: iso (default), top, front or right. To place geometry on a base, read the bounding boxes of its solids from a preview, not the STEP file. To find a feature, preview a native feature with no inputs: it errors, but each check still reads before. Without atLeast or atMost, evSurfaceDefinition(context, {"face" : qNthElement(qGeometry(F, GeometryType.CYLINDER), 0)}).coordSystem.origin (a point on the axis of that hole) and evPlane(context, {"face" : qNthElement(qGeometry(F, GeometryType.PLANE), 0)}).origin read as (x mm, y mm, z mm). A script can import another .fs file in the workspace by a path relative to itself, for example import(path : "wire-run.fs", version : ""); Onshape imports by element id instead, so tell the user to change that line when they paste the script into Onshape. Inline imported .fs code before a propose-fix.',
    'checks (up to 10) are read just before and after the previewed feature: [{label,measure,atLeast?,atMost?}]. measure is a FeatureScript expression in the file\'s scope with context bound; atLeast and atMost are expressions in its units such as "12 * millimeter"; without either, the reading must be true. A check states the finding, so it fails before the fix and passes after. A check with no reading before, such as the radius of faces the fix creates, counts as failing before. A measure that throws reads as no value, which fails. Select entities by what the fix leaves in place (a face it does not move, a geometry type near a point), never by a point on something the fix moves or removes, nor by makeId("Feature1"), which a re-exported model does not have, or the after reading has no value, as it will when the server reads the checks again on the model the student re-exports with the fix.',
    'Measures that run as written, where B is qAllModifiableSolidBodies(), F is qOwnedByBody(B, EntityType.FACE), and a point is vector(x, y, z) * millimeter; write each out in full. With several holes the hole measures read an arbitrary one: use qWithinRadius(F, holeCentre, r) for F, r wide enough to hold the hole after a move. Hole to edge: evDistance(context, {"side0" : qGeometry(F, GeometryType.CYLINDER), "side1" : qContainsPoint(F, pointOnTheEdgeFace)}).distance. Wall thickness, for a wall across y: evDistance(context, {"side0" : qContainsPoint(F, pointOnTheFaceThatStays), "side1" : qClosestTo(qParallelPlanes(F, vector(0, 1, 0), false), pointJustPastTheOtherFace)}).distance. Hole diameter: evSurfaceDefinition(context, {"face" : qGeometry(F, GeometryType.CYLINDER)}).radius * 2. Fillet radius: evSurfaceDefinition(context, {"face" : qWithinRadius(qGeometry(F, GeometryType.CYLINDER), pointOnTheCorner, r)}).radius, which has no reading before the fix. Sharp edge gone: size(evaluateQuery(context, qContainsPoint(qOwnedByBody(B, EntityType.EDGE), pointOnTheEdge))) == 0. Volume: evVolume(context, {"entities" : B}) with atMost in millimeter^3.',
    "Returns runId (cite it in a propose-fix), checks with before and after readings, passedBefore and passed, status, a summary of each feature's inputs, outcome and cause with file:line:column, failure (the first error and its line in your script), changes (the volume the previewed feature added or removed in mm^3 and how many faces it created), the resulting solids (base bodies included) with names set by setProperty, volumes in mm^3, bounding boxes in mm, and face, edge and vertex counts, and a PNG with the faces the previewed feature created in amber. INVALID means the script did not load: fix the reported lines. ERROR comes with its cause. STOPPED means it timed out or crashed.",
    "This runs Onshape's own standard library on OpenCascade, not Onshape: results usually match, so tell the user to confirm in Onshape. A cause like '@opImportForeign is not supported locally yet' is a gap in the local runtime, not a bug in the script.",
  ].join(" "),
  cad_capture:
    "Capture exactly expectedRevision as a PNG image and managed artifact. Returns cameraPose with the actual rendered position, target, up, projection, and zoom, including resolved preset/fit views. Reuse this pose in camera-pose to precisely recenter, change angle, or zoom, then capture again to inspect the result. Capturing does not change the view revision. The captured view is eligible for display to the user. render-* errors are rendering failures, not CAD being off: follow their details to recover.",
  cad_part_drawing:
    "Open print-ready shop drawings (one formal drawing per part, with a title block and hole table) for parts the user wants made. Shop drawings are for tubing, shafts (round and hex), and other parts cut from stock. Input: {snapshotId, occurrenceIds:[id], title?}. Pass part occurrence IDs from cad_find_parts or cad_hierarchy, or one assembly occurrence to draw every part under it that needs a drawing. For an assembly, bought parts (fasteners, bearings, motors, vendor parts) are skipped, plates are counted as router (CNC) parts, and printed parts as printer parts; notDrawn reports those counts. Parts named one by one are always drawn. Each sheet carries the part's quantity across the assembly. Use it when the user asks for a part drawing, shop drawing, fab sheet, or print. It changes no view state.",
  cad_brief_propose: [
    "Propose a change to the project's design brief; the student sees it as a card under your reply and saves or dismisses it. Call it at most once, at the end of a reply, and only when the user said something lasting about the mechanism in this chat: what it is, what moves, or what is missing or a stand-in, or something that contradicts a sentence of the brief.",
    "Input: {add?: [{text, quote}], replace?: [{from, to, quote}], remove?: [{text, reason}]}, at most 5 changes. Every add and replace quotes the user's own words from one of their messages in this chat, copied exactly; a quote that is not there is refused. Never propose what you only saw in the model. add.text is one plain sentence that says only what its quote says. When the user changes a fact the brief states, use replace: from is the stale text exactly as the brief has it, usually one sentence of a longer line, and to changes only what the user said changed. Never remove or restate a whole paragraph to change one sentence. remove.text is brief text the user said is no longer true, with a reason.",
    "Rules about how to review, such as what not to flag, belong in review learnings, not the brief. If the student has not decided your earlier card, a new call folds its changes into the new card. Do not describe the card or ask the student about it.",
  ].join(" "),
} satisfies Record<keyof typeof CAD_TOOL_INPUTS, string>;

/** Tools that change no view, comment, or evidence state. MCP clients receive this as readOnlyHint. */
export const CAD_READ_ONLY_TOOLS: ReadonlySet<string> = new Set<keyof typeof CAD_TOOL_INPUTS>([
  "cad_comments_list",
  "cad_context",
  "cad_hierarchy",
  "cad_checks",
  "cad_diff",
  "cad_measure",
  "cad_find_parts",
  "cad_drive_options",
  "cad_featurescript_preview",
]);

/**
 * Tools that show something in the app beside the user's chat: a panel, or a card the student
 * acts on. `cadsense mcp` reviews run outside the app, so it does not offer them.
 */
export const CAD_PANEL_TOOLS: ReadonlySet<string> = new Set<keyof typeof CAD_TOOL_INPUTS>([
  "cad_part_drawing",
  "cad_brief_propose",
]);

/** A tool's input JSON schema: a plain object at the top level, as every agent client accepts. */
export interface CadToolInputSchema extends JsonSchema.JsonSchema {
  readonly type: "object";
  readonly properties: JsonSchema.JsonSchema;
  readonly required?: ReadonlyArray<string>;
  readonly $defs: JsonSchema.Definitions;
}
const COMPOSITION_KEYS = ["anyOf", "oneOf", "allOf", "$ref"] as const;
/**
 * Encodes a CAD tool's input for agents. Throws (at module load, so every test that imports the
 * tools fails) unless the input is one object: Claude Code 2.1.325 drops MCP tools whose schema has
 * a top-level anyOf, and OpenAI function tools need a top-level object. Model a union input as
 * one Struct with optional fields and decode the union in the handler, as cad_measure does.
 */
export const cadToolInputSchema = (name: string, input: Schema.Top): CadToolInputSchema => {
  const { schema, definitions } = Schema.toJsonSchemaDocument(input);
  const composed = COMPOSITION_KEYS.filter((key) => Object.hasOwn(schema, key));
  if (schema.type !== "object" || composed.length > 0)
    throw new Error(
      `CAD tool ${name} input must encode as a plain object schema, not ${composed.join("/") || String(schema.type)}. A Struct({}) encodes as a union with arrays; use Record(String, Unknown).`,
    );
  return acceptShortIds({ properties: {}, ...schema, type: "object", $defs: definitions });
};

export const cadToolDefinitions = Object.entries(CAD_TOOL_INPUTS).map(([name, schema]) => ({
  type: "function" as const,
  name,
  description: descriptions[name as keyof typeof descriptions],
  inputSchema: cadToolInputSchema(name, schema),
}));
/** `tools/list` entries for MCP clients, with read-only hints. */
export const mcpCadToolDefinitions = cadToolDefinitions.map(({ type: _type, ...tool }) => ({
  ...tool,
  annotations: {
    readOnlyHint: CAD_READ_ONLY_TOOLS.has(tool.name),
    destructiveHint: false,
    openWorldHint: false,
  },
}));
export interface CadToolDelivery {
  readonly result: unknown;
  readonly png?: Uint8Array;
  /** More images after `png`, such as the inspection images for cad_checks drafts. */
  readonly pngs?: readonly Uint8Array[];
}
/** Every image a delivery carries, in the order the agent should see them. */
export const cadDeliveryImages = (delivery: CadToolDelivery): Uint8Array[] => [
  ...(delivery.png ? [delivery.png] : []),
  ...(delivery.pngs ?? []),
];
const encodeDeliveryResult = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const encodeCadViewError = Schema.encodeSync(Schema.fromJsonString(CadViewError));
/** MCP `tools/call` result for a CAD tool: the result as JSON text and structured content, plus any render. */
export const mcpCadToolResult = (delivery: CadToolDelivery) =>
  encodeDeliveryResult(delivery.result).pipe(
    Effect.mapError(() => new CadViewError({ reason: "capability-unavailable" })),
    Effect.map((text) => ({
      isError: false,
      structuredContent: delivery.result,
      content: [
        { type: "text" as const, text },
        ...cadDeliveryImages(delivery).map((png) => ({
          type: "image" as const,
          mimeType: "image/png",
          data: Buffer.from(png).toString("base64"),
        })),
      ],
    })),
  );
/** MCP `tools/call` result for a failed CAD tool. Agents read `reason` and `details` to recover. */
export const mcpCadToolError = (error: CadViewError) => ({
  isError: true,
  content: [{ type: "text" as const, text: encodeCadViewError(error) }],
});
/**
 * The view state as agents read it. The full `visibility` record repeats every occurrence after an
 * isolate or show (147 entries on a small assembly), so agents get only the hidden ones.
 */
const agentViewState = ({ visibility, ...state }: CadViewState) => ({
  ...state,
  hiddenOccurrenceIds: Object.keys(visibility).filter((id) => visibility[id] === false),
});
const fourDigits = (value: number) => Number(value.toPrecision(4));
/**
 * A cad_find_parts entry as agents read it, in the shape cad_hierarchy uses: no Onshape source
 * block, instance ID, or parent ID (the last assemblyPath entry), material as its name, defaults
 * left out.
 */
const agentFoundPart = ({
  parentOccurrenceId: _parent,
  instanceId: _instance,
  source: _source,
  metadataAvailable: _metadata,
  material,
  massKg,
  suppressed,
  omittedAncestorCount,
  textTruncated,
  ...entry
}: CadFindPartsEntry) => ({
  ...entry,
  material: material.name,
  massKg: massKg === null ? null : fourDigits(massKg),
  ...(suppressed ? { suppressed } : {}),
  ...(omittedAncestorCount > 0 ? { omittedAncestorCount } : {}),
  ...(textTruncated ? { textTruncated } : {}),
});
const [
  MeshFinding,
  DrivetrainFinding,
  BoundsFinding,
  CoincidentFinding,
  DegenerateFinding,
  CompressionFinding,
  TravelFinding,
] = CadCheckFinding.members;
const OccurrenceIds = Schema.Array(CadHash);
/**
 * A cad_checks finding as agents read it. Mesh and compression readings and drivetrain and travel
 * summaries already name the parts, so those findings carry only the occurrence IDs beside them.
 * Findings without a reading keep their names and numbers.
 */
export const CadAgentCheckFinding = Schema.Union([
  Schema.Struct({
    check: MeshFinding.fields.check,
    occurrenceIds: OccurrenceIds,
    reading: MeshFinding.fields.reading,
  }),
  Schema.Struct({
    check: DrivetrainFinding.fields.check,
    kind: DrivetrainFinding.fields.kind,
    problem: DrivetrainFinding.fields.problem,
    summary: DrivetrainFinding.fields.summary,
    occurrenceIds: OccurrenceIds,
  }),
  BoundsFinding,
  CoincidentFinding,
  DegenerateFinding,
  Schema.Struct({
    check: CompressionFinding.fields.check,
    occurrenceIds: OccurrenceIds,
    depth: CompressionFinding.fields.depth,
    withinIntent: CompressionFinding.fields.withinIntent,
    reading: CompressionFinding.fields.reading,
  }),
  Schema.Struct({
    check: TravelFinding.fields.check,
    kind: TravelFinding.fields.kind,
    problem: TravelFinding.fields.problem,
    positions: TravelFinding.fields.positions,
    summary: TravelFinding.fields.summary,
    occurrenceIds: OccurrenceIds,
  }),
]);
/** cad_checks as agents read it. */
export const CadAgentChecksResult = CadChecksResult.pipe(
  Schema.fieldsAssign({ findings: Schema.Array(CadAgentCheckFinding) }),
);
const agentCheckFinding = (finding: CadCheckFinding): typeof CadAgentCheckFinding.Type => {
  const occurrenceIds = finding.occurrences.map((occurrence) => occurrence.occurrenceId);
  switch (finding.check) {
    case "mesh-interference":
      return { check: finding.check, occurrenceIds, reading: finding.reading };
    case "drivetrain":
      return {
        check: finding.check,
        kind: finding.kind,
        problem: finding.problem,
        summary: finding.summary,
        occurrenceIds,
      };
    case "compression":
      return {
        check: finding.check,
        occurrenceIds,
        depth: finding.depth,
        withinIntent: finding.withinIntent,
        reading: finding.reading,
      };
    case "travel":
      return {
        check: finding.check,
        kind: finding.kind,
        problem: finding.problem,
        positions: finding.positions,
        summary: finding.summary,
        occurrenceIds,
      };
    default:
      return finding;
  }
};
const decodeCommentsList = Schema.decodeUnknownOption(CadCommentsListResult);
/**
 * cad_comments_list as agents read it. Every comment carries its model's descriptor, the whole
 * manifest (about 14k tokens on a 146-part assembly), so a chat with ten comments would list 140k
 * tokens. Agents compare models by modelKey and snapshotId, so the descriptor stays out.
 */
const agentCommentsList = (result: unknown) =>
  Option.match(decodeCommentsList(result), {
    onNone: () => result,
    onSome: (list) => ({
      ...list,
      comments: list.comments.map(({ modelDescriptor: _descriptor, ...comment }) => comment),
    }),
  });
export const invokeCadTool = Effect.fn("invokeCadTool")(function* (
  tools: CadAgentTools,
  name: string,
  input: unknown,
): Effect.fn.Return<CadToolDelivery, CadViewError> {
  switch (name) {
    case "cad_comments_list": {
      if (!tools.comments) return yield* new CadViewError({ reason: "capability-unavailable" });
      const listed = yield* tools.comments(name, input);
      return { ...listed, result: agentCommentsList(listed.result) };
    }
    case "cad_comment_locate":
    case "cad_comment_inspect":
    case "cad_comments_publish":
      if (!tools.comments) return yield* new CadViewError({ reason: "capability-unavailable" });
      return yield* tools.comments(name, input);
    case "cad_context": {
      const context = yield* tools.context();
      return { result: { ...context, state: context.state && agentViewState(context.state) } };
    }
    case "cad_hierarchy":
      return { result: yield* tools.hierarchy(input) };
    case "cad_checks":
      return { result: yield* tools.checks(input) };
    case "cad_diff":
      return { result: yield* tools.diff(input) };
    case "cad_measure":
      return { result: yield* tools.measure(input) };
    case "cad_find_parts": {
      const found = yield* tools.findParts(input);
      return { result: { ...found, entries: found.entries.map(agentFoundPart) } };
    }
    case "cad_drive_options":
      return { result: yield* tools.driveOptions(input) };
    case "cad_update_view":
      return { result: agentViewState(yield* tools.updateView(input)) };
    case "cad_capture":
      return yield* tools.capture(input);
    case "cad_part_drawing":
      return { result: yield* tools.partDrawing(input) };
    case "cad_featurescript_preview":
      return yield* tools.featureScriptPreview(input);
    case "cad_brief_propose":
      return { result: yield* tools.briefPropose(input) };
    default:
      return yield* new CadViewError({ reason: "capability-unavailable" });
  }
});

const decodeChecksResult = Schema.decodeUnknownOption(CadChecksResult);
const REMINDER = `These cad_checks drafts describe proven defects that no comment in this chat covers yet. Publish each one, reworded for the student. ${CAD_DRAFT_DECLINE_RULE} Drafts still uncovered when the turn ends are published as drafted.`;

/**
 * How a turn ended. A `completed` main-agent turn publishes its leftover drafts, and so does a
 * `failed` one after its follow-up was sent: the review had finished and only the follow-up failed.
 * A `stopped` turn (the user pressed Stop, or child agents were still running) publishes nothing.
 */
export type CadTurnOutcome = "completed" | "failed" | "stopped";

/**
 * One native session owns these activations. Only trusted adapter callbacks supply child keys and
 * turn IDs. `settleOnClose` makes closing the session publish leftover drafts too, for `cadsense mcp`,
 * where the session is the review; an app session that closes publishes nothing.
 */
export const makeCadProviderTools = Effect.fn("makeCadProviderTools")(function* (
  threadId: ThreadId,
  options: { readonly settleOnClose?: boolean } = {},
) {
  const viewing = yield* CadViewing;
  const owner = yield* Scope.Scope;
  const gate = yield* Semaphore.make(1);
  const entries = new Map<
    string | null,
    {
      turnId: TurnId;
      scope: Scope.Closeable;
      tools: CadAgentTools;
      ledger: CadDraftLedger;
      settle: boolean;
    }
  >();
  const ended = new Map<string | null, Set<TurnId>>();
  // The main agent's declines and sent drafts last the session: a later turn on the same snapshot
  // drafts the same keys.
  const session = { declined: new Map<string, string>(), sent: new Map<string, unknown>() };
  // Shared by the session's child agents so IDs one shows, another can use.
  const ids = makeCadShortIds();
  let open = true;
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      open = false;
    }),
  );
  const get = Effect.fn("CadProviderTools.get")(function* (
    childKey: string | null,
    turnId: TurnId,
  ) {
    if (!open || ended.get(childKey)?.has(turnId))
      return yield* new CadViewError({ reason: "capability-unavailable" });
    const prior = entries.get(childKey);
    if (prior?.turnId === turnId) return prior;
    if (prior) {
      entries.delete(childKey);
      yield* Scope.close(prior.scope, Exit.void);
    }
    const contextId = yield* viewing.resolveContext(threadId, childKey ?? undefined);
    const scope = yield* Scope.fork(owner);
    const ready = yield* Deferred.make<CadAgentTools, CadViewError>();
    yield* viewing
      .withActivation(
        contextId,
        (tools) => Deferred.succeed(ready, tools).pipe(Effect.andThen(Effect.never)),
        turnId,
      )
      .pipe(
        Effect.catch((error) => Deferred.fail(ready, error)),
        Effect.forkIn(scope),
      );
    const tools = yield* Deferred.await(ready).pipe(
      Effect.onExit((exit) => (Exit.isFailure(exit) ? Scope.close(scope, Exit.void) : Effect.void)),
    );
    const entry = {
      turnId,
      scope,
      tools,
      ledger: makeCadDraftLedger(childKey === null ? session : undefined),
      settle: childKey === null && options.settleOnClose === true,
    };
    // Scope finalizers run newest first, so this backstop runs before the activation above stops,
    // however the scope closes. It publishes only once armed: by `end` for a completed main-agent
    // turn, or from the start over MCP. See "Drafts, reminders, and the backstop" in CadChecks.md.
    yield* Scope.addFinalizer(
      scope,
      Effect.suspend(() => (entry.settle ? settleDrafts(tools, entry.ledger) : Effect.void)).pipe(
        Effect.catchCause((cause) => Effect.logWarning("CAD check backstop failed", cause)),
      ),
    );
    entries.set(childKey, entry);
    return entry;
  });
  const invoke = Effect.fn("CadProviderTools.invoke")(function* (
    childKey: string | null,
    turnId: TurnId,
    name: string,
    input: unknown,
  ) {
    const entry = yield* gate.withPermits(1)(get(childKey, turnId));
    if (!open) return yield* new CadViewError({ reason: "capability-unavailable" });
    const expanded = ids.expand(input);
    if (!expanded.ok)
      return yield* new CadViewError({ reason: "invalid-operation", details: expanded.details });
    const publishing = name === "cad_comments_publish";
    const prepared = publishing ? preparePublication(entry.ledger, expanded.value) : null;
    /** Recomputes the uncovered drafts and returns the publish-result reminder for them. */
    const refreshRemaining = remainingDrafts(entry.tools, entry.ledger).pipe(
      Effect.orElseSucceed(() => []),
      Effect.tap((remaining) => {
        const pending = remaining.map((draft) => draft.publicationKey);
        const changed = pending.join(" ") !== entry.ledger.pending.join(" ");
        entry.ledger.pending = pending;
        // Logged so a host (or the e2e harness) can follow up when a turn ends with drafts pending.
        return changed
          ? Effect.logInfo("CAD drafts pending", {
              count: pending.length,
              publicationKeys: pending,
            })
          : Effect.void;
      }),
      Effect.map((remaining) => presentRemaining(remaining, REMINDER)),
    );
    // A call that only declines or names unusable drafts has nothing for the comment service.
    if (prepared?.itemCount === 0)
      return {
        result: ids.shorten({
          results: prepared.rejected,
          declined: [...entry.ledger.declined.keys()],
          ...(yield* refreshRemaining),
        }),
      };
    const forwardInput =
      prepared?.catalogMissing && typeof prepared.input === "object" && prepared.input !== null
        ? {
            ...prepared.input,
            expectedCatalogVersion: yield* currentCatalogVersion(entry.tools).pipe(
              Effect.orElseSucceed(() => 0),
            ),
          }
        : (prepared?.input ?? expanded.value);
    const result = yield* Deferred.make<CadToolDelivery, CadViewError>();
    const call = yield* invokeCadTool(entry.tools, name, forwardInput).pipe(
      Effect.onExit((exit) => Deferred.done(result, exit)),
      Effect.forkIn(entry.scope),
    );
    const delivery = yield* Deferred.await(result).pipe(
      Effect.ensuring(Fiber.interrupt(call)),
      Effect.mapError((error) =>
        error.details === undefined
          ? error
          : new CadViewError({ reason: error.reason, details: ids.shorten(error.details) }),
      ),
    );
    if (name === "cad_checks") {
      const checks = decodeChecksResult(delivery.result);
      if (Option.isSome(checks)) {
        // Check-proven spots become inspected point targets before the agent sees the drafts.
        const placed = yield* placeCadDrafts(
          entry.tools.comments,
          checks.value,
          entry.ledger.placements,
        );
        recordCadChecks(entry.ledger, checks.value, placed.result);
        yield* refreshRemaining;
        return {
          ...delivery,
          result: ids.shorten({
            ...placed.result,
            findings: placed.result.findings.map(agentCheckFinding),
          }),
          pngs: placed.pngs,
        };
      }
    }
    if (typeof delivery.result !== "object" || delivery.result === null)
      return { ...delivery, result: ids.shorten(delivery.result) };
    if (!publishing)
      return {
        ...delivery,
        result: ids.shorten({ ...delivery.result, ...presentPending(entry.ledger.pending) }),
      };
    if (prepared) recordPublished(entry.ledger, prepared.items, delivery.result);
    // After each publication, name the proven defects that still have no comment.
    const reminder = yield* refreshRemaining;
    const results =
      "results" in delivery.result && Array.isArray(delivery.result.results)
        ? [...delivery.result.results, ...(prepared?.rejected ?? [])]
        : prepared?.rejected;
    return {
      ...delivery,
      result: ids.shorten({ ...delivery.result, ...(results ? { results } : {}), ...reminder }),
    };
  });
  /**
   * Asked by an adapter when its agent tries to end a turn. Returns the message that sends the agent
   * back to the drafts no comment covers and it did not decline, at most once per activation, and
   * null otherwise. It never starts or ends an activation; see "The follow-up" in cad/CadChecks.md.
   */
  const followUp = (childKey: string | null, turnId: TurnId) =>
    gate.withPermits(1)(
      Effect.gen(function* () {
        const entry = entries.get(childKey);
        if (!open || entry?.turnId !== turnId || entry.ledger.followedUp) return null;
        const remaining = yield* remainingDrafts(entry.tools, entry.ledger).pipe(
          Effect.orElseSucceed(() => []),
        );
        if (remaining.length === 0) return null;
        entry.ledger.followedUp = true;
        yield* Effect.logInfo("CAD follow-up sent", {
          publicationKeys: remaining.map((draft) => draft.publicationKey),
        });
        return followUpMessage(remaining);
      }),
    );
  /** Ends a turn's activation; see CadTurnOutcome for which turns publish their leftover drafts. */
  const end = (childKey: string | null, turnId: TurnId, outcome: CadTurnOutcome) =>
    gate.withPermits(1)(
      Effect.gen(function* () {
        const turns = ended.get(childKey) ?? new Set<TurnId>();
        turns.add(turnId);
        ended.set(childKey, turns);
        const entry = entries.get(childKey);
        if (entry?.turnId !== turnId) return;
        if (
          childKey === null &&
          (outcome === "completed" || (outcome === "failed" && entry.ledger.followedUp))
        )
          entry.settle = true;
        entries.delete(childKey);
        yield* Scope.close(entry.scope, Exit.void);
      }),
    );
  const close = gate.withPermits(1)(
    Effect.gen(function* () {
      open = false;
      for (const entry of entries.values()) yield* Scope.close(entry.scope, Exit.void);
      entries.clear();
      ended.clear();
    }),
  );
  return { invoke, followUp, end, close };
});
export type CadProviderTools = Effect.Success<ReturnType<typeof makeCadProviderTools>>;
