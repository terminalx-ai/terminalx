import { useState } from "react";
import { Platform, Pressable, StyleSheet, Text, View } from "react-native";
import {
  ChevronDown,
  ChevronRight,
  Cpu,
  KeyRound,
  RefreshCw,
  Server,
  Terminal,
  WifiOff,
} from "lucide-react-native";
import type {
  HostApi,
  SshDiscoveredHost,
  SshFleetMachine,
  SshFleetTunnel,
} from "@mobile/data/host-api";
import { useSshFleet } from "@mobile/data/use-transfer-fleet";
import { Button, Card } from "@mobile/ui/primitives";
import { Spinner } from "@mobile/ui/Spinner";
import { paletteTint } from "@mobile/ui/lifecycle/tint";
import { useTheme } from "@mobile/ui/theme";

const MONO = Platform.OS === "ios" ? "Menlo" : "monospace";

export interface SshFleetSectionProps {
  api: HostApi | null | undefined;
  hostName: string;
  /** Whether the paired phone has Driver scope (can initiate transfers). */
  canDrive?: boolean;
  /** Opens TransferWorkspaceSheet, optionally pre-selecting a destination target ID. */
  onOpenTransfer?(targetId?: string): void;
  /** Opens pairing/setup guidance for a discovered `~/.ssh/config` host. */
  onPairDiscoveredHost?(host: SshDiscoveredHost): void;
}

function findTunnelForMachine(
  machine: SshFleetMachine,
  tunnels: readonly SshFleetTunnel[],
): SshFleetTunnel | null {
  if (!machine.sshTarget) return null;
  return (
    tunnels.find(
      (tunnel) =>
        tunnel.target === machine.sshTarget ||
        tunnel.target === machine.machineId ||
        tunnel.target.includes(machine.sshTarget!),
    ) ?? null
  );
}

/**
 * PRO-637 SSH Fleet Section for the Machines tab (Superdesign 37.02 Part B).
 *
 * Strictly capability-gated via `useSshFleet` (`multiMachineTransfer: 1`).
 * A fold: the machines this one reaches over SSH, each with how its tunnel is,
 * the hosts named in its SSH settings, and moving a workspace to one of them.
 */
