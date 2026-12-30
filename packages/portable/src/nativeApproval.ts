import type { PendingAsk } from "./transcript";

/**
 * A command or a change that native Codex wants approved, as the cards say it. Codex names the request by its protocol's
 * method and sends the command among the numbers the protocol needs. The person decides about the command, so that is
 * what a card has to ask about, in the words it has for a command of any other agent.
 */
const TOOLS: Readonly<Record<string, string>> = {
  "item/commandExecution/requestApproval": "Bash",
  "item/fileChange/requestApproval": "apply_patch",
};

/**
 * What the protocol needs and what the card says in another place. As in `asks_more` of src-tauri/src/bots/access.rs:
 * every other field asks for more than the command, one that a later Codex adds too.
 */
const ASKS_NOTHING = new Set(["threadId", "turnId", "itemId", "approvalId", "startedAtMs", "cwd", "reason", "command", "commandActions", "availableDecisions", "proposedExecpolicyAmendment", "proposedNetworkPolicyAmendments"]);
/** Two that ask for nothing with this value alone. */
const ORDINARY: Readonly<Record<string, unknown>> = { kind: "command", environmentId: "local" };

type Asked = Pick<PendingAsk, "toolName" | "title" | "description" | "input" | "more">;

export function nativeApproval(ask: Asked): Asked {
  const tool = TOOLS[ask.toolName ?? ""];
  const { input } = ask;
  if (!tool || !input || typeof input !== "object" || Array.isArray(input)) return ask;
  const fields = input as Record<string, unknown>;
  const reason = typeof fields.reason === "string" && fields.reason.trim() ? fields.reason : undefined;
  const more = Object.fromEntries(Object.entries(fields).filter(([name, value]) => value != null && !ASKS_NOTHING.has(name) && ORDINARY[name] !== value));
  return {
    toolName: tool,
    // Codex names no file and no change in its request: the change itself stands in the chat as a call of its own.
    title: tool === "apply_patch" ? "The change is shown in the chat." : ask.title,
    // Codex says its reason twice. It is the agent's own word about the call, and is shown as that.
    description: reason && ask.description === reason ? undefined : ask.description,
    input: { ...(typeof fields.command === "string" ? { command: fields.command } : {}), ...(typeof fields.cwd === "string" ? { cwd: fields.cwd } : {}), ...(reason ? { justification: reason } : {}), ...more },
    ...(Object.keys(more).length ? { more } : {}),
  };
}
