'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { getDataFiles, atomicWriteJson } = require('../sidecars/standby-daemon/lib/paths');
const { ConfigStore } = require('../sidecars/standby-daemon/lib/config-store');
const { ActivityStore, inspectTranscriptTail } = require('../sidecars/standby-daemon/lib/activity-store');
const { INTERNAL_CHATTER_MARKER } = require('../sidecars/standby-daemon/lib/paths');
const {
  SpeechEngine,
  renderTemplate,
  parseAiLinesFromText,
  parseSingleLineRoastFromText,
  buildInstantScreenshotRoast,
} = require('../sidecars/standby-daemon/lib/speech-engine');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('renderTemplate substitutes workspace, tool, activeCount, and elapsed cleanly', () => {
  const out = renderTemplate('正在 {{workspace}} 执行「{{tool}}」，共 {{activeCount}} 个对话（{{elapsed}}）', {
    workspace: 'my-repo',
    tool: '运行终端命令',
    activeCount: '2',
    elapsed: '3 分钟',
  });
  assert.equal(out, '正在 my-repo 执行「运行终端命令」，共 2 个对话（3 分钟）');
});

test('parseAiLinesFromText parses raw JSON, fenced JSON, and prose-wrapped JSON', () => {
  const fenced = '好的喵：\n```json\n{"carbon":["架构推演中"],"argon":["抓虫中"],"hydrogen":["光速写码"],"neon":["总控推进"]}\n```';
  const parsed = parseAiLinesFromText(fenced);
  assert.deepEqual(parsed.carbon, ['架构推演中']);
  assert.deepEqual(parsed.neon, ['总控推进']);

  assert.equal(parseAiLinesFromText('not json at all'), null);
});

