import { useMemo } from "react";
import { useAgentModelMenu, type AgentModelMenuAgent, type AgentModelMenuProps } from "@/components/models/AgentModelMenu";
import type { ModelInfo } from "@/lib/api";
import type { ModelSwitchRequest } from "@/lib/favourites";
import { buildUnifiedModelChoices } from "@/lib/modelLoadouts";
import { EFFORT_LABEL } from "@/lib/models";

/** A form's plain launch value: what an automation, bot, schedule, pipeline or run stores. "" is "not named". */
export interface FormAgentValue {
  agent: string;
  model: string;
  effort: string;
  fast?: boolean;
  mode?: string;
}

/** What changed: a part of the value, or a whole favourite or search pick. */
export type FormAgentChange = "agent" | "model" | "effort" | "pick";

export interface FormAgentChoice {
  id: string;
  name: string;
  /** False lists it as "not installed"; it can still be chosen unless `disabled`. */
  available?: boolean;
  /** Shown and not selectable, also not through a favourite or the search. */
  disabled?: boolean;
  /** Why, on the agent's button. */
  hint?: string;
}

export interface FormAgentPickerInput {
  value: FormAgentValue;
  /** The next value, with the place's rules for a changed agent or model already applied. */
  onChange: (next: FormAgentValue, changed: FormAgentChange) => void;
  /** The agents this form can run. One agent is a fixed agent: other agents' favourites are shown but cannot be picked. */
  agents: readonly FormAgentChoice[];
  /** The models of every listed agent (Favourites, search and each agent's Model list come from it). */
  models: readonly ModelInfo[];
  /** The Model list's first choice for "" (the agent's default, the author's…); null offers none. */
  defaultModelLabel?: string | null;
  /** How the value reads while its model is "". Defaults to `defaultModelLabel`. */
  defaultModelText?: string;
  /** The Effort list's "" choice; null offers none. */
  defaultEffortLabel?: string | null;
  /** The efforts offered, when not the model's own. */
  efforts?: readonly string[];
  /** Whether the form has an effort at all. */
  withEffort?: boolean;
  /** Show the Effort row even when the model names no efforts (its "" choice still says what it comes to). */
  alwaysEffort?: boolean;
  /**
   * What a new model does to the effort: "keep" keeps one the model has (or any, for no model named), else "";
   * "reset" always clears it;
   * "model-default" takes the model's default.
   */
  effortOnModel?: "keep" | "reset" | "model-default";
  /** A saved model this app does not list: how it is named. */
  unknownModelLabel?: (id: string) => string;
  /** Accessible names of the Model and Effort lists. */
  groupLabels?: { model?: string; effort?: string };
  /** After a pick from Favourites or search: close the menu. */
  onPicked?: () => void;
}

const norm = (id: string) => id.trim().toLowerCase();

/** A stand-in for a saved model this app does not list, so it stays chosen and shown. */
function unknownModel(id: string, harness: string, label: string): ModelInfo {
  return { id, label, harness, efforts: [], defaultEffort: null, acceptsImages: false, isDefault: false, upgrade: null, description: null };
}

/**
 * The shared model picker (`AgentModelMenu`) over a form's plain value
 * (`{agent, model, effort}`): automations, bots, schedules, the issue
 * pipeline, a run's pieces and the new-tab menu. It returns the menu's props
 * and the parts a trigger shows. A form stores no Fast unless its value has
 * one, so the menu offers none.
 */
