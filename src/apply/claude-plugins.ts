// The Claude Code plugins lane (apply.claudePlugins), now the generic extension lane (extensions/lane.ts) driven by the Claude
// adapter (extensions/claude.ts). This file keeps every name it exported, so importers do not change.

export {
  autoUpdateOn,
  autoUpdatePassOn,
  claudePluginsLane,
  gitSource,
  linkEscapes,
  parseInstalled,
  parseMarketplaces,
  parseSettings,
  partText,
  sourceOwner,
  stageRoot,
  treeDiff,
  treeHash,
  verdictsPath,
} from "./extensions/claude.ts";
export type { ClaudePluginsConfig, PluginEnv, PluginLaneResult } from "./extensions/claude.ts";
