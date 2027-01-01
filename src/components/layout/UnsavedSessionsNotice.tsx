import { useEffect, useState } from "react";
import { CornerNotice } from "@/components/ui/CornerNotice";
import { AlertCircle } from "@/icons";
import { unsavedSessionsAdvice, useUnsavedSessions, watchUnsavedSessions } from "@/lib/unsavedSessions";

/**
 * Stays until the sessions are saved. Closed, it stays away until then too: it lies over the message box, and who read it
 * knows. A failure after that, or for another reason, shows it again.
 */
export function UnsavedSessionsNotice() {
  const problem = useUnsavedSessions();
  const [closed, setClosed] = useState<string | null>(null);
  useEffect(watchUnsavedSessions, []);
  useEffect(() => { if (!problem) setClosed(null); }, [problem]);
  if (!problem || closed === problem) return null;
  return (
    <CornerNotice role="alert" icon={AlertCircle} tone="failed" onDismiss={() => setClosed(problem)} title="Some changes to your sessions are not saved yet">
      {unsavedSessionsAdvice(problem)}
    </CornerNotice>
  );
}
