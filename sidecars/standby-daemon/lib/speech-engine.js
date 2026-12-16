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

const CAT_IDS = ['carbon', 'argon', 'hydrogen', 'neon'];

function renderTemplate(text, vars) {
  if (typeof text !== 'string') return '';
  return text.replace(/\{\{\s*(\w+)\s*\}\}/g, (_, key) => {
    const val = vars && vars[key] !== undefined && vars[key] !== null ? String(vars[key]) : '';
    return val;
  });
}

function parseAiLinesFromText(rawText) {
  if (typeof rawText !== 'string' || !rawText.trim()) return null;
  const cleaned = rawText.trim();

  const candidates = [];
  const fenceMatch = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch && fenceMatch[1]) {
    candidates.push(fenceMatch[1].trim());
  }
  const firstBrace = cleaned.indexOf('{');
  const lastBrace = cleaned.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    candidates.push(cleaned.slice(firstBrace, lastBrace + 1));
  }
  candidates.push(cleaned);

  for (const snippet of candidates) {
    try {
      const obj = JSON.parse(snippet);
      if (!obj || typeof obj !== 'object') continue;
      const result = {};
      let total = 0;
      for (const id of CAT_IDS) {
        const arr = obj[id];
        if (Array.isArray(arr)) {
          const valid = arr
            .filter((s) => typeof s === 'string' && s.trim().length > 0)
            .map((s) => s.trim().replace(/\s+/g, ' ').slice(0, 72));
          if (valid.length > 0) {
            result[id] = valid;
            total += valid.length;
          }
        }
      }
      if (total > 0) return result;
    } catch {}
  }
  return null;
}

function readLatestPlannerResponse(transcriptPath, afterStepIndex = -1) {
  try {
    if (!transcriptPath || !fs.existsSync(transcriptPath)) return null;
    const content = fs.readFileSync(transcriptPath, 'utf-8');
    const lines = content.split(/\r?\n/);
    let latest = null;
    for (const line of lines) {
      const t = line.trim();
      if (!t) continue;
      try {
        const obj = JSON.parse(t);
        if (
          obj &&
          obj.type === 'PLANNER_RESPONSE' &&
          typeof obj.content === 'string' &&
          obj.content.trim().length > 0 &&
          (typeof obj.step_index !== 'number' || obj.step_index > afterStepIndex)
        ) {
          latest = obj;
        }
      } catch {}
    }
    return latest;
  } catch {
    return null;
  }
}

function getHighestStepIndex(transcriptPath) {
  try {
    if (!transcriptPath || !fs.existsSync(transcriptPath)) return -1;
    const lines = fs.readFileSync(transcriptPath, 'utf-8').split(/\r?\n/);
    let maxIdx = -1;
    for (const line of lines) {
      const t = line.trim();
      if (!t) continue;
      try {
        const obj = JSON.parse(t);
        if (obj && typeof obj.step_index === 'number' && obj.step_index > maxIdx) {
          maxIdx = obj.step_index;
        }
      } catch {}
    }
    return maxIdx;
  } catch {
    return -1;
  }
}

function resolveAgentApiInvocation() {
  const exeEnv = (process.env.ANTIGRAVITY_AGENTAPI_EXE || '').trim();
  const file = exeEnv || 'agentapi';
  const isDirectAgentApi = !exeEnv || path.basename(exeEnv).toLowerCase().startsWith('agentapi');
  return {
    file,
    prefix: isDirectAgentApi ? [] : ['agentapi'],
  };
}

function runAgentApi(args, timeoutMs = 15000) {
  return new Promise((resolve) => {
    const { file, prefix } = resolveAgentApiInvocation();
    execFile(
      file,
      [...prefix, ...args],
      {
        encoding: 'utf-8',
        env: { ...process.env },
        timeout: timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
      },
      (err, stdout, stderr) => {
        if (err) {
          resolve({ ok: false, error: err.message, stderr: String(stderr || '') });
          return;
        }
        const raw = String(stdout || '').trim();
        try {
          resolve({ ok: true, data: raw ? JSON.parse(raw) : {}, raw });
        } catch {
          resolve({ ok: true, data: null, raw });
        }
      },
    );
  });
}

