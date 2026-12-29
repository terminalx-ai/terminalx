import { useCallback, useLayoutEffect, useRef, useSyncExternalStore } from "react";
import { getAccount, subscribeAccount } from "@/lib/account";
import { getDataPrivacy, subscribeDataPrivacy } from "@/lib/dataPrivacy";

// Observe each authority transition, including A → B → A in one React batch.
// Ignore unrelated account busy/refresh notifications so a pending refresh
// does not discard a draft when its authority has stayed the same.
let generation = 0;
let target = 0;
// Retire old callbacks immediately, even before React commits a batched target switch.
export function retireAutomationTargetScope() { target += 1; }
/** `target` ends with the VM a dialog is open for; `account` does not, for a list of the whole organization behind it. */
type Reach = "target" | "account";
function fingerprint(): string {
  const { status } = getAccount();
  return JSON.stringify([status.state, status.context, status.identity, status.organizations, status.multiOrg, getDataPrivacy()]);
}
let observed: string | null = null;
function accountStamp(): string {
  const current = fingerprint();
  if (current !== observed) { observed = current; generation += 1; }
  return JSON.stringify([generation, current]);
}
export function automationScopeStamp(): string { return JSON.stringify([target, accountStamp()]); }
const stampFor = (reach: Reach) => (reach === "account" ? accountStamp : automationScopeStamp);
const subscribe = (notify: () => void) => {
  const changed = () => { automationScopeStamp(); notify(); };
  const account = subscribeAccount(changed);
  const privacy = subscribeDataPrivacy(changed);
  return () => { account(); privacy(); };
};
export function useAutomationScope(reach: Reach = "target") {
  const stamp = useSyncExternalStore(subscribe, stampFor(reach), stampFor(reach));
  const { status } = getAccount();
  const privacy = getDataPrivacy();
  return { stamp, allowed: status.state === "signed-in" && privacy.ready && !privacy.enabled };
}

/** Capture before each request; check after every await and before follow-up work. */
export function useAutomationFence(reach: Reach = "target") {
  const alive = useRef(true);
  const now = stampFor(reach);
  const origin = useRef(now());
  useLayoutEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);
  return useCallback(() => {
    const stamp = origin.current;
    return () => alive.current && stamp === now();
  }, [now]);
}
