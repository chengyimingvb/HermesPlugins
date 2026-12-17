# HermesPlugins

Hermes 桌面端（Electron）插件集合。纯前端 ESM 部分无构建步骤，不改 Hermes 核心代码，禁用即完全恢复原状。

| 插件 | 作用 |
|---|---|
| [`bubble-process`](./bubble-process) | 把**运行中**那一轮的执行过程收进助手气泡下方一条状态行（方块 / 新版 Portal 弧线加载符 + 最新具体动作 `执行命令 · git status` / `编辑 x.js` + `第 N 步` + `本步 12s` + 工具进度 + 本轮总计时，跟随核心 scaffold 行与 Portal 等待行 token）；整轮持续显示（重渲染同步重贴、审批/澄清等待也保持，不偶尔消失）；隐藏本轮工具行、思考行与核心气泡下状态行；**所有正在跑的可见分屏会话都各自收成一行**；行高度 / 与正文间距在设置里可调；历史折叠/展开与空闲会话不受影响；回合结束收起，原生折成一行 `Worked for Xs`。设置：Settings ▸ Plugins ▸ Bubble process（隐藏工具行 / 隐藏核心状态行 / 行高度 / 与正文间距 / 收起延迟） |
| [`plugin-importer`](./plugin-importer) | **从本地目录批量导入插件**（Settings ▸ Plugins ▸ Plugin importer）：目录输入框 + 「选择目录…」（`ctx.os.pickOpenPath` 透传 `directories: true` 走 Electron 目录对话框）+ 「导入全部插件」。后端 `dashboard/plugin_api.py` 的 `POST /import` 扫描目录下每个含 `plugin.yaml` 的子目录，按 `name` 两半都导、同名覆盖：`desktop/` → `<根 HERMES_HOME>/desktop-plugins/<name>/`（带 `.hermes-package.json` 标记的统一包另把桌面文件同步写进标记 `source` 指向的包内 `desktop/`），含 `__init__.py` 的 Python 半边 → 只装进勾选的 profile：Profile 勾选列表（`GET /profiles`，默认只勾当前 profile，可多选）决定装到哪些 profile 的 `plugins/<name>/`，逐个写入对应 profile 的 `plugins.enabled`（`set_hermes_home_override` 临时切 profile，`gateway_reloaded` / `pendingReload` 回报；跳过 `tests`/`__pycache__` 等；没有 `plugin.yaml` 的目录列「忽略」、非法名/解析失败报错跳过、两半都没有的给跳过说明）。桌面插件开关 `pluginDecisions` SDK 只读：曾被手动关闭的桌面半边只在结果里提示去 Capabilities ▸ Plugins 重开；其余 `defaultEnabled` 插件复制到位由应用 fs-watch 自动加载 |
| [`sidebar-toolkit`](./sidebar-toolkit) | **对话侧边栏**修复与增强的集合（后续侧栏功能都加在这里）。① Agent 卡片描边修复：新版（Portal）侧栏 Agent 卡片描边，核心 SVG 描边整体隐藏，改用卡片自带 1px `outline` 只在折叠按钮报 `aria-expanded="true"` 时画品牌色 60%（`color-mix(..., 60%, transparent)`）——展开的卡片有描边且无重画首帧闪烁；收起的卡片无边框；没有项目/聊天的 Agent（不可折叠、无折叠按钮，核心 `open` 恒 true 一直画描边）也无边框。② 项目内旧对话折叠：每个 Agent 下每个项目按显示顺序直接显示前 5 个对话（可配），排在后面的全部隐藏；运行中 / 当前选中 / 未发送草稿永不隐藏并保留位置，列表末尾出 `显示更多 (N)` / `收起` 行；数量在 Settings ▸ Plugins ▸ Sidebar toolkit。读 DOM：`.portal-project-chats .portal-session-list` 子行 + `[data-slot="session-status"]`，打 `data-stk-hidden` 配合 CSS，MutationObserver 只认 `.portal-sidebar` 内变更并 150ms 防抖；超 60 条的虚拟列表与侧栏搜索进行中整段跳过；禁用即清理标记/按钮/`<style>`。③ 项目行鼠标点击后的焦点遮挡：鼠标点项目行收起后按钮仍聚焦，核心 `:focus-within` 规则让收起态的 roll-up（运行状态）/计数/箭头一直 `opacity: 0`，直到焦点移走（如点 Agent 折叠按钮）才显示；插件在 `@media (hover: hover) and (pointer: fine)` 下用更高特异性规则在该鼠标焦点情形恢复显示，键盘 `:focus-visible` 与触屏仍按核心行为。④ 运行中状态保持：回合没结束时侧栏行不让运行效果消失——插件用网关事件（message.start / 增量 / tool.* 等开，message.complete / session.reclaimed / gateway.ready 关；`session.info` 的 `running: false` 故意不当关闭信号）加核心 busy 兜底在内存里记录活跃回合（runtime id → stored id，来自 session.info 的 stored_session_id 与聚焦对），行自身的核心状态不是运行态时给该行打 `data-stk-live` 并在同一 token 下用 CSS 画转圈 + “处理中”（`::after`），核心一恢复运行态即撤掉不覆盖；折叠判断同样认这个标记，运行中的对话不会被折进“显示更多”。禁用即清理标记/按钮/`<style>`。验证会报 `desktop surface — app DOM reach`（与 bubble-process 同类），自装可用 |
| [`bubble-layout`](./bubble-layout) | Portal 界面里把用户聊天气泡从「按内容收缩、靠右」改为占满整个对话列（与助手正文同宽），文字左对齐；气泡外观（圆角 / 内边距 / 底色 / 边框 / 文字色 / 行高）沿用经典界面的气泡样式，附件行同步铺满左对齐，悬停时间/恢复按钮收回气泡右下角内。气泡底色默认用新版 UI 的气泡底色并混入应用强调色；强调色强度、额外的叠加色与叠加强度、自定义底色都在 **Settings ▸ Plugins ▸ Bubble layout** 里可改（透明度仍走原生的消息气泡透明度设置）。只注入一条 `<style>`，禁用即恢复原状；经典界面与 HUD 悬浮条不受影响 |
| [`chat-switch-fade`](./chat-switch-fade) | **切换对话时对话区淡入**，不再硬切：用核心支持的 `data-session-switching` 钩子（新转录落位 + 恢复滚动位置期间挂在 `[data-chat-surface]` 上），期间对话滚动区保持空白，标记撤掉时 `opacity 0→1` + 上浮 6px、180ms ease 淡入（Portal 原本只是 `visibility: hidden` 硬遮，撤掉即跳出）。切中态关过渡，保证淡入总从 0 开始；跟随 `prefers-reduced-motion`；只注入一条 `<style>`，Portal 与经典壳都生效，HUD 不动；淡入时长（0–1000ms，0=关闭）、起始位移（−24–24px，正=上浮/负=下沉，0=纯淡入）、缓动（ease/ease-out/linear）在 **Settings ▸ Plugins ▸ Chat switch fade** 里可调（按 profile 保存，保存即生效） |
| [`git-ops`](./git-ops) | 右侧 Git 面板 + 10 个 agent 工具：多仓库扫描、状态 / diff / log、生成提交信息、按显式路径提交、推送验证、拉取、收尾冲突、放弃修改（含 `dashboard/plugin_api.py` 后端；放弃只动已提交过的文件，新文件（未跟踪的、或只 `git add` 过的）只取消暂存并在结果里报出，绝不删除、也不整批失败）。拉取 / 合并 / 变基 / `git am` 留下冲突时仓库进入「操作未完成」态：`git_status` 报 `operation`（`git am` 与 `git rebase --apply` 共用 `.git/rebase-apply`，按里面的 `applying` / `rebasing` 区分），提交 / 推送 / 拉取 / 放弃一律拒绝，面板在文件列表上方顶出「继续 / 中止」条，`git_operation` 用这个操作自己的命令收尾（`continue` 要求冲突已解决并暂存，未解的路径按名字报出；`abort` 把分支复原到操作前；半应用的 `git am` 用 `git am --continue/--abort`，不会被误当成 rebase）。推送时先推有未发布提交的子模块，再推父仓库 —— 子模块推失败则父仓库不推，避免 gitlink 指向远端不存在的提交。点工作区文件行按 TortoiseGit → 编辑器 → 面板内 diff 三级降级打开（用哪个编辑器在 **Settings ▸ Plugins ▸ Git Ops** 里选：自动 / Winc / VS Code / Visual Studio —— 自动与 Winc 都优先 Winc，Visual Studio 走 VS 安装器自带的 `vswhere` 定位（取最新实例），三者未安装或启动失败都回退 VS Code；选 VS Code 则完全不探前两者）；展开 / 收起文件搜索模块时整块从 0 高度平滑展开或收回（180ms 缓出，展开箭头同步旋转，系统开启「减少动效」时不加动画）；文件搜索树只列工作区里真实存在的文件（已删除的路径不进树）、点文件行直接用编辑器打开，悬停行右侧出现复制按钮，复制其工程内相对路径（目录行也有同样的复制按钮，复制目录的相对路径；复制成功时按钮图标变绿勾约 1.2 秒作为点击反馈，变更列表与搜索树一致）。后缀在「浏览器打开」名单里的文件行（默认 `.html` / `.htm`，名单与总开关在 **Settings ▸ Plugins ▸ Git Ops** 可改，关掉开关不会清空已填的后缀；变更列表与搜索树都算）点击改用系统默认浏览器打开：走渲染层的 `ctx.os.openExternal`，传的是裸绝对路径（`file:` 形式在这一端会被改成在文件管理器里定位，且这个门在用户机器上执行，后端走 SSH 也照样开在本机）；没有该门、shell 抛错或拒绝时回落到原来的编辑器 / diff 链路；porcelain 的 XY 对里有 D 的行（含 ours-deleted 冲突）仍显示删除 diff；这个门开在运行桌面端的那台机器上，后端走 SSH 时文件不在本机，应用会提示文件缺失而不是打开它。提交/推送/拉取/放弃后同步刷新输入框上方的 coding status bar（分支 / 领先落后 / ±）。提交 / 提交并推送 / 仅推送合成一个分体按钮（主按钮执行当前默认，右侧下拉切换并把它设为新默认，每次打开面板默认「提交并推送」、不落盘；没勾文件时提交两项置灰，仅推送仍可用；右侧下拉与主按钮同色同填充（不再整块降透明度，半透明绿在深色面板上会发脏）、箭头字形用 `text-primary-foreground/80` 柔一档、固定 `w-5` 窄区；两块之间留与行内其他按钮相同的 4px 间距、各自四角独立圆角（不再贴合成一整条，间距节奏与全选 / 清空 / 放弃修改那行一致））。面板计时器全部走 `ctx.setTimeout`（重载不残留轮询）、中英文文案走 `ctx.i18n`、打开文件的编辑器 / 忽略后缀 / 浏览器打开的开关与后缀 / 轮询间隔 / 扫描深度在 **Settings ▸ Plugins ▸ Git Ops** 里配。性能与及时性：`status` 自带 `sig`（整份答案的哈希，含 index.lock / 未完成操作），面板据此跳过无变化重绘，轮询退避也改用签名判断（改名不改文件数、不改 head，以前会让面板停在一分钟前的旧状态）；`commit-info` 复用同一次 `status` 命名 diff 涉及的文件（7 → 4 个 git 进程），首次推送的远端用一次 `config --list` 读完；扫描目录 walk 30s 记忆，而「刷新」按钮传 `fresh=1` 强制重扫，新建仓库不会看不见。仓库锁、扫描缓存与 trace 放在 `gitops_state.py`（每进程只执行一次）：面板后端按路径再执行一份 `gitops.py`，两份模块共用同一张锁表 —— 否则面板提交与 agent 提交会各拿一把锁、照样撞 `index.lock`；被拒绝的提交也先把索引外改动查在 `git add` 之前，失败的提交不再把选中的路径暂存掉。REST 变更调用另有 300s 总预算：每条 git 命令按剩余时间裁剪超时，时间不够就返回「重试可从断点继续」而不再起进程 —— 面板 330s 才放弃，正是为这道兜底；已发布的子模块推送也不再为它探测 remote（40 个子模块不再每次多付 40 个进程）。REST 提交 / 推送 / 拉取 / 放弃向所有窗口广播 `plugin.git-ops.<kind>`；窗口重新获得焦点或由隐藏转可见时立即重探，终端或 TortoiseGit 里的改动无需再等轮询退避；底部状态栏新增一个 Git 按钮，一点就把面板叫出来（展开侧栏列、清掉关闭记录、前置标签页，用的是应用自己的「显示某面板」入口 `host.revealPane`），按钮上的分支与脏文件数只在面板正显示在屏幕上时才出现 —— 不为关闭状态的面板另开一轮 git 轮询，聊天底下也不会挂着过期的分支名。面板里仓库列表下方是分支切换器：显示当前分支，点开列出本地分支（**打开时才探测一次**，一次性 `git for-each-ref`，不是另开轮询），每行带 upstream 领先 / 落后（upstream 已删除的直接标出），当前分支打勾并置灰；点某一行即 `git switch` 切换 —— 分支名先对着本地分支表校验（只切已存在的本地分支，`--guess` 建分支与把字符串当选项送进 git 都不可能，命令经 `--` 送达），再按 git 自己的脏工作区策略执行（改动随之带过去，git 拒绝时把会覆盖的路径原样报出），切完丢文件索引重读状态；其下第二行是远程分支切换器：显示当前分支的 upstream（无上游显示「无上游」），点开列出 `refs/remotes`（符号别名 `origin/HEAD` 不列；本地已有同名分支的行标「本地已有」并带该本地分支的领先 / 落后），当前 upstream 打勾并置灰；点某行时本地已有同名分支就原样切过去（不 reset、不快进），否则 `git switch -c <name> --track <remote>/<branch>` 建跟踪分支并切过去，提示区分「已创建」与「已切换」；在途的 merge / rebase / cherry-pick / revert / am 与繁忙时菜单不可用（照旧用 `git_operation` 收尾）；性能细节：工作树根由磁盘判定（`_work_tree_root`），不再为它 spawn 一次 `rev-parse`；自动生成提交信息的提交把同一次 `status` 同时交给子模块规划与差异描述使用（9 → 8 个 git 进程）；面板只在自己显示在屏幕上时才轮询 —— keep-alive 面板切到别的标签后仍然挂载，以前在可见窗口后面一直 spawn git，现在随面板隐藏一起停；切换工作区只扫一次，不再重入跑两轮 `/repos`；面板标签页为 `uncloseable`，不显示关闭按钮，✕ / 中键 / ⌘-click / 右键 Close 行 / ⌘W 全部不作用于它（代价：含该标签的 zone 不能折叠）。 |

