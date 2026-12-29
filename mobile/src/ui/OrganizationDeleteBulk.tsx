import { useEffect, useRef, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { organizationDeletionError, organizationDeletionOffered, organizationDeletionText, organizationNameConfirmed } from "@terminalx/portable/organizationDeletion";
import type { CloudOrganization } from "@mobile/cloud/api";
import type { CatalogSnapshot, CloudCatalog } from "@mobile/cloud/catalog";
import { Button, Card } from "./primitives";
import { Tick } from "./RepositoryRow";
import { TextField } from "./TextField";
import { useTheme } from "./theme";

/** Mounted under the account identity: confirmations never survive an account switch. */
export function OrganizationDeleteBulk({ catalog, snapshot }: { catalog: CloudCatalog; snapshot: CatalogSnapshot }) {
  const { palette } = useTheme();
  const [selecting, setSelecting] = useState(false);
  const [selected, setSelected] = useState<string[]>([]);
  const [targets, setTargets] = useState<CloudOrganization[] | null>(null);
  const [typed, setTyped] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [errors, setErrors] = useState<string[]>([]);
  const flight = useRef(false);
  const lifetime = useRef(0);
  useEffect(() => {
    flight.current = false;
    setBusy(false);
    setSelecting(false);
    setSelected([]);
    setTargets(null);
    setTyped({});
    setErrors([]);
    setNotice(null);
    return () => { lifetime.current++; };
  }, [catalog]);
  const available = snapshot.saved === false && !snapshot.error && snapshot.deletesOrganizations;
  const eligible = available ? snapshot.organizations.map((entry) => entry.organization).filter(organizationDeletionOffered) : [];
  const chosen = eligible.filter((org) => selected.includes(org.orgId));
  const valid = !!targets?.length && targets.every((org) => eligible.some((current) => current.orgId === org.orgId && current.name === org.name));
  const confirmed = valid && targets!.every((org) => organizationNameConfirmed(typed[org.orgId] ?? "", org.name));

  const reset = () => { setSelecting(false); setSelected([]); setTargets(null); setTyped({}); setErrors([]); setNotice(null); };
  const submit = async () => {
    if (flight.current || !confirmed || !targets) return;
    const attempt = lifetime.current;
    const batch = targets;
    flight.current = true;
    setBusy(true);
    setErrors([]);
    setNotice(null);
    const failures: string[] = [];
    const succeeded: string[] = [];
    const queued = new Map<string, string>();
    for (const org of batch) {
      if (attempt !== lifetime.current) break;
      // Recheck between requests: a refresh, role change or rename can occur
      // while an earlier deletion is waiting for the server.
      const now = catalog.getSnapshot();
      const current = now.organizations.find((entry) => entry.organization.orgId === org.orgId)?.organization;
      if (now.saved || now.error || !now.deletesOrganizations || !current || !organizationDeletionOffered(current) || current.name !== org.name) {
        failures.push(`${org.name}: ${organizationDeletionError({ code: "account_context_changed" })}`);
        continue;
      }
      try {
        const result = await catalog.deleteOrganization(org.orgId, org.name);
        if (result === "pending") queued.set(org.orgId, org.name);
        else succeeded.push(org.orgId);
      } catch (failure) {
        failures.push(`${org.name}: ${organizationDeletionError(failure)}`);
      }
    }
    if (attempt !== lifetime.current) return;
    // Refresh even on refusal/uncertain outcome. Retrying requires a new
    // review and typed confirmation, never an automatic repeat.
    await catalog.refresh().catch(() => undefined);
    if (attempt !== lifetime.current) return;
    const pending = queued.size ? ` Cloud cleanup pending for ${[...queued.values()].join(", ")}.` : "";
    setNotice(`Deleted ${succeeded.length} of ${batch.length} ${batch.length === 1 ? "organization" : "organizations"}.${pending}`);
    setErrors(failures);
    setSelected(batch.filter((org) => !succeeded.includes(org.orgId) && !queued.has(org.orgId)).map((org) => org.orgId));
    setTargets(null);
    setTyped({});
    setBusy(false);
    flight.current = false;
  };

  if (!available && !notice && !errors.length) return null;
  if (!eligible.length && !selecting && !notice) return null;
  return <Card style={styles.card}>
    {!selecting ? eligible.length ? <Button label="Select organizations" kind="secondary" onPress={() => { reset(); setSelecting(true); }} /> : null : <>
      {!targets ? <>
        <Text style={[styles.lead, { color: palette.muted }]}>Pick the ones to delete. Only organizations you own or administer are here; your personal one stays.</Text>
        <View>{eligible.map((org) => <Pressable key={org.orgId} accessibilityRole="checkbox" accessibilityLabel={`Select ${org.name}`} accessibilityState={{ checked: selected.includes(org.orgId), disabled: busy }} disabled={busy}
          onPress={() => setSelected((ids) => ids.includes(org.orgId) ? ids.filter((id) => id !== org.orgId) : [...ids, org.orgId])} style={({ pressed }) => [styles.row, { borderTopColor: palette.border }, pressed ? { opacity: 0.6 } : null]}>
          <Tick on={selected.includes(org.orgId)} />
          <Text numberOfLines={1} style={[styles.name, { color: palette.ink }]}>{org.name}</Text>
        </Pressable>)}</View>
        <Button label={`Review deletion (${chosen.length})`} kind="danger" disabled={busy || chosen.length === 0} onPress={() => { setTargets(chosen); setTyped({}); setErrors([]); setNotice(null); }} />
      </> : <>
        <Text accessibilityRole="header" style={[styles.heading, { color: palette.ink }]}>Confirm each organization</Text>
        {targets.map((org) => <View key={org.orgId} style={styles.confirmation}>
          <Text selectable style={[styles.lead, { color: palette.muted }]}>{organizationDeletionText.warning(org.name)}</Text>
          <TextField label={`Type ${org.name} to confirm`} accessibilityLabel={`Organization name to delete: ${org.name}`} value={typed[org.orgId] ?? ""} onChangeText={(value) => setTyped((previous) => ({ ...previous, [org.orgId]: value }))}
            disabled={busy} autoCapitalize="none" autoCorrect={false} autoComplete="off" spellCheck={false} steady />
        </View>)}
        {!valid && !busy ? <Text accessibilityRole="alert" style={[styles.lead, { color: palette.danger }]}>Organizations changed. Cancel and review the current list again.</Text> : null}
        <Button label={busy ? "Deleting organizations…" : `Delete ${targets.length} ${targets.length === 1 ? "organization" : "organizations"} permanently`} kind="danger" disabled={busy || !confirmed} accessibilityState={{ busy, disabled: busy || !confirmed }} onPress={() => void submit()} />
      </>}
      <Button label="Cancel selection" kind="secondary" disabled={busy} onPress={reset} />
    </>}
    {notice ? <Text accessibilityLiveRegion="polite" style={[styles.lead, { color: palette.ink }]}>{notice}</Text> : null}
    {errors.map((error, index) => <Text key={index} accessibilityRole="alert" style={[styles.lead, { color: palette.danger }]}>{error}</Text>)}
  </Card>;
}

const styles = StyleSheet.create({ card: { padding: 16, gap: 12 }, lead: { fontSize: 14, lineHeight: 20 }, heading: { fontSize: 17, lineHeight: 22, fontWeight: "600" }, name: { flex: 1, minWidth: 0, fontSize: 16, lineHeight: 21 }, row: { minHeight: 48, flexDirection: "row", alignItems: "center", gap: 12, borderTopWidth: StyleSheet.hairlineWidth }, confirmation: { gap: 8 } });
