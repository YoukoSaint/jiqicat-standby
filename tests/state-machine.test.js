'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { StandbyStateMachine, MODES } = require('../sidecars/standby-daemon/lib/state-machine');

test('stays IDLE if no active conversation even when idle exceeds 5 minutes', () => {
  const sm = new StandbyStateMachine();
  const res = sm.evaluate({
    enabled: true,
    activeWorkCount: 0,
    idleMs: 400000,
    idleThresholdMs: 300000,
    nowMs: 10000,
  });
  assert.equal(res.mode, MODES.IDLE);
  assert.equal(res.enteredStandby, false);
});

test('stays IDLE if working but idle time is under 5 minutes', () => {
  const sm = new StandbyStateMachine();
  const res = sm.evaluate({
    enabled: true,
    activeWorkCount: 2,
    idleMs: 299999,
    idleThresholdMs: 300000,
    nowMs: 10000,
  });
  assert.equal(res.mode, MODES.IDLE);
  assert.equal(res.enteredStandby, false);
});

test('enters STANDBY_WORKING when working and idle >= 5 mins, then switches to STANDBY_DONE when work completes', () => {
  const sm = new StandbyStateMachine({ launchGraceMs: 2000, wakeupThresholdMs: 1200, cooldownMs: 3000, wakeDebounceMs: 0, doneSettleMs: 0 });

  // Enter standby at t=10000
  const r1 = sm.evaluate({
    enabled: true,
    activeWorkCount: 1,
    idleMs: 300000,
    idleThresholdMs: 300000,
    nowMs: 10000,
  });
  assert.equal(r1.mode, MODES.STANDBY_WORKING);
  assert.equal(r1.enteredStandby, true);

  // During 2s launch grace, even idleMs=0 does not dismiss prematurely
  const rGrace = sm.evaluate({
    enabled: true,
    activeWorkCount: 1,
    idleMs: 100,
    idleThresholdMs: 300000,
    nowMs: 11000,
  });
  assert.equal(rGrace.mode, MODES.STANDBY_WORKING);
  assert.equal(rGrace.exitedStandby, false);

  // All work finishes while user is still away -> STANDBY_DONE (keeps fullscreen!)
  const rDone = sm.evaluate({
    enabled: true,
    activeWorkCount: 0,
    idleMs: 360000,
    idleThresholdMs: 300000,
    autoCloseOnDone: false,
    nowMs: 70000,
  });
  assert.equal(rDone.mode, MODES.STANDBY_DONE);
  assert.equal(rDone.becameDone, true);
  assert.equal(rDone.exitedStandby, false);

  // If another conversation resumes working while user still away -> back to STANDBY_WORKING
  const rResume = sm.evaluate({
    enabled: true,
    activeWorkCount: 1,
    idleMs: 370000,
    idleThresholdMs: 300000,
    nowMs: 80000,
  });
  assert.equal(rResume.mode, MODES.STANDBY_WORKING);
  assert.equal(rResume.enteredStandby, false);

  // User moves mouse -> instant exit to IDLE with cooldown
  const rWake = sm.evaluate({
    enabled: true,
    activeWorkCount: 1,
    idleMs: 200,
    idleThresholdMs: 300000,
    nowMs: 85000,
  });
  assert.equal(rWake.mode, MODES.IDLE);
  assert.equal(rWake.exitedStandby, true);

  // Cooldown prevents re-entry within 3s even if idleMs jumps
  const rCool = sm.evaluate({
    enabled: true,
    activeWorkCount: 1,
    idleMs: 400000,
    idleThresholdMs: 300000,
    nowMs: 86500,
  });
  assert.equal(rCool.mode, MODES.IDLE);
});

test('autoCloseOnDone exits standby immediately when all work finishes if user enabled that option', () => {
  const sm = new StandbyStateMachine({ doneSettleMs: 0 });
  sm.evaluate({ enabled: true, activeWorkCount: 1, idleMs: 300000, idleThresholdMs: 300000, nowMs: 1000 });
  const r = sm.evaluate({
    enabled: true,
    activeWorkCount: 0,
    idleMs: 350000,
    idleThresholdMs: 300000,
    autoCloseOnDone: true,
    nowMs: 50000,
  });
  assert.equal(r.mode, MODES.IDLE);
  assert.equal(r.exitedStandby, true);
});

