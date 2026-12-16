# 极其猫待机动画插件 (`jiqicat-standby`) 设计规格书

- **日期**：2026-12-17
- **项目源码路径**：`C:\Users\Youko\.gemini\antigravity\scratch\jiqicat-standby`
- **Antigravity 插件安装路径**：`C:\Users\Youko\.gemini\config\plugins\jiqicat-standby`
- **目标平台**：Windows + Google Antigravity App（`hub-2.41.1+`）

---

## 1. 目标与核心体验

基于用户提供的 1080p 原片 `antigravity_gemini_cats_loop.mp4`，打造一款原生 Antigravity App 插件：

1. **自动触发条件**：当 Antigravity 的**任意对话正在干活**，且系统**鼠标与键盘已超过 5 分钟（300 秒，可配置）未触发**时，屏幕自动弹出 1:1 复刻视频风格的「极其猫小队」全屏待机动画。
2. **完工保留提示**：全屏待机显示期间，若所有 Antigravity 对话均已完成工作变为空闲，全屏页面自动无缝切换为醒目的 **「🎉 干完活啦 · READY」** 完工庆祝态，并保留全屏显示，直到用户动一下鼠标或按下任意按键才退出。
3. **秒级唤醒退出**：用户只要移动鼠标或按下任意按键（含 `Esc`），全屏动画立即关闭，回到工作界面，不干扰日常浏览器标签页与窗口。
4. **对话框极其猫台词（混合双模式）**：
   - **混合模式（默认）**：进入全屏待机且有对话干活时，Sidecar 每隔 60 秒（可调）通过 Antigravity 官方 `agentapi` 复用**单个后台会话**（固定 `flash_lite` 极速低耗模型，并由插件 Hook 自动归档隐藏），结合脱敏后的当前活跃任务上下文（工作区名 + 最近工具动作）批量生成 4 只猫人设实况吐槽/播报，轮播间隙自然穿插预设台本。
   - **纯预设台本模式**：零额度消耗，内置多套风格台本并支持 `{{workspace}}`、`{{tool}}`、`{{activeCount}}`、`{{elapsed}}` 动态变量替换，可在控制面板自由编辑/保存。
   - **纯 AI 实时模式**：优先播报 Antigravity 实时生成的实况自言自语，首轮生成前或异常时自动平滑降级到台本兜底。
5. **App 内置控制面板（Sidecar AUX_PANE）**：在 Antigravity 侧边栏直接提供可视化面板，支持总开关、空闲时间调节（含 5s/10s 快速测试档位）、台词模式切换、「立即全屏预览」、实时活跃对话监控、台本在线编辑与状态重置。

---

## 2. 系统架构与组件划分

```text
jiqicat-standby/
├── plugin.json                     # Antigravity 插件清单
├── hooks.json                      # 生命周期 Hook（SessionStart/PreInvocation/PreToolUse/PostToolUse/Stop）
├── assets/
│   └── logo.png                    # 插件方形高对比度图标（>=128x128）
├── hooks/
│   └── report-activity.js          # 轻量非阻塞状态上报器（<30ms，永远 fail-open）
├── skills/
│   └── jiqicat-standby/
│       └── SKILL.md                # 支持在对话里直接让 Agent 修改台本、调阈值或触发预览
└── sidecars/
    └── standby-daemon/
        ├── sidecar.json            # 常驻 Sidecar 配置 + AUX_PANE Web UI 声明
        ├── server.js               # 主入口：HTTP/SSE 服务 + 状态机 + 窗口调度 + AI 引擎
        ├── lib/
        │   ├── state-machine.js    # 纯函数待机状态机（IDLE / STANDBY_WORKING / STANDBY_DONE）
        │   ├── activity-store.js   # 多对话活跃追踪（含内部台词会话过滤 + 超时回收）
        │   ├── idle-monitor.js     # Windows 原生 Win32 GetLastInputInfo 轮询器
        │   ├── window-manager.js   # 独立隔离 Edge Kiosk 全屏窗口启动与精准关闭
        │   ├── speech-engine.js    # 混合双模式台词引擎（agentapi flash_lite + 台本模板渲染）
        │   └── config-store.js     # 持久化配置与用户自定义台本存储
        ├── scripts/
        │   └── default-scripts.json # 4 只极其猫预设台本库（含工作态与完工态）
        └── web/
            ├── standby.html        # 1:1 复刻原视频的全屏待机动画前端
            ├── control.html        # Antigravity 侧边栏控制面板前端
            └── assets/             # 从 1080p 原视频多帧对齐中值提取的高清猫猫立绘与圆形小头像
```