## 安装

```bash
hermes plugins install chengyimingvb/HermesPlugins/bubble-layout
hermes plugins install chengyimingvb/HermesPlugins/bubble-process
hermes plugins install chengyimingvb/HermesPlugins/sidebar-toolkit
hermes plugins install chengyimingvb/HermesPlugins/chat-switch-fade
hermes plugins install chengyimingvb/HermesPlugins/plugin-importer
```

装完在桌面端 **Settings → Plugins** 里打开插件（包内 desktop 半边默认关闭）。卸载：`hermes plugins remove <id>`。

需要可复现的安装（锁到某个提交，`hermes plugins list` 不再报 `provenance: drift`）时加 `--ref <40 位 SHA>`：

```bash
hermes plugins install chengyimingvb/HermesPlugins/bubble-layout --ref <commit-sha>
```

也可以手动把 `<id>/desktop/plugin.js` 拷到 `$HERMES_HOME/desktop-plugins/<id>/plugin.js`（开发时用下面的同步脚本）。应用对 `desktop-plugins/` 根目录有 fs watch，新目录出现即自动加载，无需手动 Reload。

## 结构

```
<id>/
  plugin.yaml        # 清单：name / version / description / requires_hermes / capabilities
  desktop/plugin.js  # 全部逻辑（单文件 ESM，仅 import @hermes/plugin-sdk / react）
  README.md
tools/
  sync-desktop-plugins.mjs   # 开发同步：仓库 → 桌面端根目录 + 已装插件的 Python 半边（见下）
  test-plugins.mjs           # 测试门：静态检查 + 用假时钟直接驱动已发布的逻辑
```

