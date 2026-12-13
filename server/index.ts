#!/usr/bin/env node
// Load environment variables before other imports execute.
import './load-env.js';
import fs, { promises as fsPromises } from 'fs';
import path from 'path';
import os from 'os';
import http from 'http';

import express, { type NextFunction, type Request, type Response } from 'express';
import cors from 'cors';

import { AppError, findApplicationRoot, getModuleDirectory, IS_PLATFORM, terminalTextStyles } from '@/shared/utils.js';
import {
    closeSessionsWatcher,
    initializeSessionsWatcher,
    providerRuntimeService,
} from '@/modules/providers/index.js';
import { chatRunRegistry, createWebSocketServer, runDetachedChatTurn } from '@/modules/websocket/index.js';

import { getConnectableHost } from '../shared/networkHosts.js';

import { createGitModule } from './modules/git/index.js';
import {
    authenticateToken,
    authenticateWebSocket,
    authRoutes,
    validateApiKey,
} from './modules/auth/index.js';
import { taskmasterRoutes } from './modules/taskmaster/index.js';
import { commandsRoutes } from './modules/commands/index.js';
import { settingsRoutes } from './modules/settings/index.js';
import { createSystemModule } from './modules/system/index.js';
import { createAgentModule } from './modules/agent/index.js';
import projectModuleRoutes from './modules/projects/projects.routes.js';
import notificationRoutes from './modules/notifications/notifications.routes.js';
import { userRoutes } from './modules/user/index.js';
import {
    getPluginPort,
    pluginsRoutes,
    startEnabledPluginServers,
    stopAllPlugins,
} from './modules/plugins/index.js';
import providerRoutes from './modules/providers/provider.routes.js';
import { voiceRoutes } from './modules/voice/index.js';
import { aiAnalyzeRoutes } from './modules/ai-analyze/index.js';
import {
    closeScheduledMessageDispatcher,
    initializeScheduledMessageDispatcher,
    scheduledMessagesRoutes,
} from './modules/scheduled-messages/index.js';
import browserUseRoutes from './modules/browser-use/browser-use.routes.js';
import { assetsRoutes } from './modules/assets/index.js';
import { fileTreeRoutes } from './modules/file-tree/index.js';
import { worktreesRoutes } from './modules/worktrees/index.js';
import browserUseMcpRoutes from './modules/browser-use/browser-use-mcp.routes.js';
import { aidevToolsMcpRoutes, aidevToolsRoutes, aidevToolsService, delegatePauseService, delegateTaskService } from './modules/aidev-tools/index.js';
import { claudeAuthStore } from './modules/providers/index.js';

// Nado AI Dev: the platform-managed Claude subscription token (in-app login) applies to every
// Claude process this server starts, so it must be in process.env before any provider runs.
claudeAuthStore.loadIntoEnv();
// ...and the gateway learns its expiry (reminder pushes) once it is reachable after start-up.
setTimeout(() => {
  const managed = claudeAuthStore.info();
  if (managed) void aidevToolsService.reportClaudeAuth({ expires_at: managed.expiresAt });
}, 15_000).unref();
// C-06: every notification event also goes to the gateway, which decides how loudly to tell the phone.
onNotificationEvent(({ event, sessionName }: { event: { code?: string; sessionId?: string | null; provider?: string | null; meta?: Record<string, unknown> }; sessionName: string | null }) => {
  void aidevToolsService.reportNotification(event, sessionName);
});
// A routed run's end reaches the gateway when the turn ends, whether or not an app has the chat open: its outcome and
// independent verification no longer wait for the chat to be opened (a `superseded` end is not settled, as in the apps).
chatRunRegistry.onRunSettled((sessionId, end) => {
  if (end.aidevRunId) void aidevToolsService.reportRunEnd(end.aidevRunId, { sessionId, exitCode: end.exitCode, aborted: end.aborted, usageLimit: end.usageLimit, modelVersion: end.modelVersion });
  recordChatStop(sessionId, end);
  // An orchestration chat's turn (docs/aidev/ORCHESTRATION-PLAN.md §6.5, §7.3): its sub-tasks stop with it, and a usage
  // limit (or the named Fable's own share) pauses the chat until it lifts. Every other turn has no conductor.
  if (end.conductor && end.aidevRunId) {
    delegateTaskService.conductorSettled(end.aidevRunId);
    // the turn ended here, not in a restart: nothing to resume (a queued turn that already started keeps its record)
    if (!chatRunRegistry.isProcessing(sessionId)) delegatePauseService.clearRunning(sessionId);
    if (end.usageLimit || end.modelLimit) {
      delegatePauseService.pause({
        kind: 'conductor', sessionId, userId: end.conductor.userId, parentRunId: end.aidevRunId, role: null, engine: end.conductor.provider,
        model: end.modelLimit?.model ?? end.conductor.model, effort: end.conductor.effort, task: end.conductor.command, lastReport: null,
        resumeOptions: end.conductor.options, limitKind: end.modelLimit ? 'model' : 'account', blockedUntil: end.modelLimit?.resetsAt ?? end.usageLimit?.resetsAt ?? null,
      });
    }
  }
});
// An orchestration chat's conductor turn is recorded while it runs: a restart (a deploy) that cuts it resumes the chat
// with "[재개] 서버 재시작으로 중단됨" once the server is back (ORCHESTRATION-PLAN §18.3 L8).
chatRunRegistry.onRunStarted((sessionId, start) => {
  try {
    chatStopsDb.clear(sessionId);
  } catch {
    // the chat list keeps showing the old stop until the next run clears it
  }
  // A new chat's routed run was created before the chat existed: it gets its chat now, not only when the turn ends.
  if (start.aidevRunId && start.firstTurn) void aidevToolsService.reportRunSession(start.aidevRunId, sessionId);
  if (!start.conductor || !start.aidevRunId) return;
  delegatePauseService.markRunning({
    sessionId, userId: start.conductor.userId, parentRunId: start.aidevRunId, engine: start.conductor.provider,
    model: start.conductor.model, effort: start.conductor.effort, task: start.conductor.command, resumeOptions: start.conductor.options,
  });
});
/**
 * The chat list shows a chat whose turn did not finish (a usage limit, an error) until its next run. An orchestration
 * chat's usage limit is shown by its pause instead; a turn the user stopped is not a stop.
 */
