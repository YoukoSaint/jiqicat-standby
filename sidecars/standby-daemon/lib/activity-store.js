'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const {
  INTERNAL_CHATTER_MARKER,
  resolveAppDataDir,
  atomicWriteJson,
  readJsonSafe,
} = require('./paths');

const TOOL_LABELS = {
  run_command: '运行终端命令',
  background_task: '终端后台任务运行中',
  edit_file: '修改代码文件',
  write_file: '生成新文件',
  read_file: '深度阅读代码',
  search_web: '检索网络资料',
  invoke_subagent: '调度子代理协作',
  run_workflow: '编排自动化流程',
  call_mcp_tool: '调用扩展工具',
};

function mapModelToCatId(modelName) {
  const s = String(modelName || '').toLowerCase();
  if (s.includes('carbon')) return 'carbon';
  if (s.includes('argon')) return 'argon';
  if (s.includes('hydrogen') || s.includes('flash')) return 'hydrogen';
  if (s.includes('neon') || s.includes('orchestrator') || s.includes('pro')) return 'neon';
  return null;
}

function formatToolLabel(toolName) {
  if (!toolName) return '深度思考推理';
  return TOOL_LABELS[toolName] || `执行 ${toolName}`;
}

function formatElapsed(startedAt, nowMs = Date.now()) {
  if (!startedAt || startedAt > nowMs) return '刚刚起步';
  const sec = Math.max(1, Math.floor((nowMs - startedAt) / 1000));
  if (sec < 60) return `${sec} 秒`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  if (min < 60) return rem > 0 ? `${min} 分 ${rem} 秒` : `${min} 分钟`;
  const hr = Math.floor(min / 60);
  const m2 = min % 60;
  return `${hr} 小时 ${m2} 分`;
}

