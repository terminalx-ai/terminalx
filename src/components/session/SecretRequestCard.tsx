import { useId, useRef, useState, type ReactNode } from "react";
import { EyeOff, Info, KeyRound } from "@/icons";
import { Button } from "@/components/ui/button";
import { Chip } from "@/components/ui/chip";
import { cn } from "@/lib/cn";
import type { ToolCall } from "@/lib/transcript";

export type SecretRequestCardState = "pending" | "approved" | "denied" | "expired";

/**
 * Display-only metadata for a 1Password secret injection request (PRO-619).
 *
 * Raw secret values are forbidden at both the type level and runtime boundary:
 * resolved secrets flow directly from 1Password into an isolated child process
 * environment in Rust and never pass through React state or the DOM.
 */
export interface SecretRequestCardData {
  readonly requestId: string;
  /** Validated 1Password URI (`op://<vault>/<item>[/<section>]/<field>`). */
  readonly opUri: string;
  /** Environment variable injected into the isolated child process on approval. */
  readonly envVar: string;
  /** Command requesting the secret. */
  readonly command: string;
  /** Operator-visible justification for requesting the secret. */
  readonly reason: string;
  /** Optional label identifying the requesting agent. */
  readonly requestingAgent?: string;
  /** Forbidden: raw secret values must never be passed to the UI. */
  readonly secret?: never;
  /** Forbidden: raw secret values must never be passed to the UI. */
  readonly value?: never;
  /** Forbidden: raw secret values must never be passed to the UI. */
  readonly rawSecret?: never;
  /** Forbidden: raw secret values must never be passed to the UI. */
  readonly plaintext?: never;
}

export type SecretRequestDecision = Readonly<{
  kind: "approve" | "deny";
  requestId: string;
  opUri: string;
  envVar: string;
}>;

export interface SecretRequestCardProps {
  readonly request: SecretRequestCardData;
  /** Missing or unrecognized state renders as unavailable, never implicitly pending. */
  readonly state?: SecretRequestCardState;
  readonly busy?: boolean;
  readonly blockedReason?: string | null;
  readonly aside?: ReactNode;
  readonly meta?: string | null;
  readonly scopes?: readonly string[];
  /** Increment to allow retrying a transient approval failure on the same `requestId`. */
  readonly attemptKey?: number;
  readonly onApprove?: (requestId: string) => void;
  readonly onDeny?: (requestId: string) => void;
  readonly onDecision?: (decision: SecretRequestDecision) => void;
}

export interface ParsedOpSecretUri {
  readonly vault: string;
  readonly item: string;
  readonly section?: string;
  readonly field: string;
}

const SECRET_REQUEST_TOOL_RE =
  /^(?:secret_request|secretrequest|inject_secret|1password_secret|onepassword_secret|op_secret_request|terminalx_secrets\.secret_request|terminalx\.secret\.(?:request|inject)|mcp__[a-z0-9_-]*(?:secret|1password|terminalx)[a-z0-9_-]*__(?:secret_request|inject_secret))$/i;

const FORBIDDEN_ENV_VARS = new Set([
  "BASH_ENV",
  "DYLD_FRAMEWORK_PATH",
  "DYLD_INSERT_LIBRARIES",
  "DYLD_LIBRARY_PATH",
  "ENV",
  "GIT_PROXY_COMMAND",
  "GIT_SSH_COMMAND",
  "IFS",
  "LD_AUDIT",
  "LD_LIBRARY_PATH",
  "LD_PRELOAD",
  "NODE_OPTIONS",
  "PATH",
  "PERL5OPT",
  "PYTHONPATH",
  "PYTHONSTARTUP",
  "RUBYOPT",
]);

const ENV_VAR_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const UNSAFE_CHAR_RE = /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g;

