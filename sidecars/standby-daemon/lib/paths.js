'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PLUGIN_NAME = 'jiqicat-standby';
const SIDECAR_NAME = 'standby-daemon';
const INTERNAL_CHATTER_MARKER = '[JIQICAT_CHATTER_INTERNAL]';

function resolveAppDataDir() {
  const fromEnv = (process.env.ANTIGRAVITY_APP_DATA_DIR || '').trim();
  if (fromEnv) return fromEnv;
  return path.join(os.homedir(), '.gemini', 'antigravity');
}

function resolveSharedDataDir() {
  const override = (process.env.JIQICAT_DATA_DIR || '').trim();
  if (override) {
    fs.mkdirSync(override, { recursive: true });
    return override;
  }
  const fromSidecar = (process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR || '').trim();
  if (fromSidecar) {
    fs.mkdirSync(fromSidecar, { recursive: true });
    return fromSidecar;
  }
  const fallback = path.join(
    resolveAppDataDir(),
    'sidecar_data',
    PLUGIN_NAME,
    SIDECAR_NAME,
    'data',
  );
  fs.mkdirSync(fallback, { recursive: true });
  return fallback;
}

function atomicWriteJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
  const serialized = JSON.stringify(data, null, 2);
  fs.writeFileSync(tmpPath, serialized, 'utf-8');
  try {
    fs.renameSync(tmpPath, filePath);
  } catch {
    // Windows fallback if file is momentarily locked by reader
    fs.copyFileSync(tmpPath, filePath);
    try { fs.rmSync(tmpPath, { force: true }); } catch {}
  }
}

function readJsonSafe(filePath, fallback = null) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const raw = fs.readFileSync(filePath, 'utf-8').trim();
    if (!raw) return fallback;
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function getDataFiles(dataDir = resolveSharedDataDir()) {
  const picturesDir = path.join(os.homedir(), 'Pictures', 'Antigravity-Jiqicat-Quotes');
  return {
    dataDir,
    serverInfoPath: path.join(dataDir, 'server_info.json'),
    activityPath: path.join(dataDir, 'activity_state.json'),
    configPath: path.join(dataDir, 'config.json'),
    scriptsPath: path.join(dataDir, 'user_scripts.json'),
    chatterSessionPath: path.join(dataDir, 'chatter_session.json'),
    aiCachePath: path.join(dataDir, 'ai_speech_cache.json'),
    quotesHistoryPath: path.join(dataDir, 'quotes_history.json'),
    quotesDir: path.join(dataDir, 'quotes'),
    picturesQuotesDir: picturesDir,
    kioskProfileDir: path.join(dataDir, 'edge-kiosk-profile'),
  };
}

module.exports = {
  PLUGIN_NAME,
  SIDECAR_NAME,
  INTERNAL_CHATTER_MARKER,
  resolveAppDataDir,
  resolveSharedDataDir,
  atomicWriteJson,
  readJsonSafe,
  getDataFiles,
};
