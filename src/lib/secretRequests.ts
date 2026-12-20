/**
 * Runtime 1Password secret request approval helper (PRO-619).
 *
 * Bridges live `secret_request` pending asks in the Chat approval flow to
 * desktop Tauri commands:
 * - `parse_op_secret_ref` — strict `op://<vault>/<item>[/<section>]/<field>` parsing
 * - `evaluate_dpop_scope_narrowing` — monotonic RFC 9449 DPoP scope attenuation check
 * - `resolve_approved_secret_env` — on-demand 1Password read into a short-lived, single-use
 *   in-memory handle stored inside Rust's zeroizing `ApprovedSecretHandleStore`
 * - `revoke_secret_handle` / `check_secret_provider_status`
 *
 * On approval, only the opaque `handleId` is handed to `respond_permission` so
 * TerminalX binds it to the authorized session/tab for isolated child-process env
 * injection and automatic `[REDACTED]` output scrubbing.
 *
 * Security invariant: raw secret values (`secret`, `value`, `rawSecret`, `plaintext`,
 * `token`, `password`, etc.) are NEVER returned over IPC or copied into UI metadata, DOM, or transcripts.
 */
import { invoke } from "@tauri-apps/api/core";
import type { PendingAsk } from "@/lib/transcript";
import {
  isValidOpSecretUri,
  isValidTargetEnvVar,
  type SecretRequestCardData,
} from "@/components/session/SecretRequestCard";

export interface OpSecretRef {
  vault: string;
  item: string;
  section?: string;
  field: string;
}

export interface ScopeNarrowingDecision {
  allowed: boolean;
  strictSubset: boolean;
  grantedScopes: string[];
  escalatedScopes: string[];
  reason?: string;
}

export interface SecretRequestScopeCheck {
  parentScopes: string[];
  requestedScopes: string[];
}

export interface SecretProviderStatus {
  available: boolean;
  provider: string;
  message: string;
}

/**
 * Strictly secret-free metadata returned by `resolve_approved_secret_env`.
 * Raw secret bytes stay inside Rust's zeroizing `ApprovedSecretHandleStore`.
 */
export interface ResolvedSecretHandleMetadata {
  readonly handleId: string;
  readonly requestId: string;
  readonly envVar: string;
  readonly opUri: string;
  readonly provider: string;
  readonly expiresAtMs: number;
  readonly injectedIntoChildEnv: boolean;
}

export type SecretApprovalValidationResult =
  | {
      ok: true;
      parsedRef: OpSecretRef | null;
      scopeDecision: ScopeNarrowingDecision | null;
      resolvedHandle: ResolvedSecretHandleMetadata;
    }
  | {
      ok: false;
      error: string;
    };

const SECRET_REQUEST_TOOL_RE =
  /^(?:secret_request|terminalx_secrets\.secret_request|mcp__[a-z0-9_-]*(?:secret|1password)[a-z0-9_-]*__secret_request)$/i;

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function pickString(record: Record<string, unknown> | null, keys: readonly string[]): string {
  if (!record) return "";
  for (const key of keys) {
    const candidate = record[key];
    if (typeof candidate === "string" && candidate.trim().length > 0) {
      return candidate;
    }
  }
  return "";
}

function pickStringArray(record: Record<string, unknown> | null, keys: readonly string[]): string[] | null {
  if (!record) return null;
  for (const key of keys) {
    const candidate = record[key];
    if (Array.isArray(candidate) && candidate.every((item) => typeof item === "string")) {
      return [...candidate];
    }
  }
  return null;
}

/**
 * Returns true when a live `PendingAsk` represents an interactive 1Password
 * `secret_request` approval.
 */
export function isSecretRequestAsk(ask: PendingAsk): boolean {
  if (ask.kind !== "permission") return false;
  if (ask.toolName && SECRET_REQUEST_TOOL_RE.test(ask.toolName.trim())) {
    return true;
  }
  const input = asRecord(ask.input);
  if (!input) return false;
  const kind = input.kind ?? input.type;
  if (kind === "secret_request") {
    return true;
  }
  const hasOpUri = typeof input.opUri === "string" || typeof input.op_uri === "string";
  const hasEnvVar = typeof input.envVar === "string" || typeof input.env_var === "string";
  return hasOpUri && hasEnvVar && Boolean(ask.toolName?.toLowerCase().includes("secret"));
}

