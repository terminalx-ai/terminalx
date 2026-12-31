import { createContext, useContext, useEffect, useRef, type ReactNode } from "react";
import { Button, type ButtonProps } from "@/components/ui/button";
import { Notice, Section } from "@/components/ui/page";
import { cn } from "@/lib/cn";

/**
 * A step may hold the person back when they leave it (the Environment step
 * with unbuilt changes, 14.15). `leave` is called with what leaving would do;
 * it returns true to let it happen now, or false after it has taken the
 * action to run once the person confirms.
 */
export type LeaveGuard = (leave: () => void) => boolean;

export const LeaveGuardContext = createContext<(guard: LeaveGuard | null) => void>(() => undefined);

/** Hold every way out of the flow (another step, Finish later, Esc) while `guard` is set. */
export function useLeaveGuard(guard: LeaveGuard | null): void {
  const register = useContext(LeaveGuardContext);
  const latest = useRef(guard);
  latest.current = guard;
  const active = guard !== null;
  useEffect(() => {
    if (!active) return;
    register((leave) => latest.current?.(leave) ?? true);
    return () => register(null);
  }, [active, register]);
}

/** A step's page: one question, why it is asked, and what answers it, in one column. */
export function StepPage({ title, description, children }: { title: string; description: ReactNode; children: ReactNode }) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    const node = heading.current;
    if (!node) return;
    // Do not steal focus away from an autoFocus input inside this step section.
    const section = node.closest("section");
    if (section && document.activeElement && section.contains(document.activeElement)) return;
    node.focus({ preventScroll: true });
  }, [title]);
  return (
    <section className="mx-auto w-full min-w-0 max-w-2xl" aria-labelledby="cloud-setup-step-title">
      <h1 id="cloud-setup-step-title" ref={heading} tabIndex={-1} className="text-title leading-8 font-semibold tracking-tight outline-none">
        {title}
      </h1>
      <p className="mt-1.5 max-w-[60ch] text-body text-muted-foreground">{description}</p>
      <div className="mt-8">{children}</div>
    </section>
  );
}

/** The step's main button: Enter presses it from anywhere in the step that is not a field or another control. */
export function PrimaryButton({ busy = false, children, className, ...props }: ButtonProps & { busy?: boolean }) {
  return (
    <Button data-cloud-setup-primary="" busy={busy} className={cn("h-9 px-4", className)} {...props}>
      {children}
      <kbd aria-hidden className="ml-0.5 font-sans text-support opacity-60">
        ↵
      </kbd>
    </Button>
  );
}

/** The row under a step: its main button and a line about what it does. */
export function StepActions({ children, note }: { children: ReactNode; note?: ReactNode }) {
  return (
    <div className="mt-10 flex flex-wrap items-center gap-x-3 gap-y-2">
      {children}
      {note && <span className="text-support text-muted-foreground">{note}</span>}
    </div>
  );
}

export function FieldLabel({ children, htmlFor, hint }: { children: ReactNode; htmlFor?: string; hint?: ReactNode }) {
  return (
    <label htmlFor={htmlFor} className="mb-1.5 block text-body font-medium">
      {children}
      {hint && <span className="font-normal text-muted-foreground"> · {hint}</span>}
    </label>
  );
}

/** What went wrong in this step, above nothing else that is red. */
export function StepError({ children, action }: { children: ReactNode; action?: ReactNode }) {
  if (!children) return null;
  return <Notice tone="failed" className="mt-4" action={action}>{children}</Notice>;
}

/** A part of a step that has a good answer already: closed, it says that answer; open, it lets someone change it. */
export function StepFold({ title, answer, defaultOpen, children, ...props }: { title: string; answer?: ReactNode; defaultOpen?: boolean; children: ReactNode; "data-testid"?: string }) {
  return <Section fold title={title} note={answer} defaultOpen={defaultOpen} {...props}>{children}</Section>;
}

/** The look of every place to type in the setup. */
export const FIELD_CLASS = "tx-field h-9 max-w-full rounded-[10px] bg-transparent px-3 text-body outline-none placeholder:text-faint disabled:opacity-60";
