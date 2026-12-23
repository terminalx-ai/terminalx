import { getAccount } from "@/lib/account";
import type { AccountStatus, OrganizationSummary } from "@/lib/api";

type NamedOrganization = Pick<OrganizationSummary, "id" | "name" | "slug" | "isPersonal">;

/** An organization's short address where another of this person's has the same name; null where the name is enough. */
export function organizationAddress(org: NamedOrganization): string | null {
  if (org.isPersonal) return null;
  const status = getAccount()?.status;
  const mine = status?.state === "signed-in" ? (status.organizations ?? []) : [];
  const shared = mine.some((other) => other.id !== org.id && !other.isPersonal && other.name.trim() === org.name.trim());
  return shared ? org.slug || org.id.slice(-6) : null;
}

/** What an organization is called, with its short address after it where another of this person's has the same name. */
export function organizationName(org: NamedOrganization): string {
  if (org.isPersonal) return "Personal";
  const address = organizationAddress(org);
  return address ? `${org.name} · ${address}` : org.name;
}

/** This account's organizations by the names lists show; none while signed out. */
export function namedOrganizations(status: AccountStatus): { id: string; name: string }[] {
  return status.state === "signed-in" ? (status.organizations ?? []).map((org) => ({ id: org.id, name: organizationName(org) })) : [];
}
