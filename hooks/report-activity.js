'use strict';

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const {
  INTERNAL_CHATTER_MARKER,
  resolveSharedDataDir,
  atomicWriteJson,
  readJsonSafe,
  getDataFiles,
} = require('../sidecars/standby-daemon/lib/paths');

function sanitizeWorkspaceName(workspacePaths, cwd) {
  const candidate =
    (Array.isArray(workspacePaths) && workspacePaths.find((p) => typeof p === 'string' && p.trim())) ||
    (typeof cwd === 'string' && cwd.trim()) ||
    '';
  if (!candidate) return 'Antigravity workspace';
  const cleaned = candidate.replace(/[\\/]+$/, '');
  const base = path.basename(cleaned);
  return base || 'Antigravity workspace';
}

function sanitizeTaskHint(lastUserInput) {
  if (typeof lastUserInput !== 'string') return '';
  const compact = lastUserInput
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!compact) return '';
  return compact.length > 48 ? `${compact.slice(0, 48)}…` : compact;
}

function httpPostJson(urlString, headers, bodyObj, timeoutMs = 250) {
  return new Promise((resolve) => {
    try {
      const u = new URL(urlString);
      const payload = Buffer.from(JSON.stringify(bodyObj), 'utf-8');
      const req = http.request(
        {
          hostname: u.hostname,
          port: u.port || 80,
          path: u.pathname + u.search,
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': payload.length,
            ...headers,
          },
          timeout: timeoutMs,
        },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf-8');
            try {
              resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, data: JSON.parse(text) });
            } catch {
              resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, data: null });
            }
          });
        },
      );
      req.on('error', () => resolve({ ok: false, status: 0, data: null }));
      req.on('timeout', () => {
        req.destroy();
        resolve({ ok: false, status: 0, data: null });
      });
      req.write(payload);
      req.end();
    } catch {
      resolve({ ok: false, status: 0, data: null });
    }
  });
}

async function archiveConversationIfPossible(conversationId) {
  const lsAddr = (process.env.ANTIGRAVITY_LS_ADDRESS || '').trim();
  const csrf = (process.env.ANTIGRAVITY_CSRF_TOKEN || '').trim();
  if (!lsAddr || !csrf || !conversationId) return false;
  const res = await httpPostJson(
    `http://${lsAddr}/product.v1.ConversationService/UpdateConversation`,
    {
      'Connect-Protocol-Version': '1',
      'x-antigravity-csrf-token': csrf,
    },
    {
      conversationId,
      annotations: { archived: true },
    },
    1200,
  );
  return res.ok;
}

async function fetchRunningConversationIdsFromLs(chatterId) {
  const lsAddr = (process.env.ANTIGRAVITY_LS_ADDRESS || '').trim();
  const csrf = (process.env.ANTIGRAVITY_CSRF_TOKEN || '').trim();
  if (!lsAddr || !csrf) return null;
  const res = await httpPostJson(
    `http://${lsAddr}/product.v1.ConversationService/ListConversations`,
    {
      'Connect-Protocol-Version': '1',
      'x-antigravity-csrf-token': csrf,
    },
    { pageSize: 30, includeArchived: false },
    250,
  );
  if (!res.ok || !res.data || !Array.isArray(res.data.conversations)) return null;
  const map = new Map();
  for (const c of res.data.conversations) {
    if (!c || !c.id || c.id === chatterId) continue;
    const isRunning = c.state && (c.state.runState === 'RUN_STATE_RUNNING' || c.state.runState === 'RUN_STATE_CANCELLING');
    map.set(c.id, {
      id: c.id,
      title: (c.annotations && c.annotations.title) || (c.state && c.state.summary) || '',
      running: Boolean(isRunning),
      updateTime: (c.state && c.state.updateTime) || null,
    });
  }
  return map;
}

function readStdin(timeoutMs = 500) {
  return new Promise((resolve) => {
    let done = false;
    const chunks = [];
    const finish = () => {
      if (done) return;
      done = true;
      resolve(Buffer.concat(chunks).toString('utf-8'));
    };
    const timer = setTimeout(finish, timeoutMs);
    timer.unref();
    process.stdin.on('data', (chunk) => chunks.push(chunk));
    process.stdin.on('end', () => {
      clearTimeout(timer);
      finish();
    });
    process.stdin.on('error', () => {
      clearTimeout(timer);
      finish();
    });
    process.stdin.resume();
  });
}