---

## 3. 核心数据流与状态机

### 3.1 活跃对话追踪与自触发隔离
- Antigravity 任意对话触发 `PreInvocation` / `PreToolUse` / `PostToolUse` 时，`hooks/report-activity.js` 读取 `stdin` 的 camelCase JSON 负载，做三件事：
  1. 检查该 `conversationId` 是否为 `jiqicat-standby` 的内部 AI 台词会话（通过比对 `${PLUGIN_DATA}/chatter_session.json` 中的 `chatterConversationId` 或检测 `[JIQICAT_CHATTER_INTERNAL]` 标记）。若命中，**立即忽略活跃状态上报**，并在未归档时通过 `ConversationService/UpdateConversation` 自动设置 `archived: true`，防止污染侧边栏列表或造成自触发死循环。
  2. 对普通用户对话，仅提取脱敏摘要：`conversationId`、`modelName`、`workspaceName`（仅目录名，不含敏感路径与代码内容）、`toolName`、精简 `taskSummary`（<= 48 字符）、`event`、`timestamp`，原子写入 `${PLUGIN_DATA}/activity_events.json` 并尝试快速通知 Sidecar 本地端口。
  3. 无论本地服务是否运行，Hook 永远以退出码 `0` 输出 `{}`，绝不阻塞 Antigravity 主循环。
- 收到 `Stop` 事件时将对应 `conversationId` 标记为 `idle`。若极端情况下进程崩溃未触发 `Stop`，超过 `staleTimeoutMs`（默认 15 分钟）无任何新 Hook 或 `transcript.jsonl` 更新则自动降级回收，且面板支持一键手动重置。

### 3.2 待机状态机 (`lib/state-machine.js`)
输入：`{ enabled, activeWorkCount, idleMs, idleThresholdMs, mode, nowMs, cooldownUntilMs, manualPreview }`
状态：`IDLE` | `STANDBY_WORKING` | `STANDBY_DONE`

转换规则：
1. 若 `!enabled` 且 `!manualPreview` → 始终为 `IDLE`。
2. `manualPreview === true` → 立即进入 `STANDBY_WORKING`（或当前无活跃任务时也可强制预览工作动画，支持在页面按 `Esc`/动鼠标退出预览）。
3. `IDLE` → 当 `activeWorkCount > 0` 且 `idleMs >= idleThresholdMs` 且 `nowMs >= cooldownUntilMs` → 切换为 `STANDBY_WORKING`。
4. `STANDBY_WORKING` → 若 `idleMs < wakeupThresholdMs`（默认 1200ms，且非刚启动的 1.5s 保护窗）→ 切换为 `IDLE`，并设短暂冷却 `cooldownUntilMs = nowMs + 3000`。
5. `STANDBY_WORKING` → 若 `activeWorkCount === 0`（且非手动预览）→ 切换为 `STANDBY_DONE`（保持全屏，展示完工庆祝状态）。
6. `STANDBY_DONE` → 若 `activeWorkCount > 0` → 切回 `STANDBY_WORKING`；若 `idleMs < wakeupThresholdMs` → 切换为 `IDLE` 并关闭全屏窗口。

### 3.3 键鼠空闲检测 (`lib/idle-monitor.js`)
- 派生一个长驻轻量的 PowerShell 进程（编译一次内联 Win32 P/Invoke `user32.dll!GetLastInputInfo` + `kernel32.dll!GetTickCount64`），每 350ms 输出一行当前系统空闲毫秒数到 stdout。
- 优势：单次进程启动开销（无需每秒反复启动 PowerShell）、极低 CPU/内存占用、零键盘钩子、完全合规无隐私采集。

### 3.4 全屏窗口调度 (`lib/window-manager.js`)
- 进入 `STANDBY_WORKING` / `STANDBY_DONE` 时，调用：
  ```text
  msedge.exe --kiosk http://127.0.0.1:<port>/standby.html?token=<tok>&mode=fullscreen
             --edge-kiosk-type=fullscreen
             --no-first-run --disable-session-crashed-bubble --autoplay-policy=no-user-gesture-required
             --user-data-dir=<PLUGIN_DATA>/edge-kiosk-profile
  ```
