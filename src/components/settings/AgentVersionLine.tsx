import { useAgentUpdates } from "@/lib/agentUpdates";

/** The installed version, and what the last look for releases says about it. */
export function VersionLine({ harness, version }: { harness: string; version: string }) {
  const release = useAgentUpdates().releases.find((candidate) => candidate.harness === harness);
  const note = release?.installed !== version ? null : release.behind ? `${release.latest} available` : "up to date";
  return <>{version}{note && <span className="text-faint"> · {note}</span>}</>;
}
