# HermesPlugins

Hermes 桌面端（Electron）插件集合。不改 Hermes 核心代码，禁用即完全恢复原状。`veneer` 的 `desktop/plugin.js` 由 `veneer/src/*.js` 生成（`node tools/build-veneer.mjs`），其余插件纯 ESM 无构建步骤。

| 插件 | 作用 |
|---|---|
| [`veneer`](./veneer) | **外观综合插件**：`bubble-layout`（气泡铺满对话列 / 底色混色 / 最新消息出现动画）、`bubble-process`（不显示工具 / 命令等中间过程：运行中折叠成一行中性状态，结束后保留只读的「已工作 x 分 x 秒」时间行，工具行 / 思考行整段对话都不显示）、`sidebar-toolkit`（侧栏描边（展开态品牌色描边，收起 / 非折叠保留卡片自身 1px 细线） / 旧对话折叠 / 运行流光 / 项目展开收起动画 / Agent 展开收起曲线）、`chat-switch-fade`（切换对话淡入）、`tabs`（标签条右端「关闭其他对话标签」按钮，跳过运行中 / 等待输入的标签，有条内非活跃对话标签即显示、全忙灰显）、`newchat`（点新建对话后立刻选中加载中的新对话：占位标签接过选中态，旧标签和侧栏当前行同时取消选中，并盖住旧对话显示加载圈；等 `session.create` 和新对话表面就绪后再揭开；标签静默插入不算到达；空白草稿上的「+」不出盖层；8 秒兜底；同入口连点被吞掉；创建失败立即清掉可重试）、`commands`（在输入框「+」右边注入一个闪电图标按钮（DOM 注入，不动布局；SDK `composer.leading` 会让 Portal 输入框变常驻两行所以不用它），点击在聊天输入框外侧上方展开与聊天框等宽的面板（注入到 `composer-above` 条首子节点，DOM 层建面板、无 Dialog；`composer.attachments` 菜单行已移除；140ms 上浮淡入动画；指令一行放不下自动换行成 2 / 3… 行、面板随之变高，关闭按钮在最右），把配置好的指令显示成带色标签（Cursor composer 模式配色 7 色（默认 Agent / Ask 绿 / Plan 黄 / Debug 红 / Spec 青 / Multitask 紫 / Background 品红，旧色名保存时映射过去），按颜色分组排序（色板顺序，同色内按设置顺序））、悬停才显示提示词，点一条读当前草稿再写回「空行 + @tool:名称 + 空格」（`host.composer.getDraft` / `setDraft`，名称含空格时用反引号包住；末尾空格防止接着打字粘成另一个值；`@tool:` ref 由核心输入框水合成原生 ref 标签、标签文本就是指令名称（中文直接显示），再靠 `composer.middleware` 在发送前把值等于已配置名称的 `@tool:` ref 展开成提示词（指令可在设置里关联技能，展开时把 `/技能名` 提到消息最前面以触发技能）；指令在开关下方增删改（名称 / 色 / 关联技能 / 提示词），名称须唯一，默认 14 条（含问答：只读回答，不做修改：；修改：按下面说的修改：；提交并推送：提交并推送当前对话修改/增加/删除的文件。；修复预绑定技能 systematic-debugging；旁问 `/btw`；计划 `/plan`；评审 `/requesting-code-review`；精简 `/simplify-code`；复盘 `/refine`；盘点 `codebase-inspection`；初始化 `/init`；后台 `/bg`；已绑定技能或命令的 9 条默认提示词留空，发送时展开为裸 `/技能名`，可在设置页自行补提示词），名称重复的行保存时丢弃，空列表保留为空））七合一。**Settings ▸ Plugins ▸ Veneer** 一页装下全部设置：七个子开关，有参数的功能在对应开关下方有参数区块（`tabs` / `newchat` 只有开关；不再注册旧名的独立设置页）；关一个只拆它自己的 observer / timer / 监听 / `<style>`，其参数区块随开关隐藏，其余照常运行。四个外观模块与 `commands` 的偏好存 `hermes.plugin.veneer.<ns>.prefs`，首次读取自动回退旧插件键（`tabs` / `newchat` 无偏好，`commands` 无旧插件键）；`desktop/plugin.js` 由 `veneer/src/*.js` 构建生成（工厂作用域隔离重名符号）。 |
| [`plugin-importer`](./plugin-importer) | **从本地目录批量导入插件**（Settings ▸ Plugins ▸ Plugin importer）：目录输入框 + 「选择目录…」（`ctx.os.pickOpenPath` 透传 `directories: true` 走 Electron 目录对话框）+ 「导入全部插件」。后端 `dashboard/plugin_api.py` 的 `POST /import` 扫描目录下每个含 `plugin.yaml` 的子目录（符号链接 / Windows junction 不跟随），按 `name` 两半都导、同名覆盖（大小写不敏感去重）：`desktop/` → `<根 HERMES_HOME>/desktop-plugins/<name>/`（带 `.hermes-package.json` 标记的统一包另把桌面文件同步写进标记 `source` 指向的包内 `desktop/`），含 `__init__.py` 的 Python 半边 → 只装进勾选的 profile：Profile 勾选列表（`GET /profiles`，默认全选，可多选）决定装到哪些 profile 的 `plugins/<name>/`，逐个写入对应 profile 的 `plugins.enabled`（`set_hermes_home_override` 临时切 profile，`gateway_reloaded` / `pendingReload` 回报；跳过 `tests`/`__pycache__` 等；没有 `plugin.yaml` 的目录列「忽略」、非法名/解析失败报错跳过、两半都没有的给跳过说明）。桌面插件开关 `pluginDecisions` SDK 只读：曾被手动关闭的桌面半边只在结果里提示去 Capabilities ▸ Plugins 重开；其余 `defaultEnabled` 插件复制到位由应用 fs-watch 自动加载 |
| [`git-ops`](./git-ops) | 右侧 Git 面板 + 10 个 agent 工具：多仓库扫描、状态 / diff / log、生成提交信息、按显式路径提交、推送验证、拉取、收尾冲突、放弃修改（含 `dashboard/plugin_api.py` 后端；放弃把已跟踪路径的索引与工作区退回 HEAD，并连同一起选中的新文件（未跟踪的、或只 `git add` 过的）一并删除——只 add 过的先取消暂存再删，删除后留下的空目录一起清掉，被 .gitignore 忽略的文件不列也不删）。拉取 / 合并 / 变基 / `git am` 留下冲突时仓库进入「操作未完成」态：`git_status` 报 `operation`（`git am` 与 `git rebase --apply` 共用 `.git/rebase-apply`，按里面的 `applying` / `rebasing` 区分），提交 / 推送 / 拉取 / 放弃一律拒绝，面板在文件列表上方顶出「继续 / 中止」条，`git_operation` 用这个操作自己的命令收尾（`continue` 要求冲突已解决并暂存，未解的路径按名字报出；`abort` 把分支复原到操作前；半应用的 `git am` 用 `git am --continue/--abort`，不会被误当成 rebase）。推送时先推有未发布提交的子模块，再推父仓库 —— 子模块推失败则父仓库不推，避免 gitlink 指向远端不存在的提交。点工作区文件行按 TortoiseGit → 编辑器 → 面板内 diff 三级降级打开（用哪个编辑器在 **Settings ▸ Plugins ▸ Git Ops** 里选：自动 / Winc / VS Code / Visual Studio —— 自动与 Winc 都优先 Winc，Visual Studio 走 VS 安装器自带的 `vswhere` 定位（取最新实例），三者未安装或启动失败都回退 VS Code；选 VS Code 则完全不探前两者）；展开 / 收起文件搜索模块时整块从 0 高度平滑展开或收回（展开 220ms 指数缓出、收起 140ms 缓入，内容延迟 30ms 淡入上滑，展开箭头同一曲线同步旋转，系统开启「减少动效」时不加动画；行悬停的复制按钮由 CSS 淡入，不触发 React 重渲染）；文件搜索树只列工作区里真实存在的文件（已删除的路径不进树）、点文件行直接用编辑器打开，悬停行右侧出现复制按钮，复制其工程内相对路径（目录行也有同样的复制按钮，复制目录的相对路径；复制成功时按钮图标变绿勾约 1.2 秒作为点击反馈，变更列表与搜索树一致）；每个条目（变更列表与搜索树都算，含目录行）右侧在复制按钮旁还带一个打开按钮：文件交给系统默认关联软件打开、目录用系统文件管理器打开（走渲染层的 `ctx.os.openExternal`，传裸绝对路径；已删除的行磁盘上没有文件，不画这个按钮；没有该门或打开被拒绝时 toast 报出）。后缀在「浏览器打开」名单里的文件行（默认 `.html` / `.htm`，名单与总开关在 **Settings ▸ Plugins ▸ Git Ops** 可改，关掉开关不会清空已填的后缀；变更列表与搜索树都算）点击改用系统默认浏览器打开：走渲染层的 `ctx.os.openExternal`，传的是裸绝对路径（`file:` 形式在这一端会被改成在文件管理器里定位，且这个门在用户机器上执行，后端走 SSH 也照样开在本机）；没有该门、shell 抛错或拒绝时回落到原来的编辑器 / diff 链路；porcelain 的 XY 对里有 D 的行（含 ours-deleted 冲突）仍显示删除 diff；这个门开在运行桌面端的那台机器上，后端走 SSH 时文件不在本机，应用会提示文件缺失而不是打开它。提交/推送/拉取/放弃后同步刷新输入框上方的 coding status bar（分支 / 领先落后 / ±）。提交 / 提交并推送 / 仅推送合成一个分体按钮（主按钮执行当前默认，右侧下拉切换并把它设为新默认，每次打开面板默认「提交并推送」、不落盘；没勾文件时提交两项置灰，仅推送仍可用；右侧下拉与主按钮同色同填充（不再整块降透明度，半透明绿在深色面板上会发脏）、箭头字形用 `text-primary-foreground/80` 柔一档、固定 `w-5` 窄区；两块之间留与行内其他按钮相同的 4px 间距、各自四角独立圆角（不再贴合成一整条，间距节奏与全选 / 清空 / 放弃修改那行一致））。面板计时器全部走 `ctx.setTimeout`（重载不残留轮询）、中英文文案走 `ctx.i18n`、打开文件的编辑器 / 忽略后缀 / 浏览器打开的开关与后缀 / 轮询间隔 / 扫描深度在 **Settings ▸ Plugins ▸ Git Ops** 里配。性能与及时性：`status` 自带 `sig`（整份答案的哈希，含 index.lock / 未完成操作），面板据此跳过无变化重绘，轮询退避也改用签名判断（改名不改文件数、不改 head，以前会让面板停在一分钟前的旧状态）；`commit-info` 复用同一次 `status` 命名 diff 涉及的文件（7 → 4 个 git 进程），首次推送的远端用一次 `config --list` 读完；扫描目录 walk 30s 记忆，而「刷新」按钮传 `fresh=1` 强制重扫，新建仓库不会看不见。仓库锁、扫描缓存与 trace 放在 `gitops_state.py`（每进程只执行一次）：面板后端按路径再执行一份 `gitops.py`，两份模块共用同一张锁表 —— 否则面板提交与 agent 提交会各拿一把锁、照样撞 `index.lock`；被拒绝的提交也先把索引外改动查在 `git add` 之前，失败的提交不再把选中的路径暂存掉。REST 变更调用另有 300s 总预算：每条 git 命令按剩余时间裁剪超时，时间不够就返回「重试可从断点继续」而不再起进程 —— 面板 330s 才放弃，正是为这道兜底；已发布的子模块推送也不再为它探测 remote（40 个子模块不再每次多付 40 个进程）。REST 提交 / 推送 / 拉取 / 放弃向所有窗口广播 `plugin.git-ops.<kind>`；窗口重新获得焦点或由隐藏转可见时立即重探，终端或 TortoiseGit 里的改动无需再等轮询退避；底部状态栏新增一个 Git 按钮，一点就把面板叫出来（展开侧栏列、清掉关闭记录、前置标签页，用的是应用自己的「显示某面板」入口 `host.revealPane`），按钮上的分支与脏文件数只在面板正显示在屏幕上时才出现 —— 不为关闭状态的面板另开一轮 git 轮询，聊天底下也不会挂着过期的分支名。面板里仓库列表下方是分支切换器：显示当前分支，点开列出本地分支（**打开时才探测一次**，一次性 `git for-each-ref`，不是另开轮询），每行带 upstream 领先 / 落后（upstream 已删除的直接标出），当前分支打勾并置灰；点某一行即 `git switch` 切换 —— 分支名先对着本地分支表校验（只切已存在的本地分支，`--guess` 建分支与把字符串当选项送进 git 都不可能，命令经 `--` 送达），再按 git 自己的脏工作区策略执行（改动随之带过去，git 拒绝时把会覆盖的路径原样报出），切完丢文件索引重读状态；其下第二行是远程分支切换器：显示当前分支的 upstream（无上游显示「无上游」），点开列出 `refs/remotes`（符号别名 `origin/HEAD` 不列；本地已有同名分支的行标「本地已有」并带该本地分支的领先 / 落后），当前 upstream 打勾并置灰；点某行时本地已有同名分支就原样切过去（不 reset、不快进），否则 `git switch -c <name> --track <remote>/<branch>` 建跟踪分支并切过去，提示区分「已创建」与「已切换」；在途的 merge / rebase / cherry-pick / revert / am 与繁忙时菜单不可用（照旧用 `git_operation` 收尾）；性能细节：工作树根由磁盘判定（`_work_tree_root`），不再为它 spawn 一次 `rev-parse`；自动生成提交信息的提交把同一次 `status` 同时交给子模块规划与差异描述使用（9 → 8 个 git 进程）；面板只在自己显示在屏幕上时才轮询 —— keep-alive 面板切到别的标签后仍然挂载，以前在可见窗口后面一直 spawn git，现在随面板隐藏一起停；切换工作区只扫一次，不再重入跑两轮 `/repos`；扫描先传 `probe=0` 从磁盘出仓库列表、选中仓即读状态，其余行随后按 4 并发补状态（未读出行显示「…」），未跟踪行点击跳过 `/tgit` 探测，提交信息 / 搜索框输入不再重渲染已 memo 化的两个列表（滚动按 rAF 合帧且窗口未变不更新、文件树排序结果缓存在节点上）；面板标签页为 `uncloseable`，不显示关闭按钮，✕ / 中键 / ⌘-click / 右键 Close 行 / ⌘W 全部不作用于它（代价：含该标签的 zone 不能折叠）。面板顶部新增 Hermes 项目下拉（与桌面侧栏同源：调 core 侧栏项目树的同一个构造，聚合所有 profile 的声明项目 + 会话派生的自动项目，按文件夹合并，归档项目与无文件夹的 Home 桶不列；`?path=` 按最长文件夹前缀判归属）：手选只改面板作用的目录、不动对话；切对话即丢掉手选并自动跟随该对话的项目，仓库列表仍用于项目内的多个仓库 / 子模块。顶部「打开目录」按钮用系统文件管理器打开当前选中仓库的目录（传裸绝对路径给 `ctx.os.openExternal`，由桌面端 `shell.openPath` 打开，无该门或打开失败时 toast 报错）。输入框上方的 coding status bar（分支图标 / 分支名 / ± 与 ↑↓ 计数）点击改为调出 Git 面板 —— 用 document 捕获阶段监听拦下这三个 core 点击目标（不再打开 core 的审查面板；行内 kebab / 分支 chip / 复制按钮行为不变），面板已显示在屏幕上时改为沿面板边缘闪两下主题强调色（inset 环、不重排布局，系统「减少动效」时不闪），分支行上方新增本分支远端下拉：显示推送实际解析到的远端，一次选择同时写入 `branch.<name>.pushRemote` 与 upstream（只写 git 自己的配置，之后 push / pull 不会再指向两个远端；推送与拉取不一致的老仓库在行上分别标「推送」「拉取上游」）；`git_push` / `git_pull` 增加可选 `remote`，`GET /remotes` 列出远端与活跃的推拉远端、`POST /remote` 统一本分支远端，push 的校验改为对着实际推送的远端（不再比对 `@{u}`，pushDefault 与 upstream 打架时不会再误报未确认）；右侧打开按钮支持按后缀指定软件：设置页新增「按后缀指定软件」列表（每行：后缀输入框 + 软件下拉（Winc / VS Code / Visual Studio），支持添加 / 编辑 / 删除；旧版 `后缀=软件` 逗号字符串记录读取时自动迁移），命中后缀的文件经 `POST /open` 用该编辑器打开，未命中、目录与 /open 失败仍走系统默认程序。 |

