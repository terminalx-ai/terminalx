import { useId, useRef, useState } from "react";
import { EyeOff, KeyRound } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Chip } from "@/components/ui/chip";

export type SecretRequestCardState = "pending" | "approved" | "denied" | "expired";

/**
 * Display-only metadata for a 1Password secret injection request (PRO-619).
 *
 * Raw secret values are forbidden at both the type level and runtime boundary:
 * resolved secrets flow directly from 1Password into an isolated child process
 * environment in Rust and never pass through React state, DOM, or agent context.
 */
export interface SecretRequestCardData {
  readonly requestId: string;
  /** Validated 1Password URI (`op://<vault>/<item>[/<section>]/<field>`). */
  readonly opUri: string;
  /** Target environment variable injected into the child process only. */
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
  readonly onApprove?: (requestId: string) => void;
  readonly onDeny?: (requestId: string) => void;
  readonly onDecision?: (decision: SecretRequestDecision) => void;
}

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

/** Validates a POSIX target env var identifier and rejects protected loader/shell variables. */
export function isValidTargetEnvVar(name: unknown): name is string {
  if (typeof name !== "string" || !ENV_VAR_RE.test(name)) return false;
  return !FORBIDDEN_ENV_VARS.has(name.toUpperCase());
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
  approved: "Approved — injected directly into child process",
  denied: "Denied",
  expired: "Expired",
};

export function SecretRequestCard({
  request,
  state,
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

  const validUri = isValidOpSecretUri(opUri);
  const validEnvVar = isValidTargetEnvVar(envVar);
  const complete = requestId.trim().length > 0
    && validUri
    && validEnvVar
    && command.trim().length > 0
    && reason.trim().length > 0;

  const busy = decided.current.has(requestId);
  const hasApproveHandler = Boolean(onApprove || onDecision);
  const hasDenyHandler = Boolean(onDeny || onDecision);
  const statusLabel = state && Object.hasOwn(STATUS_LABELS, state) ? STATUS_LABELS[state] : "Unavailable";

  function handleAction(kind: "approve" | "deny") {
    if (state !== "pending" || busy) return;
    if (kind === "approve" && (!complete || !hasApproveHandler)) return;
    if (kind === "deny" && !hasDenyHandler) return;

    decided.current.add(requestId);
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
      aria-describedby={`${id}-disclosure`}
      className="overflow-hidden rounded-xl border border-hairline-strong bg-card"
    >
      <div className="px-4 pb-3.5 pt-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="inline-flex items-center gap-1.5 text-2xs font-medium uppercase tracking-wide text-warning">
            <KeyRound className="size-3.5" aria-hidden="true" />
            1Password Secret Injection
          </p>
          <Chip
            data-testid="secret-context-badge"
            className="border-hairline-strong bg-well text-foreground"
          >
            <EyeOff className="size-3" aria-hidden="true" />
            Hidden from agent context
          </Chip>
        </div>

        <h3 id={`${id}-title`} className="mt-1.5 text-sm font-medium text-foreground">
          Inject secret into child process environment?
        </h3>
        <p role="status" aria-live="polite" className="mt-1 text-xs text-muted-foreground">
          {statusLabel}
        </p>

        <dl className="mt-3 space-y-2 text-xs">
          <DetailCode label="1Password reference" value={opUri} />
          <DetailCode label="Target environment variable" value={envVar} />
          <DetailCode label="Requesting command" value={command} />
          <div>
            <dt className="font-medium text-muted-foreground">Reason</dt>
            <dd className="mt-0.5 whitespace-pre-wrap text-foreground [overflow-wrap:anywhere]">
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
        </dl>

        <p id={`${id}-disclosure`} className="mt-3 text-xs text-muted-foreground">
          The resolved secret value is injected directly into the isolated child process environment
          and is never shown in this card, stored in transcripts, or exposed to the agent&apos;s LLM
          context.
        </p>

        {state === "pending" && !complete && (
          <p className="mt-2 text-xs text-warning">
            {!validUri
              ? "Invalid 1Password reference URI. Expected op://<vault>/<item>[/<section>]/<field>."
              : !validEnvVar
                ? "Target environment variable name is invalid or protected."
                : "Request metadata is incomplete. Approval is unavailable."}
          </p>
        )}
      </div>

      {state === "pending" && (
        <div className="flex flex-wrap justify-end gap-1.5 border-t border-hairline bg-veil-card px-3 py-2">
          <Button
            size="sm"
            variant="outline"
            disabled={!hasDenyHandler || busy}
            onClick={() => handleAction("deny")}
          >
            Deny
          </Button>
          <Button
            size="sm"
            variant="accent"
            disabled={!hasApproveHandler || busy || !complete}
            onClick={() => handleAction("approve")}
          >
            Approve &amp; Inject
          </Button>
        </div>
      )}
    </section>
  );
}

function DetailCode({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <dt className="font-medium text-muted-foreground">{label}</dt>
      <dd className="mt-0.5">
        <code
          dir="ltr"
          className="block whitespace-pre-wrap rounded-md bg-well px-2.5 py-1.5 font-mono text-xs text-foreground [overflow-wrap:anywhere] [unicode-bidi:isolate]"
        >
          {escapeUntrusted(value)}
        </code>
      </dd>
    </div>
  );
}
