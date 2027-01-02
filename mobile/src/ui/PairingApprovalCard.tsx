import { StyleSheet, Text, View } from "react-native";
import type { PairingProgress } from "@mobile/pairing/pair";
import { Card } from "./primitives";
import { Spinner } from "./Spinner";
import { useTheme } from "./theme";
import { typography } from "./typography";

/**
 * Shown during the brief grant-exchange window (up to ~30s while desktop polls)
 * before the 64-bit approval fingerprint is ready to compare.
 */
export function PairingConnectingCard({ hostName }: { hostName: string }) {
  const { palette } = useTheme();
  const label = hostName.trim() || "your computer";
  return (
    <Card style={styles.approval}>
      <View style={styles.connectingRow}>
        <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
          <Spinner size={16} color={palette.accent} />
        </View>
        <Text accessibilityRole="header" numberOfLines={2} style={[styles.title, styles.connectingTitle, { color: palette.ink }]}>
          {`Connecting to ${label}…`}
        </Text>
      </View>
      <Text accessibilityLiveRegion="polite" style={[styles.detail, { color: palette.muted }]}>
        Waiting for TerminalX on {label} to respond. Keep TerminalX open there—approve this phone if prompted.
      </Text>
    </Card>
  );
}

/**
 * Shown while a newly discovered or QR-scanned computer waits for the person
 * on that computer to compare the 64-bit fingerprint and approve this phone.
 */
export function PairingApprovalCard({
  progress,
  fallbackHostName,
}: {
  progress: PairingProgress;
  fallbackHostName?: string | null;
}) {
  const { palette } = useTheme();
  const groups = (progress.fingerprint ?? "")
    .split("\u00B7")
    .map((group) => group.trim())
    .filter(Boolean);
  // Two lines of two groups, as the Mac shows it: 64 bits do not fit one line at this size.
  const half = Math.ceil(groups.length / 2);
  const lines = [groups.slice(0, half).join("\u00B7"), groups.slice(half).join("\u00B7")].filter(Boolean);
  const resolvedHostName = progress.hostName?.trim() || fallbackHostName?.trim() || "";
  const title = resolvedHostName ? `Approve on ${resolvedHostName}` : "Approve on the machine";
  return (
    <Card style={styles.approval}>
      <Text accessibilityRole="header" numberOfLines={2} style={[styles.title, { color: palette.ink }]}>{title}</Text>
      {groups.length > 0 ? (
        <Text
          testID="pairing-fingerprint"
          maxFontSizeMultiplier={1.4}
          accessibilityLabel={`Fingerprint ${[...groups.join("")].join(" ")}`}
          style={[styles.fingerprint, { color: palette.ink }]}
        >
          {lines.join("\n")}
        </Text>
      ) : null}
      <Text accessibilityLiveRegion="polite" style={[styles.detail, { color: palette.muted }]}>
        {progress.waitingForApproval
          ? groups.length > 0
            ? `Check that the machine shows ${groups.join(" ")}, then approve in TerminalX or allow it in the server terminal. This phone waits up to 2 minutes.`
            : "Check that the fingerprints match on the machine, then approve in TerminalX or allow it in the server terminal. This phone waits up to 2 minutes."
          : "Connecting securely. The machine will show this same fingerprint."}
      </Text>
    </Card>
  );
}

const styles = StyleSheet.create({
  approval: { padding: 20, gap: 12, alignItems: "center" },
  connectingRow: { flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 8, maxWidth: "100%" },
  connectingTitle: { flexShrink: 1 },
  title: { fontSize: 17, fontWeight: "600", textAlign: "center" },
  detail: { ...typography.body, textAlign: "center" },
  // The same characters, the same size as on the Mac, so they are compared at a glance.
  fingerprint: { fontSize: 28, lineHeight: 38, fontWeight: "600", letterSpacing: 2, textAlign: "center", fontVariant: ["tabular-nums"] },
});