## 安装

```bash
hermes plugins install chengyimingvb/HermesPlugins/veneer
hermes plugins install chengyimingvb/HermesPlugins/plugin-importer
```

装完在桌面端 **Settings → Plugins** 里打开插件（包内 desktop 半边默认关闭）。卸载：`hermes plugins remove <id>`。

需要可复现的安装（锁到某个提交，`hermes plugins list` 不再报 `provenance: drift`）时加 `--ref <40 位 SHA>`：

```bash
hermes plugins install chengyimingvb/HermesPlugins/veneer --ref <commit-sha>
```

也可以手动把 `<id>/desktop/plugin.js` 拷到 `$HERMES_HOME/desktop-plugins/<id>/plugin.js`（开发时用下面的同步脚本）。应用对 `desktop-plugins/` 根目录有 fs watch，新目录出现即自动加载，无需手动 Reload。

## 结构

```
<id>/
  plugin.yaml        # 清单：name / version / description / requires_hermes / capabilities
  desktop/plugin.js  # 全部逻辑（单文件 ESM，仅 import @hermes/plugin-sdk / react）
  README.md
veneer/
  src/veneer.js        # 壳：七个子开关、i18n 命名空间合并、模块作用域与启停
  src/{bubble-layout,bubble-process,sidebar-toolkit,chat-switch-fade,newchat,tabs,quick-commands}.js   # 模块源码
  desktop/plugin.js  # 生成物：壳 + 七个工厂函数（改 src 后 node tools/build-veneer.mjs）
tools/
  sync-desktop-plugins.mjs   # 开发同步：仓库 → 桌面端根目录 + 已装插件的 Python 半边（见下；veneer 自动重建）
  build-veneer.mjs             # veneer 构建：veneer/src/*.js → veneer/desktop/plugin.js
  test-plugins.mjs           # 测试门：静态检查 + 用假时钟直接驱动已发布的逻辑
```

