import { useSyncExternalStore } from "react";
import { getAccount, subscribeAccount } from "@/lib/account";
import { privacyEnabled, subscribeDataPrivacy } from "@/lib/dataPrivacy";

export function organizationSwitchingEnabled() {
  if (privacyEnabled()) return false;
  const { status } = getAccount();
  // Choosing a membership is a local display preference, independent of cloud capabilities.
  return status.state === "signed-in";
}

function subscribe(listener: () => void) {
  const unsubscribeAccount = subscribeAccount(listener);
  const unsubscribePrivacy = subscribeDataPrivacy(listener);
  return () => {
    unsubscribeAccount();
    unsubscribePrivacy();
  };
}

export function useOrganizationSwitchingEnabled() {
  return useSyncExternalStore(subscribe, organizationSwitchingEnabled, () => false);
}