function recordChatStop(sessionId: string, end: { exitCode: number; aborted: boolean; usageLimit: { resetsAt?: number | null } | null; conductor: unknown; modelLimit: unknown }): void {
  if (end.aborted || (end.exitCode === 0 && !end.usageLimit) || (end.conductor && (end.usageLimit || end.modelLimit))) return;
  try {
    chatStopsDb.set(sessionId, end.usageLimit
      ? { kind: 'limit', detail: null, until: end.usageLimit.resetsAt ?? null }
      : { kind: 'failed', detail: `exit ${end.exitCode}` });
  } catch (error) {
    console.warn('[Chat] stop not recorded:', error instanceof Error ? error.message : error);
  }
}
// A chat_live_runs row written before this process started is a chat whose live work the restart cut.
const SERVER_PROCESS_STARTED_AT = Date.now();
/**
 * At start-up: tells the user which chats' live turn or background work the restart (a deploy, or a crash) cut, so it
 * does not stop silently (2026-12-11 Lakmon). An orchestration chat whose conductor turn was cut is not told here: it
 * resumes by itself (delegate pauses `interrupted`), and is told if that fails.
 */
function reportWorkCutByRestart(): void {
  try {
    for (const row of chatLiveRunsDb.takeStartedBefore(SERVER_PROCESS_STARTED_AT)) {
      if (delegatePausesDb.listForSession(row.session_id).some((pause) => pause.kind === 'interrupted')) continue;
      const session = sessionsDb.getSessionById(row.session_id);
      if (!session) continue;
      chatStopsDb.set(row.session_id, { kind: 'cut', detail: null });
      void aidevToolsService.reportNotification({
        code: 'run.cut', sessionId: row.session_id, provider: row.provider,
        meta: { message: '서버가 다시 시작되며 진행 중이던 작업(백그라운드 작업 포함)이 끊겼습니다 — 채팅에서 이어서 진행하라고 요청해 주세요' },
      }, session.custom_name ?? null);
      console.log(`[Chat] live work of ${row.session_id} was cut by the restart (running since ${new Date(row.started_at).toISOString()})`);
    }
  } catch (error) {
    console.warn('[Chat] work cut by the restart not reported:', error instanceof Error ? error.message : error);
  }
}
// delegate_task finds an orchestration chat's running turn among the chat runs.
delegateTaskService.configure({ activeConductor: (aidevRunId) => chatRunRegistry.activeConductor(aidevRunId) });
import { browserUseService } from './modules/browser-use/browser-use.service.js';
import { chatLiveRunsDb, chatStopsDb, delegatePausesDb, initializeDatabase, sessionsDb } from './modules/database/index.js';
import { configureWebPush, onNotificationEvent } from './modules/notifications/index.js';