/** Validates `op://<vault>/<item>[/<section>]/<field>` without allowing traversal or queries. */
export function isValidOpSecretUri(uri: unknown): uri is string {
  if (typeof uri !== "string" || uri.length === 0 || uri !== uri.trim()) return false;
  if (!uri.startsWith("op://")) return false;
  const rest = uri.slice(5);
  if (rest.length === 0 || /[?#\\]/.test(rest)) return false;
  for (let i = 0; i < rest.length; i += 1) {
    const code = rest.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return false;
  }
  const segments = rest.split("/");
  if (segments.length !== 3 && segments.length !== 4) return false;
  return segments.every(
    (segment) =>
      segment.length > 0
      && segment.length <= 128
      && segment === segment.trim()
      && segment !== "."
      && segment !== "..",
  );
}

/** Parses a validated `op://<vault>/<item>[/<section>]/<field>` reference into safe display segments. */
export function parseOpSecretUri(uri: unknown): ParsedOpSecretUri | null {
  if (!isValidOpSecretUri(uri)) return null;
  const segments = uri.slice(5).split("/");
  if (segments.length === 3) {
    return { vault: segments[0], item: segments[1], field: segments[2] };
  }
  return { vault: segments[0], item: segments[1], section: segments[2], field: segments[3] };
}

/** Validates a POSIX target env var identifier and rejects protected loader/shell variables. */
export function isValidTargetEnvVar(name: unknown): name is string {
  if (typeof name !== "string" || !ENV_VAR_RE.test(name)) return false;
  return !FORBIDDEN_ENV_VARS.has(name.toUpperCase());
}

/** Whether a tool name explicitly identifies a 1Password secret injection request. */
export function isSecretRequestToolName(toolName?: string | null): boolean {
  if (typeof toolName !== "string") return false;
  return SECRET_REQUEST_TOOL_RE.test(toolName.trim());
}

function readRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function readStringField(record: Record<string, unknown>, ...keys: string[]): string {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim().length > 0) return value;
  }
  return "";
}

/** Reconstructs an `op://` URI from either a string field or Rust's serialized `OpSecretRef`. */
function extractOpUri(record: Record<string, unknown>): string {
  const direct = readStringField(record, "opUri", "op_uri", "secretUri", "secret_uri");
  if (direct) return direct;
  const ref = readRecord(record.secretRef ?? record.secret_ref);
  if (!ref) return "";
  const vault = readStringField(ref, "vault");
  const item = readStringField(ref, "item");
  const section = readStringField(ref, "section");
  const field = readStringField(ref, "field");
  if (!vault || !item || !field) return "";
  return section ? `op://${vault}/${item}/${section}/${field}` : `op://${vault}/${item}/${field}`;
}

function parseRequestState(raw: unknown, fallback: SecretRequestCardState, expiresAtMs?: unknown): SecretRequestCardState {
  const status = typeof raw === "string"
    ? raw
    : typeof readRecord(raw)?.status === "string"
      ? String(readRecord(raw)?.status)
      : null;
  if (status === "approved" || status === "denied" || status === "expired" || status === "pending") {
    if (status === "pending" && typeof expiresAtMs === "number" && Number.isFinite(expiresAtMs) && Date.now() >= expiresAtMs) {
      return "expired";
    }
    return status;
  }
  if (fallback === "pending" && typeof expiresAtMs === "number" && Number.isFinite(expiresAtMs) && Date.now() >= expiresAtMs) {
    return "expired";
  }
  return fallback;
}

/**
 * Extracts allowlisted metadata from a historical/in-flight 1Password secret tool call so
 * `ToolCallRow` renders `SecretRequestCard` and never exposes raw tool result text.
 */
export function extractSecretRequestFromToolCall(
  call: ToolCall,
  fallbackAgent?: string,
): { readonly data: SecretRequestCardData; readonly state: SecretRequestCardState } | null {
  const input = readRecord(call.input);
  const byToolName = isSecretRequestToolName(call.name);
  const opUri = input ? extractOpUri(input) : "";
  const envVar = input ? readStringField(input, "envVar", "env_var", "targetEnvVar", "target_env_var") : "";
  if (!byToolName && !(opUri && envVar)) return null;

  const command = (input ? readStringField(input, "command", "cmd") : "") || call.title?.trim() || "";
  const reason = (input ? readStringField(input, "reason", "justification", "description") : "") || "";
  const requestingAgent = (input ? readStringField(input, "requestingAgent", "requesting_agent", "agent") : "")
    || call.subagent?.label?.trim()
    || fallbackAgent?.trim()
    || undefined;
  const requestId = (input ? readStringField(input, "requestId", "request_id") : "") || call.callId;

  let derived: SecretRequestCardState = "pending";
  if (call.result) {
    if (call.result.isError) {
      derived = /expir/i.test(call.result.text) ? "expired" : "denied";
    } else {
      derived = "approved";
    }
  } else if (call.abandoned) {
    derived = "expired";
  }

  const state = parseRequestState(input?.status, derived, input?.expiresAtMs ?? input?.expires_at_ms);

  return {
    data: Object.freeze({
      requestId,
      opUri,
      envVar,
      command,
      reason,
      ...(requestingAgent ? { requestingAgent } : {}),
    }),
    state,
  };
}

