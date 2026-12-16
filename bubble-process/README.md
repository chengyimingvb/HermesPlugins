# Hermes Bubble Process

Hermes 桌面端（Electron）单文件插件：把**运行中**那一轮的执行过程收进助手气泡下方的一条状态行（方块 + 最新文案 + 秒数），并隐藏本轮的工具行与核心自带的气泡下状态行。

不改 Hermes 核心代码；不动 composer；禁用插件即完全恢复原状（样式、节点、标记全部由插件生命周期清理）。

## 效果

| 元素 | 行为 |
|---|---|
| 气泡下方一条状态行 | 方块 / 弧线加载符 + 最新文案 + 本轮秒数，挂在当前聚焦会话最后一轮的助手气泡内容底部；回合真正结束（静默超过 `settleMs`）后收起 |
| 外观 | 跟随核心 scaffold 行：字号 / 行高 / 颜色读 `--conversation-tool-font-size` / `--conversation-line-height` / `--conversation-scaffold-text`，带 `data-conversation-scaffold`（悬停提亮）；新版 Portal 界面下与核心等待行一致——弧线加载符（`PortalStatusGlyph` 同款 SVG，走 `--portal-motion-spin`）、`--portal-text-primary` 全墨 + `--portal-text-quiet-opacity` 静默透明度、1rem 图标格、`--portal-type-meta-size` 品牌色计时、段落间距与工具卡对齐 |
| 持续显示 | 整轮挂载，不因重渲染消失：React 卸掉行节点或挂上新的助手内容块时，`MutationObserver` 在**同一微任务**（绘制前）立即重贴；线程/气泡短暂缺失时不删行，只在回合真正结束时移除；审批 / clarify / 密钥 / sudo / vault 验证这类等待用户的请求会保持亮行并显示「等待…」，直到有真实活动再按静默规则收起 |
| 文案 | 具体到目标：`编辑 plugin.js` / `读取 a.md` / `执行命令 · git status -sb` / `搜索代码 · bubble-process` / `查阅资料 · 关键词` / `准备 terminal` / `生成回复` / `整理上下文` / `等待你的回复` …（命令、查询、预览截到一行，过长用 … 截断） |
| 步骤与耗时 | 本轮工具调用计数 `第 N 步`；有工具在跑时另有 `本步 12s`，末尾是本轮总计时 `45s`（等宽数字，秒数对读屏隐藏） |
| 工具进度 | 工具的 `tool.progress` 事件显示消息 + 百分比（如 `下载中 30%`），工具完成即清空 |
| 运行中的工具行 | 仅在**本轮**（`data-bp-live` 的 turn-pair）内隐藏；历史折叠与手动展开照常 |
| 运行中的思考行 | 本轮内隐藏核心 `aui_thinking-disclosure` / `aui_thinking-snippet`（「思考了 1 秒」等），由插件行承担「思考中」 |
| 核心气泡下状态行 | 本轮内隐藏（`aui_turn-activity` 与等待首字的 `aui_response-loading`），避免两条行同时 narrate 同一次等待 |
| 回合结束后 | 插件行消失；核心折成的 `Worked for Xs` / `工作了 Xs` 行保留时间显示但变为只读——去掉展开箭头、不可点击也不可键盘展开，中间过程（工具行 / 思考 / 步间叙述）始终收起；此前打开过的折叠会被自动收回；收尾卡、审批卡不受影响 |
| 挂载位置 | 优先挂到本轮**最新一块有可见内容**的 `aui_assistant-message-content` 末尾（文字或卡片）；没有可见内容时才落到最新 assistant 消息/该 turn-pair 末尾。这样不会再挂进只有隐藏工具行的空尾气泡，跑到气泡下方时不会隔着上一条消息的 `aui_msg-footer`（30px）+ 消息间距 |
| 焦点切换 | 只认聚焦会话的**富状态行**：切到别的聊天立刻收起；但任何**正在跑的可见分屏/会话**（`data-message-streaming="true"` / 活动行 / 加载行）也各自收起为一条并隐藏其工具行、思考行——这些分屏的文案/步数/进度/计时从它自己的 DOM 读（`data-tool-summary`、`tool-title`、`tool-row`、`tool-progress`） |
| 与正文的间距 | 设置项「与正文的间距（px）」，默认 `12`，范围 `0–48`；写进行 `margin-top`，覆盖 Portal 默认 `--paragraph-gap` 规则 |
| 行高度 | 设置项「行高度（px）」，默认 `24`，范围 `16–64`；写进行 `min-height`（文字行高仍跟随核心 `--conversation-line-height`） |
| 生效方式 | 保存后立即重写注入的 `<style>`，无需重启；只改本插件行，不动气泡本身 |

