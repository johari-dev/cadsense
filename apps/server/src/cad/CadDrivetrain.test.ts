import { describe, expect, it } from "vite-plus/test";
import type { CadTriangleMesh, PartOccurrence } from "./CadChecks.ts";
import {
  beltEndPlacement,
  cadDrivetrainRole,
  cadInternalTeeth,
  fitCadAxis,
  fullName,
  partLabel,
  partList,
  partPhrase,
  recognizeDrivetrainParts,
  type CadDrivetrainFinding,
} from "./CadDrivetrain.ts";
import {
  INCH,
  type Mesh,
  along,
  beltLoop,
  box,
  cylinder,
  merge,
  ringSector,
  scene,
  toMesh,
} from "./CadDrivetrain.testFixtures.ts";

// Each case maps to one line of "Ways this can fail" in CadDrivetrain.md.

const ofKind = (findings: CadDrivetrainFinding[], kind: CadDrivetrainFinding["kind"]) =>
  findings.filter((finding) => finding.kind === kind);

// Parts sized like their FRC counterparts, in meters.
const gear = (teeth: number) => cylinder(((teeth + 2) / 40) * INCH, 0.5 * INCH);
const hexShaft = (inches: number) => cylinder(0.29 * INCH, inches * INCH);
const bearing = () => cylinder(0.56 * INCH, 0.31 * INCH);
const vortex = () => cylinder(1.4 * INCH, 3.1 * INCH);
const pinionShaft = () => cylinder(0.29 * INCH, 2 * INCH);
const gear40 = () => gear(40);

describe("cadDrivetrainRole", () => {
  it("reads roles from the right words", () => {
    expect(cadDrivetrainRole("SPARK Flex Brushless Motor Controller <1>")?.kind).toBe("controller");
    expect(cadDrivetrainRole('#10-32 x 0.5" L Shaft End Screw (V2, Steel, Black Oxide) <1>')).toBe(
      null,
    );
    expect(cadDrivetrainRole("Roller Endcap_HTD_24_Tooth_Square Nut <2>")).toEqual({
      kind: "pulley",
      teeth: 24,
    });
    expect(cadDrivetrainRole('7/8" OD Aluminum Roller Hub (1/2" Hex Bore) (WCP-1239) <1>')).toEqual(
      { kind: "roller" },
    );
    expect(cadDrivetrainRole("bottom motor support <1>")).toBe(null);
    expect(
      cadDrivetrainRole("8t Steel Spur Gear (20 DP, 10t Center Distance, 8mm SplineXS Bore)"),
    ).toEqual({ kind: "gear", teeth: 8, meshTeeth: 10, diametralPitch: 20, compoundTeeth: [] });
  });

  it("keeps every tooth count of a compound gear, but not a center-distance count", () => {
    expect(cadDrivetrainRole("Double Gear, 20DP, 27T, 50T <1>")).toEqual({
      kind: "gear",
      teeth: 27,
      meshTeeth: 27,
      diametralPitch: 20,
      compoundTeeth: [50],
    });
    expect(
      cadDrivetrainRole("8T (10T Center Distance) 20DP Steel Falcon Pinion (217-6915) <1>"),
    ).toEqual({ kind: "gear", teeth: 8, meshTeeth: 10, diametralPitch: 20, compoundTeeth: [] });
  });

  it("recognizes common FRC motors, gearboxes, loops, and shafts", () => {
    for (const name of ["Kraken X60 <1>", "Falcon 500 <2>", "NEO 550 Brushless Motor <1>"])
      expect(cadDrivetrainRole(name)?.kind, name).toBe("motor");
    expect(cadDrivetrainRole("MAXPlanetary 5:1 Slice <1>")).toEqual({ kind: "gearbox", ratio: 5 });
    expect(cadDrivetrainRole("VersaPlanetary 7:1 Stage <1>")).toEqual({
      kind: "gearbox",
      ratio: 7,
    });
    expect(cadDrivetrainRole("GT2 3mm 20T Pulley <1>")).toEqual({ kind: "pulley", teeth: 20 });
    expect(cadDrivetrainRole("70T 5M 9mm Wide Belt <1>")).toEqual({
      kind: "loop",
      wraps: "pulley",
      teeth: 70,
      pitchMm: 5,
    });
    expect(cadDrivetrainRole("60L #35 Chain <1>")).toEqual({
      kind: "loop",
      wraps: "sprocket",
      teeth: 60,
      pitchMm: 9.525,
    });
    for (const name of ['MAXSpline (16.5" L) <1>', '1/2" ThunderHex Shaft (6" L) <1>'])
      expect(cadDrivetrainRole(name)?.kind, name).toBe("shaft");
  });

  it("does not read standoffs, adapters, or couplers as shafts, and reads bushings as bearings", () => {
    for (const name of [
      "1/4-20 x 1.5in Hex Standoff <1>",
      "REV-41-1500 Hex Standoff <1>",
      "MAXSpline Hex Adapter <1>",
      '1/2" Hex Shaft Coupler <1>',
    ])
      expect(cadDrivetrainRole(name), name).toBe(null);
    expect(cadDrivetrainRole("Bronze Bushing 1/2 Hex <1>")).toEqual({ kind: "bearing" });
  });
});

describe("fitCadAxis and carrier alignment", () => {
  // A pulley with a tab, like an endcap with its square nut: the raw fit picks the tab direction.
  const tabbedPulley = merge(
    cylinder(0.02, 0.03),
    box([0.015, -0.006, -0.015], [0.035, 0.006, 0.015]),
  );

  it("fits discs and rods along their axes", () => {
    expect(Math.abs(fitCadAxis(toMesh(gear(40)), along("y", [0, 0, 0]))!.axis[1])).toBeCloseTo(1);
    expect(Math.abs(fitCadAxis(toMesh(hexShaft(12)), along("x", [0, 0, 0]))!.axis[0])).toBeCloseTo(
      1,
    );
  });

  it("snaps a part with an ambiguous fit onto the shaft through it", () => {
    const raw = fitCadAxis(toMesh(tabbedPulley), along("y", [0, 0, 0]))!;
    expect(Math.abs(raw.axis[1])).toBeLessThan(0.5);
    const s = scene();
    const pulley = s.add("HTD 24 Tooth Pulley <1>", tabbedPulley, along("y", [0, 0, 0]));
    s.add('1/2" Hex Shaft (6" L) <1>', hexShaft(6), along("y", [0, 0, 0]));
    const findings = s.analyze();
    // The pulley joined the shaft's rotating group, so the shaft reports it as carried.
    const support = ofKind(findings, "shaft-support")[0]!;
    expect(support.occurrences.map((occurrence) => occurrence.occurrenceId)).toContain(pulley);
  });
});

