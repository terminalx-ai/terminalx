import { StyleSheet, Text, View } from "react-native";
import {
  COMPUTE_ONLY,
  changedTestsText,
  mergesWhenVerified,
  ticketCapReached,
  ticketCounts,
  ticketCountsText,
  ticketEndText,
  ticketPhase,
  ticketSpend,
  ticketSpendText,
  ticketUse,
  ticketWhy,
  type TicketRun,
  type TicketTone,
} from "@terminalx/portable/ticketRuns";
import type { CloudOrgSchedule } from "@mobile/cloud/api";
import { useTheme } from "@mobile/ui/theme";
import { toneColors, type BadgeTone } from "./automation-format";

/** The phone's tones for a phase. Asleep is the neutral one: a run at rest, not a problem. */
export const TICKET_TONES: Record<TicketTone, BadgeTone> = { working: "info", waiting: "warning", success: "success", neutral: "neutral" };

/** An automation's tickets by what they are doing, and what they have cost against its cap. */
export function TicketSummary({ schedule }: { schedule: Pick<CloudOrgSchedule, "tickets" | "spend" | "autopilot"> }) {
  const { palette } = useTheme();
  const counts = ticketCounts(schedule.tickets);
  const spend = ticketSpend(schedule.spend);
  const verified = mergesWhenVerified(schedule.autopilot);
  if (!counts && !spend && !verified) return null;
  const capped = spend !== null && ticketCapReached(spend);
  return (
    <View testID="ticket-summary" style={styles.summary}>
      {counts ? <Text style={[styles.counts, { color: counts.needsYou ? palette.warning : palette.ink }]}>{ticketCountsText(counts)}</Text> : null}
      {spend ? <Text style={[styles.spend, { color: palette.ink }]}>{ticketSpendText(spend)}</Text> : null}
      {verified ? <Text style={[styles.note, { color: palette.muted }]}>Merges when verified. {changedTestsText(schedule.autopilot)}</Text> : null}
      {capped ? <Text style={[styles.note, { color: palette.warning }]}>Daily cap reached. Nothing new starts until the 24 hours move on, or somebody raises the cap.</Text> : null}
      {spend ? <Text style={[styles.note, { color: palette.muted }]}>{COMPUTE_ONLY}</Text> : null}
    </View>
  );
}

/** What a ticket's row says under its title. */
export function ticketLines(ticket: TicketRun, spend: { currency: string; mixed: boolean } | null, category: string | null | undefined): { why: string | null; facts: string | null } {
  const facts = [
    ticket.pr ? `Pull request #${ticket.pr.number}` : null,
    ticketUse(ticket, spend),
  ].filter(Boolean).join(" · ");
  return { why: ticketWhy(ticket) ?? (ticket.over && category ? ticketEndText(category) : null), facts: facts || null };
}

export const ticketTitle = (ticket: TicketRun) => (ticket.ticket ? `#${ticket.ticket.number} ${ticket.ticket.title}`.trim() : "Ticket not named by the server");

/** The words of one ticket's row: the ticket, its phase, why it waits, and what it has used. */
export function TicketRunText({ ticket, spend, category }: { ticket: TicketRun; spend: { currency: string; mixed: boolean } | null; category?: string | null }) {
  const { palette } = useTheme();
  const phase = ticketPhase(ticket.phase);
  const colors = toneColors(palette, TICKET_TONES[phase.tone]);
  const { why, facts } = ticketLines(ticket, spend, category);
  return (
    <View style={styles.text}>
      <Text numberOfLines={3} style={[styles.title, { color: palette.ink }]}>{ticketTitle(ticket)}</Text>
      <View style={styles.phase}>
        <View style={[styles.pill, { backgroundColor: colors.bg }]}>
          <Text style={[styles.pillText, { color: phase.tone === "neutral" ? palette.ink : colors.fg }]}>{phase.label}</Text>
        </View>
        {ticket.vmAsleep ? <Text style={[styles.note, { color: palette.muted }]}>VM asleep</Text> : null}
        {ticket.vmStillOn ? <Text style={[styles.note, { color: palette.warning, fontWeight: "600" }]}>VM still on</Text> : null}
      </View>
      {why ? <Text style={[styles.why, { color: palette.muted }]}>{why}</Text> : null}
      {facts ? <Text style={[styles.facts, { color: palette.muted }]}>{facts}</Text> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  summary: { gap: 3 },
  counts: { fontSize: 13.5, fontWeight: "600" },
  spend: { fontSize: 13, fontVariant: ["tabular-nums"] },
  note: { fontSize: 12, lineHeight: 16 },
  text: { flex: 1, minWidth: 0, gap: 4 },
  title: { fontSize: 14, fontWeight: "600", lineHeight: 19 },
  phase: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 },
  pill: { alignSelf: "flex-start", paddingHorizontal: 8, paddingVertical: 2, borderRadius: 999 },
  pillText: { fontSize: 11.5, fontWeight: "600" },
  why: { fontSize: 12.5, lineHeight: 17 },
  facts: { fontSize: 12.5, fontVariant: ["tabular-nums"] },
});
