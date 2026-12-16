'use strict';

const fs = require('node:fs');
const { atomicWriteJson, readJsonSafe } = require('./paths');

const TOOL_LABELS = {
  run_command: '运行终端命令',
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

class ActivityStore {
  constructor(files, options = {}) {
    this.files = files;
    this.staleTimeoutMs = (options.staleTimeoutSec || 900) * 1000;
    this.conversations = {};
    this.lastUpdatedAt = 0;
    this.lastDiskMtime = 0;
    this.simulatedActive = null; // Optional test/preview override
    this.reloadFromDisk(true);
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

      // Self-heal stale entries whose transcript hasn't moved and no hook arrived within staleTimeoutMs
      let lastFresh = c.updatedAt || 0;
      if (c.transcriptPath) {
        try {
          if (fs.existsSync(c.transcriptPath)) {
            const mt = fs.statSync(c.transcriptPath).mtimeMs;
            if (mt > lastFresh) lastFresh = mt;
          }
        } catch {}
      }
      if (nowMs - lastFresh > this.staleTimeoutMs) {
        c.status = 'idle';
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
};