describe("gear meshes", () => {
  const pair = (distance: number, pinion = "Vortex Shaft (20DP Gear - 7T) <1>", driven = 40) => {
    const s = scene();
    s.add(pinion, pinionShaft(), along("y", [0, 0, 0]));
    s.add(
      `${driven}t Pocketed Steel Spur Gear (20 DP, 1/2" Hex Bore) <1>`,
      gear(driven),
      along("y", [distance, 0, 0]),
    );
    return ofKind(s.analyze(), "gear-mesh");
  };

  it("reports a pair set too close for its pitch", () => {
    const [finding] = pair(1.152);
    expect(finding?.problem).toBe(true);
    expect(finding?.summary).toContain("0.023 in too close");
    expect(finding?.summary).toContain("5.71:1");
  });

  it("accepts the exact center distance plus the usual 0.003 in", () => {
    expect(pair(1.178)[0]?.problem).toBe(false);
  });

  it("checks a profile-shifted pinion at its center-distance tooth count", () => {
    const [finding] = pair(1.603, "8t Steel Spur Gear (20 DP, 10t Center Distance) <1>", 54);
    expect(finding?.problem).toBe(false);
  });

  it("ignores gears at mesh distance that sit far apart along their shafts", () => {
    const s = scene();
    s.add('20t Steel Spur Gear (20 DP, 1/2" Hex Bore) <1>', gear(20), along("y", [0, 0, 0]));
    s.add('50t Steel Spur Gear (20 DP, 1/2" Hex Bore) <1>', gear(50), along("y", [1.75, 11, 0]));
    expect(ofKind(s.analyze(), "gear-mesh")).toEqual([]);
  });

  // One SDS MK4i module as measured in a stored robot, inches from the double gear's center along
  // z. The double gear's 50T meshes the drive idler 50T (2.503 in) and its 27T meshes the 17T
  // (1.103 in). The steering 50T sits on its own stage beside both: 2.550 in from the idler and
  // 1.515 in from the 17T, faces 0.0003 in clear of the 17T.
  const DOUBLE = "Double Gear, 20DP, 27T, 50T <1>";
  const IDLER = "Gear, 50T, 20DP, .375Hex <1>";
  const STEERING = "Gear, 50T, 20DP, .375Hex <2>";
  const SEVENTEEN = "Gear, 17T, 20DP, .375Hex <1>";
  const swerveModule = (order: "steering first" | "steering last", parts = [0, 1, 2, 3]) => {
    const s = scene();
    const add = (name: string, radius: number, length: number, at: [number, number, number]) =>
      s.add(name, cylinder(radius * INCH, length * INCH), along("z", at));
    const steering = () => add(STEERING, 1.3, 0.498, [0.4314, -2.2545, 0.044]);
    if (order === "steering first") steering();
    const others = [
      () => add(DOUBLE, 1.3, 1.3582, [0, 0, 0]),
      () => add(IDLER, 1.3, 0.498, [2.4163, -0.653, 0.492]),
      () => add(SEVENTEEN, 0.4756, 0.4974, [0.78, -0.78, -0.454]),
    ];
    for (const index of parts) if (index < 3) others[index]!();
    if (order === "steering last" && parts.includes(3)) steering();
    return { s, meshes: () => ofKind(s.analyze(), "gear-mesh") };
  };
  const between = (findings: CadDrivetrainFinding[], a: string, b: string) =>
    findings.find((finding) =>
      [a, b].every((name) => finding.occurrences.some((occurrence) => occurrence.name === name)),
    );

  it("checks a compound gear at the tooth count that fits each partner", () => {
    const meshes = swerveModule("steering last", [0, 1, 2]).meshes();
    const idler = between(meshes, DOUBLE, IDLER);
    expect(idler?.problem).toBe(false);
    expect(idler?.summary).toContain(`50T ${DOUBLE}`);
    expect(idler?.summary).toContain("2.500 in exact");
    const seventeen = between(meshes, DOUBLE, SEVENTEEN);
    expect(seventeen?.problem).toBe(false);
    expect(seventeen?.summary).toContain(`27T ${DOUBLE}`);
    expect(seventeen?.summary).toContain("1.59:1");
    expect(meshes).toHaveLength(2);
  });

  it("never pairs a compound gear with itself", () => {
    expect(swerveModule("steering last", [0]).meshes()).toEqual([]);
  });

  it("calls gears on separate stages a fact, whichever pair comes first", () => {
    for (const order of ["steering first", "steering last"] as const) {
      const meshes = swerveModule(order).meshes();
      expect(
        meshes.filter((finding) => finding.problem).map((finding) => finding.summary),
        order,
      ).toEqual([]);
      for (const other of [IDLER, SEVENTEEN, DOUBLE]) {
        const aside = between(meshes, STEERING, other);
        expect(aside?.summary, `${order}: ${other}`).toContain("separate stages");
        expect(aside?.comment, `${order}: ${other}`).toBeUndefined();
      }
    }
  });

  it("carries no power across gears on separate stages", () => {
    const { s } = swerveModule("steering last");
    // A steering motor whose 10T pinion meshes the steering 50T at 1.500 in.
    s.add("Vortex Shaft (20DP Gear - 10T) <1>", pinionShaft(), along("z", [0.4314, -3.7545, 0]));
    s.add("NEO Vortex Brushless Motor <1>", vortex(), along("z", [0.4314, -3.7545, -2.6]));
    const [path] = ofKind(s.analyze(), "power-path");
    expect(path?.summary).toContain(STEERING);
    for (const other of [IDLER, DOUBLE, SEVENTEEN]) expect(path?.summary).not.toContain(other);
  });

  it("keeps a failed pair a problem when its faces are in line", () => {
    // 40T A meshes 20T B at 1.500 in. 40T C sits 1.550 in from B, 0.050 in too far. B meshes A,
    // but C shares B's face, so it is an idler's second partner set wrong and stays a problem.
    // 20T D sits 1.550 in from C, which meshes nothing, so D stays a problem too.
    const s = scene();
    const spur = (teeth: number, n: number, x: number) =>
      s.add(
        `${teeth}t Steel Spur Gear (20 DP, 1/2" Hex Bore) <${n}>`,
        gear(teeth),
        along("y", [x, 0, 0]),
      );
    spur(40, 1, 0);
    spur(20, 1, 1.5);
    spur(40, 2, 3.05);
    spur(20, 2, 4.6);
    const meshes = ofKind(s.analyze(), "gear-mesh");
    expect(
      meshes.map((finding) => [finding.problem, /separate stages/.test(finding.summary)]),
    ).toEqual([
      [false, false],
      [true, false],
      [true, false],
    ]);
  });
});

