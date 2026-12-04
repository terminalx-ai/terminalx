#!/usr/bin/env node
// A stand-in for an agent that speaks ACP (Agent Client Protocol), for tests
// of custom ACP agents and for trying one by hand: add this file in
// Settings → Agents with `node` as the command and this file as its argument,
// or run it directly where `node` is on the PATH.
//
// Newline-delimited JSON-RPC 2.0 over stdin and stdout, as
// `src-tauri/src/harness/acp` reads it:
// - `initialize`      answers protocolVersion 1, no capabilities and no sign-in;
// - `session/new`     answers a new sessionId;
// - `session/prompt`  sends one `session/update` with an agent_message_chunk
//                     of "fake reply: <prompt text>", then ends the turn
//                     with stopReason "end_turn";
// - `session/set_mode` and `session/set_model` are accepted;
// - any other request is answered "method not found"; notifications such as
//   `session/cancel` are ignored.
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";

function send(message) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
}

function promptText(prompt) {
  if (!Array.isArray(prompt)) return "";
  return prompt.filter((block) => block && block.type === "text" && typeof block.text === "string").map((block) => block.text).join("");
}

function answer(request) {
  const { id, method, params = {} } = request;
  switch (method) {
    case "initialize":
      send({ id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } });
      return;
    case "session/new":
      send({ id, result: { sessionId: randomUUID() } });
      return;
    case "session/prompt":
      send({
        method: "session/update",
        params: { sessionId: params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `fake reply: ${promptText(params.prompt)}` } } },
      });
      send({ id, result: { stopReason: "end_turn" } });
      return;
    case "session/set_mode":
    case "session/set_model":
      send({ id, result: {} });
      return;
    default:
      send({ id, error: { code: -32601, message: `method not found: ${method}` } });
  }
}

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
lines.on("line", (line) => {
  if (!line.trim()) return;
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    send({ id: null, error: { code: -32700, message: "parse error" } });
    return;
  }
  // A notification, or a reply to a request of ours (this agent makes none).
  if (message.id === undefined || message.id === null || typeof message.method !== "string") return;
  answer(message);
});
lines.on("close", () => process.exit(0));