const __dirname = getModuleDirectory(import.meta.url);
// The server source runs from /server, while the compiled output runs from /dist-server/server.
// Resolving the app root once keeps every repo-level lookup below aligned across both layouts.
const APP_ROOT = findApplicationRoot(__dirname);
const installMode = fs.existsSync(path.join(APP_ROOT, '.git')) ? 'git' : 'npm';
// Version of the code that is actually running, captured once at process
// startup. This intentionally does NOT re-read package.json per request: after
// an update replaces the files on disk, package.json reflects the NEW version
// while this long-lived process still runs the OLD code. The frontend bundle is
// rebuilt on update, so a mismatch between this value and the frontend's
// build-time version means the server was updated but not restarted.
const RUNNING_VERSION = (() => {
    try {
        return JSON.parse(fs.readFileSync(path.join(APP_ROOT, 'package.json'), 'utf8')).version || null;
    } catch {
        return null;
    }
})();
const systemRoutes = createSystemModule({
    appRoot: APP_ROOT,
    installMode,
    isPlatform: IS_PLATFORM,
});
console.log('SERVER_PORT from env:', process.env.SERVER_PORT);

const app = express();
const server = http.createServer(app);
const queryClaude = providerRuntimeService.getRunner('claude');
const queryCursor = providerRuntimeService.getRunner('cursor');
const queryCodex = providerRuntimeService.getRunner('codex');
const queryOpenCode = providerRuntimeService.getRunner('opencode');
const queryGemini = providerRuntimeService.getRunner('gemini');
const gitRoutes = createGitModule({
    queryClaude,
    queryCursor,
});
const agentRoutes = createAgentModule({
    queryClaude,
    queryCursor,
    queryCodex,
    queryOpenCode,
    queryGemini,
});

// Single WebSocket server that handles chat, shell, and plugin proxy paths.
createWebSocketServer(server, {
    verifyClient: {
        isPlatform: IS_PLATFORM,
        authenticateWebSocket,
    },
    chat: {
        runtime: providerRuntimeService,
    },
    shell: {
        resolveProviderSessionId: (sessionId, provider) => {
            const dbSession = sessionsDb.getSessionById(sessionId);
            if (dbSession) {
                return dbSession.provider_session_id ?? null;
            }

            return null;
        },
    },
    getPluginPort,
});

app.use(cors({ exposedHeaders: ['X-Refreshed-Token', 'X-Auth-Error'] }));
app.use(express.json({
    limit: '50mb',
    type: (req) => {
        // Skip multipart/form-data requests (for file uploads like images)
        const contentType = req.headers['content-type'] || '';
        if (contentType.includes('multipart/form-data')) {
            return false;
        }
        return contentType.includes('json');
    }
}));
app.use(express.urlencoded({ limit: '50mb', extended: true }));

// Public health check endpoint (no authentication required)
app.get('/health', (req, res) => {
    res.json({
        status: 'ok',
        timestamp: new Date().toISOString(),
        installMode,
        version: RUNNING_VERSION
    });
});

// Optional API key validation (if configured)
app.use('/api', validateApiKey);

// Authentication routes (public)
app.use('/api/auth', authRoutes);

// File Tree API Routes (protected)
app.use('/api/file-tree', authenticateToken, fileTreeRoutes);

// Projects API Routes (protected)
app.use('/api/projects', authenticateToken, projectModuleRoutes);

// Chat attachment upload/serving (global ~/.cloudcli/assets store, protected)
app.use('/api/assets', authenticateToken, assetsRoutes);

// Git API Routes (protected)
app.use('/api/git', authenticateToken, gitRoutes);

// Git worktree management (protected)
app.use('/api/worktrees', authenticateToken, worktreesRoutes);

// TaskMaster API Routes (protected)
app.use('/api/taskmaster', authenticateToken, taskmasterRoutes);

// Commands API Routes (protected)
app.use('/api/commands', authenticateToken, commandsRoutes);

// Settings API Routes (protected)
app.use('/api/settings', authenticateToken, settingsRoutes);

app.use('/api/system', authenticateToken, systemRoutes);

app.use('/api/notifications', authenticateToken, notificationRoutes);

// User API Routes (protected)
app.use('/api/user', authenticateToken, userRoutes);

// Plugins API Routes (protected)
app.use('/api/plugins', authenticateToken, pluginsRoutes);

// Browser MCP bridge API (local token protected)
app.use('/api/browser-use-mcp', browserUseMcpRoutes);

