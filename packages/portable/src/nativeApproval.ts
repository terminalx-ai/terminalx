import type { PendingAsk } from "./transcript";

/**
 * A command, a change or more access that native Codex wants approved, as the cards say it. Codex names the request by its protocol's
 * method and sends the command among the numbers the protocol needs. The person decides about the command, so that is
 * what a card has to ask about, in the words it has for a command of any other agent.
 */
const TOOLS: Readonly<Record<string, string>> = {
  "item/commandExecution/requestApproval": "Bash",
  "item/fileChange/requestApproval": "apply_patch",
  "item/permissions/requestApproval": "request_permissions",
};

/**
 * What the protocol needs and what the card says in another place. As in `asks_more` of src-tauri/src/bots/access.rs:
 * every other field asks for more than the command, one that a later Codex adds too.
 */
const ASKS_NOTHING = new Set(["threadId", "turnId", "itemId", "approvalId", "startedAtMs", "cwd", "reason", "command", "commandActions", "availableDecisions", "proposedExecpolicyAmendment", "proposedNetworkPolicyAmendments"]);
/** Two that ask for nothing with this value alone. */
const ORDINARY: Readonly<Record<string, unknown>> = { kind: "command", environmentId: "local" };

const entriesOf = (value: unknown) => Object.entries(value && typeof value === "object" ? value : {}).filter(([, held]) => held != null);

/**
 * The access Codex asks for, one line each, or nothing where a part of it has no words here: the card then shows the
 * access as it was asked. A path that would not read as one line counts as such a part.
 */
function accessWords(permissions: unknown): string | undefined {
  const lines = new Set<string>();
  const place = (access: unknown, path: unknown) => {
    const verb = access === "read" ? "Read" : access === "write" ? "Write to" : undefined;
    if (!verb || typeof path !== "string" || !path.trim() || /\p{C}|\p{Zl}|\p{Zp}/u.test(path)) return false;
    lines.add(`${verb} ${path}`);
    return true;
  };
  const said = entriesOf(permissions).every(([kind, asked]) => entriesOf(asked).every(([name, value]) => {
    if (kind === "network" && name === "enabled" && value === true) return !!lines.add("Use the network");
    if (kind !== "fileSystem" || !Array.isArray(value)) return false;
    if (name === "read" || name === "write") return value.every((path) => place(name, path));
    return name === "entries" && value.every((entry) => entry?.path?.type === "path" && place(entry.access, entry.path.path));
  }));
  return said && lines.size ? [...lines].join("\n") : undefined;
}

type Asked = Pick<PendingAsk, "toolName" | "title" | "description" | "input" | "more">;

export function nativeApproval(ask: Asked): Asked {
  const tool = TOOLS[ask.toolName ?? ""];
  const { input } = ask;
  if (!tool || !input || typeof input !== "object" || Array.isArray(input)) return ask;
  const fields = input as Record<string, unknown>;
  const reason = typeof fields.reason === "string" && fields.reason.trim() ? fields.reason : undefined;
  const more = Object.fromEntries(Object.entries(fields).filter(([name, value]) => value != null && !ASKS_NOTHING.has(name) && ORDINARY[name] !== value));
  const access = tool === "request_permissions" ? accessWords(fields.permissions) : undefined;
  // The access stays in the request, and is not said a second time beside its words.
  const unsaid = Object.fromEntries(Object.entries(more).filter(([name]) => !(access && name === "permissions")));
  return {
    toolName: tool,
    // Codex names no file and no change in its request: the change itself stands in the chat as a call of its own.
    title: tool === "apply_patch" ? "The change is shown in the chat." : access ?? ask.title,
    // Codex says its reason twice. It is the agent's own word about the call, and is shown as that.
    description: reason && ask.description === reason ? undefined : ask.description,
    input: { ...(typeof fields.command === "string" ? { command: fields.command } : {}), ...(typeof fields.cwd === "string" ? { cwd: fields.cwd } : {}), ...(reason ? { justification: reason } : {}), ...more },
    ...(Object.keys(unsaid).length ? { more: unsaid } : {}),
  };
}
