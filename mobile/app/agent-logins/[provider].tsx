import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Stack, useFocusEffect, useLocalSearchParams, usePreventRemove, useRouter } from "expo-router";
import * as SecureStore from "expo-secure-store";
import { CloudOff } from "lucide-react-native";
import { View } from "react-native";
import type { CredentialConsent } from "@mobile/cloud/api";
import { useCatalogSnapshot, useCloudCatalog } from "@mobile/cloud/CloudProvider";
import { CODEX_LOGIN_ITEM, CodexLoginFlow, type CodexLoginState, type CodexLoginStorage } from "@mobile/cloud/codex-login";
import { CLAUDE_WORDS, CODEX_WORDS, LOGIN_CONSENT, loginAgent, loginPurpose, LOGINS_UNREAD, memberNote, storedLogin } from "@mobile/cloud/logins";
import { useAgentLogins } from "@mobile/cloud/useAgentLogins";
import { useGithubApp } from "@mobile/cloud/useGithubConnect";
import { useApp } from "@mobile/state/AppProvider";
import { ConsentRow } from "@mobile/ui/ConsentRow";
import { ClaudeSignIn } from "@mobile/ui/logins/ClaudeSignIn";
import { CodexSignIn, codexSignInLeavable } from "@mobile/ui/logins/CodexSignIn";
import { GithubAppLogin } from "@mobile/ui/logins/GithubAppLogin";
import { LoginKeyForm } from "@mobile/ui/logins/LoginKeyForm";
import { Choices, Help, Lead, LoginHeaderTitle, LoginPage } from "@mobile/ui/logins/LoginPage";
import { SavedLogin } from "@mobile/ui/logins/SavedLogin";
import { Notice } from "@mobile/ui/Notice";
import { Button, EmptyState } from "@mobile/ui/primitives";

// A sign-in that is waiting is kept in the keychain, readable only while this phone is unlocked.
const SECURE: SecureStore.SecureStoreOptions = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };
const attempts: CodexLoginStorage = {
  get: () => SecureStore.getItemAsync(CODEX_LOGIN_ITEM, SECURE),
  set: (value) => SecureStore.setItemAsync(CODEX_LOGIN_ITEM, value, SECURE),
  delete: () => SecureStore.deleteItemAsync(CODEX_LOGIN_ITEM, SECURE),
};

/** Both things the service asks before it takes a login. Only ever made where the person's switch is on, or was when a kept sign-in began. */
const AGREED: CredentialConsent = { organizationSharing: true, machineInstallation: true };
const IDLE: CodexLoginState = { phase: "idle" };
const nothing = () => () => undefined;
const idle = () => IDLE;
type Method = "subscription" | "key";
type GithubMode = "app" | "token-saved" | "token-form";

/**
 * One agent's login for an organization (board 25.04), opened from the list
 * as `/agent-logins/<provider>?orgId=…`. A stored login shows its facts with
 * Replace, Revoke and Remove; with none stored, or with `replace=1`, the
 * page is the way in: a key or token to paste, and for Codex the choice
 * between that and signing in with ChatGPT.
 *
 * A Codex sign-in that is still waiting takes the page over, also after the
 * app was left or closed: the same code carries on, and no second one is asked for.
 */
