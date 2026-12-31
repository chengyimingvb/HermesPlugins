# plugin-importer

从本地目录批量导入插件：**两半都导、同名覆盖、自动启用**。入口在 **Settings ▸ Plugins ▸ Plugin importer**。

## 行为

页面上填写或选择插件目录（目录下每个插件是一个含 `plugin.yaml` 的子目录），勾选要装到哪些 profile，点「导入全部插件」：

| 半边 | 来源判定 | 目标 |
|---|---|---|
| 桌面半边 | `<子目录>/desktop/plugin.js` | `<根 HERMES_HOME>/desktop-plugins/<name>/`（**全局共用**，整个 `desktop/` 复制，同名覆盖） |
| Python 半边 | `<子目录>/__init__.py` | **只写勾选的 profile** 的 `<profile home>/plugins/<name>/`，逐个写入该 profile 的 `plugins.enabled`（跳过 `tests` / `__pycache__` / `node_modules` / `.git` / `.venv`）；不勾选就不装、也不动默认根下已有同名包 |

- `plugin.yaml` 顶层须为键值映射。省略 `name` 时使用目录名，显式填写时须为非空字符串。纯数字或容易被 YAML 识别为布尔值的名称请加引号。清单格式不符、名字含路径分隔符或使用 Windows 设备名时，跳过该目录并报告错误。
- 扫描只认目录下的普通子目录：隐藏目录和 `tests` / `__pycache__` / `node_modules` / `.git` / `.venv` 等（`_SKIP_DIRS`，Windows 下大小写不敏感）直接跳过（不列进「忽略」，即使里面有 `plugin.yaml` 也不导入）；符号链接和 Windows 目录 junction（reparse point，Python 3.11/3.12+ 都识别）都不跟随，链接形式的 `plugin.yaml` / `desktop/` / `__init__.py` 不接受（README 承诺不跟随链接）。
- 两个子目录声明同一个 `name` 时（去重比较对大小写不敏感，与 Windows 目标目录一致）先出现的（按目录名排序）导入，后者跳过并在 `errors` 里报一条带两个目录名的重复错误，`items` 里只出现一次；前一个目录没有可用半边或导入失败时不占用名字，后面同名目录仍会被导入。
- 没有 `plugin.yaml` 的子目录列入「忽略」；既没有 `desktop/plugin.js` 也没有 `__init__.py` 的列为跳过说明。
- 统一安装包只认桌面目标目录原有的 `.hermes-package.json`。导入源中 `desktop/` 下的同名标记不会写入任何副本。标记中的 `source` 必须是 Hermes 根目录内已存在的 `…/plugins/<name>/desktop` 绝对路径。校验通过后，除更新全局桌面副本外，还会更新这个包内目录，避免应用恢复旧版本。标记无效会中止该插件的桌面复制，Python 半边仍可单独处理。
- 自动启用：
  - Python 半边逐 profile 写入该 profile `config.yaml` 的 `plugins.enabled`（与 `plugins.manage toggle` 同一套事务写入，写入时用 `set_hermes_home_override` 临时切到目标 profile、结束复位），并尽力通知该 profile 运行中的网关重载插件（`reload_needed`、`gateway_reloaded`、`pendingReload` 回报）。`enable.changed` 只表示这次是否真的写入了配置；`enable.reload_needed` 表示网关是否需要重载（配置写入，或本次有 Python 半边文件被拷入该 profile，即使插件早已启用也照算）。重载只按 `reload_needed` 触发，结果里的「网关未确认重载」提示也按它显示：重复导入已启用且文件无变化的插件时两者都为 `false`，不通知网关重载也不提示；已启用但 Python 半边被更新覆盖时 `changed: false`、`reload_needed: true`，仍会通知重载。`pendingReload` 只列需要重载且未确认的 profile。`plugins.isolation: host` 等托管 scope 拒绝切 profile 时，该 profile 的启用记为失败并列出原因。
  - 桌面半边新目录由应用的 fs-watch 自动加载；`defaultEnabled` 非 false 的插件无需任何开关。**若某插件曾被手动关闭**（渲染层 `pluginDecisions` 为 false，SDK 明确只读、不允许插件互相关开关），结果里会提示去 **Capabilities ▸ Plugins** 重新打开。

## 页面

- 目录输入框（记住上次目录，`ctx.storage`）
- 「选择目录…」：`ctx.os.pickOpenPath` 透传 `directories: true`，走 Electron 的目录对话框；老版本桌面端无该能力时会提示直接填路径
- 进入页面后通过 `GET /profiles` 读取列表，默认全选。多个 Profile 时可用「仅当前」和「全选」快速切换，至少保留一个。列表读取失败或为空时可点「重新读取 Profile」，重试期间暂停导入。读取失败后直接导入会进入兼容模式，安装到当前 Profile，同时更新默认根下已有的同名包。
- 「导入全部插件」调用 `POST /api/plugins/plugin-importer/import`。结果按插件列举每个 Profile 的写入状态和路径。桌面复制、包内同步、单个 Profile 复制或启用失败均会显示警告。其余插件和 Profile 继续处理。
- 导入期间显示忙碌状态并锁定选择。收到结果后即可继续操作，无需等待桌面通知。再次编辑目录时保留上次的结果，长列表中屏幕外的条目按需绘制。

## 后端

`dashboard/plugin_api.py`：
- `GET /profiles` → `{"ok": true, "data": {"profiles": [{"name", "path", "active"}], "active": "..."}}`（核心 `hermes_cli.profiles.list_profile_names` / `get_profile_dir`）
- `POST /import` `{"directory": "...", "profiles": ["fronter", ...]}` → `{"ok": true, "data": {...}}` / `{"ok": false, "error": "..."}`；`profiles` 缺省时退回旧行为（当前 profile，外加默认根下已有同名包同步一份）

启用 Python 半边调用了核心内部模块 `hermes_cli.plugins_cmd` / `hermes_cli.plugins_activation` / `hermes_constants`（`hermes plugins validate` 会给 private import 警告，不阻断）。

## 测试

```bash
python plugin-importer/tests/test_importer.py     # 后端副本/扫描/启用链路（沙盒目录，不碰真实配置）
node tools/test-plugins.mjs plugin-importer       # 桌面脚本、Profile 选择和结果展示
hermes plugins validate ./plugin-importer
```

## 限制

- 桌面半边是全局的（所有 profile 共用 `desktop-plugins`），profile 多选只管 Python 半边。
- 只识别 `plugin.yaml` 原生清单；Agent Plugins 的 `plugin.json` 便携包不在范围内。
- 同一插件的 Python 源文件清单由各 Profile 复用，逐目标按内容比较。仅生成了 `__pycache__` 时跳过替换，避免重复重载。文件大小和修改时间未变的内容修改仍能识别。
- 每个目标目录单独暂存，再用两次改名换入。读源失败会停止该次替换，换入失败会尝试还原旧目录。回滚失败时保留 `.backup-*` 副本，错误信息中会列出其完整路径。同进程内按插件串行写入，已成功的其他目标独立保留。检查范围包括 Hermes 根目录、根下的 Profile 路径和待替换目录。发现链接、目录 junction 或无法读取路径信息时拒绝该目标。源和目标目录嵌套时拒绝替换，已在原位的 Python 包可直接启用。
- Python 半边首次加载到运行中的网关依赖网关响应重载；若未响应，结果会提示重启网关后生效。