function extractConversationId(apiResult) {
  if (!apiResult || !apiResult.ok) return '';
  const d = apiResult.data;
  if (d && typeof d === 'object') {
    const direct =
      d.conversationId ||
      d.conversation_id ||
      (d.conversation && d.conversation.id) ||
      (d.response && (d.response.conversationId || d.response.conversation_id));
    if (typeof direct === 'string' && direct.trim()) return direct.trim();
  }
  const raw = apiResult.raw || '';
  const uuidMatch = raw.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
  return uuidMatch ? uuidMatch[0] : '';
}

class SpeechEngine {
  constructor(files, configStore, options = {}) {
    this.files = files;
    this.configStore = configStore;
    this.appDataDir = options.appDataDir || resolveAppDataDir();
    this.runAgentApiFn = options.runAgentApiFn || runAgentApi;
    this.onUpdated = options.onUpdated || null;

    this.chatterSession = readJsonSafe(files.chatterSessionPath, {}) || {};
    this.aiCache = readJsonSafe(files.aiCachePath, { lines: {}, generatedAt: 0 }) || {
      lines: {},
      generatedAt: 0,
    };
    this.inFlight = false;
    this.lastAttemptAt = 0;
    this.lastStatus = {
      state: 'idle', // 'idle' | 'generating' | 'ready' | 'fallback'
      message: '尚未触发实时生成',
      generatedAt: this.aiCache.generatedAt || 0,
      chatterConversationId: this.chatterSession.conversationId || '',
    };
  }

  getAiStatus() {
    return { ...this.lastStatus, inFlight: this.inFlight };
  }

  buildPrompt(activitySummary, customStyle, isChill = false) {
    const ws = activitySummary.primaryWorkspace || 'Gemini workspace';
    const tool = activitySummary.primaryToolLabel || '深度思考推理';
    const count = activitySummary.activeCount || 1;
    const elapsed = activitySummary.elapsedLabel || '几分钟';
    const task = activitySummary.primaryTaskHint || '自动化编码与方案推进';
    const styleLine = customStyle ? `\n用户额外风格偏好：${customStyle}` : '';
    const contextLine = isChill
      ? `当前实况上下文：主人暂时离开电脑，目前没有 Antigravity 对话在干活，四只猫猫正在屏幕上悠闲暖屏值班、互相闲聊吐槽等主人回来。${styleLine}`
      : `当前 Antigravity 实况上下文：工作区「${ws}」，活跃对话 ${count} 个，已运行 ${elapsed}，最新动作「${tool}」，任务主题「${task}」。${styleLine}`;

    return [
      INTERNAL_CHATTER_MARKER,
      '你是 Antigravity 桌面待机动画里 4 只「极其猫」的实况台词生成器。',
      '【严格要求】',
      '1. 绝对不要调用任何工具，也不要读写任何文件，直接一步回复。',
      '2. 只输出一个合法 JSON 对象，不要输出任何额外解释文字或 Markdown 标题。',
      '3. JSON 必须包含四个键："carbon"、"argon"、"hydrogen"、"neon"，每个键对应包含 2 句中文台词的数组（每句 16~38 字，可爱、有赛博猫猫感、贴合当前状态，可偶尔用“喵”或轻松摸鱼吐槽）。',
      '',
      '四只猫人设：',
      '- carbon（碳碳猫·暗夜架构师）：冷静深沉、爱聊架构推理与方案拆解',
      '- argon（氩氩猫·赛博排障官）：戴紫护目镜、对 Bug 零容忍、爱扫雷查隐患',
      '- hydrogen（氢氢猫·轻盈极速喵）：活泼元气、主打超低延迟光速写代码',
      '- neon（氖氖猫·霓虹全能王）：统筹大局、多任务总控与成果冲刺',
      '',
      contextLine,
      '',
      '输出格式示例：{"carbon":["...","..."],"argon":["...","..."],"hydrogen":["...","..."],"neon":["...","..."]}',
    ].join('\n');
  }

