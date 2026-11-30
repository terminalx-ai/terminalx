import { useState } from "react";
import { Gripper, Pencil, Plus, Zap } from "@/icons";
import { AgentMark } from "@/components/AgentMark";
import {
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  MenuShortcut,
} from "@/components/ui/menu";
import { cn } from "@/lib/cn";
import {
  addFavouriteSlot,
  FAVOURITE_SHORTCUT_IDS,
  isFavouriteAgent,
  reorderFavouriteSlots,
  useFavouriteSlots,
  type FavouriteModelSlot,
} from "@/lib/favouriteModels";
import { useShortcutKeycaps } from "@/lib/hotkeys";
import { EFFORT_LABEL, prettyModelId, useModels } from "@/lib/models";
import { openSettingRow } from "@/lib/settingsLinks";

/**
 * Favourites section at the top of the model picker (PRO-219, designs 04.02 & 04.03):
 * shows saved slots with their shortcuts (⌃⌘1–5), supports drag-to-reorder,
 * notes when a slot switches to the other agent ("Opens in new tab"),
 * and offers "Add a favourite" and "Edit favourites".
 */
export function FavouriteModelsMenu({
  currentHarness,
  currentModel,
  currentEffort,
  currentFast,
  disabled = false,
  onApplySlot,
}: {
  currentHarness: string;
  currentModel: string;
  currentEffort?: string | null;
  currentFast?: boolean;
  disabled?: boolean;
  onApplySlot: (slot: FavouriteModelSlot) => void;
}) {
  const slots = useFavouriteSlots();
  const keysOf = useShortcutKeycaps();
  const claudeModels = useModels("claude");
  const codexModels = useModels("codex");
  const [dragFrom, setDragFrom] = useState<number | null>(null);
  const [dragOver, setDragOver] = useState<number | null>(null);

  const labelFor = (slot: FavouriteModelSlot) => {
    const list = slot.agent === "claude" ? claudeModels : codexModels;
    return list.find((m) => m.id === slot.model)?.label ?? prettyModelId(slot.model);
  };

  const filled = slots
    .map((slot, index) => (slot ? { slot, index } : null))
    .filter((entry): entry is { slot: FavouriteModelSlot; index: number } => entry !== null);
  const hasEmptySlot = slots.some((s) => s === null);
  const canAddCurrent = isFavouriteAgent(currentHarness) && !!currentModel && hasEmptySlot;

  return (
    <>
      <DropdownMenuLabel className="flex items-center justify-between">
        <span>Favourites</span>
      </DropdownMenuLabel>
      {filled.map(({ slot, index }) => {
        const effortLabel = slot.effort ? (EFFORT_LABEL[slot.effort] ?? slot.effort) : null;
        const opensNewTab = slot.agent !== currentHarness;
        const keys = keysOf(FAVOURITE_SHORTCUT_IDS[index]);
        return (
          <DropdownMenuItem
            key={index}
            disabled={disabled}
            draggable
            onDragStart={(e) => {
              setDragFrom(index);
              e.dataTransfer.effectAllowed = "move";
              e.dataTransfer.setData("text/plain", String(index));
            }}
            onDragOver={(e) => {
              e.preventDefault();
              if (dragOver !== index) setDragOver(index);
            }}
            onDragLeave={() => {
              if (dragOver === index) setDragOver(null);
            }}
            onDrop={(e) => {
              e.preventDefault();
              const raw = e.dataTransfer.getData("text/plain");
              const from = dragFrom ?? (raw ? Number(raw) : NaN);
              if (Number.isInteger(from) && from !== index) {
                reorderFavouriteSlots(from, index);
              }
              setDragFrom(null);
              setDragOver(null);
            }}
            onDragEnd={() => {
              setDragFrom(null);
              setDragOver(null);
            }}
            onSelect={() => onApplySlot(slot)}
            data-testid={`favourite-menu-slot-${index}`}
            className={cn(
              "flex items-center gap-2 py-1.5",
              dragOver === index && dragFrom !== index && "ring-1 ring-accent",
            )}
          >
            <Gripper aria-hidden className="size-3 shrink-0 cursor-grab text-faint" />
            <AgentMark id={slot.agent} decorative className="size-3.5 shrink-0" />
            <span className="min-w-0 flex-1">
              <span className="flex items-center gap-1.5 truncate">
                <span className="truncate text-foreground">{labelFor(slot)}</span>
                {effortLabel && <span className="shrink-0 text-xs text-muted-foreground">{effortLabel}</span>}
                {slot.agent === "claude" && slot.fast && (
                  <span className="inline-flex shrink-0 items-center gap-0.5 rounded bg-warning/15 px-1 text-2xs font-medium text-warning">
                    <Zap aria-hidden className="size-2.5" />
                    Fast
                  </span>
                )}
              </span>
              {opensNewTab && (
                <span className="block text-2xs text-faint" data-testid={`favourite-menu-new-tab-${index}`}>
                  Opens in new tab
                </span>
              )}
            </span>
            {keys.length > 0 && <MenuShortcut keys={keys} />}
          </DropdownMenuItem>
        );
      })}
      {canAddCurrent && (
        <DropdownMenuItem
          disabled={disabled}
          onSelect={(e) => {
            e.preventDefault();
            if (!isFavouriteAgent(currentHarness) || !currentModel) return;
            addFavouriteSlot({
              agent: currentHarness,
              model: currentModel,
              effort: currentEffort ?? null,
              fast: currentHarness === "claude" && currentFast === true,
            });
          }}
          data-testid="favourite-menu-add"
          className="gap-2 text-muted-foreground"
        >
          <Plus aria-hidden className="size-3.5 shrink-0" />
          <span>Add a favourite</span>
        </DropdownMenuItem>
      )}
      <DropdownMenuItem
        onSelect={() => openSettingRow("defaultModels.slots")}
        data-testid="favourite-menu-edit"
        className="gap-2 text-muted-foreground"
      >
        <Pencil aria-hidden className="size-3.5 shrink-0" />
        <span>Edit favourites</span>
      </DropdownMenuItem>
      <DropdownMenuSeparator />
    </>
  );
}