## 开发：改完仓库一条命令生效

```bash
node tools/sync-desktop-plugins.mjs                  # 刷新已装在桌面端的插件（不安装新的）
node tools/sync-desktop-plugins.mjs bubble-layout     # 点名同步 / 首次拷入
node tools/sync-desktop-plugins.mjs --watch           # 保存即同步（Ctrl-C 退出）
node tools/sync-desktop-plugins.mjs --home <PATH>     # 非默认 HERMES_HOME
```

把插件同步到装好的位置并只改写有差异的文件，两条腿一次到位：

- `desktop/` → `<HERMES_HOME>/desktop-plugins/<id>/`（应用监听那份拷贝，`register()` 随即重跑）
- Python 半边（`__init__.py` / `plugin.yaml` / `dashboard/`）→ `<HERMES_HOME>/plugins/<id>/`，仅在该包已安装时写；`tests/`、`__pycache__` 不部署

应用自己监听那份拷贝，`register()` 随即重跑 —— 不用 Reload，不用重启。
`desktop-plugins/<id>/` 带 `.hermes-package.json` 时归应用管（应用按 marker 里的 `source` 自己重拷），脚本会跳过这条腿并在输出里说明。

- 不点名时只刷新**已存在**于桌面端根目录的插件，缺的打 `not installed`；要点名才会拷入，免得顺手装上没打算装的插件。
- 拒绝同步带 `.hermes-package.json` 的目录：那是 `hermes plugins install` 托管的半边，应用会自己覆盖。
- 不能用软链代替：仓库放在 `<id>/desktop/plugin.js`，加载器读 `<root>/<id>/plugin.js`，两者不同构。

