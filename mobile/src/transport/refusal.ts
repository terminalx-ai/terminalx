import type { RpcErrorData } from "@terminalx/portable/rpc";

/** What the phone says when its Mac refuses an operation TerminalX there does not know (#730). */
export const MAC_NEEDS_UPDATE = "TerminalX on your computer needs updating or restarting to do this.";

/**
 * How a Mac's background runtime refuses an operation it does not know. A Mac
 * app newer than its runtime offered the feature and passed the refusal on as
 * it was, with an error code in front of it.
 */
const UNKNOWN_OPERATION = "Unsupported paired-device owner operation.";

/**
 * How a computer refuses a message while the agent has something open that a change of the folder's code asks to be
 * stopped first (`STILL_AT_WORK` in outside_code.rs). The runtime's error code stands in front of it.
 */
const STOP_FIRST = /What may run in this folder has changed since the agent started, and it still has something open.*/s;

/** The computer's words, without the code, when a message waits for the agent to be stopped; `null` for any other refusal. */
export function stopFirstNotice(message: string): string | null {
  return STOP_FIRST.exec(message)?.[0] ?? null;
}

/** A refusal as the person holding the phone reads it: an unknown operation says what to do about it. Anything else is left as the Mac said it. */
export function plainRefusal(refusal: RpcErrorData): RpcErrorData {
  return typeof refusal?.message === "string" && refusal.message.includes(UNKNOWN_OPERATION) ? { ...refusal, message: MAC_NEEDS_UPDATE } : refusal;
}