// aidev-tools MCP bridge API (local token protected; Laya decisions + remote targets via the gateway)
app.use('/api/aidev-tools-mcp', aidevToolsMcpRoutes);
// aidev-tools user API (gateway → runtime: lesson curation for failed runs)
app.use('/api/aidev-tools', authenticateToken, aidevToolsRoutes);

// Browser API Routes (protected)
app.use('/api/browser-use', authenticateToken, browserUseRoutes);

// Unified provider MCP routes (protected)
app.use('/api/providers', authenticateToken, providerRoutes);
app.use('/api/scheduled-messages', authenticateToken, scheduledMessagesRoutes);

// Agent API Routes (uses API key authentication)
app.use('/api/agent', agentRoutes);

app.use('/api/voice', authenticateToken, voiceRoutes);

// AI analysis contract v1 (gateway /ai/v1 → this runtime): one tool-less model turn on the account's own Claude subscription
app.use('/api/ai-analyze', authenticateToken, aiAnalyzeRoutes);

// Serve public files (like api-docs.html)
app.use(express.static(path.join(APP_ROOT, 'public')));

// Static files served after API routes
// Add cache control: HTML files should not be cached, but assets can be cached
app.use(express.static(path.join(APP_ROOT, 'dist'), {
    setHeaders: (res, filePath) => {
        if (filePath.endsWith('.html')) {
            // Prevent HTML caching to avoid service worker issues after builds
            res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
            res.setHeader('Pragma', 'no-cache');
            res.setHeader('Expires', '0');
        } else if (filePath.match(/\.(js|css|woff2?|ttf|eot|svg|png|jpg|jpeg|gif|ico)$/)) {
            // Cache static assets for 1 year (they have hashed names)
            res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        }
    }
}));

// API Routes (protected)
// /api/config endpoint removed - no longer needed
// Frontend now uses window.location for WebSocket URLs

// Chat uploads live under /api/assets (server/modules/assets), which stores
// images and general files in the global ~/.cloudcli/assets folder.

// Serve React app for all other routes (excluding static files)
app.get('*', (req, res) => {
    // Skip requests for static assets (files with extensions)
    if (path.extname(req.path)) {
        return res.status(404).send('Not found');
    }

    // Only serve index.html for HTML routes, not for static assets
    // Static assets should already be handled by express.static middleware above
    const indexPath = path.join(APP_ROOT, 'dist', 'index.html');

    // Check if dist/index.html exists (production build available)
    if (fs.existsSync(indexPath)) {
        // Set no-cache headers for HTML to prevent service worker issues
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
        res.setHeader('Pragma', 'no-cache');
        res.setHeader('Expires', '0');
        res.sendFile(indexPath);
    } else {
        // In development, redirect to Vite dev server only if dist doesn't exist
        const redirectHost = getConnectableHost(req.hostname);
        res.redirect(`${req.protocol}://${redirectHost}:${VITE_PORT}`);
    }
});

// global error middleware must be last
app.use((err: unknown, req: Request, res: Response, next: NextFunction) => {
  if (err instanceof AppError) {
    return res.status(err.statusCode).json({
      success: false,
      error: {
        code: err.code,
        message: err.message,
        details: err.details,
      },
    });
  }

  console.error(err);

  return res.status(500).json({
    success: false,
    error: {
      code: 'INTERNAL_ERROR',
      message: 'Internal server error',
    },
  });
});

const SERVER_PORT = Number.parseInt(process.env.SERVER_PORT || '3001', 10);
const HOST = process.env.HOST || '0.0.0.0';
const DISPLAY_HOST = getConnectableHost(HOST);
const VITE_PORT = process.env.VITE_PORT || 5173;
const LOCAL_SERVER_MARKER_PATH = path.join(os.homedir(), '.cloudcli', 'local-server.json');

function getErrorCode(error: unknown): string | undefined {
    if (typeof error !== 'object' || error === null || !('code' in error)) {
        return undefined;
    }
    return String(error.code);
}

function getErrorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

async function writeLocalServerMarker() {
    const marker = {
        pid: process.pid,
        host: HOST,
        port: Number.parseInt(String(SERVER_PORT), 10),
        url: `http://${DISPLAY_HOST}:${SERVER_PORT}`,
        installMode,
        appRoot: APP_ROOT,
        updatedAt: new Date().toISOString(),
    };

    await fsPromises.mkdir(path.dirname(LOCAL_SERVER_MARKER_PATH), { recursive: true });
    await fsPromises.writeFile(LOCAL_SERVER_MARKER_PATH, JSON.stringify(marker, null, 2), 'utf8');
}

