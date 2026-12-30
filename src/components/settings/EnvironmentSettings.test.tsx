import { cleanup, fireEvent, render as baseRender, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// These cover the switches as a Mac runs them, where they work.
vi.mock("@/lib/platform", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/platform")>()), isMac: true, hasSecureDialog: true }));
const { invoke, open, confirmInApp } = vi.hoisted(() => ({ invoke: vi.fn(), open: vi.fn(), confirmInApp: vi.fn(async () => true) }));
vi.mock("@/lib/api", () => ({ invoke, errorMessage: (e: unknown) => String(e) }));
vi.mock("@/lib/confirm", () => ({ confirmInApp }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open }));
vi.mock("@/lib/sessions", () => ({ useSessionStore: () => ({ projects: [{ name: "App", path: "/repo", kind: "git" }, { name: "Remote", path: "cloud:org:repo", kind: "git" }] }) }));
import { EnvironmentSettings } from "./EnvironmentSettings";
import { RepositoryEnvironmentSettings } from "./RepositoryEnvironmentSettings";
import { SETTINGS_SECTIONS } from "./settingsRegistry";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { ProxiedSecretRule } from "@/lib/localEnvironment";

const render = (ui: Parameters<typeof baseRender>[0], options?: Parameters<typeof baseRender>[1]) => baseRender(ui, { wrapper: TooltipProvider, ...options });
let values: Record<string, Record<string, string>>;
let plain: Set<string>;
let proxied: ProxiedSecretRule[];
beforeEach(() => {
  values = { user: { API_KEY: "private-value" }, "/repo": { REPO_KEY: "repo-secret" } };
  plain = new Set();
  proxied = [
    {
      id: "rule-stripe",
      envName: "STRIPE_SECRET_KEY",
      source: { kind: "onePassword", opUri: "op://Engineering/Stripe/api_key" },
      hosts: ["api.stripe.com"],
      headerName: "authorization",
      headerPrefix: "Bearer ",
      valuePrefixes: ["rk_test_"],
      projects: ["/repo"],
    },
  ];
  vi.clearAllMocks();
  invoke.mockImplementation(async (command: string, args: Record<string, any> = {}) => {
    const scope = args?.projectPath || "user";
    switch (command) {
      case "secret_proxy_list":
        return proxied.map((rule) => ({ ...rule }));
      case "secret_proxy_save": {
        const input = args.input;
        const id = input.id ?? `rule-${proxied.length + 1}`;
        const saved: ProxiedSecretRule = {
          id,
          envName: input.envName,
          source: input.source.kind === "onePassword"
            ? { kind: "onePassword", opUri: input.source.opUri }
            : { kind: "keychain", keyId: `kc-${id}` },
          hosts: input.hosts,
          headerName: (input.headerName || "authorization").toLowerCase(),
          headerPrefix: input.headerPrefix ?? "Bearer ",
          valuePrefixes: input.valuePrefixes ?? [],
          projects: input.projects ?? [],
        };
        const idx = proxied.findIndex((r) => r.id === id);
        if (idx >= 0) proxied[idx] = saved;
        else proxied.push(saved);
        return saved;
      }
      case "secret_proxy_delete": {
        const before = proxied.length;
        proxied = proxied.filter((r) => r.id !== args.id);
        return proxied.length < before;
      }
      case "environment_list": {
        const row = (s: string, name: string, overridden: boolean) => plain.has(`${s}:${name}`) ? { name, scope: s === "user" ? "user" : "repository", overridden, secret: false, value: values[s][name] } : { name, scope: s === "user" ? "user" : "repository", overridden };
        return [
          ...(scope !== "user" ? Object.keys(values.user).map((name) => row("user", name, name in values[scope])) : []),
          ...Object.keys(values[scope]).map((name) => row(scope, name, false)),
        ];
      }
      case "environment_reveal": return values[scope][args.name];
      case "environment_copy": return;
      case "environment_save":
        if (args.previous) delete values[scope][args.previous];
        for (const { name, value, secret } of args.inputs) { values[scope][name] = value; if (secret === false) plain.add(`${scope}:${name}`); else plain.delete(`${scope}:${name}`); }
        return true;
      case "environment_delete": delete values[scope][args.name]; return true;
      case "environment_read_file": return "FROM_FILE=loaded";
      default: throw new Error(`Unexpected command ${command}`);
    }
  });
});
afterEach(cleanup);

async function ready() { render(<EnvironmentSettings />); await screen.findByRole("button", { name: "Reveal API_KEY" }); }

describe("environment settings", () => {
  it("lists names without fetching secrets, reveals on demand, copies and deletes", async () => {
    await ready();
    expect(screen.queryByText("private-value")).toBeNull();
    expect(invoke.mock.calls.map(([command]) => command).sort()).toEqual(["environment_list", "secret_proxy_list"]);
    fireEvent.click(screen.getByRole("button", { name: "Reveal API_KEY" }));
    await screen.findByText("private-value");
    fireEvent.click(screen.getByRole("button", { name: "Hide API_KEY" }));
    expect(screen.queryByText("private-value")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Copy API_KEY" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("environment_copy", { projectPath: null, name: "API_KEY" }));
    expect(invoke.mock.calls.filter(([command]) => command === "environment_reveal")).toHaveLength(1);
    await waitFor(() => expect((screen.getByRole("button", { name: "Delete API_KEY" }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "Delete API_KEY" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Reveal API_KEY" })).toBeNull());
    expect(screen.getByRole("status").textContent).toContain("Restart to apply");
  });
  it("validates the Add sheet and saves a masked value; Edit can rename", async () => {
    await ready();
    fireEvent.click(screen.getByRole("button", { name: "Add variable" }));
    const dialog = within(screen.getByRole("dialog"));
    fireEvent.change(dialog.getByLabelText("Name"), { target: { value: "API_KEY" } });
    expect(dialog.getByRole("alert").textContent).toContain("already exists");
    fireEvent.change(dialog.getByLabelText("Name"), { target: { value: "TERMINALX_NEXT_TOKEN" } });
    expect(dialog.getByRole("alert").textContent).toContain("reserved");
    fireEvent.change(dialog.getByLabelText("Name"), { target: { value: "NEW_KEY" } });
    fireEvent.change(dialog.getByLabelText("Value"), { target: { value: "new-secret" } });
    expect(dialog.getByLabelText("Value").getAttribute("type")).toBe("password");
    fireEvent.click(dialog.getByRole("button", { name: "Save variable" }));
    await screen.findByRole("button", { name: "Edit NEW_KEY" });
    expect(screen.queryByText("new-secret")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Edit NEW_KEY" }));
    const edit = within(await screen.findByRole("dialog"));
    expect((edit.getByLabelText("Value") as HTMLInputElement).value).toBe("new-secret");
    fireEvent.change(edit.getByLabelText("Name"), { target: { value: "RENAMED_KEY" } });
    fireEvent.click(edit.getByRole("button", { name: "Save variable" }));
    await screen.findByRole("button", { name: "Edit RENAMED_KEY" });
    expect(values.user.NEW_KEY).toBeUndefined();
    expect(values.user.RENAMED_KEY).toBe("new-secret");
  });
  it("an edit keeps a variable where it is stored unless the Keychain switch is changed", async () => {
    // EDITOR does not look like a secret, but it was saved in the Keychain.
    values.user.EDITOR = "vim";
    await ready();
    const lastSave = () => invoke.mock.calls.filter(([command]) => command === "environment_save").at(-1)![1].inputs;
    fireEvent.click(screen.getByRole("button", { name: "Edit EDITOR" }));
    let edit = within(await screen.findByRole("dialog"));
    expect(edit.getByText(/kept in the keyring/)).toBeTruthy();
    fireEvent.change(edit.getByLabelText("Value"), { target: { value: "nano" } });
    fireEvent.click(edit.getByRole("button", { name: "Save variable" }));
    await waitFor(() => expect(lastSave()).toEqual([{ name: "EDITOR", value: "nano", secret: true }]));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    // Turning the switch off on the sheet does move it out of the Keychain.
    fireEvent.click(screen.getByRole("button", { name: "Edit EDITOR" }));
    edit = within(await screen.findByRole("dialog"));
    fireEvent.click(edit.getByLabelText("Keep values that look like secrets in the keyring"));
    expect(edit.getByText(/stored in TerminalX's settings/)).toBeTruthy();
    fireEvent.click(edit.getByRole("button", { name: "Save variable" }));
    await waitFor(() => expect(lastSave()).toEqual([{ name: "EDITOR", value: "nano", secret: false }]));
  });
  it("imports ten valid rows and reports bad line numbers", async () => {
    await ready();
    fireEvent.click(screen.getByRole("button", { name: "Paste KEY=VALUE" }));
    const dialog = within(screen.getByRole("dialog"));
    fireEvent.change(dialog.getByLabelText("Variables"), { target: { value: Array.from({ length: 10 }, (_, i) => `KEY_${i}=secret${i}`).join("\n") + "\nbad=sensitive\nKEY_0=again" } });
    const detected = within(dialog.getByRole("list", { name: "Detected variables" })).getAllByRole("listitem").map((item) => item.textContent);
    expect(detected.slice(-2)).toEqual(["badline 11: has lowercase letters", "KEY_0line 12: listed twice"]);
    expect(detected.join(" ")).not.toContain("sensitive");
    expect(dialog.getByRole("status").textContent).toBe("2 lines skipped");
    fireEvent.click(dialog.getByRole("button", { name: "Add 10 variables" }));
    await screen.findByRole("button", { name: "Reveal KEY_9" });
    expect(screen.getAllByRole("row")).toHaveLength(12);
  });
  it("sends a project's variables to that project's own page, for projects on this computer", async () => {
    const onOpenProject = vi.fn();
    render(<EnvironmentSettings onOpenProject={onOpenProject} />);
    await screen.findByRole("button", { name: "Reveal API_KEY" });
    expect(screen.queryByRole("option", { name: /Remote/ })).toBeNull();
    fireEvent.change(screen.getByRole("combobox", { name: "Open the variables of a project" }), { target: { value: "/repo" } });
    expect(onOpenProject).toHaveBeenCalledWith("/repo");
    // One home for them: they are not also listed here.
    expect(screen.queryByRole("region", { name: "Environment of App" })).toBeNull();
  });
  it("loads a file into a project's variables only after a review", async () => {
    render(<RepositoryEnvironmentSettings projectPath="/repo" />);
    const repository = within(await screen.findByRole("region", { name: "Environment of App" }));
    await repository.findByRole("button", { name: "Reveal REPO_KEY" });
    expect(repository.queryByRole("button", { name: "Edit API_KEY" })).toBeNull();
    open.mockResolvedValue("/repo/.env");
    fireEvent.click(repository.getByRole("button", { name: "Load from .env file" }));
    const dialog = within(await screen.findByRole("dialog"));
    expect(invoke).toHaveBeenCalledWith("environment_read_file", { projectPath: "/repo", path: "/repo/.env" });
    expect(values["/repo"].FROM_FILE).toBeUndefined();
    fireEvent.click(dialog.getByRole("button", { name: "Add 1 variable" }));
    await repository.findByText("loaded");
    expect(values["/repo"].FROM_FILE).toBe("loaded");
    expect(values.user.FROM_FILE).toBeUndefined();
  });
  it("keeps secret-looking values in the Keychain by default and stores others plainly", async () => {
    await ready();
    expect(screen.getByRole("columnheader", { name: "Applies to" })).toBeTruthy();
    expect(screen.getByRole("cell", { name: "All projects" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Paste KEY=VALUE" }));
    let dialog = within(screen.getByRole("dialog"));
    const keychain = dialog.getByRole("checkbox", { name: "Keep values that look like secrets in the keyring" }) as HTMLInputElement;
    expect(keychain.checked).toBe(true);
    expect((dialog.getByRole("combobox", { name: "Applies to" }) as HTMLSelectElement).value).toBe("");
    fireEvent.change(dialog.getByLabelText("Variables"), { target: { value: "SENTRY_AUTH_TOKEN=sntrys_eyJpYXQiOjE3\nVITE_RELAY_URL=wss://relay.dev.example\n2FA_SEED=JBSWY3DPEHPK3PXP\nPOSTHOG_KEY=phc_8Qm2xR7tLw0" } });
    const detected = within(dialog.getByRole("list", { name: "Detected variables" }));
    expect(detected.getAllByRole("listitem").map((item) => item.textContent)).toEqual(["SENTRY_AUTH_TOKENsecret", "VITE_RELAY_URL", "2FA_SEEDline 3: starts with a digit", "POSTHOG_KEYsecret"]);
    expect(dialog.getByRole("status").textContent).toBe("1 line skipped");
    // A detected variable can be left out.
    fireEvent.click(detected.getByRole("checkbox", { name: "POSTHOG_KEY" }));
    expect((detected.getByRole("checkbox", { name: "Line 3 skipped" }) as HTMLInputElement).disabled).toBe(true);
    fireEvent.click(dialog.getByRole("button", { name: "Add 2 variables" }));
    await screen.findByText("wss://relay.dev.example");
    const sent = invoke.mock.calls.find(([command]) => command === "environment_save")![1];
    expect(sent.inputs).toEqual([{ name: "SENTRY_AUTH_TOKEN", value: "sntrys_eyJpYXQiOjE3", secret: true }, { name: "VITE_RELAY_URL", value: "wss://relay.dev.example", secret: false }]);
    expect(screen.queryByRole("button", { name: "Reveal VITE_RELAY_URL" })).toBeNull();
    expect(screen.queryByText("sntrys_eyJpYXQiOjE3")).toBeNull();
    // Off: this save stores even a secret-looking value plainly.
    fireEvent.click(screen.getByRole("button", { name: "Add variable" }));
    dialog = within(screen.getByRole("dialog"));
    fireEvent.click(dialog.getByRole("checkbox", { name: "Keep values that look like secrets in the keyring" }));
    fireEvent.change(dialog.getByLabelText("Name"), { target: { value: "OTHER_TOKEN" } });
    fireEvent.change(dialog.getByLabelText("Value"), { target: { value: "visible" } });
    expect(dialog.getByText(/stored in TerminalX's settings/)).toBeTruthy();
    fireEvent.click(dialog.getByRole("button", { name: "Save variable" }));
    await screen.findByText("visible");
    expect(invoke.mock.calls.filter(([command]) => command === "environment_save").at(-1)![1].inputs).toEqual([{ name: "OTHER_TOKEN", value: "visible", secret: false }]);
    // The next sheet starts with the box ticked again.
    fireEvent.click(screen.getByRole("button", { name: "Add variable" }));
    expect((within(screen.getByRole("dialog")).getByRole("checkbox") as HTMLInputElement).checked).toBe(true);
  });
  it("saves pasted variables to the project chosen under Applies to", async () => {
    await ready();
    fireEvent.click(screen.getByRole("button", { name: "Paste KEY=VALUE" }));
    const dialog = within(screen.getByRole("dialog"));
    fireEvent.change(dialog.getByLabelText("Variables"), { target: { value: "REPO_KEY=again\nNEW_ONE=x" } });
    expect(dialog.queryByText(/already set here/)).toBeNull();
    fireEvent.change(dialog.getByRole("combobox", { name: "Applies to" }), { target: { value: "/repo" } });
    // REPO_KEY is already set in that project.
    await dialog.findByText("line 1: already set here");
    fireEvent.click(dialog.getByRole("button", { name: "Add 1 variable" }));
    await waitFor(() => expect(values["/repo"].NEW_ONE).toBe("x"));
    expect(values.user.NEW_ONE).toBeUndefined();
  });
  it("lists what TerminalX sets itself, including the workspace port block and GITHUB_TOKEN", async () => {
    await ready();
    const own = screen.getByText(/Variables TerminalX sets itself/).closest("details")!;
    expect(own.textContent).toContain("TERMINALX_PORT");
    expect(own.textContent).toContain("TERMINALX_PORTS");
    expect(own.textContent).toContain("GITHUB_TOKEN");
    expect(own.textContent).not.toContain("do not allocate an environment variable");
  });
  it("renders Secrets agents can use but not see and Variables with clean copy and borderless rows", async () => {
    await ready();
    expect(SETTINGS_SECTIONS.environment.subtitle).toBe("Keys and settings your agents and terminals can use.");
    expect(screen.getByRole("heading", { name: "Secrets agents can use but not see" })).toBeTruthy();
    expect(screen.getByText("TerminalX adds the real key only when a request goes to a site you chose.")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Variables" })).toBeTruthy();
    expect(screen.getByText("Agents can read these.")).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/in process|non-HTTP|Proxy only/i);

    const secretRow = await screen.findByText("STRIPE_SECRET_KEY");
    const rowItem = secretRow.closest("li")!;
    expect(rowItem.textContent).toContain("Sent only to api.stripe.com · App");
    expect(rowItem.textContent).toContain("1Password");
    expect(within(rowItem).queryByRole("switch")).toBeNull();
    expect(rowItem.querySelector(".tx-row-actions")).toBeTruthy();
    expect(within(rowItem).getByRole("button", { name: "Edit STRIPE_SECRET_KEY" })).toBeTruthy();
    expect(within(rowItem).getByRole("button", { name: "Remove STRIPE_SECRET_KEY" })).toBeTruthy();
  });
  it("validates, adds, edits, and removes host-scoped proxied secrets", async () => {
    await ready();
    fireEvent.click(screen.getByRole("button", { name: "Add secret" }));
    const dialog = within(screen.getByRole("dialog"));
    fireEvent.change(dialog.getByLabelText("Environment variable name"), { target: { value: "OPENAI_API_KEY" } });
    fireEvent.change(dialog.getByLabelText("Allowed sites"), { target: { value: "*.openai.com" } });
    expect(dialog.getByRole("alert").textContent).toMatch(/wildcard|exact/i);

    fireEvent.change(dialog.getByLabelText("Allowed sites"), { target: { value: "api.openai.com" } });
    fireEvent.change(dialog.getByLabelText("Secret value"), { target: { value: "sk_test_never_shown_in_row" } });
    fireEvent.click(dialog.getByRole("button", { name: "Save secret" }));
    await screen.findByText("OPENAI_API_KEY");
    expect(screen.queryByText("sk_test_never_shown_in_row")).toBeNull();
    expect(screen.getByText("Sent only to api.openai.com · All projects")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Edit STRIPE_SECRET_KEY" }));
    const editDialog = within(await screen.findByRole("dialog"));
    fireEvent.change(editDialog.getByLabelText("Allowed sites"), { target: { value: "api.stripe.com, files.stripe.com" } });
    fireEvent.click(editDialog.getByRole("button", { name: "Save secret" }));
    await screen.findByText("Sent only to api.stripe.com, files.stripe.com · App");

    fireEvent.click(screen.getByRole("button", { name: "Remove STRIPE_SECRET_KEY" }));
    await waitFor(() => expect(confirmInApp).toHaveBeenCalledWith(expect.objectContaining({ title: "Remove STRIPE_SECRET_KEY?" })));
    await waitFor(() => expect(screen.queryByText("STRIPE_SECRET_KEY")).toBeNull());
  });
  it("masks sensitive-looking values like credentialed DATABASE_URL in Variables by default with an eye toggle", async () => {
    values.user.DATABASE_URL = "postgres://admin:s3cret@db.internal:5432/app";
    plain.add("user:DATABASE_URL");
    await ready();
    expect(screen.queryByText("postgres://admin:s3cret@db.internal:5432/app")).toBeNull();
    const revealBtn = screen.getByRole("button", { name: "Reveal DATABASE_URL" });
    fireEvent.click(revealBtn);
    await screen.findByText("postgres://admin:s3cret@db.internal:5432/app");
    fireEvent.click(screen.getByRole("button", { name: "Hide DATABASE_URL" }));
    expect(screen.queryByText("postgres://admin:s3cret@db.internal:5432/app")).toBeNull();
  });
  it("keeps the sheet open and reports failed writes", async () => {
    await ready();
    const original = invoke.getMockImplementation()!;
    invoke.mockImplementation((command, args) => command === "environment_save" ? Promise.reject("Keychain unavailable") : original(command, args));
    fireEvent.click(screen.getByRole("button", { name: "Add variable" }));
    const dialog = within(screen.getByRole("dialog"));
    fireEvent.change(dialog.getByLabelText("Name"), { target: { value: "KEY" } });
    fireEvent.click(dialog.getByRole("button", { name: "Save variable" }));
    await waitFor(() => expect(dialog.getByRole("alert").textContent).toBe("Keychain unavailable"));
    expect(values.user.KEY).toBeUndefined();
  });
  it("waits for the runtime revision before reporting a save as ready", async () => {
    await ready();
    const original = invoke.getMockImplementation()!;
    let finish!: (ready: boolean) => void;
    invoke.mockImplementation(async (command, args) => {
      const result = await original(command, args);
      return command === "environment_save" ? new Promise<boolean>((resolve) => { finish = resolve; }) : result;
    });
    fireEvent.click(screen.getByRole("button", { name: "Add variable" }));
    const dialog = within(screen.getByRole("dialog"));
    fireEvent.change(dialog.getByLabelText("Name"), { target: { value: "KEY" } });
    fireEvent.click(dialog.getByRole("button", { name: "Save variable" }));
    await waitFor(() => expect(finish).toBeTypeOf("function"));
    expect((dialog.getByRole("button", { name: "Save variable" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByRole("status")).toBeNull();
    finish(true);
    await screen.findByRole("button", { name: "Reveal KEY" });
    expect(screen.getByRole("status").textContent).toContain("Restart to apply");
  });
  it("distinguishes a successful save from an unavailable runtime cache", async () => {
    await ready();
    const original = invoke.getMockImplementation()!;
    invoke.mockImplementation(async (command, args) => {
      const result = await original(command, args);
      return command === "environment_delete" ? false : result;
    });
    fireEvent.click(screen.getByRole("button", { name: "Delete API_KEY" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Reveal API_KEY" })).toBeNull());
    expect(screen.getByRole("status").textContent).toContain("Saved, but environment overrides are not ready");
  });
});
