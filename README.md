# 极其猫待机屏保 (`jiqicat-standby`)

一款为 **Google Antigravity App（Windows）** 开发的原生待机屏保插件：

当 Antigravity 的**任意对话正在干活**，且系统**鼠标与键盘超过 5 分钟（可自定义）无操作**时，自动全屏弹出 Gemini 4「极其猫小队」（碳碳猫 Carbon / 氩氩猫 Argon / 氢氢猫 Hydrogen / 氖氖猫 Neon）赛博动态待机动画；对话框里的极其猫既可以让 **Antigravity 实时生成实况吐槽/自言自语**，也可以播放**事先写好的多套台本**；所有对话干完活后自动切换为 **「🎉 已干完活 · READY」** 完工庆祝态，轻动键鼠或按 `Esc` 立即返回工作界面！

---

## 效果预览

### 1. 全屏待机 · 干活态（WORKING）
![干活态全屏待机预览](docs/preview-working.png)

### 2. 全屏待机 · 抓包锐评（Bilibili / Niconico SC 滚动弹幕）
![抓包锐评 SC 滚动弹幕预览](docs/preview-sc-danmaku.png)

### 3. 全屏待机 · 全部完工庆祝态（READY）
![完工态全屏待机预览](docs/preview-done.png)

### 4. Antigravity 侧边栏控制面板（Sidecar AUX_PANE）
![侧边栏控制面板预览](docs/preview-control.png)

---

## 核心特性

- **任意对话活跃双保险监测**：同时结合 Antigravity 全局生命周期 `hooks.json`（`SessionStart` / `PreInvocation` / `PreToolUse` / `PostToolUse` / `Stop`）与轻量 `transcript.jsonl` 尾部状态扫描，自动识别活跃工作区、模型与工具动作，同时过滤等待人类输入的 `ask_question` 和插件自身后台台词会话（杜绝自触发死循环）。
- **Windows 原生键鼠空闲检测**：通过 Win32 `GetLastInputInfo` 轻量轮询系统空闲毫秒数（不安装全局键盘钩子、不记录任何键鼠内容）。
- **无边框全屏展示 & 柔和进出过渡**：使用独立隔离 `--user-data-dir` 的 Microsoft Edge Kiosk 模式渲染 60fps 全屏动画，绝不碰日常浏览器标签页；切入采用 `0.9s` 柔光景深展开动画，碰触键鼠唤醒后先柔和缓冲并播放 `520ms` 渐隐微缩过渡再关闭窗口，告别生硬闪退。
- **雷霆语录一键截屏（默认 `F9`）+ `Space` 定格 + Bilibili/Niconico 风格 SC 滚动弹幕抓包锐评**：看到极其猫说出爆笑雷霆语录时，按 **`F9`**（面板可改 `F8`/`F10`/`S`/`PrintScreen`）不会触发退出，而是自动无痕截取高清 PNG 存至 `Pictures\Antigravity-Jiqicat-Quotes\`、**自动复制到剪贴板**；同时**极其猫小队会立刻发现你偷拍了**——屏幕上下多弹道立刻刷出 **B 站风格 SC 醒目留言滚动弹幕卡（被拍猫猫自带红金 `SC ¥1000` 急眼回应！）+ Niconico 风粗体描边吐槽弹幕**，混合/AI 模式下几秒后还会空降第二波 **`✨ AI SC`** 专属毒舌锐评弹幕并存档到收藏夹；按 **`Space`** 可一键定格轮播与弹幕！
- **完工自动保留提示**：挂机离开期间若所有 Antigravity 对话干完活，自动切为翠绿流金「🎉 已干完活 · READY」庆祝画面并保持全屏，走回工位一眼就知道已完工（也可在面板开启完工自动关闭）。
- **可选「无任务纯屏保模式」开关**：控制面板内置 **「🐾 没干活时也让猫猫顶屏幕上」** 开关——关闭时仅在有 Antigravity 干活时弹出；开启后即便当前无任务，键鼠空闲到时间猫猫也会上屏值班闲聊，一旦有新对话开工自动无缝切入干活态。
- **对话框极其猫台词 · 混合双模式**：
  - **混合双模式（默认）**：每 60 秒（可调）通过官方 `agentapi` 复用单个已归档后台会话（默认 `flash_lite` 极速低耗模型），结合当前真实项目名和工具动作现编 4 只猫的实况台词，与预设台本交替轮播；
  - **纯预设台本模式**：零模型额度消耗，内置 3 套主题包（经典极其猫 / 安心摸鱼吐槽 / 极简赛博工程），支持 `{{workspace}}`、`{{tool}}`、`{{activeCount}}`、`{{elapsed}}` 动态变量与在线 JSON 编辑；
  - **纯 AI 实时模式**：优先播报实时生成的猫猫自言自语，超时或异常自动平滑降级到预设台本兜底。

---

## 安装方式（Windows + Antigravity App）

### 环境要求
- Windows 10 / 11
- [Google Antigravity App](https://antigravity.google/)
- Node.js 18+（已配置在 `PATH`）
- Microsoft Edge（Windows 自带）或 Google Chrome

### 方式一：通过 `agy` CLI 或直接让 Antigravity 安装

将本仓库地址发给 Antigravity，或在终端运行：

```powershell
agy plugin install https://github.com/YoukoSaint/jiqicat-standby
```

### 方式二：克隆仓库并一键部署

```powershell
git clone https://github.com/YoukoSaint/jiqicat-standby.git
cd jiqicat-standby
powershell -ExecutionPolicy Bypass -File .\scripts\deploy-plugin.ps1
```

部署完成后插件位于 `%USERPROFILE%\.gemini\config\plugins\jiqicat-standby`，在 Antigravity 侧边栏打开 **「极其猫待机屏保」** 控制面板即可：
- 点击 **「🎬 立即全屏预览（干活态）」** 或 **「🎉 预览完工态」** 立刻体验；
- 点击 **「10秒测试」** 快捷按钮测试自动空闲触发；
- 切换台词模式、编辑 JSON 台本、或在对话里直接对 Antigravity 说「帮我把极其猫待机台本改成摸鱼风」。

---

## 本地开发与测试

```powershell
# 运行全部单元与端到端测试（Node 内置 test runner，零第三方 npm 依赖）
node --test tests/*.test.js

# 修改代码后热更新到 Antigravity 插件目录并重启托管 Sidecar
powershell -ExecutionPolicy Bypass -File .\scripts\deploy-plugin.ps1 -RestartSidecar
```

详细架构与状态机设计见 [docs/design-spec.md](docs/design-spec.md)。

---

## 致谢与形象来源声明 / Credits & Artwork Notice

- 本插件中四只 Gemini 4 猫猫（Carbon / Argon / Hydrogen / Neon）的角色视觉形象截取自开源项目 **[MC-10086/antigravity-catgirl-quota-plugin](https://github.com/MC-10086/antigravity-catgirl-quota-plugin)** 及其哔哩哔哩展示视频 **【反重力Gemini猫猫多形态挂件】([https://b23.tv/EVlAxA9](https://b23.tv/EVlAxA9))**，非常感谢原作者创作出如此可爱的反重力猫猫形象！
- 本仓库代码部分采用 [MIT License](LICENSE) 开源；附带的角色立绘与头像素材版权归原作者所有，仅作开源社区二创交流展示。如原作者希望移除或替换附带素材，欢迎随时提交 Issue，我们将第一时间配合处理。
- 你也可以随时替换 `sidecars/standby-daemon/web/assets/` 中的 PNG 图片来自定义属于自己的待机立绘。