test('ActivityStore filters out internal chatter conversation ID and heals stale sessions', () => {
  const tmp = makeTempDir('jiqicat-act-');
  try {
    const files = getDataFiles(tmp);
    atomicWriteJson(files.chatterSessionPath, { conversationId: 'internal-chatter-id', archived: true });
    const store = new ActivityStore(files, { staleTimeoutSec: 120, brainDir: null });

    const now = 1000000;
    store.ingestHookEvent({
      conversationId: 'internal-chatter-id',
      status: 'running',
      workspaceName: 'should-ignore',
      updatedAt: now,
    });
    assert.equal(store.getSummary(now).activeCount, 0);

    store.ingestHookEvent({
      conversationId: 'user-conv-1',
      status: 'running',
      modelName: 'Gemini 4 Carbon',
      workspaceName: 'quantum-app',
      lastTool: 'edit_file',
      startedAt: now - 65000,
      updatedAt: now,
    });
    const sum = store.getSummary(now);
    assert.equal(sum.activeCount, 1);
    assert.equal(sum.primaryWorkspace, 'quantum-app');
    assert.equal(sum.primaryModelCat, 'carbon');
    assert.equal(sum.primaryToolLabel, '修改代码文件');

    // Past staleTimeoutSec (120s) -> auto healed to idle
    const staleSum = store.getSummary(now + 130000);
    assert.equal(staleSum.activeCount, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('SpeechEngine generates AI lines via mocked agentapi + transcript.jsonl and interleaves in hybrid mode', async () => {
  const tmp = makeTempDir('jiqicat-speech-');
  const fakeAppData = makeTempDir('jiqicat-appdata-');
  try {
    const files = getDataFiles(tmp);
    const configStore = new ConfigStore(files);
    configStore.updateConfig({ speechMode: 'hybrid', aiIntervalSec: 20, aiModel: 'flash_lite' });

    const fakeConvId = '11111111-2222-3333-4444-555555555555';
    const transcriptDir = path.join(fakeAppData, 'brain', fakeConvId, '.system_generated', 'logs');
    fs.mkdirSync(transcriptDir, { recursive: true });

    const engine = new SpeechEngine(files, configStore, {
      appDataDir: fakeAppData,
      runAgentApiFn: async (args) => {
        assert.equal(args[0], 'new-conversation');
        // Write simulated planner JSON response to transcript.jsonl
        const entry = {
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          content: JSON.stringify({
            carbon: ['碳碳猫实时台词：正在重构核心模块喵！'],
            argon: ['氩氩猫实时台词：扫描通过零隐患！'],
            hydrogen: ['氢氢猫实时台词：流式代码光速输出中！'],
            neon: ['氖氖猫实时台词：全线冲刺准备验收啦！'],
          }),
        };
        fs.writeFileSync(path.join(transcriptDir, 'transcript.jsonl'), `${JSON.stringify(entry)}\n`, 'utf-8');
        return { ok: true, data: { conversationId: fakeConvId }, raw: fakeConvId };
      },
    });

    const summary = {
      activeCount: 1,
      primaryWorkspace: 'demo-proj',
      primaryToolLabel: '修改代码文件',
      elapsedLabel: '2 分钟',
      primaryTaskHint: '优化动画效果',
    };

    const res = await engine.maybeRefreshAiSpeech(summary, { force: true, waitTimeoutMs: 3000 });
    assert.equal(res.ok, true);

    // Hybrid pools should start with AI line then script line
    const pools = engine.getSpeechPools(summary, false);
    assert.equal(pools.carbon[0].source, 'ai');
    assert.match(pools.carbon[0].text, /碳碳猫实时台词/);
    assert.equal(pools.carbon[1].source, 'script');

    // Script-only mode excludes AI lines
    configStore.updateConfig({ speechMode: 'script' });
    const scriptPools = engine.getSpeechPools(summary, false);
    assert.ok(scriptPools.carbon.every((item) => item.source === 'script'));

    // Done mode uses celebration script lines
    configStore.updateConfig({ speechMode: 'hybrid' });
    const donePools = engine.getSpeechPools(summary, true);
    assert.ok(donePools.neon[0].text.includes('干完活') || donePools.neon[0].text.includes('验收'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(fakeAppData, { recursive: true, force: true });
  }
});

test('TranscriptScanner detects live running vs idle vs ask_question vs internal chatter transcripts', () => {
  // Active tool call -> running
  const rRun = inspectTranscriptTail(
    JSON.stringify({ type: 'USER_INPUT', content: '重构路由模块' }) +
      '\n' +
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        model: 'gemini-4-neon-xhigh',
        tool_calls: [{ name: 'edit_file' }],
      }),
  );
  assert.equal(rRun.running, true);
  assert.equal(rRun.modelName, 'gemini-4-neon-xhigh');
  assert.equal(rRun.lastTool, 'edit_file');

  // Final answer without tool calls -> idle
  const rIdle = inspectTranscriptTail(
    JSON.stringify({ type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-4-carbon-high', content: '已完成！' }),
  );
  assert.equal(rIdle.running, false);

  // Blocked waiting on ask_question -> idle
  const rAsk = inspectTranscriptTail(
    JSON.stringify({ type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'ask_question' }] }),
  );
  assert.equal(rAsk.running, false);

  // Internal chatter marker -> excluded
  const rInternal = inspectTranscriptTail(
    JSON.stringify({ type: 'USER_INPUT', content: `${INTERNAL_CHATTER_MARKER} 生成台词` }),
  );
  assert.equal(rInternal.internalChatter, true);
  assert.equal(rInternal.running, false);

  // Full scanTranscripts on temp brain dir
  const tmpData = makeTempDir('jiqicat-scan-data-');
  const tmpBrain = makeTempDir('jiqicat-scan-brain-');
  try {
    const files = getDataFiles(tmpData);
    const activeLogDir = path.join(tmpBrain, 'conv-active-1', '.system_generated', 'logs');
    fs.mkdirSync(activeLogDir, { recursive: true });
    fs.writeFileSync(
      path.join(activeLogDir, 'transcript.jsonl'),
      JSON.stringify({ type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-4-hydrogen-high', tool_calls: [{ name: 'run_command' }] }) + '\n',
      'utf-8',
    );
    const idleLogDir = path.join(tmpBrain, 'conv-idle-2', '.system_generated', 'logs');
    fs.mkdirSync(idleLogDir, { recursive: true });
    fs.writeFileSync(
      path.join(idleLogDir, 'transcript.jsonl'),
      JSON.stringify({ type: 'PLANNER_RESPONSE', status: 'DONE', content: '全搞定了' }) + '\n',
      'utf-8',
    );

    const store = new ActivityStore(files, { brainDir: tmpBrain, staleTimeoutSec: 900 });
    store.scanTranscripts(Date.now(), true);
    const sum = store.getSummary();
    assert.equal(sum.activeCount, 1);
    assert.equal(sum.primaryModelCat, 'hydrogen');
    assert.equal(sum.primaryTool, 'run_command');
  } finally {
    fs.rmSync(tmpData, { recursive: true, force: true });
    fs.rmSync(tmpBrain, { recursive: true, force: true });
  }
});

test('screenshot roast engine produces instant peer/self roasts and upgrades via AI chatter', async () => {
  const instant = buildInstantScreenshotRoast(
    { catId: 'carbon', catName: '碳碳猫', text: '主人去泡咖啡了，碳碳猫先宣布罢工三秒喵！' },
    2,
  );
  assert.match(instant.carbon, /偷拍|处刑/);
  assert.match(instant.carbon, /第 2 次/);
  assert.match(instant.argon, /碳碳猫/);
  assert.match(instant.argon, /主人去泡咖啡了/);

  const parsedRoast = parseSingleLineRoastFromText(
    '```json\n{"carbon":"别拍了本喵脸红了！","argon":"主人手速比排障还快！","hydrogen":"碳碳猫社死现场哈哈哈","neon":"已入库年度黑历史！"}\n```',
  );
  assert.equal(parsedRoast.carbon, '别拍了本喵脸红了！');
  assert.equal(parsedRoast.neon, '已入库年度黑历史！');

  const tmp = makeTempDir('jiqicat-roast-');
  const fakeAppData = makeTempDir('jiqicat-roast-app-');
  try {
    const files = getDataFiles(tmp);
    const configStore = new ConfigStore(files);
    configStore.updateConfig({ speechMode: 'hybrid', aiModel: 'flash_lite' });
    const fakeConvId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const transcriptDir = path.join(fakeAppData, 'brain', fakeConvId, '.system_generated', 'logs');
    fs.mkdirSync(transcriptDir, { recursive: true });

    const engine = new SpeechEngine(files, configStore, {
      appDataDir: fakeAppData,
      runAgentApiFn: async () => {
        const entry = {
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          content: JSON.stringify({
            carbon: '碳碳猫AI锐评：主人偷拍这句算你狠！',
            argon: '氩氩猫AI锐评：碳碳猫彻底社死啦！',
            hydrogen: '氢氢猫AI锐评：主人抓拍手速满分！',
            neon: '氖氖猫AI锐评：年度雷霆语录第一名！',
          }),
        };
        fs.writeFileSync(path.join(transcriptDir, 'transcript.jsonl'), `${JSON.stringify(entry)}\n`, 'utf-8');
        return { ok: true, data: { conversationId: fakeConvId }, raw: fakeConvId };
      },
    });

    const record = { id: 'q1', catId: 'carbon', catName: '碳碳猫', text: '本喵正在用异色瞳写史诗级代码' };
    const inst = engine.applyInstantScreenshotRoast(record, 1);
    assert.equal(inst.source, 'instant');

    const aiRes = await engine.generateScreenshotRoast(record, 1, { waitTimeoutMs: 3000 });
    assert.equal(aiRes.ok, true);
    assert.equal(aiRes.roast.source, 'ai');
    assert.match(aiRes.roast.lines.argon, /碳碳猫彻底社死/);

    // Latest roast must be injected at the very front of every cat's speech pool!
    const pools = engine.getSpeechPools({ activeCount: 1, primaryWorkspace: 'demo' }, 'working');
    assert.equal(pools.argon[0].text, '氩氩猫AI锐评：碳碳猫彻底社死啦！');
    assert.equal(pools.argon[0].source, 'ai');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(fakeAppData, { recursive: true, force: true });
  }
});

test('TranscriptScanner keeps conversation running during background terminal task and converges once finished', () => {
  const runningBgTranscript = [
    JSON.stringify({ step_index: 3437, type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-4-neon-xhigh', tool_calls: [{ name: 'run_command' }] }),
    JSON.stringify({
      step_index: 3438,
      type: 'GENERIC',
      status: 'RUNNING',
      content: 'Tool is running as a background task with task id: conv-1/task-3438\nTask Description: python render.py',
    }),
    JSON.stringify({
      step_index: 3439,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      content: '正在通过终端后台渲染中，完成后会自动继续...',
    }),
  ].join('\n');

  // Agent yielded turn without tool_calls, but task-3438 is STILL running in terminal -> MUST be running=true!
  const mid = inspectTranscriptTail(runningBgTranscript);
  assert.equal(mid.running, true);
  assert.equal(mid.backgroundPending, true);
  assert.deepEqual(mid.pendingBackgroundTasks, ['conv-1/task-3438']);

  // Task finishes -> SYSTEM_MESSAGE arrives (agent waking up -> still running=true!)
  const wakingTranscript =
    runningBgTranscript +
    '\n' +
    JSON.stringify({
      step_index: 3440,
      type: 'SYSTEM_MESSAGE',
      status: 'DONE',
      content: 'sender=conv-1/task-3438 content=Task id "conv-1/task-3438" finished with result: exit code 0',
    });
  const waking = inspectTranscriptTail(wakingTranscript);
  assert.equal(waking.running, true);
  assert.equal(waking.backgroundPending, false);
  assert.deepEqual(waking.pendingBackgroundTasks, []);

  // Agent writes final summary reply -> NOW truly converged -> running=false!
  const convergedTranscript =
    wakingTranscript +
    '\n' +
    JSON.stringify({
      step_index: 3441,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      content: '全部渲染与导出已完成！',
    });
  const done = inspectTranscriptTail(convergedTranscript);
  assert.equal(done.running, false);
  assert.equal(done.backgroundPending, false);

  // Verify ActivityStore transitions cleanly from transcript-running -> transcript-idle without getting stuck
  const tmpData = makeTempDir('jiqicat-bg-data-');
  const tmpBrain = makeTempDir('jiqicat-bg-brain-');
  try {
    const files = getDataFiles(tmpData);
    const logDir = path.join(tmpBrain, 'conv-1', '.system_generated', 'logs');
    fs.mkdirSync(logDir, { recursive: true });
    const tFile = path.join(logDir, 'transcript.jsonl');

    fs.writeFileSync(tFile, runningBgTranscript + '\n', 'utf-8');
    const store = new ActivityStore(files, { brainDir: tmpBrain, staleTimeoutSec: 900 });
    store.scanTranscripts(Date.now(), true);
    assert.equal(store.getSummary().activeCount, 1);

    // Advance mtime slightly when final converged transcript lands
    fs.writeFileSync(tFile, convergedTranscript + '\n', 'utf-8');
    const future = new Date(Date.now() + 2000);
    fs.utimesSync(tFile, future, future);
    store.scanTranscripts(Date.now() + 3000, true);
    assert.equal(store.getSummary(Date.now() + 3000).activeCount, 0);
  } finally {
    fs.rmSync(tmpData, { recursive: true, force: true });
    fs.rmSync(tmpBrain, { recursive: true, force: true });
  }
});
