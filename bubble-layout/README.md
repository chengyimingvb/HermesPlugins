# Hermes Bubble Layout

Hermes 桌面端（Electron）单文件插件：把**用户聊天气泡**改成与助手正文同宽、铺满整个对话列，文字保持左对齐。

不改 Hermes 核心代码，只注入一条 `<style>`，禁用插件即完全恢复原状。

## 效果

| 部分 | 原生（Portal 界面） | 启用本插件后 |
|---|---|---|
| 用户气泡容器 `aui_user-bubble-actions` | `width: fit-content`、`max-width: min(100%, max(23.75rem, 60%))`、`align-self: flex-end`（按内容收缩、靠右） | `width: 100%`、`max-width: none`、`align-self: stretch`（与助手正文同宽的整列） |
| 气泡圆角 | `--portal-radius-surface`（6px） | 经典 `rounded-xl`：`calc(var(--radius-scalar) * 1rem)` |
| 气泡内边距 | `calc(0.375rem - 1px) calc(0.625rem - 1px)` | 经典 `px-3 py-2 pr-9`：`0.5rem 2.25rem 0.5rem 0.75rem` |
| 气泡底色 | `--portal-conversation-fill` 按透明度混合 | 默认：同一底色（`--portal-conversation-fill`）上混入强调色（强度可调）+ 可选叠加色；最后按 `--user-bubble-keep` 稀释 |
| 气泡边框 | `--portal-stroke-control`（悬停 `--portal-stroke-strong`） | 经典 `--ui-stroke-tertiary`（悬停 `--ui-stroke-secondary`） |
| 文字色 / 行高 | `--ui-text-primary` / 1.6 | 经典 `text-foreground/95`（`--dt-foreground` 95%）/ 1.5 |
| 气泡文字对齐 | 已是左对齐 | 显式 `text-align: left` |
| 附件行 `aui_user-message-attachments` | 与气泡同窄、靠右、内容右对齐 | 同宽铺满、左对齐 |
| 悬停时间 / 恢复按钮 `aui_user-bubble-tail` | 位于气泡左侧外面 | 回到气泡右下角内（`right/bottom 0.5rem`），底色同气泡 |
| 助手正文 `.aui-md` | 已是左对齐 | 显式 `text-align: left` |
| 经典界面（`data-shell=classic`） | 气泡本来就是全宽 | 不受影响（规则只匹配 `data-shell=portal`） |
| HUD 悬浮条（`data-hud-shell`） | — | 不受影响（选择器带 `:not([data-hud-shell] *)`） |
| Bot Mode 群聊房间（`data-room-message=user`） | 窄气泡 | 不受影响 |

## 设置

**Settings ▸ Plugins ▸ Bubble layout**（`ctx.registerSettingsPage` + `ctx.storage`，按 profile 保存，保存后立即生效）：

| 参数 | 默认 | 范围 / 说明 |
|---|---|---|
| 气泡底色 | 留空（新版 UI 气泡底色 `var(--portal-conversation-fill)`，缺失时回退 `var(--ui-chat-bubble-background)`） | 任意 CSS 颜色，如 `#1f6feb`、`rgba(31,111,235,.6)`；它是强调色 / 叠加色混合的基底；无效值按留空处理 |
| 强调色强度 | `15` | `0–100`（%）：把应用的强调色 `var(--ui-accent)` 按此比例混入基底；`0` = 不混入，`100` = 纯强调色；跟随「设置 ▸ 外观 ▸ 强调色」实时变化 |
| 叠加色 | 留空（不叠加） | 任意 CSS 颜色（如 `#ffffff`）；在底色（含强调色混合）之上再叠一层；带 alpha 的颜色也按 `color-mix` 规则一并混合（半透明叠加色会同时稀释气泡不透明度） |
| 叠加色强度 | `15` | `0–100`（%）：叠加色在最终底色里的比例；叠加色留空或强度为 `0` 时不生效 |
| 消息气泡透明度 | 原生设置 | 混合后的结果仍按 `--user-bubble-keep` 由「设置 ▸ 外观 ▸ 消息气泡透明度」稀释 |

**混合公式**（逐层嵌套 `color-mix(in srgb, …)`，气泡和悬停尾按钮共用同一结果）：

```
base    = bubbleColor || var(--portal-conversation-fill, var(--ui-chat-bubble-background))
accent  = color-mix(in srgb, var(--ui-accent) accentStrength%, base)
overlay = color-mix(in srgb, overlayColor overlayStrength%, accent)        # 叠加色非空且强度 > 0
final   = color-mix(in srgb, overlay var(--user-bubble-keep, 100%), transparent)
```

