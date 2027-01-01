// PRO-140 (09.32): the badge on a layered value and its "Where this value comes from" popover.
import { useState } from "react";
import { Check, RotateCcw } from "@/icons";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/menu";
import { cn } from "@/lib/cn";
import { badgeForValue, badgeLabelForValue, layerRows, resetFor } from "@/lib/settingSources";
import type { ConfigurationLayer, ConfigurationValue } from "@/types/configuration";
import type { SettingsFileLayer } from "@/types/settingsSources";
import { openSettingsPath, shortFileName, SourceBadge } from "./SettingSources";

export function ValueSource({ value, label, repository, files, onReset }: {
  value: ConfigurationValue;
  /** The setting's name, for the badge's accessible name. */
  label: string;
  repository: boolean;
  /** Settings files of the same project, for each layer's file name and Open. */
  files: readonly SettingsFileLayer[];
  /** Remove the value at `layer`, so the next layer down applies. */
  onReset: (layer: ConfigurationLayer) => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const kind = badgeForValue(value);
  if (!kind) return null;
  const badgeLabel = badgeLabelForValue(value, kind);
  const rows = layerRows(value, repository);
  const reset = resetFor(value);
  const fileOf = (layer: ConfigurationLayer) => files.find((file) => file.layer === layer && file.path && file.displayPath);
  const source = fileOf(value.source);
  return <DropdownMenu>
    <DropdownMenuTrigger asChild>
      <SourceBadge kind={kind} label={badgeLabel} aria-haspopup="menu" aria-label={`${label}: where this value comes from`} />
    </DropdownMenuTrigger>
    <DropdownMenuContent align="start" className="w-[26rem] max-w-[calc(100vw-2rem)] p-1.5">
      <div className="px-2 pt-1.5 pb-2">
        <div className="text-body font-medium">Where this value comes from</div>
        <div className="text-support text-muted-foreground">Highest first. The first layer with a value wins.</div>
      </div>
      <ol aria-label="Layers" className="flex flex-col gap-0.5">
        {rows.map((row) => {
          const file = row.layer === "repositoryLocal" || row.layer === "repositoryShared" ? fileOf(row.layer) : undefined;
          return <li key={row.layer} data-layer={row.layer} aria-current={row.winning ? "true" : undefined}
            className={cn("flex min-h-8 items-center gap-2 rounded-md px-2 text-body", row.winning && "font-medium text-foreground")}>
            <span className="shrink-0">{row.title}</span>
            {file?.displayPath && <span className="min-w-0 truncate font-mono text-code text-faint">{shortFileName(file.displayPath)}</span>}
            <span className={cn("ml-auto max-w-[45%] shrink-0 truncate text-body", row.value === null ? "text-faint" : "font-mono", row.overridden && "text-faint line-through")}>
              {row.value ?? "not set"}
            </span>
            {row.winning && <Check aria-label="Applies" className="size-3.5 shrink-0 text-foreground" />}
          </li>;
        })}
      </ol>
      {(reset || source) && <DropdownMenuSeparator />}
      {/* Design 09.32: a filled Reset button and the file as a link, on one line. */}
      <div className="flex items-center gap-2 px-1 pt-1 pb-0.5">
        {reset && <DropdownMenuItem disabled={busy} className="tx-control h-7 shrink-0 rounded-md px-2.5" onSelect={() => {
          setBusy(true);
          void onReset(reset.layer).finally(() => setBusy(false));
        }}><RotateCcw />{reset.label}</DropdownMenuItem>}
        {source?.path && source.displayPath && <DropdownMenuItem title={`Open ${shortFileName(source.displayPath)}`} className="h-7 min-w-0 px-1 text-muted-foreground data-[highlighted]:bg-transparent data-[highlighted]:text-foreground data-[highlighted]:underline underline-offset-2" onSelect={() => void openSettingsPath(source.path!, source.displayPath!)}>
          <span className="truncate">Open {shortFileName(source.displayPath)}</span>
        </DropdownMenuItem>}
      </div>
    </DropdownMenuContent>
  </DropdownMenu>;
}
