# 极其猫待机屏保 (`jiqicat-standby`)

一款为 **Google Antigravity App** 开发的原生插件：当 Antigravity 的**任意对话正在干活**，且系统**鼠标与键盘超过 5 分钟（可调）无操作**时，自动全屏播放 1:1 复刻 Gemini 4「极其猫小队」（碳碳猫 Carbon / 氩氩猫 Argon / 氢氢猫 Hydrogen / 氖氖猫 Neon）的赛博待机动画。

## 主要功能

- **任意对话活跃监测**：通过 Antigravity 全局 `hooks.json`（`SessionStart` / `PreInvocation` / `PreToolUse` / `PostToolUse` / `Stop`）实时监听所有工作中的对话，并自动排除自身后台台词会话防死循环。
- **Windows 原生空闲检测**：调用 Win32 `GetLastInputInfo` 轻量读取系统键鼠空闲毫秒数（不监听按键内容、零隐私采集）。
- **无边框全屏展示 & 秒级唤醒**：使用独立隔离的 Edge Kiosk 配置文件弹出全屏动画，绝不干扰日常浏览器窗口；动一下鼠标或按任意键（含 `Esc`）即刻关闭。
- **完工自动保留提示**：全屏待机期间所有对话干完活后，页面无缝切为「🎉 已干完活 · READY」完工庆祝态并保持显示，回工位一眼知晓。
- **极其猫对话框混合双模式台词**：
  - **混合双模式（默认）**：定时复用单个归档后台会话（默认 `flash_lite` 极速低耗模型），结合当前真实工作区与动作实时生成 4 只猫的吐槽/播报，穿插预设台本轮播；
  - **纯预设台本模式**：零模型额度消耗，内置多套主题包且支持在侧边栏面板自由编辑 JSON（支持 `{{workspace}}`、`{{tool}}`、`{{activeCount}}`、`{{elapsed}}` 变量）；
  - **纯 AI 实时模式**：优先播报实时生成内容，超时或离线自动降级台本兜底。
- **Antigravity 侧边栏控制面板**：通过插件 Sidecar AUX_PANE 提供实时状态监控、空闲阈值调节、一键全屏预览与在线台本编辑器。

## 运行测试

```powershell
node --test tests/*.test.js
```