export default function AgentLoginScreen() {
  const { orgId, provider, replace } = useLocalSearchParams<{ orgId: string; provider: string; replace?: string }>();
  const router = useRouter();
  const userId = useApp().session?.user.userId ?? null;
  const catalog = useCloudCatalog();
  const snapshot = useCatalogSnapshot(catalog);
  const organization = snapshot.organizations.find((entry) => entry.organization.orgId === orgId)?.organization ?? null;
  const agent = loginAgent(provider);
  const api = catalog && organization && agent ? catalog.api : null;
  const { logins, reload, put, drop } = useAgentLogins(api, orgId);
  const [consent, setConsent] = useState(false);
  const [picked, setPicked] = useState<Method | null>(null);
  const [claudeActive, setClaudeActive] = useState(false);
  const [claudeLeavable, setClaudeLeavable] = useState(false);
  const [githubMode, setGithubMode] = useState<GithubMode>("app");

  const codex = agent?.provider === "codex";
  const claude = agent?.provider === "claude";
  const isGithub = agent?.provider === "github";
  const githubApi = isGithub && api && typeof api.githubApp === "function" ? api : null;
  const { read: githubRead, reload: reloadGithub, put: putGithub } = useGithubApp(githubApi, orgId ?? "");
  const githubFocused = useRef(false);
  useFocusEffect(useCallback(() => {
    if (!githubApi) return;
    if (!githubFocused.current) { githubFocused.current = true; return; }
    void reloadGithub();
  }, [githubApi, reloadGithub]));
  const flow = useMemo(() => (api && userId && codex ? new CodexLoginFlow({ api, orgId, userId, storage: attempts }) : null), [api, codex, orgId, userId]);
  // In front: a sign-in this phone was waiting on is carried on with. Gone: nothing more is asked.
  useEffect(() => {
    if (!flow) return;
    void flow.resume(AGREED);
    return () => flow.close();
  }, [flow]);
  const device = useSyncExternalStore(flow?.subscribe ?? nothing, flow?.getSnapshot ?? idle, flow?.getSnapshot ?? idle);
  // The login the service stored takes its place in the list at once.
  const signedIn = device.phase === "done" ? device.credential : null;
  useEffect(() => { if (signedIn) put(signedIn); }, [put, signedIn]);

  const title = (name: string, sub?: string | null, options: { leavable?: boolean } = {}) => <Stack.Screen options={{ title: name, headerShown: true, headerLargeTitle: false, headerBackVisible: options.leavable !== false, gestureEnabled: options.leavable !== false, headerTitle: () => <LoginHeaderTitle title={name} organization={sub} /> }} />;

  const githubApp = isGithub && githubRead.status === "ready" && githubRead.app.configured ? githubRead.app : null;
  const githubAppReady = githubApp !== null;
  const githubTransientFailure = isGithub && githubRead.status === "failed" && !githubRead.unsupported;
  const inGithubTokenSubmode = githubAppReady && replace !== "1" && githubMode !== "app";
  usePreventRemove(inGithubTokenSubmode, () => {
    setGithubMode("app");
  });

  if (!catalog || !organization) return <>{title("Agent login")}<EmptyState title="Organization unavailable" detail={catalog ? "It is no longer on this account. Go back to see your organizations." : "Sign in to see your organizations."} /></>;
  if (!agent || !api) return <>{title("Agent login")}<EmptyState title="Login unavailable" detail="Update the app to manage this login." /></>;

  if (flow && device.phase !== "idle" && device.phase !== "looking") return <>
    {title(CODEX_WORDS.chatgpt.label, null, { leavable: codexSignInLeavable(device) })}
    <CodexSignIn flow={flow} organization={organization.name} consent={AGREED} onDone={() => router.back()}
      onUseKey={() => { flow.reset(); setPicked("key"); }}
      onBackToList={() => router.dismissTo({ pathname: "/agent-logins", params: { orgId } })} />
  </>;

  if (claude && claudeActive) return <>
    {title(CLAUDE_WORDS.subscription.label, null, { leavable: claudeLeavable })}
    <ClaudeSignIn api={api} orgId={orgId} organization={organization.name} consent={AGREED}
      onSaved={put}
      onDone={() => router.back()}
      onUseKey={() => { setClaudeActive(false); setPicked("key"); }}
      onBackToList={() => { setClaudeActive(false); router.dismissTo({ pathname: "/agent-logins", params: { orgId } }); }}
      onLeavableChange={setClaudeLeavable} />
  </>;

  if (logins.status === "member") return <>{title(agent.name)}<LoginPage testID="agent-login"><Notice tone="info" text={memberNote(organization.name)} testID="agent-logins-member" /></LoginPage></>;
  if (logins.status === "failed") return <>{title(agent.name)}<LoginPage testID="agent-login">
    <EmptyState title={LOGINS_UNREAD.title} detail={LOGINS_UNREAD.detail} icon={(color) => <CloudOff size={28} color={color} />} />
    <View style={{ paddingHorizontal: 8 }}><Button label="Try again" kind="secondary" onPress={() => { void reload(); }} /></View>
  </LoginPage></>;
  if (logins.status === "loading" || device.phase === "looking" || (githubApi && githubRead.status === "loading")) return <>{title(agent.name)}<EmptyState busy title="Reading agent logins" detail={organization.name} /></>;

  if (githubTransientFailure && replace !== "1" && githubMode === "app") return <>
    {title(agent.name, organization.name)}
    <LoginPage testID="github-app-failed">
      <EmptyState title="GitHub could not be read" detail={LOGINS_UNREAD.detail} icon={(color) => <CloudOff size={28} color={color} />} />
      <View style={{ paddingHorizontal: 8, gap: 10 }}>
        <Button testID="github-retry" label="Try again" kind="secondary" onPress={() => { void reloadGithub(); }} />
        <Button testID="use-github-token" label="Use a personal access token instead" kind="secondary" onPress={() => setGithubMode("token-form")} />
      </View>
    </LoginPage>
  </>;

  const stored = storedLogin(logins.credentials, agent.provider);

  if (githubApp && replace !== "1" && githubMode === "app") {
    return (
      <GithubAppLogin
        api={api}
        orgId={orgId}
        organization={organization.name}
        agent={agent}
        app={githubApp}
        storedToken={stored}
        onReload={() => { void reloadGithub(); }}
        onPut={putGithub}
        onUseToken={() => setGithubMode("token-form")}
        onManageToken={() => setGithubMode("token-saved")}
      />
    );
  }

  if (stored && replace !== "1" && (!githubAppReady || githubMode === "token-saved")) return <>
    {title(agent.name, organization.name)}
    <SavedLogin agent={agent} credential={stored} organization={organization.name}
      revoke={() => api.revokeCredential(orgId, agent.provider)}
      remove={() => api.deleteCredential(orgId, agent.provider)}
      onReplace={() => router.push({ pathname: "/agent-logins/[provider]", params: { provider: agent.provider, orgId, replace: "1" } })}
      onRevoked={put}
      onRemoved={() => { drop(agent.provider); if (githubAppReady) setGithubMode("app"); else router.back(); }} />
  </>;

  const method: Method = picked ?? (stored?.authKind === "api-key" ? "key" : "subscription");
  const ways = codex ? <Choices<Method> value={method} onChange={setPicked} options={[{ id: "subscription", ...CODEX_WORDS.chatgpt }, { id: "key", ...CODEX_WORDS.key }]} />
    : claude ? <Choices<Method> value={method} onChange={setPicked} options={[{ id: "subscription", ...CLAUDE_WORDS.subscription }, { id: "key", ...CLAUDE_WORDS.key }]} />
    : githubAppReady && replace !== "1" ? <Button testID="switch-to-github-app" label="Connect with GitHub App instead" kind="secondary" onPress={() => setGithubMode("app")} />
    : null;
  if (codex && flow && method === "subscription") return <>
    {title(agent.name)}
    <LoginPage testID="codex-method" footer={<Button label="Get a sign-in code" disabled={!consent} accessibilityState={{ disabled: !consent }} onPress={() => { if (consent) void flow.start(AGREED); }} />}>
      <Lead>{loginPurpose(agent, organization.name)}</Lead>
      {ways}
      <Help>{CODEX_WORDS.hint}</Help>
      <ConsentRow text={LOGIN_CONSENT} value={consent} onValueChange={setConsent} testID="login-consent" />
    </LoginPage>
  </>;
  if (claude && method === "subscription") return <>
    {title(agent.name)}
    <LoginPage testID="claude-method" footer={<Button label="Sign in with Claude" disabled={!consent} accessibilityState={{ disabled: !consent }} onPress={() => { if (consent) setClaudeActive(true); }} />}>
      <Lead>{loginPurpose(agent, organization.name)}</Lead>
      {ways}
      <Help>{CLAUDE_WORDS.hint}</Help>
      <ConsentRow text={LOGIN_CONSENT} value={consent} onValueChange={setConsent} testID="login-consent" />
    </LoginPage>
  </>;
  return <>
    {title(agent.name)}
    <LoginKeyForm agent={agent} organization={organization.name} above={ways} consent={consent} onConsentChange={setConsent}
      save={(key, agreed) => api.saveCredential(orgId, agent.provider, key, agreed)}
      onSaved={(credential) => { put(credential); router.back(); }} />
  </>;
}
