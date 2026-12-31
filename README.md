# HermesPlugins

三个可单独安装的 Hermes 桌面插件。Git Ops 和 Plugin importer 还带有 Python 后端。

| 插件 | 主要功能 | 使用入口 |
| --- | --- | --- |
| [Git Ops](./git-ops/README.md) | 多仓库状态、文件搜索、分支与远端、提交和推拉、冲突处理、按路径放弃修改、行末复制路径或名称，以及 10 个 Agent 工具 | 右侧 Git 面板、底部 Git 按钮或输入框上方的分支与变更计数 |
| [Plugin importer](./plugin-importer/README.md) | 批量导入本地插件，共用桌面文件，按 Profile 复制并启用 Python 包，逐项显示结果 | Settings → Plugins → Plugin importer |
| [Veneer](./veneer/README.md) | 对话气泡、过程状态、侧栏、切换动画、关闭其他标签、新建对话反馈、快捷指令，七项可独立开关 | Settings → Plugins → Veneer |

## 安装

在仓库根目录执行所需的命令即可安装本地版本。

```bash
hermes plugins install ./git-ops
hermes plugins install ./plugin-importer
hermes plugins install ./veneer
```

从 GitHub 安装时，把路径换成 `chengyimingvb/HermesPlugins/<插件名>`。需要固定版本时附加 `--ref <40 位提交 SHA>`。安装后在桌面端 **Settings → Plugins** 检查开关。卸载可运行 `hermes plugins remove <插件名>`。

- Git Ops 需要系统 Git。**放弃修改会删除选中的新文件**。Git 只按整个目录报告的未跟踪嵌套仓库会跳过，请进入对应仓库选择文件。
- Plugin importer 会覆盖同名插件并启用选中 Profile 的 Python 包。只导入可信目录。Profile 选择不影响共用的桌面文件。
- Veneer 修改桌面显示和输入交互，关闭模块会清理相应的样式、监听和定时器。已有旧版外观设置可自动迁移。

## 开发

每个插件以 `plugin.yaml` 为清单，桌面入口为 `desktop/plugin.js`。Git Ops 和 Plugin importer 直接编辑这个文件，后端位于各自的 `__init__.py` 和 `dashboard/`。Git Ops 的 Git 逻辑在 `gitops.py`，进程内共享状态在 `gitops_state.py`。

Veneer 的源码在 `veneer/src/`，修改后使用 `node tools/build-veneer.mjs` 生成单文件入口。桌面加载器只解析 `@hermes/plugin-sdk`、`react` 和 `react/jsx-runtime`。

### 同步到本机

```bash
node tools/sync-desktop-plugins.mjs
node tools/sync-desktop-plugins.mjs veneer
node tools/sync-desktop-plugins.mjs --watch
node tools/sync-desktop-plugins.mjs --home <PATH> git-ops
```

- 不指定名称时只刷新已有桌面副本。指定名称可首次复制桌面文件。Python 包只更新已安装的目录，完整安装请用上面的安装命令。
- 默认使用 `HERMES_HOME`，也可以传 `--home`。若指向 `<根>/profiles/<名称>`，桌面文件仍放在共享的 `<根>/desktop-plugins/<插件名>/`，Python 文件更新到所选 Profile 的 `plugins/<插件名>/`。
- 桌面目录有 `.hermes-package.json` 时，脚本将桌面文件写到标记中 `source` 指向的包内 `desktop/`，由应用更新受管副本。包根与当前 Profile 的安装目录不同且均已存在时，两处都更新。标记须指向该 Hermes 根内的有效包目录。
- 每个插件写入前检查所有目标路径。跳过测试、缓存和源目录中的链接。遇到异常标记或目标路径中的链接会停止对应插件的同步。只替换内容有变化的文件，不删除目标中多余的文件。
- `--watch` 监听各插件的桌面脚本、Python 源码、清单及新目录。仅同步 Veneer 时才构建它。每个插件写入前，Node.js 会解析桌面入口并检查静态导入和转导出。入口为空、语法错误、依赖超出宿主支持范围或构建失败时，该插件的桌面和 Python 副本均保留原版。修正后保存即可继续同步。

### 测试

```bash
node tools/test-plugins.mjs
node tools/test-plugins.mjs git-ops
node tools/test-plugins.mjs --python
```

前两条只需 Node.js。全量默认检查三个插件的清单、语法、允许的依赖、Veneer 产物一致性和模拟宿主下的交互，还会在临时目录运行同步工具。传插件名可以单独检查桌面脚本。

`--python` 另跑所选插件的后端测试，需要 Git 和安装了 FastAPI、HTTPX、PyYAML 的 Python。可以通过 `PYTHON` 指定解释器。若已安装 uv，可以直接运行完整测试。

```bash
uv run --with fastapi --with httpx --with pyyaml node tools/test-plugins.mjs --python
```

测试使用临时 Git 仓库、本地远端和隔离的 Profile。模拟宿主无法验证打包版 Electron 的实际布局、系统文件关联、网关重载或宿主 DOM 改版。

### 兼容性和校验

仓库原有的桌面适配基线是 Hermes 0.22.7。用 `hermes plugins validate ./<插件名>` 检查当前宿主的发布规则。

- Git Ops 的项目归属和 Plugin importer 的 Profile 枚举、启用使用 Hermes 内部接口，官方校验会给出兼容性警告。
- Veneer 的过程行、快捷指令等模块需要读取宿主 DOM，当前无法通过官方目录的 `desktop surface` 检查。升级 Hermes 后需复核这些交互。

## License

[MIT](./LICENSE)
