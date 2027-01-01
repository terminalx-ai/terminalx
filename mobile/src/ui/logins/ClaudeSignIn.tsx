import { typography } from "@mobile/ui/typography";
import { useCallback, useEffect, useRef, useState } from "react";
import { Alert, StyleSheet, Text, View } from "react-native";
import * as WebBrowser from "expo-web-browser";
import { ArrowUpRight, CircleCheck } from "lucide-react-native";
import type { ClaudeOAuthLogin, CloudApi, CloudCredential, CredentialConsent } from "@mobile/cloud/api";
import { CLAUDE_WORDS, claudeCompleteErrorText, claudeConnectedText, claudeStartText, refusalOf } from "@mobile/cloud/logins";
import { Notice } from "@mobile/ui/Notice";
import { Button } from "@mobile/ui/primitives";
import { Spinner } from "@mobile/ui/Spinner";
import { TextField, type TextFieldHandle } from "@mobile/ui/TextField";
import { useTheme } from "@mobile/ui/theme";
import { LoginPage } from "./LoginPage";

export type ClaudeSignInPhase =
  | { phase: "starting" }
  | {
    phase: "waiting";
    login: ClaudeOAuthLogin;
    expiresAt: number;
    opened: boolean;
    busy: boolean;
    canceling: boolean;
    cancelFailed: boolean;
    pageProblem: boolean;
    problem: { where: "field" | "form"; text: string } | null;
  }
  | { phase: "done"; credential: CloudCredential }
  | { phase: "expired" }
  | { phase: "canceled" }
  | { phase: "failed"; message: string }
  | { phase: "unavailable"; message: string };

/** Not leavable via back gesture while starting, verifying a code, or waiting on an active attempt. */
export const claudeSignInLeavable = (state: ClaudeSignInPhase): boolean =>
  state.phase !== "starting" && state.phase !== "waiting";

/**
 * "Sign in with Claude" on mobile: starts a server-backed PKCE attempt, opens
 * Claude's authorization page in the in-app browser, and lets the admin paste
 * back the authentication code (or full callback URL) Claude displays after
 * signing in. The pasted code is read once, cleared from the field immediately,
 * and exchanged on the server so OAuth tokens never reach the phone.
 */
