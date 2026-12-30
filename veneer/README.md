# veneer

Hermes 桌面端的**外观综合插件**：把原本四个独立插件（`bubble-layout`、`bubble-process`、`sidebar-toolkit`、`chat-switch-fade`）合成一个插件，并新增三个工具模块（`tabs` 标签条按钮、`newchat` 新对话即时反馈、`commands` 快捷指令面板）。每个功能保留独立作用域和独立拆卸；其中四个外观模块与 `commands` 各自还有独立偏好（`tabs` / `newchat` 无偏好、也没有旧独立插件键）。

**Settings ▸ Plugins ▸ Veneer** 一页装下全部设置：七个子开关，前四个开关与 `commands` 下方就是该功能的参数区块（`tabs` / `newchat` 只有开关、无参数；控件沿用原插件，部分默认值有调整：bubble-layout 强调色混色 2%、最新消息出现动画 260ms / 10px / snap；bubble-process 行高 16px、状态行动画 140ms 淡入 / 120ms 淡出；sidebar-toolkit 项目展开收起 180ms linear、Agent 卡片展开曲线默认 cubic-bezier(0.45, 0, 0.55, 1)、收起曲线默认 ease-in；chat-switch-fade 220ms / 位移 0 / ease-out，缓动可选 snap；commands 默认 16 条，已绑定技能 / 命令的条目默认提示词留空）。插件不再注册旧名独立设置页。

