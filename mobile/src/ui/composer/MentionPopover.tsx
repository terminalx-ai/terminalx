import { Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { AtSign, Bookmark, Bot, FileText, Slash, Terminal, X } from "lucide-react-native";
import type {
  HostSnippet,
  SessionFileHit,
  SessionSlashCommand,
  SessionSubagent,
} from "@mobile/data/host-api";
import { extractSnippetVariables, type ComposerTrigger } from "@mobile/data/use-composer-extras";
import { useTheme } from "@mobile/ui/theme";

export interface MentionPopoverProps {
  trigger: ComposerTrigger | null;
  files: readonly SessionFileHit[];
  subagents: readonly SessionSubagent[];
  commands: readonly SessionSlashCommand[];
  snippets: readonly HostSnippet[];
  loadingFiles: boolean;
  loadingCommands: boolean;
  error?: string | null;
  onSelectFile(hit: SessionFileHit): void;
  onSelectSubagent(agent: SessionSubagent): void;
  onSelectCommand(cmd: SessionSlashCommand): void;
  onSelectSnippet(snippet: HostSnippet): void;
  onDismiss(): void;
}

/**
 * Floating `@` mention & `/` slash-command autocomplete popover above the composer (PRO-630 `30.01`).
 */
export function MentionPopover({
  trigger,
  files,
  subagents,
  commands,
  snippets,
  loadingFiles,
  loadingCommands,
  error = null,
  onSelectFile,
  onSelectSubagent,
  onSelectCommand,
  onSelectSnippet,
  onDismiss,
}: MentionPopoverProps) {
  const { palette } = useTheme();
  if (!trigger) return null;

  const isMention = trigger.kind === "mention";
  const loading = isMention ? (loadingFiles && files.length === 0 && subagents.length === 0) : (loadingCommands && commands.length === 0 && snippets.length === 0);
  const hasItems = isMention
    ? files.length > 0 || subagents.length > 0
    : commands.length > 0 || snippets.length > 0;

  return (
    <View
      testID="mention-popover"
      accessibilityRole="menu"
      accessibilityLabel={isMention ? "Mentions autocomplete" : "Slash commands autocomplete"}
      style={[styles.card, { backgroundColor: palette.card, borderColor: palette.border }]}
    >
      <View style={[styles.header, { borderBottomColor: palette.border }]}>
        <View style={styles.headerTitleRow}>
          {isMention ? <AtSign size={14} color={palette.accent} /> : <Slash size={14} color={palette.accent} />}
          <Text style={[styles.headerTitle, { color: palette.ink }]}>
            {isMention ? "@ Mentions" : "Slash Commands & Snippets"}
          </Text>
          {trigger.query ? (
            <View style={[styles.queryBadge, { backgroundColor: palette.raised }]}>
              <Text numberOfLines={1} style={[styles.queryText, { color: palette.muted }]}>
                {isMention ? `@${trigger.query}` : `/${trigger.query}`}
              </Text>
            </View>
          ) : null}
        </View>
        <Pressable accessibilityRole="button" accessibilityLabel="Dismiss suggestions" hitSlop={8} onPress={onDismiss}>
          <X size={15} color={palette.muted} />
        </Pressable>
      </View>

      {error ? (
        <Text accessibilityRole="alert" style={[styles.statusText, { color: palette.danger }]}>{error}</Text>
      ) : null}

      {loading ? (
        <Text style={[styles.statusText, { color: palette.muted }]}>
          {isMention ? "Searching worktree files and agents…" : "Loading commands…"}
        </Text>
      ) : !hasItems ? (
        <Text style={[styles.statusText, { color: palette.muted }]}>
          {isMention ? "No matching files or agents." : "No matching commands or snippets."}
        </Text>
      ) : (
        <ScrollView keyboardShouldPersistTaps="always" style={styles.list}>
          {isMention ? (
            <>
              {subagents.map((agent) => (
                <Pressable
                  key={`agent:${agent.name}`}
                  accessibilityRole="menuitem"
                  accessibilityLabel={`Mention agent ${agent.name}`}
                  onPress={() => onSelectSubagent(agent)}
                  style={({ pressed }) => [styles.row, { backgroundColor: pressed ? palette.selected : "transparent", borderBottomColor: palette.border }]}
                >
                  <Bot size={15} color={palette.accent} />
                  <View style={styles.rowText}>
                    <Text numberOfLines={1} style={[styles.rowTitle, { color: palette.ink }]}>
                      @agent-{agent.name}
                    </Text>
                    {agent.description ? (
                      <Text numberOfLines={1} style={[styles.rowSub, { color: palette.muted }]}>
                        {agent.description}
                      </Text>
                    ) : null}
                  </View>
                  <View style={[styles.kindPill, { backgroundColor: `${palette.accent}1f` }]}>
                    <Text style={[styles.kindText, { color: palette.accent }]}>Agent</Text>
                  </View>
                </Pressable>
              ))}
              {files.map((hit) => (
                <Pressable
                  key={`file:${hit.path}`}
                  accessibilityRole="menuitem"
                  accessibilityLabel={`Mention file ${hit.path}`}
                  onPress={() => onSelectFile(hit)}
                  style={({ pressed }) => [styles.row, { backgroundColor: pressed ? palette.selected : "transparent", borderBottomColor: palette.border }]}
                >
                  <FileText size={15} color={palette.muted} />
                  <View style={styles.rowText}>
                    <Text numberOfLines={1} style={[styles.rowTitle, { color: palette.ink }]}>{hit.name}</Text>
                    <Text numberOfLines={1} style={[styles.rowSub, { color: palette.faint }]}>{hit.path}</Text>
                  </View>
                  <View style={[styles.kindPill, { backgroundColor: palette.raised }]}>
                    <Text style={[styles.kindText, { color: palette.muted }]}>File</Text>
                  </View>
                </Pressable>
              ))}
            </>
          ) : (
            <>
              {commands.map((cmd) => (
                <Pressable
                  key={`cmd:${cmd.name}:${cmd.source}`}
                  accessibilityRole="menuitem"
                  accessibilityLabel={`Insert slash command /${cmd.name}`}
                  onPress={() => onSelectCommand(cmd)}
                  style={({ pressed }) => [styles.row, { backgroundColor: pressed ? palette.selected : "transparent", borderBottomColor: palette.border }]}
                >
                  <Terminal size={15} color={palette.accent} />
                  <View style={styles.rowText}>
                    <Text numberOfLines={1} style={[styles.rowTitle, { color: palette.ink }]}>
                      /{cmd.name}
                      {cmd.argumentHint ? ` ${cmd.argumentHint}` : ""}
                    </Text>
                    {cmd.description ? (
                      <Text numberOfLines={1} style={[styles.rowSub, { color: palette.muted }]}>{cmd.description}</Text>
                    ) : null}
                  </View>
                  <View style={[styles.kindPill, { backgroundColor: palette.raised }]}>
                    <Text style={[styles.kindText, { color: palette.muted }]}>{cmd.source}</Text>
                  </View>
                </Pressable>
              ))}
              {snippets.map((snippet) => {
                const vars = extractSnippetVariables(snippet.body);
                return (
                  <Pressable
                    key={`snip:${snippet.id}`}
                    accessibilityRole="menuitem"
                    accessibilityLabel={`Insert snippet ${snippet.name}`}
                    onPress={() => onSelectSnippet(snippet)}
                    style={({ pressed }) => [styles.row, { backgroundColor: pressed ? palette.selected : "transparent", borderBottomColor: palette.border }]}
                  >
                    <Bookmark size={15} color={palette.info} />
                    <View style={styles.rowText}>
                      <Text numberOfLines={1} style={[styles.rowTitle, { color: palette.ink }]}>{snippet.name}</Text>
                      <Text numberOfLines={1} style={[styles.rowSub, { color: palette.muted }]}>
                        ;{snippet.keyword} · {snippet.body}
                      </Text>
                    </View>
                    <View style={[styles.kindPill, { backgroundColor: `${palette.info}1c` }]}>
                      <Text style={[styles.kindText, { color: palette.info }]}>
                        {vars.length > 0 ? `${vars.length} ${vars.length === 1 ? "var" : "vars"}` : "Snippet"}
                      </Text>
                    </View>
                  </Pressable>
                );
              })}
            </>
          )}
        </ScrollView>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  card: { borderRadius: 16, borderWidth: StyleSheet.hairlineWidth, overflow: "hidden", maxHeight: 240 },
  header: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingHorizontal: 12, paddingVertical: 8, borderBottomWidth: StyleSheet.hairlineWidth },
  headerTitleRow: { flexDirection: "row", alignItems: "center", gap: 6, flex: 1 },
  headerTitle: { fontSize: 12, fontWeight: "600" },
  queryBadge: { borderRadius: 8, paddingHorizontal: 6, paddingVertical: 2, maxWidth: 140 },
  queryText: { fontSize: 11, fontWeight: "500" },
  statusText: { fontSize: 13, paddingHorizontal: 12, paddingVertical: 12 },
  list: { maxHeight: 196 },
  row: { flexDirection: "row", alignItems: "center", gap: 10, minHeight: 44, paddingHorizontal: 12, paddingVertical: 8, borderBottomWidth: StyleSheet.hairlineWidth },
  rowText: { flex: 1, gap: 1 },
  rowTitle: { fontSize: 14, fontWeight: "500" },
  rowSub: { fontSize: 12 },
  kindPill: { paddingHorizontal: 7, paddingVertical: 2, borderRadius: 7 },
  kindText: { fontSize: 11, fontWeight: "600" },
});