## 安装

**A. 从 GitHub 装**

```bash
hermes plugins install chengyimingvb/HermesPlugins/bubble-process
```

**B. 手动拷贝**

```bash
mkdir -p "%LOCALAPPDATA%\hermes\desktop-plugins\bubble-process"
copy desktop\plugin.js "%LOCALAPPDATA%\hermes\desktop-plugins\bubble-process\plugin.js"
```

**C. 开发同步（改完仓库即生效）**

```bash
cd D:\GitWork\HermesPlugins
node tools/sync-desktop-plugins.mjs bubble-process
```

## 设置

**Settings ▸ Plugins ▸ Bubble process**（`ctx.registerSettingsPage` + `ctx.storage`，按 profile 保存，保存后立即生效）：

| 参数 | 默认 | 作用 |
|---|---|---|
| 隐藏运行中的工具行 | 开 | 只在本轮 turn-pair 内隐藏 `tool-block` |
| 隐藏核心的气泡下状态行 | 开 | 只在本轮内隐藏核心 `aui_turn-activity` / `aui_response-loading` |
| 行高度（px） | 24 | 范围 16–64；行 `min-height` |
| 与正文的间距（px） | 12 | 范围 0–48；行 `margin-top` |
| 回合结束后收起延迟 | 3000 ms | 范围 500–20000；全部静默超过它才收起插件行 |

读走一套强制转换（非布尔不当真、数字解析不出用默认、越界夹到边界），写在入口再夹一次；设置页用本地草稿，点保存才落盘。

## 实现要点

