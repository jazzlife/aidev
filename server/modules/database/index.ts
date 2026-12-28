export { initializeDatabase } from '@/modules/database/init-db.js';
export { closeConnection, getConnection, getDatabasePath } from '@/modules/database/connection.js';
export { apiKeysDb } from '@/modules/database/repositories/api-keys.js';
export { appConfigDb } from '@/modules/database/repositories/app-config.js';
export { credentialsDb } from '@/modules/database/repositories/credentials.js';
export { githubTokensDb } from '@/modules/database/repositories/github-tokens.js';
export { notificationChannelEndpointsDb } from '@/modules/database/repositories/notification-channel-endpoints.js';
export { notificationPreferencesDb } from '@/modules/database/repositories/notification-preferences.js';
// providerModelsDb: used by Providers to persist user-managed custom model rows.
export { providerModelsDb } from '@/modules/database/repositories/provider-models.js';
// projectsDb: used by Projects, Worktrees, Git, WebSocket, and notification modules to persist and resolve project records.
export { projectsDb } from '@/modules/database/repositories/projects.db.js';
export { pushSubscriptionsDb } from '@/modules/database/repositories/push-subscriptions.js';
export { scanStateDb } from '@/modules/database/repositories/scan-state.db.js';
// sessionDraftsDb: used by User for drafts, Scheduled Messages for server-owned queued turns, and WebSocket to drop a queued turn sent early.
export { sessionDraftsDb } from '@/modules/database/repositories/session-drafts.db.js';
export type {
  QueuedSessionMessageRecord,
  SessionDraftRecord,
} from '@/modules/database/repositories/session-drafts.db.js';
export { sessionsDb } from '@/modules/database/repositories/sessions.db.js';
export { userDb } from '@/modules/database/repositories/users.js';
// userPreferencesDb: used by the User module to persist the settings that used to live in browser localStorage.
export { userPreferencesDb } from '@/modules/database/repositories/user-preferences.db.js';
export { vapidKeysDb } from '@/modules/database/repositories/vapid-keys.js';
export { scheduledMessagesDb } from './repositories/scheduled-messages.db.js';
export type { ScheduledMessageRow, ScheduledMessageStatus } from './repositories/scheduled-messages.db.js';
// delegatePausesDb: used by aidev-tools (delegate-pause.service) to keep an orchestration chat's work paused on a usage limit across restarts.
export { delegatePausesDb } from './repositories/delegate-pauses.db.js';
export type { DelegatePauseRow } from './repositories/delegate-pauses.db.js';
// chatLiveRunsDb: used by WebSocket (dispatchRun) to record a chat's live provider process, and by the server entry to tell the user, after a restart, which chats' work it cut.
export { chatLiveRunsDb } from './repositories/chat-live-runs.db.js';
export type { ChatLiveRunRow } from './repositories/chat-live-runs.db.js';
// chatStopsDb: written by the server entry (a turn that failed or hit a usage limit, work a restart cut) and aidev-tools (a resume that failed); read by providers (/sessions/running) for the chat list.
export { chatStopsDb } from './repositories/chat-stops.db.js';
export type { ChatStopKind, ChatStopRow } from './repositories/chat-stops.db.js';
// sessionMemoryDb: used by aidev-tools (session-memory.service) to keep what a chat's turns left worth remembering.
export { sessionMemoryDb } from './repositories/session-memory.db.js';
export type { MemoryFact, MemoryTurn } from './repositories/session-memory.db.js';
// voiceMessagesDb: used by providers (sessions.service) to keep and show what was said in a chat's voice chat.
export { voiceMessagesDb } from './repositories/voice-messages.db.js';
export type { VoiceMessageRow } from './repositories/voice-messages.db.js';
// unattendedRunsDb: used by providers (unattended-runs.service) to keep the conversations programs ran on their own with the project and folder they belong to.
export { unattendedRunsDb } from './repositories/unattended-runs.db.js';
export type { UnattendedRunRow } from './repositories/unattended-runs.db.js';
