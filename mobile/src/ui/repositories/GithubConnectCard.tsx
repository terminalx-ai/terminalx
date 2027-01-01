import { typography } from "@mobile/ui/typography";
import type { ReactNode } from "react";
import { StyleSheet, Text, View } from "react-native";
import { GitFork } from "lucide-react-native";
import { WORDS } from "@mobile/cloud/github";
import type { GithubConnect, useGithubConnect } from "@mobile/cloud/useGithubConnect";
import { clockText, useRemaining } from "../countdown";
import { Notice } from "../Notice";
import { Button, Card } from "../primitives";
import { Spinner } from "../Spinner";
import { useTheme } from "../theme";
import { Help } from "./parts";

type Connect = ReturnType<typeof useGithubConnect>;

/** Connect GitHub (25.11), and what it becomes while the browser has the attempt: waiting, then checking. */
export function GithubConnectCard({ connect }: { connect: Connect }) {
  const { palette } = useTheme();
  const state = connect.state;
  const head = (mark: ReactNode, title: string, detail?: string) => <View style={styles.head}>
    {mark}
    <View style={styles.grow}>
      <Text style={[styles.title, { color: palette.ink }]}>{title}</Text>
      {detail ? <Text style={[styles.detail, { color: palette.muted }]}>{detail}</Text> : null}
    </View>
  </View>;
  if (state.phase === "waiting") return <WaitingCard connect={connect} state={state} head={head} />;
  if (state.phase === "checking") {
    return <Card testID="github-checking"><View style={styles.pad}>
      {head(<Spinner size={20} color={palette.accent} />, "Checking the connection…")}
      <Text style={[styles.text, { color: palette.muted }]}>{WORDS.checking}</Text>
    </View></Card>;
  }
  const starting = state.phase === "starting";
  return <Card testID="github-connect"><View style={styles.pad}>
    {head(<View style={[styles.mark, { backgroundColor: palette.raised, borderColor: palette.border }]}><GitFork size={20} color={palette.ink} /></View>, "Connect GitHub", WORDS.connectDetail)}
    <Text style={[styles.text, { color: palette.muted }]}>{WORDS.connectHow}</Text>
    <Button testID="connect-github" label="Connect GitHub" disabled={starting} accessibilityState={{ disabled: starting, busy: starting }} onPress={connect.connect} />
    <Button testID="connect-installed" label={WORDS.existing} kind="secondary" disabled={starting} onPress={connect.connectExisting} />
    <Text style={[styles.detail, { color: palette.muted }]}>{WORDS.existingHelp}</Text>
  </View></Card>;
}

function WaitingCard({ connect, state, head }: { connect: Connect; state: Extract<GithubConnect, { phase: "waiting" }>; head(mark: ReactNode, title: string): ReactNode }) {
  const { palette } = useTheme();
  // The attempt's end is the server's: counted on the server's clock.
  const left = useRemaining(state.expiresAt, connect.now);
  const busy = state.browser || !!state.canceling;
  return <>
    <Card testID="github-waiting"><View style={styles.pad}>
      {head(<Spinner size={20} color={palette.accent} />, "Waiting for GitHub")}
      <Text style={[styles.text, { color: palette.muted }]}>{state.existing ? WORDS.waitingExisting : WORDS.waiting}</Text>
      {!state.existing && state.canResume && !state.browser && <>
        <Button testID="connect-installed" label={WORDS.existing} kind="secondary" disabled={busy} onPress={connect.connectExisting} />
        <Help>{WORDS.existingHelp}</Help>
      </>}
      <Text testID="github-ends" style={[styles.detail, styles.number, { color: palette.faint }]}>{`This attempt ends in ${clockText(left)}.`}</Text>
      <View style={styles.pair}>
        <Button testID="open-github-again" label="Open GitHub again" kind="secondary" style={styles.grow} disabled={busy} onPress={connect.reopen} />
        <Button testID="cancel-connect" label="Cancel" kind="secondary" disabled={!!state.canceling} onPress={connect.cancel} />
      </View>
    </View></Card>
    {state.problem ? <Notice testID="github-cancel-problem" tone="danger" text={state.problem} /> : null}
  </>;
}

const styles = StyleSheet.create({
  grow: { flex: 1, minWidth: 0 },
  detail: { ...typography.support },
  pad: { padding: 14, gap: 12 },
  head: { flexDirection: "row", alignItems: "center", gap: 12 },
  mark: { width: 40, height: 40, borderRadius: 12, borderWidth: StyleSheet.hairlineWidth, alignItems: "center", justifyContent: "center" },
  title: { fontSize: 16, lineHeight: 21, fontWeight: "600" },
  text: { ...typography.body },
  number: { fontVariant: ["tabular-nums"] },
  pair: { flexDirection: "row", gap: 8 },
});
