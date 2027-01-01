import { typography } from "@mobile/ui/typography";
import { useCallback, useEffect, useRef, useState } from "react";
import { Pressable, RefreshControl, StyleSheet, Text, View } from "react-native";
import { Stack, useLocalSearchParams, useRouter } from "expo-router";
import { CloudApiError } from "@mobile/cloud/api";
import { useCatalogSnapshot, useCloudCatalog } from "@mobile/cloud/CloudProvider";
import type { CloudCatalog } from "@mobile/cloud/catalog";
import { TitleWithOrganization } from "@mobile/ui/compute";
import { GrokBuildStatusWord } from "@mobile/ui/GrokBuildStatusWord";
import { Notice } from "@mobile/ui/Notice";
import { Button, Card, EmptyState, Screen } from "@mobile/ui/primitives";
import { useTheme } from "@mobile/ui/theme";
import {
  grokBuildErrorMessage,
  grokBuildPlatformLabel,
  grokBuildRepoShortName,
  isGrokBuildActiveStatus,
  type GrokBuildAgent,
  type GrokBuildProviderSummary,
} from "@terminalx/portable/grokBuild";

/**
 * The Grok Build agents of the selected organization, started on the desktop or
 * the phone, with the way to a new one and to the organization's API key.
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
          title: "Grok Build agents",
          headerLargeTitle: false,
          headerTitle: () => <TitleWithOrganization title="Grok Build agents" organization={resolvedOrg?.name ?? null} />,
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
        <EmptyState title="Sign in required" detail="Sign in to TerminalX to see and start Grok Build agents." />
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
  const openProvider = () => router.push({ pathname: "/cloud/grok-build-provider", params: { orgId } });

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
                hitSlop={4}
                style={({ pressed }) => [
                  styles.orgChip,
                  { backgroundColor: selected ? palette.selected : palette.raised, transform: [{ scale: pressed ? 0.97 : 1 }] },
                ]}
              >
                <Text style={[styles.orgText, { color: selected ? palette.ink : palette.muted }]} numberOfLines={1}>
                  {org.name}
                </Text>
              </Pressable>
            );
          })}
        </View>
      ) : null}

      {error ? (
        <Notice
          tone="danger"
          title="Grok Build agents could not be updated"
          text={error}
          action={{ label: "Try again", disabled: loading || refreshing, onPress: () => void load() }}
        />
      ) : null}

      {!provider ? (
        // Not read is not "not connected": nothing is said of a key until the answer is here.
        loading ? <EmptyState busy title="Loading agents" detail="Reading this organization's Grok Build agents." /> : null
      ) : !connected ? (
        <EmptyState
          title={needsAttention ? "The key no longer works" : "Grok Build is not connected"}
          detail={
            needsAttention
              ? "Replace the organization's Grok Build key to start agents here."
              : "Each agent works on one task on its own Ubuntu, Windows or macOS VM. Connect a Grok Build key to start one."
          }
          action={
            <Button
              label={needsAttention ? "Fix the key" : "Connect Grok Build"}
              onPress={openProvider}
              testID="grok-build-list-provider-btn"
            />
          }
        />
      ) : (
        <>
          <View style={styles.actions}>
            <Button
              label="New agent"
              onPress={() => router.push({ pathname: "/cloud/grok-build-new", params: { orgId } })}
              testID="grok-build-list-launch-btn"
            />
            <Button label="API key" kind="secondary" onPress={openProvider} testID="grok-build-list-provider-btn" />
          </View>
          {agents.length === 0 ? (
            error ? null : <EmptyState title="No agents yet" detail="Each works on one task on its own Ubuntu, Windows or macOS VM, billed by Grok Build." />
          ) : (
            <Card>
              {agents.map((agent, index) => {
                const branch = agent.pushedBranch || agent.branch;
                return (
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
                    <Text style={[styles.agentTitle, { color: palette.ink }]} numberOfLines={2}>
                      {agent.name || grokBuildRepoShortName(agent.repository)}
                    </Text>
                    <GrokBuildStatusWord status={agent.status} />
                    <Text style={[styles.meta, { color: palette.muted }]} numberOfLines={2}>
                      {[grokBuildPlatformLabel(agent.platform), grokBuildRepoShortName(agent.repository), branch].filter(Boolean).join(" · ")}
                    </Text>
                  </Pressable>
                );
              })}
            </Card>
          )}
        </>
      )}
    </Screen>
  );
}

const styles = StyleSheet.create({
  orgRow: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  orgChip: { minHeight: 38, justifyContent: "center", borderRadius: 10, paddingHorizontal: 12, paddingVertical: 8, maxWidth: "100%" },
  orgText: { ...typography.body, fontWeight: "500" },
  actions: { gap: 8 },
  agentRow: { minHeight: 56, paddingHorizontal: 14, paddingVertical: 12, gap: 3 },
  agentTitle: { fontSize: 16, lineHeight: 21, fontWeight: "600" },
  meta: { ...typography.support },
});
