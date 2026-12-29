import { useMemo, useRef, useState } from "react";
import { Alert, KeyboardAvoidingView, Modal, Platform, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { keyboardAvoidingBehavior } from "@mobile/ui/keyboard";
import { Stack, useLocalSearchParams, useRouter } from "expo-router";
import * as WebBrowser from "expo-web-browser";
import { AlertTriangle, Archive, CheckCircle2, CloudOff, Layers, MapPin, PowerOff, Receipt, Server, Trash2, WifiOff, X, type LucideIcon } from "lucide-react-native";
import { CloudApiError, type CloudProvider, type CloudProviderConnection } from "@mobile/cloud/api";
import { useCatalogSnapshot, useCloudCatalog } from "@mobile/cloud/CloudProvider";
import type { CloudCatalog } from "@mobile/cloud/catalog";
import { COMPUTE_OWNER_REQUIRED, CONNECT_OUTCOME_UNKNOWN, connectDisclosure, connectFailure, disconnectBody, disconnectFailure, disconnectTitle, KEY_HANDLING, listFailure, needsAttention, providerFacts, whenText, type ConnectFailure, type ProviderFactKind } from "@mobile/cloud/compute";
import {
  buildProviderDisconnectPlan,
  validateProviderFields,
  type CloudDisconnectDisposition,
  type ProviderDisconnectPlan,
} from "@mobile/cloud/provider-fields";
import { TitleWithOrganization, useProviders } from "@mobile/ui/compute";
import { ConsentRow } from "@mobile/ui/ConsentRow";
import { DescribedFields, type DescribedFieldsHandle } from "@mobile/ui/DescribedFields";
import { FactRows, type Fact } from "@mobile/ui/FactRows";
import { Notice } from "@mobile/ui/Notice";
import { Button, Card, EmptyState, Screen } from "@mobile/ui/primitives";
import { ProviderMark, ProviderRow } from "@mobile/ui/ProviderRow";
import { providerBadge } from "@mobile/ui/StateBadge";
import { useTheme } from "@mobile/ui/theme";

type Connection = NonNullable<CloudProvider["connection"]>;

/**
 * One compute provider of an organization (25.03 / PRO-643), for someone who
 * manages its compute: connect it with single or multi-field credentials, see
 * that credentials are stored, replace them, or disconnect with guided
 * workspace disposition when resources are still present.
 *
 * Secret values are read from their fields once, for the one request that sends
 * them, and the fields are emptied before the answer comes. Nothing of any
 * secret is kept in this page's state, and the server never sends it back:
 * afterwards only its fingerprint can be shown.
 */
export default function ComputeProviderScreen() {
  const { orgId, providerId } = useLocalSearchParams<{ orgId: string; providerId: string }>();
  const catalog = useCloudCatalog();
  const snapshot = useCatalogSnapshot(catalog);
  const organization = snapshot.organizations.find((entry) => entry.organization.orgId === orgId)?.organization.name ?? null;
  if (!catalog || !orgId || !providerId) return <>
    <Stack.Screen options={{ title: "Compute", headerLargeTitle: false }} />
    <EmptyState title="Compute unavailable" detail="Sign in, then open the organization again." />
  </>;
  return <Provider catalog={catalog} orgId={orgId} providerId={providerId} organization={organization} />;
}

function Provider({ catalog, orgId, providerId, organization }: { catalog: CloudCatalog; orgId: string; providerId: string; organization: string | null }) {
  const router = useRouter();
  const { providers, error, reading, read } = useProviders(catalog, orgId);
  const [replacing, setReplacing] = useState(false);
  // The connect answer, shown until the list has been read again.
  const [answered, setAnswered] = useState<Connection | null>(null);

  const listed = providers?.find((entry) => entry.id === providerId) ?? null;
  const provider = listed && answered ? { ...listed, availability: answered.state === "attention-required" ? "attention-required" : "available", connection: answered } : listed;
  const label = provider?.descriptor.label ?? "Compute";
  const asksForKey = !!provider && provider.canManage && provider.descriptor.credentialFields.length > 0;
  const form = asksForKey && (!provider.connection || replacing);
  const title = !provider ? "Compute" : form ? (replacing ? `Replace ${label} key` : `Connect ${label}`) : label;

  const connected = (connection: CloudProviderConnection) => {
    setReplacing(false);
    if (connection.state !== "not-connected") setAnswered({ state: connection.state, connectedAt: connection.connectedAt ?? catalog.api.serverNow(), lastValidatedAt: connection.lastValidatedAt, credentialFingerprint: connection.credentialFingerprint });
    void read().then((list) => { if (list) setAnswered(null); });
  };

  let body;
  if (!providers) {
    if (error) {
      const failure = listFailure(error);
      body = <Screen testID="provider-failed">
        <EmptyState title={failure.title} detail={failure.detail} icon={(color) => <CloudOff size={30} color={color} />} />
        <View style={styles.retry}><Button label="Try again" kind="secondary" disabled={reading} onPress={() => void read()} /></View>
      </Screen>;
    } else body = <EmptyState title="Reading" detail="Reading this provider from your account service." busy />;
  } else if (!provider) body = <EmptyState title="Provider not offered" detail="Your account service does not offer this provider to this organization any more." />;
  else if (!provider.canManage) body = <Screen testID="provider-member">
    <Notice testID="compute-owner-required" tone="info" text={COMPUTE_OWNER_REQUIRED} />
    <Card><ProviderRow name={label} description={provider.descriptor.description} billing={provider.descriptor.billing} icon={provider.descriptor.icon} badge={providerBadge(provider)} /></Card>
  </Screen>;
  else if (!asksForKey) body = <Ready provider={provider} />;
  else if (form) body = <MultiFieldProviderForm key={`${provider.id}:${replacing ? "replace" : "connect"}`} catalog={catalog} orgId={orgId} provider={provider} replacing={replacing} read={read} onConnected={connected} onStored={() => setReplacing(false)} />;
  else body = <Stored catalog={catalog} orgId={orgId} provider={provider} connection={provider.connection!} read={read} onReplace={() => setReplacing(true)} onDisconnected={() => router.back()} />;

  return <>
    <Stack.Screen options={{ title, headerLargeTitle: false, headerTitle: () => <TitleWithOrganization title={title} organization={form ? null : organization} /> }} />
    {body}
  </>;
}

/** A provider with nothing to connect (TerminalX Cloud): no form, and nothing to disconnect. */
function Ready({ provider }: { provider: CloudProvider }) {
  const { palette } = useTheme();
  return <Screen testID="provider-ready">
    <Card><ProviderRow name={provider.descriptor.label} billing={provider.descriptor.billing} icon={provider.descriptor.icon} badge={providerBadge(provider)} badgeAtEnd /></Card>
    {provider.descriptor.description ? <Text style={[styles.help, { color: palette.muted }]}>{provider.descriptor.description}</Text> : null}
  </Screen>;
}

/**
 * Schema-driven single- and multi-field compute provider connect form (PRO-643).
 * Uses `validateProviderFields` + `connectProviderFields`, clearing all secret
 * fields before awaiting the server response.
 */
export function MultiFieldProviderForm({ catalog, orgId, provider, replacing, read, onConnected, onStored }: {
  catalog: CloudCatalog;
  orgId: string;
  provider: CloudProvider;
  replacing: boolean;
  read(): Promise<CloudProvider[] | null>;
  onConnected(connection: CloudProviderConnection): void;
  /** The list shows the key stored though the connect itself got no answer. */
  onStored(): void;
}) {
  const { palette } = useTheme();
  const insets = useSafeAreaInsets();
  const { descriptor } = provider;
  const label = descriptor.label;
  const credentialFields = descriptor.credentialFields;
  const isMultiField = credentialFields.length > 1;
  const primaryField = credentialFields.find((f) => f.kind === "secret") ?? credentialFields[0] ?? null;

  const fields = useRef<DescribedFieldsHandle>(null);
  const [ready, setReady] = useState(false);
  const [accepted, setAccepted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<ConnectFailure | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string> | undefined>(undefined);

  const send = async () => {
    if (credentialFields.length === 0 || busy || !ready || !accepted) return;
    const before = provider.connection;
    const rawValues = fields.current?.read() ?? {};
    const validation = validateProviderFields(credentialFields, rawValues);

    if (!validation.valid) {
      setFieldErrors(Object.keys(validation.errors).length ? validation.errors : undefined);
      setFailure(validation.formError ? { where: "form", text: validation.formError, stored: "no" } : null);
      const firstInvalid = credentialFields.find((f) => validation.errors[f.name]);
      if (firstInvalid) fields.current?.focus(firstInvalid.name);
      return;
    }

    setBusy(true);
    setFailure(null);
    setFieldErrors(undefined);
    // Read once, for this one request, and empty fields before the answer comes: nothing here holds secrets after send.
    const request = catalog.api.connectProviderFields(
      orgId,
      provider.id,
      credentialFields,
      validation.values,
      { providerBilling: true, organizationUse: true },
    );
    fields.current?.clear();
    try {
      onConnected(await request);
    } catch (error) {
      let next = connectFailure(error, label);
      if (next.stored === "unknown") {
        // No answer that says either way: the key may have been stored. The server's list says.
        const list = await read();
        const now = list?.find((entry) => entry.id === provider.id)?.connection;
        if (!list) next = { where: "form", text: CONNECT_OUTCOME_UNKNOWN, stored: "unknown" };
        // Stored after all: the page shows the key the list now describes.
        else if (now && (!before || now.connectedAt !== before.connectedAt || now.credentialFingerprint !== before.credentialFingerprint)) return onStored();
        else if (before) next = { ...next, text: "The service did not answer. The key stored before is still the one in use. Paste the new key and try again." };
      }
      setFailure(next);
      if (next.where === "field" && primaryField) {
        setFieldErrors({ [primaryField.name]: next.text });
        fields.current?.focus(primaryField.name);
      }
    } finally {
      setBusy(false);
    }
  };

  return <KeyboardAvoidingView style={[styles.flex, { backgroundColor: palette.page }]} behavior={keyboardAvoidingBehavior()} keyboardVerticalOffset={insets.top + 44}><Screen testID="provider-form">
    <Card>
      <View style={styles.about}>
        <ProviderMark icon={descriptor.icon} />
        <View style={styles.aboutBody}>
          <View style={styles.aboutTitleRow}>
            {isMultiField ? (
              <View testID="provider-multifield-badge" style={[styles.fieldCountBadge, { backgroundColor: palette.raised }]}>
                <Text style={[styles.fieldCountText, { color: palette.muted }]}>{`${credentialFields.length} fields`}</Text>
              </View>
            ) : null}
          </View>
          {descriptor.description ? <Text style={[styles.description, { color: palette.ink }]}>{descriptor.description}</Text> : null}
          {descriptor.billing ? <Text style={[styles.billing, { color: palette.muted }]}>{descriptor.billing}</Text> : null}
        </View>
      </View>
    </Card>
    <DescribedFields
      key={provider.id}
      ref={fields}
      testID="provider-fields"
      fields={credentialFields}
      helper={KEY_HANDLING}
      errors={fieldErrors}
      disabled={busy}
      onReadyChange={setReady}
      onOpenHelp={(url) => { void WebBrowser.openBrowserAsync(url).catch(() => undefined); }}
    />
    <ConsentRow testID="provider-consent" text={connectDisclosure(label)} value={accepted} disabled={busy} onValueChange={setAccepted} />
    {failure?.where === "form" ? <Notice testID="provider-form-failure" tone="danger" text={failure.text} icon={failure.offline ? (color) => <WifiOff size={16} color={color} /> : undefined} /> : null}
    <Button testID="provider-connect" label={busy ? "Checking the key…" : replacing ? "Replace key" : "Connect"} accessibilityState={{ disabled: !ready || !accepted || busy, busy }} disabled={!ready || !accepted || busy} onPress={() => void send()} />
  </Screen></KeyboardAvoidingView>;
}

const FACT_ICONS: Record<ProviderFactKind, LucideIcon> = { location: MapPin, source: Layers, pricing: Receipt, release: Trash2, suspend: PowerOff };

/** A provider with a key stored: the key's facts, what to know about the provider, replace and disconnect. */
function Stored({ catalog, orgId, provider, connection, read, onReplace, onDisconnected }: {
  catalog: CloudCatalog;
  orgId: string;
  provider: CloudProvider;
  connection: Connection;
  read(): Promise<CloudProvider[] | null>;
  onReplace(): void;
  onDisconnected(): void;
}) {
  const { palette } = useTheme();
  const { descriptor } = provider;
  const label = descriptor.label;
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [disconnectSheet, setDisconnectSheet] = useState<{
    visible: boolean;
    detail: CloudProviderConnection | null;
    plan: ProviderDisconnectPlan | null;
  }>({ visible: false, detail: null, plan: null });
  const attention = needsAttention(provider);
  const now = catalog.api.serverNow();
  const key: Fact[] = [
    ...(connection.credentialFingerprint ? [{ label: "Key", value: connection.credentialFingerprint, mono: true }] : []),
    { label: "Connected", value: whenText(connection.connectedAt, now) },
    ...(connection.lastValidatedAt !== undefined ? [{ label: "Last checked", value: whenText(connection.lastValidatedAt, now) }] : []),
  ];
  const facts = providerFacts(provider);

  const disconnect = async (disposition?: CloudDisconnectDisposition) => {
    if (busy) return;
    setBusy(true);
    setFailure(null);
    try {
      await catalog.api.disconnectProvider(
        orgId,
        provider.id,
        disposition ? { disposition } : undefined,
      );
      setDisconnectSheet({ visible: false, detail: null, plan: null });
      onDisconnected();
    } catch (error) {
      const refused = disconnectFailure(error, label);
      if (refused.blocked && !disposition && error instanceof CloudApiError && error.refusal === "provider-has-machines") {
        // Probe detailed resources for the guided DisconnectProviderSheet (PRO-643);
        // fall back cleanly to the blocking alert on older servers without GET /cloud-providers/:id.
        try {
          const detail = await catalog.api.providerConnection(orgId, provider.id);
          const plan = buildProviderDisconnectPlan(provider, detail);
          setDisconnectSheet({ visible: true, detail, plan });
          return;
        } catch {
          Alert.alert(refused.title ?? "", refused.text, [{ text: "OK" }]);
          return;
        }
      }
      if (refused.blocked) Alert.alert(refused.title ?? "", refused.text, [{ text: "OK" }]);
      else {
        setDisconnectSheet({ visible: false, detail: null, plan: null });
        setFailure(refused.text);
        // What the server says now is shown, whatever became of the request.
        void read();
      }
    } finally {
      setBusy(false);
    }
  };

  const ask = () => Alert.alert(disconnectTitle(label), disconnectBody(label), [
    { text: "Cancel", style: "cancel" },
    { text: "Disconnect", style: "destructive", onPress: () => void disconnect() },
  ]);

  return <>
    <Screen testID="provider-stored">
      <Card>
        <ProviderRow name={label} billing={descriptor.billing} icon={descriptor.icon} badge={attention ? "attention-required" : "connected"} badgeAtEnd />
        <FactRows embedded testID="provider-key" facts={key} />
      </Card>
      {attention ? <Notice testID="provider-attention" tone="danger" text={`${label} rejected the stored key on its last check. Replace the key to continue. Workspaces on it cannot be started until then.`} /> : null}
      {facts.length ? <Card testID="provider-facts">
        {facts.map((fact, index) => {
          const Icon = FACT_ICONS[fact.kind];
          return <View key={fact.kind} style={[styles.fact, index ? { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: palette.border } : null]}>
            <Icon size={16} color={palette.faint} />
            <Text style={[styles.factText, { color: palette.ink }]}>{fact.text}</Text>
          </View>;
        })}
      </Card> : null}
      {failure ? <Notice testID="provider-disconnect-failure" tone="danger" text={failure} /> : null}
      {/* A provider that is no longer offered is listed only so it can be disconnected. */}
      {descriptor.listed ? <Button testID="provider-replace" label="Replace key" kind={attention ? "primary" : "secondary"} disabled={busy} onPress={onReplace} /> : null}
      <Button testID="provider-disconnect" label="Disconnect…" kind="danger" disabled={busy} onPress={ask} />
    </Screen>
    {disconnectSheet.plan ? (
      <DisconnectProviderSheet
        visible={disconnectSheet.visible}
        plan={disconnectSheet.plan}
        resources={disconnectSheet.detail?.resources ?? []}
        busy={busy}
        onConfirm={(disposition) => void disconnect(disposition)}
        onClose={() => setDisconnectSheet({ visible: false, detail: null, plan: null })}
      />
    ) : null}
  </>;
}

/**
 * PRO-643 Guided Provider Disconnect Disposition Sheet (Superdesign 43.02).
 * Lets admins choose `retain`, `archive`, or `destroy` when disconnecting a
 * provider that still holds active cloud workspaces.
 */
export function DisconnectProviderSheet({
  visible,
  plan,
  resources = [],
  busy = false,
  onConfirm,
  onClose,
}: {
  visible: boolean;
  plan: ProviderDisconnectPlan;
  resources?: NonNullable<CloudProviderConnection["resources"]>;
  busy?: boolean;
  onConfirm(disposition: CloudDisconnectDisposition): void;
  onClose(): void;
}) {
  const { palette } = useTheme();
  const insets = useSafeAreaInsets();
  const defaultDisposition = useMemo<CloudDisconnectDisposition>(
    () => plan.options.find((opt) => opt.recommended)?.id ?? plan.options[0]?.id ?? "retain",
    [plan.options],
  );
  const [selected, setSelected] = useState<CloudDisconnectDisposition>(defaultDisposition);

  const selectedOption = plan.options.find((opt) => opt.id === selected) ?? plan.options[0];
  const resourceNames = resources.slice(0, 3).map((r) => r.name).join(", ");
  const extraCount = Math.max(0, resources.length - 3);

  const confirmLabel =
    busy
      ? "Disconnecting…"
      : selected === "archive"
        ? `Archive ${plan.resourceCount || ""} & Disconnect`.replace(/\s+/g, " ")
        : selected === "destroy"
          ? `Destroy ${plan.resourceCount || ""} & Disconnect`.replace(/\s+/g, " ")
          : "Keep & Disconnect";

  return (
    <Modal
      visible={visible}
      animationType="slide"
      presentationStyle="pageSheet"
      statusBarTranslucent
      onRequestClose={busy ? undefined : onClose}
    >
      <View
        testID="disconnect-disposition-sheet"
        style={[
          styles.sheet,
          { backgroundColor: palette.page, paddingTop: (Platform.OS === "android" ? insets.top : 0) + 18 },
        ]}
      >
        <View style={styles.sheetHeader}>
          <View style={styles.flex}>
            <Text accessibilityRole="header" style={[styles.sheetTitle, { color: palette.ink }]}>
              {`Disconnect ${plan.providerLabel}?`}
            </Text>
            <Text style={[styles.billing, { color: palette.muted }]}>
              {plan.resourceCount > 0
                ? `${plan.providerLabel} still holds ${plan.resourceCount} ${plan.resourceCount === 1 ? "workspace" : "workspaces"}${resourceNames ? ` (${resourceNames}${extraCount > 0 ? ` +${extraCount} more` : ""})` : ""}. Choose how to handle them before disconnecting.`
                : `Choose how to disconnect ${plan.providerLabel}.`}
            </Text>
          </View>
          <Pressable
            testID="disconnect-sheet-close"
            accessibilityRole="button"
            accessibilityLabel="Close disconnect options"
            disabled={busy}
            onPress={onClose}
            hitSlop={10}
          >
            <X size={20} color={palette.ink} />
          </Pressable>
        </View>

        <ScrollView style={styles.flex} contentContainerStyle={[styles.sheetBody, { paddingBottom: insets.bottom + 20 }]}>
          <Card>
            {plan.options.map((option, index) => {
              const isSelected = selected === option.id;
              const Icon =
                option.id === "archive"
                  ? Archive
                  : option.id === "destroy"
                    ? AlertTriangle
                    : Server;
              return (
                <Pressable
                  key={option.id}
                  testID={`disconnect-option-${option.id}`}
                  accessibilityRole="button"
                  accessibilityState={{ selected: isSelected }}
                  disabled={busy}
                  onPress={() => setSelected(option.id)}
                  style={[
                    styles.optionRow,
                    index > 0 && { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: palette.border },
                    isSelected && { backgroundColor: palette.raised },
                  ]}
                >
                  <Icon
                    size={18}
                    color={option.destructive ? palette.danger : isSelected ? palette.accent : palette.muted}
                  />
                  <View style={styles.optionCopy}>
                    <View style={styles.optionTitleRow}>
                      <Text style={[styles.optionTitle, { color: option.destructive ? palette.danger : palette.ink }]}>
                        {option.label}
                      </Text>
                      {option.recommended ? (
                        <View style={[styles.recommendedBadge, { backgroundColor: palette.selected }]}>
                          <Text style={[styles.recommendedText, { color: palette.accent }]}>Recommended</Text>
                        </View>
                      ) : null}
                    </View>
                    <Text style={[styles.billing, { color: palette.muted }]}>{option.summary}</Text>
                  </View>
                  {isSelected ? <CheckCircle2 size={18} color={option.destructive ? palette.danger : palette.accent} /> : null}
                </Pressable>
              );
            })}
          </Card>

          <Button
            testID="disconnect-sheet-confirm"
            label={confirmLabel}
            kind={selectedOption?.destructive ? "danger" : "primary"}
            disabled={busy}
            onPress={() => onConfirm(selected)}
          />
          <Button
            testID="disconnect-sheet-cancel"
            label="Cancel"
            kind="secondary"
            disabled={busy}
            onPress={onClose}
          />
        </ScrollView>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  help: { fontSize: 13, lineHeight: 18, marginHorizontal: 4 },
  retry: { paddingHorizontal: 8 },
  about: { flexDirection: "row", alignItems: "flex-start", gap: 12, paddingHorizontal: 14, paddingVertical: 12 },
  aboutBody: { flex: 1, minWidth: 0 },
  aboutTitleRow: { flexDirection: "row", justifyContent: "flex-end" },
  fieldCountBadge: { borderRadius: 7, paddingHorizontal: 8, paddingVertical: 2, marginBottom: 4 },
  fieldCountText: { fontSize: 11, fontWeight: "600" },
  description: { fontSize: 14, lineHeight: 21 },
  billing: { fontSize: 13, lineHeight: 18, marginTop: 4 },
  fact: { minHeight: 44, flexDirection: "row", alignItems: "center", gap: 12, paddingHorizontal: 14, paddingVertical: 10 },
  factText: { flex: 1, fontSize: 14, lineHeight: 20 },
  sheet: { flex: 1, paddingHorizontal: 16, gap: 14 },
  sheetHeader: { flexDirection: "row", alignItems: "flex-start", gap: 12 },
  sheetTitle: { fontSize: 22, fontWeight: "700" },
  sheetBody: { gap: 12 },
  optionRow: { flexDirection: "row", alignItems: "flex-start", gap: 12, padding: 14 },
  optionCopy: { flex: 1, minWidth: 0 },
  optionTitleRow: { flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" },
  optionTitle: { fontSize: 15, fontWeight: "600" },
  recommendedBadge: { borderRadius: 6, paddingHorizontal: 7, paddingVertical: 2 },
  recommendedText: { fontSize: 11, fontWeight: "600" },
});
