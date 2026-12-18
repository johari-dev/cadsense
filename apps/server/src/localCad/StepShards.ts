/**
 * Splits a large STEP file into shards that tessellate in parallel.
 *
 * occt-import-js is WebAssembly with a hard 2 GiB heap, and it reads a file on one thread. A 47 MB
 * Onshape assembly fills the heap: OpenCascade then drops every face it cannot allocate, so the
 * import reports the whole part tree with zero triangles, after about 70 s.
 *
 * Each shard keeps all the file's structure (products, placements, colors, names) and the geometry
 * of only some solids. Every other solid becomes a tiny marker solid, so each shard yields the same
 * part tree and the same meshes in the same order as the whole file. `mergeShardModels` takes each
 * mesh from the shard where its body is real, and `isStubMesh` tells the marker from a real body.
 * Bodies are packed by size, so shards take about the same time.
 */

/**
 * Solids, which occt turns into one mesh each, so one marker solid stands in for one. Anything else
 * stays in every shard. That includes surface models (`SHELL_BASED_SURFACE_MODEL`): occt makes a
 * mesh per shell of one and sometimes per face, so no marker matches its mesh count, and a 2015
 * SolidWorks drivetrain export with five of them never merged.
 */
const BODY_TYPES: ReadonlySet<string> = new Set([
  "MANIFOLD_SOLID_BREP",
  "BREP_WITH_VOIDS",
  "FACETED_BREP",
  "FACETED_BREP_WITH_VOIDS",
]);

/**
 * The marker that replaces a body in the shards it does not belong to: a tetrahedron with edges
 * `1 : RATIO_B : RATIO_C` along three axes, `STUB_METRES` long on its shortest. An empty shell would
 * be simpler, but occt drops empty solids and lists them after the real ones, which reorders a
 * part's meshes. A placement keeps edge-length ratios, whatever its rotation or mirror. The size is
 * in metres, large against float32 noise in the meshes, so the file's unit must be known.
 */
const STUB_METRES = 0.01;
const RATIO_B = 1.2347;
const RATIO_C = 1.6731;
const STUB_DISTANCES = (() => {
  const [a, b, c] = [1, RATIO_B, RATIO_C];
  return [a, b, c, Math.hypot(a, b), Math.hypot(a, c), Math.hypot(b, c)].toSorted((x, y) => x - y);
})();

type Vec3 = readonly [number, number, number];
const minus = (p: Vec3, q: Vec3): Vec3 => [p[0] - q[0], p[1] - q[1], p[2] - q[2]];
const cross = (p: Vec3, q: Vec3): Vec3 => [
  p[1] * q[2] - p[2] * q[1],
  p[2] * q[0] - p[0] * q[2],
  p[0] * q[1] - p[1] * q[0],
];
/** A STEP real: it always has a decimal point. */
const real = (value: number) => {
  const text = value.toFixed(12);
  return text.includes(".") ? text : `${text}.`;
};

/**
 * The STEP lines of the marker's closed shell, from entity id `first`, in a file whose length unit
 * is `unitMetres` metres, and the shell's id.
 */
