/**
 * PRO-643: Dynamic multi-field compute provider credential validation and
 * guided disconnect disposition helpers.
 *
 * Pure non-UI utilities consumed by `CloudApi.connectProviderFields`,
 * `CloudApi.disconnectProvider`, and the Wave 2 Compute Provider screen.
 */
import type {
  CloudProvider,
  CloudProviderConnection,
  CloudProviderCredentialField,
} from "./api";

/** Maximum total UTF-8 byte length across all submitted credential fields (matches Rust 64 KiB cap). */
export const MAX_PROVIDER_CREDENTIALS_BYTES = 64 * 1024;
/** Maximum UTF-8 byte length for a single credential field value. */
export const MAX_PROVIDER_FIELD_BYTES = 16 * 1024;

export const DISCONNECT_DISPOSITIONS = ["retain", "archive", "destroy"] as const;
export type CloudDisconnectDisposition = (typeof DISCONNECT_DISPOSITIONS)[number];

export function isValidDisconnectDisposition(value: unknown): value is CloudDisconnectDisposition {
  return typeof value === "string" && (DISCONNECT_DISPOSITIONS as readonly string[]).includes(value);
}

export interface ProviderFieldValidationResult {
  valid: boolean;
  /** Sanitized field values keyed by descriptor field name; unknown keys are stripped. */
  values: Record<string, string>;
  /** Per-field human-readable validation messages keyed by descriptor field name. */
  errors: Record<string, string>;
  /** Form-level error (e.g. combined payload too large or empty schema), or null. */
  formError: string | null;
  /** Secret field values that must be passed to CloudApi's echo-redaction filter. */
  secrets: string[];
  /** True when the provider descriptor declares more than one credential field. */
  isMultiField: boolean;
}

export type ProviderConnectPayload =
  | { mode: "single"; credential: string; secrets: string[] }
  | { mode: "multi"; credentials: Record<string, string>; secrets: string[] };

export interface DisconnectDispositionOption {
  id: CloudDisconnectDisposition;
  label: string;
  summary: string;
  destructive: boolean;
  recommended: boolean;
}

export interface ProviderDisconnectPlan {
  providerLabel: string;
  resourceCount: number;
  cleanupRequiredCount: number;
  dispositionRequired: boolean;
  supportsArchive: boolean;
  retentionDays: readonly number[];
  activeHourlyMicrosTotal: number;
  suspendedMonthlyMicrosTotal: number;
  currency: string | null;
  options: DisconnectDispositionOption[];
}

const encoder = new TextEncoder();

function byteLength(text: string): number {
  return encoder.encode(text).length;
}

/**
 * Validates user-entered values against a provider's declared `credentialFields` schema.
 *
 * - Strips any keys not declared by `fields`.
 * - Trims `text` fields; preserves exact characters of `secret` fields while rejecting whitespace-only values.
 * - Rejects NUL bytes and oversized values (> 16 KiB per field or > 64 KiB combined).
 * - Collects all `secret` values so `CloudApi` never lets a server error echo a secret.
 */
export function validateProviderFields(
  fields: readonly CloudProviderCredentialField[],
  rawValues: Readonly<Record<string, string | undefined>>,
): ProviderFieldValidationResult {
  const values: Record<string, string> = {};
  const errors: Record<string, string> = {};
  const secrets: string[] = [];
  const isMultiField = fields.length > 1;

  if (fields.length === 0) {
    return {
      valid: false,
      values,
      errors,
      formError: "This provider does not accept organization credentials.",
      secrets,
      isMultiField: false,
    };
  }

  let totalBytes = 0;

  for (const field of fields) {
    const raw = rawValues[field.name];
    if (typeof raw !== "string") {
      errors[field.name] = `Enter ${field.label}.`;
      continue;
    }

    const normalized = field.kind === "text" ? raw.trim() : raw;
    if (!normalized || !normalized.trim()) {
      errors[field.name] = `Enter ${field.label}.`;
      continue;
    }

    if (normalized.includes("\u0000")) {
      errors[field.name] = `${field.label} contains an invalid character.`;
      continue;
    }

    const bytes = byteLength(normalized);
    if (bytes > MAX_PROVIDER_FIELD_BYTES) {
      errors[field.name] = `${field.label} is too long.`;
      continue;
    }

    totalBytes += bytes;
    values[field.name] = normalized;
    if (field.kind === "secret") {
      secrets.push(normalized);
    }
  }

  let formError: string | null = null;
  if (totalBytes > MAX_PROVIDER_CREDENTIALS_BYTES) {
    formError = "Combined credentials exceed the maximum allowed size.";
  }

  const valid = formError === null && Object.keys(errors).length === 0;
  return { valid, values, errors, formError, secrets, isMultiField };
}

