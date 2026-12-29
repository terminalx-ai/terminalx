import { useCallback, useEffect, useRef, useState } from "react";
import { Pressable, RefreshControl, StyleSheet, Text, View } from "react-native";
import { Stack, useLocalSearchParams, useRouter } from "expo-router";
import { CloudApiError } from "@mobile/cloud/api";
import { useCatalogSnapshot, useCloudCatalog } from "@mobile/cloud/CloudProvider";
import type { CloudCatalog } from "@mobile/cloud/catalog";
import { TitleWithOrganization } from "@mobile/ui/compute";
import { Notice } from "@mobile/ui/Notice";
import { Button, Card, EmptyState, Screen } from "@mobile/ui/primitives";
import { useTheme } from "@mobile/ui/theme";
import {
  grokBuildErrorMessage,
  grokBuildPlatformLabel,
  grokBuildRepoShortName,
  grokBuildStatusLabel,
  isGrokBuildActiveStatus,
  type GrokBuildAgent,
  type GrokBuildProviderSummary,
} from "@terminalx/portable/grokBuild";

/**
 * Lists Grok Build Cloud Agents for the selected organization (desktop- and
 * mobile-launched), lets multi-org users switch organizations, and provides
 * direct access to launch new agents or manage the organization's API key.
 */
export default function GrokBuildAgentsListScreen() {
  const { orgId } = useLocalSearchParams<{ orgId?: string }>();
  const catalog = useCloudCatalog();
  const snapshot = useCatalogSnapshot(catalog);
  const organizations = snapshot.organizations.map((entry) => entry.organization);
  const [selectedOrgId, setSelectedOrgId] = useState<string | null>(orgId ?? null);

  const resolvedOrg =
    organizations.find((org) => org.orgId === selectedOrgId) ??
    organizations.find((org) => org.orgId === orgId) ??
    organizations[0] ??
    null;

  return (
    <>
      <Stack.Screen
        options={{
          title: "Grok Build VMs",
          headerLargeTitle: false,
          headerTitle: () => <TitleWithOrganization title="Grok Build VMs" organization={resolvedOrg?.name ?? null} />,
        }}
      />
      {catalog && resolvedOrg ? (
        <AgentsListBody
          catalog={catalog}
          organizations={organizations}
          orgId={resolvedOrg.orgId}
          onSelectOrg={setSelectedOrgId}
        />
      ) : (
        <EmptyState title="Sign in required" detail="Sign in to TerminalX to view and launch Grok Build cloud agents." />
      )}
    </>
  );
}

