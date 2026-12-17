'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { createStandbyDaemon } = require('../sidecars/standby-daemon/server');
const { IdleMonitor } = require('../sidecars/standby-daemon/lib/idle-monitor');
const { captureWindowsPrimaryScreen } = require('../sidecars/standby-daemon/lib/quote-capture');
const { INTERNAL_CHATTER_MARKER } = require('../sidecars/standby-daemon/lib/paths');

function runHookScript(payload, envExtra) {
  const hookPath = path.join(__dirname, '..', 'hooks', 'report-activity.js');
  const res = spawnSync(process.execPath, [hookPath], {
    input: JSON.stringify(payload),
    encoding: 'utf-8',
    env: { ...process.env, ...envExtra },
    timeout: 5000,
  });
  return res;
}

test('E2E daemon + hook subprocess + token auth + idle trigger + done retention + wakeup dismiss', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jiqicat-e2e-'));
  const token = 'test-secret-token-123';
  const daemon = createStandbyDaemon({
    dataDir: tmpDir,
    brainDir: null,
    port: 0,
    token,
    dryRun: true,
    tickIntervalMs: 5000,
    stateMachineOptions: { launchGraceMs: 0, wakeupThresholdMs: 1200, cooldownMs: 500, wakeDebounceMs: 0, doneSettleMs: 0 },
  });

  try {
    const { port } = await daemon.start();
    const baseUrl = `http://127.0.0.1:${port}`;

    // Verify HTML & asset endpoints
    const standbyRes = await fetch(`${baseUrl}/standby.html`);
    assert.equal(standbyRes.status, 200);
    const standbyHtml = await standbyRes.text();
    assert.ok(standbyHtml.includes('Gemini 4'));

    const ctrlRes = await fetch(`${baseUrl}/control.html`);
    assert.equal(ctrlRes.status, 200);

    const imgRes = await fetch(`${baseUrl}/assets/cat_carbon.png`);
    assert.equal(imgRes.status, 200);
    assert.equal(imgRes.headers.get('content-type'), 'image/png');

    // Token auth enforcement on mutating POST
    const unauth = await fetch(`${baseUrl}/api/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idleThresholdSec: 120 }),
    });
    assert.equal(unauth.status, 401);

    const authOk = await fetch(`${baseUrl}/api/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-sidecar-token': token },
      body: JSON.stringify({ idleThresholdSec: 300, speechMode: 'script' }),
    });
    assert.equal(authOk.status, 200);

    // 1. Internal chatter hook must be ignored (never sets activeCount > 0)
    const hookInternal = runHookScript(
      {
        conversationId: 'chatter-conv-99',
        hookEventName: 'PreInvocation',
        lastUserInput: `${INTERNAL_CHATTER_MARKER} 请生成猫猫台词`,
        workspacePaths: ['C:\\fake\\proj'],
      },
      { JIQICAT_DATA_DIR: tmpDir, ANTIGRAVITY_LS_ADDRESS: '', ANTIGRAVITY_CSRF_TOKEN: '' },
    );
    assert.equal(hookInternal.status, 0);
    assert.equal(hookInternal.stdout.trim(), '{}');
    daemon.tick();
    assert.equal(daemon.buildFullState().activity.activeCount, 0);

    // 2. Real user conversation starts working via real hook subprocess
    const hookWork = runHookScript(
      {
        conversationId: 'real-conv-01',
        hookEventName: 'PreToolUse',
        modelName: 'Gemini 4 Neon',
        workspacePaths: ['C:\\Users\\demo\\Projects\\awesome-app'],
        lastUserInput: '帮我写一个高性能缓存模块',
        toolCall: { name: 'edit_file', args: {} },
      },
      { JIQICAT_DATA_DIR: tmpDir, ANTIGRAVITY_LS_ADDRESS: '', ANTIGRAVITY_CSRF_TOKEN: '' },
    );
    assert.equal(hookWork.status, 0);
    assert.equal(hookWork.stdout.trim(), '{}');

    // Idle < 5 mins -> still IDLE
    daemon.idleMonitor.setMockIdleMs(120000);
    daemon.tick();
    let st = daemon.buildFullState();
    assert.equal(st.activity.activeCount, 1);
    assert.equal(st.activity.primaryWorkspace, 'awesome-app');
    assert.equal(st.mode, 'IDLE');
    assert.equal(st.window.isOpen, false);

    // Idle >= 5 mins -> enters STANDBY_WORKING and opens fullscreen window
    daemon.idleMonitor.setMockIdleMs(305000);
    daemon.tick();
    st = daemon.buildFullState();
    assert.equal(st.mode, 'STANDBY_WORKING');
    assert.equal(st.window.isOpen, true);

    // 3. Stop hook with fullyIdle=false (background terminal command still running!) MUST stay STANDBY_WORKING!
    const hookBgStop = runHookScript(
      {
        conversationId: 'real-conv-01',
        hookEventName: 'Stop',
        terminationReason: 'NO_TOOL_CALL',
        fullyIdle: false,
      },
      { JIQICAT_DATA_DIR: tmpDir, ANTIGRAVITY_LS_ADDRESS: '', ANTIGRAVITY_CSRF_TOKEN: '' },
    );
    assert.equal(hookBgStop.status, 0);
    daemon.tick();
    st = daemon.buildFullState();
    assert.equal(st.activity.activeCount, 1);
    assert.equal(st.mode, 'STANDBY_WORKING');

    // 3b. Conversation truly converges via Stop hook with fullyIdle=true -> transitions to STANDBY_DONE while keeping fullscreen open
    const hookStop = runHookScript(
      {
        conversationId: 'real-conv-01',
        hookEventName: 'Stop',
        terminationReason: 'NO_TOOL_CALL',
        fullyIdle: true,
      },
      { JIQICAT_DATA_DIR: tmpDir, ANTIGRAVITY_LS_ADDRESS: '', ANTIGRAVITY_CSRF_TOKEN: '' },
    );
    assert.equal(hookStop.status, 0);
    daemon.tick();
    st = daemon.buildFullState();
    assert.equal(st.activity.activeCount, 0);
    assert.equal(st.mode, 'STANDBY_DONE');
    assert.equal(st.window.isOpen, true);

    // 4. User moves mouse (idleMs drops to 100ms) -> exits fullscreen immediately
    daemon.idleMonitor.setMockIdleMs(100);
    daemon.tick();
    st = daemon.buildFullState();
    assert.equal(st.mode, 'IDLE');
    assert.equal(st.window.isOpen, false);

    // 5. Enable showWhenIdle -> even with activeCount=0, idle >= 5 mins enters STANDBY_CHILL and opens fullscreen
    const enableChill = await fetch(`${baseUrl}/api/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-sidecar-token': token },
      body: JSON.stringify({ showWhenIdle: true }),
    });
    assert.equal(enableChill.status, 200);
    await new Promise((r) => setTimeout(r, 550)); // wait past 500ms cooldown
    daemon.idleMonitor.setMockIdleMs(305000);
    daemon.tick();
    st = daemon.buildFullState();
    assert.equal(st.mode, 'STANDBY_CHILL');
    assert.equal(st.window.isOpen, true);
    assert.ok(st.chillSpeechPools && st.chillSpeechPools.neon.length > 0);

    // 6. Capture thunder quote via shortcut endpoint -> saves PNG, persists history, and holds standby open despite idleMs=0!
    const capRes = await fetch(`${baseUrl}/api/capture-quote`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-sidecar-token': token },
      body: JSON.stringify({
        catId: 'neon',
        catName: '氖氖猫',
        fullTitle: 'Gemini 4 Neon',
        text: '主人摸鱼超过 5 分钟，极其猫正式宣布接管键盘！',
        source: 'ai',
      }),
    });
    assert.equal(capRes.status, 200);
    const capData = await capRes.json();
    assert.equal(capData.ok, true);
    assert.ok(fs.existsSync(capData.record.filePath));
    assert.ok(capData.roast && capData.roast.lines && capData.roast.lines.carbon);

    // Pressing F9 reset OS idleMs to 0, yet capture hold MUST keep STANDBY_CHILL open!
    daemon.idleMonitor.setMockIdleMs(0);
    daemon.tick();
    st = daemon.buildFullState();
    assert.equal(st.mode, 'STANDBY_CHILL');
    assert.equal(st.window.isOpen, true);
    assert.equal(st.quotes.items.length, 1);
    assert.match(st.quotes.items[0].text, /正式宣布接管键盘/);
    assert.ok(st.latestRoast && st.latestRoast.targetCatId === 'neon');
    assert.ok(st.quotes.items[0].roasts && st.quotes.items[0].roasts.argon);
  } finally {
    await daemon.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Windows native IdleMonitor reads non-negative idle milliseconds from Win32 GetLastInputInfo', async (t) => {
  if (process.platform !== 'win32') {
    t.skip('Windows-only Win32 test');
    return;
  }
  const monitor = new IdleMonitor({ pollIntervalMs: 250 });
  try {
    const sample = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for Win32 GetLastInputInfo sample')), 8000);
      monitor.once('sample', (ms) => {
        clearTimeout(timer);
        resolve(ms);
      });
      monitor.start();
    });
    assert.equal(typeof sample, 'number');
    assert.ok(sample >= 0 && Number.isFinite(sample), `Expected valid idle ms, got ${sample}`);
  } finally {
    monitor.stop();
  }
});

test('soft exit transition holds window open during fade-out before closing cleanly', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jiqicat-softexit-'));
  const daemon = createStandbyDaemon({
    dataDir: tmpDir,
    brainDir: null,
    port: 0,
    token: 'tok',
    dryRun: true,
    exitTransitionMs: 140,
    tickIntervalMs: 5000,
    stateMachineOptions: { launchGraceMs: 0, wakeDebounceMs: 0 },
  });
  try {
    const { port } = await daemon.start();
    const base = `http://127.0.0.1:${port}`;
    await fetch(`${base}/api/preview/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-sidecar-token': 'tok' },
      body: JSON.stringify({ mode: 'STANDBY_WORKING' }),
    });
    assert.equal(daemon.buildFullState().window.isOpen, true);

    await fetch(`${base}/api/dismiss`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-sidecar-token': 'tok' },
      body: '{}',
    });
    // Immediately after dismiss -> exiting=true, window still fading smoothly
    const mid = daemon.buildFullState();
    assert.equal(mid.exiting, true);
    assert.equal(mid.window.isOpen, true);

    // After 220ms -> fade completed, window cleanly closed
    await new Promise((r) => setTimeout(r, 220));
    const after = daemon.buildFullState();
    assert.equal(after.exiting, false);
    assert.equal(after.window.isOpen, false);
  } finally {
    await daemon.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Windows DPI-aware screen capture writes a real PNG file without touching clipboard', async (t) => {
  if (process.platform !== 'win32') {
    t.skip('Windows-only screen capture test');
    return;
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jiqicat-cap-'));
  const outPng = path.join(tmpDir, 'screen_test.png');
  try {
    const res = await captureWindowsPrimaryScreen(outPng, { copyClipboard: false });
    assert.equal(res.ok, true, `Capture failed: ${res.error}`);
    assert.ok(fs.existsSync(outPng));
    assert.ok(fs.statSync(outPng).size > 1000, 'Expected non-trivial PNG screenshot');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
