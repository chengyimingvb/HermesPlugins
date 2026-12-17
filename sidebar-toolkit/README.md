# Hermes Sidebar Toolkit

Hermes 桌面端（Electron）单文件插件：**对话侧边栏**（Sessions 侧栏）修复与增强的集合，后续的侧栏功能都加在这个插件里。

不改 Hermes 核心代码；禁用插件即完全恢复原状（注入的 `<style>`、隐藏标记与「显示更多」行都由插件生命周期清理）。

## 当前功能

| 功能 | 行为 |
|---|---|
| Agent 卡片描边修正 | 新版（Portal）侧栏的 Agent 卡片展开时描一圈品牌色描边（核心用 SVG `.portal-agent-outline rect`，颜色 `var(--portal-text-brand)`，强调色为绿色时即绿色）。插件把核心 SVG 描边整体隐藏，改用卡片自带 1px `outline` 只在「折叠按钮报 `aria-expanded="true"`」时画品牌色 60%；因此：展开的卡片显示描边且不再闪（核心重画动画首帧 .6 的问题消失）；收起的卡片无边框；**没有项目/聊天的 Agent**（不可折叠、没有折叠按钮，核心 `open` 恒为 true 一直画 SVG 描边）也无边框 |
| 项目内旧对话折叠 | 每个 Agent 下的每个项目：按显示顺序直接显示前 **5 个**对话（可配），排在后面的全部隐藏（不看时间）。**运行中 / 当前选中 / 未发送草稿**永不隐藏，并保留自己的显示位置（所以选中前 5 个里任意一条不会让隐藏集合变化；活跃行排在 5 名之后时额外显示）。列表末尾出现 `显示更多 (N)`，点开显示全部并变成 `收起`。数量配置在 **Settings ▸ Plugins ▸ Sidebar toolkit**（按 profile 保存，保存即生效） |
| Agent 运行中流光 | Agent 下有对话正在运行时，在 Agent 卡片边缘叠加一条品牌色流光：复用核心的 `.arc-border.arc-row` 环形扫光（同关键帧、同遮罩环），按 `--portal-text-brand` 着色、按卡片圆角裁切。展开时的品牌描边保留在下方，流光叠在其上，读作同一条边框；Agent 收起时靠核心的 `data-working` 汇总，展开时由插件从子行的运行标记判定。可在 **Settings ▸ Plugins ▸ Sidebar toolkit** 关闭（默认开） |

### 实现要点

**Agent 卡片描边**（纯 CSS）

- 规则两条：

  ```css
  .portal-sidebar [data-slot='agent-heading'] .portal-agent-outline {
    display: none;
  }
  .portal-sidebar [data-slot='agent-heading'][data-outline-visible]:has(.portal-agent-collapse[aria-expanded='true']) {
    outline-color: color-mix(in srgb, var(--portal-text-brand) 60%, transparent);
  }
  ```

- 展开态不闪的原因：不再给核心的 SVG rect 抢 `opacity`。核心 `useAgentOutline` 收起时仍保留行内 `opacity: .6`；旧写法收起时用 `!important` 视觉清零，再次展开时它读 `computedOpacity` 得到 `.6` 并走 450ms 的「重画」动画（首帧 .6 → 90ms 淡到 0 → 360ms 重描），那 0.6 的首帧就是闪一下。现在核心描边整体 `display: none`，展开态用卡片自身的 `outline` 直接上色，无首帧。
- 颜色与终点一致：SVG rect 终点是 `opacity: .60` + `stroke: var(--portal-text-brand)` 1px；`color-mix(..., 60%, transparent)` 等价。
- 压过核心 `[data-outline-visible] { outline-color: transparent }`：插件选择器多出 `:has(...)` 两层类（总特异性更高），核心规则仍是 unlayered，所以不用 `!important`。
- 没有项目/聊天的 Agent：`foldable = listed || headerItems.length > 0` 为 false，不渲染 `.portal-agent-collapse` 按钮；`open` 取 `expanded[agent] ?? true` 恒为 true，挂载时核心 `settleOutline(true)` 就把 SVG 描边置 `.6` 并打上 `data-outline-visible`，永远没人隐藏它 —— 于是之前一直有边框。新规则只认 `aria-expanded=\"true\"` 的按钮，这类卡片不匹配任何品牌色规则；同时其 `data-outline-visible` 让卡片自带 `outline` 透明，结果无边框。

