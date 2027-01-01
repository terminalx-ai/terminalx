/** The code of a failure nobody has words for, small and folded, so that it can still be reported. */
export function ErrorDetails({ children }: { children: string | null }) {
  if (!children) return null;
  return (
    <details className="mt-0.5 text-support text-muted-foreground">
      <summary className="w-fit cursor-pointer rounded-sm outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50">Details</summary>
      <code className="mt-0.5 block break-words font-mono">{children}</code>
    </details>
  );
}
