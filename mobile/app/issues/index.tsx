import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  FlatList,
  Platform,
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
  AlertCircle,
  CheckCircle2,
  ChevronLeft,
  Circle,
  CircleDot,
  FolderGit2,
  Layers,
  Lock,
  Plus,
  RefreshCw,
  Search,
  ShieldOff,
  User,
  UserCheck,
  Users,
  X,
} from "lucide-react-native";
import type { DeviceScope, Issue, IssueProject, IssueProvider, NewSessionProject } from "@mobile/data/host-api";
import {
  ISSUES_PIPELINE_UNAVAILABLE_MESSAGE,
  JIRA_READ_ONLY_MESSAGE,
  useIssuesBrowser,
  type IssueClaimFilter,
  type WorkClaimCollision,
} from "@mobile/data/use-issues-pipeline";
import { useApp } from "@mobile/state/AppProvider";
import { hostDisplayName } from "@mobile/store/host-name";
import { GlassIconButton } from "@mobile/ui/glass";
import { paletteTint } from "@mobile/ui/lifecycle/tint";
import { Button, EmptyState } from "@mobile/ui/primitives";
import { AdaptiveSplitLayout } from "@mobile/components/stats-previews/AdaptiveSplitLayout";
import { FOLDABLE_SPLIT_MIN_WIDTH, MIN_SPLIT_HEIGHT } from "@mobile/ui/layout-breakpoints";
import { SplitDetailPlaceholder, useAppViewportLayout } from "@mobile/ui/split-pane-context";
import { useTheme } from "@mobile/ui/theme";
import {
  claimStateLabel,
  formatRelativeTime,
  initialsOf,
  normalizeProvider,
  priorityMeta,
  providerLabel,
  sanitizeHexColor,
  statusTone,
} from "@mobile/components/issues/issue-format";

const LazyIssueDetailView = lazy(() =>
  import("./[issueId]").then((m) => ({ default: m.IssueDetailView })),
);

const MONO = Platform.OS === "ios" ? "Menlo" : "monospace";

const PROVIDERS: readonly IssueProvider[] = ["github", "linear", "jira"];

type StateFilterKey = "open" | "all" | "closed";

const STATE_FILTERS: readonly { key: StateFilterKey; label: string }[] = [
  { key: "open", label: "Active" },
  { key: "all", label: "All" },
  { key: "closed", label: "Closed" },
];

const CLAIM_FILTERS: readonly { key: IssueClaimFilter; label: string }[] = [
  { key: "all", label: "All claims" },
  { key: "hide_claimed", label: "Hide claimed" },
  { key: "only_mine", label: "Only mine" },
];

interface IssueSetupState {
  title: string;
  detail: string;
}

function classifyIssueSetupError(
  error: string | null,
  provider: IssueProvider,
  hostLabel: string,
): IssueSetupState | null {
  if (!error) return null;
  const lower = error.toLowerCase();
  if (
    provider === "linear" &&
    (lower.includes("not connected") || lower.includes("api key") || lower.includes("not signed in"))
  ) {
    return {
      title: "Linear isn’t connected",
      detail: `Connect Linear in TerminalX Settings → Integrations on ${hostLabel}, then tap Retry.`,
    };
  }
  if (
    provider === "github" &&
    (lower.includes("requires projectid") ||
      lower.includes("no project") ||
      lower.includes("not a git") ||
      lower.includes("no github remote"))
  ) {
    return {
      title: "Select a GitHub project",
      detail: `Add or select a GitHub repository in TerminalX on ${hostLabel} to browse GitHub issues.`,
    };
  }
  if (
    provider === "github" &&
    (lower.includes("not signed in") || lower.includes("gh auth") || lower.includes("not logged into"))
  ) {
    return {
      title: "GitHub isn’t connected",
      detail: `Sign in to GitHub (gh auth login) or Settings → Integrations on ${hostLabel}, then tap Retry.`,
    };
  }
  if (
    provider === "jira" &&
    (lower.includes("jiraprojectkey") || lower.includes("not connected") || lower.includes("not configured"))
  ) {
    return {
      title: "Jira isn’t configured",
      detail: `Connect Jira and choose a Jira project key in TerminalX Settings → Integrations on ${hostLabel}.`,
    };
  }
  return null;
}

function pickDefaultProject(projects: readonly NewSessionProject[]): NewSessionProject | null {
  if (!projects.length) return null;
  return (
    projects.find((p) => p.lastUsed && p.git) ??
    projects.find((p) => p.lastUsed) ??
    projects.find((p) => p.git) ??
    projects[0] ??
    null
  );
}

