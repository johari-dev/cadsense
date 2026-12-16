/**
 * PROTOTYPE. The native host connection of `viewer.html`, the earlier flow where the page itself
 * runs the agent's viewer tools. The page provides `#log`, `#form`, `#prompt`, `#send`, `#stop` and
 * `#host-status`, and calls `connectHost` once. It keeps its own host, apart from the review
 * session that `background.ts` owns for the sidebar and the pop-out tab.
 *
 * `document.body.dataset` carries the state the end-to-end script waits on: `host` is
 * connecting, ready or error, and `run` is idle or running.
 */
import * as Schema from "effect/Schema";

import {
  type AgentEvent,
  type ExtensionMessage,
  HOST_NAME,
  HostMessage,
  type ToolResult,
} from "./protocol.ts";

export const element = <T extends HTMLElement = HTMLElement>(id: string) => {
  const found = document.getElementById(id);
  if (!found) throw new Error(`Missing #${id}`);
  return found as T;
};

type LogKind = "user" | "agent" | "tool" | "status" | "error";

/** Connects to the native host and wires the page's controls to it. `toolCall` runs one tool. */
export function connectHost(toolCall: (name: string, input: unknown) => ToolResult) {
  const logList = element("log");
  const promptInput = element<HTMLTextAreaElement>("prompt");
  const sendButton = element<HTMLButtonElement>("send");
  const stopButton = element<HTMLButtonElement>("stop");

  const addLog = (kind: LogKind, text: string, image?: string) => {
    const entry = document.createElement("div");
    entry.dataset.entry = kind;
    entry.textContent = text;
    if (image) {
      const picture = document.createElement("img");
      picture.dataset.capture = "";
      picture.src = `data:image/png;base64,${image}`;
      entry.append(picture);
    }
    logList.append(entry);
    logList.scrollTop = logList.scrollHeight;
  };

  const setRunning = (running: boolean) => {
    document.body.dataset.run = running ? "running" : "idle";
    sendButton.disabled = running || document.body.dataset.host !== "ready";
    stopButton.disabled = !running;
  };

  const onAgentEvent = (event: AgentEvent) => {
    if (event.kind === "started") addLog("status", `claude started (${event.model})`);
    else if (event.kind === "text") addLog("agent", event.text);
    else if (event.kind === "tool_use")
      addLog(
        "tool",
        `→ ${event.name.replace("mcp__cad__", "")} ${JSON.stringify(event.input).slice(0, 300)}`,
      );
    else if (event.kind === "finished")
      addLog(
        event.ok ? "status" : "error",
        `${event.ok ? "finished" : "failed"}: ${event.turns} turns, ${(event.durationMs / 1000).toFixed(1)} s` +
          (event.costUsd === null ? "" : `, $${event.costUsd.toFixed(3)}`),
      );
    else setRunning(false);
  };

  const decodeHostMessage = Schema.decodeUnknownSync(HostMessage);
  const port = chrome.runtime.connectNative(HOST_NAME);
  const send = (message: ExtensionMessage) => port.postMessage(message);

  port.onMessage.addListener((raw: unknown) => {
    const message = decodeHostMessage(raw);
    if (message.type === "ready") {
      document.body.dataset.host = "ready";
      element("host-status").textContent = `Native host connected: ${message.claudeVersion}`;
      setRunning(false);
    } else if (message.type === "tool_call") {
      const result = toolCall(message.name, message.input);
      addLog(result.isError ? "error" : "tool", `← ${result.text.slice(0, 160)}`, result.image);
      send({ type: "tool_result", id: message.id, result });
    } else if (message.type === "agent") {
      onAgentEvent(message.event);
    } else if (message.type === "error") {
      addLog("error", message.message);
    } else if (message.type === "notice") {
      addLog("status", message.message);
    }
  });
  port.onDisconnect.addListener(() => {
    document.body.dataset.host = "error";
    element("host-status").textContent =
      `Native host disconnected: ${chrome.runtime.lastError?.message ?? "no reason given"}. ` +
      "Run `pnpm install-host` in apps/extension-poc.";
    setRunning(false);
  });

  element<HTMLFormElement>("form").addEventListener("submit", (event) => {
    event.preventDefault();
    const text = promptInput.value.trim();
    if (!text || sendButton.disabled) return;
    addLog("user", text);
    promptInput.value = "";
    setRunning(true);
    send({ type: "prompt", text });
  });
  stopButton.addEventListener("click", () => send({ type: "stop" }));
}