## 开发：改完仓库一条命令生效

```bash
node tools/sync-desktop-plugins.mjs                  # 刷新已装在桌面端的插件（不安装新的）
node tools/sync-desktop-plugins.mjs veneer          # 点名同步 / 首次拷入（自动先重建 desktop/plugin.js）
node tools/sync-desktop-plugins.mjs --watch           # 保存即同步（Ctrl-C 退出）
node tools/sync-desktop-plugins.mjs --home <PATH>     # 非默认 HERMES_HOME（也可传 profile 目录）
```

把插件同步到装好的位置并只改写有差异的文件，两条腿一次到位：

- `desktop/` → `<HERMES_HOME>/desktop-plugins/<id>/`（应用监听那份拷贝，`register()` 随即重跑）
- Python 半边（`__init__.py` / `plugin.yaml` / `dashboard/`）→ `<HERMES_HOME>/plugins/<id>/`，仅在该包已安装时写；`tests/`、`__pycache__` 不部署

应用自己监听那份拷贝，`register()` 随即重跑 —— 不用 Reload，不用重启。
`desktop-plugins/<id>/` 带 `.hermes-package.json` 时归应用管（`hermes plugins install` 托管的包）：脚本读 marker 的 `source`（形如 `<...>/plugins/<id>/desktop`）而不直接写被应用接管的桌面副本 —— 把仓库的 `desktop/` 写进该 `source`，Python 半边写进 `source` 的父目录（另如 `<home>/plugins/<id>` 存在且与它不同，也一并写）；marker 读不了、`source` 非法或目录不存在时报错且不改任何文件。
`--home` 指向 profile 目录（`.../profiles/<p>`）时，桌面半边仍写共享的 `<hermes 根>/desktop-plugins/`（应用不读 `<profile>/desktop-plugins/`），Python 半边写该 profile 的 `plugins/<id>/`。

