'use strict';

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { URL } = require('node:url');

const {
  resolveAppDataDir,
  resolveSharedDataDir,
  atomicWriteJson,
  getDataFiles,
} = require('./lib/paths');
const { ConfigStore } = require('./lib/config-store');
const { ActivityStore } = require('./lib/activity-store');
const { StandbyStateMachine, MODES } = require('./lib/state-machine');
const { IdleMonitor } = require('./lib/idle-monitor');
const { FullscreenWindowManager } = require('./lib/window-manager');
const { SpeechEngine } = require('./lib/speech-engine');
const { QuoteCaptureManager } = require('./lib/quote-capture');

const CAT_PROFILES = [
  {
    id: 'carbon',
    number: '06',
    symbol: 'C',
    name: 'Carbon',
    fullTitle: 'Gemini 4 Carbon',
    catName: '碳碳猫',
    role: '暗夜架构师',
    modelPill: 'Gemini 4 Carbon • High',
    tags: ['#异色瞳·粉金', '#虹彩挑染长发', '#Antigravity架构担当'],
    accentFrom: '#a855f7',
    accentTo: '#ec4899',
    glowRgba: 'rgba(168, 85, 247, 0.36)',
    portrait: '/assets/cat_carbon.png',
    mini: '/assets/mini_carbon.png',
  },
  {
    id: 'argon',
    number: '18',
    symbol: 'Ar',
    name: 'Argon',
    fullTitle: 'Gemini 4 Argon',
    catName: '氩氩猫',
    role: '赛博排障官',
    modelPill: 'Gemini 4 Argon • Medium',
    tags: ['#赛博紫护目镜', '#双丸子头星卡', '#Bug零容忍'],
    accentFrom: '#818cf8',
    accentTo: '#38bdf8',
    glowRgba: 'rgba(129, 140, 248, 0.36)',
    portrait: '/assets/cat_argon.png',
    mini: '/assets/mini_argon.png',
  },
  {
    id: 'hydrogen',
    number: '01',
    symbol: 'H',
    name: 'Hydrogen',
    fullTitle: 'Gemini 4 Hydrogen',
    catName: '氢氢猫',
    role: '轻盈极速喵',
    modelPill: 'Gemini 4 Hydrogen • Fast',
    tags: ['#反转异色瞳·金粉', '#蓬松彩虹渐变发', '#超低延迟极速输出'],
    accentFrom: '#38bdf8',
    accentTo: '#34d399',
    glowRgba: 'rgba(56, 189, 248, 0.36)',
    portrait: '/assets/cat_hydrogen.png',
    mini: '/assets/mini_hydrogen.png',
  },
  {
    id: 'neon',
    number: '10',
    symbol: 'Ne',
    name: 'Neon',
    fullTitle: 'Gemini 4 Neon',
    catName: '氖氖猫',
    role: '霓虹全能王',
    modelPill: 'Gemini 4 Neon • Orchestrator',
    tags: ['#电光钴蓝双发髻', '#四芒星发卡', '#全能主力推进中'],
    accentFrom: '#60a5fa',
    accentTo: '#f472b6',
    glowRgba: 'rgba(96, 165, 250, 0.38)',
    portrait: '/assets/cat_neon.png',
    mini: '/assets/mini_neon.png',
  },
];

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
};

function loadPreloadJs() {
  try {
    const p = path.join(resolveAppDataDir(), 'lib', 'node_modules', 'sidecar_sdk', 'preload.js');
    if (fs.existsSync(p)) return fs.readFileSync(p, 'utf-8');
  } catch {}
  return '// sidecar preload stub\n';
}

function injectTokenIntoHtml(html, token) {
  if (!token) return html;
  const safeToken = JSON.stringify(String(token));
  const scriptTag = `<script>window.__JIQICAT_TOKEN__=${safeToken};</script>`;
  if (html.includes('</head>')) {
    return html.replace('</head>', `${scriptTag}\n</head>`);
  }
  return `${scriptTag}\n${html}`;
}