| 子开关（命名空间） | 原插件 | 参数区块 |
|---|---|---|
| `layout` | `bubble-layout` | 气泡铺满对话列 / 底色混色 / 最新消息出现动画 |
| `process` | `bubble-process` | 不显示工具 / 命令等中间过程：运行中折叠成一行中性状态（聚焦对话跟网关事件，其它可见 pane 跟 DOM），结束后保留核心自己的只读耗时行，工具行 / 思考行整段对话都不显示 |
| `sidebar` | `sidebar-toolkit` | 卡片描边（展开态品牌色描边，收起 / 非折叠保留卡片自身 1px 细线，隐藏核心 SVG 描边） / 旧对话折叠 / 运行流光 / 项目展开收起动画 / Agent 展开收起曲线 |
| `fade` | `chat-switch-fade` | 切换对话淡入 |
| `tabs` | —（新模块） | 无参数：在对话标签条右端注入一个按钮，点击只关闭**这一条**标签条上非活跃的对话标签；运行中 / 等待输入的标签跳过；条内有非活跃对话标签即显示按钮，全部在运行时灰显不可点。Portal 外壳下它挂在对话栏（`data-panel-header`）里、48px 拖拽方块之后，紧贴右侧第一颗聊天栏按钮左侧（挂在标签条内会差一截）；没有外壳标记的 Classic 仍挂在标签条末尾 |
| `newchat` | —（新模块） | 无参数：点侧栏「新建会话」、项目行「+」/项目空列表「新建对话」、Agent 卡片「+」或标签条「+」后立刻表现为已切到新对话：按钮加载圈、标签条立刻改选「无标题对话」占位（旧标签和侧栏当前行同时去掉选中态）、用不透明底色盖住旧对话并在盖层中央显示加载圈（旧对话不显示、不可聚焦/输入），窗口顶部「正在打开新对话…」小胶囊。后台 `session.create` 未返回、或新对话表面仍在 `data-session-switching` 时保持加载态；核心会先静默插入标签再前置面板，所以不能只凭新标签出现就揭盖；换另一个 Agent（如 fronter → reviewer）时还会重挂当前对话表面、改写 profile URL，这些也不算到达。必须等可见对话已经换成新对话才同帧揭开，避免选中态弹回旧对话。标签条「+」落在空白草稿时核心只前置草稿，不出盖层；激活 Browser（`preview-tile`）标签时该「+」不介入；8 秒兜底；同入口重复点击被吞掉；创建失败弹错误 toast 时立即清掉可重试；无关的 `role=alert` 不会揭盖。盖层、占位标签与标签条去选中态都只落在发起点击的那一列对话（分屏时另一列照常可交互）。只在 Portal 外壳生效 |
| `commands` | —（新模块） | 指令增删改（名称 + 提示词 + 颜色 + 关联技能，最多 30 条，名称 40 字 / 提示词 4000 字 / 技能名 64 字；名称须唯一，它就是输入框里 chip 显示的文本；不再有分类；设置页每行默认收起为一行——色点 + 名称 +（已关联时的 /技能名）+ 编辑 / 删除，点「编辑」才展开完整字段（名称、颜色、关联技能下拉、提示词），点「完成」收起，新增条目自动展开（页面底部三个按钮：「保存」写入当前草稿；「补齐默认」把列表里还没有的出厂默认指令按 `DEFAULT_COMMANDS` 顺序补进来——同名条目保留你的字段、自加的条目排在末尾、不删任何行，即一次性迁移的同款合并；「恢复默认」整表换回 16 条出厂默认）；关联技能下拉的可选项来自 `commands.catalog` 的 `skills`（与输入框 `/` 弹层同一份斜杠技能列表）再加内置自由文本命令 `/plan` `/init` `/learn` `/moa` `/blueprint`（网关 `_PROMPT_COMMANDS`）与 `/btw` `/bg` `/refine` `/review`（仅当 catalog 列出时；不是技能），首项「不使用技能 / 命令」，保存为规范斜杠名去掉 `/`；只关联技能或命令不填提示词也可保存 = 裸 `/名称` 调用）：在输入框「+」右边注入一个闪电图标按钮（DOM 注入插到 `composer-leading-actions` 的「+」触发按钮后面，零布局变化；不用 SDK `composer.leading` 渲染接缝，因为它会让 Portal 输入框变常驻两行；childList observer 重扫新挂载的输入框），点击在聊天输入框外侧上方展开与聊天框等宽的面板（注入为 `composer-above` 条的首子节点——该条是 dock 里输入卡之前的一行、与卡片等宽、向上撑开 dock；没有 `composer.top` 渲染宿主与 Dialog，也没有「+」菜单行；打开时 140ms 上浮淡入动画，`prefers-reduced-motion` 时关闭；内容按颜色分组平铺标签（色板顺序，不画分类标题；同色内按设置顺序），一行放不下自动换成 2 行、3 行……（`flex-wrap: wrap`，面板高度随行数增长、不滚动也不限高），关闭按钮在最右；提示词用 `::after` + `data-prompt` 做悬停浮层），把配置好的指令显示成带色标签（chip，`sm` 尺寸；Cursor composer 模式配色 7 色：默认（Agent，无色）/ Ask（绿）/ Plan（黄）/ Debug（红）/ Spec（青）/ Multitask（紫）/ Background（品红）；旧色名保存时自动映射（green→ask、amber→plan、red→debug、cyan→spec、purple→multitask、pink→background、blue→ask），由注入的 `<style id="veneer-commands-css">` 读内联 `--veneer-qc-*` 变量上色并做悬停，面板本身也用同一份样式表按应用 token 上皮肤），提示词只在悬停 `::after` 浮层里显示（`data-prompt`）；点一条读该输入框当前草稿（`host.composer.getDraft`）再写回「草稿 + 空行 + @tool:名称 + 一个空格」（`host.composer.setDraft`：会话传会话 id、草稿传 `'new'`；名称带空格时用反引号包住；末尾那个空格必须留——标签值就是 `\S+`，紧跟着打字会粘成另一个值而把原始 ref 发出去；这个 `@tool:` ref 由核心输入框水合成原生 ref 标签，标签文本就是指令名称（中文直接显示，不用后端注册命令）；再注册一个 `composer.middleware` 贡献，发送前把草稿里值等于已配置名称的 `@tool:` ref 展开成对应提示词；关联了技能的指令还把 `/技能名`（多个按出现顺序叠加 `/a /b`，同技能只一次，最多 5 个）提到消息最前面——后端只在消息开头识别技能斜杠（`/技能名 指令`），消息本身已以 `/` 开头时不加前缀（保留用户自己的斜杠命令）；技能已不在当前 `commands.catalog` 斜杠列表里时跳过前缀、只展开提示词（避免变成未知命令回复），首次取不到列表时按保存值原样使用；卸载模块即取消该贡献；同一时间只开一个面板：点另一个输入框的按钮会把面板移过去，再点本输入框的按钮、点关闭、点指令、按 Escape 或点面板外即收起，保存设置时已开的面板原地重建）；名称为空、提示词与技能都为空的行保存时丢弃，名称重复的行也丢弃，未知颜色回落默认，空列表保留为空。默认 16 条（执行（提示词：执行）/ 继续（提示词：继续。）/ 修复（预绑定技能 `systematic-debugging`）/ 旁问（预绑定命令 `/btw`）/ 计划（预绑定内置命令 `/plan`）/ 评审（预绑定技能 `/requesting-code-review`）/ 审查（预绑定内置命令 `/review`）/ 精简（预绑定技能 `/simplify-code`）/ 复盘（预绑定命令 `/refine`）/ 盘点（预绑定技能 `codebase-inspection`）/ 初始化（预绑定命令 `/init`）/ 后台（预绑定命令 `/bg`）——这 10 条已绑定技能或命令的默认条目**提示词留空**，发送时展开为裸 `/名称`，需要时可在设置页自行补提示词 / 确认问题（提示词：逐条核验 reviewer 给出的意见是否真的存在，给出证据，不成立就说明；只确认，不要修改。）/ 问答（提示词：只读回答，不做修改：）/ 修改（提示词：按下面说的修改：）/ 提交并推送（提示词：提交并推送当前对话修改/增加/删除的文件。））。按钮与面板在两种外壳都生效 |

