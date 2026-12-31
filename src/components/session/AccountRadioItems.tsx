import { DropdownMenuRadioGroup, DropdownMenuRadioItem } from "@/components/ui/menu";
import type { AgentAccount } from "@/lib/agentAccounts";

/** One radio row per account: its label, and a note for the default, an API key or a sign-in that is gone. */
export function AccountRadioItems({ accounts, value, onValueChange }: { accounts: AgentAccount[]; value: string; onValueChange: (id: string) => void }) {
  return (
    <DropdownMenuRadioGroup value={value} onValueChange={onValueChange}>
      {accounts.map((option) => {
        const note = option.missing ? "sign in again" : option.isDefault ? "default" : option.kind === "apiKey" ? "API key" : null;
        return (
          <DropdownMenuRadioItem key={option.id} value={option.id} disabled={option.missing} className="whitespace-normal">
            <span className="min-w-0 truncate">{option.label}</span>
            {note ? <span className="ml-auto pl-3 text-support text-faint">{note}</span> : null}
          </DropdownMenuRadioItem>
        );
      })}
    </DropdownMenuRadioGroup>
  );
}
