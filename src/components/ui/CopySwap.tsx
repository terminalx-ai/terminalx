import { Copy } from "@/icons";

/** A tick that draws itself: what was asked for is done. */
export function DrawnTick({ className = "size-3.5" }: { className?: string }) {
  return (
    <svg aria-hidden viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" className={`tx-tick ${className}`}>
      <path pathLength={1} d="M3.5 8.5l3 3 6-7" />
    </svg>
  );
}

/** The copy icon that turns into a drawn tick once the copy went through. Same box throughout, so nothing beside it moves. */
export function CopySwap({ copied, className = "size-3.5" }: { copied: boolean; className?: string }) {
  return (
    <span aria-hidden className="tx-swap">
      <span data-shown={!copied} className="inline-flex"><Copy className={className} /></span>
      <span data-shown={copied} className="inline-flex text-add">
        {copied && <DrawnTick className={className} />}
      </span>
    </span>
  );
}
