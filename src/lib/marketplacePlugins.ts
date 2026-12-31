import { ALL_CATALOG_ITEMS, resolvePluginDetail } from "@/lib/pluginCatalog";
import type { ActivePluginSlashCommand, MarketplacePluginState } from "@/lib/marketplacePluginsState";

export {
  addMarketplacePlugin,
  getMarketplacePluginState,
  hydrateMarketplacePlugins,
  removeMarketplacePlugin,
  setMarketplacePluginDisabled,
  subscribeMarketplacePlugins,
  useActivePluginSlashCommands,
  useMarketplacePlugins,
  type ActivePluginSlashCommand,
  type MarketplacePluginState,
} from "@/lib/marketplacePluginsState";

/** Return slash commands for every added, enabled Marketplace plugin (e.g. `/gdocs`, `/gsheets`, `/gmail`). */
export function getActivePluginSlashCommands(state: MarketplacePluginState): ActivePluginSlashCommand[] {
  if (state.added.length === 0) return [];
  const addedSet = new Set(state.added);
  const disabledSet = new Set(state.disabled);
  const seen = new Set<string>();
  const commands: ActivePluginSlashCommand[] = [];

  for (const item of ALL_CATALOG_ITEMS) {
    if (!addedSet.has(item.name) || disabledSet.has(item.name)) continue;
    const detail = resolvePluginDetail(item);
    for (const entry of detail.commands) {
      const normalized = entry.command.replace(/^\/+/, "").trim();
      if (!normalized || seen.has(normalized.toLowerCase())) continue;
      seen.add(normalized.toLowerCase());
      commands.push({
        name: normalized,
        description: entry.description,
        pluginName: item.name,
        pluginTitle: item.title,
        icon: item.icon,
        tint: item.tint,
      });
    }
  }
  return commands;
}