export function useFormAgentPicker(input: FormAgentPickerInput) {
  const {
    value, onChange, agents, models: allModels,
    defaultModelLabel = null, defaultEffortLabel = "Default", efforts: effortList, withEffort = true, alwaysEffort = false,
    effortOnModel = "keep", unknownModelLabel = (id) => id, groupLabels, onPicked,
  } = input;
  const { query, setQuery, searchInputRef, resetQuery } = useAgentModelMenu();
  const agentIds = useMemo(() => agents.filter((agent) => !agent.disabled).map((agent) => norm(agent.id)), [agents]);
  const agentId = norm(value.agent);
  const own = useMemo(() => allModels.filter((m) => norm(m.harness) === agentId), [allModels, agentId]);
  const listed = !value.model || own.some((m) => m.id === value.model);
  const models = listed ? own : [unknownModel(value.model, agentId, unknownModelLabel(value.model)), ...own];
  const current = models.find((m) => m.id === value.model) ?? null;
  const allChoices = useMemo(
    () => buildUnifiedModelChoices(allModels.filter((m) => agentIds.includes(norm(m.harness))), { currentHarness: agentId, availableHarnesses: agentIds }),
    [allModels, agentIds, agentId],
  );
  const menuAgents = useMemo<AgentModelMenuAgent[]>(
    () => agents.map((agent) => ({
      id: agent.id,
      name: agent.name,
      available: agent.available,
      disabled: agent.disabled,
      hint: agent.hint ?? (agent.available === false && norm(agent.id) !== agentId ? "not installed" : undefined),
    })),
    [agents, agentId],
  );

  const effortFor = (modelId: string, before: string): string => {
    const next = allModels.find((m) => m.id === modelId && agentIds.includes(norm(m.harness)));
    if (effortOnModel === "reset") return "";
    if (effortOnModel === "model-default") return next ? (next.defaultEffort ?? next.efforts[0] ?? "") : "";
    // No model named: the effort stays, for whatever model that comes to.
    if (!modelId) return before;
    return before && next?.efforts.includes(before) ? before : "";
  };
  const set = (patch: Partial<FormAgentValue>, changed: FormAgentChange) => onChange({ ...value, ...patch }, changed);

  const named = agents.find((agent) => norm(agent.id) === agentId);
  const efforts = effortList ?? current?.efforts ?? [];
  const effortShown = withEffort && (efforts.length > 0 || (alwaysEffort && defaultEffortLabel !== null));
  const modelText = value.model ? (current?.label ?? unknownModelLabel(value.model)) : (input.defaultModelText ?? defaultModelLabel ?? "Default");
  const effortText = value.effort ? (EFFORT_LABEL[value.effort] ?? value.effort) : (defaultEffortLabel ?? "Default");

  const menu = {
    context: "new",
    current: { provider: agentId, model: value.model || null, effort: value.effort || null, fast: value.fast === true },
    agents: menuAgents,
    models,
    allChoices,
    efforts: effortShown ? efforts : [],
    allowDefaultEffort: defaultEffortLabel !== null,
    ...(defaultEffortLabel !== null ? { defaultEffortLabel } : {}),
    alwaysShowEffort: effortShown,
    modelRowValue: modelText,
    ...(defaultModelLabel !== null ? { defaultModelLabel } : {}),
    modelGroupLabel: groupLabels?.model,
    effortGroupLabel: groupLabels?.effort,
    pickableProviders: agentIds,
    query,
    onQueryChange: setQuery,
    searchInputRef,
    onPickAgent: (id: string) => {
      if (norm(id) !== agentId) set({ agent: id, model: "", effort: "" }, "agent");
    },
    onPickModel: (model: string) => {
      if (model !== value.model) set({ model, effort: withEffort ? effortFor(model, value.effort) : value.effort }, "model");
    },
    onPickEffort: (effort: string | null) => {
      const next = effort ?? "";
      if (next !== value.effort) set({ effort: next }, "effort");
    },
    onSwitch: (req: ModelSwitchRequest) => {
      const provider = norm(req.provider);
      if (!agentIds.includes(provider)) return;
      const effort = req.effort ?? (withEffort ? effortFor(req.model, value.effort) : "");
      set({ agent: provider, model: req.model, effort: withEffort ? effort : value.effort, ...(value.fast !== undefined ? { fast: req.fast === true } : {}) }, "pick");
    },
    onClose: onPicked,
  } satisfies Omit<AgentModelMenuProps, "testIdPrefix">;
  return {
    menu,
    /** Clear the search when the menu closes. */
    resetQuery,
    /** What a trigger shows: the agent, the model and (when the form has one) the effort. */
    parts: { agent: named?.name ?? value.agent, model: modelText, effort: effortShown ? effortText : null },
  };
}