test('manual preview starts immediately even when disabled or idle=0, and exits on user input after grace', () => {
  const sm = new StandbyStateMachine({ launchGraceMs: 2000, wakeupThresholdMs: 1200, wakeDebounceMs: 0 });
  const r1 = sm.startManualPreview(5000, MODES.STANDBY_DONE);
  assert.equal(r1.mode, MODES.STANDBY_DONE);
  assert.equal(r1.enteredStandby, true);

  const r2 = sm.evaluate({ enabled: false, activeWorkCount: 0, idleMs: 0, idleThresholdMs: 300000, nowMs: 6000 });
  assert.equal(r2.mode, MODES.STANDBY_DONE);

  const r3 = sm.evaluate({ enabled: false, activeWorkCount: 0, idleMs: 50, idleThresholdMs: 300000, nowMs: 8000 });
  assert.equal(r3.mode, MODES.IDLE);
  assert.equal(r3.exitedStandby, true);
});

test('showWhenIdle enters STANDBY_CHILL with no active work, upgrades to STANDBY_WORKING when work starts, and wakes on input', () => {
  const sm = new StandbyStateMachine({ launchGraceMs: 2000, wakeupThresholdMs: 1200, cooldownMs: 3000, wakeDebounceMs: 0 });

  // No active work + showWhenIdle=true + idle >= 5 mins -> STANDBY_CHILL
  const r1 = sm.evaluate({
    enabled: true,
    activeWorkCount: 0,
    idleMs: 300000,
    idleThresholdMs: 300000,
    showWhenIdle: true,
    nowMs: 10000,
  });
  assert.equal(r1.mode, MODES.STANDBY_CHILL);
  assert.equal(r1.enteredStandby, true);

  // While chilling, a conversation starts working -> upgrades cleanly to STANDBY_WORKING
  const r2 = sm.evaluate({
    enabled: true,
    activeWorkCount: 1,
    idleMs: 320000,
    idleThresholdMs: 300000,
    showWhenIdle: true,
    nowMs: 30000,
  });
  assert.equal(r2.mode, MODES.STANDBY_WORKING);
  assert.equal(r2.enteredStandby, false);

  // User moves mouse -> exits cleanly to IDLE
  const r3 = sm.evaluate({
    enabled: true,
    activeWorkCount: 0,
    idleMs: 100,
    idleThresholdMs: 300000,
    showWhenIdle: true,
    nowMs: 35000,
  });
  assert.equal(r3.mode, MODES.IDLE);
  assert.equal(r3.exitedStandby, true);
});

test('disabling showWhenIdle while in STANDBY_CHILL dismisses cleanly', () => {
  const sm = new StandbyStateMachine({ launchGraceMs: 0 });
  sm.evaluate({ enabled: true, activeWorkCount: 0, idleMs: 300000, idleThresholdMs: 300000, showWhenIdle: true, nowMs: 1000 });
  assert.equal(sm.mode, MODES.STANDBY_CHILL);

  const r = sm.evaluate({ enabled: true, activeWorkCount: 0, idleMs: 310000, idleThresholdMs: 300000, showWhenIdle: false, nowMs: 5000 });
  assert.equal(r.mode, MODES.IDLE);
  assert.equal(r.exitedStandby, true);
});