## 校验

```bash
hermes plugins validate ./bubble-layout
hermes plugins validate ./bubble-process
```

`bubble-layout` 通过（带复核提示，见下）。
`sidebar-toolkit` 目前 ✗ `desktop surface — app DOM reach`（与 `bubble-process` 同类，`document.querySelector` 触达核心 DOM）：自装可用，上官方 catalog 前需要 SDK 正路。
`bubble-process` 目前 ✗ `desktop surface — app DOM reach`（`document.querySelector` 触达核心 DOM）：自装可用，上官方 catalog 前需要 SDK 正路。
`bubble-layout` 通过，但带一条 catalog rule 8 ⚠ 复核提示：它的 `<style>` 字符串里用核心 markup 选择器改气泡布局（没有 JS 的 `document.querySelector` 触达，所以不是硬失败）。
`plugin-importer` 通过（带 private import ⚠：Profile 列表走核心 `hermes_cli.profiles.list_profile_names` / `get_profile_dir`；Python 半边启用调用核心 `hermes_cli.plugins_cmd` / `hermes_cli.plugins_activation`，与 `plugins.manage toggle` 同一套事务写入，并按目标 profile 用 `hermes_constants.set_hermes_home_override` 临时切 HERMES_HOME；桌面半边只在插件 SDK 面内）。

