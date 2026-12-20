/**
 * A stand-in for Anthropic's Messages API, so e2e runs start Claude Code with no account and spend
 * nothing. `agentGateway` answers it; `agentEnvironment` is the server's environment that points
 * Claude Code at it. A turn whose message carries the run's mark is answered with a call to
 * `cad_context`, and the call's result is kept. Any other request gets a short reply.
 */
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";

export const CAD_CONTEXT_TOOL = "mcp__cadsense_cad__cad_context";

interface MessagesRequest {
  readonly stream?: boolean;
  readonly tools?: ReadonlyArray<{ readonly name?: string }>;
  readonly messages?: ReadonlyArray<{ readonly role?: string; readonly content: unknown }>;
}
/** Each block of a message's content, as `{ type, ... }` records. */
const blocksOf = (content: unknown): ReadonlyArray<Record<string, unknown>> =>
  typeof content === "string"
    ? [{ type: "text", text: content }]
    : Array.isArray(content)
      ? content.filter(
          (block): block is Record<string, unknown> => typeof block === "object" && block !== null,
        )
      : [];
/** The text of a block's content, whatever its shape: a string or a list of text blocks. */
export const textOf = (content: unknown): string =>
  typeof content === "string"
    ? content
    : blocksOf(content)
        .map((block) => (typeof block.text === "string" ? block.text : textOf(block.content)))
        .join("\n");

/**
 * The stand-in for the Messages API. A turn's own request (its last user message is one of
 * this run's, and the CAD tools are offered) is answered with a call to `cad_context`. The
 * request that carries that call's result is answered with a short reply that ends the turn,
 * and the result is kept in `results`, with the message it answered. A request for a chat title
 * gets one, and anything else a short reply.
 */
export async function agentGateway(log: string, mark: string) {
  const results: Array<{ readonly message: string; readonly result: string; readonly at: number }> =
    [];
  let calls = 0;
  const server = NodeHttp.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      let body: MessagesRequest = {};
      try {
        const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (typeof parsed === "object" && parsed !== null) body = parsed;
      } catch {
        // Not JSON: answered as anything else.
      }
      const isMessages =
        request.method === "POST" &&
        (request.url ?? "").startsWith("/v1/messages") &&
        !(request.url ?? "").includes("count_tokens");
      if (!isMessages) return void response.writeHead(404).end("{}");
      const messages = body.messages ?? [];
      // Claude Code may end the list with a system message: the turn's is the last user one.
      const last = blocksOf(messages.findLast((entry) => entry.role === "user")?.content);
      const toolResult = last.find(
        (block) =>
          block.type === "tool_result" && String(block.tool_use_id).startsWith("toolu_cad_"),
      );
      // This run's message: the line of the conversation that carries the mark, if any.
      const message = messages
        .map((entry) => textOf(entry.content))
        .findLast((text) => text.includes(mark))
        ?.split("\n")
        .find((line) => line.includes(mark));
      const offers = (name: string) => body.tools?.some((tool) => tool.name === name) === true;
      const kind = toolResult
        ? "cad-result"
        : offers(CAD_CONTEXT_TOOL) &&
            last.some((block) => block.type === "text" && textOf(block.text).includes(mark))
          ? "turn"
          : offers("StructuredOutput")
            ? "title"
            : "other";
      if (toolResult && message)
        results.push({ message, result: textOf(toolResult.content), at: Date.now() });
      NodeFS.appendFileSync(
        log,
        `${JSON.stringify({ at: new Date().toISOString(), kind, message, tools: body.tools?.map((tool) => tool.name), result: toolResult ? textOf(toolResult.content).slice(0, 2_000) : undefined })}\n`,
      );
      const base = {
        id: `msg_turn_sync_${Date.now()}`,
        type: "message",
        role: "assistant",
        model: "fixture",
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      };
      const block =
        kind === "turn"
          ? { type: "tool_use", id: `toolu_cad_${++calls}`, name: CAD_CONTEXT_TOOL, input: {} }
          : kind === "title"
            ? {
                type: "tool_use",
                id: `toolu_title_${++calls}`,
                name: "StructuredOutput",
                input: { title: "Roller length" },
              }
            : { type: "text", text: kind === "cad-result" ? "Read the CAD." : "ok" };
      const stop = block.type === "tool_use" ? "tool_use" : "end_turn";
      if (body.stream !== true)
        return void response
          .writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify({ ...base, content: [block], stop_reason: stop }));
      response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      const send = (event: string, data: Record<string, unknown>) =>
        response.write(`event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`);
      send("message_start", { message: { ...base, content: [], stop_reason: null } });
      send("content_block_start", {
        index: 0,
        content_block: "input" in block ? { ...block, input: {} } : { type: "text", text: "" },
      });
      send("content_block_delta", {
        index: 0,
        delta:
          "input" in block
            ? { type: "input_json_delta", partial_json: JSON.stringify(block.input) }
            : { type: "text_delta", text: block.text },
      });
      send("content_block_stop", { index: 0 });
      send("message_delta", {
        delta: { stop_reason: stop, stop_sequence: null },
        usage: { output_tokens: 1 },
      });
      send("message_stop", {});
      response.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("The gateway did not bind.");
  return {
    url: `http://127.0.0.1:${address.port}`,
    results,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/**
 * The server's environment for Claude Code: no account of this machine's user, and the gateway
 * as its only endpoint (as `apps/server/scripts/chat-streaming-fixture.ts` does).
 */
export function agentEnvironment(dir: string, gatewayUrl: string): NodeJS.ProcessEnv {
  const kept = Object.entries(process.env).filter(
    ([name]) => !/^(CLAUDE|ANTHROPIC|CODEX|OPENAI)/.test(name),
  );
  const claudeConfig = NodePath.join(dir, "claude-config");
  const codexHome = NodePath.join(dir, "codex-home");
  NodeFS.mkdirSync(claudeConfig, { recursive: true });
  NodeFS.mkdirSync(codexHome, { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(claudeConfig, "settings.json"),
    `${JSON.stringify({ env: { ANTHROPIC_BASE_URL: gatewayUrl, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", ENABLE_TOOL_SEARCH: "false" } }, null, 2)}\n`,
  );
  return {
    ...Object.fromEntries(kept),
    CLAUDE_CONFIG_DIR: claudeConfig,
    CODEX_HOME: codexHome,
    ANTHROPIC_BASE_URL: gatewayUrl,
    ANTHROPIC_AUTH_TOKEN: "turn-sync-fixture",
    // Some Claude Code versions defer large MCP tools behind ToolSearch, so the fixture
    // would never see cad_context offered. Offer every tool up front.
    ENABLE_TOOL_SEARCH: "false",
  };
}
