import { describe, expect, it } from "vitest";
import { TERMINALX_VARIABLES, appliesTo, documentedVariables, environmentNameError, formatProxiedSecretSubtitle, looksSecret, looksSensitiveValue, parseLocalEnv, parseProxyHosts, validateOpSecretUri, validateProxyHost, withStorage, type EnvironmentRow, type ProxiedSecretRule } from "./localEnvironment";

describe("local environment paste", () => {
  it("imports ten lines including secrets and equals signs literally", () => {
    const text = Array.from({ length: 10 }, (_, i) => `API_KEY_${i}=secret=${i}`).join("\n");
    const parsed = parseLocalEnv(text);
    expect(parsed.skipped).toEqual([]);
    expect(parsed.inputs).toHaveLength(10);
    expect(parsed.inputs[9]).toEqual({ name: "API_KEY_9", value: "secret=9" });
  });
  it("reports every invalid line without echoing values and keeps valid lines", () => {
    const { inputs, skipped } = parseLocalEnv("# comment\nGOOD=one\nbad=sensitive\nGOOD=duplicate\nTERMINALX_NEXT_TOKEN=secret\nEMPTY=\nEXISTING=value\nNO_EQUALS\n2FA_SEED=x", ["EXISTING"]);
    expect(inputs).toEqual([{ name: "GOOD", value: "one" }, { name: "EMPTY", value: "" }]);
    expect(skipped).toEqual([
      { line: 3, name: "bad", reason: "has lowercase letters" },
      { line: 4, name: "GOOD", reason: "listed twice" },
      { line: 5, name: "TERMINALX_NEXT_TOKEN", reason: "reserved by TerminalX" },
      { line: 7, name: "EXISTING", reason: "already set here" },
      { line: 8, name: "", reason: "no = sign" },
      { line: 9, name: "2FA_SEED", reason: "starts with a digit" },
    ]);
    expect(JSON.stringify(skipped)).not.toMatch(/sensitive|duplicate|secret|NO_EQUALS/);
    // A bare base64 token splits at its padding: its body is not shown as a name.
    expect(parseLocalEnv("dGhpcyBpcyBhIHNlY3JldA==\nsk-Live9xQ=abc").skipped).toEqual([
      { line: 1, name: "", reason: "has lowercase letters" },
      { line: 2, name: "", reason: "only A-Z, 0-9 and _ allowed" },
    ]);
  });
  it("accepts comments, export, CRLF, quoted whitespace and literal substitutions", () => {
    expect(parseLocalEnv("export A=' a b ' # note\r\nB=\"$HOME\"\nC=$(touch something)\nD=hello # comment\nE=url#fragment")).toEqual({ inputs: [
      { name: "A", value: " a b " }, { name: "B", value: "$HOME" }, { name: "C", value: "$(touch something)" }, { name: "D", value: "hello" }, { name: "E", value: "url#fragment" },
    ], skipped: [], lines: [1, 2, 3, 4, 5] });
  });
  it("rejects unterminated quotes, NUL and reserved names", () => {
    expect(parseLocalEnv("A='oops\nB=bad\0value").skipped.map((s) => s.reason)).toEqual(["unmatched quotes", "value has a NUL or is over 64 KiB"]);
    for (const name of ["HOME", "LD_PRELOAD", "DYLD_INSERT_LIBRARIES", "DYLD_LIBRARY_PATH", "PATH", "RACCOON", "RACCOON_HOOK_TOKEN", "CODEX_HOME", "TERM", "CLAUDECODE", "lower", "1BAD"]) expect(environmentNameError(name)).toBeTruthy();
    for (const name of ["_KEY", "API_KEY", "PORT", "DATABASE_URL"]) expect(environmentNameError(name)).toBeNull();
  });
});

