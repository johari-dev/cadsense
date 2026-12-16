/**
 * PROTOTYPE. Writes a changed copy of the sample STEP assembly, for testing a return visit to a
 * model that has changed. The sample has three nuts sitting at the far ends of their bolts. This
 * copy moves each nut 24 mm along its bolt, onto the bracket, the way a user would fix that.
 *
 *   node scripts/moved-nuts-step.ts <out.stp>
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const out = process.argv[2];
if (!out) throw new Error("Usage: moved-nuts-step.ts <out.stp>");
const sample = NodePath.resolve(
  import.meta.dirname,
  "../../server/src/localCad/testFixtures/dm1-id-214.stp",
);
/** The placement origins of nut_6, nut_7 and nut_8. The file is in inches. */
const NUT_ORIGINS = /(#(?:258|278|298)=CARTESIAN_POINT\('',\([-\d.]+,\s*)([-\d.]+)/g;
let moved = 0;
const changed = NodeFS.readFileSync(sample, "utf8").replace(NUT_ORIGINS, (_all, before, y) => {
  moved++;
  return `${before}${Number(y) + 24 / 25.4}`;
});
if (moved !== 3) throw new Error(`Expected to move 3 nuts, moved ${moved}.`);
NodeFS.writeFileSync(out, changed);
console.log(`Wrote ${out} with 3 nuts moved 24 mm.`);