function escapeUntrusted(value: unknown): string {
  if (typeof value !== "string" || value.length === 0) return "Unavailable";
  return value.replace(
    UNSAFE_CHAR_RE,
    (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

const STATUS_LABELS: Record<SecretRequestCardState, string> = {
  pending: "Waiting for approval",
  approved: "Approved",
  denied: "Denied",
  expired: "Expired",
};

const STATE_TEXT: Record<SecretRequestCardState, string> = {
  pending: "text-warning",
  approved: "text-success",
  denied: "text-destructive",
  expired: "text-muted-foreground",
};

export function SecretRequestCard({
  request,
  state,
  busy: externalBusy = false,
  blockedReason = null,
  aside,
  meta = null,
  scopes,
  attemptKey = 0,
  onApprove,
  onDeny,
  onDecision,
}: SecretRequestCardProps) {
  const id = useId();
  const decided = useRef(new Set<string>());
  const [, refresh] = useState(0);

  const requestId = typeof request.requestId === "string" ? request.requestId : "";
  const opUri = typeof request.opUri === "string" ? request.opUri : "";
  const envVar = typeof request.envVar === "string" ? request.envVar : "";
  const command = typeof request.command === "string" ? request.command : "";
  const reason = typeof request.reason === "string" ? request.reason : "";
  const requestingAgent = typeof request.requestingAgent === "string" && request.requestingAgent.trim().length > 0
    ? request.requestingAgent
    : null;

  const parsedUri = parseOpSecretUri(opUri);
  const validUri = parsedUri !== null;
  const validEnvVar = isValidTargetEnvVar(envVar);
  const complete = requestId.trim().length > 0
    && validUri
    && validEnvVar
    && command.trim().length > 0
    && reason.trim().length > 0;

  const blocked = Boolean(blockedReason);
  const decisionKey = `${requestId}:${attemptKey}`;
  const busy = externalBusy || decided.current.has(decisionKey);
  const hasApproveHandler = Boolean(onApprove || onDecision);
  const hasDenyHandler = Boolean(onDeny || onDecision);
  const validState = state && Object.hasOwn(STATUS_LABELS, state) ? state : null;
  const statusLabel = validState ? STATUS_LABELS[validState] : "Unavailable";
  const pillClass = validState ? STATE_TEXT[validState] : "text-muted-foreground";

  function handleAction(kind: "approve" | "deny") {
    if (state !== "pending" || busy || blocked) return;
    if (kind === "approve" && (!complete || !hasApproveHandler)) return;
    if (kind === "deny" && !hasDenyHandler) return;

    decided.current.add(decisionKey);
    refresh((tick) => tick + 1);

    // Emit only safe metadata fields — never forward the raw props object.
    const decision: SecretRequestDecision = Object.freeze({
      kind,
      requestId,
      opUri,
      envVar,
    });
    if (kind === "approve") {
      onApprove?.(requestId);
    } else {
      onDeny?.(requestId);
    }
    onDecision?.(decision);
  }

  return (
    <section
      aria-labelledby={`${id}-title`}
      aria-describedby={state === "pending" || state === "approved" ? `${id}-disclosure` : undefined}
      data-ask-card
      data-testid="secret-request-card"
      data-secret-state={validState ?? "unavailable"}
      className="animate-fade-in overflow-hidden rounded-panel border border-border-control bg-popover shadow-elevated"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border-subtle px-4 py-2.5">
        <p className={cn("flex items-center gap-1.5 text-xs font-medium", pillClass)}>
          <KeyRound className="size-3.5" aria-hidden="true" />
          1Password secret request
        </p>
        <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
          {meta && (
            <span className="min-w-0 truncate text-xs text-faint" title={meta} data-testid="secret-request-meta">
              {meta}
            </span>
          )}
          <Chip
            data-testid="secret-context-badge"
            className="max-w-full border-border-control bg-surface-subtle text-foreground"
          >
            <EyeOff className="size-3 shrink-0" aria-hidden="true" />
            <span className="truncate">Not shown in the chat</span>
          </Chip>
        </div>
      </div>

      <div className="px-4 py-3.5">
        <h3 id={`${id}-title`} className="text-sm font-medium leading-snug text-foreground">
          {state === "pending" ? "Approve this secret request?" : "Secret request"}
        </h3>
        <p role="status" aria-live="polite" className="mt-1 text-xs text-muted-foreground">
          {statusLabel}
        </p>

        {parsedUri && (
          <div
            data-testid="secret-ref-segments"
            className="mt-3 flex flex-wrap items-center gap-1.5 text-2xs text-muted-foreground"
          >
            <SegmentPill label="Vault" value={parsedUri.vault} />
            <SegmentPill label="Item" value={parsedUri.item} />
            {parsedUri.section && <SegmentPill label="Section" value={parsedUri.section} />}
            <SegmentPill label="Field" value={parsedUri.field} />
          </div>
        )}

        <dl className="mt-3 space-y-2.5 text-xs">
          <DetailCode label="1Password reference" value={opUri} />
          <DetailCode label="Target environment variable" value={envVar} />
          <DetailCode label="Requesting command" value={command} />
          <div>
            <dt className="font-medium text-muted-foreground">Reason</dt>
            <dd className="mt-0.5 whitespace-pre-wrap leading-relaxed text-foreground [overflow-wrap:anywhere]">
              {escapeUntrusted(reason)}
            </dd>
          </div>
          {requestingAgent !== null && (
            <div>
              <dt className="font-medium text-muted-foreground">Requesting agent</dt>
              <dd className="mt-0.5 text-foreground [overflow-wrap:anywhere]">
                {escapeUntrusted(requestingAgent)}
              </dd>
            </div>
          )}
          {scopes && scopes.length > 0 && (
            <div>
              <dt className="font-medium text-muted-foreground">Requested scopes</dt>
              <dd className="mt-1 flex flex-wrap gap-1.5" data-testid="secret-request-scopes">
                {scopes.map((scope) => (
                  <span
                    key={scope}
                    className="rounded-control border border-border-subtle bg-surface-subtle px-2 py-0.5 font-mono text-2xs text-foreground"
                  >
                    {escapeUntrusted(scope)}
                  </span>
                ))}
              </dd>
            </div>
          )}
        </dl>

        {/* What approving does, while it is to be decided; after a yes, what stays true. How the agent gets it says the note below. */}
        {(state === "pending" || state === "approved") && (
          <p
            id={`${id}-disclosure`}
            className="mt-3.5 flex items-start gap-2 rounded-control border border-border-subtle bg-surface-subtle px-3 py-2 text-xs leading-relaxed text-muted-foreground"
          >
            <Info className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
            <span>
              {state === "pending" && <>
                Approving reads the secret from 1Password, for this chat only. The agent gets it
                as <span className="font-mono">{envVar}</span> when you start it again within 5 minutes.{" "}
              </>}
              TerminalX does not show {state === "pending" ? "it" : "the secret"}, and puts <span className="font-mono">[REDACTED]</span> in its place
              in what the agent prints.
            </span>
          </p>
        )}

        {state === "pending" && !complete && (
          <p className="mt-2.5 text-xs text-warning">
            {!validUri
              ? "Invalid 1Password reference URI. Expected op://<vault>/<item>[/<section>]/<field>."
              : !validEnvVar
                ? "Target environment variable name is invalid or protected."
                : "Request metadata is incomplete. Approval is unavailable."}
          </p>
        )}
      </div>

      {state === "pending" && (
        <div className="flex flex-wrap items-center gap-1.5 border-t border-border-subtle bg-veil-card px-4 py-2.5">
          {aside && <div className="mr-auto flex items-center gap-1.5">{aside}</div>}
          <div className="ml-auto flex flex-wrap items-center justify-end gap-1.5">
            <Button
              size="sm"
              variant="outline"
              disabled={!hasDenyHandler || busy || blocked}
              title={blockedReason ?? undefined}
              onClick={() => handleAction("deny")}
            >
              Deny
            </Button>
            <Button
              size="sm"
              variant={blocked ? "outline" : "accent"}
              disabled={!hasApproveHandler || busy || blocked || !complete}
              title={blockedReason ?? undefined}
              onClick={() => handleAction("approve")}
            >
              Approve
            </Button>
          </div>
        </div>
      )}
      {blocked && state === "pending" && (
        <p className="border-t border-border-subtle px-4 py-2 text-xs text-muted-foreground" data-testid="answer-blocked">
          {blockedReason}
        </p>
      )}
    </section>
  );
}

function SegmentPill({ label, value }: { label: string; value: string }) {
  return (
    <span className="inline-flex max-w-full items-center gap-1 rounded-control border border-border-subtle bg-surface-subtle px-2 py-0.5">
      <span className="text-faint">{label}</span>
      <span className="truncate font-mono text-foreground">{escapeUntrusted(value)}</span>
    </span>
  );
}

function DetailCode({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <dt className="font-medium text-muted-foreground">{label}</dt>
      <dd className="mt-0.5">
        <code
          dir="ltr"
          className="block whitespace-pre-wrap rounded-control border border-border-subtle bg-well px-2.5 py-1.5 font-mono text-xs text-foreground [overflow-wrap:anywhere] [unicode-bidi:isolate]"
        >
          {escapeUntrusted(value)}
        </code>
      </dd>
    </div>
  );
}
