'use strict';

const MODES = Object.freeze({
  IDLE: 'IDLE',
  STANDBY_WORKING: 'STANDBY_WORKING',
  STANDBY_DONE: 'STANDBY_DONE',
  STANDBY_CHILL: 'STANDBY_CHILL',
});

/**
 * Pure deterministic standby state machine with soft-wake debounce,
 * screenshot capture hold, and Space-to-pause freeze support.
 */
class StandbyStateMachine {
  constructor(options = {}) {
    this.wakeupThresholdMs = options.wakeupThresholdMs ?? 1200;
    this.launchGraceMs = options.launchGraceMs ?? 2000;
    this.cooldownMs = options.cooldownMs ?? 3000;
    this.wakeDebounceMs = options.wakeDebounceMs ?? 240;
    this.doneSettleMs = options.doneSettleMs ?? 8000;

    this.mode = MODES.IDLE;
    this.enteredStandbyAt = 0;
    this.cooldownUntilMs = 0;
    this.holdUntilMs = 0;
    this.wakePendingSinceMs = 0;
    this.zeroWorkSinceMs = 0;
    this.paused = false;
    this.manualPreview = false;
    this.previewMode = MODES.STANDBY_WORKING;
  }

  getSnapshot() {
    return {
      mode: this.mode,
      enteredStandbyAt: this.enteredStandbyAt,
      cooldownUntilMs: this.cooldownUntilMs,
      holdUntilMs: this.holdUntilMs,
      paused: this.paused,
      manualPreview: this.manualPreview,
      previewMode: this.previewMode,
    };
  }

  extendHold(durationMs = 4500, nowMs = Date.now()) {
    const target = nowMs + Math.max(500, Number(durationMs) || 4500);
    if (target > this.holdUntilMs) this.holdUntilMs = target;
    this.wakePendingSinceMs = 0;
    return this.holdUntilMs;
  }

  setPaused(paused, nowMs = Date.now()) {
    this.paused = Boolean(paused);
    this.wakePendingSinceMs = 0;
    if (!this.paused) {
      // Short grace after unpausing so releasing Space doesn't immediately dismiss
      this.extendHold(1800, nowMs);
    }
    return this.paused;
  }

  startManualPreview(nowMs = Date.now(), previewMode = MODES.STANDBY_WORKING) {
    this.manualPreview = true;
    this.paused = false;
    this.wakePendingSinceMs = 0;
    this.holdUntilMs = 0;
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
    this.paused = false;
    this.wakePendingSinceMs = 0;
    this.zeroWorkSinceMs = 0;
    this.holdUntilMs = 0;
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

  _shouldWakeOnInput(idleMs, nowMs) {
    const inGrace = nowMs - this.enteredStandbyAt < this.launchGraceMs;
    const inHold = nowMs < this.holdUntilMs;
    if (inGrace || inHold || this.paused) {
      this.wakePendingSinceMs = 0;
      return false;
    }
    if (idleMs < this.wakeupThresholdMs) {
      if (this.wakeDebounceMs <= 0) return true;
      if (!this.wakePendingSinceMs) {
        this.wakePendingSinceMs = nowMs;
        return false;
      }
      return nowMs - this.wakePendingSinceMs >= this.wakeDebounceMs;
    }
    this.wakePendingSinceMs = 0;
    return false;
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

    // Manual preview stays active until user moves mouse/keyboard (past grace & debounce) or calls dismiss()
    if (this.manualPreview) {
      if (this._shouldWakeOnInput(idleMs, nowMs)) {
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
          this.wakePendingSinceMs = 0;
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
          this.wakePendingSinceMs = 0;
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

    // Currently in STANDBY_WORKING / STANDBY_DONE / STANDBY_CHILL: soft wake on user input
    if (this._shouldWakeOnInput(idleMs, nowMs)) {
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

    if (prevMode === MODES.STANDBY_WORKING) {
      if (activeWorkCount > 0) {
        this.zeroWorkSinceMs = 0;
      } else {
        // Wait for full convergence (doneSettleMs) before announcing DONE so brief task/subagent handoffs never flicker!
        if (this.doneSettleMs > 0) {
          if (!this.zeroWorkSinceMs) {
            this.zeroWorkSinceMs = nowMs;
            return {
              prevMode,
              mode: this.mode,
              enteredStandby: false,
              exitedStandby: false,
              becameDone: false,
            };
          }
          if (nowMs - this.zeroWorkSinceMs < this.doneSettleMs) {
            return {
              prevMode,
              mode: this.mode,
              enteredStandby: false,
              exitedStandby: false,
              becameDone: false,
            };
          }
        }
        this.zeroWorkSinceMs = 0;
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
    }

    if (prevMode === MODES.STANDBY_DONE && activeWorkCount > 0) {
      this.zeroWorkSinceMs = 0;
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