describe("belts", () => {
  // 70T HTD 5 mm on two 24T pulleys: 350 mm needs 115.1 mm (4.532 in) centers.
  const centers = 115.1 / 1000 / INCH;
  const pitchRadius = (24 * 5) / (2 * Math.PI) / 1000;
  const loop = (pulleys: readonly number[], kind: CadDrivetrainFinding["kind"] = "loop") => {
    const s = scene();
    s.add(
      "70T 5M 9mm Wide Belt <1>",
      beltLoop(centers * INCH, pitchRadius, 0.009),
      along("y", [0, 0, 0]),
    );
    for (const x of pulleys)
      s.add("HTD 24 Tooth Pulley <1>", cylinder(pitchRadius, 0.012), along("y", [x, 0, 0]));
    return ofKind(s.analyze(), kind);
  };

  it("passes a belt that wraps a pulley at each end and matches its length", () => {
    const [finding] = loop([-centers / 2, centers / 2], "loop-length");
    expect(finding?.problem).toBe(false);
    expect(finding?.summary).toContain("length matches");
  });

  it("reports a belt too long for its centers as a length problem, not a bare loop", () => {
    const [finding] = loop([-centers / 2 + 0.2, centers / 2 - 0.2], "loop-length");
    expect(finding?.problem).toBe(true);
    expect(finding?.summary).toContain("too long");
  });

  it("links every wheel a loop wraps, so a motor on a middle pulley drives the rest", () => {
    const s = scene();
    s.add(
      "70T 5M 9mm Wide Belt <1>",
      beltLoop(centers * INCH, pitchRadius, 0.009),
      along("y", [0, 0, 0]),
    );
    // Added in this order, the motor's pulley is the middle wheel of the three.
    s.add(
      "HTD 24 Tooth Pulley <1>",
      cylinder(pitchRadius, 0.012),
      along("y", [-centers / 2, 0, 0]),
    );
    s.add("HTD 24 Tooth Pulley <2>", cylinder(pitchRadius, 0.012), along("y", [0, 0, 0]));
    s.add("NEO Vortex Brushless Motor <1>", vortex(), along("y", [0, -2.4, 0]));
    s.add("HTD 24 Tooth Pulley <3>", cylinder(pitchRadius, 0.012), along("y", [centers / 2, 0, 0]));
    s.add("Driven Hex Shaft <1>", hexShaft(10), along("y", [centers / 2, 4, 0]));
    s.add(
      "Deadaxle Tube_9.75_in <1>",
      cylinder(INCH, 9.75 * INCH),
      along("y", [centers / 2, 4, 0]),
    );
    const findings = s.analyze();
    expect(ofKind(findings, "loop-length")[0]?.problem).toBe(false);
    expect(ofKind(findings, "unpowered")).toEqual([]);
  });

  it("calls chain slack a lead, since a tensioner may take it up", () => {
    // 60L #35 on two 22T sprockets: 571.5 mm of chain at centers that need about 2 links less.
    const pitch = 9.525;
    const radius = (22 * pitch) / (2 * Math.PI) / 1000;
    const slackCenters = (571.5 - 2 * pitch - 2 * Math.PI * radius * 1000) / 2 / 1000;
    const s = scene();
    s.add("60L #35 Chain <1>", beltLoop(slackCenters, radius, 0.006), along("y", [0, 0, 0]));
    for (const x of [-slackCenters / 2, slackCenters / 2])
      s.add("#35 22T Sprocket <1>", cylinder(radius, 0.006), along("y", [x / INCH, 0, 0]));
    const [finding] = ofKind(s.analyze(), "loop-length");
    expect(finding?.summary).toContain("slack");
    expect(finding?.problem).toBe(false);
  });

  it("places a bare-belt marker at the end that has no pulley", () => {
    const occurrences: PartOccurrence[] = [];
    const meshes = new Map<string, CadTriangleMesh | null>();
    const add = (n: number, name: string, mesh: Mesh, transform: number[]) => {
      const key = n.toString(16).padStart(64, "0");
      meshes.set(key, toMesh(mesh));
      occurrences.push({ occurrenceId: key, name, geometryKey: key, transform });
    };
    add(
      1,
      "70T 5M 9mm Wide Belt <1>",
      beltLoop(centers * INCH, pitchRadius, 0.009),
      along("y", [0, 0, 0]),
    );
    add(
      2,
      "HTD 24 Tooth Pulley <1>",
      cylinder(pitchRadius, 0.012),
      along("y", [-centers / 2, 0, 0]),
    );
    const parts = recognizeDrivetrainParts(occurrences, meshes);
    const loop = parts.find((part) => part.role.kind === "loop")!;
    const placement = beltEndPlacement(
      loop,
      meshes.get(loop.occurrenceId)!,
      occurrences[0]!.transform,
      parts,
    );
    // Local X is world X here; the pulley sits at -X, so the bare end is at +X.
    expect(placement?.point[0]).toBeGreaterThan((centers * INCH) / 2);
    // Viewed face-on: the loop lies in the world XZ plane, so the view runs along Y.
    expect(Math.abs(placement!.normal[1])).toBeCloseTo(1, 3);
  });

  it("reports the end of a belt that has no pulley", () => {
    const [finding] = loop([-centers / 2]);
    expect(finding?.problem).toBe(true);
    expect(finding?.summary).toContain("one end");
  });
});

