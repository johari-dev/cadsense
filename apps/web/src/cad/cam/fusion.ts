// Opens a plate in Fusion through the Cadsense Bridge add-in (integrations/fusion). The add-in
// builds the plate as a solid with an empty milling setup; tools and toolpaths are made in Fusion.
// It listens on this computer only, so the browser calls it directly: Fusion has to run on the
// computer showing Cadsense, wherever the server is.
import * as Schema from "effect/Schema";
import * as Option from "effect/Option";
import type { PlateGeometry } from "./plateGeometry";

const BRIDGE_URL = "http://127.0.0.1:27190";
/** The request format, `API` in CadsenseBridge.py. A bridge answering another one is replaced. */
const BRIDGE_API = 2;

/**
 * Whether the add-in can take a plate: `missing` when nothing answers (Fusion is not installed,
 * not running, or runs without the add-in), `outdated` when an add-in for another version answers.
 */
export type BridgeStatus = "ready" | "missing" | "outdated";

const decodeHealth = Schema.decodeUnknownOption(Schema.Struct({ api: Schema.Number }));
const decodeResult = Schema.decodeUnknownSync(
  Schema.Struct({
    /** Whether an open document already held this plate and was rebuilt. */
    replaced: Schema.Boolean,
  }),
);
const decodeFailure = Schema.decodeUnknownOption(Schema.Struct({ error: Schema.String }));

/**
 * Asks the add-in whether it is there and speaks this version. A closed local port can hang
 * instead of refusing (WSL, firewalls), so this gives up after 3 seconds.
 */
export const checkBridge = async (): Promise<BridgeStatus> => {
  const health: unknown = await fetch(`${BRIDGE_URL}/health`, {
    signal: AbortSignal.timeout(3000),
  })
    .then((response) => (response.ok ? response.json() : null))
    .catch(() => null);
  if (health === null) return "missing";
  return Option.match(decodeHealth(health), {
    onNone: () => "outdated" as const,
    onSome: ({ api }) => (api === BRIDGE_API ? ("ready" as const) : ("outdated" as const)),
  });
};

/**
 * Builds the plate in Fusion; call `checkBridge` first. `key` names the plate across sends:
 * sending the same key again rebuilds the open document that holds it instead of opening another.
 */
export const openPlateInFusion = async (job: {
  readonly key: string;
  readonly name: string;
  readonly plate: PlateGeometry;
}): Promise<{ readonly replaced: boolean }> => {
  const response = await fetch(`${BRIDGE_URL}/plates`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ api: BRIDGE_API, ...job }),
    // The add-in gives up on a build after two minutes.
    signal: AbortSignal.timeout(150_000),
  }).catch(() => null);
  if (!response) throw new Error("Fusion stopped answering while it built the plate.");
  const body: unknown = await response.json().catch(() => null);
  if (!response.ok)
    throw new Error(
      Option.match(decodeFailure(body), {
        onNone: () => `Fusion could not build the plate (HTTP ${response.status}).`,
        onSome: ({ error }) => error,
      }),
    );
  return decodeResult(body);
};

/** The add-in folder as a zip, so a user without the repo can install it in Fusion. */
export const bridgeAddinZip = async (): Promise<Blob> => {
  const [{ zipSync, strToU8 }, script, manifest, readme] = await Promise.all([
    import("fflate"),
    import("../../../../../integrations/fusion/CadsenseBridge/CadsenseBridge.py?raw"),
    import("../../../../../integrations/fusion/CadsenseBridge/CadsenseBridge.manifest?raw"),
    import("../../../../../integrations/fusion/CadsenseBridge/README.md?raw"),
  ]);
  const zip = zipSync({
    CadsenseBridge: {
      "CadsenseBridge.py": strToU8(script.default),
      "CadsenseBridge.manifest": strToU8(manifest.default),
      "README.md": strToU8(readme.default),
    },
  });
  return new Blob([zip], { type: "application/zip" });
};
