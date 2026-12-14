import { useEffect, useMemo, useState } from "react";
import { agentName } from "@/components/AgentMark";
import { supportsFastMode } from "@/components/chat/FastModeControls";
import { Check } from "@/icons";
import { DropdownMenuItem, DropdownMenuSeparator, useCloseMenu } from "@/components/ui/menu";
import type { FavouriteModel } from "@/lib/favourites";
import { buildUnifiedModelChoices } from "@/lib/modelLoadouts";
import type { ModelInfo } from "@/lib/api";
import { setReviewModel, type ReviewModelChoice } from "@/lib/onDemandReview";
import { prettyModelId, refreshModels, useModels } from "@/lib/models";
import { useSessionStore } from "@/lib/sessions";
import { AgentModelMenu } from "./AgentModelMenu";

/** Use the chat picker without changing a running session or the last-used agent while browsing. */
export function SavedModelPicker({ value, onSave, allowFast = false }: {
  value?: FavouriteModel;
  onSave: (choice: FavouriteModel) => void;
  allowFast?: boolean;
}) {
  const close = useCloseMenu();
  const catalog = useModels();
  const { harnesses } = useSessionStore();
  const [browsing, setBrowsing] = useState<string>();
  useEffect(() => { void refreshModels(); }, []);
  const choices = useMemo(() => buildUnifiedModelChoices(catalog), [catalog]);
  const agents = useMemo(() => {
    const names = new Map(harnesses.map((h) => [h.id.toLowerCase(), h.name]));
    const providers = new Set(choices.map((choice) => choice.provider));
    for (const id of providers) {
      if (!names.has(id)) names.set(id, agentName(id));
    }
    return Array.from(names, ([id, name]) => ({
      id, name, disabled: !providers.has(id), hint: providers.has(id) ? undefined : "No models listed",
    }));
  }, [harnesses, choices]);
  const provider = browsing ?? value?.provider ?? choices[0]?.provider ?? "";
  const models = catalog.filter((model) => model.harness.toLowerCase() === provider);
  const current = value?.provider === provider ? value : undefined;
  const selected = models.find((model) => model.id === current?.model);

  const pick = (agent: string, id: string) => {
    const model = catalog.find((m) => m.harness.toLowerCase() === agent && m.id === id);
    if (!model) return;
    const previous = value?.provider === agent ? value : undefined;
    const effort = previous?.effort && model.efforts.includes(previous.effort)
      ? previous.effort
      : model.defaultEffort ?? model.efforts[0] ?? null;
    onSave({
      provider: agent, model: id, label: model.label, effort,
      fast: allowFast && !!previous?.fast && supportsFastMode(agent, id),
    });
    close?.();
  };

  return (
    <AgentModelMenu
      context="settings"
      current={{ provider, model: current?.model ?? null, effort: current?.effort ?? null, fast: !!current?.fast }}
      agents={agents}
      models={models}
      allChoices={choices}
      modelRowValue={selected?.label ?? current?.label ?? current?.model ?? "Choose model"}
      emptyModelsSlot={<DropdownMenuItem onSelect={(e) => { e.preventDefault(); void refreshModels(); }}>Refresh models</DropdownMenuItem>}
      efforts={selected?.efforts ?? []}
      defaultEffort={selected?.defaultEffort}
      fastSupported={allowFast && !!current && supportsFastMode(provider, current.model)}
      onPickAgent={setBrowsing}
      onPickModel={(id) => pick(provider, id)}
      onSwitch={(request) => pick(request.provider, request.model)}
      onPickEffort={(effort) => current && onSave({ ...current, effort })}
      onToggleFast={(fast) => current && onSave({ ...current, fast })}
    />
  );
}

export function reviewModelLabel(value: ReviewModelChoice | null, models: readonly ModelInfo[]) {
  if (!value) return "Same as default";
  const model = models.find((m) => m.harness.toLowerCase() === value.agent && m.id === value.model);
  const label = model?.label ?? (value.model ? prettyModelId(value.model) : "Default");
  return `${agentName(value.agent)} · ${label}`;
}

export function ReviewModelPicker({ value }: { value: ReviewModelChoice | null }) {
  return (
    <>
      <DropdownMenuItem onSelect={() => setReviewModel(null)} data-testid="review-model-default">
        <span className="flex size-3.5 shrink-0 items-center justify-center">
          {!value && <Check className="size-3.5 text-accent" />}
        </span>
        <span>Same as default</span>
      </DropdownMenuItem>
      <DropdownMenuSeparator />
      <SavedModelPicker
        value={value ? { provider: value.agent, model: value.model, effort: value.effort ?? null, fast: false } : undefined}
        onSave={({ provider, model, effort }) => setReviewModel({ agent: provider, model, effort })}
      />
    </>
  );
}