  getSpeechPools(activitySummary, kind = 'working') {
    const modeKind = kind === true ? 'done' : kind === false ? 'working' : kind;
    const isDone = modeKind === 'done';
    const isChill = modeKind === 'chill';
    const cfg = this.configStore.getConfig();
    const scriptsDoc = this.configStore.getScripts();
    const packs = (scriptsDoc && scriptsDoc.packs) || {};
    const activePack = packs[cfg.scriptPack] || packs.default || Object.values(packs)[0] || { working: {}, done: {}, chill: {} };
    const defaultPack = (this.configStore.defaultScripts && this.configStore.defaultScripts.packs && this.configStore.defaultScripts.packs.default) || {};

    const vars = {
      workspace: activitySummary.primaryWorkspace || 'Gemini workspace',
      tool: activitySummary.primaryToolLabel || '深度思考推理',
      activeCount: String(activitySummary.activeCount || 0),
      elapsed: activitySummary.elapsedLabel || '0 秒',
      task: activitySummary.primaryTaskHint || '当前任务',
    };

    const pools = {};
    const section = isDone
      ? (activePack.done || defaultPack.done || {})
      : isChill
        ? (activePack.chill || defaultPack.chill || {})
        : (activePack.working || {});

    const aiMatchesKind =
      this.aiCache &&
      this.aiCache.lines &&
      ((isChill && this.aiCache.kind === 'chill') || (!isChill && this.aiCache.kind !== 'chill'));

    for (const id of CAT_IDS) {
      const scriptLines = (Array.isArray(section[id]) ? section[id] : [])
        .map((line) => renderTemplate(line, vars))
        .filter(Boolean);

      const aiLines =
        !isDone && aiMatchesKind && Array.isArray(this.aiCache.lines[id])
          ? this.aiCache.lines[id].filter((s) => typeof s === 'string' && s.trim())
          : [];

      if (isDone || cfg.speechMode === 'script') {
        pools[id] = scriptLines.map((text) => ({ text, source: 'script' }));
      } else if (cfg.speechMode === 'ai') {
        if (aiLines.length > 0) {
          pools[id] = aiLines.map((text) => ({ text, source: 'ai' }));
        } else {
          pools[id] = scriptLines.map((text) => ({ text, source: 'script' }));
        }
      } else {
        // Hybrid mode: interleave fresh AI lines and preset script lines
        const merged = [];
        const maxLen = Math.max(aiLines.length, scriptLines.length);
        for (let i = 0; i < maxLen; i++) {
          if (i < aiLines.length) merged.push({ text: aiLines[i], source: 'ai' });
          if (i < scriptLines.length) merged.push({ text: scriptLines[i], source: 'script' });
        }
        pools[id] = merged;
      }

      if (pools[id].length === 0) {
        pools[id] = [
          {
            text: isDone
              ? '🎉 活干完啦！动动键鼠回来验收吧~'
              : isChill
                ? '现在没有任务在跑，极其猫小队替你守屏幕喵~'
                : '正在全速干活中，请安心摸鱼...',
            source: 'script',
          },
        ];
      }
    }

    return pools;
  }