## 测试

```bash
node tools/test-plugins.mjs              # 全部插件
node tools/test-plugins.mjs bubble-layout    # 指定插件（静态部分）
```

无依赖、无浏览器，两层：

1. **静态** —— 每个 `<id>/desktop/plugin.js` 能否按 ES module 解析、`import` 是否只用了加载器能解析的三个包
   （`react` / `react/jsx-runtime` / `@hermes/plugin-sdk`）、是否纯 LF、**有没有忘记删的调试探针**；
   `plugin.yaml` 的 `name` 是否等于目录名。`requires_hermes` 只给 WARN（加载器不读它）。
2. **逻辑** —— 把**已发布源码**里的片段抽出来直接驱动（不是手抄一份镜像）：
   `bubble-layout` 的注入 CSS 契约与颜色偏好（只作用于 Portal 对话列、排除 HUD、选择器压过核心 unlayered 规则、气泡铺满 / 经典外观 / 文字左对齐、附件与悬停尾按钮位置、无 `!important`；填充链：自定义底色 → 强调色强度 → 叠加色与强度 → 透明度；校验、拒绝注入、存储读写与回退）。
   `bubble-process` 的注入 CSS 作用域（工具行与核心状态行只在 `data-bp-live` 的本轮 turn-pair 内隐藏、两开关独立、全关不输出规则）、`describeTool` 文案、偏好校验与夹边界、回合闩（工具在飞时保持打开、静默到 `settleMs` 才收起）。

跑完打印 `ALL PASS` / `N FAILURE(S)` 并给出退出码。

**真机那一半跑不了无头**（打包版不开 CDP）：做法是让插件自己 `console.error('[<tag>] …')`，
再 `grep '<tag>' "$HERMES_HOME/logs/desktop.log"` —— 每个插件 README 的实现要点里都有具体样例。

## 兼容性

Hermes 0.22.7 桌面端（打包版）实测。SDK 面：`ctx.register` / `ctx.onEvent` / `ctx.onDispose` / `ctx.storage` / `atom` / `useValue` / `host.state` / `Button` / `Codicon` / `Tip` / `GHOST_ICON_BTN`。

## License

MIT
