import { typography } from "@mobile/ui/typography";
import { useCallback, useEffect, useRef, useState } from "react";
import { Alert, KeyboardAvoidingView, Modal, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import * as WebBrowser from "expo-web-browser";
import { ArrowUpRight, CircleCheck, LogOut, Sparkles, X } from "lucide-react-native";
import { isAntigravityAuthorizeUrl, type RuntimeAntigravitySignInStatus, type RuntimeAntigravityStatus } from "@terminalx/portable/workspace";
import { Notice } from "@mobile/ui/Notice";
import { Button } from "@mobile/ui/primitives";
import { Spinner } from "@mobile/ui/Spinner";
import { TextField, type TextFieldHandle } from "@mobile/ui/TextField";
import { keyboardAvoidingBehavior, useKeyboardShown } from "@mobile/ui/keyboard";
import { useTheme } from "@mobile/ui/theme";

export interface AntigravityWorkspaceRpc {
  antigravityStatus(): Promise<RuntimeAntigravityStatus>;
  antigravityStartSignIn(): Promise<RuntimeAntigravitySignInStatus>;
  antigravityCompleteSignIn(flowId: string, code: string): Promise<RuntimeAntigravitySignInStatus>;
  antigravityCancelSignIn(): Promise<RuntimeAntigravitySignInStatus>;
  antigravitySignOut(): Promise<RuntimeAntigravitySignInStatus>;
}

export interface CloudAntigravitySignInSheetProps {
  visible: boolean;
  workspaceName: string;
  session: AntigravityWorkspaceRpc;
  onClose(): void;
}

const POLL_MS = 500;
const MAX_START_WAIT_MS = 20_000;

function errorText(error: unknown): string {
  if (error instanceof Error && error.message.trim()) return error.message;
  return "Could not reach this VM. Try again in a moment.";
}

/**
 * Per-workspace Antigravity subscription sign-in sheet (`antigravity-login/1`).
 * Runs `agy acp --login` inside the Cloud VM itself so Google OAuth stays on
 * the VM with zero Google OAuth credentials held by TerminalX servers.
 */
export function CloudAntigravitySignInSheet({
  visible,
  workspaceName,
  session,
  onClose,
}: CloudAntigravitySignInSheetProps) {
  const { palette } = useTheme();
  const insets = useSafeAreaInsets();
  const keyboardShown = useKeyboardShown();
  const field = useRef<TextFieldHandle>(null);

  const [loading, setLoading] = useState(false);
  const [status, setStatus] = useState<RuntimeAntigravityStatus | null>(null);
  const [flow, setFlow] = useState<RuntimeAntigravitySignInStatus | null>(null);
  const [filled, setFilled] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const [canceling, setCanceling] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pageProblem, setPageProblem] = useState(false);

  const openedFlowRef = useRef<string | null>(null);
  const startedAtRef = useRef<number>(0);
  const liveRef = useRef(true);

  useEffect(() => {
    liveRef.current = true;
    return () => {
      liveRef.current = false;
    };
  }, []);

  const openAuthUrl = useCallback((url: string) => {
    setPageProblem(false);
    if (!isAntigravityAuthorizeUrl(url)) {
      setPageProblem(true);
      return;
    }
    WebBrowser.openBrowserAsync(url).catch(() => {
      if (liveRef.current) setPageProblem(true);
    });
  }, []);

  const refresh = useCallback(async () => {
    setError(null);
    setLoading(true);
    try {
      const next = await session.antigravityStatus();
      if (!liveRef.current) return;
      setStatus(next);
      setFlow(next.signIn);
    } catch (err: unknown) {
      if (liveRef.current) setError(errorText(err));
    } finally {
      if (liveRef.current) setLoading(false);
    }
  }, [session]);

  useEffect(() => {
    if (!visible) return;
    openedFlowRef.current = null;
    setFilled(false);
    setPageProblem(false);
    setError(null);
    void refresh();
  }, [refresh, visible]);

  // Open Google's OAuth URL automatically once `agy acp --login` prints it.
  useEffect(() => {
    if (!visible || !flow || flow.phase !== "waiting" || !flow.flowId || !flow.authorizationUrl) return;
    if (openedFlowRef.current === flow.flowId) return;
    openedFlowRef.current = flow.flowId;
    openAuthUrl(flow.authorizationUrl);
  }, [flow, openAuthUrl, visible]);

  // Poll `antigravity.status` while `agy acp --login` is booting or verifying a pasted code.
  useEffect(() => {
    if (!visible) return;
    const phase = flow?.phase;
    if (phase !== "starting" && phase !== "verifying") return;
    const timer = setInterval(() => {
      if (phase === "starting" && startedAtRef.current > 0 && Date.now() - startedAtRef.current > MAX_START_WAIT_MS) {
        setError("Timed out waiting for Antigravity to produce a sign-in link. Try again.");
        setFlow((current) => (current ? { ...current, phase: "failed" } : current));
        return;
      }
      void session
        .antigravityStatus()
        .then((next) => {
          if (!liveRef.current) return;
          setStatus(next);
          setFlow(next.signIn);
          if (next.signIn.phase === "failed" && next.signIn.error) {
            setError(next.signIn.error);
          }
        })
        .catch(() => undefined);
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [flow?.phase, session, visible]);

  const start = async () => {
    setError(null);
    setPageProblem(false);
    setFilled(false);
    openedFlowRef.current = null;
    startedAtRef.current = Date.now();
    try {
      const next = await session.antigravityStartSignIn();
      if (!liveRef.current) return;
      setFlow(next);
    } catch (err: unknown) {
      if (liveRef.current) setError(errorText(err));
    }
  };

  const submitCode = async () => {
    const pasted = (field.current?.read() ?? "").trim();
    const flowId = flow?.flowId;
    if (!pasted || !flowId || submitting) return;
    setSubmitting(true);
    setError(null);
    const req = session.antigravityCompleteSignIn(flowId, pasted);
    field.current?.clear();
    setFilled(false);
    try {
      const next = await req;
      if (!liveRef.current) return;
      setFlow(next);
    } catch (err: unknown) {
      if (liveRef.current) {
        setError(errorText(err));
        field.current?.focus();
      }
    } finally {
      if (liveRef.current) setSubmitting(false);
    }
  };

  const cancelFlow = async () => {
    if (canceling) return;
    setCanceling(true);
    setError(null);
    try {
      const next = await session.antigravityCancelSignIn();
      if (!liveRef.current) return;
      setFlow(next);
    } catch (err: unknown) {
      if (liveRef.current) setError(errorText(err));
    } finally {
      if (liveRef.current) setCanceling(false);
    }
  };

  const confirmSignOut = () => {
    Alert.alert("Sign out of Antigravity?", `Removes your saved Google sign-in from ${workspaceName}.`, [
      { text: "Cancel", style: "cancel" },
      {
        text: "Sign out",
        style: "destructive",
        onPress: () => {
          setSigningOut(true);
          setError(null);
          void session
            .antigravitySignOut()
            .then((next) => {
              if (!liveRef.current) return;
              setFlow(next);
              setStatus((prev) => (prev ? { ...prev, signedIn: false, signIn: next } : prev));
            })
            .catch((err: unknown) => {
              if (liveRef.current) setError(errorText(err));
            })
            .finally(() => {
              if (liveRef.current) setSigningOut(false);
            });
        },
      },
    ]);
  };

  const phase = flow?.phase ?? "idle";
  const signedIn = Boolean(status?.signedIn) || phase === "signed_in";
  const cliAvailable = status?.cliAvailable ?? true;

  return (
    <Modal visible={visible} transparent statusBarTranslucent animationType="slide" onRequestClose={onClose}>
      <View style={styles.backdrop}>
        <Pressable style={styles.scrim} onPress={onClose} accessibilityLabel="Close Antigravity sign-in" />
        <KeyboardAvoidingView behavior={keyboardAvoidingBehavior()} style={styles.sheetWrap}>
          <View
            testID="cloud-antigravity-sign-in-sheet"
            style={[
              styles.sheet,
              {
                backgroundColor: palette.page,
                borderColor: palette.border,
                paddingBottom: keyboardShown ? 12 : Math.max(insets.bottom, 16),
              },
            ]}
          >
            <View style={[styles.header, { borderBottomColor: palette.border }]}>
              <View style={styles.headerTitleWrap}>
                <Sparkles size={18} color={palette.accent} />
                <View style={{ flex: 1, minWidth: 0 }}>
                  <Text style={[styles.title, { color: palette.ink }]} numberOfLines={1}>
                    Antigravity sign-in
                  </Text>
                  <Text style={[styles.subtitle, { color: palette.muted }]} numberOfLines={1}>
                    {workspaceName}
                  </Text>
                </View>
              </View>
              <Pressable onPress={onClose} hitSlop={10} accessibilityRole="button" accessibilityLabel="Close">
                <X size={20} color={palette.muted} />
              </Pressable>
            </View>

            <ScrollView style={styles.bodyScroll} keyboardShouldPersistTaps="handled" contentContainerStyle={styles.body}>
              {loading && !status ? (
                <View style={styles.center}>
                  <Spinner size={20} color={palette.accent} />
                  <Text style={[styles.detail, { color: palette.muted }]}>Checking Antigravity on this VM…</Text>
                </View>
              ) : !cliAvailable ? (
                <Notice
                  tone="warning"
                  text="Antigravity CLI (agy) is not installed on this VM yet."
                  testID="antigravity-cli-missing"
                />
              ) : phase === "starting" ? (
                <View style={styles.center}>
                  <Spinner size={22} color={palette.accent} />
                  <Text style={[styles.sectionTitle, { color: palette.ink }]}>Starting Antigravity sign-in…</Text>
                  <Text style={[styles.detail, { color: palette.muted }]}>
                    Running agy acp --login inside {workspaceName} to get a Google sign-in link.
                  </Text>
                </View>
              ) : phase === "verifying" ? (
                <View style={styles.center}>
                  <Spinner size={22} color={palette.accent} />
                  <Text style={[styles.sectionTitle, { color: palette.ink }]}>Verifying sign-in…</Text>
                  <Text style={[styles.detail, { color: palette.muted }]}>
                    Waiting for Antigravity on {workspaceName} to finish saving your session.
                  </Text>
                </View>
              ) : phase === "waiting" ? (
                <>
                  <Text style={[styles.detail, { color: palette.muted }]}>
                    Sign in with Google on Antigravity’s page, then copy the temporary code (or full antigravity.google/oauth-callback URL) and paste it below.
                  </Text>
                  <TextField
                    ref={field}
                    secret
                    label="Verification code"
                    placeholder="Paste code or callback URL"
                    paste
                    disabled={submitting || canceling}
                    mono
                    helper="Sent directly to agy acp --login inside this VM."
                    onFilledChange={(value) => {
                      setFilled(value);
                      if (value) setError(null);
                    }}
                    testID="antigravity-code-field"
                  />
                  {pageProblem ? (
                    <Notice
                      tone="warning"
                      text="Could not open Google sign-in automatically. Tap Open sign-in page again."
                      testID="antigravity-page-problem"
                    />
                  ) : null}
                </>
              ) : signedIn ? (
                <View style={styles.center}>
                  <CircleCheck size={36} color={palette.success} />
                  <Text style={[styles.sectionTitle, { color: palette.ink }]}>Antigravity signed in</Text>
                  <Text style={[styles.detail, { color: palette.muted }]}>
                    {workspaceName} is signed in to Antigravity with your Google subscription.
                  </Text>
                </View>
              ) : (
                <Text style={[styles.detail, { color: palette.muted }]}>
                  Sign in with your Google subscription directly on {workspaceName} using its own Antigravity CLI (agy acp --login). Credentials stay inside this VM.
                </Text>
              )}

              {error ? <Notice tone="danger" text={error} testID="antigravity-error" /> : null}
            </ScrollView>

            <View style={[styles.footer, { borderTopColor: palette.border }]}>
              {!cliAvailable ? (
                <Button label="Close" kind="secondary" onPress={onClose} />
              ) : phase === "starting" || phase === "verifying" ? (
                <Button label="Cancel sign-in" kind="secondary" disabled={canceling} onPress={() => { void cancelFlow(); }} />
              ) : phase === "waiting" ? (
                <>
                  <Button
                    label={submitting ? "Verifying…" : "Complete sign-in"}
                    disabled={!filled || submitting || canceling}
                    accessibilityState={{ disabled: !filled || submitting || canceling, busy: submitting }}
                    onPress={() => { void submitCode(); }}
                  />
                  {flow?.authorizationUrl ? (
                    <Button
                      label="Open sign-in page again"
                      kind="secondary"
                      disabled={submitting || canceling}
                      icon={(color) => <ArrowUpRight size={16} color={color} />}
                      onPress={() => openAuthUrl(flow.authorizationUrl!)}
                    />
                  ) : null}
                  <Button label="Cancel sign-in" kind="secondary" disabled={submitting || canceling} onPress={() => { void cancelFlow(); }} />
                </>
              ) : signedIn ? (
                <>
                  <Button label="Done" onPress={onClose} />
                  <Button label="Sign in again" kind="secondary" disabled={signingOut} onPress={() => { void start(); }} />
                  <Button
                    label={signingOut ? "Signing out…" : "Sign out"}
                    kind="secondary"
                    disabled={signingOut}
                    icon={(color) => <LogOut size={15} color={color} />}
                    onPress={confirmSignOut}
                  />
                </>
              ) : (
                <>
                  <Button label="Sign in with Google" disabled={loading} onPress={() => { void start(); }} />
                  <Button label="Cancel" kind="secondary" onPress={onClose} />
                </>
              )}
            </View>
          </View>
        </KeyboardAvoidingView>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, justifyContent: "flex-end", backgroundColor: "rgba(0,0,0,0.45)" },
  scrim: { flex: 1 },
  sheetWrap: { maxHeight: "88%" },
  sheet: { maxHeight: "100%", flexShrink: 1, borderTopLeftRadius: 18, borderTopRightRadius: 18, borderTopWidth: StyleSheet.hairlineWidth, overflow: "hidden" },
  header: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingHorizontal: 16, paddingVertical: 14, borderBottomWidth: StyleSheet.hairlineWidth, gap: 12 },
  headerTitleWrap: { flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 10 },
  title: { fontSize: 16, fontWeight: "600" },
  subtitle: { ...typography.support },
  bodyScroll: { flexGrow: 0, flexShrink: 1 },
  body: { padding: 16, gap: 14 },
  center: { alignItems: "center", gap: 8, paddingVertical: 20, paddingHorizontal: 12 },
  sectionTitle: { fontSize: 16, fontWeight: "600", textAlign: "center" },
  detail: { ...typography.support, textAlign: "center" },
  footer: { paddingHorizontal: 16, paddingTop: 12, gap: 10, borderTopWidth: StyleSheet.hairlineWidth },
});