describe("power paths", () => {
  it("never calls an untraceable motor a problem", () => {
    const s = scene();
    s.add("NEO Vortex Brushless Motor <1>", vortex(), along("y", [0, 0, 0]));
    s.add("Deadaxle Tube_9.75_in <1>", cylinder(INCH, 9.75 * INCH), along("y", [6, 0, 0]));
    const findings = s.analyze();
    expect(ofKind(findings, "power-path")[0]?.problem).toBe(false);
    expect(ofKind(findings, "unpowered")[0]?.problem).toBe(false);
  });

  it("calls a trace that ends at an unrecognized part untraced, not broken", () => {
    const s = scene();
    s.add("NEO Vortex Brushless Motor <1>", vortex(), along("y", [0, 0, 0]));
    s.add("Vortex Shaft (20DP Gear - 7T) <1>", pinionShaft(), along("y", [0, -2.4, 0]));
    // The 40T gear meshes but sits on no recognized shaft.
    s.add('40t Steel Spur Gear (20 DP, 1/2" Hex Bore) <1>', gear(40), along("y", [1.178, -2.4, 0]));
    s.add("Deadaxle Tube_9.75_in <1>", cylinder(INCH, 9.75 * INCH), along("y", [6, 0, 0]));
    const findings = s.analyze();
    expect(findings.filter((finding) => finding.problem && finding.kind !== "gear-mesh")).toEqual(
      [],
    );
    expect(ofKind(findings, "unpowered")[0]?.summary).toContain("could not be traced");
  });

  it("calls a roller left out while others are driven a lead, since it may be an idler", () => {
    const s = scene();
    s.add("NEO Vortex Brushless Motor <1>", vortex(), along("y", [0, 0, 0]));
    s.add("Vortex Shaft (20DP Gear - 7T) <1>", pinionShaft(), along("y", [0, -2.4, 0]));
    s.add('40t Steel Spur Gear (20 DP, 1/2" Hex Bore) <1>', gear(40), along("y", [1.178, -2.4, 0]));
    s.add("Driven Hex Shaft <1>", hexShaft(10), along("y", [1.178, -6, 0]));
    s.add("Deadaxle Tube_9.75_in <1>", cylinder(INCH, 9.75 * INCH), along("y", [1.178, -6, 0]));
    s.add("Deadaxle Tube_9.75_in <2>", cylinder(INCH, 9.75 * INCH), along("y", [6, -6, 0]));
    const [unpowered] = ofKind(s.analyze(), "unpowered");
    expect(unpowered?.occurrences).toHaveLength(1);
    expect(unpowered?.problem).toBe(false);
  });

  it("reports two motors driving one gear as one power path", () => {
    const s = scene();
    s.add('1/2" Hex Shaft (6" L) <1>', hexShaft(6), along("y", [0, 0, 0]));
    s.add('50t Steel Spur Gear (20 DP, 1/2" Hex Bore) <1>', gear(50), along("y", [0, -2.4, 0]));
    const motors = [1.75, -1.75].map((x, index) => {
      const motor = s.add(
        `NEO Vortex Brushless Motor <${index + 1}>`,
        vortex(),
        along("y", [x, 0, 0]),
      );
      s.add(
        `Vortex Shaft (20DP Gear - 20T) <${index + 1}>`,
        pinionShaft(),
        along("y", [x, -2.4, 0]),
      );
      return motor;
    });
    const paths = ofKind(s.analyze(), "power-path");
    expect(paths).toHaveLength(1);
    const ids = paths[0]!.occurrences.map((occurrence) => occurrence.occurrenceId);
    for (const motor of motors) expect(ids).toContain(motor);
  });

  it("returns the same findings in the same order every time", () => {
    const s = scene();
    s.add("NEO Vortex Brushless Motor <1>", vortex(), along("y", [0, 0, 0]));
    s.add("Vortex Shaft (20DP Gear - 7T) <1>", pinionShaft(), along("y", [0, -2.4, 0]));
    s.add('40t Steel Spur Gear (20 DP, 1/2" Hex Bore) <1>', gear(40), along("y", [1.152, -2.4, 0]));
    s.add("1.75 in. Hex Shaft <1>", hexShaft(1.75), along("y", [1.152, -2.4, 0]));
    s.add('1/2" Hex Bore Bearing <1>', bearing(), along("y", [1.152, -3.1, 0]));
    expect(s.analyze()).toEqual(s.analyze());
  });
});

describe("motor mounts", () => {
  const mounted = (controllerY: number) => {
    const s = scene();
    s.add("NEO Vortex Brushless Motor <1>", vortex(), along("y", [0, 0, 0]));
    // The pinion sticks out of the motor's -y face, so -y is the output side.
    s.add("Vortex Shaft (20DP Gear - 7T) <1>", pinionShaft(), along("y", [0, -2.4, 0]));
    s.add(
      "SPARK Flex Brushless Motor Controller <1>",
      cylinder(1.45 * INCH, 1.17 * INCH),
      along("y", [0, controllerY, 0]),
    );
    return ofKind(s.analyze(), "motor-mount");
  };

  it("reports a controller docked in front of the motor face", () => {
    const [finding] = mounted(-2.1);
    expect(finding?.problem).toBe(true);
    expect(finding?.summary).toContain("SPARK Flex");
  });

  it("accepts a controller docked on the back of the motor", () => {
    expect(mounted(2.1)).toEqual([]);
  });
});

