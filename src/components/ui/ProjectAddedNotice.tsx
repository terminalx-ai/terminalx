import { useEffect, useState } from "react";
import { CheckCircle2 } from "@/icons";
import { Button } from "@/components/ui/button";
import { CornerNotice } from "@/components/ui/CornerNotice";
import { dismissProjectAdded, requestProjectSettings, useProjectAdded } from "@/lib/projectAdded";
import { shortPath } from "@/lib/paths";

/** Confirms an added project with where it lives, and links to its settings. */
export function ProjectAddedNotice() {
  const added = useProjectAdded();
  const [held, setHeld] = useState(false);
  // Good news leaves by itself: six seconds, unless it is being read.
  useEffect(() => {
    if (!added || held) return;
    const id = window.setTimeout(dismissProjectAdded, 6000);
    return () => window.clearTimeout(id);
  }, [added, held]);
  if (!added) return null;
  return (
    <CornerNotice
      label="Project added"
      data-error-toast=""
      data-toast-tone="info"
      icon={CheckCircle2}
      tone="done"
      title="Project added"
      onHold={setHeld}
      onDismiss={dismissProjectAdded}
      actions={<Button size="sm" variant="secondary" onClick={() => { requestProjectSettings(added.path); dismissProjectAdded(); }}>Project settings</Button>}
    >
      <span className="block truncate font-mono" title={added.path}>{shortPath(added.path)}</span>
    </CornerNotice>
  );
}
