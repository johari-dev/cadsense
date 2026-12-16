/** The parts of occt-import-js this prototype reads. The package ships no types. */
declare module "occt-import-js" {
  export interface OcctMesh {
    readonly name: string;
    /** Linear RGB, 0..1. */
    readonly color?: readonly [number, number, number];
    readonly attributes: {
      readonly position: { readonly array: ArrayLike<number> };
      readonly normal?: { readonly array: ArrayLike<number> };
    };
    readonly index: { readonly array: ArrayLike<number> };
  }
  export interface OcctResult {
    readonly success: boolean;
    /** One mesh per part, already placed in world coordinates. */
    readonly meshes: ReadonlyArray<OcctMesh>;
  }
  export interface Occt {
    ReadStepFile(bytes: Uint8Array, params: { linearUnit: "millimeter" } | null): OcctResult;
  }
  /** `wasmBinary` is the contents of dist/occt-import-js.wasm, so the module fetches nothing. */
  export default function occtimportjs(options: { wasmBinary: ArrayBuffer }): Promise<Occt>;
}