- 子开关切换后立即生效并保存于 `hermes.plugin.veneer.switches`。关闭某个模块时，它的参数区块随之隐藏，相关的监听、定时器和样式也会清理。其他模块继续运行。
- 存偏好的四个外观模块（`layout` / `process` / `sidebar` / `fade`）把偏好存于 `hermes.plugin.veneer.<ns>.prefs`；首次读取缺失时回退读旧插件的 `hermes.plugin.<legacy-id>.prefs`，旧用户已调好的值不会丢，保存一次后写入新键。`commands` 的指令列表存 `hermes.plugin.veneer.commands.prefs`（无旧独立插件键）；`tabs` / `newchat` 无偏好；旧记录（`promptDefaults` 版本戳低于当前）首次读取时一次性迁移：仍是出厂默认的技能绑定条目（名称 + 技能 + 提示词三者都未改）清空提示词；再补上该记录还没有的出厂默认指令（按 `DEFAULT_COMMANDS` 顺序，已有同名条目保留用户字段，用户自加的条目排在末尾，空列表不补），用户改过提示词或换过技能的条目原样保留。
- 禁用整个插件（Settings ▸ Plugins）即恢复原生行为。

## 多会话与运行性能

- 各模块共用一个 `MutationObserver`，按订阅的节点变化和属性名分发记录。切换开关会保留其他模块尚未处理的变更。侧栏启动时只扫描一次，流式输出只替换文本时，运行状态行跳过对话区查找。
- 切到其他对话后，原对话的工具和等待状态仍会随完成、取消或超时事件清理。事件只更新所属会话，切回来时已经结束的任务不会再次显示为运行中。
- 同一草稿连续插入的快捷指令按点击顺序写入，不同会话可以并行。关闭快捷指令功能后，尚未写入的操作会取消，旧的技能列表响应也会被忽略。普通打字不会触发全页输入框扫描，移除输入框时会同时释放面板和页面级监听。

## 结构

```
veneer/
  plugin.yaml            # 清单：name: veneer
  desktop/plugin.js      # 生成物：单文件 ESM（veneer 壳 + 7 个工厂函数）
  src/
    veneer.js              # 壳：子开关、i18n 命名空间合并、模块作用域与启停
    bubble-layout.js     # 模块源码（保留 export default，可单独测试）
    bubble-process.js
    sidebar-toolkit.js
    chat-switch-fade.js
    newchat.js           # 新对话即时反馈：侧栏行加载圈 + 占位标签 + 不透明盖层/顶部胶囊
    tabs.js              # 标签条右端「关闭其他对话标签」按钮（DOM 注入 + observer）
    quick-commands.js    # 输入框「+」右侧注入按钮 + 外侧上方等宽面板（均在 DOM 层：按钮注入 + composer-above 条内建面板）
  README.md
```

**为什么有构建步骤**：桌面插件加载器把 `desktop/plugin.js` 当单文件 blob module 加载，相对 import 会被拒绝（只放行 `@hermes/plugin-sdk` 与 `react*`）。所以 `src/` 的七个源码在构建时各自包进 `function createXxxModule() { ... }` 工厂，再拼进 `desktop/plugin.js`（单文件、无运行时构建）。工厂作用域保证 `ID` / `STYLE_ID` / `MESSAGES` / prefs 助手等 16 个重名符号互不干扰。

## 开发

```bash
node tools/build-veneer.mjs              # 修改 veneer/src/*.js 后重建 desktop/plugin.js
node tools/test-plugins.mjs veneer       # 静态 + 逻辑测试（含生成物与 src 一致性）
node tools/test-veneer-runtime.mjs       # 单独运行上面已包含的多会话、异步写入和监听清理测试
node tools/sync-desktop-plugins.mjs veneer   # 同步到桌面端（自动先重建）
```

- 只改 `desktop/plugin.js` 会在下次重建时被覆盖；改 `veneer/src/*.js`。
- 旧的 4 个独立插件已移除；若桌面端仍装有旧插件目录（`<HERMES_HOME>/desktop-plugins/{bubble-layout,bubble-process,sidebar-toolkit,chat-switch-fade}`），请禁用/删除它们，只启用 `veneer`，避免两套同时注入样式与观察器。
