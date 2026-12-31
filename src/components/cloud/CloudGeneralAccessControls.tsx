import { useId } from "react";
import { Button } from "@/components/ui/button";
import { OnyxSelect } from "@/components/ui/select";
import type { CloudWorkspaceGeneralAccess } from "@/lib/api";

type Mode = CloudWorkspaceGeneralAccess["mode"];

export function CloudGeneralAccessControls({ mode, pending, everyone, editable, disabled, onChoose, onSave }: {
  mode: Mode;
  pending: Mode | null;
  everyone: string;
  editable: boolean;
  disabled: boolean;
  onChoose: (mode: Mode) => void;
  /** Its own Save button; left out where the dialog's Save also saves General access. */
  onSave?: () => void;
}) {
  const heading = useId();
  const selected = pending ?? mode;
  return (
    <section className="flex flex-col gap-1.5" aria-labelledby={heading}>
      <h3 id={heading} className="text-body font-medium">General access</h3>
      <div className="flex flex-wrap items-center gap-2">
        {editable ? (
          <OnyxSelect
            variant="pill"
            aria-label="General access"
            className="h-8 max-w-full rounded-[10px] px-2.5 text-body focus-visible:ring-2 focus-visible:ring-ring/50"
            value={selected}
            disabled={disabled}
            onValueChange={(value) => onChoose(value === "organisation" ? "organisation" : "invited_only")}
            options={[
              { value: "invited_only", label: "Only people invited" },
              { value: "organisation", label: everyone },
            ]}
          />
        ) : <span>{mode === "organisation" ? everyone : "Only people invited"}</span>}
        {selected === "organisation" && <span className="text-muted-foreground">Read</span>}
        {onSave && editable && pending && pending !== mode && (
          <Button size="sm" className="ms-auto" disabled={disabled} onClick={onSave}>Save General access</Button>
        )}
      </div>
      {selected === "organisation" && <p className="text-muted-foreground">Any member can open and read this VM.</p>}
    </section>
  );
}