describe("secret detection", () => {
  it("treats secret names, credential shapes and long random strings as secrets", () => {
    for (const [name, value] of [
      ["API_KEY", "x"], ["GH_TOKEN", "short"], ["STRIPE_SECRET_KEY", ""], ["DB_PASSWORD", "hunter2"], ["SENTRY_DSN", "https://abc@o1.ingest.sentry.io/1"],
      ["POSTHOG_KEY", "phc_8Qm2"], ["AWS_SECRET_ACCESS_KEY", "a"], ["GITHUBTOKEN", "a"], ["2FA_SEED", "JBSWY3DPEHPK3PXP"], ["MY_APIKEY", "a"],
      ["ANYTHING", "sk-ant-api03-abc"], ["ANYTHING", "ghp_abcdefghijklmnop"], ["ANYTHING", "AKIAIOSFODNN7EXAMPLE"], ["ANYTHING", "xoxb-1234-5678"],
      ["ANYTHING", "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig"], ["ANYTHING", "-----BEGIN OPENSSH PRIVATE KEY-----"],
      ["DATABASE_URL", "postgres://admin:s3cret@db.internal:5432/app"], ["RANDOM", "q8Zr2LkW9vXa7TnB4mYc1PdE6sHf"],
    ]) expect(looksSecret(name, value), `${name}=${value}`).toBe(true);
  });
  it("leaves ordinary configuration plain", () => {
    for (const [name, value] of [
      ["NODE_OPTIONS", "--max-old-space-size=8192"], ["PNPM_HOME", "/Users/me/Library/pnpm"], ["DATABASE_URL", "postgres://localhost:5432/dev"],
      ["VITE_RELAY_URL", "wss://relay.dev.terminalx.ai"], ["PORT", "3000"], ["KEYBOARD_LAYOUT", "us"], ["MONKEY", "banana"], ["AWS_REGION", "us-east-1"],
      ["EMPTY", ""], ["COMMIT", "0123456789abcdef0123456789abcdef01234567"], ["LOG_LEVEL", "debug"], ["GREETING", "hello world this is long text"],
    ]) expect(looksSecret(name, value), `${name}=${value}`).toBe(false);
  });
  it("stores everything plainly when the Keychain switch is off", () => {
    const inputs = [{ name: "API_KEY", value: "a" }, { name: "PORT", value: "3000" }];
    expect(withStorage(inputs, true).map((i) => i.secret)).toEqual([true, false]);
    expect(withStorage(inputs, false).map((i) => i.secret)).toEqual([false, false]);
  });
});

describe("sources and documented variables", () => {
  const rows: EnvironmentRow[] = [
    { name: "DATABASE_URL", scope: "user", overridden: true },
    { name: "DATABASE_URL", scope: "repository", overridden: false },
    { name: "LOCAL_ONLY", scope: "repository", overridden: false },
    { name: "SHARED", scope: "repositoryShared", overridden: false },
    { name: "LOCAL_FILE", scope: "repositoryLocal", overridden: false },
    { name: "NODE_OPTIONS", scope: "user", overridden: false },
    { name: "OPENAI_BASE_URL", scope: "repositoryShared", overridden: false },
  ];
  it("says where a value comes from and what it overrides", () => {
    const label = (name: string, scope: EnvironmentRow["scope"]) => appliesTo(rows.find((r) => r.name === name && r.scope === scope)!, rows, "repository");
    expect(label("DATABASE_URL", "user")).toBe("from Personal");
    expect(label("DATABASE_URL", "repository")).toBe("overrides Personal");
    expect(label("LOCAL_ONLY", "repository")).toBe("This project");
    expect(label("SHARED", "repositoryShared")).toBe(".terminalx/settings.json");
    expect(label("LOCAL_FILE", "repositoryLocal")).toBe(".terminalx/settings.local.json");
    expect(appliesTo({ name: "A", scope: "user", overridden: false }, [], "personal")).toBe("All projects");
    expect(appliesTo({ name: "A", scope: "user", overridden: false, overriddenIn: ["/code/app/.git", "/code/x/.git"] }, [], "personal", [{ name: "App", path: "/code/app" }])).toBe("overridden in App, x");
  });
  it("lists the agents' variables, then the repository files' names, with where each is set", () => {
    const documented = documentedVariables([...rows, { name: "ANTHROPIC_API_KEY", scope: "user", overridden: false }]);
    const status = Object.fromEntries(documented.map((d) => [d.name, d.status]));
    expect(status.ANTHROPIC_API_KEY).toBe("Set in Personal");
    expect(status.OPENAI_API_KEY).toBe("Not set");
    expect(status.OPENAI_BASE_URL).toBe("Set in .terminalx/settings.json");
    expect(documented.slice(-2).map((d) => [d.name, d.status, d.description])).toEqual([["LOCAL_FILE", "Set in .terminalx/settings.local.json", null], ["SHARED", "Set in .terminalx/settings.json", null]]);
    expect(documented.filter((d) => d.name === "OPENAI_BASE_URL")).toHaveLength(1);
  });
  it("names the port block and managed GITHUB_TOKEN among what TerminalX sets", () => {
    const names = TERMINALX_VARIABLES.flatMap((v) => v.names.split(", "));
    expect(names).toEqual(expect.arrayContaining(["TERMINALX_PORT", "TERMINALX_PORTS", "RACCOON_SESSION_ID", "TERMINALX_NEXT_TOKEN", "CODEX_HOME", "GITHUB_TOKEN"]));
    for (const entry of TERMINALX_VARIABLES) {
      if (entry.reserved === false) continue;
      for (const name of entry.names.split(", ")) expect(environmentNameError(name), name).toBeTruthy();
    }
  });
});