export function ClaudeSignIn({
  api,
  orgId,
  organization,
  consent,
  onSaved,
  onDone,
  onUseKey,
  onBackToList,
  onLeavableChange,
}: {
  api: Pick<CloudApi, "startClaudeLogin" | "completeClaudeLogin" | "cancelClaudeLogin">;
  orgId: string;
  organization: string;
  consent: CredentialConsent;
  onSaved(credential: CloudCredential): void;
  onDone(): void;
  onUseKey(): void;
  onBackToList(): void;
  onLeavableChange?(leavable: boolean): void;
}) {
  const { palette } = useTheme();
  const [state, setState] = useState<ClaudeSignInPhase>({ phase: "starting" });
  const field = useRef<TextFieldHandle>(null);
  const [filled, setFilled] = useState(false);
  const runRef = useRef(0);
  const liveRef = useRef(true);

  useEffect(() => {
    liveRef.current = true;
    return () => {
      liveRef.current = false;
      runRef.current += 1;
    };
  }, []);

  useEffect(() => {
    onLeavableChange?.(claudeSignInLeavable(state));
  }, [onLeavableChange, state]);

  const openBrowser = useCallback((authorizeUrl: string, run: number) => {
    WebBrowser.openBrowserAsync(authorizeUrl).catch(() => {
      if (!liveRef.current || run !== runRef.current) return;
      setState((current) => (current.phase === "waiting" ? { ...current, pageProblem: true } : current));
    });
  }, []);

  const begin = useCallback(() => {
    const run = ++runRef.current;
    setFilled(false);
    setState({ phase: "starting" });
    api.startClaudeLogin(orgId).then(
      (login) => {
        if (!liveRef.current || run !== runRef.current) {
          void api.cancelClaudeLogin(orgId, login.attemptId).catch(() => undefined);
          return;
        }
        setState({
          phase: "waiting",
          login,
          expiresAt: Date.now() + login.expiresInSeconds * 1000,
          opened: true,
          busy: false,
          canceling: false,
          cancelFailed: false,
          pageProblem: false,
          problem: null,
        });
        openBrowser(login.authorizeUrl, run);
      },
      (error: unknown) => {
        if (!liveRef.current || run !== runRef.current) return;
        setState({ phase: "unavailable", message: claudeStartText(error) });
      },
    );
  }, [api, openBrowser, orgId]);

  useEffect(() => {
    begin();
  }, [begin]);

  if (state.phase === "starting") {
    return (
      <LoginPage
        testID="claude-sign-in"
        footer={
          <Button
            label="Cancel"
            kind="secondary"
            onPress={() => {
              runRef.current += 1;
              onBackToList();
            }}
          />
        }
      >
        <View accessible accessibilityRole="progressbar" accessibilityLabel={CLAUDE_WORDS.starting} style={styles.center}>
          <Spinner size={22} color={palette.accent} />
          <Text style={[styles.title, { color: palette.ink }]}>{CLAUDE_WORDS.starting}</Text>
        </View>
      </LoginPage>
    );
  }

  if (state.phase === "done") {
    const words = claudeConnectedText(state.credential, organization);
    return (
      <LoginPage testID="claude-sign-in" footer={<Button label="Done" onPress={onDone} />}>
        <View style={styles.center}>
          <CircleCheck size={40} color={palette.success} />
          <Text style={[styles.title, { color: palette.ink }]}>{words.title}</Text>
          <Text style={[styles.detail, { color: palette.muted }]}>{words.detail}</Text>
        </View>
      </LoginPage>
    );
  }

  if (state.phase === "unavailable") {
    return (
      <LoginPage
        testID="claude-sign-in"
        footer={
          <>
            <Button label="Try again" onPress={begin} />
            <Button label="Use an API key" kind="secondary" onPress={onUseKey} />
          </>
        }
      >
        <Notice tone="danger" text={state.message} testID="claude-sign-in-notice" />
      </LoginPage>
    );
  }

  if (state.phase === "expired" || state.phase === "failed" || state.phase === "canceled") {
    return (
      <LoginPage
        testID="claude-sign-in"
        footer={
          <>
            <Button label="Start sign-in again" onPress={begin} />
            {state.phase === "canceled" ? (
              <Button label="Back to agent logins" kind="secondary" onPress={onBackToList} />
            ) : (
              <Button label="Use an API key" kind="secondary" onPress={onUseKey} />
            )}
          </>
        }
      >
        {state.phase === "expired" ? (
          <Notice tone="warning" text={CLAUDE_WORDS.expired} testID="claude-sign-in-notice" />
        ) : state.phase === "failed" ? (
          <Notice tone="danger" text={state.message} testID="claude-sign-in-notice" />
        ) : (
          <Notice tone="info" text={CLAUDE_WORDS.canceled} testID="claude-sign-in-notice" />
        )}
      </LoginPage>
    );
  }

  const { login, expiresAt, busy, canceling, cancelFailed, pageProblem, problem } = state;

  const reopen = () => {
    setState((current) => (current.phase === "waiting" ? { ...current, opened: true, pageProblem: false } : current));
    openBrowser(login.authorizeUrl, runRef.current);
  };

  const submit = () => {
    const pasted = (field.current?.read() ?? "").trim();
    if (!pasted || busy || canceling) return;
    if (Date.now() >= expiresAt) {
      field.current?.clear();
      setFilled(false);
      setState({ phase: "expired" });
      return;
    }
    const run = runRef.current;
    setState((current) => (current.phase === "waiting" ? { ...current, busy: true, problem: null } : current));
    const req = api.completeClaudeLogin(orgId, login.attemptId, pasted, consent);
    // Clear the pasted code right away so no copy stays in UI state or the text input.
    field.current?.clear();
    setFilled(false);
    req.then(
      (result) => {
        if (!liveRef.current || run !== runRef.current) return;
        if (result.status === "complete") {
          onSaved(result.credential);
          setState({ phase: "done", credential: result.credential });
          return;
        }
        if (result.status === "code-invalid") {
          if (result.attemptsLeft <= 0) {
            setState({ phase: "failed", message: CLAUDE_WORDS.codeInvalid(0) });
            return;
          }
          setState((current) =>
            current.phase === "waiting"
              ? { ...current, busy: false, problem: { where: "field", text: CLAUDE_WORDS.codeInvalid(result.attemptsLeft) } }
              : current,
          );
          field.current?.focus();
          return;
        }
        if (result.status === "pending") {
          setState((current) =>
            current.phase === "waiting" ? { ...current, busy: false, problem: { where: "form", text: CLAUDE_WORDS.pending } } : current,
          );
          return;
        }
        if (result.status === "unavailable") {
          setState((current) =>
            current.phase === "waiting"
              ? { ...current, busy: false, problem: { where: "form", text: "Anthropic could not verify that code right now. Try again in a moment." } }
              : current,
          );
          return;
        }
        if (result.status === "expired") {
          setState({ phase: "expired" });
          return;
        }
        if (result.status === "canceled") {
          setState({ phase: "canceled" });
          return;
        }
        setState({ phase: "failed", message: CLAUDE_WORDS.failed });
      },
      (error: unknown) => {
        if (!liveRef.current || run !== runRef.current) return;
        if (refusalOf(error) === "agent-login-not-found") {
          setState({ phase: "expired" });
          return;
        }
        const nextProblem = claudeCompleteErrorText(error);
        setState((current) => (current.phase === "waiting" ? { ...current, busy: false, problem: nextProblem } : current));
        if (nextProblem.where === "field") field.current?.focus();
      },
    );
  };

  const performCancel = () => {
    const run = runRef.current;
    setState((current) => (current.phase === "waiting" ? { ...current, canceling: true, cancelFailed: false } : current));
    api.cancelClaudeLogin(orgId, login.attemptId).then(
      () => {
        if (!liveRef.current || run !== runRef.current) return;
        setState({ phase: "canceled" });
      },
      (error: unknown) => {
        if (!liveRef.current || run !== runRef.current) return;
        if (refusalOf(error) === "agent-login-not-found") {
          setState({ phase: "canceled" });
          return;
        }
        setState((current) => (current.phase === "waiting" ? { ...current, canceling: false, cancelFailed: true } : current));
      },
    );
  };

  const askCancel = () =>
    Alert.alert("Cancel this sign-in?", "You will need to start sign-in again. Nothing is saved.", [
      { text: "Cancel sign-in", style: "destructive", onPress: performCancel },
      { text: "Keep going", style: "cancel" },
    ]);

  return (
    <LoginPage
      testID="claude-sign-in"
      footer={
        <>
          <Button
            label={busy ? CLAUDE_WORDS.verifying : "Complete sign-in"}
            disabled={!filled || busy || canceling}
            accessibilityState={{ disabled: !filled || busy || canceling, busy }}
            onPress={submit}
          />
          <Button
            label="Open sign-in page again"
            kind="secondary"
            disabled={busy || canceling}
            icon={(color) => <ArrowUpRight size={16} color={color} />}
            onPress={reopen}
          />
          <Button
            label="Cancel sign-in"
            kind="secondary"
            disabled={busy || canceling}
            accessibilityState={{ disabled: busy || canceling, busy: canceling }}
            onPress={askCancel}
          />
        </>
      }
    >
      <Text style={[styles.how, { color: palette.muted }]}>{CLAUDE_WORDS.instructions}</Text>
      <TextField
        ref={field}
        secret
        label={CLAUDE_WORDS.codeLabel}
        placeholder={CLAUDE_WORDS.codePlaceholder}
        paste
        disabled={busy || canceling}
        mono
        helper={CLAUDE_WORDS.codeHelp}
        error={problem?.where === "field" ? problem.text : null}
        onFilledChange={(value) => {
          setFilled(value);
          if (value) setState((current) => (current.phase === "waiting" ? { ...current, problem: null } : current));
        }}
        testID="claude-code-field"
      />
      {problem?.where === "form" ? <Notice tone="danger" text={problem.text} testID="claude-sign-in-notice" /> : null}
      {cancelFailed ? <Notice tone="danger" text={CLAUDE_WORDS.notCanceled} testID="claude-sign-in-problem" /> : null}
      {pageProblem ? <Notice tone="danger" text={CLAUDE_WORDS.pageNotOpened} testID="claude-sign-in-problem" /> : null}
    </LoginPage>
  );
}

const styles = StyleSheet.create({
  center: { alignItems: "center", gap: 8, paddingTop: 70, paddingHorizontal: 16 },
  title: { fontSize: 17, fontWeight: "600", textAlign: "center" },
  detail: { ...typography.support, textAlign: "center" },
  how: { ...typography.body, marginHorizontal: 4 },
});
