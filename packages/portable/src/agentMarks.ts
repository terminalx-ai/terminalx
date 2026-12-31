// The marks of the agents TerminalX runs, shared by the desktop and the phone.

/**
 * One source of truth for every agent TerminalX knows how to run, including
 * hidden harnesses that can still appear in historical sessions.
 *
 * Claude, Cursor and OpenCode paths come from Simple Icons (CC0-1.0); Claude
 * is the Anthropic starburst that identifies Claude, not the Claude Code
 * terminal glyph. Codex uses the OpenAI mark published at
 * https://openai.com/brand/.
 *
 * `name` is the short label a mark stands for ("Claude"); the launcher-facing
 * product name ("Claude Code") comes from the harness record. `color` is the
 * vendor's brand colour, applied only when a caller opts in with `brand`, so
 * monochrome contexts such as the tab strip keep inheriting `currentColor`.
 * `vendor` is who makes the agent, for "Codex by OpenAI" where it is introduced.
 */
export type Agent = { name: string; path: string; color?: string; vendor?: string };

const AGENTS = {
  claude: {
    name: "Claude",
    vendor: "Anthropic",
    color: "#D97757",
    path: "m4.7144 15.9555 4.7174-2.6471.079-.2307-.079-.1275h-.2307l-.7893-.0486-2.6956-.0729-2.3375-.0971-2.2646-.1214-.5707-.1215-.5343-.7042.0546-.3522.4797-.3218.686.0608 1.5179.1032 2.2767.1578 1.6514.0972 2.4468.255h.3886l.0546-.1579-.1336-.0971-.1032-.0972L6.973 9.8356l-2.55-1.6879-1.3356-.9714-.7225-.4918-.3643-.4614-.1578-1.0078.6557-.7225.8803.0607.2246.0607.8925.686 1.9064 1.4754 2.4893 1.8336.3643.3035.1457-.1032.0182-.0728-.164-.2733-1.3539-2.4467-1.445-2.4893-.6435-1.032-.17-.6194c-.0607-.255-.1032-.4674-.1032-.7285L6.287.1335 6.6997 0l.9957.1336.419.3642.6192 1.4147 1.0018 2.2282 1.5543 3.0296.4553.8985.2429.8318.091.255h.1579v-.1457l.1275-1.706.2368-2.0947.2307-2.6957.0789-.7589.3764-.9107.7468-.4918.5828.2793.4797.686-.0668.4433-.2853 1.8517-.5586 2.9021-.3643 1.9429h.2125l.2429-.2429.9835-1.3053 1.6514-2.0643.7286-.8196.85-.9046.5464-.4311h1.0321l.759 1.1293-.34 1.1657-1.0625 1.3478-.8804 1.1414-1.2628 1.7-.7893 1.36.0729.1093.1882-.0183 2.8535-.607 1.5421-.2794 1.8396-.3157.8318.3886.091.3946-.3278.8075-1.967.4857-2.3072.4614-3.4364.8136-.0425.0304.0486.0607 1.5482.1457.6618.0364h1.621l3.0175.2247.7892.522.4736.6376-.079.4857-1.2142.6193-1.6393-.3886-3.825-.9107-1.3113-.3279h-.1822v.1093l1.0929 1.0686 2.0035 1.8092 2.5075 2.3314.1275.5768-.3218.4554-.34-.0486-2.2039-1.6575-.85-.7468-1.9246-1.621h-.1275v.17l.4432.6496 2.3436 3.5214.1214 1.0807-.17.3521-.6071.2125-.6679-.1214-1.3721-1.9246L14.38 17.959l-1.1414-1.9428-.1397.079-.674 7.2552-.3156.3703-.7286.2793-.6071-.4614-.3218-.7468.3218-1.4753.3886-1.9246.3157-1.53.2853-1.9004.17-.6314-.0121-.0425-.1397.0182-1.4328 1.9672-2.1796 2.9446-1.7243 1.8456-.4128.164-.7164-.3704.0667-.6618.4008-.5889 2.386-3.0357 1.4389-1.882.929-1.0868-.0062-.1579h-.0546l-6.3385 4.1164-1.1293.1457-.4857-.4554.0608-.7467.2307-.2429 1.9064-1.3114Z",
  },
  codex: {
    name: "Codex",
    vendor: "OpenAI",
    path: "M22.2819 9.8211a5.9847 5.9847 0 0 0-.5157-4.9108 6.0462 6.0462 0 0 0-6.5098-2.9A6.0651 6.0651 0 0 0 4.9807 4.1818a5.9847 5.9847 0 0 0-3.9977 2.9 6.0462 6.0462 0 0 0 .7427 7.0966 5.98 5.98 0 0 0 .511 4.9107 6.051 6.051 0 0 0 6.5146 2.9001A5.9847 5.9847 0 0 0 13.2599 24a6.0557 6.0557 0 0 0 5.7718-4.2058 5.9894 5.9894 0 0 0 3.9977-2.9001 6.0557 6.0557 0 0 0-.7475-7.0729zm-9.022 12.6081a4.4755 4.4755 0 0 1-2.8764-1.0408l.1419-.0804 4.7783-2.7582a.7948.7948 0 0 0 .3927-.6813v-6.7369l2.02 1.1686a.071.071 0 0 1 .038.052v5.5826a4.504 4.504 0 0 1-4.4945 4.4944zm-9.6607-4.1254a4.4708 4.4708 0 0 1-.5346-3.0137l.142.0852 4.783 2.7582a.7712.7712 0 0 0 .7806 0l5.8428-3.3685v2.3324a.0804.0804 0 0 1-.0332.0615L9.74 19.9502a4.4992 4.4992 0 0 1-6.1408-1.6464zM2.3408 7.8956a4.485 4.485 0 0 1 2.3655-1.9728V11.6a.7664.7664 0 0 0 .3879.6765l5.8144 3.3543-2.0201 1.1685a.0757.0757 0 0 1-.071 0l-4.8303-2.7865A4.504 4.504 0 0 1 2.3408 7.872zm16.5963 3.8558L13.1038 8.364 15.1192 7.2a.0757.0757 0 0 1 .071 0l4.8303 2.7913a4.4944 4.4944 0 0 1-.6765 8.1042v-5.6772a.79.79 0 0 0-.407-.667zm2.0107-3.0231l-.142-.0852-4.7735-2.7818a.7759.7759 0 0 0-.7854 0L9.409 9.2297V6.8974a.0662.0662 0 0 1 .0284-.0615l4.8303-2.7866a4.4992 4.4992 0 0 1 6.6802 4.66zM8.3065 12.863l-2.02-1.1638a.0804.0804 0 0 1-.038-.0567V6.0742a4.4992 4.4992 0 0 1 7.3757-3.4537l-.142.0805L8.704 5.459a.7948.7948 0 0 0-.3927.6813zm1.0976-2.3654l2.602-1.4998 2.6069 1.4998v2.9994l-2.5974 1.4997-2.6067-1.4997Z",
  },
  cursor: {
    name: "Cursor",
    vendor: "Anysphere",
    path: "M11.503.131 1.891 5.678a.84.84 0 0 0-.42.726v11.188c0 .3.162.575.42.724l9.609 5.55a1 1 0 0 0 .998 0l9.61-5.55a.84.84 0 0 0 .42-.724V6.404a.84.84 0 0 0-.42-.726L12.497.131a1.01 1.01 0 0 0-.996 0M2.657 6.338h18.55c.263 0 .43.287.297.515L12.23 22.918c-.062.107-.229.064-.229-.06V12.335a.59.59 0 0 0-.295-.51l-9.11-5.257c-.109-.063-.064-.23.061-.23",
  },
  opencode: { name: "OpenCode", path: "M22 24H2V0h20zM17 4.8H7v14.4h10z" },
  antigravity: {
    name: "Antigravity",
    vendor: "Google",
    color: "#4285F4",
    path: "M12 1.5L15.1 8.9L22.5 12L15.1 15.1L12 22.5L8.9 15.1L1.5 12L8.9 8.9L12 1.5ZM12 6.8L10.6 10.6L6.8 12L10.6 13.4L12 17.2L13.4 13.4L17.2 12L13.4 10.6L12 6.8Z",
  },
  gemini: {
    name: "Gemini CLI",
    vendor: "Google",
    color: "#4285F4",
    path: "M12 2C12 7.5 16.5 12 22 12C16.5 12 12 16.5 12 22C12 16.5 7.5 12 2 12C7.5 12 12 7.5 12 2Z",
  },
  grok: {
    name: "Grok Build",
    vendor: "xAI",
    path: "M18.2 3H21L13.9 11.1L22 21H15.6L10.6 14.5L4.9 21H2.1L9.7 12.3L2 3H8.6L13.1 8.9L18.2 3Z",
  },
  pi: {
    name: "Pi",
    vendor: "Earendil",
    color: "#10B981",
    path: "M4 6H20V8.5H16.5V19H14V8.5H10V15.5C10 17.7 8.7 19.2 6.5 19.2H5.5V16.8H6.3C7.1 16.8 7.5 16.2 7.5 15.2V8.5H4V6Z",
  },
  omp: {
    name: "omp",
    color: "#10B981",
    path: "M12 3A9 9 0 1 0 12 21A9 9 0 1 0 12 3ZM12 7.5A4.5 4.5 0 1 1 12 16.5A4.5 4.5 0 1 1 12 7.5Z",
  },
  copilot: {
    name: "GitHub Copilot",
    vendor: "GitHub",
    path: "M12 3C7.5 3 4 6.2 4 10.5V16.5C4 18.4 5.6 20 7.5 20H16.5C18.4 20 20 18.4 20 16.5V10.5C20 6.2 16.5 3 12 3ZM9 11A1.5 1.5 0 1 1 9 14A1.5 1.5 0 1 1 9 11ZM15 11A1.5 1.5 0 1 1 15 14A1.5 1.5 0 1 1 15 11Z",
  },
  kiro: {
    name: "Kiro",
    vendor: "AWS",
    color: "#9046FF",
    path: "M5 3H8.5V10.5L15.5 3H19.5L12.5 10.8L20 21H16L10.3 13.1L8.5 15V21H5V3Z",
  },
  hermes: {
    name: "Hermes Agent",
    vendor: "Nous Research",
    color: "#F59E0B",
    path: "M4 4H8V10.5H16V4H20V20H16V13.5H8V20H4V4Z",
  },
  goose: {
    name: "Goose",
    vendor: "Block",
    path: "M12 3C7 3 3 7 3 12C3 17 7 21 12 21C16.6 21 20.4 17.6 20.9 13.2H12V10.5H21V12C21 17 17 21 12 21Z",
  },
  cline: {
    name: "Cline",
    color: "#6366F1",
    path: "M18.5 7.5A7.5 7.5 0 1 0 18.5 16.5L16.3 14.5A4.5 4.5 0 1 1 16.3 9.5L18.5 7.5Z",
  },
  devin: {
    name: "Devin",
    vendor: "Cognition",
    color: "#06B6D4",
    path: "M5 4H12.5C16.9 4 20 7.2 20 12C20 16.8 16.9 20 12.5 20H5V4ZM8.5 7.2V16.8H12.3C14.8 16.8 16.4 14.9 16.4 12C16.4 9.1 14.8 7.2 12.3 7.2H8.5Z",
  },
  kimi: {
    name: "Kimi",
    vendor: "Moonshot",
    path: "M12 3A9 9 0 1 0 19.5 17A7 7 0 1 1 12 3Z",
  },
  kilo: {
    name: "Kilo Code",
    path: "M5 3H8.5V11L15.5 3H19.5L12.5 11.2L20 21H16L10 13.4L8.5 15V21H5V3Z",
  },
  qwen: {
    name: "Qwen Code",
    vendor: "Alibaba",
    color: "#615CED",
    path: "M12 3A8.5 8.5 0 1 0 18.5 17L21 19.5L18.8 21.5L16.2 18.9A8.5 8.5 0 0 0 12 3ZM12 6.5A5 5 0 1 1 12 16.5A5 5 0 1 1 12 6.5Z",
  },
  droid: {
    name: "Droid",
    vendor: "Factory",
    path: "M6 4H18V20H6V4ZM9.5 8V16H14.5V8H9.5Z",
  },
  auggie: {
    name: "Auggie",
    vendor: "Augment",
    path: "M12 3L20 20H16.3L14.7 16.5H9.3L7.7 20H4L12 3ZM10.6 13.5H13.4L12 10.3L10.6 13.5Z",
  },
  mimo: {
    name: "MiMo",
    vendor: "Xiaomi",
    path: "M4 5H8L12 12L16 5H20V19H16.8V10.8L12.9 17.5H11.1L7.2 10.8V19H4V5Z",
  },
  codebuddy: {
    name: "CodeBuddy",
    vendor: "Tencent",
    path: "M9 6L3 12L9 18L11.1 15.9L7.2 12L11.1 8.1L9 6ZM15 6L12.9 8.1L16.8 12L12.9 15.9L15 18L21 12L15 6Z",
  },
  dsh: {
    name: "dsh",
    path: "M4 6L11 12L4 18V14.5L7.5 12L4 9.5V6ZM12 16H20V18.5H12V16Z",
  },
  fx: {
    name: "fx",
    path: "M4 5H13V8H7.5V11H12V14H7.5V19H4V5ZM13.5 10L16.8 14.5L13.5 19H16.8L18.5 16.4L20.2 19H23L19.9 14.5L23 10H20.2L18.5 12.5L16.8 10H13.5Z",
  },
} satisfies Record<string, Agent>;

export type KnownAgentId = keyof typeof AGENTS;
export const KNOWN_AGENT_IDS = Object.freeze(Object.keys(AGENTS) as KnownAgentId[]);

const CLOUD_AGENT_BASE: Readonly<Record<string, KnownAgentId>> = {
  "claude-cloud": "claude",
  "codex-cloud": "codex",
};

export function lookupAgent(id: string): Agent | undefined {
  const lower = id.toLowerCase();
  const base = CLOUD_AGENT_BASE[lower];
  return AGENTS[(base ?? lower) as KnownAgentId];
}

/** Who makes a known agent ("OpenAI"), or `undefined` when that is not on record. */
export function agentVendor(id: string): string | undefined {
  return lookupAgent(id)?.vendor;
}

export function agentName(id: string): string {
  const lower = id.toLowerCase();
  const base = CLOUD_AGENT_BASE[lower];
  if (base) return `${AGENTS[base].name} (Cloud)`;
  return lookupAgent(id)?.name ?? (id.trim() || "Unknown agent");
}

/** The vendor's brand colour for a known agent, or `undefined` when it should inherit `currentColor`. */
export function agentBrandColor(id: string): string | undefined {
  return lookupAgent(id)?.color;
}