- **挂载点**：插件自己 `document.createElement` 的行节点，挂到聚焦会话最新 `aui_turn-pair` 内**最新一块有可见内容的** `aui_assistant-message-content` 末尾（`contentHasVisible` 跳过隐藏的工具/思考/状态子节点；空尾气泡不算），没有可见内容时才落到最后一个 content 或 turn-pair 末尾。实测：每次工具调用后核心会新建一个只有工具行的空尾气泡，锚在那里会让行离上一条气泡隔着一个 30px 的 `aui_msg-footer` + 消息间距；锚到上一条真实文字气泡后行就在文字下面。
- **只藏本轮**：给最新 turn-pair 打 `data-bp-live`，CSS 写成 `[data-bp-live] [data-slot="tool-block"]{display:none!important}` 这类后代选择器；历史回合与其它聊天完全不受影响。
- **React 重排兜底**：`MutationObserver`（`childList`+`subtree`）看到转录变动时——行节点被卸掉或挂上新的 `aui_turn-pair` / `aui_assistant-message-content`——立即 `paint()`（同一微任务、绘制前重贴）；其余变动 200ms 防抖重贴；线程一瞬不可见时不删行；行自身文字/秒数变化产生的 mutation 被忽略，不会自激。
- **等待用户也不消失**：`approval.request` / `clarify.request` / `connection.request` / `secret.request` / `sudo.request` / `vault.*.request` 记入 `waitingBySession`，`focusedLive()` 保持为真，直到下一次真实活动（tool / message / thinking）才清除；`request.cancel` / `approval.settled` / `clarify.settled` / `vault.*.expire` 与 `message.complete` 也会清掉该会话的等待标记并清掉等待文案（被取消或另一端已处理的等待不会把行挂到下一回合）；这段时间文案显示「等待你的回复 / 等待确认权限 / 等待批准 …」。
- **计数按会话对账**：无 `session_id` 的流事件（核心按 `message.start` 把它钉在发起回合的会话上）用同一个钉住键记账，中途切会话后迟到的 complete 仍扣回原会话，不会把旧会话的计数留成 1；`message.complete` 时按核心同一套「回合已结束」语义清掉该会话的在途工具计数与等待标记（丢失的 `tool.complete` 不会把闩永久钉住）；收尾时只清聚焦会话自己的计数（无聚焦会话时不清任何会话），不动其它会话。
- **样式放在注入的 `<style>` 里**（不写内联样式），所以核心的 `data-conversation-scaffold` 淡入淡出/悬停提亮、新版 Portal 的 token 与字号缩放都能沿用；节点上只留 `data-bubble-process-line` / `data-conversation-scaffold` / `role=status` / `aria-live`。
- **无轮询**：回合闩沿用 deadline timer（`armClose`/`close`），行挂载时每秒一次 tick 只改文字；文案来自 `ctx.onEvent` 的 `tool.start` / `tool.complete` / `tool.generating` / `tool.progress` / `message.delta` / `thinking.delta` / `status.update` / `message.complete` 与等待类 `*.request`，丢弃 `replayed`；`tool.start` 记步数、启动 `本步` 计时，`tool.progress` 写进度（`percent` 或 `progress/total` 换算），`tool.complete` 清掉本步计时与进度。
- **只认聚焦会话的富状态**：富文案（工具命令、`tool.progress` 百分比、`tool.generating`、等待请求）来自网关事件，只喂聚焦会话；`focusedThread()` 用 `focusedStoredSessionId` 匹配 `[data-session-anchor="session-tile:<stored>"]`，否则落到 `workspace`，再退回旧的非 `data-chat-unfocused` 遍历。
- **所有在跑的可见分屏**：其它可见 `thread` 用自身 DOM 判断在跑（`[data-message-streaming="true"]`、非 `sr-only` 的 `aui_turn-activity`、`aui_response-loading`、`tool-progress`），自己挂一条行、打 `data-bp-live`、隐藏其过程行；文案/步数/进度/计时从该分屏的 DOM 读取（`data-tool-summary`、`data-slot="tool-title"`、`data-tool-row` 数、`tool-progress`），停跑后同样按 `settleMs` 收回。聚焦会话的主状态行与其它分屏的标记互不清除（`markLive`/`clearLive` 只管聚焦那一个 pair）。
- **结束回合只留时间行**：核心的 `aui_turn-work-summary`（`Worked for Xs`）不再隐藏——时间读数保留，但注入 `<style>` 给它 `pointer-events: none` 并藏掉 toggle 的箭头格（`> span:last-child`）；`document` 捕获期监听吞掉对 toggle 的真实 click / 键盘激活（只放行 `isTrusted === false` 的程序化 click）。`paint()` 与 `register()` 末尾调用 `collapseOpenWorkFolds()` 把 `aria-expanded="true"` 的折叠 toggle 点回关闭（应对 localStorage 里残留的 `turn-work:*` 展开态，`data-bp-fold-closed` 防连点），否则过程行会外露且没有可见入口收回。核心的折叠态本就不挂载过程节点（`turn-work-fold.tsx` 的 `useWorkFolded` 分支直接 `return null`），所以隐藏的是展开入口而非收起行本身。
- **计时**：从本轮第一次 live 起算，`aria-hidden` 的秒数 span 不喂给读屏；根节点 `role="status"` + `aria-live="polite"`，`aria-label` 跟随文案。
- **样式清理**：`<style>` 元素 id `bubble-process-css`（每次 `register()` 重写 `textContent`，热重载即新规则），`ctx.onDispose` 时移除样式、行节点与所有 `data-bp-live` 标记。

## 已知边界

- 只影响桌面端；CLI / 消息平台不受影响。
- 纯前端 DOM 触达：`hermes plugins validate ./bubble-process` 会带 `app DOM reach` / `app markup selector` 复核提示，自装可用，走官方 catalog 前需要 SDK 正路。
- 行节点由插件自己维护，React 极端重排后可能短暂消失，靠 MutationObserver 重贴。
- 隐藏是视觉层（`display:none`），DOM 仍渲染；要从渲染层去掉需改核心 `message-parts.tsx`。

## 兼容性

- Hermes 0.22.7+ 桌面端。
- SDK 面：`atom` / `useValue` / `host.state` / `ctx.registerSettingsPage` / `ctx.onEvent` / `ctx.setTimeout` / `ctx.onDispose`。
