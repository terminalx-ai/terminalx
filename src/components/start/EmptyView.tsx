import { PrivacyImage } from "@/components/ui/privacy-image";
import { useEffect, useState, type ReactNode } from "react";
import { getName } from "@tauri-apps/api/app";
import appMark from "../../../src-tauri/icons/128x128.png";
import { cn } from "@/lib/cn";

/** Subtle top-center radial backdrop glow for branded empty/welcome views. */
const HOME_GLOW_STYLE = {
  background: "var(--home-glow, radial-gradient(62% 48% at 50% 0%, color-mix(in oklab, var(--accent) 11%, transparent) 0%, transparent 100%))",
} as const;

/** Shared first-run, everyday welcome and compact detail-pane layout. */
export function EmptyView({ title, guidance, children, branded = false }: {
  title?: string;
  guidance: string;
  children?: ReactNode;
  branded?: boolean;
}) {
  const [name, setName] = useState("TerminalX");
  useEffect(() => {
    if (branded) void getName().then(setName).catch(() => {});
  }, [branded]);
  return (
    <div className="@container relative flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto px-6 py-8">
      {branded && (
        <div
          aria-hidden
          data-testid="home-radial-glow"
          className="pointer-events-none absolute inset-x-0 top-0 h-80"
          style={HOME_GLOW_STYLE}
        />
      )}
      <div className={cn("relative m-auto w-full py-4", branded ? "max-w-[740px]" : "max-w-sm")}>
        {branded ? (
          <>
            <PrivacyImage src={appMark} alt="" className="mx-auto mb-4 size-16 rounded-2xl" />
            <h1 className="text-center text-2xl font-semibold tracking-tight text-foreground">{name}</h1>
          </>
        ) : <h2 className="text-center text-base font-semibold">{title}</h2>}
        <p className="mt-2 text-center text-sm text-muted-foreground">{guidance}</p>
        {children}
      </div>
    </div>
  );
}