// Cases from "Check-placed points" in CadComments.md: only a spinning part running into a part it
// should clear is a collision.
describe("rotating collisions", () => {
  const tube = () => box([-0.5 * INCH, -6 * INCH, -0.5 * INCH], [0.5 * INCH, 6 * INCH, 0.5 * INCH]);
  it("reports a gear running into a tube, with the gear as the subject", () => {
    const s = scene();
    const gear = s.add(
      '40t Steel Spur Gear (20 DP, 1/2" Hex Bore) <1>',
      gear40(),
      along("y", [0, 0, 0]),
    );
    const frame = s.add('Tube 1"x1"x11" <1>', tube(), along("z", [1.2, 0, 0]));
    const [finding] = s.collisions([[frame, gear]]);
    expect(finding?.kind).toBe("collision");
    expect(finding?.problem).toBe(true);
    expect(finding?.occurrences.map((occurrence) => occurrence.occurrenceId)).toEqual([
      gear,
      frame,
    ]);
    expect(finding?.summary).toContain("runs into");
  });
  it("ignores intended fits", () => {
    const s = scene();
    const gear = s.add(
      '40t Steel Spur Gear (20 DP, 1/2" Hex Bore) <1>',
      gear40(),
      along("y", [0, 0, 0]),
    );
    const shaft = s.add('1/2" Hex Shaft (6" L) <1>', hexShaft(6), along("y", [0, 0, 0]));
    const bearing = s.add(
      '1/2" Hex Bore Bearing <1>',
      cylinder(0.56 * INCH, 0.31 * INCH),
      along("y", [0, 2, 0]),
    );
    const spacer = s.add(
      '1/2" Hex Spacer (0.25" L) <1>',
      cylinder(0.37 * INCH, 0.25 * INCH),
      along("y", [0, 1, 0]),
    );
    const pulley = s.add(
      "HTD 24 Tooth Pulley <1>",
      cylinder(0.75 * INCH, 0.5 * INCH),
      along("y", [0, -1, 0]),
    );
    const belt = s.add(
      "70T 5M 9mm Wide Belt <1>",
      beltLoop(0.1, 0.019, 0.009),
      along("y", [2, -1, 0]),
    );
    const pinion = s.add(
      "Vortex Shaft (20DP Gear - 7T) <1>",
      pinionShaft(),
      along("y", [1.15, 0, 0]),
    );
    const disc = s.add("FRC Game Piece <1>", cylinder(5 * INCH, 1 * INCH), along("z", [0, 0, 0]));
    const screw = s.add(
      '#10-32 x 0.5" L BHCS <1>',
      cylinder(0.1 * INCH, 0.5 * INCH),
      along("x", [0, 0, 0]),
    );
    expect(
      s.collisions([
        [gear, shaft],
        [shaft, bearing],
        [shaft, spacer],
        [pulley, belt],
        [gear, pinion],
        [gear, disc],
        [shaft, screw],
      ]),
    ).toEqual([]);
  });
  it("ignores a spacer or pin bolted through the spinning part, which turns with it", () => {
    const s = scene();
    const gear = s.add(
      '40t Steel Spur Gear (20 DP, 1/2" Hex Bore) <1>',
      gear40(),
      along("y", [0, 0, 0]),
    );
    // Parallel to the gear's axis, 0.7 in off it, entirely inside the gear's 1.05 in radius.
    const pin = s.add(
      "ROUND Spacer 1 in <1>",
      cylinder(0.16 * INCH, INCH),
      along("y", [0.7, 0, 0]),
    );
    expect(s.collisions([[gear, pin]])).toEqual([]);
  });
  it("ignores overlaps inside one vendor subassembly", () => {
    const s = scene();
    const gear = s.add(
      '40t Steel Spur Gear (20 DP, 1/2" Hex Bore) <1>',
      gear40(),
      along("y", [0, 0, 0]),
    );
    const frame = s.add('Tube 1"x1"x11" <1>', tube(), along("z", [1.2, 0, 0]));
    expect(s.collisions([[gear, frame]], true)).toEqual([]);
  });
});

