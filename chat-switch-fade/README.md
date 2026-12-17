# Hermes Chat Switch Fade

Hermes 桌面端（Electron）单文件插件：**切换对话时给对话区的出场加一个淡入过渡**，不再硬切。时长、位移、缓动在设置页里可调。

不改 Hermes 核心代码；禁用插件即完全恢复原状（注入的 `<style>` 由插件生命周期清理）。

## 当前功能

| 功能 | 行为 |
|---|---|
| 切换对话淡入 | 侧栏点另一个对话（或任何触发会话切换的入口）时：核心在「新转录落位 + 恢复滚动位置」期间给聊天面根节点打 `data-session-switching`，插件让对话滚动区在这段时间保持**空白**（`opacity: 0`，可带起始位移），标记撤掉时淡入（`opacity 0 → 1`，可带位移回正）。原实现（Portal）只是这段窗口 `visibility: hidden`，撤掉时新转录直接跳出。跟随 `prefers-reduced-motion: reduce` 关闭过渡（仍保持切时不露跳位）。 |
| 新对话不参与淡入 | 点「新对话」时核心也会打 `data-session-switching`（清空旧会话那一帧，路由 `/` 还没提交），但那是一个没有转录可淡入的草稿：插件给该聊天面打 `data-csf-skip`，隐藏与淡入规则都跳过它，切过去保持原生瞬时。标记撤掉或路由不再是草稿时撤掉该标记。若标记是在旧会话路由上打上的（上一次切换还没撤就又点了新对话），标记未撤期间每帧复查路由直到补打；草稿面同时用 `visibility: visible` 让核心 Portal 遮罩也跳过它。 |

### 设置（Settings ▸ Plugins ▸ Chat switch fade）

按配置（profile）存 `ctx.storage`，保存即写入运行中的 `<style>`，不用重载；恢复默认可随时退回。

| 参数 | 默认 | 范围 | 说明 |
|---|---|---|---|
| 淡入时长 `durationMs` | 180 ms | 0–1000 | **0 = 关闭淡入**，不注入任何规则，退回原生直接切换 |
| 起始位移 `translatePx` | 6 px | −24–24 | 正数从下方上浮，负数从上方下沉；**0 = 只淡入不动** |
| 缓动 `easing` | `ease` | `ease` / `ease-out` / `linear` | 淡入从 0 到 1 的速度曲线；ease-out 起手最快，linear 匀速 |

- 非法值读写两端都夹到范围内（空串 / 乱填不落盘为 0，回退默认值）；缓动不在三项里一律回退 `ease`。
- 系统开启「减少动效」时始终不加过渡，不受以上设置影响。
- 设置页编辑的是本地草稿，点「保存」才写；不按字符实时改样式。

### 实现要点

- 钩子是核心明确支持的：`components/assistant-ui/thread/session-switching.ts` 开头即写
  `data-session-switching — the supported hook for styling a chat switch`，并说明
  「Theme CSS may target the attribute (hide the transcript while it is set, fade it in when it goes)」。
  标记挂在每个 `[data-chat-surface]` 根节点（主对话与每个分屏各一个），
  由加载阶段与滚动落位阶段共同持有，最后一个释放者才 remove；单次持有上限 500ms（安全定时器）。
- `buildCss(prefs)` 生成的规则（默认值）：

  ```css
  [data-chat-surface] [data-slot='aui_thread-viewport']:not([data-hud-shell] *) {
    transition: opacity 180ms ease, translate 180ms ease;
  }
  [data-chat-surface][data-session-switching] [data-slot='aui_thread-viewport']:not([data-hud-shell] *) {
    transition: none;
    opacity: 0;
    translate: 0 6px;
  }
  @media (prefers-reduced-motion: reduce) { /* 基础规则 transition: none */ }
  ```

  `translatePx = 0` 时不输出 `translate` 声明、过渡只列 `opacity`；`durationMs = 0` 时整个 `<style>` 内容为空。
