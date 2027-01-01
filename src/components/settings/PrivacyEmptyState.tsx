import { PRIVACY_MESSAGE } from "@/lib/dataPrivacy";

export function PrivacyEmptyState() {
  return <p role="status" className="px-2 py-4 text-support text-muted-foreground">{PRIVACY_MESSAGE}</p>;
}