- 不点名时只刷新**已存在**于桌面端根目录的插件，缺的打 `not installed`；要点名才会拷入，免得顺手装上没打算装的插件。
- 不能用软链代替：仓库放在 `<id>/desktop/plugin.js`，加载器读 `<root>/<id>/plugin.js`，两者不同构。

## 校验

```bash
hermes plugins validate ./veneer
node tools/build-veneer.mjs
```

`veneer` 里 `sidebar-toolkit` / `bubble-process` 模块与原先一样会报 `desktop surface — app DOM reach`（`document.querySelector` 触达核心 DOM）：自装可用，上官方 catalog 前需要 SDK 正路；`bubble-layout` 的 `<style>` 用核心 markup 选择器仍带 rule 8 ⚠ 复核提示。
`plugin-importer` 通过（带 private import ⚠：Profile 列表走核心 `hermes_cli.profiles.list_profile_names` / `get_profile_dir`；Python 半边启用调用核心 `hermes_cli.plugins_cmd` / `hermes_cli.plugins_activation`，与 `plugins.manage toggle` 同一套事务写入，并按目标 profile 用 `hermes_constants.set_hermes_home_override` 临时切 HERMES_HOME；桌面半边只在插件 SDK 面内）。

## 测试

```bash
node tools/test-plugins.mjs              # 全部插件
node tools/test-plugins.mjs veneer             # 指定插件（静态部分 + 生成一致性 + 子开关）
```

