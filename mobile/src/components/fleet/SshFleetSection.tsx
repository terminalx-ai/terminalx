import { Platform, Pressable, StyleSheet, Text, View } from "react-native";
import {
  Activity,
  ArrowRightLeft,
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
 * Renders paired SSH fleet machines with live tunnel health/latency badges,
 * discovered `~/.ssh/config` hosts, and Transfer Workspace triggers.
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

  // Gracefully hide on older hosts that do not advertise `multiMachineTransfer: 1`.
  if (!fleet.supported) return null;

  const pairedCount = fleet.onlineMachines.length + fleet.offlineMachines.length;
  const totalHosts = pairedCount + fleet.discoveredHosts.length;
  const allTunnels = fleet.fleet?.tunnels ?? [];

  const successSoft = paletteTint(palette.success, "24") ?? palette.raised;
  const infoSoft = paletteTint(palette.info, "24") ?? palette.raised;
  const warningSoft = paletteTint(palette.warning, "24") ?? palette.raised;
  const accentSoft = paletteTint(palette.accent, "24") ?? palette.raised;

  return (
    <View testID="ssh-fleet-section" style={styles.section}>
      {/* Section Header */}
      <View style={styles.headerRow}>
        <View style={styles.headerTitles}>
          <Text accessibilityRole="header" style={[styles.sectionTitle, { color: palette.muted }]}>
            SSH FLEET
          </Text>
          <Text numberOfLines={1} style={[styles.viaText, { color: palette.faint }]}>
            {`Via ${hostName} · ${totalHosts} ${totalHosts === 1 ? "host" : "hosts"}`}
          </Text>
        </View>
        <View style={styles.headerActions}>
          {onOpenTransfer && canDrive ? (
            <Pressable
              testID="ssh-fleet-transfer-trigger"
              accessibilityRole="button"
              accessibilityLabel="Transfer workspace"
              onPress={() => onOpenTransfer()}
              style={({ pressed }) => [
                styles.transferTrigger,
                { backgroundColor: accentSoft, opacity: pressed ? 0.72 : 1 },
              ]}
            >
              <ArrowRightLeft size={13} color={palette.accent} strokeWidth={2} />
              <Text style={[styles.transferTriggerText, { color: palette.accent }]}>Transfer</Text>
            </Pressable>
          ) : null}
          <Pressable
            testID="ssh-fleet-refresh"
            accessibilityRole="button"
            accessibilityLabel="Refresh SSH Fleet"
            disabled={fleet.loading}
            onPress={() => { void fleet.refresh(); }}
            style={({ pressed }) => [
              styles.refreshBtn,
              { backgroundColor: palette.raised, opacity: pressed || fleet.loading ? 0.6 : 1 },
            ]}
          >
            {fleet.loading ? (
              <Spinner size={13} color={palette.muted} />
            ) : (
              <RefreshCw size={13} color={palette.muted} strokeWidth={2} />
            )}
          </Pressable>
        </View>
      </View>

      {/* Active Tunnels Telemetry Pill */}
      {fleet.activeTunnels.length > 0 ? (
        <View
          testID="ssh-fleet-tunnels-bar"
          style={[
            styles.tunnelBar,
            { backgroundColor: palette.raised, borderColor: palette.border },
          ]}
        >
          <Activity size={13} color={palette.success} strokeWidth={2} />
          <Text numberOfLines={1} style={[styles.tunnelBarText, { color: palette.muted }]}>
            {`${fleet.activeTunnels.length} live ${fleet.activeTunnels.length === 1 ? "tunnel" : "tunnels"}`}
            {(() => {
              const healthy = fleet.activeTunnels.filter((t) => t.healthy);
              const lowestMs = Math.min(...fleet.activeTunnels.map((t) => t.latencyMs));
              return ` · ${healthy.length}/${fleet.activeTunnels.length} healthy · ${Math.round(lowestMs)}ms`;
            })()}
          </Text>
        </View>
      ) : null}

      {/* Error State */}
      {fleet.error ? (
        <Card style={[styles.errorCard, { borderColor: paletteTint(palette.danger, "66") ?? palette.border }]}>
          <Text style={[styles.errorTitle, { color: palette.ink }]}>Couldn’t read SSH Fleet</Text>
          <Text style={[styles.errorDetail, { color: palette.muted }]}>{fleet.error}</Text>
          <Button label="Retry" kind="secondary" size="small" onPress={() => { void fleet.refresh(); }} />
        </Card>
      ) : null}

      {/* Initial Loading State */}
      {fleet.loading && !fleet.fleet ? (
        <Card style={styles.emptyCard}>
          <Spinner size={16} color={palette.accent} />
          <Text style={[styles.emptyText, { color: palette.muted }]}>
            {`Checking SSH fleet on ${hostName}…`}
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
            const badgeBg = machine.tunnelHealthy
              ? successSoft
              : machine.tunnelActive || isOnline
                ? infoSoft
                : warningSoft;
            const badgeColor = machine.tunnelHealthy
              ? palette.success
              : machine.tunnelActive || isOnline
                ? palette.info
                : palette.warning;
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
                <View style={[styles.iconBox, { backgroundColor: badgeBg }]}>
                  {isOnline ? (
                    <Terminal size={16} color={badgeColor} strokeWidth={2} />
                  ) : (
                    <WifiOff size={16} color={badgeColor} strokeWidth={2} />
                  )}
                </View>

                <View style={styles.rowCopy}>
                  <View style={styles.nameLine}>
                    <Text numberOfLines={1} style={[styles.rowTitle, { color: palette.ink }]}>
                      {machine.name}
                    </Text>
                    <View
                      testID={`ssh-fleet-health-${machine.machineId}`}
                      style={[styles.badge, { backgroundColor: badgeBg }]}
                    >
                      <Text style={[styles.badgeText, { color: badgeColor }]}>{badgeLabel}</Text>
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
                      { backgroundColor: palette.raised, opacity: pressed ? 0.72 : 1 },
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
                <View style={[styles.iconBox, { backgroundColor: infoSoft }]}>
                  {host.hasIdentityFile ? (
                    <KeyRound size={16} color={palette.info} strokeWidth={2} />
                  ) : (
                    <Cpu size={16} color={palette.info} strokeWidth={2} />
                  )}
                </View>

                <View style={styles.rowCopy}>
                  <View style={styles.nameLine}>
                    <Text numberOfLines={1} style={[styles.rowTitle, { color: palette.ink }]}>
                      {host.alias}
                    </Text>
                    <View style={[styles.badge, { backgroundColor: palette.raised }]}>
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
                      { backgroundColor: accentSoft, opacity: pressed ? 0.72 : 1 },
                    ]}
                  >
                    <Text style={[styles.rowActionText, { color: palette.accent }]}>Pair</Text>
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
            No SSH fleet peers or `~/.ssh/config` hosts found on {hostName}.
          </Text>
        </Card>
      ) : null}

      <Text style={[styles.footnote, { color: palette.muted }]}>
        All machines &amp; Cloud mode keeps lightweight summary connections to up to 4 online hosts with idle throttling when backgrounded.
      </Text>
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
  headerTitles: {
    flex: 1,
    minWidth: 140,
    gap: 2,
  },
  sectionTitle: {
    fontSize: 12,
    fontWeight: "600",
    letterSpacing: 0.7,
  },
  viaText: {
    fontSize: 11.5,
  },
  headerActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  transferTrigger: {
    minHeight: 30,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 9,
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
  },
  transferTriggerText: {
    fontSize: 12.5,
    fontWeight: "600",
  },
  refreshBtn: {
    width: 30,
    height: 30,
    borderRadius: 9,
    alignItems: "center",
    justifyContent: "center",
  },
  tunnelBar: {
    borderRadius: 11,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    paddingVertical: 7,
    flexDirection: "row",
    alignItems: "center",
    gap: 7,
  },
  tunnelBarText: {
    flex: 1,
    fontSize: 12,
    fontWeight: "500",
    fontVariant: ["tabular-nums"],
  },
  row: {
    minHeight: 58,
    paddingHorizontal: 14,
    paddingVertical: 11,
    flexDirection: "row",
    alignItems: "center",
    gap: 11,
  },
  iconBox: {
    width: 34,
    height: 34,
    borderRadius: 10,
    alignItems: "center",
    justifyContent: "center",
  },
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
  badge: {
    borderRadius: 999,
    paddingHorizontal: 7,
    paddingVertical: 2,
  },
  badgeText: {
    fontSize: 10.5,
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
    borderRadius: 9,
    justifyContent: "center",
    alignItems: "center",
  },
  rowActionText: {
    fontSize: 12.5,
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
  footnote: {
    fontSize: 12.5,
    lineHeight: 18,
    paddingHorizontal: 4,
  },
});