**Agent 运行中流光**（DOM 插节点 + 复用核心类）

- 挂点：`[data-slot='agent-heading']`（`portal-agent-groups.tsx`，`position: relative; overflow: hidden; border-radius: var(--portal-sidebar-agent-radius)`），运行中时插件 append 一个 `<span class="arc-border arc-row stk-agent-arc" data-stk-agent-arc aria-hidden="true">` 子节点；核心的 `.arc-border` 类仍在构建产物里（composer HUD 在用），直接复用其 `@keyframes arc-border`、遮罩环、`prefers-reduced-motion` 与窗口隐藏暂停，插件只覆盖颜色/圆角/线宽/z-index。
- 判定（`agentHasLiveChat`）：Agent 组内存在 `[data-working]`（核心折叠态的汇总 `data-working="true"`，或行的 `data-working`）、`[data-stk-live]`（本插件 live-turn 标记）或 `[data-slot="session-status"]` 的 `data-state` 属于运行态。展开态核心不给 heading 打 `data-working`（`useCollapsedLiveSummary` 只在收起时汇总），所以必须读子行。
- 差异写入：已有节点就不重建（节点只在缺失时创建、只在不再运行时移除一次），所以周期性巡视不会重启动画。
- 观察器过滤：`OUR_NODE_SELECTOR`（`[data-stk-more], [data-stk-agent-arc]`）把插件自己插的节点当作「自家节点」，不触发额外巡视。
- 清理：`ctx.onDispose` 移除所有 `[data-stk-agent-arc]` 节点；关掉 `agentArc` 开关时同样移除。
- 配置（`ctx.storage`，键 `prefs`）：`agentArc` 布尔、默认 `true`；读取时非布尔回落默认。

**项目内旧对话折叠**（样式 + DOM 巡视）

- 核心没有列表级插槽（侧栏只有行内装饰槽 `sessionRow.leading/trailing`）；核心自己的 `agent-chat-cap.ts`（`AGENT_CHAT_CAP = 3`、`capAgentChats`）只用在 Agent 的散聊上，项目对话 `portal-agent-projects.tsx` 的 `renderChats` 没有传 `cap`，也没有按时间隐藏的逻辑。所以这一半读 DOM：
  - 行来源：`.portal-project-chats .portal-session-list` 的直接子元素 `.portal-session-item`（或带分支的 `.portal-session-cluster`，整簇一起折叠）。
  - 运行中/未读等状态：行内 `[data-slot="session-status"]` 的 `data-state`（`working` / `background` / `delegating` / `stalled` / `needs-input` 视为进行中，永不隐藏），或行/簇上的 `data-working`；当前选中看 `[aria-current="page"]`；草稿看 `[data-provisional="true"]` 或项目草稿占位行 `[data-slot="portal-project-draft-chat"]`。
  - 判定：纯函数 `planProjectRows(units, limit)` —— 按显示位置：下标 < limit 的显示；下标 ≥ limit 的，若为选中/进行中/草稿则仍显示，其余隐藏。活跃行照常占位置，不改变别人边界。不看时间。
  - 落盘：被折叠的行打 `data-stk-hidden="true"`，CSS 隐藏（`.portal-project-chats .portal-session-item[data-stk-hidden='true']` 与 `.portal-session-cluster[...]`）；列表后面插一行 `[data-stk-more]`（`portal-session-more-row` + `portal-session-more` 沿用核心样式），`显示更多 (N)` / `收起`，点开按「Agent 标签 + 项目名」记住展开态（内存 Set，重开应用还原）。
  - 触发：`MutationObserver` 观察 `document.body`（`childList` + `attributes`：`aria-current` / `data-state` / `data-working` / `data-provisional` / `data-open`），只对落在 `.portal-sidebar` 内的记录巡视；含 `childList` 的批次立即同步巡视（观察器微任务里、绘制之前），纯属性变更 150ms 合并（`createSweeper`）。核心收起项目（`ProjectChats` `if (!open) return null`）和收起 Agent（`{open && …}`）都会卸载子节点，展开时行重新挂载且不带隐藏标记，延迟巡视会先画出未折叠的一帧（闪烁），所以挂载必须立即巡视。设置变更订阅 `$prefs` 立即生效；点击「显示更多」走 `document` 委托监听。无定时器。记录过滤只认「目标已在侧栏内」或「新增节点挂载了侧栏」，**不遍历被移除节点的子树**（切会话会整棵卸下 transcript，逐个 `querySelector` 会卡住点击那一帧）。
  - Agent 卡片高度动画修正（`retargetClipAnimations`）：核心 `PortalDisclosure` 在 layout effect 里按「展开态全部对话可见」量 `scrollHeight` 作为高度动画终点，此时插件还没折叠（观察器微任务在 layout effect 之后）；折叠后内容变矮而动画仍走向旧终点，结束时 `height: auto` 回弹，下方 Agent 被拉下去再弹回。巡视后把运行中的高度动画（`.portal-agent-body-clip` / `.portal-machine-agents-clip`）末帧高度改写为当前 `scrollHeight`；末帧为 `0px` 的收起动画不动。
  - 清理：`ctx.onDispose` 断开观察器、取消待执行防抖、移除隐藏标记与「显示更多」行、移除 `<style>`。