function AgentsListBody({
  catalog,
  organizations,
  orgId,
  onSelectOrg,
}: {
  catalog: CloudCatalog;
  organizations: readonly { orgId: string; name: string }[];
  orgId: string;
  onSelectOrg: (orgId: string) => void;
}) {
  const { palette } = useTheme();
  const router = useRouter();
  const [provider, setProvider] = useState<GrokBuildProviderSummary | null>(null);
  const [agents, setAgents] = useState<GrokBuildAgent[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const reqEpochRef = useRef(0);

  const load = useCallback(
    async (isRefresh = false) => {
      const epoch = ++reqEpochRef.current;
      if (isRefresh) setRefreshing(true);
      else setLoading(true);
      try {
        const summary = await catalog.api.grokBuildProvider(orgId);
        if (epoch !== reqEpochRef.current) return;
        setProvider(summary);
        if (summary.availability === "available") {
          const list = await catalog.api.grokBuildAgents(orgId, { limit: 25 });
          if (epoch !== reqEpochRef.current) return;
          setAgents(list.agents);
        } else {
          setAgents([]);
        }
        setError(null);
      } catch (failure) {
        if (epoch !== reqEpochRef.current) return;
        const code = failure instanceof CloudApiError ? failure.code : null;
        setError(grokBuildErrorMessage(code));
      } finally {
        if (epoch === reqEpochRef.current) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [catalog.api, orgId],
  );

  useEffect(() => {
    // Invalidate any in-flight responses from a previously selected org and
    // clear stale rows so taps can never navigate with mismatched orgId/agentId.
    reqEpochRef.current += 1;
    setProvider(null);
    setAgents([]);
    setError(null);
    setRefreshing(false);
    void load();
    return () => {
      reqEpochRef.current += 1;
    };
  }, [load]);

  const hasActive = agents.some((agent) => isGrokBuildActiveStatus(agent.status));
  useEffect(() => {
    if (!hasActive) return;
    let live = true;
    const activeEpoch = reqEpochRef.current;
    const timer = setInterval(() => {
      void catalog.api
        .grokBuildAgents(orgId, { limit: 25 })
        .then((res) => {
          if (live && activeEpoch === reqEpochRef.current) setAgents(res.agents);
        })
        .catch(() => undefined);
    }, 8_000);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [catalog.api, hasActive, orgId]);

  const connected = provider?.availability === "available";
  const needsAttention = provider?.availability === "attention-required";

  return (
    <Screen
      testID="grok-build-list-screen"
      refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => void load(true)} tintColor={palette.accent} />}
    >
      {organizations.length > 1 ? (
        <View style={styles.orgRow} testID="grok-build-org-switcher">
          {organizations.map((org) => {
            const selected = org.orgId === orgId;
            return (
              <Pressable
                key={org.orgId}
                accessibilityRole="button"
                accessibilityState={{ selected }}
                onPress={() => onSelectOrg(org.orgId)}
                style={[
                  styles.orgChip,
                  {
                    borderColor: selected ? palette.accent : palette.border,
                    backgroundColor: selected ? palette.raised : palette.card,
                  },
                ]}
              >
                <Text style={[styles.orgText, { color: palette.ink }]} numberOfLines={1}>
                  {org.name}
                </Text>
              </Pressable>
            );
          })}
        </View>
      ) : null}

      {error ? <Notice tone="danger" text={error} /> : null}

      <View style={styles.actions}>
        {connected ? (
          <Button
            label="Launch Grok Build agent"
            onPress={() => router.push({ pathname: "/cloud/grok-build-new", params: { orgId } })}
            testID="grok-build-list-launch-btn"
          />
        ) : null}
        <Button
          label={connected ? "Manage API key" : needsAttention ? "Fix API key" : "Connect Grok Build"}
          kind={connected ? "secondary" : "primary"}
          onPress={() => router.push({ pathname: "/cloud/grok-build-provider", params: { orgId } })}
          testID="grok-build-list-provider-btn"
        />
      </View>

      {loading && !provider ? (
        <EmptyState busy title="Loading Grok Build" detail="Checking organization agents." />
      ) : !connected ? (
        <Card>
          <View style={styles.section}>
            <Text style={[styles.meta, { color: palette.muted }]}>
              {needsAttention
                ? "This organization's Grok Build API key needs attention. Revalidate or replace it to launch tasks."
                : "Connect a Grok Build Cloud Agents API key for this organization to launch Ubuntu, Windows, and macOS cloud VMs."}
            </Text>
          </View>
        </Card>
      ) : agents.length === 0 ? (
        <Card>
          <View style={styles.section}>
            <Text style={[styles.meta, { color: palette.muted }]}>
              No Grok Build cloud agents yet. Launch one on Ubuntu, Windows, or macOS to get started.
            </Text>
          </View>
        </Card>
      ) : (
        <Card>
          {agents.map((agent, index) => (
            <Pressable
              key={agent.id}
              accessibilityRole="button"
              onPress={() =>
                router.push({
                  pathname: "/cloud/grok-build/[agentId]",
                  params: { orgId, agentId: agent.id },
                })
              }
              testID={`grok-build-mobile-agent-${agent.id}`}
              style={({ pressed }) => [
                styles.agentRow,
                index > 0 ? { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: palette.border } : null,
                pressed ? { backgroundColor: palette.raised } : null,
              ]}
            >
              <View style={styles.agentHead}>
                <Text style={[styles.agentTitle, { color: palette.ink }]} numberOfLines={1}>
                  {agent.name || grokBuildRepoShortName(agent.repository)}
                </Text>
                <View style={[styles.badgeWrap, { borderColor: palette.border }]}>
                  <Text style={[styles.badge, { color: palette.accent }]}>
                    {grokBuildPlatformLabel(agent.platform)}
                  </Text>
                </View>
              </View>
              <Text style={[styles.meta, { color: palette.muted }]} numberOfLines={1}>
                {grokBuildStatusLabel(agent.status)} · {grokBuildRepoShortName(agent.repository)}
                {agent.pushedBranch || agent.branch ? ` · ${agent.pushedBranch || agent.branch}` : ""}
              </Text>
            </Pressable>
          ))}
        </Card>
      )}
    </Screen>
  );
}

const styles = StyleSheet.create({
  orgRow: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  orgChip: { minHeight: 38, borderWidth: 1, borderRadius: 10, paddingHorizontal: 12, paddingVertical: 8, maxWidth: "48%", justifyContent: "center" },
  orgText: { fontSize: 13, fontWeight: "600" },
  actions: { gap: 8 },
  section: { padding: 14 },
  agentRow: { padding: 14, gap: 4 },
  agentHead: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 },
  agentTitle: { flex: 1, fontSize: 15, fontWeight: "600" },
  badgeWrap: { borderWidth: 1, borderRadius: 6, paddingHorizontal: 6, paddingVertical: 2, overflow: "hidden" },
  badge: { fontSize: 11, fontWeight: "600" },
  meta: { fontSize: 13, lineHeight: 18 },
});