async function removeLocalServerMarker() {
    try {
        const raw = await fsPromises.readFile(LOCAL_SERVER_MARKER_PATH, 'utf8');
        const marker = JSON.parse(raw);
        if (marker.pid && marker.pid !== process.pid) return;
    } catch (error) {
        if (getErrorCode(error) === 'ENOENT') return;
    }

    try {
        await fsPromises.unlink(LOCAL_SERVER_MARKER_PATH);
    } catch (error) {
        if (getErrorCode(error) !== 'ENOENT') {
            console.warn('[WARN] Could not remove local server marker:', getErrorMessage(error));
        }
    }
}

// Initialize database and start server
async function startServer() {
    try {
        // Initialize authentication database
        await initializeDatabase();

        // Configure Web Push (VAPID keys)
        configureWebPush();

        // Check if running in production mode (dist folder exists)
        const distIndexPath = path.join(APP_ROOT, 'dist', 'index.html');
        const isProduction = fs.existsSync(distIndexPath);

        // Log Claude implementation mode
        console.log(`${terminalTextStyles.info('[INFO]')} Using Claude Agents SDK for Claude integration`);
        console.log('');

        if (isProduction) {
            console.log(`${terminalTextStyles.info('[INFO]')} To run in production mode, go to http://${DISPLAY_HOST}:${SERVER_PORT}`);
        }

        console.log(`${terminalTextStyles.info('[INFO]')} To run in development mode with hot-module replacement, go to http://${DISPLAY_HOST}:${VITE_PORT}`);
   
        server.listen(SERVER_PORT, HOST, async () => {
            const appInstallPath = APP_ROOT;
            await writeLocalServerMarker().catch((error) => {
                console.warn('[WARN] Could not write local server marker:', error.message);
            });

            console.log('');
            console.log(terminalTextStyles.dim('═'.repeat(63)));
            console.log(`  ${terminalTextStyles.bright('CloudCLI Server - Ready')}`);
            console.log(terminalTextStyles.dim('═'.repeat(63)));
            console.log('');
            console.log(`${terminalTextStyles.info('[INFO]')} Server URL:  ${terminalTextStyles.bright('http://' + DISPLAY_HOST + ':' + SERVER_PORT)}`);
            console.log(`${terminalTextStyles.info('[INFO]')} Installed at: ${terminalTextStyles.dim(appInstallPath)}`);
            console.log(`${terminalTextStyles.tip('[TIP]')}  Run "cloudcli status" for full configuration details`);
            console.log('');

            // Start watching the projects folder for changes
            await initializeSessionsWatcher();
            // Sends anything that came due while the server was not running,
            // then keeps polling.
            initializeScheduledMessageDispatcher(providerRuntimeService);
            // Orchestration chats paused on a usage limit resume by themselves once it lifts (the check restarts for
            // pauses left from before this start).
            delegatePauseService.configure({
                runDetachedTurn: (input) => runDetachedChatTurn(input, { runtime: providerRuntimeService }),
                isBusy: (sessionId) => chatRunRegistry.isProcessing(sessionId),
            });
            reportWorkCutByRestart();

            // Start server-side plugin processes for enabled plugins
            startEnabledPluginServers().catch(err => {
                console.error('[Plugins] Error during startup:', err.message);
            });
        });

        await closeSessionsWatcher();
        closeScheduledMessageDispatcher();
        // Clean up plugin processes on shutdown
        const shutdownRuntimeServices = async () => {
            // running sub-tasks of orchestration chats stop; their pauses stay in the database for the next start
            delegateTaskService.closeAll();
            delegatePauseService.close();
            try {
                await browserUseService.stopAllSessions();
            } catch (err) {
                console.error('[Browser] Error stopping sessions during shutdown:', getErrorMessage(err));
            }
            try {
                await stopAllPlugins();
            } catch (err) {
                console.error('[Plugins] Error stopping plugins during shutdown:', getErrorMessage(err));
            }
            try {
                await removeLocalServerMarker();
            } catch (err) {
                console.error('[Local Server] Error removing server marker during shutdown:', getErrorMessage(err));
            }
            process.exit(0);
        };
        process.on('SIGTERM', () => void shutdownRuntimeServices());
        process.on('SIGINT', () => void shutdownRuntimeServices());
    } catch (error) {
        console.error('[ERROR] Failed to start server:', error);
        process.exit(1);
    }
}

startServer();