- 使用独立 `--user-data-dir` 与追踪子进程 PID（及对应 profile 进程精准清理），确保：
  - 绝不影响用户日常打开的任何 Edge 窗口；
  - 收到唤醒信号或手动退出时，100ms 内干净关闭全屏窗口；
  - 若用户在全屏窗口内直接按 `Esc` / 点击退出 / 移动鼠标，前端也会立刻调用 `POST /api/dismiss` 双重保障瞬时关闭。

### 3.5 AI 实时台词引擎 (`lib/speech-engine.js`)
- 仅在处于 `STANDBY_WORKING` 且 `speechMode` 为 `hybrid` 或 `ai` 且距离上次生成 ≥ `aiIntervalSec`（默认 60s）时触发。
- 通过 `process.env.ANTIGRAVITY_AGENTAPI_EXE`（若不存在则回退 `agentapi`）：
  - 首次调用 `new-conversation --model=flash_lite --title="[极其猫待机台词引擎]"` 并持久化 `chatterConversationId`；
  - 后续复用 `send-message --as-user --model=flash_lite <chatterConversationId> <prompt>`；
  - Prompt 以 `[JIQICAT_CHATTER_INTERNAL]` 开头，提供当前活跃工作区名、工具类别与四猫性格设定，要求**严禁调用工具**，直接输出严格 JSON：`{"carbon":["..."],"argon":["..."],"hydrogen":["..."],"neon":["..."]}`。
- 监听对应 `transcript.jsonl` 提取最新助手回复中的 JSON 写入台词缓冲池，同时通过 SSE 推送给全屏前端实时生效；若超时（25s）、`agentapi` 不可用或解析失败，自动回落至预设台本库，并在控制面板显示最近一次生成状态与错误信息。

---

## 4. 视觉还原规格（1:1 复刻原视频）

严格对照 1080p 原视频 4 个角色卡设计：

| 角色 | 编号 | 标题 & 称号 | 主题色 | 默认模型胶囊 | 标签 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Gemini 4 Carbon** | `06 C` | 碳碳猫 · 暗夜架构师 | `#a855f7 → #ec4899` | `Gemini 4 Carbon • High` | `#异色瞳·粉金` `#虹彩挑染长发` `#Antigravity架构担当` |
| **Gemini 4 Argon** | `18 Ar` | 氩氩猫 · 赛博排障官 | `#818cf8 → #38bdf8` | `Gemini 4 Argon • Medium` | `#赛博紫护目镜` `#双丸子头星卡` `#Bug零容忍` |
| **Gemini 4 Hydrogen** | `01 H` | 氢氢猫 · 轻盈极速喵 | `#38bdf8 → #34d399` | `Gemini 4 Hydrogen • Fast` | `#反转异色瞳·金粉` `#蓬松彩虹渐变发` `#超低延迟极速输出` |
| **Gemini 4 Neon** | `10 Ne` | 氖氖猫 · 霓虹全能王 | `#60a5fa → #f472b6` | `Gemini 4 Neon • Orchestrator` | `#电光钴蓝双发髻` `#四芒星发卡` `#全能主力推进中` |

- **顶部栏**：`ANTIGRAVITY` 呼吸绿点胶囊、`正在干活中 · WORKING` 实时跳动音柱（完工态变为绿色 `已完工 · READY`）、中央四猫切换胶囊（带发光激活态）、右侧 `VIBE CODING · 请勿打扰` 与元素符号倒计时圆环。
- **中央卡片轮播**：每 6 秒丝滑横滑切换，左右隐约透出邻卡边缘；内含动态闪烁四角星背景粒子、悬浮呼吸极其猫高清立绘、带真实项目名与打字机光标的对话框、流光进度条。
- **底部跑马灯**：霓虹渐变分隔线 + 无限无缝滚动文案与圆形迷你猫猫头像。

---

## 5. 验证策略

1. **自动化单元测试**（`node --test`）：覆盖状态机全路径（空闲触发、工作态→完工态保留、键鼠唤醒防抖、冷却期、手动预览）、活跃会话追踪（多会话并发、内部台词会话排除、超时自动回收）、台本模板渲染与 AI JSON 解析容错。
2. **联调实测**：启动 Sidecar、模拟 Hook 上报与 `idleMs` 触发，验证 HTTP/SSE 接口、Edge 无边框全屏弹出与唤醒关闭流程、以及插件目录清单加载校验。
3. **视觉保真检查**：截取 `/standby.html`（工作态与完工态）与 `/control.html` 实际渲染画面，与原视频逐帧对比确认细节无偏差。
