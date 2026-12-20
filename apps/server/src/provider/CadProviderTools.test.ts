import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";
import { cadMcpToolDefinitions } from "../cadMcp/CadMcpTools.ts";
import {
  cadToolDefinitions,
  cadToolInputSchema,
  mcpCadToolDefinitions,
} from "./CadProviderTools.ts";

// Ways a tool's input schema can stop agents from seeing the tool:
// 1. A union input (cad_measure's two modes) encodes as a top-level anyOf. Claude Code 2.1.325
//    drops MCP tools whose input schema has one.
// 2. Effect's empty Struct (cad_context) encodes as anyOf [object, array].
// 3. A top-level oneOf, allOf, or $ref hides the object shape the same way.
// 4. Overriding `type: "object"` on top of a union hides 1 to 3 instead of fixing them.
// 5. A schema with no `properties`, which OpenAI function tools and some MCP clients expect.
// 6. A tool list built somewhere else (the MCP listing, `cadsense mcp`) that skips the check.
const plainObject = (name: string, inputSchema: object) => {
  const schema: Record<string, unknown> = { ...inputSchema };
  expect({ name, type: schema.type }).toEqual({ name, type: "object" });
  for (const key of ["anyOf", "oneOf", "allOf", "$ref"])
    expect({ name, has: Object.hasOwn(schema, key) }).toEqual({ name, has: false });
  expect({ name, properties: typeof schema.properties }).toEqual({ name, properties: "object" });
};

describe("CAD tool input schemas", () => {
  it("are plain objects at the top level for every tool list", () => {
    for (const list of [cadToolDefinitions, mcpCadToolDefinitions, cadMcpToolDefinitions])
      for (const tool of list) plainObject(tool.name, tool.inputSchema);
    expect(cadToolDefinitions.map((tool) => tool.name)).toEqual(
      expect.arrayContaining(["cad_context", "cad_measure"]),
    );
  });

  it("refuses a union input instead of advertising it", () => {
    const union = Schema.Union([
      Schema.Struct({ mode: Schema.Literal("a") }),
      Schema.Struct({ mode: Schema.Literal("b") }),
    ]);
    expect(() => cadToolInputSchema("union", union)).toThrow(/anyOf/);
    expect(() => cadToolInputSchema("empty", Schema.Struct({}))).toThrow(/anyOf/);
    expect(() => cadToolInputSchema("text", Schema.String)).toThrow(/string/);
  });

  it("gives cad_measure both modes' fields and a required mode", () => {
    const schema = cadToolDefinitions.find((tool) => tool.name === "cad_measure")!.inputSchema;
    expect(Object.keys(schema.properties).toSorted()).toEqual([
      "expectedRevision",
      "from",
      "fromOccurrenceId",
      "mode",
      "snapshotId",
      "to",
      "toOccurrenceId",
    ]);
    expect(schema.required).toEqual(["expectedRevision", "snapshotId", "mode"]);
  });
});