async function main() {
  try {
    const raw = (await readStdin(600)).trim();
    if (!raw) return;

    let payload;
    try {
      payload = JSON.parse(raw);
    } catch {
      return;
    }

    const conversationId = typeof payload.conversationId === 'string' ? payload.conversationId.trim() : '';
    const hookEventName = typeof payload.hookEventName === 'string' ? payload.hookEventName.trim() : '';
    if (!conversationId || !hookEventName) return;

    const files = getDataFiles(resolveSharedDataDir());
    const chatterSession = readJsonSafe(files.chatterSessionPath, {}) || {};
    const isMarkedInternal =
      (typeof payload.lastUserInput === 'string' && payload.lastUserInput.includes(INTERNAL_CHATTER_MARKER)) ||
      (chatterSession.conversationId && chatterSession.conversationId === conversationId);

    if (isMarkedInternal) {
      if (chatterSession.conversationId !== conversationId || !chatterSession.archived) {
        const archivedOk = await archiveConversationIfPossible(conversationId);
        atomicWriteJson(files.chatterSessionPath, {
          ...chatterSession,
          conversationId,
          archived: Boolean(chatterSession.archived || archivedOk),
          updatedAt: Date.now(),
        });
      }
      return;
    }

    const now = Date.now();
    const state = readJsonSafe(files.activityPath, { conversations: {}, updatedAt: now }) || {
      conversations: {},
      updatedAt: now,
    };
    if (!state.conversations || typeof state.conversations !== 'object') {
      state.conversations = {};
    }

    const prev = state.conversations[conversationId] || {};
    const workspaceName = sanitizeWorkspaceName(payload.workspacePaths, payload.cwd);
    const taskHint = sanitizeTaskHint(payload.lastUserInput) || prev.taskHint || '';
    const toolName =
      payload.toolCall && typeof payload.toolCall.name === 'string'
        ? payload.toolCall.name
        : hookEventName === 'Stop'
          ? ''
          : prev.lastTool || '';
    const modelName =
      typeof payload.modelName === 'string' && payload.modelName.trim()
        ? payload.modelName.trim()
        : prev.modelName || 'auto';

    let status = prev.status || 'idle';
    let backgroundPending = Boolean(prev.backgroundPending);
    let recordedEvent = hookEventName;
    if (hookEventName === 'PreInvocation' || hookEventName === 'PreToolUse' || hookEventName === 'PostToolUse') {
      status = 'running';
      backgroundPending = false;
    } else if (hookEventName === 'Stop') {
      const canceled = payload.terminationReason === 'USER_CANCELED';
      if (payload.fullyIdle === false && !canceled) {
        // Turn yielded while background terminal commands or subagents are still running!
        status = 'running';
        backgroundPending = true;
        recordedEvent = 'StopWaitingBackground';
      } else {
        status = 'idle';
        backgroundPending = false;
        recordedEvent = 'Stop';
      }
    } else if (hookEventName === 'SessionStart') {
      status = prev.status === 'running' ? 'running' : 'idle';
    }

    const effectiveTool =
      toolName || (backgroundPending ? prev.lastTool || 'run_command' : '');

    const entry = {
      conversationId,
      status,
      source: 'hook',
      backgroundPending,
      fullyIdle: hookEventName === 'Stop' ? payload.fullyIdle !== false : false,
      modelName,
      workspaceName,
      taskHint,
      lastTool: effectiveTool,
      lastEvent: recordedEvent,
      transcriptPath: typeof payload.transcriptPath === 'string' ? payload.transcriptPath : prev.transcriptPath || '',
      startedAt: status === 'running' ? (prev.status === 'running' && prev.startedAt ? prev.startedAt : now) : null,
      updatedAt: now,
    };
    state.conversations[conversationId] = entry;

    // Best-effort reconcile with live ConversationService on key transitions
    if (hookEventName === 'PreInvocation' || hookEventName === 'Stop') {
      const lsMap = await fetchRunningConversationIdsFromLs(chatterSession.conversationId || '');
      if (lsMap) {
        for (const [id, info] of lsMap.entries()) {
          if (id === conversationId) {
            if (info.title && !entry.title) entry.title = info.title;
            continue;
          }
          const existing = state.conversations[id];
          if (info.running) {
            state.conversations[id] = {
              ...(existing || {}),
              conversationId: id,
              status: 'running',
              title: info.title || (existing && existing.title) || '',
              workspaceName: (existing && existing.workspaceName) || 'Antigravity workspace',
              modelName: (existing && existing.modelName) || 'auto',
              taskHint: (existing && existing.taskHint) || sanitizeTaskHint(info.title),
              startedAt: (existing && existing.startedAt) || now,
              updatedAt: now,
            };
          } else if (existing && existing.status === 'running' && !existing.backgroundPending) {
            existing.status = 'idle';
            existing.updatedAt = now;
          }
        }
      }
    }

    // Prune ancient idle entries (> 24h) to keep state compact
    for (const [id, c] of Object.entries(state.conversations)) {
      if (c && c.status !== 'running' && now - (c.updatedAt || 0) > 24 * 3600 * 1000) {
        delete state.conversations[id];
      }
    }

    state.updatedAt = now;
    atomicWriteJson(files.activityPath, state);

    // Push instant wakeup to running Sidecar if present
    const serverInfo = readJsonSafe(files.serverInfoPath, null);
    if (serverInfo && serverInfo.port) {
      const host = serverInfo.host || '127.0.0.1';
      const headers = {};
      if (serverInfo.token) headers['x-sidecar-token'] = serverInfo.token;
      await httpPostJson(
        `http://${host}:${serverInfo.port}/api/hook-event`,
        headers,
        {
          event: entry,
          updatedAt: now,
        },
        200,
      );
    }
  } catch {
    // Always fail open — never interfere with agent execution
  } finally {
    process.stdout.write('{}\n');
  }
}

if (require.main === module) {
  main().then(() => process.exit(0));
}

module.exports = {
  sanitizeWorkspaceName,
  sanitizeTaskHint,
};