// A 34T 20 DP pinion inside a 196T internal ring, like a disc transfer's PTO pinions. The ring's
// tooth tips sit at (196 - 2) / 40 = 4.85 in; the pinion's own tips at (34 + 2) / 40 = 0.9 in. At
// the exact (196 - 34) / 40 = 4.05 in centers, the ring's tips reach 0.8 in from the pinion's axis.
describe("internal gears", () => {
  const RING = "DR-03 Ring Pulley Quadrant (192T + 196T int) 1 <1>";
  const PINION = '34t 20dp Aluminum 3/8" Hex Bore Gear (217-3211) <1>';
  const ring = (from?: number, to?: number) =>
    ringSector(4.85 * INCH, 5 * INCH, 0.5 * INCH, from, to);
  /** A pinion `offset` inches farther out than the exact center distance (negative is shallower). */
  const meshScene = (offset = 0) => {
    const s = scene();
    const ringId = s.add(RING, ring(), along("z", [0, 0, 0]));
    const pinion = s.add(PINION, gear(34), along("z", [4.05 + offset, 0, 0]));
    return { s, ringId, pinion };
  };

  it("reads internal teeth only from a count marked int or internal", () => {
    expect(cadInternalTeeth(RING)).toBe(196);
    expect(cadInternalTeeth("84T Internal Ring Gear <1>")).toBe(84);
    expect(cadInternalTeeth("60 tooth internal gear")).toBe(60);
    expect(cadInternalTeeth("24T Intake Pulley <1>")).toBeNull();
    expect(cadInternalTeeth("192T Ring Pulley <1>")).toBeNull();
    expect(cadInternalTeeth(PINION)).toBeNull();
  });

  it("reads a pinion at the right spacing as a mesh, not a collision", () => {
    const { s, ringId, pinion } = meshScene();
    const [finding] = ofKind(s.analyze(), "gear-mesh");
    expect(finding?.problem).toBe(false);
    expect(finding?.occurrences.map((part) => part.occurrenceId)).toEqual([pinion, ringId]);
    expect(finding?.summary).toContain("4.050 in");
    expect(s.collisions([[ringId, pinion]])).toEqual([]);
  });

  it("reads every piece of a split ring the pinion reaches as one mesh", () => {
    // Pieces meet 3 degrees off the line of centers: the second piece's nearest tooth is 0.833 in
    // from the pinion's axis, inside its 0.9 in tips.
    const seam = (3 * Math.PI) / 180;
    const s = scene();
    const near = s.add(RING, ring(-Math.PI / 2 + seam, seam), along("z", [0, 0, 0]));
    const far = s.add(
      "DR-03 Ring Pulley Quadrant (192T + 196T int) 2 <2>",
      ring(seam, Math.PI / 2 + seam),
      along("z", [0, 0, 0]),
    );
    const pinion = s.add(PINION, gear(34), along("z", [4.05, 0, 0]));
    const meshes = ofKind(s.analyze(), "gear-mesh");
    expect(meshes).toHaveLength(1);
    expect(meshes[0]?.problem).toBe(false);
    expect(meshes[0]?.occurrences.map((part) => part.occurrenceId)).toEqual([pinion, near, far]);
    expect(
      s.collisions([
        [near, pinion],
        [far, pinion],
      ]),
    ).toEqual([]);
  });

  it("reports a pinion set too deep or too shallow, with the direction and numbers", () => {
    const deep = meshScene(0.02);
    const [tooDeep] = ofKind(deep.s.analyze(), "gear-mesh");
    expect(tooDeep?.problem).toBe(true);
    expect(tooDeep?.summary).toContain("0.020 in too deep");
    expect(tooDeep?.comment?.title).toBe("34T gear sits too deep in the 196T internal gear");
    expect(tooDeep?.comment?.body).toContain("4.050 in");
    // The spacing problem covers the overlap; it is not a collision too.
    expect(deep.s.collisions([[deep.ringId, deep.pinion]])).toEqual([]);

    const shallow = meshScene(-0.02);
    const [tooShallow] = ofKind(shallow.s.analyze(), "gear-mesh");
    expect(tooShallow?.problem).toBe(true);
    expect(tooShallow?.summary).toContain("0.020 in too shallow");
    expect(tooShallow?.comment?.title).toBe("34T gear sits too shallow in the 196T internal gear");
  });

  it("keeps a pinion pushed well past the ring's teeth a collision", () => {
    // 0.2 in deep: the ring reaches 0.6 in from the pinion's axis, past its 0.7875 in roots.
    const { s, ringId, pinion } = meshScene(0.2);
    expect(ofKind(s.analyze(), "gear-mesh")).toEqual([]);
    const [finding] = s.collisions([[pinion, ringId]]);
    expect(finding?.kind).toBe("collision");
    expect(finding?.occurrences[0]?.occurrenceId).toBe(pinion);
  });

  it("still reports a meshing pinion running into a part that is not a gear", () => {
    const { s, ringId, pinion } = meshScene();
    const plate = s.add(
      "DR-07 Sump + Kicker Ramp <1>",
      box([3.5 * INCH, -2 * INCH, 0.2 * INCH], [4.5 * INCH, 2 * INCH, 0.5 * INCH]),
      along("z", [0, 0, 0]),
    );
    const found = s.collisions([
      [ringId, pinion],
      [plate, pinion],
    ]);
    expect(found.map((finding) => finding.occurrences.map((part) => part.occurrenceId))).toEqual([
      [pinion, plate],
    ]);
  });

  it("reports a gear running into a ring whose name gives no internal teeth", () => {
    const s = scene();
    const ringId = s.add("192T Ring Pulley <1>", ring(), along("z", [0, 0, 0]));
    const pinion = s.add(PINION, gear(34), along("z", [4.05, 0, 0]));
    expect(s.collisions([[ringId, pinion]]).map((finding) => finding.kind)).toEqual(["collision"]);
  });
});

describe("gear pairs that overlap", () => {
  const gearNamed = (teeth: number, dp: number | null) =>
    `${teeth}t Steel Spur Gear (${dp ? `${dp} DP, ` : ""}1/2" Hex Bore) <1>`;
  const overlapping = (a: string, b: string, distance: number) => {
    const s = scene();
    const first = s.add(a, gear(40), along("y", [0, 0, 0]));
    const second = s.add(b, gear(40), along("y", [distance, 0, 0]));
    return s.collisions([[first, second]]);
  };

  it("reports two gears that overlap without meshing", () => {
    // Different pitches never mesh.
    expect(overlapping(gearNamed(40, 20), gearNamed(40, 32), 2).map((f) => f.kind)).toEqual([
      "collision",
    ]);
    // Same pitch, but 1.4 in apart where 2 in meshes: 30% too close to be a mesh.
    expect(overlapping(gearNamed(40, 20), gearNamed(40, 20), 1.4).map((f) => f.kind)).toEqual([
      "collision",
    ]);
  });

  it("leaves a meshing pair to the mesh check, and a pair without a pitch unjudged", () => {
    // 2% close is a spacing problem, which the mesh check reports.
    expect(overlapping(gearNamed(40, 20), gearNamed(40, 20), 1.96)).toEqual([]);
    expect(overlapping(gearNamed(40, null), gearNamed(40, null), 1.4)).toEqual([]);
  });
});