export default function IssuesBrowserScreen() {
  const router = useRouter();
  const params = useLocalSearchParams<{
    provider?: string;
    projectId?: string;
    sessionId?: string;
    projectName?: string;
  }>();
  const app = useApp();
  const { palette } = useTheme();
  const insets = useSafeAreaInsets();

  const [provider, setProvider] = useState<IssueProvider>(() =>
    normalizeProvider(params.provider, "linear"),
  );
  const [searchInput, setSearchInput] = useState("");
  const [stateFilter, setStateFilter] = useState<StateFilterKey>("open");
  const [assignedToMe, setAssignedToMe] = useState(false);
  const [selectedLabel, setSelectedLabel] = useState<string | null>(null);
  const [claimFilter, setClaimFilter] = useState<IssueClaimFilter>("all");
  const [deviceScope, setDeviceScope] = useState<DeviceScope | null | undefined>(undefined);
  const [projects, setProjects] = useState<NewSessionProject[]>([]);
  const [selectedProjectId, setSelectedProjectId] = useState<string | undefined>(params.projectId);
  const [projectsLoaded, setProjectsLoaded] = useState<boolean>(Boolean(params.projectId || params.sessionId));
  const [jiraProjects, setJiraProjects] = useState<IssueProject[]>([]);
  const [jiraProjectKey, setJiraProjectKey] = useState<string>("");
  const [jiraProjectsLoaded, setJiraProjectsLoaded] = useState<boolean>(false);
  const [jiraProjectsError, setJiraProjectsError] = useState<string | null>(null);

  const linked = app.connectionStage === "connected" && Boolean(app.activeHost);

  useEffect(() => {
    if (!linked) {
      setDeviceScope(null);
      return;
    }
    let active = true;
    if (typeof app.api?.deviceScope === "function") {
      void app.api
        .deviceScope()
        .then((scope) => {
          if (active) setDeviceScope(scope);
        })
        .catch(() => {
          if (active) setDeviceScope(null);
        });
    }
    if (typeof app.api?.newSessionOptions === "function") {
      void app.api
        .newSessionOptions()
        .then((opts) => {
          if (!active) return;
          const list = opts?.projects ?? [];
          setProjects(list);
          setSelectedProjectId((prev) => {
            if (prev && list.some((p) => p.id === prev)) return prev;
            return prev ?? pickDefaultProject(list)?.id;
          });
          setProjectsLoaded(true);
        })
        .catch(() => {
          if (active) setProjectsLoaded(true);
        });
    } else {
      setProjectsLoaded(true);
    }
    return () => {
      active = false;
    };
  }, [app.api, linked, app.activeHost?.id]);

  useEffect(() => {
    if (!linked || provider !== "jira") return;
    let active = true;
    setJiraProjectsError(null);
    if (typeof app.api?.issuesProjects === "function") {
      void app.api
        .issuesProjects({ provider: "jira" })
        .then((res) => {
          if (!active) return;
          const list = res?.projects ?? [];
          setJiraProjects(list);
          setJiraProjectKey((prev) => {
            if (prev.trim()) return prev;
            return list[0]?.key || list[0]?.id || "";
          });
          setJiraProjectsLoaded(true);
        })
        .catch((cause: unknown) => {
          if (!active) return;
          setJiraProjectsError(cause instanceof Error ? cause.message : "Jira is not connected.");
          setJiraProjectsLoaded(true);
        });
    } else {
      setJiraProjectsLoaded(true);
    }
    return () => {
      active = false;
    };
  }, [app.api, linked, provider, app.activeHost?.id]);

  // Clear label filter when switching tracker providers.
  const handleSelectProvider = (next: IssueProvider) => {
    setProvider(next);
    setSelectedLabel(null);
  };

  const activeLabels = useMemo(
    () => (selectedLabel ? [selectedLabel] : undefined),
    [selectedLabel],
  );

  const effectiveProjectId = selectedProjectId ?? params.projectId;
  const effectiveSessionId = params.sessionId ?? (!effectiveProjectId ? app.sessions?.[0]?.id : undefined);
  const selectedProject = useMemo(
    () => projects.find((p) => p.id === effectiveProjectId) ?? null,
    [effectiveProjectId, projects],
  );
  const effectiveProjectName = selectedProject?.name ?? params.projectName;
  const githubReady = provider !== "github" || Boolean(effectiveProjectId || effectiveSessionId) || projectsLoaded;
  const effectiveJiraKey = jiraProjectKey.trim().toUpperCase() || undefined;
  const jiraReady = provider !== "jira" || Boolean(effectiveJiraKey) || jiraProjectsLoaded;

  const browser = useIssuesBrowser(linked ? app.api : null, {
    provider,
    projectId: effectiveProjectId,
    sessionId: effectiveSessionId,
    jiraProjectKey: provider === "jira" ? effectiveJiraKey : undefined,
    state: stateFilter === "all" ? undefined : stateFilter,
    search: searchInput.trim() || undefined,
    assignedToMe: assignedToMe || undefined,
    labels: activeLabels,
    claimFilter,
    deviceScope,
    enabled: linked && githubReady && jiraReady && (provider !== "jira" || Boolean(effectiveJiraKey)),
  });

  // Auto-refresh issues if the phone just returned online.
  const wasOnlineRef = useRef(app.online ?? true);
  useEffect(() => {
    const isOnline = app.online ?? true;
    const wasOnline = wasOnlineRef.current;
    wasOnlineRef.current = isOnline;
    if (!wasOnline && isOnline && linked && githubReady) {
      void browser.refresh();
    }
  }, [app.online, browser.refresh, githubReady, linked]);

  const availableLabels = useMemo(() => {
    const map = new Map<string, string>();
    for (const item of browser.issues) {
      for (const lbl of item.labels) {
        if (lbl.name && !map.has(lbl.name)) {
          map.set(lbl.name, lbl.color);
        }
      }
    }
    return [...map.entries()].slice(0, 8).map(([name, color]) => ({ name, color }));
  }, [browser.issues]);

  const activeClaimsCount = useMemo(() => {
    let count = 0;
    for (const item of browser.filteredIssues) {
      const col = browser.collisionsFor(item);
      if (col.byOthers.length > 0 || col.byYou.length > 0) count += 1;
    }
    return count;
  }, [browser]);

  const hasActiveFilters = Boolean(
    searchInput.trim() || assignedToMe || selectedLabel || claimFilter !== "all" || stateFilter !== "open",
  );

  const clearFilters = () => {
    setSearchInput("");
    setStateFilter("open");
    setAssignedToMe(false);
    setSelectedLabel(null);
    setClaimFilter("all");
  };

  const hostLabel = app.activeHost ? hostDisplayName(app.activeHost) : "No computer";
  const subtitle = [effectiveProjectName || null, hostLabel].filter(Boolean).join(" · ");
  const effectiveError = browser.error ?? (provider === "jira" ? jiraProjectsError : null);
  const setupState = useMemo(
    () => classifyIssueSetupError(effectiveError, provider, hostLabel),
    [effectiveError, hostLabel, provider],
  );

  const accentSoft = paletteTint(palette.accent, "24") ?? palette.raised;
  const accentBorder = paletteTint(palette.accent, "58") ?? palette.border;
  const dangerSoft = paletteTint(palette.danger, "24") ?? palette.raised;
  const dangerBorder = paletteTint(palette.danger, "58") ?? palette.border;

  const [selectedIssue, setSelectedIssue] = useState<{
    issueId: string;
    provider: string;
    projectId?: string;
    sessionId?: string;
    projectName?: string;
  } | null>(null);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const layout = useAppViewportLayout({ sidebarCollapsed });
  const toggleSidebar = useCallback(() => setSidebarCollapsed((prev) => !prev), []);

  const openIssueDetail = (item: Issue) => {
    const target = {
      issueId: item.id,
      provider: normalizeProvider(item.provider, provider),
      ...(effectiveProjectId ? { projectId: effectiveProjectId } : {}),
      ...(effectiveSessionId ? { sessionId: effectiveSessionId } : {}),
      ...(effectiveProjectName ? { projectName: effectiveProjectName } : {}),
    };
    if (layout.isSplit) {
      setSelectedIssue(target);
      return;
    }
    router.push({
      pathname: "/issues/[issueId]",
      params: target,
    });
  };

  const openNewIssue = () => {
    router.push({
      pathname: "/issues/new",
      params: {
        provider,
        ...(provider === "jira" && effectiveJiraKey ? { jiraProjectKey: effectiveJiraKey } : {}),
        ...(effectiveProjectId ? { projectId: effectiveProjectId } : {}),
        ...(effectiveSessionId ? { sessionId: effectiveSessionId } : {}),
        ...(effectiveProjectName ? { projectName: effectiveProjectName } : {}),
      },
    });
  };

  const activeIssue = selectedIssue && browser.filteredIssues.some((i) => i.id === selectedIssue.issueId)
    ? selectedIssue
    : browser.filteredIssues[0]
      ? {
          issueId: browser.filteredIssues[0].id,
          provider: normalizeProvider(browser.filteredIssues[0].provider, provider),
          ...(effectiveProjectId ? { projectId: effectiveProjectId } : {}),
          ...(effectiveSessionId ? { sessionId: effectiveSessionId } : {}),
          ...(effectiveProjectName ? { projectName: effectiveProjectName } : {}),
        }
      : null;

  const masterList = (
    <View style={[styles.page, { backgroundColor: palette.page }]}>
      {layout.isSplit ? null : <Stack.Screen options={{ title: "Issues", headerShown: false }} />}

      {/* Top Header */}
      <View
        style={[
          styles.header,
          { paddingTop: insets.top + 6, backgroundColor: palette.page },
        ]}
      >
        <View style={styles.headerTopRow}>
          <GlassIconButton
            label="Back"
            size={40}
            icon={<ChevronLeft size={23} color={palette.ink} strokeWidth={2.2} />}
            onPress={() => router.back()}
          />
          <View style={styles.titleBlock}>
            <View style={styles.titleRow}>
              <Text accessibilityRole="header" style={[styles.title, { color: palette.ink }]}>
                Issues
              </Text>
              {browser.supported ? (
                <View style={[styles.countPill, { backgroundColor: palette.raised }]}>
                  <Text style={[styles.countText, { color: palette.muted }]}>
                    {browser.filteredIssues.length}
                  </Text>
                </View>
              ) : null}
            </View>
            <Text style={[styles.subtitle, { color: palette.muted }]} numberOfLines={1}>
              {subtitle}
            </Text>
          </View>

          <GlassIconButton
            label="Refresh issues"
            testID="refresh-issues-button"
            size={40}
            disabled={!linked || !browser.supported || browser.loading}
            icon={<RefreshCw size={17} color={palette.ink} strokeWidth={2} />}
            onPress={() => void browser.refresh()}
          />

          {browser.canWrite ? (
            <GlassIconButton
              label="New issue"
              testID="new-issue-button"
              size={40}
              prominent
              icon={<Plus size={20} color={palette.accentInk} strokeWidth={2.3} />}
              onPress={openNewIssue}
            />
          ) : null}
        </View>

        {/* Provider Switcher: GitHub / Linear / Jira */}
        <View
          accessibilityRole="tablist"
          testID="provider-switcher"
          style={[styles.providerBar, { backgroundColor: palette.raised }]}
        >
          {PROVIDERS.map((entry) => {
            const active = provider === entry;
            return (
              <Pressable
                key={entry}
                accessibilityRole="tab"
                accessibilityLabel={providerLabel(entry)}
                accessibilityState={{ selected: active }}
                testID={`provider-tab-${entry}`}
                onPress={() => handleSelectProvider(entry)}
                style={[
                  styles.providerTab,
                  active && {
                    backgroundColor: palette.card,
                    borderColor: palette.border,
                    borderWidth: StyleSheet.hairlineWidth,
                  },
                ]}
              >
                {entry === "github" ? (
                  <CircleDot
                    size={13}
                    color={active ? palette.accent : palette.muted}
                    strokeWidth={2}
                  />
                ) : entry === "linear" ? (
                  <Layers
                    size={13}
                    color={active ? palette.accent : palette.muted}
                    strokeWidth={2}
                  />
                ) : null}
                <Text
                  style={[
                    styles.providerTabLabel,
                    {
                      color: active ? palette.ink : palette.muted,
                      fontWeight: active ? "600" : "500",
                    },
                  ]}
                >
                  {providerLabel(entry)}
                </Text>
              </Pressable>
            );
          })}
        </View>

        {/* Jira Project Selector */}
        {linked && provider === "jira" ? (
          jiraProjects.length > 0 ? (
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              contentContainerStyle={styles.filterChips}
              testID="jira-project-switcher"
            >
              {jiraProjects.map((proj) => {
                const key = proj.key || proj.id;
                const selected = effectiveJiraKey === key.toUpperCase();
                return (
                  <Pressable
                    key={proj.id}
                    accessibilityRole="button"
                    accessibilityLabel={`Jira project ${proj.name}`}
                    accessibilityState={{ selected }}
                    testID={`jira-project-chip-${key}`}
                    onPress={() => setJiraProjectKey(key)}
                    style={[
                      styles.filterChip,
                      {
                        backgroundColor: selected ? accentSoft : palette.raised,
                        borderColor: selected ? accentBorder : palette.border,
                      },
                    ]}
                  >
                    <Text
                      style={[
                        styles.filterChipText,
                        {
                          color: selected ? palette.accent : palette.ink,
                          fontWeight: selected ? "600" : "500",
                        },
                      ]}
                    >
                      {`${key} · ${proj.name}`}
                    </Text>
                  </Pressable>
                );
              })}
            </ScrollView>
          ) : (
            <View
              style={[
                styles.searchRow,
                { backgroundColor: palette.raised, borderColor: palette.border },
              ]}
            >
              <Text style={[styles.filterChipText, { color: palette.muted }]}>Project</Text>
              <TextInput
                accessibilityLabel="Jira project key"
                testID="jira-project-key-input"
                value={jiraProjectKey}
                onChangeText={(text) => setJiraProjectKey(text.toUpperCase())}
                placeholder="Enter project key (e.g. ENG)"
                placeholderTextColor={palette.faint}
                autoCapitalize="characters"
                autoCorrect={false}
                style={[styles.searchInput, { color: palette.ink, fontFamily: MONO }]}
              />
            </View>
          )
        ) : null}

        {/* GitHub Project Switcher */}
        {browser.supported && provider === "github" && projects.length > 0 ? (
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={styles.filterChips}
            testID="github-project-switcher"
          >
            {projects.map((proj) => {
              const selected = proj.id === effectiveProjectId;
              return (
                <Pressable
                  key={proj.id}
                  accessibilityRole="button"
                  accessibilityLabel={`Project ${proj.name}`}
                  accessibilityState={{ selected }}
                  testID={`github-project-chip-${proj.id}`}
                  onPress={() => setSelectedProjectId(proj.id)}
                  style={[
                    styles.filterChip,
                    {
                      backgroundColor: selected ? accentSoft : palette.raised,
                      borderColor: selected ? accentBorder : palette.border,
                    },
                  ]}
                >
                  <FolderGit2
                    size={13}
                    color={selected ? palette.accent : palette.muted}
                    strokeWidth={2}
                  />
                  <Text
                    style={[
                      styles.filterChipText,
                      {
                        color: selected ? palette.accent : palette.ink,
                        fontWeight: selected ? "600" : "500",
                      },
                    ]}
                  >
                    {proj.name}
                  </Text>
                </Pressable>
              );
            })}
          </ScrollView>
        ) : null}

        {/* Search Bar */}
        {browser.supported ? (
          <View
            style={[
              styles.searchRow,
              { backgroundColor: palette.raised, borderColor: palette.border },
            ]}
          >
            <Search size={16} color={palette.muted} strokeWidth={2} />
            <TextInput
              accessibilityLabel="Search issues"
              testID="issues-search-input"
              value={searchInput}
              onChangeText={setSearchInput}
              placeholder="Search issues, #ID, label, assignee…"
              placeholderTextColor={palette.faint}
              returnKeyType="search"
              autoCapitalize="none"
              autoCorrect={false}
              style={[styles.searchInput, { color: palette.ink }]}
            />
            {searchInput.length > 0 ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Clear search"
                onPress={() => setSearchInput("")}
                hitSlop={8}
              >
                <X size={15} color={palette.muted} strokeWidth={2.2} />
              </Pressable>
            ) : null}
          </View>
        ) : null}

        {/* Filter Chips */}
        {browser.supported ? (
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={styles.filterChips}
          >
            {/* State Filter */}
            {STATE_FILTERS.map((entry) => {
              const selected = stateFilter === entry.key;
              return (
                <Pressable
                  key={entry.key}
                  accessibilityRole="button"
                  accessibilityLabel={`Filter status ${entry.label}`}
                  accessibilityState={{ selected }}
                  testID={`status-filter-${entry.key}`}
                  onPress={() => setStateFilter(entry.key)}
                  style={[
                    styles.filterChip,
                    {
                      backgroundColor: selected ? palette.ink : palette.raised,
                      borderColor: selected ? palette.ink : palette.border,
                    },
                  ]}
                >
                  <Text
                    style={[
                      styles.filterChipText,
                      {
                        color: selected ? palette.page : palette.ink,
                        fontWeight: selected ? "600" : "500",
                      },
                    ]}
                  >
                    {entry.label}
                  </Text>
                </Pressable>
              );
            })}

            {/* Assigned to me */}
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Assigned to me"
              accessibilityState={{ selected: assignedToMe }}
              testID="filter-assigned-to-me"
              onPress={() => setAssignedToMe((prev) => !prev)}
              style={[
                styles.filterChip,
                {
                  backgroundColor: assignedToMe ? accentSoft : palette.raised,
                  borderColor: assignedToMe ? accentBorder : palette.border,
                },
              ]}
            >
              <UserCheck
                size={13}
                color={assignedToMe ? palette.accent : palette.muted}
                strokeWidth={2}
              />
              <Text
                style={[
                  styles.filterChipText,
                  {
                    color: assignedToMe ? palette.accent : palette.ink,
                    fontWeight: assignedToMe ? "600" : "500",
                  },
                ]}
              >
                Assigned to me
              </Text>
            </Pressable>

            {/* Work-Claim Filters: All / Hide claimed / Only mine */}
            {CLAIM_FILTERS.map((entry) => {
              const selected = claimFilter === entry.key;
              return (
                <Pressable
                  key={entry.key}
                  accessibilityRole="button"
                  accessibilityLabel={entry.label}
                  accessibilityState={{ selected }}
                  testID={`claim-filter-${entry.key}`}
                  onPress={() => setClaimFilter(entry.key)}
                  style={[
                    styles.filterChip,
                    {
                      backgroundColor: selected ? accentSoft : palette.raised,
                      borderColor: selected ? accentBorder : palette.border,
                    },
                  ]}
                >
                  {entry.key === "hide_claimed" ? (
                    <ShieldOff
                      size={13}
                      color={selected ? palette.accent : palette.muted}
                      strokeWidth={2}
                    />
                  ) : entry.key === "only_mine" ? (
                    <User
                      size={13}
                      color={selected ? palette.accent : palette.muted}
                      strokeWidth={2}
                    />
                  ) : null}
                  <Text
                    style={[
                      styles.filterChipText,
                      {
                        color: selected ? palette.accent : palette.ink,
                        fontWeight: selected ? "600" : "500",
                      },
                    ]}
                  >
                    {entry.label}
                  </Text>
                </Pressable>
              );
            })}

            {/* Label Filter Chips */}
            {availableLabels.map((lbl) => {
              const selected = selectedLabel === lbl.name;
              const dotColor = sanitizeHexColor(lbl.color) ?? palette.info;
              return (
                <Pressable
                  key={lbl.name}
                  accessibilityRole="button"
                  accessibilityLabel={`Filter by label ${lbl.name}`}
                  accessibilityState={{ selected }}
                  testID={`label-filter-${lbl.name}`}
                  onPress={() =>
                    setSelectedLabel((prev) => (prev === lbl.name ? null : lbl.name))
                  }
                  style={[
                    styles.filterChip,
                    {
                      backgroundColor: selected ? accentSoft : palette.raised,
                      borderColor: selected ? accentBorder : palette.border,
                    },
                  ]}
                >
                  <View style={[styles.labelDot, { backgroundColor: dotColor }]} />
                  <Text
                    style={[
                      styles.filterChipText,
                      {
                        color: selected ? palette.accent : palette.ink,
                        fontWeight: selected ? "600" : "500",
                      },
                    ]}
                  >
                    {lbl.name}
                  </Text>
                </Pressable>
              );
            })}
          </ScrollView>
        ) : null}
      </View>

      {/* Main Content */}
      {!linked ? (
        <View style={styles.stateWrap}>
          <EmptyState
            title="Computer disconnected"
            detail="Reconnect to your paired computer to browse issues and active team work claims."
          />
          <Button label="Reconnect" onPress={() => app.retryConnection()} />
        </View>
      ) : browser.checking ? (
        <EmptyState
          busy
          title="Checking issues support"
          detail="Connecting to your computer's issue tracker integrations…"
        />
      ) : !browser.supported ? (
        <View style={styles.stateWrap} testID="issues-unsupported-state">
          <EmptyState
            title="Update TerminalX on your computer"
            detail={ISSUES_PIPELINE_UNAVAILABLE_MESSAGE}
          />
        </View>
      ) : (
        <FlatList
          data={browser.filteredIssues}
          keyExtractor={(item) => `${item.provider}:${item.id}`}
          contentContainerStyle={[
            styles.listContent,
            { paddingBottom: Math.max(insets.bottom, 16) + 24 },
          ]}
          refreshControl={
            <RefreshControl
              refreshing={browser.loading && browser.issues.length > 0}
              onRefresh={() => void browser.refresh()}
              tintColor={palette.accent}
            />
          }
          ListHeaderComponent={
            <View style={styles.listHeader}>
              {browser.readOnly ? (
                <View
                  testID="jira-readonly-banner"
                  style={[
                    styles.infoBanner,
                    { backgroundColor: palette.raised, borderColor: palette.border },
                  ]}
                >
                  <Lock size={14} color={palette.muted} strokeWidth={2} />
                  <Text style={[styles.infoBannerText, { color: palette.muted }]}>
                    {JIRA_READ_ONLY_MESSAGE}
                  </Text>
                </View>
              ) : null}

              {browser.error && !setupState ? (
                <View
                  accessibilityRole="alert"
                  testID="issues-error-banner"
                  style={[
                    styles.errorBanner,
                    { backgroundColor: dangerSoft, borderColor: dangerBorder },
                  ]}
                >
                  <Text style={[styles.errorBannerText, { color: palette.danger }]}>
                    {browser.error}
                  </Text>
                  <Button
                    label="Retry"
                    kind="secondary"
                    size="small"
                    onPress={() => void browser.refresh()}
                  />
                </View>
              ) : null}

              {browser.filteredIssues.length > 0 ? (
                <View style={styles.sectionHeader}>
                  <Text style={[styles.sectionLabel, { color: palette.muted }]}>
                    {providerLabel(provider).toUpperCase()}
                  </Text>
                  <Text style={[styles.sectionMeta, { color: palette.faint }]}>
                    {activeClaimsCount > 0
                      ? `${activeClaimsCount} active ${activeClaimsCount === 1 ? "claim" : "claims"}`
                      : `${browser.filteredIssues.length} ${browser.filteredIssues.length === 1 ? "issue" : "issues"}`}
                  </Text>
                </View>
              ) : null}
            </View>
          }
          renderItem={({ item, index }) => (
            <IssueRow
              issue={item}
              collision={browser.collisionsFor(item)}
              first={index === 0}
              last={index === browser.filteredIssues.length - 1}
              selected={layout.isSplit && activeIssue?.issueId === item.id}
              onPress={() => openIssueDetail(item)}
            />
          )}
          ListEmptyComponent={
            browser.loading ? (
              <EmptyState
                busy
                title={`Loading ${providerLabel(provider)} issues`}
                detail="Fetching open issues and team work claims…"
              />
            ) : setupState ? (
              <View style={styles.stateWrap} testID="issues-setup-state">
                <EmptyState title={setupState.title} detail={setupState.detail} />
                <Button label="Retry" kind="secondary" onPress={() => void browser.refresh()} />
              </View>
            ) : browser.error ? undefined : (
              <View style={styles.stateWrap} testID="issues-empty-state">
                <EmptyState
                  title={hasActiveFilters ? "No matching issues" : `No ${providerLabel(provider)} issues`}
                  detail={
                    hasActiveFilters
                      ? "Try clearing your search or claim filters."
                      : `No issues returned for ${providerLabel(provider)} right now.`
                  }
                />
                {hasActiveFilters ? (
                  <Button label="Clear filters" kind="secondary" onPress={clearFilters} />
                ) : null}
              </View>
            )
          }
        />
      )}
    </View>
  );

  if (!layout.isSplit) return masterList;

  return (
    <View style={[styles.page, { backgroundColor: palette.page }]}>
      <Stack.Screen options={{ title: "Issues", headerShown: false }} />
      <AdaptiveSplitLayout
        testID="issues-split-layout"
        options={{ splitMinWidth: FOLDABLE_SPLIT_MIN_WIDTH, minSplitHeight: MIN_SPLIT_HEIGHT }}
        sidebarCollapsed={sidebarCollapsed}
        onToggleSidebar={toggleSidebar}
        master={masterList}
        hasSelection={Boolean(activeIssue)}
        detail={
          activeIssue ? (
            <Suspense fallback={<SplitDetailPlaceholder title="Loading issue…" detail="Fetching issue details." />}>
              <LazyIssueDetailView
                key={`${activeIssue.provider}:${activeIssue.issueId}`}
                issueId={activeIssue.issueId}
                provider={activeIssue.provider}
                projectId={activeIssue.projectId}
                sessionId={activeIssue.sessionId}
                projectName={activeIssue.projectName}
                embedded
              />
            </Suspense>
          ) : null
        }
        emptyDetail={
          <SplitDetailPlaceholder
            title="Select an issue"
            detail="Choose an issue from the sidebar to inspect its description, comments, work claims, and pipeline."
            actionLabel={browser.canWrite ? "New issue" : undefined}
            onAction={browser.canWrite ? openNewIssue : undefined}
          />
        }
      />
    </View>
  );
}

