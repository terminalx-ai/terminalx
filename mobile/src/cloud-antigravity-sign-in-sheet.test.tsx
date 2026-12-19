// @vitest-environment jsdom
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CloudAntigravitySignInSheet } from "./ui/cloud/CloudAntigravitySignInSheet";
import { stage } from "./ui/testing/kit";

const mocks = vi.hoisted(() => ({
  browser: vi.fn(async (_url: string) => ({ type: "opened" })),
  clipboard: "",
  alert: vi.fn(),
}));

vi.mock("expo-web-browser", () => ({ openBrowserAsync: mocks.browser }));
vi.mock("expo-clipboard", () => ({ getStringAsync: async () => mocks.clipboard, setStringAsync: async () => true }));
vi.mock("@mobile/ui/theme", async (actual) => (await import("@mobile/ui/testing/kit")).boardTheme(await actual()));
vi.mock("lucide-react-native", async () => (await import("@mobile/ui/testing/kit")).namedIcons());
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }) }));
vi.mock("react-native", async () => {
  const native = await import("@mobile/ui/testing/native");
  return {
    ...native,
    KeyboardAvoidingView: native.View,
    Modal: ({ visible, children }: { visible: boolean; children: React.ReactNode }) => (visible ? <div>{children}</div> : null),
    ActivityIndicator: () => <i data-busy="true" />,
    Alert: { alert: mocks.alert },
  };
});

const page = stage();
const GOOGLE_URL = "https://accounts.google.com/o/oauth2/v2/auth?client_id=test&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=xyz";

const text = () => page.container.textContent ?? "";
const button = (label: string) => [...page.container.querySelectorAll<HTMLElement>('[role="button"]')].find((el) => el.textContent === label) ?? null;
const press = async (label: string) => {
  await page.press(button(label));
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
};

function makeSession() {
  let state = {
    cliAvailable: true,
    signedIn: false,
    auth: { accountKey: "workspace", authMethod: "oauth-personal", hasApiKey: false },
    signIn: { flowId: null as string | null, accountKey: "workspace", phase: "idle", authorizationUrl: null as string | null, redirectUri: null as string | null, error: null as string | null },
  };
  const completeMock = vi.fn(async (_flowId: string, _code: string) => {
    state = {
      ...state,
      signIn: { ...state.signIn, phase: "verifying" },
    };
    return state.signIn;
  });
  const cancelMock = vi.fn(async () => {
    state = {
      ...state,
      signIn: { flowId: null, accountKey: "workspace", phase: "cancelled", authorizationUrl: null, redirectUri: null, error: null },
    };
    return state.signIn;
  });
  const signOutMock = vi.fn(async () => {
    state = {
      ...state,
      signedIn: false,
      signIn: { flowId: null, accountKey: "workspace", phase: "idle", authorizationUrl: null, redirectUri: null, error: null },
    };
    return state.signIn;
  });
  const rpc = {
    setState(patch: Partial<typeof state>) {
      state = { ...state, ...patch };
    },
    antigravityStatus: vi.fn(async () => state),
    antigravityStartSignIn: vi.fn(async () => {
      state = {
        ...state,
        signIn: { flowId: "agy-flow-1", accountKey: "workspace", phase: "starting", authorizationUrl: null, redirectUri: null, error: null },
      };
      return state.signIn;
    }),
    completeMock,
    antigravityCompleteSignIn: completeMock,
    cancelMock,
    antigravityCancelSignIn: cancelMock,
    signOutMock,
    antigravitySignOut: signOutMock,
  };
  return rpc;
}

beforeEach(() => {
  vi.useFakeTimers();
  mocks.browser.mockReset().mockResolvedValue({ type: "opened" });
  mocks.alert.mockReset();
  mocks.clipboard = "";
});

afterEach(() => {
  vi.useRealTimers();
});

describe("CloudAntigravitySignInSheet", () => {
  it("runs per-workspace agy acp --login, opens Google OAuth URL, accepts pasted code, and reaches signed_in", async () => {
    const rpc = makeSession();
    const onClose = vi.fn();
    await page.show(<CloudAntigravitySignInSheet visible workspaceName="Demo102" session={rpc} onClose={onClose} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });

    expect(text()).toContain("Antigravity sign-in");
    expect(button("Sign in with Google")).not.toBeNull();

    await press("Sign in with Google");
    expect(text()).toContain("Starting Antigravity sign-in");

    // Simulate VM `agy acp --login` printing the official Google OAuth URL.
    rpc.setState({
      signIn: {
        flowId: "agy-flow-1",
        accountKey: "workspace",
        phase: "waiting",
        authorizationUrl: GOOGLE_URL,
        redirectUri: "https://antigravity.google/oauth-callback",
        error: null,
      },
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(600); });

    expect(mocks.browser).toHaveBeenCalledExactlyOnceWith(GOOGLE_URL);
    const codeField = page.byLabel("Verification code") as HTMLInputElement;
    expect(codeField).not.toBeNull();

    await page.type(codeField, "temp-oauth-code-123");
    await press("Complete sign-in");
    expect(rpc.completeMock).toHaveBeenCalledExactlyOnceWith("agy-flow-1", "temp-oauth-code-123");
    expect(text()).toContain("Verifying sign-in");

    // Simulate `agy acp --login` exiting 0 and writing oauth_creds.json.
    rpc.setState({
      signedIn: true,
      signIn: { flowId: "agy-flow-1", accountKey: "workspace", phase: "signed_in", authorizationUrl: null, redirectUri: null, error: null },
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(600); });

    expect(text()).toContain("Antigravity signed in");
    expect(button("Done")).not.toBeNull();
    await press("Done");
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("shows missing CLI warning when agy is not installed on the workspace", async () => {
    const rpc = makeSession();
    rpc.setState({ cliAvailable: false });
    await page.show(<CloudAntigravitySignInSheet visible workspaceName="Demo102" session={rpc} onClose={vi.fn()} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(page.byId("antigravity-cli-missing")).not.toBeNull();
  });
});
