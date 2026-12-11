/**
 * Identifies third-party Claude & GPT quota buckets reported by Antigravity
 * (`3p-5h`, `3p-weekly`, `claude-gpt-5h`, `claude-gpt-weekly`, or matching
 * group/label text) so they can be hidden behind the experimental flag by default.
 */
export function isAntigravityClaudeGptLimit(item: {
  key?: string | null;
  id?: string | null;
  group?: string | null;
  label?: string | null;
}): boolean {
  const id = (item.key ?? item.id ?? "").trim().toLowerCase();
  if (id === "3p-5h" || id === "3p-weekly" || id.startsWith("3p-") || id.startsWith("claude-gpt")) {
    return true;
  }
  const group = (item.group ?? "").trim().toLowerCase();
  if (group.includes("claude") || group.includes("gpt")) {
    return true;
  }
  const label = (item.label ?? "").trim().toLowerCase();
  return label.includes("claude") || label.includes("gpt");
}
