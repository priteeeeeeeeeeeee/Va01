import { claudeProvider } from "./claude.js";
import { codexProvider } from "./codex.js";
import { mockProvider } from "./mock.js";

/**
 * @typedef {object} TurnInput
 * @property {object} agent          the agent record (workspace, model, sessionId, permissionMode, …)
 * @property {string} prompt         the text for this turn
 * @property {string} systemPrompt   agent instructions plus Openna's own guidance
 * @property {{ url: string } | null} mcp  Openna's MCP endpoint for this agent
 * @property {AbortSignal} signal    aborted when the user cancels the turn
 * @property {(event: { type: "session", sessionId: string } | { type: "text" | "activity", text: string }) => void} onEvent
 */

export const providers = {
  [claudeProvider.id]: claudeProvider,
  [codexProvider.id]: codexProvider,
  [mockProvider.id]: mockProvider,
};

export function getProvider(id) {
  const provider = providers[id];
  if (!provider) throw new Error(`Unknown provider: ${id}`);
  return provider;
}

export function providerSummaries() {
  return Object.values(providers).map(({ id, label, models, permissionModes }) => ({ id, label, models, permissionModes }));
}