/**
 * Extracts strictly display-only metadata from a `secret_request` ask.
 * Never copies raw secret properties (`secret`, `value`, `rawSecret`, `plaintext`, etc.).
 */
export function extractSecretRequestData(ask: PendingAsk): SecretRequestCardData | null {
  if (!isSecretRequestAsk(ask)) return null;
  const input = asRecord(ask.input);
  const opUri = pickString(input, ["opUri", "op_uri", "secretRef", "secret_ref", "uri"]);
  const envVar = pickString(input, ["envVar", "env_var", "targetEnvVar", "target_env_var"]);
  const command = pickString(input, ["command", "cmd"]) || ask.title || "";
  const reason =
    pickString(input, ["reason", "justification"]) ||
    ask.reason ||
    ask.description ||
    "";
  const requestingAgent =
    pickString(input, ["requestingAgent", "requesting_agent", "agent"]) ||
    ask.agentType ||
    ask.agentId ||
    undefined;

  const safe: SecretRequestCardData = {
    requestId: ask.requestId,
    opUri,
    envVar,
    command,
    reason,
    ...(requestingAgent ? { requestingAgent } : {}),
  };
  return Object.freeze(safe);
}

/**
 * Extracts optional parent & requested DPoP scopes attached to a delegated
 * `secret_request` ask so monotonic scope attenuation can be enforced.
 */
export function extractSecretRequestScopes(ask: PendingAsk): SecretRequestScopeCheck | null {
  const input = asRecord(ask.input);
  const parentScopes = pickStringArray(input, ["parentScopes", "parent_scopes"]);
  const requestedScopes = pickStringArray(input, ["requestedScopes", "requested_scopes"]);
  if (!parentScopes || !requestedScopes) return null;
  return { parentScopes, requestedScopes };
}

/**
 * Maps a `SecretRequestCard` approve/deny decision to the matching option ID on
 * the underlying `PendingAsk` (falling back to `"allow"` / `"deny"`).
 */
export function resolveSecretRequestOptionId(
  ask: PendingAsk,
  decision: "approve" | "deny",
): string {
  const options = ask.options ?? [];
  if (decision === "approve") {
    const match = options.find(
      (opt) =>
        opt.kind === "allow_once" ||
        opt.kind === "allow_session" ||
        opt.kind === "allow_always" ||
        /^allow/i.test(opt.id) ||
        /^approve/i.test(opt.id),
    );
    return match?.id ?? "allow";
  }
  const match = options.find(
    (opt) =>
      opt.kind === "deny" ||
      /^deny/i.test(opt.id) ||
      /^reject/i.test(opt.id),
  );
  return match?.id ?? "deny";
}

// ---------------------------------------------------------------------------
// Desktop Tauri IPC Wrappers
// ---------------------------------------------------------------------------

export async function invokeParseOpSecretRef(uri: string): Promise<OpSecretRef> {
  return invoke<OpSecretRef>("parse_op_secret_ref", { uri });
}

export async function invokeEvaluateDpopScopeNarrowing(
  parentScopes: string[],
  requestedScopes: string[],
): Promise<ScopeNarrowingDecision> {
  return invoke<ScopeNarrowingDecision>("evaluate_dpop_scope_narrowing", {
    parentScopes,
    requestedScopes,
  });
}

export async function invokeCheckSecretProviderStatus(): Promise<SecretProviderStatus> {
  return invoke<SecretProviderStatus>("check_secret_provider_status");
}

function sanitizeResolvedHandleMetadata(raw: unknown): ResolvedSecretHandleMetadata | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const handleId = typeof rec.handleId === "string" ? rec.handleId.trim() : "";
  const requestId = typeof rec.requestId === "string" ? rec.requestId.trim() : "";
  const envVar = typeof rec.envVar === "string" ? rec.envVar.trim() : "";
  const opUri = typeof rec.opUri === "string" ? rec.opUri.trim() : "";
  const provider = typeof rec.provider === "string" ? rec.provider.trim() : "";
  const expiresAtMs = typeof rec.expiresAtMs === "number" && Number.isFinite(rec.expiresAtMs) ? rec.expiresAtMs : 0;
  const injectedIntoChildEnv = rec.injectedIntoChildEnv === true;
  if (!handleId || !envVar || !opUri) return null;
  return Object.freeze({
    handleId,
    requestId,
    envVar,
    opUri,
    provider: provider || "1password-cli",
    expiresAtMs,
    injectedIntoChildEnv,
  });
}