function readJsonBody(req, maxBytes = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > maxBytes) {
        req.destroy();
        reject(new Error('Payload Too Large'));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf-8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function createStandbyDaemon(options = {}) {
  const dataDir = options.dataDir || resolveSharedDataDir();
  const files = getDataFiles(dataDir);
  const webDir = options.webDir || path.join(__dirname, 'web');
  const host = options.host || '127.0.0.1';
  const envPort = process.env.ANTIGRAVITY_SIDECAR_WEB_PORT
    ? parseInt(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT, 10)
    : NaN;
  const requestedPort = options.port !== undefined ? options.port : Number.isNaN(envPort) ? 0 : envPort;
  const token =
    options.token !== undefined
      ? options.token
      : process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN ||
        process.env.ANTIGRAVITY_SIDECAR_AUTH_TOKEN ||
        process.env.ANTIGRAVITY_SIDECAR_WEB_TOKEN ||
        '';

  const configStore = new ConfigStore(files);
  const activityStore = new ActivityStore(files, {
    staleTimeoutSec: configStore.getConfig().staleTimeoutSec,
    brainDir: options.brainDir,
  });
  const stateMachine = new StandbyStateMachine(options.stateMachineOptions);
  const idleMonitor = options.idleMonitor || new IdleMonitor({ pollIntervalMs: 350 });
  const exitTransitionMs =
    options.exitTransitionMs !== undefined
      ? options.exitTransitionMs
      : options.dryRun
        ? 0
        : 560;

  const quoteCapture =
    options.quoteCapture ||
    new QuoteCaptureManager(files, {
      dryRun: Boolean(options.dryRun),
      captureFn: options.captureFn,
    });

  const sseClients = new Set();
  let server = null;
  let actualPort = requestedPort;
  let tickTimer = null;
  let pendingCloseTimer = null;
  let isExiting = false;
  let lastBroadcastDigest = '';
  let lastBroadcastAt = 0;

  const windowManager =
    options.windowManager ||
    new FullscreenWindowManager({
      kioskProfileDir: files.kioskProfileDir,
      dryRun: Boolean(options.dryRun),
      onClosedUnexpectedly: () => {
        if (stateMachine.mode !== MODES.IDLE) {
          stateMachine.dismiss(Date.now());
          broadcastState(true);
        }
      },
    });

  const speechEngine = new SpeechEngine(files, configStore, {
    runAgentApiFn: options.runAgentApiFn,
    onUpdated: () => broadcastState(true),
  });

  function buildFullState() {
    const now = Date.now();
    const config = configStore.getConfig();
    const activity = activityStore.getSummary(now);
    const sm = stateMachine.getSnapshot();
    const isDone = sm.mode === MODES.STANDBY_DONE;
    const isChill = sm.mode === MODES.STANDBY_CHILL;
    const workingSpeechPools = speechEngine.getSpeechPools(activity, 'working');
    const doneSpeechPools = speechEngine.getSpeechPools(activity, 'done');
    const chillSpeechPools = speechEngine.getSpeechPools(activity, 'chill');
    const speechPools = isDone ? doneSpeechPools : isChill ? chillSpeechPools : workingSpeechPools;

    return {
      mode: sm.mode,
      exiting: isExiting,
      paused: sm.paused,
      manualPreview: sm.manualPreview,
      idleMs: idleMonitor.getIdleMs(),
      idleThresholdMs: config.idleThresholdSec * 1000,
      config,
      activity,
      window: windowManager.getStatus(),
      ai: speechEngine.getAiStatus(),
      quotes: quoteCapture.getQuotes(),
      latestRoast: speechEngine.getLatestRoast(now),
      cats: CAT_PROFILES,
      speechPools,
      workingSpeechPools,
      doneSpeechPools,
      chillSpeechPools,
      serverTime: now,
    };
  }

  function broadcastState(force = false) {
    if (sseClients.size === 0) return;
    const snapshot = buildFullState();
    const digest = JSON.stringify({
      mode: snapshot.mode,
      exiting: snapshot.exiting,
      paused: snapshot.paused,
      activeCount: snapshot.activity.activeCount,
      primaryTool: snapshot.activity.primaryTool,
      primaryWorkspace: snapshot.activity.primaryWorkspace,
      config: snapshot.config,
      ai: snapshot.ai,
      quoteCount: snapshot.quotes.items.length,
      roastTs: snapshot.latestRoast ? `${snapshot.latestRoast.roastId}:${snapshot.latestRoast.source}:${snapshot.latestRoast.updatedAt}` : '',
      winOpen: snapshot.window.isOpen,
    });
    const now = Date.now();
    if (!force && digest === lastBroadcastDigest && now - lastBroadcastAt < 1000) {
      return;
    }
    lastBroadcastDigest = digest;
    lastBroadcastAt = now;

    const frame = `data: ${JSON.stringify(snapshot)}\n\n`;
    for (const res of sseClients) {
      if (res.writableEnded || res.destroyed) {
        sseClients.delete(res);
        continue;
      }
      try {
        res.write(frame);
      } catch {
        sseClients.delete(res);
      }
    }
  }

  function getStandbyUrl(extraQuery = '') {
    const params = new URLSearchParams();
    if (token) params.set('token', token);
    if (extraQuery) {
      for (const [k, v] of new URLSearchParams(extraQuery).entries()) {
        params.set(k, v);
      }
    }
    const qs = params.toString();
    return `http://${host}:${actualPort}/standby.html${qs ? `?${qs}` : ''}`;
  }

  function cancelPendingClose() {
    if (pendingCloseTimer) {
      clearTimeout(pendingCloseTimer);
      pendingCloseTimer = null;
    }
    isExiting = false;
  }

  function triggerSoftClose() {
    if (pendingCloseTimer) return;
    if (exitTransitionMs <= 0) {
      isExiting = false;
      windowManager.close().catch(() => {});
      return;
    }
    isExiting = true;
    broadcastState(true);
    pendingCloseTimer = setTimeout(() => {
      pendingCloseTimer = null;
      isExiting = false;
      windowManager.close().finally(() => broadcastState(true));
    }, exitTransitionMs);
    pendingCloseTimer.unref();
  }

  function applyTransition(transition, activity) {
    if (transition.enteredStandby) {
      cancelPendingClose();
      windowManager.open(getStandbyUrl('fullscreen=1'));
      if (stateMachine.mode === MODES.STANDBY_WORKING || stateMachine.mode === MODES.STANDBY_CHILL) {
        speechEngine.maybeRefreshAiSpeech(activity, { isChill: stateMachine.mode === MODES.STANDBY_CHILL }).catch(() => {});
      }
    } else if (transition.exitedStandby) {
      triggerSoftClose();
    }
    if (transition.prevMode !== transition.mode || transition.enteredStandby || transition.exitedStandby) {
      broadcastState(true);
    }
  }

  function tick() {
    const now = Date.now();
    activityStore.reloadFromDisk(false);
    activityStore.scanTranscripts(now, false);
    const cfg = configStore.getConfig();
    activityStore.setStaleTimeoutSec(cfg.staleTimeoutSec);
    const activity = activityStore.getSummary(now);
    const idleMs = idleMonitor.getIdleMs();

    const transition = stateMachine.evaluate({
      enabled: cfg.enabled,
      activeWorkCount: activity.activeCount,
      idleMs,
      idleThresholdMs: cfg.idleThresholdSec * 1000,
      showWhenIdle: cfg.showWhenIdle,
      autoCloseOnDone: cfg.autoCloseOnDone,
      nowMs: now,
    });

    applyTransition(transition, activity);

    if (
      !stateMachine.manualPreview &&
      (stateMachine.mode === MODES.STANDBY_WORKING || stateMachine.mode === MODES.STANDBY_CHILL)
    ) {
      speechEngine
        .maybeRefreshAiSpeech(activity, { isChill: stateMachine.mode === MODES.STANDBY_CHILL })
        .catch(() => {});
    }

    broadcastState(false);
  }

  function validateToken(req, urlObj) {
    if (!token) return true;
    const h = req.headers['x-sidecar-token'];
    const q = urlObj.searchParams.get('token');
    return h === token || q === token;
  }

  function sendJson(res, obj, status = 200) {
    const body = JSON.stringify(obj);
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end(body);
  }

  async function handleRequest(req, res) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Sidecar-Token');

    const method = (req.method || 'GET').toUpperCase();
    if (method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const urlObj = new URL(req.url || '/', `http://${host}:${actualPort || 80}`);
    const pathname = urlObj.pathname;

    // Static pages & assets (GET)
    if (method === 'GET') {
      if (pathname === '/preload.js') {
        res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
        res.end(loadPreloadJs());
        return;
      }

      if (pathname === '/' || pathname === '/control.html' || pathname === '/standby.html') {
        const target = pathname === '/standby.html' ? 'standby.html' : 'control.html';
        const fullPath = path.join(webDir, target);
        if (!fs.existsSync(fullPath)) {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Page not found');
          return;
        }
        const rawHtml = fs.readFileSync(fullPath, 'utf-8');
        const reqToken = urlObj.searchParams.get('token') || token;
        const html = injectTokenIntoHtml(rawHtml, reqToken);
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-cache',
        });
        res.end(html);
        return;
      }

      if (pathname.startsWith('/assets/')) {
        const rel = path.basename(pathname);
        const fullPath = path.join(webDir, 'assets', rel);
        if (fs.existsSync(fullPath) && fs.statSync(fullPath).isFile()) {
          const ext = path.extname(fullPath).toLowerCase();
          res.writeHead(200, {
            'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
            'Cache-Control': 'public, max-age=3600',
          });
          fs.createReadStream(fullPath).pipe(res);
          return;
        }
        res.writeHead(404);
        res.end('Asset not found');
        return;
      }

      if (pathname === '/api/health') {
        sendJson(res, { ok: true, pid: process.pid, port: actualPort });
        return;
      }

      if (pathname === '/api/state') {
        sendJson(res, buildFullState());
        return;
      }

      if (pathname === '/api/scripts') {
        sendJson(res, {
          scripts: configStore.getScripts(),
          defaultScripts: configStore.defaultScripts,
        });
        return;
      }

      if (pathname === '/api/quotes') {
        sendJson(res, quoteCapture.getQuotes());
        return;
      }

      if (pathname === '/api/stream') {
        res.socket?.setNoDelay?.(true);
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        });
        res.write(`data: ${JSON.stringify(buildFullState())}\n\n`);
        sseClients.add(res);
        const cleanup = () => sseClients.delete(res);
        req.once('close', cleanup);
        res.once('error', cleanup);
        return;
      }
    }

    // Mutating endpoints require token when token is configured
    if (method === 'POST') {
      if (!validateToken(req, urlObj)) {
        sendJson(res, { error: 'unauthorized' }, 401);
        return;
      }

      let body = {};
      try {
        body = await readJsonBody(req);
      } catch (err) {
        sendJson(res, { error: err.message }, 400);
        return;
      }

      if (pathname === '/api/config') {
        const updated = configStore.updateConfig(body);
        activityStore.setStaleTimeoutSec(updated.staleTimeoutSec);
        broadcastState(true);
        sendJson(res, { ok: true, config: updated });
        return;
      }

      if (pathname === '/api/scripts') {
        try {
          const saved = body.reset ? configStore.resetUserScripts() : configStore.saveUserScripts(body.scripts || body);
          broadcastState(true);
          sendJson(res, { ok: true, scripts: saved });
        } catch (err) {
          sendJson(res, { ok: false, error: err.message }, 400);
        }
        return;
      }

      if (pathname === '/api/preview/start') {
        const previewMode =
          body.mode === MODES.STANDBY_DONE || body.mode === MODES.STANDBY_CHILL
            ? body.mode
            : MODES.STANDBY_WORKING;
        const transition = stateMachine.startManualPreview(Date.now(), previewMode);
        applyTransition(transition, activityStore.getSummary());
        sendJson(res, { ok: true, mode: stateMachine.mode, url: getStandbyUrl('fullscreen=1') });
        return;
      }

      if (pathname === '/api/preview/stop' || pathname === '/api/dismiss') {
        const immediate = Boolean(body.immediate);
        const transition = stateMachine.dismiss(Date.now());
        if (immediate || exitTransitionMs <= 0) {
          cancelPendingClose();
          await windowManager.close();
          broadcastState(true);
        } else {
          triggerSoftClose();
        }
        sendJson(res, { ok: true, mode: stateMachine.mode, exiting: isExiting, exited: transition.exitedStandby });
        return;
      }

      if (pathname === '/api/capture-quote') {
        // Hold standby open so pressing the shortcut never accidentally dismisses the screen
        stateMachine.extendHold(6000, Date.now());
        const result = await quoteCapture.capture(body);
        if (result.ok && result.record) {
          const totalCount = quoteCapture.getQuotes().items.length;
          const instantRoast = speechEngine.applyInstantScreenshotRoast(result.record, totalCount);
          quoteCapture.attachRoasts(result.record.id, instantRoast.lines, 'instant');
          result.roast = instantRoast;
          broadcastState(true);

          // In hybrid / ai modes, asynchronously upgrade to fresh AI-crafted roasts on the exact quote!
          const cfg = configStore.getConfig();
          if (cfg.speechMode !== 'script') {
            speechEngine
              .generateScreenshotRoast(result.record, totalCount)
              .then((aiRes) => {
                if (aiRes && aiRes.ok && aiRes.roast) {
                  quoteCapture.attachRoasts(result.record.id, aiRes.roast.lines, 'ai');
                  broadcastState(true);
                }
              })
              .catch(() => {});
          }
        } else {
          broadcastState(true);
        }
        sendJson(res, result, result.ok ? 200 : 500);
        return;
      }

      if (pathname === '/api/pause') {
        const nextPaused = typeof body.paused === 'boolean' ? body.paused : !stateMachine.paused;
        stateMachine.setPaused(nextPaused, Date.now());
        broadcastState(true);
        sendJson(res, { ok: true, paused: stateMachine.paused });
        return;
      }

      if (pathname === '/api/quotes/open-folder') {
        const resOpen = quoteCapture.openSaveFolder();
        sendJson(res, resOpen);
        return;
      }

      if (pathname === '/api/ai/generate') {
        const activity = activityStore.getSummary();
        const result = await speechEngine.maybeRefreshAiSpeech(activity, {
          force: true,
          waitTimeoutMs: body.waitTimeoutMs,
        });
        broadcastState(true);
        sendJson(res, { ok: Boolean(result.ok), result, ai: speechEngine.getAiStatus() });
        return;
      }

      if (pathname === '/api/activity/reset') {
        activityStore.resetAll();
        tick();
        broadcastState(true);
        sendJson(res, { ok: true, activity: activityStore.getSummary() });
        return;
      }

      if (pathname === '/api/activity/simulate') {
        activityStore.setSimulation(body);
        if (typeof body.mockIdleMs === 'number' || body.mockIdleMs === null) {
          idleMonitor.setMockIdleMs(body.mockIdleMs);
        }
        tick();
        broadcastState(true);
        sendJson(res, { ok: true, state: buildFullState() });
        return;
      }

      if (pathname === '/api/hook-event') {
        if (body.event) {
          activityStore.ingestHookEvent(body.event);
        }
        activityStore.reloadFromDisk(true);
        tick();
        sendJson(res, { ok: true });
        return;
      }
    }

    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: 'Not Found' }));
  }

  async function start() {
    if (server) return { host, port: actualPort };
    idleMonitor.start();

    server = http.createServer((req, res) => {
      handleRequest(req, res).catch((err) => {
        if (!res.headersSent) {
          sendJson(res, { error: err instanceof Error ? err.message : String(err) }, 500);
        }
      });
    });

    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(requestedPort, host, () => {
        const addr = server.address();
        actualPort = addr && typeof addr === 'object' ? addr.port : requestedPort;
        resolve();
      });
    });

    try {
      atomicWriteJson(files.serverInfoPath, {
        host,
        port: actualPort,
        token: token || null,
        pid: process.pid,
        updatedAt: Date.now(),
      });
    } catch {}

    tickTimer = setInterval(tick, options.tickIntervalMs || 500);
    tickTimer.unref();

    return { host, port: actualPort, token };
  }

  async function stop() {
    if (tickTimer) {
      clearInterval(tickTimer);
      tickTimer = null;
    }
    cancelPendingClose();
    idleMonitor.stop();
    await windowManager.close();

    for (const res of sseClients) {
      try {
        if (!res.writableEnded) res.end();
      } catch {}
    }
    sseClients.clear();

    try {
      if (fs.existsSync(files.serverInfoPath)) {
        const cur = JSON.parse(fs.readFileSync(files.serverInfoPath, 'utf-8'));
        if (cur && cur.pid === process.pid) {
          fs.rmSync(files.serverInfoPath, { force: true });
        }
      }
    } catch {}

    if (server) {
      const s = server;
      server = null;
      s.closeAllConnections?.();
      await new Promise((resolve) => s.close(resolve));
    }
  }

  return {
    start,
    stop,
    tick,
    buildFullState,
    configStore,
    activityStore,
    stateMachine,
    idleMonitor,
    windowManager,
    speechEngine,
    getPort: () => actualPort,
  };
}

if (require.main === module) {
  const daemon = createStandbyDaemon();
  daemon
    .start()
    .then(({ host, port }) => {
      console.log(`[jiqicat-standby] Sidecar daemon listening on http://${host}:${port}`);
    })
    .catch((err) => {
      console.error('[jiqicat-standby] Failed to start:', err);
      process.exit(1);
    });

  let stopping = false;
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    daemon.stop().finally(() => process.exit(0));
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

module.exports = {
  createStandbyDaemon,
  CAT_PROFILES,
};
