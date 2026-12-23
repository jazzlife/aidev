/**
 * aidev-tools — runtime integration with the Nado AI Dev platform gateway
 * (Laya decisions, remote targets) and the MCP server the providers inject.
 */

// aidevToolsService: used by the Claude/Codex runtime providers (MCP server config), the MCP bridge routes,
// ai-analyze (pickAnalysisModel: the account's model for an analysis) and server/index.ts (Claude login, notification
// and routed-run-end reports to the gateway).
export { aidevToolsService, sanitizeAidevOptions, composeAgentInstructions, agentInstructionParts, buildOpenCodeAidevConfig } from './aidev-tools.service.js';
export type { AidevTurnOptions } from './aidev-tools.service.js';
// delegateTaskService / delegatePauseService: wired by server/index.ts to the chat runs (orchestration chats' sub-tasks
// and usage-limit pauses — docs/aidev/ORCHESTRATION-PLAN.md §6–§7), stopped on shutdown; read by providers'
// /sessions/running for the chat list (who works, which chats wait).
export { delegateTaskService } from './delegate-task.service.js';
export type { SubTaskWorker } from './delegate-task.service.js';
export { delegatePauseService } from './delegate-pause.service.js';
// sessionMemoryService: what a compacted chat still knows — used by websocket (idle compaction, each turn) and providers (a fork).
export { sessionMemoryService } from './session-memory.service.js';
// aidevToolsMcpRoutes: mounted by server/index.ts at /api/aidev-tools-mcp (local token protected).
export { default as aidevToolsMcpRoutes } from './aidev-tools-mcp.routes.js';
// aidevToolsRoutes: mounted by server/index.ts at /api/aidev-tools (user-authenticated; called by the gateway for lesson curation).
export { default as aidevToolsRoutes } from './aidev-tools.routes.js';