export async function invokeResolveApprovedSecretEnv(
  data: SecretRequestCardData,
  scopes?: SecretRequestScopeCheck | null,
): Promise<ResolvedSecretHandleMetadata | null> {
  const raw = await invoke<ResolvedSecretHandleMetadata | undefined>(
    "resolve_approved_secret_env",
    {
      requestId: data.requestId,
      opUri: data.opUri,
      envVar: data.envVar,
      command: data.command,
      reason: data.reason,
      parentScopes: scopes?.parentScopes ?? null,
      requestedScopes: scopes?.requestedScopes ?? null,
    },
  );
  return sanitizeResolvedHandleMetadata(raw);
}

export async function invokeRevokeSecretHandle(handleId: string): Promise<boolean> {
  return invoke<boolean>("revoke_secret_handle", { handleId });
}

/**
 * Validates and resolves a pending `secret_request` before approving it:
 * 1. Local URI + protected env-var check
 * 2. Rust `parse_op_secret_ref` validation
 * 3. Optional Rust `evaluate_dpop_scope_narrowing` check for delegated sub-agents
 * 4. Rust `resolve_approved_secret_env`: resolves the secret from 1Password into a
 *    short-lived, single-use handle inside Rust's zeroizing handle store
 */
export async function validateSecretApproval(
  data: SecretRequestCardData,
  scopes?: SecretRequestScopeCheck | null,
): Promise<SecretApprovalValidationResult> {
  if (!isValidOpSecretUri(data.opUri)) {
    return {
      ok: false,
      error: "Invalid 1Password reference URI. Expected op://<vault>/<item>[/<section>]/<field>.",
    };
  }
  if (!isValidTargetEnvVar(data.envVar)) {
    return {
      ok: false,
      error: "Target environment variable name is invalid or protected.",
    };
  }

  let parsedRef: OpSecretRef | null = null;
  try {
    const parsed = await invokeParseOpSecretRef(data.opUri);
    if (parsed && typeof parsed === "object") {
      parsedRef = parsed;
    }
  } catch (error) {
    return {
      ok: false,
      error: typeof error === "string" ? error : error instanceof Error ? error.message : "Invalid 1Password reference.",
    };
  }

  let scopeDecision: ScopeNarrowingDecision | null = null;
  if (scopes && (scopes.parentScopes.length > 0 || scopes.requestedScopes.length > 0)) {
    try {
      const decision = await invokeEvaluateDpopScopeNarrowing(
        scopes.parentScopes,
        scopes.requestedScopes,
      );
      if (decision && typeof decision === "object") {
        scopeDecision = decision;
        if (!decision.allowed) {
          return {
            ok: false,
            error:
              decision.reason ||
              (decision.escalatedScopes?.length
                ? `Scope escalation denied: ${decision.escalatedScopes.join(", ")}`
                : "Requested scopes violate monotonic DPoP scope narrowing."),
          };
        }
      }
    } catch (error) {
      return {
        ok: false,
        error:
          typeof error === "string"
            ? error
            : error instanceof Error
              ? error.message
              : "Failed to verify DPoP scope narrowing.",
      };
    }
  }

  let resolvedHandle: ResolvedSecretHandleMetadata | null = null;
  try {
    resolvedHandle = await invokeResolveApprovedSecretEnv(data, scopes);
  } catch (error) {
    return {
      ok: false,
      error:
        typeof error === "string"
          ? error
          : error instanceof Error
            ? error.message
            : "1Password could not read this secret. Unlock 1Password and try again.",
    };
  }

  if (!resolvedHandle) {
    return {
      ok: false,
      error:
        "1Password could not read this secret. Unlock 1Password and try again.",
    };
  }

  return { ok: true, parsedRef, scopeDecision, resolvedHandle };
}
