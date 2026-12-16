---
name: jiqicat-standby
description: 控制、配置与定制「极其猫待机屏保」Antigravity 插件（修改空闲触发时间、切换 AI 实时台词/预设台本模式、编辑台本 JSON、立即全屏预览或关闭待机动画）。
---

# 极其猫待机屏保控制指南

当用户希望调整「极其猫待机屏保」的设置、修改极其猫台本、切换 AI 实时吐槽模式或打开/关闭全屏预览时，使用本技能。

## 侧边栏控制面板快捷入口

若插件 Sidecar 正在运行，向用户提供一键打开侧边栏控制面板的链接：

`[极其猫待机屏保](sidecar://jiqicat-standby/standby-daemon/control.html)`

## 通过本地 Sidecar API 进行编程配置

Sidecar 运行信息位于：
`%USERPROFILE%\.gemini\antigravity\sidecar_data\jiqicat-standby\standby-daemon\data\server_info.json`（含 `host`、`port`、`token`）。

常用端点（所有 `POST` 请求需带 Header `x-sidecar-token: <token>`，若 `token` 非空）：

- `GET /api/state`：查询当前状态机模式（`IDLE` / `STANDBY_WORKING` / `STANDBY_CHILL` / `STANDBY_DONE`）、键鼠空闲毫秒数、活跃对话列表和全部配置。
- `POST /api/config`：增量更新配置，支持字段：
  - `enabled` (`boolean`)
  - `idleThresholdSec` (`number`，默认 `300`，可设 `10` 快速测试)
  - `showWhenIdle` (`boolean`，默认 `false`；设为 `true` 时即使没有 Antigravity 对话干活，键鼠空闲到时间也会弹出猫猫纯屏保)
  - `captureShortcut` (`"F9"` | `"F8"` | `"F10"` | `"KeyS"` | `"PrintScreen"`，全屏截下雷霆语录高清图并复制剪贴板的快捷键，默认 `"F9"`)
  - `speechMode` (`"hybrid"` | `"script"` | `"ai"`)
  - `aiModel` (`"flash_lite"` | `"flash"` | `"pro"`)
  - `aiIntervalSec` (`number`，默认 `60`)
  - `aiStylePrompt` (`string`，自定义猫猫说话风格)
  - `scriptPack` (`string`，如 `"default"` / `"moyu"` / `"pro"`)
  - `slideDurationSec` (`number`，默认 `6`)
  - `lockActiveModelCat` (`boolean`)
  - `autoCloseOnDone` (`boolean`)
- `GET /api/scripts` / `POST /api/scripts`：读取或保存自定义台本 JSON（`{"scripts": {"packs": {...}}}`，支持 `{{workspace}}`、`{{tool}}`、`{{activeCount}}`、`{{elapsed}}` 占位符；传 `{"reset": true}` 可恢复默认台本）。
- `POST /api/preview/start`：立即全屏预览（`{"mode": "STANDBY_WORKING"}` 或 `{"mode": "STANDBY_DONE"}`）。
- `POST /api/dismiss`：立即关闭全屏待机窗口。
- `POST /api/ai/generate`：立即让 Antigravity 后台生成一批四猫实况台词。
- `POST /api/activity/reset`：手动重置活跃对话状态为空闲。