  async maybeRefreshAiSpeech(activitySummary, options = {}) {
    const force = Boolean(options.force);
    const isChill = Boolean(options.isChill);
    const cfg = this.configStore.getConfig();
    if (!force && cfg.speechMode === 'script') return { skipped: true, reason: 'script_mode' };
    if (this.inFlight) return { skipped: true, reason: 'in_flight' };

    const now = Date.now();
    const intervalMs = Math.max(20, cfg.aiIntervalSec || 60) * 1000;
    if (!force && now - this.lastAttemptAt < intervalMs) {
      return { skipped: true, reason: 'interval_not_elapsed' };
    }

    this.inFlight = true;
    this.lastAttemptAt = now;
    this.lastStatus = {
      ...this.lastStatus,
      state: 'generating',
      message: `正在调用 Antigravity (${cfg.aiModel}) 生成实时猫猫台词...`,
    };
    if (typeof this.onUpdated === 'function') this.onUpdated();

    try {
      const prompt = this.buildPrompt(activitySummary, cfg.aiStylePrompt, isChill);
      let convId = this.chatterSession.conversationId || '';
      let transcriptPath = convId
        ? path.join(this.appDataDir, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl')
        : '';
      let prevStepIdx = transcriptPath ? getHighestStepIndex(transcriptPath) : -1;

      let apiRes;
      if (convId) {
        apiRes = await this.runAgentApiFn([
          'send-message',
          '--as-user',
          `--model=${cfg.aiModel}`,
          convId,
          prompt,
        ]);
        if (!apiRes.ok) {
          // Existing chatter conversation may have been deleted — recreate cleanly
          convId = '';
        }
      }

      if (!convId) {
        apiRes = await this.runAgentApiFn([
          'new-conversation',
          `--model=${cfg.aiModel}`,
          '--title=[极其猫待机台词引擎]',
          prompt,
        ]);
        if (!apiRes.ok) {
          throw new Error(apiRes.error || 'agentapi 调用失败');
        }
        convId = extractConversationId(apiRes);
        if (!convId) {
          throw new Error('无法从 agentapi 返回中解析后台对话 ID');
        }
        this.chatterSession = {
          conversationId: convId,
          archived: false,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        };
        atomicWriteJson(this.files.chatterSessionPath, this.chatterSession);
        transcriptPath = path.join(this.appDataDir, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl');
        prevStepIdx = -1;
      }

      // Poll transcript.jsonl up to 22 seconds for the planner JSON reply
      const deadline = Date.now() + (options.waitTimeoutMs || 22000);
      let parsed = null;
      while (Date.now() < deadline) {
        const resp = readLatestPlannerResponse(transcriptPath, prevStepIdx);
        if (resp && resp.content) {
          const maybe = parseAiLinesFromText(resp.content);
          if (maybe) {
            parsed = maybe;
            break;
          }
        }
        await new Promise((r) => setTimeout(r, 700));
      }

      if (!parsed) {
        throw new Error('等待实时台词超时或返回非 JSON，已自动使用预设台本兜底');
      }

      this.aiCache = {
        lines: parsed,
        generatedAt: Date.now(),
        model: cfg.aiModel,
        kind: isChill ? 'chill' : 'working',
        workspace: activitySummary.primaryWorkspace || '',
      };
      atomicWriteJson(this.files.aiCachePath, this.aiCache);

      this.lastStatus = {
        state: 'ready',
        message: `已由 ${cfg.aiModel} 生成最新实况台词`,
        generatedAt: this.aiCache.generatedAt,
        chatterConversationId: convId,
      };
      return { ok: true, lines: parsed };
    } catch (err) {
      this.lastStatus = {
        state: 'fallback',
        message: err instanceof Error ? err.message : String(err),
        generatedAt: this.aiCache.generatedAt || 0,
        chatterConversationId: this.chatterSession.conversationId || '',
      };
      return { ok: false, error: this.lastStatus.message };
    } finally {
      this.inFlight = false;
      if (typeof this.onUpdated === 'function') this.onUpdated();
    }
  }
}

module.exports = {
  CAT_IDS,
  SpeechEngine,
  renderTemplate,
  parseAiLinesFromText,
  readLatestPlannerResponse,
  extractConversationId,
};