export function SshFleetSection({
  api,
  hostName,
  canDrive = true,
  onOpenTransfer,
  onPairDiscoveredHost,
}: SshFleetSectionProps) {
  const { palette } = useTheme();
  const fleetApi = api && typeof api.hasMultiMachineTransfer === "function" ? api : null;
  const fleet = useSshFleet(fleetApi);
  const [open, setOpen] = useState(false);

  // Gracefully hide on older hosts that do not advertise `multiMachineTransfer: 1`.
  if (!fleet.supported) return null;

  const pairedCount = fleet.onlineMachines.length + fleet.offlineMachines.length;
  const totalHosts = pairedCount + fleet.discoveredHosts.length;
  const allTunnels = fleet.fleet?.tunnels ?? [];

  return (
    <View testID="ssh-fleet-section" style={styles.section}>
      {/* Closed to its heading: another machine is reached through this one only now and then. */}
      <View style={styles.headerRow}>
        <Pressable
          testID="ssh-fleet-toggle"
          accessibilityRole="button"
          accessibilityLabel={`Reached through ${hostName}, ${totalHosts}`}
          accessibilityState={{ expanded: open }}
          onPress={() => setOpen((value) => !value)}
          style={({ pressed }) => [styles.fold, { transform: [{ scale: pressed ? 0.98 : 1 }] }]}
        >
          {open ? <ChevronDown size={16} color={palette.muted} strokeWidth={2} /> : <ChevronRight size={16} color={palette.muted} strokeWidth={2} />}
          <Text numberOfLines={1} style={[styles.sectionTitle, { color: palette.ink }]}>{`Reached through ${hostName}`}</Text>
          {totalHosts > 0 ? <Text style={[styles.viaText, { color: palette.muted }]}>{totalHosts}</Text> : null}
        </Pressable>
        {open ? (
          <Pressable hitSlop={7}
            testID="ssh-fleet-refresh"
            accessibilityRole="button"
            accessibilityLabel="Refresh SSH fleet"
            disabled={fleet.loading}
            onPress={() => { void fleet.refresh(); }}
            style={({ pressed }) => [styles.refreshBtn, { backgroundColor: pressed ? palette.selected : "transparent" }]}
          >
            {fleet.loading ? <Spinner size={15} color={palette.muted} /> : <RefreshCw size={16} color={palette.muted} strokeWidth={2} />}
          </Pressable>
        ) : null}
      </View>

      {open ? <>
      {/* Error State */}
      {fleet.error ? (
        <Card style={[styles.errorCard, { borderColor: paletteTint(palette.danger, "66") ?? palette.border }]}>
          <Text style={[styles.errorTitle, { color: palette.ink }]}>Couldn’t read its SSH machines</Text>
          <Text style={[styles.errorDetail, { color: palette.muted }]}>{fleet.error}</Text>
          <Button label="Retry" kind="secondary" size="small" onPress={() => { void fleet.refresh(); }} />
        </Card>
      ) : null}

      {/* Initial Loading State */}
      {fleet.loading && !fleet.fleet ? (
        <Card style={styles.emptyCard}>
          <Spinner size={16} color={palette.accent} />
          <Text style={[styles.emptyText, { color: palette.muted }]}>
            {`Looking on ${hostName}…`}
          </Text>
        </Card>
      ) : null}

      {/* Paired SSH Fleet Machines + Discovered SSH Config Hosts */}
      {fleet.fleet && totalHosts > 0 ? (
        <Card>
          {[...fleet.onlineMachines, ...fleet.offlineMachines].map((machine, index) => {
            const isOnline =
              machine.tunnelHealthy || machine.tunnelActive || machine.lastRoute !== null;
            const tunnel = findTunnelForMachine(machine, allTunnels);
            const latencyText = tunnel ? `${Math.round(tunnel.latencyMs)}ms` : null;
            const badgeColor = machine.tunnelHealthy
              ? palette.success
              : palette.faint;
            const badgeLabel = machine.tunnelHealthy
              ? latencyText
                ? `Healthy · ${latencyText}`
                : "Healthy"
              : machine.tunnelActive
                ? latencyText
                  ? `Tunnel · ${latencyText}`
                  : "Tunnel"
                : isOnline
                  ? machine.lastRoute === "direct"
                    ? "Direct"
                    : "Relay"
                  : "Offline";

            const subtitleParts = [
              machine.sshTarget ?? `${machine.os} · v${machine.version}`,
              machine.lastRoute ? `${machine.lastRoute} route` : null,
            ].filter(Boolean);

            return (
              <View
                key={machine.machineId}
                testID={`ssh-fleet-machine-${machine.machineId}`}
                style={[
                  styles.row,
                  index > 0 && { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: palette.border },
                ]}
              >
                <View style={styles.iconBox}>
                  {isOnline ? (
                    <Terminal size={18} color={palette.muted} strokeWidth={2} />
                  ) : (
                    <WifiOff size={18} color={palette.faint} strokeWidth={2} />
                  )}
                </View>

                <View style={styles.rowCopy}>
                  <View style={styles.nameLine}>
                    <Text numberOfLines={1} style={[styles.rowTitle, { color: palette.ink }]}>
                      {machine.name}
                    </Text>
                    <View
                      testID={`ssh-fleet-health-${machine.machineId}`}
                      style={styles.badge}
                    >
                      <View style={[styles.dot, { backgroundColor: badgeColor }]} />
                      <Text style={[styles.badgeText, { color: palette.muted }]}>{badgeLabel}</Text>
                    </View>
                  </View>
                  <Text numberOfLines={1} style={[styles.monoDetail, { color: palette.muted }]}>
                    {subtitleParts.join(" · ")}
                  </Text>
                </View>

                {onOpenTransfer && canDrive && isOnline ? (
                  <Pressable
                    testID={`fleet-transfer-${machine.machineId}`}
                    accessibilityRole="button"
                    accessibilityLabel={`Transfer to ${machine.name}`}
                    hitSlop={4}
                    onPress={() => onOpenTransfer(machine.machineId)}
                    style={({ pressed }) => [
                      styles.rowAction,
                      { backgroundColor: palette.raised, transform: [{ scale: pressed ? 0.97 : 1 }] },
                    ]}
                  >
                    <Text style={[styles.rowActionText, { color: palette.ink }]}>Transfer</Text>
                  </Pressable>
                ) : null}
              </View>
            );
          })}

          {fleet.discoveredHosts.map((host, idx) => {
            const divided = pairedCount > 0 || idx > 0;
            const endpoint = `${host.user ? `${host.user}@` : ""}${host.hostName}${host.port !== 22 ? `:${host.port}` : ""}`;
            const extras = [
              host.hasIdentityFile ? "SSH key" : null,
              host.proxyJump ? `via ${host.proxyJump}` : null,
            ].filter(Boolean);

            return (
              <View
                key={`discovered-${host.alias}`}
                testID={`ssh-discovered-host-${host.alias}`}
                style={[
                  styles.row,
                  divided && { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: palette.border },
                ]}
              >
                <View style={styles.iconBox}>
                  {host.hasIdentityFile ? (
                    <KeyRound size={18} color={palette.muted} strokeWidth={2} />
                  ) : (
                    <Cpu size={18} color={palette.muted} strokeWidth={2} />
                  )}
                </View>

                <View style={styles.rowCopy}>
                  <View style={styles.nameLine}>
                    <Text numberOfLines={1} style={[styles.rowTitle, { color: palette.ink }]}>
                      {host.alias}
                    </Text>
                    <View style={[styles.badge]}>
                      <Text style={[styles.badgeText, { color: palette.muted }]}>SSH config</Text>
                    </View>
                  </View>
                  <Text numberOfLines={1} style={[styles.monoDetail, { color: palette.muted }]}>
                    {[endpoint, ...extras].join(" · ")}
                  </Text>
                </View>

                {onPairDiscoveredHost ? (
                  <Pressable
                    testID={`pair-ssh-host-${host.alias}`}
                    accessibilityRole="button"
                    accessibilityLabel={`Pair SSH host ${host.alias}`}
                    hitSlop={4}
                    onPress={() => onPairDiscoveredHost(host)}
                    style={({ pressed }) => [
                      styles.rowAction,
                      { backgroundColor: palette.raised, transform: [{ scale: pressed ? 0.97 : 1 }] },
                    ]}
                  >
                    <Text style={[styles.rowActionText, { color: palette.ink }]}>Pair</Text>
                  </Pressable>
                ) : null}
              </View>
            );
          })}
        </Card>
      ) : null}

      {/* Empty Fleet State */}
      {fleet.fleet && totalHosts === 0 && !fleet.loading ? (
        <Card style={styles.emptyCard}>
          <Server size={18} color={palette.faint} strokeWidth={1.8} />
          <Text style={[styles.emptyText, { color: palette.muted }]}>
            {hostName} has no other machines in its SSH settings.
          </Text>
        </Card>
      ) : null}

      {onOpenTransfer && canDrive ? (
        <Button testID="ssh-fleet-transfer-trigger" label="Transfer a workspace" kind="secondary" onPress={() => onOpenTransfer()} />
      ) : null}
      </> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  section: {
    gap: 8,
    marginTop: 6,
  },
  headerRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    paddingHorizontal: 4,
  },
  sectionTitle: {
    flexShrink: 1,
    fontSize: 15,
    fontWeight: "600",
  },
  viaText: {
    fontSize: 13,
  },
  refreshBtn: {
    width: 40,
    height: 40,
    borderRadius: 12,
    alignItems: "center",
    justifyContent: "center",
  },
  row: {
    minHeight: 58,
    paddingHorizontal: 14,
    paddingVertical: 11,
    flexDirection: "row",
    alignItems: "center",
    gap: 11,
  },
  iconBox: { width: 22, alignItems: "center" },
  rowCopy: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  nameLine: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
  },
  rowTitle: {
    fontSize: 15,
    fontWeight: "600",
    flexShrink: 1,
  },
  badge: { flexDirection: "row", alignItems: "center", gap: 5 },
  dot: { width: 6, height: 6, borderRadius: 3 },
  fold: { flex: 1, minHeight: 44, flexDirection: "row", alignItems: "center", gap: 6 },
  badgeText: {
    fontSize: 12,
    fontWeight: "600",
    fontVariant: ["tabular-nums"],
  },
  monoDetail: {
    fontSize: 12,
    fontFamily: MONO,
  },
  rowAction: {
    minHeight: 32,
    paddingHorizontal: 11,
    paddingVertical: 6,
    borderRadius: 10,
    justifyContent: "center",
    alignItems: "center",
  },
  rowActionText: {
    fontSize: 13,
    fontWeight: "600",
  },
  errorCard: {
    padding: 14,
    gap: 6,
  },
  errorTitle: {
    fontSize: 15,
    fontWeight: "600",
  },
  errorDetail: {
    fontSize: 13,
    lineHeight: 18,
  },
  emptyCard: {
    padding: 14,
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  emptyText: {
    flex: 1,
    fontSize: 13,
    lineHeight: 18,
  },
});
