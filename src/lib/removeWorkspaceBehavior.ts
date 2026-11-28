import { configuration } from "@/lib/configuration";

export type RemoveWorkspaceBehavior = "ask" | "keep" | "delete";

export const REMOVE_WORKSPACE_OPTIONS: readonly { value: RemoveWorkspaceBehavior; label: string }[] = [
  { value: "ask", label: "Ask each time" },
  { value: "keep", label: "Keep branch" },
  { value: "delete", label: "Delete branch" },
];

export function normalizeRemoveWorkspaceBehavior(value: unknown): RemoveWorkspaceBehavior {
  return value === "keep" || value === "delete" ? value : "ask";
}

/**
 * Default state of the "Also delete the branch" switch in the workspace removal dialog.
 * - "ask": checked only when the workspace is verified clean and merged.
 * - "keep": unchecked by default.
 * - "delete": checked by default (existing unpushed/open-PR guards still apply).
 */
export function initialDeleteBranch(behavior: RemoveWorkspaceBehavior, safe: boolean): boolean {
  if (behavior === "keep") return false;
  if (behavior === "delete") return true;
  return safe;
}

export async function loadRemoveWorkspaceBehavior(projectPath?: string | null): Promise<RemoveWorkspaceBehavior> {
  try {
    const resolved = await configuration.resolve(projectPath ?? null);
    return normalizeRemoveWorkspaceBehavior(resolved.values.removeWorkspaceBehavior?.value);
  } catch {
    return "ask";
  }
}
