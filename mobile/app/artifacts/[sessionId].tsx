import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { Stack, useLocalSearchParams, useRouter } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import {
  ChevronLeft,
  ChevronRight,
  Code2,
  FileSpreadsheet,
  FileText,
  FolderGit2,
  Image as ImageIcon,
  LayoutTemplate,
  Search,
  ShieldCheck,
  Sparkles,
  Users,
  X,
} from "lucide-react-native";
import type {
  ArtifactSummary,
  DeviceScope,
  TeamArtifactContent,
  TeamArtifactSummary,
} from "@mobile/data/host-api";
import {
  buildTemplateStartSessionPrompt,
  DRIVER_REQUIRED_MESSAGE,
  useArtifacts,
  type ArtifactTabScope,
} from "@mobile/data/use-artifacts-customizations";
import { useApp } from "@mobile/state/AppProvider";
import { hostDisplayName } from "@mobile/store/host-name";
import { GlassIconButton } from "@mobile/ui/glass";
import { Notice } from "@mobile/ui/Notice";
import { Button, Card, EmptyState } from "@mobile/ui/primitives";
import { withTextSizePage } from "@mobile/ui/text-size";
import { useTheme } from "@mobile/ui/theme";
import { ArtifactPreviewCard } from "@mobile/components/host-admin/ArtifactPreviewCard";
import {
  artifactKindMeta,
  formatBytes,
  formatRelativeTimeAgo,
  hostAdminTone,
} from "@mobile/components/host-admin/format";

