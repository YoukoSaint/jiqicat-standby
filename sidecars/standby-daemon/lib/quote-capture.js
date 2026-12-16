'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { atomicWriteJson, readJsonSafe } = require('./paths');

function formatStamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return (
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}_` +
    `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  );
}

function captureWindowsPrimaryScreen(outputPath, options = {}) {
  const copyClipboard = options.copyClipboard !== false;
  return new Promise((resolve) => {
    if (process.platform !== 'win32') {
      resolve({ ok: false, error: 'Screen capture is only supported on Windows' });
      return;
    }
    const escapedPath = outputPath.replace(/'/g, "''");
    const clipBlock = copyClipboard
      ? `try { [System.Windows.Forms.Clipboard]::SetImage($bmp); $copied = $true } catch {}`
      : `$copied = $false`;
    const psScript = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class JiqiDpiAware {
  [DllImport("user32.dll")]
  public static extern bool SetProcessDPIAware();
}
"@
[void][JiqiDpiAware]::SetProcessDPIAware()
$bounds = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
$bmp = New-Object System.Drawing.Bitmap($bounds.Width, $bounds.Height)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen($bounds.Location, [System.Drawing.Point]::Empty, $bounds.Size)
$outPath = '${escapedPath}'
$dir = Split-Path -Parent $outPath
if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
$bmp.Save($outPath, [System.Drawing.Imaging.ImageFormat]::Png)
$copied = $false
${clipBlock}
$g.Dispose()
$bmp.Dispose()
Write-Output ("OK|" + $bounds.Width + "x" + $bounds.Height + "|" + $copied)
`;
    const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
    execFile(
      'powershell.exe',
      ['-STA', '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded],
      { encoding: 'utf-8', timeout: 8000, windowsHide: true },
      (err, stdout, stderr) => {
        if (err) {
          resolve({ ok: false, error: (stderr || err.message || '截屏失败').trim() });
          return;
        }
        const line = String(stdout || '').trim().split(/\r?\n/).pop() || '';
        const parts = line.split('|');
        if (parts[0] === 'OK') {
          resolve({
            ok: true,
            resolution: parts[1] || '',
            copiedToClipboard: String(parts[2]).toLowerCase() === 'true',
          });
        } else {
          resolve({ ok: false, error: line || '未知截屏结果' });
        }
      },
    );
  });
}

class QuoteCaptureManager {
  constructor(files, options = {}) {
    this.files = files;
    this.dryRun = Boolean(options.dryRun || process.env.JIQICAT_DRY_RUN === '1');
    this.saveDir = options.saveDir || (this.dryRun ? files.quotesDir : files.picturesQuotesDir);
    this.captureFn = options.captureFn || captureWindowsPrimaryScreen;
    this.history = this._loadHistory();
  }

  _loadHistory() {
    const saved = readJsonSafe(this.files.quotesHistoryPath, []);
    return Array.isArray(saved) ? saved : [];
  }

  _saveHistory() {
    try {
      atomicWriteJson(this.files.quotesHistoryPath, this.history.slice(0, 60));
    } catch {}
  }

  getQuotes() {
    return {
      saveDir: this.saveDir,
      items: this.history.slice(0, 30),
    };
  }

  async capture(meta = {}) {
    const now = new Date();
    const catId = String(meta.catId || 'neon').replace(/[^a-z0-9_-]/gi, '') || 'neon';
    const fileName = `${formatStamp(now)}_${catId}_quote.png`;
    fs.mkdirSync(this.saveDir, { recursive: true });
    const filePath = path.join(this.saveDir, fileName);

    let captureResult;
    if (this.dryRun) {
      // Minimal valid 1x1 PNG bytes for deterministic dry-run tests
      const tinyPng = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
        'base64',
      );
      fs.writeFileSync(filePath, tinyPng);
      captureResult = { ok: true, resolution: '1920x1080', copiedToClipboard: true, dryRun: true };
    } else {
      captureResult = await this.captureFn(filePath);
    }

    if (!captureResult.ok) {
      return { ok: false, error: captureResult.error || '截屏失败' };
    }

    const record = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      capturedAt: now.getTime(),
      catId,
      catName: String(meta.catName || ''),
      fullTitle: String(meta.fullTitle || ''),
      text: String(meta.text || '').slice(0, 200),
      source: String(meta.source || 'script'),
      mode: String(meta.mode || 'STANDBY_WORKING'),
      workspace: String(meta.workspace || ''),
      fileName,
      filePath,
      resolution: captureResult.resolution || '',
      copiedToClipboard: Boolean(captureResult.copiedToClipboard),
    };

    this.history.unshift(record);
    if (this.history.length > 60) this.history = this.history.slice(0, 60);
    this._saveHistory();

    return {
      ok: true,
      record,
      saveDir: this.saveDir,
    };
  }

  attachRoasts(recordId, roasts, source = 'instant') {
    if (!recordId || !roasts || typeof roasts !== 'object') return null;
    const item = this.history.find((r) => r && r.id === recordId);
    if (!item) return null;
    item.roasts = { ...roasts };
    item.roastSource = source;
    this._saveHistory();
    return item;
  }

  openSaveFolder() {
    fs.mkdirSync(this.saveDir, { recursive: true });
    if (this.dryRun || process.platform !== 'win32') return { ok: true, saveDir: this.saveDir };
    execFile('explorer.exe', [this.saveDir], { windowsHide: false }, () => {});
    return { ok: true, saveDir: this.saveDir };
  }
}

module.exports = {
  QuoteCaptureManager,
  captureWindowsPrimaryScreen,
};
