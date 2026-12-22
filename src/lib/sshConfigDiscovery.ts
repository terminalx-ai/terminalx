import { invoke } from "@tauri-apps/api/core";

/** Safe, read-only host metadata parsed from `~/.ssh/config` by `ssh_config_discovery.rs`. */
export interface SafeSshHostEntry {
  alias: string;
  hostName: string;
  user: string | null;
  port: number;
}

/**
 * Discover concrete SSH hosts from `~/.ssh/config` via the strictly read-only Rust parser.
 * Wildcards, `Match` blocks, private keys, and secrets are never read or returned.
 * Returns an empty list gracefully when running outside Tauri or when no config exists.
 */
export async function discoverSshConfigHosts(): Promise<SafeSshHostEntry[]> {
  try {
    const result = await invoke<SafeSshHostEntry[]>("discover_ssh_config_hosts");
    if (!Array.isArray(result)) return [];
    return result.filter(
      (entry): entry is SafeSshHostEntry =>
        !!entry &&
        typeof entry.alias === "string" &&
        entry.alias.length > 0 &&
        typeof entry.hostName === "string" &&
        typeof entry.port === "number",
    );
  } catch {
    return [];
  }
}
