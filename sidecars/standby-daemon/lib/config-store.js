'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { atomicWriteJson, readJsonSafe } = require('./paths');

const DEFAULT_CONFIG = Object.freeze({
  enabled: true,
  idleThresholdSec: 300,
  showWhenIdle: false,
  captureShortcut: 'F9', // 'F9' | 'F8' | 'F10' | 'KeyS' | 'PrintScreen'
  speechMode: 'hybrid', // 'hybrid' | 'script' | 'ai'
  aiIntervalSec: 60,
  aiModel: 'flash_lite',
  aiStylePrompt: '',
  scriptPack: 'default',
  slideDurationSec: 6,
  lockActiveModelCat: false,
  autoCloseOnDone: false,
  staleTimeoutSec: 900,
});

const VALID_SPEECH_MODES = new Set(['hybrid', 'script', 'ai']);
const VALID_AI_MODELS = new Set(['flash_lite', 'flash', 'pro']);
const VALID_SHORTCUTS = new Set(['F9', 'F8', 'F10', 'KeyS', 'PrintScreen']);

function clampNum(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function sanitizeConfig(raw, base = DEFAULT_CONFIG) {
  const src = raw && typeof raw === 'object' ? raw : {};
  return {
    enabled: typeof src.enabled === 'boolean' ? src.enabled : base.enabled,
    idleThresholdSec: clampNum(src.idleThresholdSec, 3, 7200, base.idleThresholdSec),
    showWhenIdle: typeof src.showWhenIdle === 'boolean' ? src.showWhenIdle : base.showWhenIdle,
    captureShortcut: VALID_SHORTCUTS.has(src.captureShortcut) ? src.captureShortcut : base.captureShortcut,
    speechMode: VALID_SPEECH_MODES.has(src.speechMode) ? src.speechMode : base.speechMode,
    aiIntervalSec: clampNum(src.aiIntervalSec, 20, 600, base.aiIntervalSec),
    aiModel: VALID_AI_MODELS.has(src.aiModel) ? src.aiModel : base.aiModel,
    aiStylePrompt: typeof src.aiStylePrompt === 'string' ? src.aiStylePrompt.slice(0, 300) : base.aiStylePrompt,
    scriptPack: typeof src.scriptPack === 'string' && src.scriptPack.trim() ? src.scriptPack.trim() : base.scriptPack,
    slideDurationSec: clampNum(src.slideDurationSec, 3, 30, base.slideDurationSec),
    lockActiveModelCat: typeof src.lockActiveModelCat === 'boolean' ? src.lockActiveModelCat : base.lockActiveModelCat,
    autoCloseOnDone: typeof src.autoCloseOnDone === 'boolean' ? src.autoCloseOnDone : base.autoCloseOnDone,
    staleTimeoutSec: clampNum(src.staleTimeoutSec, 60, 7200, base.staleTimeoutSec),
  };
}

class ConfigStore {
  constructor(files, defaultScriptsPath) {
    this.files = files;
    this.defaultScriptsPath =
      defaultScriptsPath || path.join(__dirname, '..', 'scripts', 'default-scripts.json');
    this.config = this._loadConfig();
    this.defaultScripts = this._loadDefaultScripts();
    this.userScripts = this._loadUserScripts();
  }

  _loadConfig() {
    const saved = readJsonSafe(this.files.configPath, null);
    const merged = sanitizeConfig(saved, DEFAULT_CONFIG);
    if (!saved) {
      try {
        atomicWriteJson(this.files.configPath, merged);
      } catch {}
    }
    return merged;
  }

  _loadDefaultScripts() {
    const data = readJsonSafe(this.defaultScriptsPath, { packs: {} });
    return data && data.packs ? data : { packs: {} };
  }

  _loadUserScripts() {
    const saved = readJsonSafe(this.files.scriptsPath, null);
    if (saved && saved.packs && typeof saved.packs === 'object') {
      return saved;
    }
    return null;
  }

  getConfig() {
    return { ...this.config };
  }

  updateConfig(patch) {
    this.config = sanitizeConfig({ ...this.config, ...(patch || {}) }, this.config);
    atomicWriteJson(this.files.configPath, this.config);
    return this.getConfig();
  }

  getScripts() {
    if (this.userScripts) {
      return structuredClone(this.userScripts);
    }
    return structuredClone(this.defaultScripts);
  }

  saveUserScripts(scriptsObj) {
    if (!scriptsObj || typeof scriptsObj !== 'object' || !scriptsObj.packs || typeof scriptsObj.packs !== 'object') {
      throw new Error('台本 JSON 格式无效：必须包含顶层 packs 对象');
    }
    for (const [packKey, pack] of Object.entries(scriptsObj.packs)) {
      if (!pack || typeof pack !== 'object' || !pack.working || typeof pack.working !== 'object') {
        throw new Error(`台本包 "${packKey}" 缺少 working 字段`);
      }
    }
    this.userScripts = structuredClone(scriptsObj);
    atomicWriteJson(this.files.scriptsPath, this.userScripts);
    return this.getScripts();
  }

  resetUserScripts() {
    this.userScripts = null;
    try {
      if (fs.existsSync(this.files.scriptsPath)) {
        fs.rmSync(this.files.scriptsPath, { force: true });
      }
    } catch {}
    return this.getScripts();
  }
}

module.exports = {
  DEFAULT_CONFIG,
  sanitizeConfig,
  ConfigStore,
};