- **新对话草稿不淡入**：点「新对话」时 `startFreshSessionDraft` 先清空 `activeSessionId`/`messages`（同一批紧急更新），`navigate('/')` 走 `startTransition`，
  于是有一帧是「路由还是旧会话 + 无 runtime + 消息为空」→ 核心 `isRouteSessionMismatch` 为 true → 打上 `data-session-switching`。
  但 HashRouter 已先把 `location.hash` 写成 `#/`，插件用 `MutationObserver`（`attributeFilter: ['data-session-switching']`，
  回调是同一 commit 的微任务，落在这一帧绘制前）读路由是 `/` 就给聊天面打 `data-csf-skip`，隐藏规则带 `:not([data-csf-skip])` 跳过它（不隐藏则 `opacity` 不变，淡入也不会发生）；
  标记撤掉或路由不再是草稿时移除该标记。
  **标记早于路由时补判**：`history.pushState` 不派发事件，若标记是在旧会话路由上挂的（上一次切换未撤时点新对话），
  `MutationObserver` 只在挂标记那一帧判路由会漏掉；标记存在期间每帧用 rAF 复查，路由变为 `/` 就补打 `data-csf-skip`，
  没有标记时自动停（核心单次持有上限 500ms，循环很短）。
  草稿面再加一条 `[data-chat-surface][data-session-switching][data-csf-skip] { visibility: visible }`，让核心 Portal 的 `visibility: hidden` 遮罩也跳过草稿。
- **切中态 `transition: none` 是关键**：切换落位通常只有几帧（30–80ms），若隐藏也走过渡，
  淡出根本来不及归零，撤标记后 `opacity` 从 0.7 之类的位置弹回，淡入几乎看不见。
  关掉切中过渡 = 隐藏瞬时（与原生一致），撤标记那一帧起从 0 开始完整淡入，与持有时间无关。
- **不需要压过核心的 `visibility: hidden`**：Portal 的遮罩规则
  （`components/assistant-ui/thread/redesign.css`，`:root[data-shell='portal'] [data-chat-surface][data-session-switching] [data-slot='aui_thread-viewport']:not([data-hud-shell] *)`）
  只设 `visibility`，撤标记时它立刻翻回 `visible`，而 `opacity` 此刻仍是 0，于是淡入从一个空白列开始。
  整条规则没有 `!important`、不依赖特异性高低。
- 只动转录滚动区：核心的等待加载符是它的兄弟节点，淡入期间照常可见。
- 经典壳（无 `data-shell='portal'`）同样会收到 `data-session-switching`（核心无壳别门控），
  所以经典壳下也生效（原本经典壳切换时连遮罩都没有）。
- 只注入一条 `<style id="chat-switch-fade-css">`，重复 `register()` 复用同一元素；`onDispose` 取消订阅并移除。

## 已知边界

- 只有「新对话淡入」；**没有交叉淡出**（旧对话淡出同时新对话淡入）—— 那要保留旧转录 DOM，
  是核心改动（`thread/list.tsx`），不是插件能做的。
- 不是逐条消息错峰入场，整个转录区作为一块淡入。
- 过渡施加在滚动容器本身（`translate` 只在过渡期内存在），极端长转录下的流畅度未在真机实测。
- 只改 `prefers-reduced-motion` 走到时无过渡；若系统开了减少动效，看到的就是原生的硬切（含遮罩）。

## 安装

```bash
hermes plugins install chengyimingvb/HermesPlugins/chat-switch-fade
```

开发期直接同步到本机桌面端根（`desktop-plugins/` 根目录有 fs watch，保存即重载，无需 Reload/重启）：

```bash
cd D:/GitTools/HermesPlugins
node tools/sync-desktop-plugins.mjs chat-switch-fade --home "C:/Users/as850/AppData/Local/hermes"
```

## 验证

```bash
node tools/test-plugins.mjs chat-switch-fade
```

无头能证的：静态检查 + 规则契约（选择器指向对话滚动区、排除 HUD、切中态瞬时隐藏、撤标记后过渡、
reduced-motion、无 `!important`、单元素复用与 dispose 移除）+ 偏好链路（clamp / 回退 / 保存落库并
实时重写 `<style>` / duration 0 清空 / offset 0 纯淡入 / 负位移 / 缓动生效 / 设置页与 i18n 注册）。
真机那一半（打包版不开 CDP、纯 CSS 也没有 `desktop.log` 行）只能在 true Chromium 里按
`inspecting-hermes-desktop-dom` 的 CSS 规则验证法复现节点读数，切换到新对话的**观感**由用户在 app 里自看。

## 兼容性

Hermes 0.22.7+ 桌面端（打包版）。Portal 与经典壳都生效；HUD 悬浮条不生效。