// What a draft tells the student. The agent's summary keeps exact CAD names so it can find the
// parts; a comment published from a draft must read as if a mentor wrote it. See "Ways this can
// fail" in CadDrivetrain.md.
describe("draft wording", () => {
  const readable = (finding: CadDrivetrainFinding | undefined) => {
    const comment = finding?.comment?.body ?? "";
    expect(comment, "a problem finding has a comment").not.toBe("");
    expect(comment, "no instance tags or underscores").not.toMatch(/<\d+>|_/);
    expect(comment.charAt(0), "starts like a sentence").toMatch(/[A-Z0-9]/);
    return comment;
  };
  const title = (finding: CadDrivetrainFinding | undefined) => finding?.comment?.title;

  it("names parts the way a student would", () => {
    expect(partLabel('40t Pocketed Steel Spur Gear (20 DP, 1/2" Hex Bore) <1>')).toBe("40T gear");
    expect(partLabel("7T Vortex Shaft (20DP Gear - 7T) <1>")).toBe("7T gear");
    // A draft's title names the stage that failed, so its body must not name only the other one.
    expect(partLabel("Double Gear, 20DP, 27T, 50T <1>")).toBe("27T/50T gear");
    expect(partLabel("84T 5M 9mm Wide Belt <1>")).toBe("84T belt");
    expect(partLabel("HTD 24 Tooth Pulley <2>")).toBe("24T pulley");
    expect(partLabel('1/2" Rounded Hex (11.5" L, 13.75mm OD) <1>')).toBe('1/2" Rounded Hex');
    expect(partLabel("Deadaxle Tube_9.75_in <3>")).toBe("Deadaxle Tube 9.75 in");
    expect(partLabel("(Copy) <1>")).toBe("(Copy)");
    // Motors and controllers go by the name a team uses for them.
    expect(partLabel("SPARK Flex Brushless Motor Controller <1>")).toBe("SPARK Flex");
    expect(partLabel("NEO Vortex Brushless Motor <1>")).toBe("NEO Vortex");
    expect(partLabel("Kraken X60 <1>")).toBe("Kraken X60");
    // Only a product name is short enough: a generic name keeps the word that says what it is.
    expect(partLabel("NEO 550 Brushless Motor <1>")).toBe("NEO 550");
    expect(partLabel("Talon FX Motor Controller <1>")).toBe("Talon FX");
    expect(partLabel("Motor Controller <1>")).toBe("Motor Controller");
    expect(partLabel("Intake Motor <1>")).toBe("Intake Motor");
    expect(partLabel("Shooter Motor Controller <1>")).toBe("Shooter Motor Controller");
    expect(partLabel("Brushless Motor <1>")).toBe("Brushless Motor");
    expect(partPhrase("<1>")).toBe("the unnamed part");
    expect(partLabel(`${"Bracket ".repeat(40)}<1>`).length).toBeLessThanOrEqual(120);
    // A cut never splits an emoji, and invisible characters do not make a name.
    const emoji = `${"x".repeat(119)}\u{1F534} Red <1>`;
    for (const text of [partLabel(emoji), fullName(emoji), partPhrase(emoji)])
      expect(text.isWellFormed(), text).toBe(true);
    expect(partLabel("\u200B\u200B <1>")).toBe("unnamed part");
    expect(fullName("\u200B <1>")).toBe("unnamed part");
    // An Onshape default name takes no article.
    expect(partPhrase("Part 20 <3>")).toBe("Part 20");
    expect(partPhrase("13 in. Hex Shaft <1>")).toBe("the 13 in. Hex Shaft");
    expect(partList(["13 in. Hex Shaft <1>", "13 in. Hex Shaft <2>", "Part 4 <1>"])).toBe(
      "the 13 in. Hex Shaft (2 of them) and Part 4",
    );
  });

  it("gives a gear spacing problem its numbers and a next step, and keeps the agent's names", () => {
    const s = scene();
    s.add("7T Vortex Shaft (20DP Gear - 7T) <1>", pinionShaft(), along("y", [0, 0, 0]));
    s.add(
      '40t Pocketed Steel Spur Gear (20 DP, 1/2" Hex Bore) <1>',
      gear(40),
      along("y", [1.152, 0, 0]),
    );
    const [finding] = ofKind(s.analyze(), "gear-mesh");
    expect(readable(finding)).toBe(
      "The 7T gear and the 40T gear are 1.152 in apart, but these 20 DP gears need 1.175 in. They are 0.023 in too close and will bind. The stage is 5.71:1. Move one shaft so the centers are 1.175 in apart.",
    );
    expect(title(finding)).toBe("7T and 40T gears are too close");
    expect(finding?.summary).toContain("7T Vortex Shaft (20DP Gear - 7T) <1>");
  });

  it("tells two gears with one tooth count apart, and words gears whose faces miss", () => {
    const s = scene();
    s.add('40t Steel Spur Gear (20 DP, 1/2" Hex Bore) <1>', gear(40), along("y", [0, 0, 0]));
    s.add('40t Steel Spur Gear (20 DP, 1/2" Hex Bore) <2>', gear(40), along("y", [2.2, 0, 0]));
    const [twin] = ofKind(s.analyze(), "gear-mesh");
    expect(readable(twin)).toMatch(
      /^The two 40T gears are 2\.200 in apart, .* too far apart and will skip\./,
    );
    expect(title(twin)).toBe("Two 40T gears are too far apart");
    const offset = scene();
    offset.add('20t Steel Spur Gear (20 DP, 1/2" Hex Bore) <1>', gear(20), along("y", [0, 0, 0]));
    offset.add(
      '40t Steel Spur Gear (20 DP, 1/2" Hex Bore) <1>',
      gear(40),
      along("y", [1.5, 0.55, 0]),
    );
    const [missed] = ofKind(offset.analyze(), "gear-mesh");
    expect(readable(missed)).toBe(
      "The 20T gear and the 40T gear are at mesh distance, but their faces miss each other by 0.050 in along the shaft, so they don't mesh. Move one gear along its shaft so the faces line up.",
    );
    expect(title(missed)).toBe("20T and 40T gears miss each other");
  });

  it("states both errors when gears are set at the wrong spacing and their faces miss", () => {
    const s = scene();
    s.add('20t Steel Spur Gear (20 DP, 1/2" Hex Bore) <1>', gear(20), along("y", [0, 0, 0]));
    s.add('40t Steel Spur Gear (20 DP, 1/2" Hex Bore) <1>', gear(40), along("y", [1.3, 0.55, 0]));
    const [finding] = ofKind(s.analyze(), "gear-mesh");
    expect(finding?.summary).toContain("1.300 in apart");
    expect(finding?.summary).toContain("miss each other by 0.050 in");
    expect(readable(finding)).toBe(
      "The 20T gear and the 40T gear are 1.300 in apart, but these 20 DP gears need 1.500 in, and their faces miss each other by 0.050 in along the shaft, so they don't mesh. Move one gear along its shaft so the faces line up, and move one shaft so the centers are 1.500 in apart.",
    );
    expect(title(finding)).toBe("20T and 40T gears do not mesh");
  });

  it("words a belt with no pulleys and a belt with one bare end", () => {
    // 70T HTD 5 mm on two 24T pulleys needs 115.1 mm centers.
    const centers = 115.1 / 1000 / INCH;
    const pitchRadius = (24 * 5) / (2 * Math.PI) / 1000;
    const belt = (pulleys: readonly number[]) => {
      const s = scene();
      s.add(
        "70T 5M 9mm Wide Belt <1>",
        beltLoop(centers * INCH, pitchRadius, 0.009),
        along("y", [0, 0, 0]),
      );
      for (const x of pulleys)
        s.add("HTD 24 Tooth Pulley <1>", cylinder(pitchRadius, 0.012), along("y", [x, 0, 0]));
      return ofKind(s.analyze(), "loop")[0];
    };
    expect(readable(belt([]))).toBe(
      "The 70T belt (350 mm) has no pulleys, so nothing turns it and it drives nothing. Add a pulley at each end, or remove the belt if it is left over, then check its length against the centers.",
    );
    expect(title(belt([]))).toBe("70T belt has no pulleys");
    expect(readable(belt([-centers / 2]))).toBe(
      "The 70T belt has no pulley at one end; it wraps only the 24T pulley. Add a pulley at the bare end, then check the belt's length against the centers.",
    );
    expect(title(belt([-centers / 2]))).toBe("70T belt has no pulley at one end");
  });

  it("words a controller docked in front of its motor", () => {
    const s = scene();
    s.add("NEO Vortex Brushless Motor <1>", vortex(), along("y", [0, 0, 0]));
    s.add("Vortex Shaft (20DP Gear - 7T) <1>", pinionShaft(), along("y", [0, -2.4, 0]));
    s.add(
      "SPARK Flex Brushless Motor Controller <1>",
      cylinder(1.45 * INCH, 1.17 * INCH),
      along("y", [0, -2.1, 0]),
    );
    expect(readable(ofKind(s.analyze(), "motor-mount")[0])).toBe(
      "The SPARK Flex sits in front of the NEO Vortex, on the side its shaft comes out of. That puts it between the motor face and the plate the motor bolts to, so the motor is not held. Controllers that dock to a motor go on the back. Move the controller to the back of the motor so the motor face bolts to its plate.",
    );
  });

  it("words rollers no motor reaches, one or several", () => {
    const unpowered = (rollers: number) => {
      const s = scene();
      s.add("NEO Vortex Brushless Motor <1>", vortex(), along("y", [0, 0, 0]));
      s.add("Vortex Shaft (20DP Gear - 7T) <1>", pinionShaft(), along("y", [0, -2.4, 0]));
      s.add(
        '40t Steel Spur Gear (20 DP, 1/2" Hex Bore) <1>',
        gear(40),
        along("y", [1.178, -2.4, 0]),
      );
      s.add("Driven Hex Shaft <1>", hexShaft(10), along("y", [1.178, -6, 0]));
      for (let i = 0; i < rollers; i++)
        s.add(
          `Deadaxle Tube_9.75_in <${i + 1}>`,
          cylinder(INCH, 9.75 * INCH),
          along("y", [6 + 3 * i, -6, 0]),
        );
      const [finding] = ofKind(s.analyze(), "unpowered");
      expect(finding?.problem).toBe(true);
      return finding;
    };
    // The draft says where power stops, the way a mentor would point at it.
    expect(readable(unpowered(2))).toBe(
      "None of the 2 rollers is driven: power from the motor stops at the Driven Hex Shaft, and no gear, belt, or chain carries it on to the rollers. Add a gear or belt stage from the Driven Hex Shaft to the rollers.",
    );
    expect(title(unpowered(2))).toBe("Motor does not reach the rollers");
    expect(readable(unpowered(1))).toBe(
      "The roller is not driven: power from the motor stops at the Driven Hex Shaft, and no gear, belt, or chain carries it on to the roller. Add a gear or belt stage from the Driven Hex Shaft to the roller.",
    );
    expect(title(unpowered(1))).toBe("Motor does not reach the roller");
  });

  it("keeps a long list of parts out of the comment, so it keeps its whole sentence and next step", () => {
    const s = scene();
    s.add("NEO Vortex Brushless Motor <1>", vortex(), along("y", [0, 0, 0]));
    s.add("Vortex Shaft (20DP Gear - 7T) <1>", pinionShaft(), along("y", [0, -2.4, 0]));
    s.add('40t Steel Spur Gear (20 DP, 1/2" Hex Bore) <1>', gear(40), along("y", [1.178, -2.4, 0]));
    s.add("Driven Hex Shaft <1>", hexShaft(10), along("y", [1.178, -6, 0]));
    for (let i = 0; i < 40; i++)
      s.add(
        `Roller ${i} ${"x".repeat(110)} <1>`,
        cylinder(INCH, 9.75 * INCH),
        along("y", [6 + 3 * i, -6, 0]),
      );
    const comment = readable(ofKind(s.analyze(), "unpowered")[0]);
    expect(comment.length).toBeLessThan(3950);
    expect(comment).toMatch(/^None of the 40 rollers is driven: /);
    expect(comment).not.toContain("xxxx");
    expect(comment.endsWith("from the Driven Hex Shaft to the rollers.")).toBe(true);
  });

  it("leaves facts and merged kinds to the agent's summary and the draft", () => {
    // A traced power path is not a problem, and a bearing draft is worded once for every shaft.
    const s = scene();
    s.add("NEO Vortex Brushless Motor <1>", vortex(), along("y", [0, 0, 0]));
    s.add("Vortex Shaft (20DP Gear - 7T) <1>", pinionShaft(), along("y", [0, -2.4, 0]));
    s.add('40t Steel Spur Gear (20 DP, 1/2" Hex Bore) <1>', gear(40), along("y", [1.178, -2.4, 0]));
    s.add("Driven Hex Shaft <1>", hexShaft(10), along("y", [1.178, -6, 0]));
    const findings = s.analyze();
    expect(ofKind(findings, "power-path")[0]?.comment).toBeUndefined();
    expect(ofKind(findings, "shaft-support")[0]?.comment).toBeUndefined();
  });
});