describe("proxied secret helpers and sensitive value detection", () => {
  it("validates exact lowercase host allowlists and rejects wildcards, IPs, localhost, and empty", () => {
    expect(parseProxyHosts("API.Stripe.COM, api.stripe.com\nfiles.stripe.com")).toEqual({
      hosts: ["api.stripe.com", "files.stripe.com"],
      error: null,
    });
    expect(parseProxyHosts("   ").error).toBeTruthy();
    for (const bad of ["", "*.stripe.com", "localhost", "api.localhost", "127.0.0.1", "::1", "https://api.stripe.com", "api.stripe.com:443", "api.stripe.com/v1", "intranet"]) {
      expect(validateProxyHost(bad), bad).toBeTruthy();
    }
  });

  it("validates 1Password op:// secret URIs", () => {
    expect(validateOpSecretUri("op://Engineering/Stripe/api_key")).toBeNull();
    expect(validateOpSecretUri("op://Engineering/Stripe/Prod/api_key")).toBeNull();
    for (const bad of ["", "https://1password.com", "op://vault/item", "op://vault/../field", "op://vault/item/field?x=1"]) {
      expect(validateOpSecretUri(bad), bad).toBeTruthy();
    }
  });

  it("formats proxied secret row subtitles with hosts and project scope", () => {
    const rule: ProxiedSecretRule = {
      id: "r1",
      envName: "STRIPE_SECRET_KEY",
      source: { kind: "onePassword", opUri: "op://Engineering/Stripe/api_key" },
      hosts: ["api.stripe.com"],
      headerName: "authorization",
      headerPrefix: "Bearer ",
      projects: ["/code/storefront"],
    };
    expect(formatProxiedSecretSubtitle(rule, [{ name: "storefront", path: "/code/storefront" }])).toBe("Sent only to api.stripe.com · storefront");
    expect(formatProxiedSecretSubtitle({ ...rule, projects: [] }, [])).toBe("Sent only to api.stripe.com · All projects");
  });

  it("flags sensitive-looking values like credentialed DATABASE_URL while leaving plain local URLs visible", () => {
    expect(looksSensitiveValue("postgres://admin:s3cret@db.internal:5432/app")).toBe(true);
    expect(looksSensitiveValue("sk_live_abcdefghijklmno")).toBe(true);
    expect(looksSensitiveValue("postgres://localhost:5432/dev")).toBe(false);
    expect(looksSensitiveValue("visible")).toBe(false);
  });
});