const stubShell = (first: number, unitMetres: number) => {
  const size = STUB_METRES / unitMetres;
  const lines: string[] = [];
  const add = (body: string) => {
    lines.push(`#${first + lines.length}=${body};`);
    return first + lines.length - 1;
  };
  const vector = (v: Vec3) => `(${v.map(real).join(",")})`;
  const direction = (v: Vec3) => {
    const length = Math.hypot(...v);
    return add(`DIRECTION('',${vector([v[0] / length, v[1] / length, v[2] / length])})`);
  };
  const corners: readonly Vec3[] = [
    [0, 0, 0],
    [size, 0, 0],
    [0, size * RATIO_B, 0],
    [0, 0, size * RATIO_C],
  ];
  const points = corners.map((corner) => add(`CARTESIAN_POINT('',${vector(corner)})`));
  const vertices = points.map((point) => add(`VERTEX_POINT('',#${point})`));
  // One straight edge per pair of corners, running from the lower corner to the higher.
  const edges = new Map<string, number>();
  corners.forEach((from, low) =>
    corners.slice(low + 1).forEach((to, offset) => {
      const high = low + 1 + offset;
      const line = add(
        `LINE('',#${points[low]},#${add(`VECTOR('',#${direction(minus(to, from))},1.)`)})`,
      );
      edges.set(
        `${low}-${high}`,
        add(`EDGE_CURVE('',#${vertices[low]},#${vertices[high]},#${line},.T.)`),
      );
    }),
  );
  // Each face lists its corners counterclockwise seen from outside, so its normal points out.
  const faces = (
    [
      [0, 2, 1],
      [0, 1, 3],
      [0, 3, 2],
      [1, 2, 3],
    ] as const
  ).map((corner) => {
    const [p, q, r] = corner;
    const loop = [
      [p, q],
      [q, r],
      [r, p],
    ].map(([from, to]) =>
      add(
        `ORIENTED_EDGE('',*,*,#${edges.get(`${Math.min(from!, to!)}-${Math.max(from!, to!)}`)},${from! < to! ? ".T." : ".F."})`,
      ),
    );
    const bound = add(
      `FACE_OUTER_BOUND('',#${add(`EDGE_LOOP('',(${loop.map((edge) => `#${edge}`).join(",")}))`)},.T.)`,
    );
    const along = minus(corners[q]!, corners[p]!);
    const normal = cross(along, minus(corners[r]!, corners[p]!));
    const placement = add(
      `AXIS2_PLACEMENT_3D('',#${points[p]},#${direction(normal)},#${direction(along)})`,
    );
    return add(`ADVANCED_FACE('',(#${bound}),#${add(`PLANE('',#${placement})`)},.T.)`);
  });
  return {
    lines,
    shell: add(`CLOSED_SHELL('',(${faces.map((face) => `#${face}`).join(",")}))`),
  };
};

/**
 * Whether a tessellated mesh is a marker made by `splitStepGeometry`: four faces whose points are
 * the marker's four corners, whatever size or placement.
 */
export const isStubMesh = (mesh: {
  readonly faces: readonly unknown[];
  readonly position: Float32Array;
  readonly index: Uint32Array;
}) => {
  const points = mesh.position.length / 3;
  if (mesh.faces.length !== 4 || mesh.index.length !== 12 || points > 24) return false;
  const distances: number[] = [];
  for (let first = 0; first < points; first += 1)
    for (let second = first + 1; second < points; second += 1)
      distances.push(
        Math.hypot(
          mesh.position[first * 3]! - mesh.position[second * 3]!,
          mesh.position[first * 3 + 1]! - mesh.position[second * 3 + 1]!,
          mesh.position[first * 3 + 2]! - mesh.position[second * 3 + 2]!,
        ),
      );
  // Each corner repeats once per face. Distances far below the longest edge are those repeats,
  // equal up to float noise, so what is left, grouped, is the six edges.
  const longest = Math.max(...distances);
  const edges = distances
    .filter((distance) => distance > longest * 1e-2)
    .toSorted((x, y) => x - y)
    .filter((distance, at, all) => at === 0 || distance - all[at - 1]! > 1e-3 * distance);
  const smallest = edges[0] ?? 0;
  const distinct = edges.map((distance) => distance / smallest);
  const unit = STUB_DISTANCES[0]!;
  return (
    distinct.length === STUB_DISTANCES.length &&
    distinct.every((ratio, at) => Math.abs(ratio - STUB_DISTANCES[at]! / unit) < 1e-3 * ratio)
  );
};

/** A growable list of non-negative integers, for entity tables of millions of rows. */
class IntList {
  private data = new Int32Array(1 << 12);
  length = 0;

  push(value: number) {
    if (this.length === this.data.length) {
      const grown = new Int32Array(this.data.length * 2);
      grown.set(this.data);
      this.data = grown;
    }
    this.data[this.length++] = value;
  }

  /** The values so far, in a right-sized array. */
  freeze() {
    return this.data.slice(0, this.length);
  }
}

/** A STEP file's DATA section as flat tables, one row per `#id=TYPE(...)` statement. */
interface StepEntities {
  readonly text: string;
  /** Offset where the DATA section's statements start. */
  readonly dataStart: number;
  /** Offset of the ENDSEC that closes the DATA section. */
  readonly dataEnd: number;
  readonly count: number;
  readonly start: Int32Array;
  /** Offset just past each statement's `;`. */
  readonly end: Int32Array;
  readonly id: Int32Array;
  readonly typeName: readonly string[];
  /** Index into `typeName`, per entity. */
  readonly type: Int32Array;
  /** References of entity `e` are `refs[refOffset[e]..refOffset[e + 1]]`, as entity rows. */
  readonly refOffset: Int32Array;
  readonly refs: Int32Array;
  readonly maxId: number;
}

const isDigit = (code: number) => code >= 48 && code <= 57;
const isTypeChar = (code: number) =>
  (code >= 65 && code <= 90) || isDigit(code) || code === 95 || (code >= 97 && code <= 122);

/**
 * Reads the DATA section. Strings (`'it''s'`) and comments are skipped, so a part named
 * `#10-32 Rivet Nut` is not a reference. Returns null for anything this reader does not expect,
 * which sends the caller to the unsplit path.
 */
const readEntities = (text: string): StepEntities | null => {
  const dataKeyword = /(?:^|[\s;])DATA\s*;/.exec(text);
  if (!dataKeyword) return null;
  const dataStart = dataKeyword.index + dataKeyword[0].length;
  const dataEnd = text.lastIndexOf("ENDSEC");
  if (dataEnd < dataStart) return null;

  const start = new IntList();
  const end = new IntList();
  const id = new IntList();
  const type = new IntList();
  const refOffset = new IntList();
  const rawRefs = new IntList();
  const typeName: string[] = [];
  const typeIndex = new Map<string, number>();
  let maxId = 0;

  let at = dataStart;
  while (at < dataEnd) {
    const first = text.charCodeAt(at);
    if (first <= 32) {
      at += 1;
      continue;
    }
    if (first === 47 && text.charCodeAt(at + 1) === 42) {
      const close = text.indexOf("*/", at + 2);
      if (close < 0) return null;
      at = close + 2;
      continue;
    }
    if (first !== 35) return null;

    let cursor = at + 1;
    let entityId = 0;
    while (isDigit(text.charCodeAt(cursor))) {
      entityId = entityId * 10 + text.charCodeAt(cursor) - 48;
      cursor += 1;
    }
    if (cursor === at + 1) return null;
    while (text.charCodeAt(cursor) <= 32) cursor += 1;
    if (text.charCodeAt(cursor) !== 61) return null;
    cursor += 1;
    while (text.charCodeAt(cursor) <= 32) cursor += 1;
    const typeStart = cursor;
    while (isTypeChar(text.charCodeAt(cursor))) cursor += 1;
    // A complex entity, `#1=(A() B())`, has no single type name.
    const name = text.slice(typeStart, cursor);
    let nameIndex = typeIndex.get(name);
    if (nameIndex === undefined) {
      nameIndex = typeName.length;
      typeName.push(name);
      typeIndex.set(name, nameIndex);
    }

    refOffset.push(rawRefs.length);
    let inString = false;
    for (; ; cursor += 1) {
      const code = text.charCodeAt(cursor);
      if (Number.isNaN(code)) return null;
      if (inString) {
        if (code === 39) {
          if (text.charCodeAt(cursor + 1) === 39) cursor += 1;
          else inString = false;
        }
      } else if (code === 39) {
        inString = true;
      } else if (code === 47 && text.charCodeAt(cursor + 1) === 42) {
        const close = text.indexOf("*/", cursor + 2);
        if (close < 0) return null;
        cursor = close + 1;
      } else if (code === 35) {
        let target = 0;
        let digit = cursor + 1;
        while (isDigit(text.charCodeAt(digit))) {
          target = target * 10 + text.charCodeAt(digit) - 48;
          digit += 1;
        }
        if (digit > cursor + 1) rawRefs.push(target);
        cursor = digit - 1;
      } else if (code === 59) {
        break;
      }
    }

    start.push(at);
    end.push(cursor + 1);
    id.push(entityId);
    type.push(nameIndex);
    if (entityId > maxId) maxId = entityId;
    at = cursor + 1;
  }
  refOffset.push(rawRefs.length);

  // An id table that large means a file this reader should not guess at.
  if (maxId > 200_000_000) return null;
  const ids = id.freeze();
  const rowOfId = new Int32Array(maxId + 1).fill(-1);
  ids.forEach((entityId, row) => {
    rowOfId[entityId] = row;
  });
  const refs = rawRefs.freeze();
  for (let index = 0; index < refs.length; index += 1) {
    const target = refs[index]!;
    refs[index] = target <= maxId ? rowOfId[target]! : -1;
  }
  return {
    text,
    dataStart,
    dataEnd,
    count: ids.length,
    start: start.freeze(),
    end: end.freeze(),
    id: ids,
    typeName,
    type: type.freeze(),
    refOffset: refOffset.freeze(),
    refs,
    maxId,
  };
};

const SI_PREFIX_METRES: Readonly<Record<string, number>> = {
  $: 1,
  ".MICRO.": 1e-6,
  ".MILLI.": 1e-3,
  ".CENTI.": 1e-2,
  ".DECI.": 1e-1,
  ".KILO.": 1e3,
};
const CONVERSION_UNIT_METRES: Readonly<Record<string, number>> = { INCH: 0.0254, FOOT: 0.3048 };

/**
 * The file's length unit in metres, or null when it has none, several, or one this does not know.
 * Only a file with one length unit can take markers of a known size. The units that count are the
 * ones a representation context assigns, not helper units such as the centimetre that defines an
 * inch.
 */
const lengthUnitMetres = (entities: StepEntities) => {
  const { text, start, end, refOffset, refs } = entities;
  const statementOf = (row: number) => text.slice(start[row], end[row]);
  // STEP allows whitespace between any two tokens: SolidWorks writes `LENGTH_UNIT ( )` and
  // `SI_UNIT ( $, .METRE. )`, Onshape `LENGTH_UNIT()`.
  const isLengthUnit = (statement: string) => /LENGTH_UNIT\s*\(\s*\)/.test(statement);
  const unitOf = (statement: string) => {
    const prefix = /SI_UNIT\s*\(\s*(\$|\.[A-Z]+\.)\s*,\s*\.METRE\.\s*\)/.exec(statement)?.[1];
    if (prefix) return SI_PREFIX_METRES[prefix] ?? null;
    const conversion = /CONVERSION_BASED_UNIT\s*\(\s*'([A-Z]+)'/i.exec(statement)?.[1];
    return CONVERSION_UNIT_METRES[conversion?.toUpperCase() ?? ""] ?? null;
  };
  const units = new Set<number | null>();
  for (let row = 0; row < entities.count; row += 1) {
    // `#9=(GEOMETRIC_REPRESENTATION_CONTEXT(3) GLOBAL_UNIT_ASSIGNED_CONTEXT((#5,#6,#7)) ...)` is a
    // complex entity, so it has no type name.
    if (entities.typeName[entities.type[row]!] !== "") continue;
    if (!statementOf(row).includes("GLOBAL_UNIT_ASSIGNED_CONTEXT")) continue;
    for (let ref = refOffset[row]!; ref < refOffset[row + 1]!; ref += 1) {
      const target = refs[ref]!;
      if (target >= 0 && isLengthUnit(statementOf(target))) units.add(unitOf(statementOf(target)));
    }
  }
  const [unit] = units;
  return units.size === 1 && unit ? unit : null;
};

/** The outcome of `splitStepGeometry`, with sizes for logs and tests. */
export interface StepShards {
  /** Each holds the geometry of some bodies. Together they hold every body once. */
  readonly shards: readonly Uint8Array[];
  /** Bodies split across the shards. */
  readonly bodies: number;
  /** Bytes every shard repeats: the structure and anything that is not a body. */
  readonly sharedBytes: number;
}

/**
 * Splits `bytes` into at most `shardCount` shards by body. Returns null when splitting cannot help
 * or is not safe: fewer than two bodies, text this reader does not understand, or a file that is
 * mostly structure, where each shard would repeat most of it.
 */
export const splitStepGeometry = (bytes: Uint8Array, shardCount: number): StepShards | null => {
  const text = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("latin1");
  const entities = readEntities(text);
  if (!entities) return null;
  const unitMetres = lengthUnitMetres(entities);
  if (!unitMetres) return null;
  const { count, start, end, id, type, typeName, refOffset, refs } = entities;

  const bodyRows: number[] = [];
  const isBodyType = typeName.map((name) => BODY_TYPES.has(name));
  for (let row = 0; row < count; row += 1) if (isBodyType[type[row]!]) bodyRows.push(row);
  const shardTotal = Math.min(shardCount, bodyRows.length);
  if (shardTotal < 2) return null;

  // The first body to reach an entity owns it, which sizes each body. Entities no body reaches
  // (structure, colors, units) belong to every shard.
  const owner = new Int32Array(count).fill(-1);
  const weight: number[] = [];
  const pending: number[] = [];
  bodyRows.forEach((body, ordinal) => {
    let bytesOwned = 0;
    pending.push(body);
    while (pending.length > 0) {
      const row = pending.pop()!;
      if (owner[row] !== -1) continue;
      owner[row] = ordinal;
      bytesOwned += end[row]! - start[row]!;
      for (let ref = refOffset[row]!; ref < refOffset[row + 1]!; ref += 1) {
        const target = refs[ref]!;
        if (target >= 0 && owner[target] === -1) pending.push(target);
      }
    }
    weight.push(bytesOwned);
  });
  let sharedBytes = text.length - (entities.dataEnd - entities.dataStart);
  let bodyBytes = 0;
  for (let row = 0; row < count; row += 1) {
    const size = end[row]! - start[row]!;
    if (owner[row] === -1) sharedBytes += size;
    else bodyBytes += size;
  }
  if (bodyBytes < sharedBytes) return null;

  // Largest body first onto the lightest shard, so shards finish together.
  const shardOf = new Int32Array(bodyRows.length);
  const load = Array.from({ length: shardTotal }, () => 0);
  bodyRows
    .map((_, ordinal) => ordinal)
    .toSorted((a, b) => weight[b]! - weight[a]! || a - b)
    .forEach((ordinal) => {
      const lightest = load.indexOf(Math.min(...load));
      shardOf[ordinal] = lightest;
      load[lightest] = load[lightest]! + weight[ordinal]!;
    });

  // The file with only the bodies of `shard` real. Any other body becomes a marker solid, so the
  // part tree and every part's mesh order are unchanged.
  const stub = stubShell(entities.maxId + 1, unitMetres);
  const reached = new Int32Array(count).fill(-1);
  const emit = (shard: number) => {
    const isStub = new Uint8Array(count);
    bodyRows.forEach((body, ordinal) => {
      if (shardOf[ordinal] === shard) pending.push(body);
      else isStub[body] = 1;
    });
    while (pending.length > 0) {
      const row = pending.pop()!;
      if (reached[row] === shard) continue;
      reached[row] = shard;
      for (let ref = refOffset[row]!; ref < refOffset[row + 1]!; ref += 1) {
        const target = refs[ref]!;
        if (target >= 0 && reached[target] !== shard) pending.push(target);
      }
    }
    const pieces = [text.slice(0, entities.dataStart), "\n"];
    for (let row = 0; row < count; row += 1) {
      if (isStub[row]) pieces.push(`#${id[row]}=MANIFOLD_SOLID_BREP('',#${stub.shell});\n`);
      else if (owner[row] === -1 || reached[row] === shard)
        pieces.push(text.slice(start[row], end[row]), "\n");
    }
    pieces.push(...stub.lines.map((line) => `${line}\n`), text.slice(entities.dataEnd));
    return Buffer.from(pieces.join(""), "latin1");
  };
  return {
    shards: Array.from({ length: shardTotal }, (_, shard) => emit(shard)),
    bodies: bodyRows.length,
    sharedBytes,
  };
};
