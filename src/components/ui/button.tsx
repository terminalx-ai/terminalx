import * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "@/lib/cn";
import { ProcessingMark } from "./StatusPinwheel";

/**
 * One button, four weights. How much a button asks for attention follows how much it matters here:
 *   accent / default  the one main action of an area: solid ink
 *   secondary         an action you may well want: the quiet filled material
 *   outline           the same weight where a fill would sit on a fill (a dialog, a card)
 *   ghost             an action that waits until you look for it
 * `destructive` warns, `danger` is the red point of no return in a confirmation.
 * The press, the material and the corners are in styles/craft.css.
 */
const buttonVariants = cva(
  "tx-pressable relative inline-flex items-center justify-center gap-1.5 whitespace-nowrap font-medium outline-none select-none border border-transparent focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/45 disabled:cursor-not-allowed disabled:opacity-45 [&_svg]:pointer-events-none [&_svg]:shrink-0",
  {
    variants: {
      variant: {
        default: "tx-control-solid bg-primary font-semibold text-primary-foreground hover:bg-primary/88",
        secondary: "tx-control text-foreground",
        ghost: "text-muted-foreground hover:bg-(--control) hover:text-foreground aria-expanded:bg-(--control) aria-expanded:text-foreground",
        outline: "tx-control text-foreground",
        destructive: "bg-destructive/14 text-destructive hover:bg-destructive/22",
        // The red action of a confirmation (design 17.01): solid, so it is the one button that reads as the point of no return.
        danger: "tx-control-solid bg-destructive font-semibold text-destructive-foreground hover:bg-destructive/88",
        accent: "tx-control-solid bg-accent font-semibold text-accent-foreground hover:bg-accent/88",
        link: "text-link underline-offset-4 hover:underline",
      },
      size: {
        default: "h-8 rounded-[10px] px-3.5 text-body [&_svg]:size-4",
        sm: "h-7 rounded-[9px] px-2.5 text-body [&_svg]:size-4",
        xs: "h-6.5 rounded-[8px] px-2 text-body [&_svg]:size-3.5",
        lg: "h-10 rounded-[12px] px-5 text-body [&_svg]:size-4",
        icon: "size-8 rounded-[10px] [&_svg]:size-4",
        "icon-sm": "size-7 rounded-[9px] [&_svg]:size-4",
        "icon-xs": "size-6 rounded-[8px] [&_svg]:size-3.5",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  },
);

export interface ButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement>,
    VariantProps<typeof buttonVariants> {
  /** The action is under way: the label gives way to the working mark in place, so the button keeps its width. */
  busy?: boolean;
}

export const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant, size, type = "button", busy, children, onClick, ...props }, ref) => (
    <button
      ref={ref}
      type={type}
      className={cn(buttonVariants({ variant, size }), className)}
      {...(busy === undefined ? {} : { "data-busy": busy ? "true" : "false", "aria-busy": busy || undefined })}
      onClick={busy ? (event) => event.preventDefault() : onClick}
      {...props}
    >
      {busy === undefined ? children : (
        <span className="tx-swap">
          <span data-shown={!busy} className="inline-flex items-center gap-1.5">{children}</span>
          <span data-shown={busy} aria-hidden><ProcessingMark tone="current" size={14} decorative /></span>
        </span>
      )}
    </button>
  ),
);
Button.displayName = "Button";

export { buttonVariants };