function ArtifactsBrowserScreen() {
  const router = useRouter();
  const params = useLocalSearchParams<{
    sessionId?: string;
    title?: string;
    orgId?: string;
    scope?: string;
  }>();
  const app = useApp();
  const { palette } = useTheme();
  const insets = useSafeAreaInsets();

  const sessionId = typeof params.sessionId === "string" ? params.sessionId : "";
  const sessionTitle = typeof params.title === "string" && params.title.trim() ? params.title.trim() : null;
  const connected = app.connectionStage === "connected" && Boolean(app.activeHost);
  const hostName = app.activeHost ? hostDisplayName(app.activeHost) : "Connected machine";

  const [deviceScope, setDeviceScope] = useState<DeviceScope | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [startingTemplateId, setStartingTemplateId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  const artifacts = useArtifacts({
    api: connected ? app.api : null,
    sessionId: sessionId || null,
    orgId: typeof params.orgId === "string" ? params.orgId : undefined,
    includeTemplates: true,
    autoLoad: connected,
  });

  useEffect(() => {
    if (params.scope === "team" || params.scope === "local") {
      artifacts.setScope(params.scope);
    }
  }, [params.scope]);

  useEffect(() => {
    if (!connected || typeof app.api.deviceScope !== "function") {
      setDeviceScope(null);
      return;
    }
    let active = true;
    void app.api
      .deviceScope()
      .then((scope) => {
        if (active) setDeviceScope(scope);
      })
      .catch(() => {
        if (active) setDeviceScope(null);
      });
    return () => {
      active = false;
    };
  }, [app.api, connected]);

  const canDrive = deviceScope === "driver";

  // Auto-select the first artifact in the active scope when nothing is selected yet.
  useEffect(() => {
    if (!artifacts.supported || artifacts.loading || artifacts.loadingContent) return;
    if (artifacts.scope === "local") {
      if (!artifacts.selectedLocal && artifacts.localArtifacts.length > 0) {
        void artifacts.selectLocalArtifact(artifacts.localArtifacts[0]!.slug);
      }
    } else if (!artifacts.selectedTeam && artifacts.teamArtifacts.length > 0) {
      void artifacts.selectTeamArtifact(artifacts.teamArtifacts[0]!.id);
    }
  }, [
    artifacts.loading,
    artifacts.loadingContent,
    artifacts.localArtifacts,
    artifacts.scope,
    artifacts.selectLocalArtifact,
    artifacts.selectTeamArtifact,
    artifacts.selectedLocal,
    artifacts.selectedTeam,
    artifacts.supported,
    artifacts.teamArtifacts,
  ]);

  const normalizedQuery = query.trim().toLowerCase();

  const filteredLocal = useMemo(() => {
    if (!normalizedQuery) return artifacts.localArtifacts;
    return artifacts.localArtifacts.filter((item) =>
      `${item.title} ${item.slug} ${item.kind}`.toLowerCase().includes(normalizedQuery),
    );
  }, [artifacts.localArtifacts, normalizedQuery]);

  const filteredTeam = useMemo(() => {
    if (!normalizedQuery) return artifacts.teamArtifacts;
    return artifacts.teamArtifacts.filter((item) =>
      `${item.title} ${item.slug} ${item.kind} ${item.authorName ?? ""}`
        .toLowerCase()
        .includes(normalizedQuery),
    );
  }, [artifacts.teamArtifacts, normalizedQuery]);

  const teamTemplates = useMemo(
    () => artifacts.teamArtifacts.filter((item) => item.isTemplate),
    [artifacts.teamArtifacts],
  );

  const selectedLocalSummary = useMemo(
    () =>
      artifacts.selectedLocal
        ? artifacts.localArtifacts.find((item) => item.slug === artifacts.selectedLocal!.slug) ?? null
        : null,
    [artifacts.localArtifacts, artifacts.selectedLocal],
  );

  const selectedTeamSummary = useMemo(
    () =>
      artifacts.selectedTeam
        ? artifacts.teamArtifacts.find((item) => item.id === artifacts.selectedTeam!.id) ?? null
        : null,
    [artifacts.selectedTeam, artifacts.teamArtifacts],
  );

  const handleScopeChange = (next: ArtifactTabScope) => {
    artifacts.setScope(next);
    setActionError(null);
    if (next === "local" && artifacts.localArtifacts.length > 0 && !artifacts.selectedLocal) {
      void artifacts.selectLocalArtifact(artifacts.localArtifacts[0]!.slug);
    } else if (next === "team" && artifacts.teamArtifacts.length > 0 && !artifacts.selectedTeam) {
      void artifacts.selectTeamArtifact(artifacts.teamArtifacts[0]!.id);
    }
  };

  const handleRefresh = useCallback(async () => {
    setRefreshing(true);
    setActionError(null);
    try {
      await artifacts.refresh();
    } finally {
      setRefreshing(false);
    }
  }, [artifacts.refresh]);

  const navigateWithTemplate = useCallback(
    (content: TeamArtifactContent) => {
      const built = buildTemplateStartSessionPrompt(content);
      router.push({
        pathname: "/session/new",
        params: {
          templateId: content.id,
          templateSlug: content.slug,
          templateTitle: built.title,
          templateVersion: String(content.version),
          templatePrompt: built.prompt,
        },
      });
    },
    [router],
  );

  const handleStartFromTeamSummary = async (summary: TeamArtifactSummary) => {
    if (!canDrive) {
      setActionError(DRIVER_REQUIRED_MESSAGE);
      return;
    }
    setActionError(null);
    setStartingTemplateId(summary.id);
    try {
      const existing =
        artifacts.selectedTeam && artifacts.selectedTeam.id === summary.id
          ? artifacts.selectedTeam
          : await artifacts.selectTeamArtifact(summary.id);
      if (existing) {
        navigateWithTemplate(existing);
      } else {
        const fallback = buildTemplateStartSessionPrompt({
          title: summary.title,
          slug: summary.slug,
          version: summary.latestVersion,
          text: null,
          note: summary.versions[0]?.note ?? null,
        });
        router.push({
          pathname: "/session/new",
          params: {
            templateId: summary.id,
            templateSlug: summary.slug,
            templateTitle: fallback.title,
            templateVersion: String(summary.latestVersion),
            templatePrompt: fallback.prompt,
          },
        });
      }
    } finally {
      setStartingTemplateId(null);
    }
  };

  const handleStartFromTemplateContent = (content: TeamArtifactContent) => {
    if (!canDrive) {
      setActionError(DRIVER_REQUIRED_MESSAGE);
      return;
    }
    setActionError(null);
    navigateWithTemplate(content);
  };

  const activePreview =
    artifacts.scope === "local" ? artifacts.selectedLocal : artifacts.selectedTeam;
  const activeVersions =
    artifacts.scope === "local"
      ? selectedLocalSummary?.versions ?? []
      : selectedTeamSummary?.versions ?? [];

  const accentColors = hostAdminTone(palette, "accent");
  const featuredTemplate = teamTemplates[0] ?? null;

  const renderArtifactIcon = (kind: ArtifactSummary["kind"], color: string) => {
    switch (kind) {
      case "image":
        return <ImageIcon size={18} color={color} />;
      case "pdf":
        return <FileSpreadsheet size={18} color={color} />;
      case "html":
        return <Code2 size={18} color={color} />;
      case "markdown":
      case "text":
      default:
        return <FileText size={18} color={color} />;
    }
  };

  return (
    <View style={[styles.page, { backgroundColor: palette.page }]}>
      <Stack.Screen options={{ title: "Artifacts", headerShown: false }} />

      {/* Sticky Header */}
      <View
        style={[
          styles.header,
          {
            paddingTop: insets.top + 6,
            backgroundColor: palette.page,
            borderBottomColor: palette.border,
          },
        ]}
      >
        <View style={styles.headerTop}>
          <GlassIconButton
            label="Back to session"
            size={40}
            icon={<ChevronLeft size={22} color={palette.ink} strokeWidth={2.2} />}
            onPress={() => router.back()}
          />

          <View style={styles.flex}>
            <Text accessibilityRole="header" numberOfLines={1} style={[styles.title, { color: palette.ink }]}>
              Artifacts
            </Text>
            <View style={styles.subtitleRow}>
              <View
                style={[
                  styles.dot,
                  { backgroundColor: connected ? palette.success : palette.warning },
                ]}
              />
              <Text numberOfLines={1} style={[styles.subtitle, { color: palette.muted }]}>
                {sessionTitle ? `${sessionTitle} · ${hostName}` : hostName}
              </Text>
            </View>
          </View>

          <GlassIconButton
            testID="artifacts-search-toggle"
            label={searchOpen ? "Close search" : "Filter artifacts"}
            size={40}
            icon={
              searchOpen ? (
                <X size={18} color={palette.ink} />
              ) : (
                <Search size={18} color={palette.ink} />
              )
            }
            onPress={() => {
              setSearchOpen((prev) => {
                if (prev) setQuery("");
                return !prev;
              });
            }}
          />
        </View>

        {searchOpen ? (
          <View
            style={[
              styles.searchBar,
              { backgroundColor: palette.raised, borderColor: palette.border },
            ]}
          >
            <Search size={15} color={palette.muted} />
            <TextInput
              testID="artifacts-search-input"
              accessibilityLabel="Filter artifacts"
              value={query}
              onChangeText={setQuery}
              placeholder="Filter by name, slug, or type…"
              placeholderTextColor={palette.faint}
              autoCapitalize="none"
              style={[styles.searchInput, { color: palette.ink }]}
            />
          </View>
        ) : null}

        {/* Local vs Team Segmented Switcher */}
        <View
          accessibilityRole="tablist"
          accessibilityLabel="Artifact scope"
          style={[
            styles.segmented,
            { backgroundColor: palette.raised, borderColor: palette.border },
          ]}
        >
          <Pressable
            testID="artifacts-scope-local"
            accessibilityRole="tab"
            accessibilityState={{ selected: artifacts.scope === "local" }}
            onPress={() => handleScopeChange("local")}
            style={[
              styles.segmentTab,
              artifacts.scope === "local" && {
                backgroundColor: palette.card,
                borderColor: palette.border,
                borderWidth: StyleSheet.hairlineWidth,
              },
            ]}
          >
            <FolderGit2
              size={15}
              color={artifacts.scope === "local" ? palette.accent : palette.muted}
            />
            <Text
              style={[
                styles.segmentLabel,
                { color: artifacts.scope === "local" ? palette.ink : palette.muted },
              ]}
            >
              Local
            </Text>
            <View style={[styles.countPill, { backgroundColor: palette.raised }]}>
              <Text style={[styles.countText, { color: palette.muted }]}>
                {artifacts.localArtifacts.length}
              </Text>
            </View>
          </Pressable>

          <Pressable
            testID="artifacts-scope-team"
            accessibilityRole="tab"
            accessibilityState={{ selected: artifacts.scope === "team" }}
            onPress={() => handleScopeChange("team")}
            style={[
              styles.segmentTab,
              artifacts.scope === "team" && {
                backgroundColor: palette.card,
                borderColor: palette.border,
                borderWidth: StyleSheet.hairlineWidth,
              },
            ]}
          >
            <Users
              size={15}
              color={artifacts.scope === "team" ? palette.accent : palette.muted}
            />
            <Text
              style={[
                styles.segmentLabel,
                { color: artifacts.scope === "team" ? palette.ink : palette.muted },
              ]}
            >
              Team
            </Text>
            <View style={[styles.countPill, { backgroundColor: palette.selected }]}>
              <Text style={[styles.countText, { color: palette.muted }]}>
                {artifacts.teamArtifacts.length}
              </Text>
            </View>
          </Pressable>
        </View>
      </View>

      <ScrollView
        style={styles.flex}
        contentContainerStyle={[
          styles.content,
          { paddingBottom: Math.max(insets.bottom, 16) + 24 },
        ]}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={() => void handleRefresh()}
            tintColor={palette.accent}
          />
        }
      >
        {!connected ? (
          <Notice
            tone="warning"
            title="Machine disconnected"
            text="Connect to your computer to browse local and team artifacts."
          />
        ) : null}

        {connected && artifacts.unavailableMessage ? (
          <Notice tone="info" text={artifacts.unavailableMessage} />
        ) : null}

        {artifacts.error ? <Notice tone="danger" text={artifacts.error} /> : null}
        {actionError ? <Notice tone="danger" text={actionError} /> : null}

        {connected && artifacts.loading && artifacts.localArtifacts.length === 0 && artifacts.teamArtifacts.length === 0 ? (
          <EmptyState busy title="Loading artifacts…" detail="Reading local session and team artifacts." />
        ) : null}

        {/* Active Selected Preview */}
        {activePreview ? (
          <View style={styles.section}>
            <View style={styles.sectionHeader}>
              <Text style={[styles.sectionTitle, { color: palette.muted }]}>SELECTED PREVIEW</Text>
              <Text style={[styles.sectionMeta, { color: palette.faint }]}>
                {formatBytes(activePreview.sizeBytes)}
              </Text>
            </View>

            <ArtifactPreviewCard
              artifact={activePreview}
              versions={activeVersions}
              loadingVersion={artifacts.loadingContent}
              canDrive={canDrive}
              onSelectVersion={(version) => {
                if ("sessionId" in activePreview) {
                  void artifacts.selectLocalArtifact(activePreview.slug, version);
                } else {
                  void artifacts.selectTeamArtifact(activePreview.id, version);
                }
              }}
              onStartFromTemplate={handleStartFromTemplateContent}
            />
          </View>
        ) : null}

        {/* Local Artifacts List */}
        {artifacts.scope === "local" && artifacts.supported !== false ? (
          <View style={styles.section}>
            <View style={styles.sectionHeader}>
              <Text style={[styles.sectionTitle, { color: palette.muted }]}>
                SESSION LOCAL ARTIFACTS · {filteredLocal.length}
              </Text>
              <Text style={[styles.sectionMeta, { color: palette.faint }]}>All versions</Text>
            </View>

            {filteredLocal.length === 0 && !artifacts.loading ? (
              <EmptyState
                title="No local artifacts"
                detail={
                  normalizedQuery
                    ? "No artifacts match your filter."
                    : "Markdown specs, images, PDFs, and HTML prototypes saved by this session appear here."
                }
              />
            ) : (
              <Card>
                {filteredLocal.map((item, index) => {
                  const meta = artifactKindMeta(item.kind);
                  const colors = hostAdminTone(palette, meta.tone);
                  const selected = artifacts.selectedLocal?.slug === item.slug;
                  const latestVer =
                    item.versions.find((v) => v.version === item.latestVersion) ??
                    item.versions[0];
                  const ago = formatRelativeTimeAgo(item.updatedAt);

                  return (
                    <Pressable
                      key={item.id}
                      testID={`local-artifact-row-${item.slug}`}
                      accessibilityRole="button"
                      accessibilityState={{ selected }}
                      onPress={() => void artifacts.selectLocalArtifact(item.slug)}
                      style={({ pressed }) => [
                        styles.listRow,
                        index > 0 && {
                          borderTopWidth: StyleSheet.hairlineWidth,
                          borderTopColor: palette.border,
                        },
                        selected && { backgroundColor: palette.raised },
                        pressed && { backgroundColor: palette.selected },
                      ]}
                    >
                      <View
                        style={[
                          styles.rowIconBox,
                          { backgroundColor: colors.bg, borderColor: colors.border },
                        ]}
                      >
                        {renderArtifactIcon(item.kind, colors.fg)}
                      </View>

                      <View style={styles.flex}>
                        <View style={styles.rowTitleLine}>
                          <Text numberOfLines={1} style={[styles.rowTitle, { color: palette.ink }]}>
                            {latestVer?.filename || item.title}
                          </Text>
                          <View style={[styles.kindPill, { backgroundColor: colors.bg }]}>
                            <Text style={[styles.kindPillText, { color: colors.fg }]}>
                              {meta.label}
                            </Text>
                          </View>
                        </View>
                        <Text numberOfLines={1} style={[styles.rowSubtitle, { color: palette.muted }]}>
                          v{item.latestVersion} · {meta.viewerHint}
                          {latestVer ? ` · ${formatBytes(latestVer.sizeBytes)}` : ""}
                          {ago ? ` · ${ago}` : ""}
                        </Text>

                        {item.kind === "html" ? (
                          <View
                            style={[
                              styles.cspChip,
                              { backgroundColor: palette.raised, borderColor: palette.border },
                            ]}
                          >
                            <ShieldCheck size={12} color={palette.success} />
                            <Text style={[styles.cspChipText, { color: palette.muted }]}>
                              CSP locked · No host privileges
                            </Text>
                          </View>
                        ) : null}
                      </View>

                      <ChevronRight size={17} color={palette.faint} />
                    </Pressable>
                  );
                })}
              </Card>
            )}
          </View>
        ) : null}

        {/* Team Artifacts List */}
        {artifacts.scope === "team" && artifacts.supported !== false ? (
          <View style={styles.section}>
            <View style={styles.sectionHeader}>
              <Text style={[styles.sectionTitle, { color: palette.muted }]}>
                TEAM ARTIFACTS · {filteredTeam.length}
              </Text>
              <Text style={[styles.sectionMeta, { color: palette.accent }]}>
                {teamTemplates.length} {teamTemplates.length === 1 ? "template" : "templates"}
              </Text>
            </View>

            {!artifacts.teamAvailable ? (
              <Notice
                tone="info"
                text={
                  artifacts.teamReason ??
                  "Team artifacts are unavailable for this host right now."
                }
              />
            ) : filteredTeam.length === 0 && !artifacts.loading ? (
              <EmptyState
                title="No team artifacts yet"
                detail={
                  normalizedQuery
                    ? "No team artifacts match your filter."
                    : "Shared specs and reusable session templates published to your organization appear here."
                }
              />
            ) : (
              <Card>
                {filteredTeam.map((item, index) => {
                  const meta = artifactKindMeta(item.kind);
                  const colors = hostAdminTone(palette, item.isTemplate ? "accent" : meta.tone);
                  const selected = artifacts.selectedTeam?.id === item.id;
                  const latestVer =
                    item.versions.find((v) => v.version === item.latestVersion) ??
                    item.versions[0];
                  const ago = formatRelativeTimeAgo(item.updatedAt);

                  return (
                    <Pressable
                      key={item.id}
                      testID={`team-artifact-row-${item.id}`}
                      accessibilityRole="button"
                      accessibilityState={{ selected }}
                      onPress={() => void artifacts.selectTeamArtifact(item.id)}
                      style={({ pressed }) => [
                        styles.listRow,
                        index > 0 && {
                          borderTopWidth: StyleSheet.hairlineWidth,
                          borderTopColor: palette.border,
                        },
                        selected && { backgroundColor: palette.raised },
                        pressed && { backgroundColor: palette.selected },
                      ]}
                    >
                      <View
                        style={[
                          styles.rowIconBox,
                          { backgroundColor: colors.bg, borderColor: colors.border },
                        ]}
                      >
                        {item.isTemplate ? (
                          <LayoutTemplate size={18} color={colors.fg} />
                        ) : (
                          renderArtifactIcon(item.kind, colors.fg)
                        )}
                      </View>

                      <View style={styles.flex}>
                        <View style={styles.rowTitleLine}>
                          <Text numberOfLines={1} style={[styles.rowTitle, { color: palette.ink }]}>
                            {item.title}
                          </Text>
                          <View style={[styles.kindPill, { backgroundColor: colors.bg }]}>
                            <Text style={[styles.kindPillText, { color: colors.fg }]}>
                              {item.isTemplate ? `v${item.latestVersion} · Template` : meta.label}
                            </Text>
                          </View>
                        </View>
                        <Text numberOfLines={1} style={[styles.rowSubtitle, { color: palette.muted }]}>
                          v{item.latestVersion}
                          {item.authorName ? ` · ${item.authorName}` : ""}
                          {latestVer ? ` · ${formatBytes(latestVer.sizeBytes)}` : ""}
                          {ago ? ` · ${ago}` : ""}
                        </Text>
                        {item.kind === "html" ? (
                          <View
                            style={[
                              styles.cspChip,
                              { backgroundColor: palette.raised, borderColor: palette.border },
                            ]}
                          >
                            <ShieldCheck size={12} color={palette.success} />
                            <Text style={[styles.cspChipText, { color: palette.muted }]}>
                              CSP locked · No host privileges
                            </Text>
                          </View>
                        ) : null}
                      </View>

                      <ChevronRight size={17} color={palette.faint} />
                    </Pressable>
                  );
                })}
              </Card>
            )}
          </View>
        ) : null}

        {/* Featured Team Session Template CTA Card (41.01) */}
        {featuredTemplate && artifacts.supported !== false ? (
          <View style={styles.section} testID="team-template-cta-section">
            <View style={styles.sectionHeader}>
              <Text style={[styles.sectionTitle, { color: palette.muted }]}>TEAM TEMPLATES</Text>
              <Text style={[styles.sectionMeta, { color: palette.accent }]}>
                {teamTemplates.length} shared
              </Text>
            </View>

            <View
              style={[
                styles.templateCard,
                { backgroundColor: palette.card, borderColor: accentColors.border },
              ]}
            >
              <View style={styles.templateHeader}>
                <View
                  style={[
                    styles.templateIconBox,
                    { backgroundColor: accentColors.bg, borderColor: accentColors.border },
                  ]}
                >
                  <LayoutTemplate size={20} color={accentColors.fg} />
                </View>
                <View style={styles.flex}>
                  <View style={styles.rowTitleLine}>
                    <Text style={[styles.templateTitle, { color: palette.ink }]}>
                      {featuredTemplate.title}
                    </Text>
                    <View style={[styles.kindPill, { backgroundColor: accentColors.bg }]}>
                      <Text style={[styles.kindPillText, { color: accentColors.fg }]}>
                        v{featuredTemplate.latestVersion} · Team
                      </Text>
                    </View>
                  </View>
                  <Text style={[styles.templateDesc, { color: palette.muted }]}>
                    {featuredTemplate.versions[0]?.note ||
                      "Seeds a fresh session with this shared team template."}
                  </Text>
                </View>
              </View>

              <Button
                testID="start-session-from-template-button"
                label={
                  startingTemplateId === featuredTemplate.id
                    ? "Opening template…"
                    : "Start session from Team Template"
                }
                disabled={!canDrive || startingTemplateId !== null}
                icon={(color) => <Sparkles size={16} color={color} />}
                onPress={() => void handleStartFromTeamSummary(featuredTemplate)}
              />

              {!canDrive ? (
                <Text style={[styles.viewerHint, { color: palette.muted }]}>
                  Driver permission is required to start sessions from team templates.
                </Text>
              ) : null}
            </View>
          </View>
        ) : null}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  page: { flex: 1 },
  flex: { flex: 1, minWidth: 0 },
  header: {
    paddingHorizontal: 16,
    paddingBottom: 12,
    gap: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  headerTop: { flexDirection: "row", alignItems: "center", gap: 10 },
  title: { fontSize: 18, fontWeight: "700", letterSpacing: -0.3 },
  subtitleRow: { flexDirection: "row", alignItems: "center", gap: 6, marginTop: 2 },
  dot: { width: 7, height: 7, borderRadius: 4 },
  subtitle: { fontSize: 12.5, flex: 1 },
  searchBar: {
    minHeight: 40,
    paddingHorizontal: 12,
    borderRadius: 11,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  searchInput: { flex: 1, fontSize: 14, paddingVertical: 8 },
  segmented: {
    padding: 4,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    gap: 4,
  },
  segmentTab: {
    flex: 1,
    minHeight: 38,
    paddingHorizontal: 10,
    borderRadius: 9,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
  },
  segmentLabel: { fontSize: 13.5, fontWeight: "600" },
  countPill: { paddingHorizontal: 6, paddingVertical: 1, borderRadius: 999 },
  countText: { fontSize: 11.5, fontWeight: "600", fontVariant: ["tabular-nums"] },
  content: { padding: 16, gap: 16 },
  section: { gap: 8 },
  sectionHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 4,
  },
  sectionTitle: { fontSize: 12, fontWeight: "600", letterSpacing: 0.7 },
  sectionMeta: { fontSize: 12, fontWeight: "500", fontVariant: ["tabular-nums"] },
  listRow: {
    paddingHorizontal: 14,
    paddingVertical: 13,
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
  },
  rowIconBox: {
    width: 42,
    height: 42,
    borderRadius: 11,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  rowTitleLine: { flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" },
  rowTitle: { fontSize: 14.5, fontWeight: "600", flexShrink: 1 },
  rowSubtitle: { fontSize: 12.5, marginTop: 2, fontVariant: ["tabular-nums"] },
  kindPill: { paddingHorizontal: 7, paddingVertical: 2, borderRadius: 999 },
  kindPillText: { fontSize: 11, fontWeight: "600" },
  cspChip: {
    alignSelf: "flex-start",
    marginTop: 6,
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 7,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
  },
  cspChipText: { fontSize: 11, fontWeight: "500" },
  templateCard: {
    borderRadius: 16,
    borderWidth: 1,
    padding: 14,
    gap: 12,
  },
  templateHeader: { flexDirection: "row", alignItems: "flex-start", gap: 12 },
  templateIconBox: {
    width: 40,
    height: 40,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  templateTitle: { fontSize: 15, fontWeight: "600" },
  templateDesc: { fontSize: 13, lineHeight: 19, marginTop: 4 },
  viewerHint: { fontSize: 12, textAlign: "center" },
});

export default withTextSizePage(ArtifactsBrowserScreen);
