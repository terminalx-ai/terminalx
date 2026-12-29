import { useState } from "react";
import { PlugZap } from "@/icons";
import { Button } from "@/components/ui/button";
import { CopySwap } from "@/components/ui/CopySwap";
import { CornerNotice } from "@/components/ui/CornerNotice";
import { copyForwardUrl, dismissPortToast, forwardAddress, openForwardInBrowser, portForwardsOf, processLabel, usePortForwards, usePortToasts, type PortToast } from "@/lib/portForwards";

/**
 * "Port 5173 forwarded to 127.0.0.1:5173" (14.10): one toast for each forward
 * that opened without a click here (forwarded automatically, or back after
 * the machine reconnected), with Open (TerminalX's built-in browser) and Copy.
 * `where` ends its second line: "vite · console on Mac mini".
 */
export function PortToasts({ connectionId, where }: { connectionId: string | null; where: string }) {
  const toasts = usePortToasts(connectionId);
  // Re-read the program names as they arrive.
  usePortForwards(connectionId, false);
  if (!toasts.length) return null;
  return (
    <div className="pointer-events-none absolute right-6 bottom-6 z-(--z-menu) flex w-[350px] max-w-[calc(100%-24px)] flex-col gap-2" data-testid="port-toasts">
      {toasts.map((toast) => (
        <PortToastCard key={toast.id} toast={toast} where={where} />
      ))}
    </div>
  );
}

function PortToastCard({ toast, where }: { toast: PortToast; where: string }) {
  const { port, localPort } = toast.forward;
  const [note, setNote] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const label = processLabel(portForwardsOf(toast.connectionId).processes.get(port));
  return (
    <CornerNotice
      data-testid="port-toast"
      icon={PlugZap}
      tone="done"
      title={<>Port {port} forwarded to <span className="font-mono">{forwardAddress(localPort)}</span></>}
      onDismiss={() => dismissPortToast(toast.id)}
      actions={<>
        <Button
          size="sm"
          variant="secondary"
          onClick={() => {
            void openForwardInBrowser(localPort).then(
              () => dismissPortToast(toast.id),
              () => setNote(`TerminalX's browser could not open ${forwardAddress(localPort)}.`),
            );
          }}
        >
          Open
        </Button>
        <Button
          size="sm"
          variant="ghost"
          onClick={() => {
            void copyForwardUrl(localPort).then(
              () => { setCopied(true); setNote(null); window.setTimeout(() => setCopied(false), 1500); },
              () => setNote("The address could not be copied."),
            );
          }}
        >
          <CopySwap copied={copied} />{copied ? "Copied" : "Copy"}
        </Button>
      </>}
    >
      <span className="block truncate">{note ?? (label ? `${label} ${where}` : `Listening ${where}`)}</span>
    </CornerNotice>
  );
}
