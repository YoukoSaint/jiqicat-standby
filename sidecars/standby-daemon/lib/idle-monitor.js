'use strict';

const { EventEmitter } = require('node:events');
const { spawn } = require('node:child_process');

/**
 * Windows native idle-time monitor using Win32 GetLastInputInfo (user32.dll).
 * Reads only OS-level idle duration in milliseconds — never installs any key/mouse hook.
 */
class IdleMonitor extends EventEmitter {
  constructor(options = {}) {
    super();
    this.pollIntervalMs = options.pollIntervalMs || 350;
    this.platform = options.platform || process.platform;
    this.proc = null;
    this.running = false;
    this.lastIdleMs = 0;
    this.lastSampleAt = 0;
    this.restartTimer = null;
    this.mockIdleMs = null;
  }

  getIdleMs() {
    if (this.mockIdleMs !== null) return this.mockIdleMs;
    return this.lastIdleMs;
  }

  setMockIdleMs(ms) {
    this.mockIdleMs = ms === null || ms === undefined ? null : Math.max(0, Number(ms) || 0);
    if (this.mockIdleMs !== null) {
      this.lastIdleMs = this.mockIdleMs;
      this.lastSampleAt = Date.now();
      this.emit('sample', this.lastIdleMs);
    }
  }

  start() {
    if (this.running) return this;
    this.running = true;
    if (this.platform !== 'win32') {
      return this;
    }
    this._spawnPowershell();
    return this;
  }

  _spawnPowershell() {
    if (!this.running) return;
    const interval = Math.max(150, Math.min(2000, Number(this.pollIntervalMs) || 350));
    const psScript = `
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class JiqiIdleNative {
  [StructLayout(LayoutKind.Sequential)]
  public struct LASTINPUTINFO {
    public uint cbSize;
    public uint dwTime;
  }
  [DllImport("user32.dll")]
  public static extern bool GetLastInputInfo(ref LASTINPUTINFO plii);
  public static long GetIdleMilliseconds() {
    LASTINPUTINFO info = new LASTINPUTINFO();
    info.cbSize = (uint)Marshal.SizeOf(typeof(LASTINPUTINFO));
    if (!GetLastInputInfo(ref info)) return 0;
    uint now = unchecked((uint)Environment.TickCount);
    uint diff = unchecked(now - info.dwTime);
    return (long)diff;
  }
}
"@
[Console]::Out.WriteLine("READY")
[Console]::Out.Flush()
while ($true) {
  [Console]::Out.WriteLine([JiqiIdleNative]::GetIdleMilliseconds())
  [Console]::Out.Flush()
  Start-Sleep -Milliseconds ${interval}
}
`;
    const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded],
      {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      },
    );

    this.proc = child;
    let buf = '';

    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf-8');
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() || '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || trimmed === 'READY') continue;
        const val = Number(trimmed);
        if (Number.isFinite(val) && val >= 0) {
          if (this.mockIdleMs === null) {
            this.lastIdleMs = val;
            this.lastSampleAt = Date.now();
            this.emit('sample', val);
          }
        }
      }
    });

    child.on('exit', () => {
      if (this.proc === child) this.proc = null;
      if (this.running) {
        this.restartTimer = setTimeout(() => {
          this.restartTimer = null;
          this._spawnPowershell();
        }, 2000);
        this.restartTimer.unref();
      }
    });

    child.on('error', () => {
      // Restart handled on exit or stays resilient
    });
  }

  stop() {
    this.running = false;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    if (this.proc) {
      try {
        this.proc.kill();
      } catch {}
      this.proc = null;
    }
  }
}

module.exports = { IdleMonitor };