/**
 * Builds the connect request payload for either single-field (`{ credential }`)
 * or multi-field (`{ credentials }`) compute providers.
 * Returns `null` when validation fails.
 */
export function buildProviderConnectPayload(
  fields: readonly CloudProviderCredentialField[],
  rawValues: Readonly<Record<string, string | undefined>>,
): ProviderConnectPayload | null {
  const result = validateProviderFields(fields, rawValues);
  if (!result.valid) return null;

  if (fields.length === 1 && fields[0]!.name === "credential") {
    return {
      mode: "single",
      credential: result.values.credential!,
      secrets: result.secrets,
    };
  }

  return {
    mode: "multi",
    credentials: result.values,
    secrets: result.secrets,
  };
}

/**
 * Computes the guided provider disconnect disposition plan from the provider
 * descriptor and its current connection/resources snapshot.
 */
export function buildProviderDisconnectPlan(
  provider: Pick<CloudProvider, "displayName" | "descriptor" | "capabilities">,
  connection?: Pick<
    CloudProviderConnection,
    "resources" | "disconnectDisposition" | "disconnectRetention" | "retentionDeadline"
  > | null,
): ProviderDisconnectPlan {
  const providerLabel = provider.displayName.trim() || provider.descriptor.label;
  const resources = connection?.resources ?? [];
  const resourceCount = resources.length;
  const cleanupRequiredCount = resources.filter((resource) => resource.cleanupRequired).length;
  const dispositionRequired = resourceCount > 0;
  const retentionDays = provider.descriptor.allowedRetentionDays;
  const supportsArchive =
    provider.capabilities?.releaseDisposition !== "destroyed" && retentionDays.length > 0;

  let activeHourlyMicrosTotal = 0;
  let suspendedMonthlyMicrosTotal = 0;
  let currency: string | null = null;

  for (const resource of resources) {
    if (!currency && resource.currency) {
      currency = resource.currency;
    }
    if (typeof resource.activeHourlyMicros === "number" && Number.isFinite(resource.activeHourlyMicros)) {
      activeHourlyMicrosTotal += resource.activeHourlyMicros;
    }
    if (
      typeof resource.suspendedMonthlyMicros === "number" &&
      Number.isFinite(resource.suspendedMonthlyMicros)
    ) {
      suspendedMonthlyMicrosTotal += resource.suspendedMonthlyMicros;
    }
  }

  const options: DisconnectDispositionOption[] = [
    {
      id: "retain",
      label: "Keep machines in provider account",
      summary: `Disconnect ${providerLabel} from TerminalX and leave existing machines running or stopped in your ${providerLabel} account for you to manage directly.`,
      destructive: false,
      recommended: !supportsArchive,
    },
  ];

  if (supportsArchive) {
    options.push({
      id: "archive",
      label: "Archive workspaces before disconnecting",
      summary: `Stop and archive active workspaces on ${providerLabel} for the organization's retention window before removing them.`,
      destructive: false,
      recommended: true,
    });
  }

  options.push({
    id: "destroy",
    label: "Destroy all machines now",
    summary: `Permanently delete all ${resourceCount === 1 ? "machine" : `${resourceCount || "active"} machines`} managed on ${providerLabel} and disconnect immediately. This cannot be undone.`,
    destructive: true,
    recommended: false,
  });

  return {
    providerLabel,
    resourceCount,
    cleanupRequiredCount,
    dispositionRequired,
    supportsArchive,
    retentionDays,
    activeHourlyMicrosTotal,
    suspendedMonthlyMicrosTotal,
    currency,
    options,
  };
}