- 设置页用本地草稿，点「保存」才写入；「恢复默认」写回默认记录。
- 写入前校验：颜色拒绝 `;{}` 与换行（会进 `buildCss()` 拼出的 CSS 声明）再用 `CSS.supports('color', …)` 确认；强度夹到 `0–100`，解析不出的数字用默认值；读取旧记录时同样过一遍，手改过的记录不会污染样式表。
- 保存后通过 `$prefs` 订阅直接重写 `<style>`，不用重新加载插件。
- 文案走 `ctx.i18n.register(MESSAGES)` + `usePluginI18n(ID)`，中英文自动跟随应用语言。

## 安装

插件是**纯前端 ESM**，无需构建。

**A. 从 GitHub 装**

```bash
hermes plugins install chengyimingvb/HermesPlugins/bubble-layout
```

**B. 开发同步（本机正在用）**

```bash
cd D:\GitWork\HermesPlugins
node tools/sync-desktop-plugins.mjs bubble-layout --home "C:/Users/admin/AppData/Local/hermes"
```

把 `bubble-layout/desktop/` 同步到 `<HERMES_HOME>/desktop-plugins/bubble-layout/`；应用对 `desktop-plugins/` 根目录挂了 fs watch，新目录出现即自动加载，无需 Reload / 重启。没有 `.hermes-package.json` 标记的目录默认启用。

## 实现要点

- **没有按气泡挂载的插件区域**：所以只能注入 `<style>` 覆盖核心 DOM 的样式（`aui_user-bubble-actions` 等 `data-slot` 选择器只出现在 CSS 字符串里，`hermes plugins validate` 对此只给 ⚠ 复核提示，不是硬失败）。
- **为什么选择器要加长**：核心 Portal 界面的这些规则在构建产物 `main-*.css` 里是 **unlayered** 的（不在 `@layer` 里），插件样式“unlayered 胜层叠”的优势对它们无效；核心规则是 `(0,3,0)`，所以这里加上 `[data-slot='aui_thread-content']` 祖先和 `:not([data-hud-shell] *)` 把每条规则抬到更高特异性，且不用 `!important`（用户的气泡透明度 / 主题设置仍需能覆盖）。
- **外观参考旧版（经典 shell）气泡**：圆角 / 内边距 / 底色 / 边框 / 悬停边框 / 文字色 / 行高全部取经典气泡类（`USER_BUBBLE_BASE_CLASS`、`bubbleClassName`）在构建产物里的实际值，覆盖 `redesign.css` 对 Portal 气泡的改写；「设置 ▸ 外观 ▸ 消息气泡透明度」的 `--user-bubble-keep` 依然生效。
- **不改的**：字体族、字号（仍走 `--conversation-text-font-size`）、结构、助手正文外观。
- **气泡底色可配置且跟随强调色**：基底 `PREF_DEFAULTS.bubbleColor = ''` 时用新版 UI 气泡底色 `var(--portal-conversation-fill, var(--ui-chat-bubble-background))`（不直接用 `--dt-user-bubble`：Portal 里它已经是按 `--user-bubble-keep` 混合过的结果，再套一次会双重稀释透明度）；默认 `accentStrength = 15` 把 `var(--ui-accent)` 按比例混进去（强调色是 CSS 变量，应用里换强调色会自动跟着变）；`overlayColor`/`overlayStrength` 再叠一层；最后仍套 `color-mix(... var(--user-bubble-keep, 100%), transparent)`，所以原生透明度设置继续生效。
- **样式生命周期**：固定元素 id `bubble-layout-css`，每次 `register()` 重写 `textContent`；`ctx.onDispose` 里 `style.remove()`。加载器每次重载都会**先 dispose 旧实例再 register 新实例**，所以不需要 owner 守卫。
- **悬停时间 / 恢复按钮**：Portal 原生把它放在气泡左侧外面（气泡窄，左边有空间）；气泡铺满后左侧已没有空位，所以移回气泡内右下角（`right/bottom: 0.5rem`，与经典界面一致），气泡右侧的 `2.25rem` 内边距（经典 `pr-9`）为它留位。

## 已知边界

- 只影响 Portal 界面的主对话流；Bot Mode 群聊房间与 HUD 悬浮条保持原样。
- 行内编辑态气泡（`aui_edit-composer-root` 内的 `.composer-human-message`）保留核心自身样式，不被本插件铺满/换色。
- 只改视觉样式，DOM 结构不变；仍可选中/复制/编辑气泡。

## 目录

```
plugin.yaml        # 插件清单（name / version / requires_hermes）
desktop/plugin.js  # 全部逻辑（单文件 ESM，无 import）
README.md          # 本文件
```

## 兼容性

Hermes 0.22.7 桌面端（打包版）实测。使用 `document.createElement('style')` / `ctx.onDispose`；不依赖任何 SDK import。
