'use strict';

const MODES = Object.freeze({
  IDLE: 'IDLE',
  STANDBY_WORKING: 'STANDBY_WORKING',
  STANDBY_DONE: 'STANDBY_DONE',
  STANDBY_CHILL: 'STANDBY_CHILL',
});

/**
 * Pure deterministic standby state machine.
 */
class StandbyStateMachine {
  constructor(options = {}) {
    this.wakeupThresholdMs = options.wakeupThresholdMs ?? 1200;
    this.launchGraceMs = options.launchGraceMs ?? 2000;
    this.cooldownMs = options.cooldownMs ?? 3000;

    this.mode = MODES.IDLE;
    this.enteredStandbyAt = 0;
    this.cooldownUntilMs = 0;
    this.manualPreview = false;
    this.previewMode = MODES.STANDBY_WORKING;
  }

  getSnapshot() {
    return {
      mode: this.mode,
      enteredStandbyAt: this.enteredStandbyAt,
      cooldownUntilMs: this.cooldownUntilMs,
      manualPreview: this.manualPreview,
      previewMode: this.previewMode,
    };
  }

  startManualPreview(nowMs = Date.now(), previewMode = MODES.STANDBY_WORKING) {
    this.manualPreview = true;
    const valid =
      previewMode === MODES.STANDBY_DONE || previewMode === MODES.STANDBY_CHILL
        ? previewMode
        : MODES.STANDBY_WORKING;
    this.previewMode = valid;
    const prevMode = this.mode;
    this.mode = this.previewMode;
    this.enteredStandbyAt = nowMs;
    return {
      prevMode,
      mode: this.mode,
      enteredStandby: prevMode === MODES.IDLE,
      exitedStandby: false,
      becameDone: prevMode !== MODES.STANDBY_DONE && this.mode === MODES.STANDBY_DONE,
    };
  }

  dismiss(nowMs = Date.now()) {
    const prevMode = this.mode;
    this.manualPreview = false;
    this.mode = MODES.IDLE;
    this.enteredStandbyAt = 0;
    this.cooldownUntilMs = nowMs + this.cooldownMs;
    return {
      prevMode,
      mode: this.mode,
      enteredStandby: false,
      exitedStandby: prevMode !== MODES.IDLE,
      becameDone: false,
    };
  }

  evaluate({
    enabled,
    activeWorkCount,
    idleMs,
    idleThresholdMs,
    showWhenIdle = false,
    autoCloseOnDone = false,
    nowMs = Date.now(),
  }) {
    const prevMode = this.mode;
    const inStandby = prevMode !== MODES.IDLE;
    const inGrace = inStandby && nowMs - this.enteredStandbyAt < this.launchGraceMs;

    // Manual preview stays active until user moves mouse/keyboard (past grace window) or calls dismiss()
    if (this.manualPreview) {
      if (!inGrace && idleMs < this.wakeupThresholdMs) {
        return this.dismiss(nowMs);
      }
      return {
        prevMode,
        mode: this.mode,
        enteredStandby: false,
        exitedStandby: false,
        becameDone: false,
      };
    }

    if (!enabled) {
      if (inStandby) {
        return this.dismiss(nowMs);
      }
      return {
        prevMode,
        mode: MODES.IDLE,
        enteredStandby: false,
        exitedStandby: false,
        becameDone: false,
      };
    }

    if (prevMode === MODES.IDLE) {
      if (idleMs >= idleThresholdMs && nowMs >= this.cooldownUntilMs) {
        if (activeWorkCount > 0) {
          this.mode = MODES.STANDBY_WORKING;
          this.enteredStandbyAt = nowMs;
          return {
            prevMode,
            mode: this.mode,
            enteredStandby: true,
            exitedStandby: false,
            becameDone: false,
          };
        }
        if (showWhenIdle) {
          this.mode = MODES.STANDBY_CHILL;
          this.enteredStandbyAt = nowMs;
          return {
            prevMode,
            mode: this.mode,
            enteredStandby: true,
            exitedStandby: false,
            becameDone: false,
          };
        }
      }
      return {
        prevMode,
        mode: MODES.IDLE,
        enteredStandby: false,
        exitedStandby: false,
        becameDone: false,
      };
    }

    // Currently in STANDBY_WORKING / STANDBY_DONE / STANDBY_CHILL: wake up on user input once past launch grace
    if (!inGrace && idleMs < this.wakeupThresholdMs) {
      return this.dismiss(nowMs);
    }

    if (prevMode === MODES.STANDBY_CHILL) {
      if (activeWorkCount > 0) {
        this.mode = MODES.STANDBY_WORKING;
        return {
          prevMode,
          mode: this.mode,
          enteredStandby: false,
          exitedStandby: false,
          becameDone: false,
        };
      }
      if (!showWhenIdle) {
        return this.dismiss(nowMs);
      }
    }

    if (prevMode === MODES.STANDBY_WORKING && activeWorkCount === 0) {
      if (autoCloseOnDone) {
        return this.dismiss(nowMs);
      }
      this.mode = MODES.STANDBY_DONE;
      return {
        prevMode,
        mode: this.mode,
        enteredStandby: false,
        exitedStandby: false,
        becameDone: true,
      };
    }

    if (prevMode === MODES.STANDBY_DONE && activeWorkCount > 0) {
      this.mode = MODES.STANDBY_WORKING;
      return {
        prevMode,
        mode: this.mode,
        enteredStandby: false,
        exitedStandby: false,
        becameDone: false,
      };
    }

    return {
      prevMode,
      mode: this.mode,
      enteredStandby: false,
      exitedStandby: false,
      becameDone: false,
    };
  }
}

module.exports = {
  MODES,
  StandbyStateMachine,
};