function readTailUtf8(filePath, maxBytes = 64 * 1024) {
  let fd = null;
  try {
    const stat = fs.statSync(filePath);
    if (stat.size <= 0) return { text: '', mtimeMs: stat.mtimeMs };
    const start = Math.max(0, stat.size - maxBytes);
    const len = stat.size - start;
    const buf = Buffer.allocUnsafe(len);
    fd = fs.openSync(filePath, 'r');
    fs.readSync(fd, buf, 0, len, start);
    return { text: buf.toString('utf-8'), mtimeMs: stat.mtimeMs };
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

function inspectTranscriptTail(text) {
  if (!text) return null;
  if (text.includes(INTERNAL_CHATTER_MARKER)) {
    return { internalChatter: true, running: false, pendingBackgroundTasks: [] };
  }
  const lines = text.split(/\r?\n/);
  const chronological = [];
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || !line.startsWith('{')) continue;
    try {
      chronological.push(JSON.parse(line));
    } catch {}
  }
  if (chronological.length === 0) return null;

  // Track background tasks (e.g., long-running terminal commands) chronologically across the tail
  const pendingBgTasks = new Set();
  for (const o of chronological) {
    const c = typeof o.content === 'string' ? o.content : '';
    if (!c) continue;

    if (c.includes('All your subagents and background tasks have been stopped')) {
      pendingBgTasks.clear();
      continue;
    }

    // Background task launched (run_command / workflow / etc.)
    const bgMatches = c.matchAll(/Tool is running as a background task with task id:\s*([^\s"'<>]+)/g);
    for (const m of bgMatches) {
      if (m[1]) pendingBgTasks.add(m[1].trim());
    }

    // Background task finished / killed / failed notifications
    const finMatches = c.matchAll(/Task id "([^"]+)"\s+(?:finished|exited|completed|killed|stopped|failed)/gi);
    for (const m of finMatches) {
      if (m[1]) pendingBgTasks.delete(m[1].trim());
    }
    const senderMatches = c.matchAll(/sender=([^\s]+)[^\n]*(?:finished|exited|completed|killed|stopped|failed)/gi);
    for (const m of senderMatches) {
      if (m[1]) pendingBgTasks.delete(m[1].trim());
    }
    const statusDoneMatches = c.matchAll(/Task:\s*([^\s]+)\s+Status:\s*(?:DONE|EXITED|KILLED|FAILED|STOPPED)/gi);
    for (const m of statusDoneMatches) {
      if (m[1]) pendingBgTasks.delete(m[1].trim());
    }
    const killedMatches = c.matchAll(/(?:Killed|Terminated)\s+task\s+"?([^\s"]+)"?/gi);
    for (const m of killedMatches) {
      if (m[1]) pendingBgTasks.delete(m[1].trim());
    }
  }

  const recentObjs = chronological.slice(-16).reverse();
  const last = recentObjs[0];
  let modelName = '';
  let lastTool = '';
  let taskHint = '';

  for (const o of recentObjs) {
    if (!modelName && typeof o.model === 'string' && o.model.trim()) {
      modelName = o.model.trim();
    }
    if (!lastTool && Array.isArray(o.tool_calls) && o.tool_calls.length > 0) {
      const firstTc = o.tool_calls[0];
      if (firstTc && typeof firstTc.name === 'string') lastTool = firstTc.name;
    }
    if (!taskHint && o.type === 'USER_INPUT' && typeof o.content === 'string') {
      const clean = o.content.replace(/<\/?USER_REQUEST>/g, '').replace(/\s+/g, ' ').trim();
      if (clean && !clean.includes(INTERNAL_CHATTER_MARKER)) {
        taskHint = clean.length > 48 ? `${clean.slice(0, 48)}…` : clean;
      }
    }
  }

  let running = false;
  const statusUpper = String(last.status || '').toUpperCase();
  if (statusUpper === 'ERROR' || statusUpper === 'CANCELLED' || statusUpper === 'CANCELED') {
    running = false;
  } else if (pendingBgTasks.size > 0) {
    // Even if the planner yielded its turn while waiting passively, background terminal tasks are STILL running!
    running = true;
    if (!lastTool || lastTool === 'manage_task' || lastTool === 'update_focus') {
      lastTool = 'background_task';
    }
  } else if (last.type === 'USER_INPUT' || last.type === 'GENERIC' || last.type === 'SYSTEM_MESSAGE') {
    // SYSTEM_MESSAGE wakeup (e.g. task finished notification) means the agent is actively waking up to process results!
    if (last.type === 'SYSTEM_MESSAGE' && typeof last.content === 'string' && last.content.includes('All your subagents and background tasks have been stopped')) {
      running = false;
    } else {
      running = true;
    }
  } else if (last.type === 'PLANNER_RESPONSE') {
    const tcs = Array.isArray(last.tool_calls) ? last.tool_calls : [];
    if (tcs.length > 0) {
      const waitingOnUser = tcs.every((tc) => tc && tc.name === 'ask_question');
      running = !waitingOnUser;
    } else {
      running = statusUpper === 'RUNNING' || statusUpper === 'PENDING';
    }
  }

  return {
    internalChatter: false,
    running,
    backgroundPending: pendingBgTasks.size > 0,
    pendingBackgroundTasks: Array.from(pendingBgTasks),
    modelName,
    lastTool,
    taskHint,
    lastType: last.type || '',
  };
}

class ActivityStore {
  constructor(files, options = {}) {
    this.files = files;
    this.staleTimeoutMs = (options.staleTimeoutSec || 900) * 1000;
    this.brainDir =
      options.brainDir !== undefined
        ? options.brainDir
        : process.env.JIQICAT_BRAIN_DIR !== undefined
          ? process.env.JIQICAT_BRAIN_DIR || null
          : path.join(resolveAppDataDir(), 'brain');
    this.conversations = {};
    this.workspaceCache = new Map();
    this.workspaceInFlight = new Set();
    this.lastUpdatedAt = 0;
    this.lastDiskMtime = 0;
    this.lastBrainScanAt = 0;
    this.simulatedActive = null; // Optional test/preview override
    this.reloadFromDisk(true);
  }

  _fetchWorkspaceNameAsync(convId) {
    if (!convId || this.workspaceCache.has(convId) || this.workspaceInFlight.has(convId)) return;
    const exeEnv = (process.env.ANTIGRAVITY_AGENTAPI_EXE || '').trim();
    const file = exeEnv || 'agentapi';
    const isDirect = !exeEnv || path.basename(exeEnv).toLowerCase().startsWith('agentapi');
    const args = [...(isDirect ? [] : ['agentapi']), 'get-conversation-metadata', convId];

    this.workspaceInFlight.add(convId);
    execFile(file, args, { encoding: 'utf-8', timeout: 4000, windowsHide: true }, (err, stdout) => {
      this.workspaceInFlight.delete(convId);
      if (err) {
        this.workspaceCache.set(convId, '');
        return;
      }
      try {
        const parsed = JSON.parse(String(stdout || '').trim() || '{}');
        const uris =
          parsed?.response?.conversationMetadata?.metadata?.workspaceUris ||
          parsed?.conversationMetadata?.metadata?.workspaceUris ||
          parsed?.metadata?.workspaceUris;
        if (Array.isArray(uris) && uris.length > 0 && typeof uris[0] === 'string') {
          let p = uris[0];
          if (p.startsWith('file://')) {
            p = decodeURIComponent(p.replace(/^file:\/\/\/?/i, ''));
          }
          const base = path.basename(p.replace(/[\\/]+$/, ''));
          this.workspaceCache.set(convId, base || '');
          return;
        }
      } catch {}
      this.workspaceCache.set(convId, '');
    });
  }

  scanTranscripts(nowMs = Date.now(), force = false) {
    if (!this.brainDir) return;
    if (!force && nowMs - this.lastBrainScanAt < 1500) return;
    this.lastBrainScanAt = nowMs;

    let entries;
    try {
      if (!fs.existsSync(this.brainDir)) return;
      entries = fs.readdirSync(this.brainDir, { withFileTypes: true });
    } catch {
      return;
    }

    const chatterId = this.getChatterConversationId();
    const freshWindowMs = Math.min(this.staleTimeoutMs, 20 * 60 * 1000);

    for (const dirent of entries) {
      if (!dirent.isDirectory() || dirent.name.startsWith('.')) continue;
      const cid = dirent.name;
      if (chatterId && cid === chatterId) continue;

      const tPath = path.join(this.brainDir, cid, '.system_generated', 'logs', 'transcript.jsonl');
      let stat;
      try {
        stat = fs.statSync(tPath);
      } catch {
        continue;
      }

      const existing = this.conversations[cid];
      if (nowMs - stat.mtimeMs > freshWindowMs) {
        if (existing && existing.status === 'running' && existing.source === 'transcript') {
          existing.status = 'idle';
          existing.updatedAt = nowMs;
        }
        continue;
      }

      // Check if an explicit fully-idle Stop hook arrived after this transcript mtime
      if (
        existing &&
        existing.lastEvent === 'Stop' &&
        existing.fullyIdle !== false &&
        !existing.backgroundPending &&
        existing.updatedAt >= stat.mtimeMs
      ) {
        continue;
      }

      const tail = readTailUtf8(tPath);
      if (!tail) continue;
      const parsed = inspectTranscriptTail(tail.text);
      if (!parsed || parsed.internalChatter) continue;

      // Also check active background task log files so long-running terminal commands stay fresh!
      let latestTaskLogMtime = stat.mtimeMs;
      if (parsed.pendingBackgroundTasks && parsed.pendingBackgroundTasks.length > 0) {
        const tasksDir = path.join(this.brainDir, cid, '.system_generated', 'tasks');
        for (const tid of parsed.pendingBackgroundTasks) {
          const shortName = tid.split('/').pop();
          if (!shortName) continue;
          try {
            const logStat = fs.statSync(path.join(tasksDir, `${shortName}.log`));
            if (logStat.mtimeMs > latestTaskLogMtime) latestTaskLogMtime = logStat.mtimeMs;
          } catch {}
        }
      }

      const hookBackgroundNewer = Boolean(
        existing &&
          existing.source === 'hook' &&
          existing.backgroundPending &&
          (existing.updatedAt || 0) >= stat.mtimeMs,
      );

      if (parsed.running) {
        const cachedWs = this.workspaceCache.get(cid);
        if (cachedWs === undefined && !(existing && existing.workspaceName && existing.workspaceName !== 'Antigravity workspace')) {
          this._fetchWorkspaceNameAsync(cid);
        }
        const wsName =
          (existing && existing.workspaceName && existing.workspaceName !== 'Antigravity workspace' ? existing.workspaceName : '') ||
          cachedWs ||
          'Antigravity workspace';

        this.conversations[cid] = {
          ...(existing || {}),
          conversationId: cid,
          status: 'running',
          source: existing && existing.source === 'hook' ? 'hook' : 'transcript',
          backgroundPending: Boolean(parsed.backgroundPending || hookBackgroundNewer),
          pendingBackgroundTasks: parsed.pendingBackgroundTasks || [],
          modelName: parsed.modelName || (existing && existing.modelName) || 'auto',
          workspaceName: wsName,
          taskHint: parsed.taskHint || (existing && existing.taskHint) || '',
          lastTool: parsed.lastTool || (existing && existing.lastTool) || '',
          transcriptPath: tPath,
          startedAt: (existing && existing.status === 'running' && existing.startedAt) || stat.mtimeMs,
          updatedAt: Math.max((existing && existing.updatedAt) || 0, latestTaskLogMtime),
        };
      } else if (existing && existing.status === 'running' && !hookBackgroundNewer && stat.mtimeMs >= (existing.updatedAt || 0)) {
        existing.status = 'idle';
        existing.backgroundPending = false;
        existing.pendingBackgroundTasks = [];
        existing.updatedAt = stat.mtimeMs;
      }
    }
  }

  setStaleTimeoutSec(sec) {
    this.staleTimeoutMs = Math.max(60, Number(sec) || 900) * 1000;
  }

  getChatterConversationId() {
    const info = readJsonSafe(this.files.chatterSessionPath, null);
    return info && typeof info.conversationId === 'string' ? info.conversationId : '';
  }

  reloadFromDisk(force = false) {
    try {
      if (!fs.existsSync(this.files.activityPath)) return false;
      const stat = fs.statSync(this.files.activityPath);
      if (!force && stat.mtimeMs === this.lastDiskMtime) return false;
      const data = readJsonSafe(this.files.activityPath, null);
      this.lastDiskMtime = stat.mtimeMs;
      if (data && data.conversations && typeof data.conversations === 'object') {
        this.conversations = data.conversations;
        this.lastUpdatedAt = data.updatedAt || Date.now();
        return true;
      }
    } catch {}
    return false;
  }

  ingestHookEvent(entry) {
    if (!entry || !entry.conversationId) return;
    const chatterId = this.getChatterConversationId();
    if (chatterId && entry.conversationId === chatterId) return;
    this.conversations[entry.conversationId] = entry;
    this.lastUpdatedAt = Date.now();
  }

  setSimulation(simPayload) {
    if (!simPayload || simPayload.active === false) {
      this.simulatedActive = null;
      return;
    }
    this.simulatedActive = {
      conversationId: 'sim-preview',
      status: 'running',
      modelName: simPayload.modelName || 'Gemini 4 Neon',
      workspaceName: simPayload.workspaceName || 'jiqicat-standby',
      taskHint: simPayload.taskHint || '正在调试极其猫待机屏保插件',
      lastTool: simPayload.lastTool || 'edit_file',
      lastEvent: 'PreToolUse',
      startedAt: Date.now(),
      updatedAt: Date.now(),
    };
  }

  resetAll() {
    this.simulatedActive = null;
    const now = Date.now();
    for (const c of Object.values(this.conversations)) {
      if (c && c.status === 'running') {
        c.status = 'idle';
        c.updatedAt = now;
      }
    }
    this.lastUpdatedAt = now;
    try {
      atomicWriteJson(this.files.activityPath, {
        conversations: this.conversations,
        updatedAt: now,
      });
    } catch {}
  }

  getSummary(nowMs = Date.now()) {
    const chatterId = this.getChatterConversationId();
    const active = [];

    if (this.simulatedActive) {
      active.push(this.simulatedActive);
    }

    for (const c of Object.values(this.conversations)) {
      if (!c || c.status !== 'running') continue;
      if (chatterId && c.conversationId === chatterId) continue;

      // Self-heal stale entries whose transcript and background task logs haven't moved within staleTimeoutMs
      let lastFresh = c.updatedAt || 0;
      if (c.transcriptPath) {
        try {
          if (fs.existsSync(c.transcriptPath)) {
            const mt = fs.statSync(c.transcriptPath).mtimeMs;
            if (mt > lastFresh) lastFresh = mt;
          }
        } catch {}
      }
      if (this.brainDir && Array.isArray(c.pendingBackgroundTasks) && c.pendingBackgroundTasks.length > 0) {
        const tasksDir = path.join(this.brainDir, c.conversationId, '.system_generated', 'tasks');
        for (const tid of c.pendingBackgroundTasks) {
          const shortName = String(tid).split('/').pop();
          if (!shortName) continue;
          try {
            const lm = fs.statSync(path.join(tasksDir, `${shortName}.log`)).mtimeMs;
            if (lm > lastFresh) lastFresh = lm;
          } catch {}
        }
      }
      if (nowMs - lastFresh > this.staleTimeoutMs) {
        c.status = 'idle';
        c.backgroundPending = false;
        c.pendingBackgroundTasks = [];
        continue;
      }
      active.push(c);
    }

    active.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    const primary = active[0] || null;
    const earliestStart = active.reduce(
      (min, item) => (item.startedAt && item.startedAt < min ? item.startedAt : min),
      primary && primary.startedAt ? primary.startedAt : nowMs,
    );

    return {
      activeCount: active.length,
      isWorking: active.length > 0,
      simulated: Boolean(this.simulatedActive),
      primaryWorkspace: (primary && primary.workspaceName) || 'Gemini workspace',
      primaryTool: (primary && primary.lastTool) || '',
      primaryToolLabel: formatToolLabel(primary && primary.lastTool),
      primaryTaskHint: (primary && primary.taskHint) || '',
      primaryModelName: (primary && primary.modelName) || '',
      primaryModelCat: mapModelToCatId(primary && primary.modelName),
      elapsedLabel: active.length > 0 ? formatElapsed(earliestStart, nowMs) : '0 秒',
      activeConversations: active.map((c) => ({
        conversationId: c.conversationId,
        workspaceName: c.workspaceName || 'Antigravity workspace',
        modelName: c.modelName || 'auto',
        lastTool: c.lastTool || '',
        toolLabel: formatToolLabel(c.lastTool),
        taskHint: c.taskHint || '',
        startedAt: c.startedAt || c.updatedAt || nowMs,
        updatedAt: c.updatedAt || nowMs,
      })),
    };
  }
}

module.exports = {
  ActivityStore,
  mapModelToCatId,
  formatToolLabel,
  formatElapsed,
  inspectTranscriptTail,
};