test('soft wake debounce, capture hold, and Space pause prevent accidental dismissal when pressing F9 or Space', () => {
  const sm = new StandbyStateMachine({ launchGraceMs: 1000, wakeupThresholdMs: 1200, wakeDebounceMs: 250 });
  sm.evaluate({ enabled: true, activeWorkCount: 1, idleMs: 300000, idleThresholdMs: 300000, nowMs: 1000 });
  assert.equal(sm.mode, MODES.STANDBY_WORKING);

  // First low-idle sample at t=5000 starts debounce window (does NOT exit yet -> F9 capture wins!)
  const d1 = sm.evaluate({ enabled: true, activeWorkCount: 1, idleMs: 20, idleThresholdMs: 300000, nowMs: 5000 });
  assert.equal(d1.mode, MODES.STANDBY_WORKING);
  assert.equal(d1.exitedStandby, false);

  // F9 arrives at t=5010 -> extends hold by 4500ms -> resets wakePending!
  sm.extendHold(4500, 5010);
  const dHold = sm.evaluate({ enabled: true, activeWorkCount: 1, idleMs: 50, idleThresholdMs: 300000, nowMs: 5400 });
  assert.equal(dHold.mode, MODES.STANDBY_WORKING);
  assert.equal(dHold.exitedStandby, false);

  // Space pause holds indefinitely even past holdUntilMs
  sm.setPaused(true, 9600);
  const dPaused = sm.evaluate({ enabled: true, activeWorkCount: 1, idleMs: 0, idleThresholdMs: 300000, nowMs: 20000 });
  assert.equal(dPaused.mode, MODES.STANDBY_WORKING);

  // Unpause -> after 1800ms grace + 250ms debounce -> wakes cleanly
  sm.setPaused(false, 20000);
  sm.evaluate({ enabled: true, activeWorkCount: 1, idleMs: 50, idleThresholdMs: 300000, nowMs: 22000 });
  const dWake = sm.evaluate({ enabled: true, activeWorkCount: 1, idleMs: 50, idleThresholdMs: 300000, nowMs: 22300 });
  assert.equal(dWake.mode, MODES.IDLE);
  assert.equal(dWake.exitedStandby, true);
});

test('doneSettleMs prevents premature STANDBY_DONE flicker during brief terminal/subagent handoffs', () => {
  const sm = new StandbyStateMachine({ launchGraceMs: 1000, doneSettleMs: 8000, wakeDebounceMs: 0 });
  sm.evaluate({ enabled: true, activeWorkCount: 1, idleMs: 300000, idleThresholdMs: 300000, nowMs: 1000 });
  assert.equal(sm.mode, MODES.STANDBY_WORKING);

  // Brief gap at t=10000 (0 active for 4 seconds while subagent hands off to parent) -> MUST stay STANDBY_WORKING!
  const g1 = sm.evaluate({ enabled: true, activeWorkCount: 0, idleMs: 310000, idleThresholdMs: 300000, nowMs: 10000 });
  assert.equal(g1.mode, MODES.STANDBY_WORKING);
  const g2 = sm.evaluate({ enabled: true, activeWorkCount: 0, idleMs: 314000, idleThresholdMs: 300000, nowMs: 14000 });
  assert.equal(g2.mode, MODES.STANDBY_WORKING);

  // Work resumes at t=15000 -> resets convergence timer cleanly
  const g3 = sm.evaluate({ enabled: true, activeWorkCount: 1, idleMs: 315000, idleThresholdMs: 300000, nowMs: 15000 });
  assert.equal(g3.mode, MODES.STANDBY_WORKING);

  // Truly finishes at t=20000 -> stays WORKING until 28000, then flips to STANDBY_DONE!
  const f1 = sm.evaluate({ enabled: true, activeWorkCount: 0, idleMs: 320000, idleThresholdMs: 300000, nowMs: 20000 });
  assert.equal(f1.mode, MODES.STANDBY_WORKING);
  const f2 = sm.evaluate({ enabled: true, activeWorkCount: 0, idleMs: 327000, idleThresholdMs: 300000, nowMs: 27000 });
  assert.equal(f2.mode, MODES.STANDBY_WORKING);
  const f3 = sm.evaluate({ enabled: true, activeWorkCount: 0, idleMs: 328500, idleThresholdMs: 300000, nowMs: 28500 });
  assert.equal(f3.mode, MODES.STANDBY_DONE);
  assert.equal(f3.becameDone, true);
});