- 配置（`ctx.storage`，键 `prefs`）：`limit` 1–50 整数、默认 5；读取与写入都夹范围（`clampLimit`），脏值回落默认。旧版存下的 `hours` 字段读取时忽略，下次保存即清掉。
- 配置还含 `agentArc`（布尔、默认 `true`），见上节。

## 已知边界

- 只影响新版（Portal）侧栏；经典界面没有 Agent 卡片描边，项目对话也不折叠。
- 折叠只作用于项目内对话（`.portal-project-chats`）；Agent 卡片下的散聊沿用核心自己的 cap。
- **超过 60 条已加载对话的项目**会走核心虚拟列表（`[data-slot="windowed-rows"]`），插件跳过它、保持原样展开；**侧栏搜索框有内容时**也整段跳过，不隐藏搜索结果。
- 项目内手动排序时，「前 5 个」= 当前的显示顺序。
- 折叠后的项目卡片计数角标（`.portal-project-count`）不变，仍是项目总对话数。
- 依赖核心类名/属性（`portal-sidebar` / `portal-project-chats` / `portal-session-list` / `portal-session-item` / `portal-session-cluster` / `session-status` / `windowed-rows`），官方改版可能失效。
- `hermes plugins validate ./sidebar-toolkit` 会报 `desktop surface — app DOM reach`（`document.querySelector` 触达核心 DOM，与 `bubble-process` 同类）+ core markup 选择器复核提示，自装可用。

## 安装

**A. 从 GitHub 装**

```bash
hermes plugins install chengyimingvb/HermesPlugins/sidebar-toolkit
```

**B. 手动拷贝**

```bash
mkdir -p "%LOCALAPPDATA%\hermes\desktop-plugins\sidebar-toolkit"
copy desktop\plugin.js "%LOCALAPPDATA%\hermes\desktop-plugins\sidebar-toolkit\plugin.js"
```

**C. 开发同步（改完仓库即生效；命名 profile 会话须 `--home` 指向默认根）**

```bash
cd D:\GitTools\HermesPlugins
node tools/sync-desktop-plugins.mjs --home "C:/Users/as850/AppData/Local/hermes" sidebar-toolkit
```

## 兼容性

- Hermes 0.22.7+ 桌面端。
- SDK 面：`ctx.onDispose` / `ctx.storage` / `ctx.registerSettingsPage` / `ctx.i18n` / `ctx.setTimeout` / `ctx.addEventListener` / `atom` / `useValue` / `Button` / `Input` / `usePluginI18n` / `host.notify`。