function IssueRow({
  issue,
  collision,
  first,
  last,
  selected = false,
  onPress,
}: {
  issue: Issue;
  collision: WorkClaimCollision;
  first: boolean;
  last: boolean;
  selected?: boolean;
  onPress(): void;
}) {
  const { palette } = useTheme();
  const tone = statusTone(issue.stateType, issue.state);
  const toneColor =
    tone === "success"
      ? palette.success
      : tone === "info"
        ? palette.info
        : tone === "warning"
          ? palette.warning
          : palette.faint;

  const statusSoft = paletteTint(toneColor, "24") ?? palette.raised;
  const accentSoft = paletteTint(palette.accent, "24") ?? palette.raised;
  const accentBorder = paletteTint(palette.accent, "58") ?? palette.border;
  const warningSoft = paletteTint(palette.warning, "24") ?? palette.raised;
  const warningBorder = paletteTint(palette.warning, "58") ?? palette.border;

  const priority = priorityMeta(issue.priorityName);
  const priorityColor =
    priority?.tone === "warning"
      ? palette.warning
      : priority?.tone === "accent"
        ? palette.accent
        : priority?.tone === "info"
          ? palette.info
          : palette.muted;
  const prioritySoft = paletteTint(priorityColor, "24") ?? palette.raised;

  const otherClaim = collision.byOthers[0] ?? null;
  const ownClaim = collision.byYou[0] ?? null;
  const primaryAssignee = issue.assignee?.name ?? issue.assignees[0]?.name ?? null;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${issue.identifier}: ${issue.title}`}
      testID={`issue-row-${issue.identifier}`}
      onPress={onPress}
      style={({ pressed }) => [
        styles.row,
        {
          backgroundColor: selected ? palette.selected : palette.card,
          borderColor: selected ? palette.accent : palette.border,
          borderTopLeftRadius: first ? 16 : 0,
          borderTopRightRadius: first ? 16 : 0,
          borderBottomLeftRadius: last ? 16 : 0,
          borderBottomRightRadius: last ? 16 : 0,
          borderTopWidth: first ? StyleSheet.hairlineWidth : 0,
          borderBottomWidth: StyleSheet.hairlineWidth,
          borderLeftWidth: StyleSheet.hairlineWidth,
          borderRightWidth: StyleSheet.hairlineWidth,
          opacity: pressed ? 0.78 : 1,
        },
      ]}
    >
      <View style={styles.rowStatusIcon}>
        {tone === "success" ? (
          <CheckCircle2 size={18} color={palette.success} strokeWidth={2} />
        ) : tone === "info" ? (
          <CircleDot size={18} color={palette.info} strokeWidth={2} />
        ) : tone === "warning" ? (
          <AlertCircle size={18} color={palette.warning} strokeWidth={2} />
        ) : (
          <Circle size={18} color={palette.faint} strokeWidth={2} />
        )}
      </View>

      <View style={styles.rowBody}>
        <View style={styles.rowTopLine}>
          <View style={styles.rowTopLeft}>
            <Text style={[styles.identifier, { color: palette.muted }]}>{issue.identifier}</Text>
            {issue.state ? (
              <View style={[styles.stateChip, { backgroundColor: statusSoft }]}>
                <Text style={[styles.stateChipText, { color: toneColor }]} numberOfLines={1}>
                  {issue.state}
                </Text>
              </View>
            ) : null}
            {priority ? (
              <View style={[styles.stateChip, { backgroundColor: prioritySoft }]}>
                <Text style={[styles.stateChipText, { color: priorityColor }]} numberOfLines={1}>
                  {priority.label}
                </Text>
              </View>
            ) : null}
          </View>
          <Text style={[styles.timeText, { color: palette.faint }]}>
            {formatRelativeTime(issue.updatedAt)}
          </Text>
        </View>

        <Text style={[styles.issueTitle, { color: palette.ink }]} numberOfLines={3}>
          {issue.title}
        </Text>

        {/* Live Team Work Claim Badges */}
        {otherClaim || ownClaim ? (
          <View style={styles.claimsRow}>
            {ownClaim ? (
              <View
                testID={`claim-badge-you-${issue.identifier}`}
                style={[
                  styles.claimPill,
                  { backgroundColor: accentSoft, borderColor: accentBorder },
                ]}
              >
                <View style={[styles.claimDot, { backgroundColor: palette.accent }]} />
                <Text style={[styles.claimText, { color: palette.accent }]} numberOfLines={1}>
                  {`You · ${claimStateLabel(ownClaim.state)}`}
                </Text>
              </View>
            ) : null}
            {otherClaim ? (
              <View
                testID={`claim-badge-other-${issue.identifier}`}
                style={[
                  styles.claimPill,
                  { backgroundColor: warningSoft, borderColor: warningBorder },
                ]}
              >
                <Users size={11} color={palette.warning} strokeWidth={2.2} />
                <Text style={[styles.claimText, { color: palette.warning }]} numberOfLines={1}>
                  {`Claimed by ${otherClaim.personName || "Teammate"} · ${
                    otherClaim.deviceLabel || claimStateLabel(otherClaim.state)
                  }`}
                </Text>
              </View>
            ) : null}
          </View>
        ) : null}

        {/* Labels & Assignee */}
        {issue.labels.length > 0 || primaryAssignee ? (
          <View style={styles.metaFooter}>
            <View style={styles.labelsRow}>
              {issue.labels.slice(0, 4).map((lbl) => (
                <View
                  key={lbl.id ?? lbl.name}
                  style={[
                    styles.labelTag,
                    { backgroundColor: palette.raised, borderColor: palette.border },
                  ]}
                >
                  <Text style={[styles.labelTagText, { color: palette.muted }]} numberOfLines={1}>
                    {lbl.name}
                  </Text>
                </View>
              ))}
            </View>
            {primaryAssignee ? (
              <View
                accessibilityLabel={`Assigned to ${primaryAssignee}`}
                style={[styles.avatar, { backgroundColor: palette.selected }]}
              >
                <Text style={[styles.avatarText, { color: palette.ink }]}>
                  {initialsOf(primaryAssignee)}
                </Text>
              </View>
            ) : null}
          </View>
        ) : null}
      </View>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  page: {
    flex: 1,
  },
  header: {
    paddingHorizontal: 16,
    paddingBottom: 10,
    gap: 10,
  },
  headerTopRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  titleBlock: {
    flex: 1,
    minWidth: 0,
    paddingLeft: 2,
  },
  titleRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  title: {
    fontSize: 18,
    fontWeight: "700",
    letterSpacing: -0.4,
  },
  countPill: {
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: 6,
  },
  countText: {
    fontSize: 11.5,
    fontWeight: "600",
    fontVariant: ["tabular-nums"],
  },
  subtitle: {
    fontSize: 12.5,
    marginTop: 1,
  },
  providerBar: {
    flexDirection: "row",
    padding: 3,
    borderRadius: 12,
    gap: 4,
  },
  providerTab: {
    flex: 1,
    minHeight: 36,
    borderRadius: 9,
    paddingHorizontal: 6,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 5,
  },
  providerTabLabel: {
    fontSize: 13,
  },
  roBadge: {
    flexDirection: "row",
    alignItems: "center",
    gap: 2,
    paddingHorizontal: 5,
    paddingVertical: 1,
    borderRadius: 5,
    borderWidth: StyleSheet.hairlineWidth,
  },
  roBadgeText: {
    fontSize: 9.5,
    fontWeight: "700",
    letterSpacing: 0.3,
  },
  searchRow: {
    minHeight: 40,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  searchInput: {
    flex: 1,
    fontSize: 14.5,
    paddingVertical: 8,
  },
  filterChips: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingVertical: 2,
  },
  filterChip: {
    minHeight: 32,
    paddingHorizontal: 11,
    paddingVertical: 6,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
  },
  filterChipText: {
    fontSize: 12.5,
  },
  labelDot: {
    width: 7,
    height: 7,
    borderRadius: 3.5,
  },
  listContent: {
    paddingHorizontal: 16,
    paddingTop: 4,
  },
  listHeader: {
    gap: 10,
    marginBottom: 8,
  },
  infoBanner: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
  },
  infoBannerText: {
    flex: 1,
    fontSize: 12.5,
    lineHeight: 17,
  },
  errorBanner: {
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 12,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
  },
  errorBannerText: {
    flex: 1,
    fontSize: 13,
    lineHeight: 18,
  },
  sectionHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 4,
  },
  sectionLabel: {
    fontSize: 11.5,
    fontWeight: "600",
    letterSpacing: 0.7,
  },
  sectionMeta: {
    fontSize: 11.5,
    fontWeight: "500",
    fontVariant: ["tabular-nums"],
  },
  row: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 11,
    padding: 14,
  },
  rowStatusIcon: {
    marginTop: 2,
    width: 20,
    alignItems: "center",
  },
  rowBody: {
    flex: 1,
    minWidth: 0,
    gap: 6,
  },
  rowTopLine: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  rowTopLeft: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 6,
  },
  identifier: {
    fontFamily: MONO,
    fontSize: 12,
    fontWeight: "600",
  },
  stateChip: {
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 5,
  },
  stateChipText: {
    fontSize: 11,
    fontWeight: "600",
  },
  timeText: {
    fontSize: 12,
    fontVariant: ["tabular-nums"],
    flexShrink: 0,
  },
  issueTitle: {
    fontSize: 15.5,
    fontWeight: "600",
    lineHeight: 20,
    letterSpacing: -0.2,
  },
  claimsRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
    paddingTop: 2,
  },
  claimPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    maxWidth: "100%",
  },
  claimDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  claimText: {
    fontSize: 11.5,
    fontWeight: "600",
    flexShrink: 1,
  },
  metaFooter: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    paddingTop: 2,
  },
  labelsRow: {
    flex: 1,
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 5,
  },
  labelTag: {
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 6,
    borderWidth: StyleSheet.hairlineWidth,
  },
  labelTagText: {
    fontSize: 11,
    fontWeight: "500",
  },
  avatar: {
    width: 22,
    height: 22,
    borderRadius: 11,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  avatarText: {
    fontSize: 10,
    fontWeight: "600",
  },
  stateWrap: {
    alignItems: "center",
    gap: 10,
    paddingHorizontal: 20,
  },
});
