import { grokBuildStatusLabel, grokBuildStatusTone, type GrokBuildAgentStatus } from "@terminalx/portable/grokBuild";
import { StateWord, type Tone } from "./page";

const TONE: Record<ReturnType<typeof grokBuildStatusTone>, Tone> = { working: "working", done: "done", attention: "failed", stopped: "neutral" };

/** How a Grok Build agent stands, as the desktop says it: a word with its dot. */
export function GrokBuildStatusWord({ status }: { status: GrokBuildAgentStatus | string }) {
  return <StateWord tone={TONE[grokBuildStatusTone(status)]}>{grokBuildStatusLabel(status)}</StateWord>;
}
