export { WS_OPEN_STATE, connectedClients } from './services/websocket-state.service.js';
export { createWebSocketServer } from './services/websocket-server.service.js';
// chatRunRegistry: the scheduled-messages dispatcher (next queued turn) and server/index.ts (a routed run's end to the
// aidev gateway) listen for settled runs through it.
export { chatRunRegistry } from './services/chat-run-registry.service.js';
// Consumed by the providers module's sessions watcher, which announces the
// sessions it (re)indexed from disk through the same builder the chat gateway
// uses, so both paths put the identical delta on the wire.
export { broadcastSessionUpserted, broadcastSessionUpsertedBatch } from './services/session-upsert-broadcast.service.js';
// runDetachedChatTurn: used by the scheduled-messages module to run a turn
// from a timer, with no socket to stream to or report errors on.
export { runDetachedChatTurn } from './services/chat-websocket.service.js';
// idleCompactionService: used by the providers module to stop a chat's background compaction before the chat is forked.
export { idleCompactionService } from './services/idle-compaction.service.js';
// stopRunForDeletion: used by the providers module's session deletion to end the chat's run before its files go.
export { stopRunForDeletion } from './services/chat-websocket.service.js';
export type { ProviderRuntimeGateway } from './services/chat-websocket.service.js';
