import { Checkbox, Segmented } from "@/components/ui/controls";
import type { OutsideAccess } from "@/lib/externalMcp";

/** What an outside app may do, in the two places that ask: connecting one, and answering its sign-in. */
export function AccessChoice({ access, onChange, disabled }: { access: OutsideAccess; onChange: (access: OutsideAccess) => void; disabled?: boolean }) {
  return (
    <div className="flex flex-col gap-2.5">
      <p className="text-support text-muted-foreground">What it may do</p>
      <Segmented aria-label="What it may do" disabled={disabled} value={access.work ? "work" : "look"} onChange={(value) => onChange({ ...access, work: value === "work" })}
        options={[{ value: "work", label: "Start and steer work" }, { value: "look", label: "Only look" }]} />
      <p className="text-support text-muted-foreground">
        {access.work ? "It can start sessions, write to agents, answer their questions and change things." : "It can read projects, sessions, changes and terminals. It can change nothing."}
      </p>
      <div className="flex flex-wrap gap-x-5 gap-y-1.5">
        <Checkbox label="Also on my other computers" disabled={disabled} checked={access.machines} onChange={(machines) => onChange({ ...access, machines })}>Also on my other computers</Checkbox>
        <Checkbox label="Also on my cloud VMs" disabled={disabled} checked={access.cloud} onChange={(cloud) => onChange({ ...access, cloud })}>Also on my cloud VMs</Checkbox>
      </div>
    </div>
  );
}
