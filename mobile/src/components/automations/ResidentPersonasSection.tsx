import { Pressable, StyleSheet, Switch, Text, View } from "react-native";
import { Bot, ChevronRight, Shield } from "lucide-react-native";
import type { ResidentPersonaView } from "@mobile/data/host-api";
import { Card } from "@mobile/ui/primitives";
import { useTheme } from "@mobile/ui/theme";
import { summarizeResident, toneColors } from "./automation-format";

export interface ResidentPersonasSectionProps {
  residents: readonly ResidentPersonaView[];
  canDrive: boolean;
  mutating?: boolean;
  onToggleResident: (resident: ResidentPersonaView, enabled: boolean) => void;
  onEditResident: (resident: ResidentPersonaView) => void;
}

export function ResidentPersonasSection({
  residents,
  canDrive,
  mutating = false,
  onToggleResident,
  onEditResident,
}: ResidentPersonasSectionProps) {
  const { palette } = useTheme();
  const totalActiveSessions = residents.reduce((sum, item) => sum + Math.max(0, item.activeSessions), 0);

  return (
    <View testID="resident-personas-section" style={styles.section}>
      <View style={styles.headerRow}>
        <Text style={[styles.heading, { color: palette.muted }]}>
          RESIDENT PERSONAS · {residents.length}
        </Text>
        <Text
          style={[
            styles.activeSummary,
            { color: totalActiveSessions > 0 ? palette.success : palette.muted },
          ]}
        >
          {totalActiveSessions > 0
            ? `${totalActiveSessions} active ${totalActiveSessions === 1 ? "session" : "sessions"}`
            : "All idle"}
        </Text>
      </View>

      {residents.length === 0 ? (
        <Card style={styles.emptyCard}>
          <Text style={[styles.emptyText, { color: palette.muted }]}>
            No resident personas configured on this computer yet.
          </Text>
        </Card>
      ) : (
        <Card>
          {residents.map((resident, index) => {
            const summary = summarizeResident(resident);
            const badgeColors = toneColors(palette, summary.tone);
            const active = resident.enabled && resident.activeSessions > 0;
            const accentColors = toneColors(palette, "accent");

            return (
              <View
                key={resident.id}
                testID={`resident-row-${resident.id}`}
                style={[
                  styles.rowContainer,
                  index > 0
                    ? { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: palette.border }
                    : null,
                ]}
              >
                <Pressable
                  testID={`resident-open-${resident.id}`}
                  accessibilityRole="button"
                  accessibilityLabel={`${resident.name}, ${summary.statusLabel}, ${resident.activeSessions} active sessions`}
                  onPress={() => onEditResident(resident)}
                  style={({ pressed }) => [
                    styles.rowMain,
                    pressed ? { backgroundColor: palette.raised } : null,
                  ]}
                >
                  <View
                    style={[
                      styles.iconWrap,
                      active
                        ? { backgroundColor: accentColors.bg, borderColor: accentColors.border }
                        : { backgroundColor: palette.raised, borderColor: palette.border },
                    ]}
                  >
                    {active ? (
                      <Bot size={19} color={palette.accent} />
                    ) : (
                      <Shield size={18} color={palette.muted} />
                    )}
                  </View>

                  <View style={styles.infoBlock}>
                    <View style={styles.nameRow}>
                      <Text numberOfLines={1} style={[styles.name, { color: palette.ink }]}>
                        {resident.name}
                      </Text>
                      <View style={[styles.statusBadge, { backgroundColor: badgeColors.bg }]}>
                        <Text style={[styles.statusBadgeText, { color: badgeColors.fg }]}>
                          {summary.statusLabel}
                        </Text>
                      </View>
                    </View>
                    <Text numberOfLines={1} style={[styles.detail, { color: palette.muted }]}>
                      {summary.detailLine}
                    </Text>
                    <View style={styles.metaRow}>
                      <Text style={[styles.sessionMeta, { color: active ? palette.info : palette.muted }]}>
                        {resident.activeSessions} active {resident.activeSessions === 1 ? "session" : "sessions"}
                      </Text>
                      <Text style={[styles.dot, { color: palette.muted }]}>·</Text>
                      <Text numberOfLines={1} style={[styles.sessionMeta, { color: palette.muted }]}>
                        {canDrive ? "Tap to edit" : "Tap to inspect"}
                      </Text>
                      <ChevronRight size={14} color={palette.faint} />
                    </View>
                  </View>

                  <Switch
                    testID={`resident-switch-${resident.id}`}
                    accessibilityLabel={`Toggle ${resident.name}`}
                    value={resident.enabled}
                    disabled={!canDrive || mutating}
                    onValueChange={(next) => onToggleResident(resident, next)}
                    trackColor={{ false: palette.selected, true: palette.accent }}
                  />
                </Pressable>
              </View>
            );
          })}
        </Card>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  section: {
    gap: 8,
  },
  headerRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    paddingHorizontal: 4,
    marginTop: 6,
  },
  heading: {
    fontSize: 12,
    fontWeight: "600",
    letterSpacing: 0.7,
  },
  activeSummary: {
    fontSize: 12,
    fontWeight: "500",
  },
  emptyCard: {
    padding: 16,
  },
  emptyText: {
    fontSize: 13.5,
    lineHeight: 19,
  },
  rowContainer: {
    overflow: "hidden",
  },
  rowMain: {
    padding: 14,
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
  },
  iconWrap: {
    width: 38,
    height: 38,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  infoBlock: {
    flex: 1,
    minWidth: 0,
    gap: 3,
  },
  nameRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 6,
  },
  name: {
    fontSize: 15,
    fontWeight: "600",
    flexShrink: 1,
  },
  statusBadge: {
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: 999,
  },
  statusBadgeText: {
    fontSize: 11,
    fontWeight: "600",
  },
  detail: {
    fontSize: 12.5,
  },
  metaRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 5,
    marginTop: 2,
  },
  sessionMeta: {
    flexShrink: 1,
    fontSize: 12,
    fontWeight: "500",
  },
  dot: {
    fontSize: 12,
  },
});