无依赖、无浏览器，两层：

1. **静态** —— 每个 `<id>/desktop/plugin.js` 能否按 ES module 解析、`import` 是否只用了加载器能解析的三个包
   （`react` / `react/jsx-runtime` / `@hermes/plugin-sdk`）、是否纯 LF、**有没有忘记删的调试探针**；
   `plugin.yaml` 的 `name` 是否等于目录名。`requires_hermes` 只给 WARN（加载器不读它）。`veneer` 还校验 `desktop/plugin.js` 与 `veneer/src` 一致、七个工厂都在、子开关能单独拆卸对应模块。
2. **逻辑** —— 把**已发布源码**里的片段抽出来直接驱动（不是手抄一份镜像）：
   `bubble-layout` 的注入 CSS 契约与颜色偏好（只作用于 Portal 对话列、排除 HUD、选择器压过核心 unlayered 规则、气泡铺满 / 经典外观 / 文字左对齐、附件与悬停尾按钮位置、无 `!important`；填充链：自定义底色 → 强调色强度 → 叠加色与强度 → 透明度；校验、拒绝注入、存储读写与回退）。
   `bubble-process` 的注入 CSS（工具行与核心状态行限定在 `data-slot="thread"` 对话列内隐藏、写死作用域不命中 Agents 页等其它复用 `tool-block` 的界面，两开关独立、关掉不输出规则；思考行无条件隐藏；「已工作 x 分 x 秒」时间行保留但只读、去掉展开把手）、状态行文案中性（无工具名 / 命令 / 预览，`tool.generating` / `tool.progress` 只刷新回合闩）、偏好校验与夹边界、回合闩（工具在飞时保持打开、静默到 `settleMs` 才收起）、回合中发出新消息挂载的空 turn-pair 不会夺走运行对的当前对（状态行不跳到空对上；运行对不只按 `data-message-streaming` 判运行，工具执行 / 等待批准等非流式忙碌态同样算；旧回合封存后最新对才接管）、按对打的 `data-bp-live` 标记机制已移除。

跑完打印 `ALL PASS` / `N FAILURE(S)` 并给出退出码。

**真机那一半跑不了无头**（打包版不开 CDP）：做法是让插件自己 `console.error('[<tag>] …')`，
再 `grep '<tag>' "$HERMES_HOME/logs/desktop.log"` —— 每个插件 README 的实现要点里都有具体样例。

## 兼容性

Hermes 0.22.7 桌面端（打包版）实测。SDK 面：`ctx.register` / `ctx.onEvent` / `ctx.onDispose` / `ctx.storage` / `atom` / `useValue` / `host.state` / `Button` / `Codicon` / `Tip` / `GHOST_ICON_BTN`。

## License

MIT
