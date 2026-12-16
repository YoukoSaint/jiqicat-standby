'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn, execFile } = require('node:child_process');

function findBrowserExecutable() {
  const envOverride = (process.env.JIQICAT_BROWSER_EXE || '').trim();
  if (envOverride && fs.existsSync(envOverride)) return envOverride;

  const candidates = [
    path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Google', 'Chrome', 'Application', 'chrome.exe'),
  ];

  for (const p of candidates) {
    if (p && fs.existsSync(p)) return p;
  }
  return null;
}

class FullscreenWindowManager {
  constructor(options = {}) {
    this.kioskProfileDir = options.kioskProfileDir;
    this.dryRun = Boolean(options.dryRun || process.env.JIQICAT_DRY_RUN === '1');
    this.onClosedUnexpectedly = options.onClosedUnexpectedly || null;
    this.child = null;
    this.isOpen = false;
    this.lastUrl = '';
    this.closing = false;
    this.browserExe = options.browserExe || findBrowserExecutable();
  }

  getStatus() {
    return {
      isOpen: this.isOpen,
      browserExe: this.browserExe,
      dryRun: this.dryRun,
      lastUrl: this.lastUrl,
    };
  }

  open(url) {
    if (this.isOpen) return { ok: true, alreadyOpen: true };
    this.lastUrl = url;
    this.closing = false;

    if (this.dryRun) {
      this.isOpen = true;
      return { ok: true, dryRun: true };
    }

    const exe = this.browserExe || findBrowserExecutable();
    if (!exe) {
      return { ok: false, error: '未在本机找到 Microsoft Edge 或 Chrome 浏览器可执行文件' };
    }
    this.browserExe = exe;

    if (this.kioskProfileDir) {
      fs.mkdirSync(this.kioskProfileDir, { recursive: true });
    }

    const isEdge = path.basename(exe).toLowerCase().includes('msedge');
    const args = [
      '--kiosk',
      url,
      ...(isEdge ? ['--edge-kiosk-type=fullscreen'] : []),
      ...(this.kioskProfileDir ? [`--user-data-dir=${this.kioskProfileDir}`] : []),
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-session-crashed-bubble',
      '--disable-features=msEdgeSidebarV2',
      '--autoplay-policy=no-user-gesture-required',
    ];

    try {
      const child = spawn(exe, args, {
        detached: false,
        stdio: 'ignore',
        windowsHide: false,
      });
      this.child = child;
      this.isOpen = true;

      child.on('exit', () => {
        if (this.child === child) {
          this.child = null;
        }
        const wasOpen = this.isOpen;
        this.isOpen = false;
        if (wasOpen && !this.closing && typeof this.onClosedUnexpectedly === 'function') {
          this.onClosedUnexpectedly();
        }
      });

      child.on('error', () => {
        if (this.child === child) this.child = null;
        this.isOpen = false;
      });

      return { ok: true, pid: child.pid };
    } catch (err) {
      this.isOpen = false;
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  close() {
    this.closing = true;
    const wasOpen = this.isOpen;
    this.isOpen = false;

    if (this.dryRun) {
      this.closing = false;
      return Promise.resolve({ ok: true, wasOpen, dryRun: true });
    }

    if (this.child) {
      try {
        this.child.kill();
      } catch {}
      this.child = null;
    }

    // Scoped cleanup: terminate ONLY browser processes launched with our isolated kioskProfileDir
    if (process.platform === 'win32' && this.kioskProfileDir) {
      const escaped = this.kioskProfileDir.replace(/'/g, "''");
      const ps = `
$target = '${escaped}'
Get-CimInstance Win32_Process -Filter "Name='msedge.exe' OR Name='chrome.exe'" |
  Where-Object { $_.CommandLine -and $_.CommandLine.IndexOf($target, [System.StringComparison]::OrdinalIgnoreCase) -ge 0 } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
`;
      return new Promise((resolve) => {
        execFile(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', ps],
          { timeout: 4000, windowsHide: true },
          () => {
            this.closing = false;
            resolve({ ok: true, wasOpen });
          },
        );
      });
    }

    this.closing = false;
    return Promise.resolve({ ok: true, wasOpen });
  }
}

module.exports = {
  FullscreenWindowManager,
  findBrowserExecutable,
};
