import { markAt } from "@terminalx/portable/terminalxMark";

/** A decorative mark beside an already named surface. */
export function TerminalXMark({ size = 40, className, testId }: { size?: number; className?: string; testId?: string }) {
  const { box, strokes } = markAt(size);
  return (
    <svg aria-hidden="true" data-testid={testId} width={size} height={size} className={className}
      viewBox={box} fill="none" stroke="currentColor" strokeLinecap="square" strokeLinejoin="miter">
      {strokes.map(({ d, width, opacity }) => <path key={d} d={d} strokeWidth={width} opacity={opacity} />)}
    </svg>
  );
}
