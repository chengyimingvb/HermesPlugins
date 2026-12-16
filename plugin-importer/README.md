# plugin-importer

从本地目录批量导入插件：**两半都导、同名覆盖、自动启用**。入口在 **Settings ▸ Plugins ▸ Plugin importer**。

## 行为

页面上填写或选择插件目录（目录下每个插件是一个含 `plugin.yaml` 的子目录），点「导入全部插件」：

| 半边 | 来源判定 | 目标 |
|---|---|---|
| 桌面半边 | `<子目录>/desktop/plugin.js` | `<根 HERMES_HOME>/desktop-plugins/<name>/`（整个 `desktop/` 复制，同名覆盖） |
| Python 半边 | `<子目录>/__init__.py` | 当前 profile 的 `<HERMES_HOME>/plugins/<name>/`；默认根下已有同名包时同步更新一份（跳过 `tests` / `__pycache__` / `node_modules` / `.git` / `.venv`） |

- `<name>` 取 `plugin.yaml` 的 `name`（缺省用目录名），非法名（含 `/`、`..`、Windows 设备名等）报错跳过。
- 没有 `plugin.yaml` 的子目录列入「忽略」；既没有 `desktop/plugin.js` 也没有 `__init__.py` 的列为跳过说明。
- 桌面半边带 `.hermes-package.json` 标记（统一安装包）时，除写 `desktop-plugins/<name>/` 外，还把 `desktop/` 同步写进标记 `source` 指向的包内目录，避免应用把旧版本覆盖回来。
- 自动启用：
  - Python 半边写入当前 profile `config.yaml` 的 `plugins.enabled`（与 `plugins.manage toggle` 同一套事务写入），并尽力通知运行中的网关重载插件（`gateway_reloaded` 回报）。
  - 桌面半边新目录由应用的 fs-watch 自动加载；`defaultEnabled` 非 false 的插件无需任何开关。**若某插件曾被手动关闭**（渲染层 `pluginDecisions` 为 false，SDK 明确只读、不允许插件互相关开关），结果里会提示去 **Capabilities ▸ Plugins** 重新打开。

## 页面

- 目录输入框（记住上次目录，`ctx.storage`）
- 「选择目录…」：`ctx.os.pickOpenPath` 透传 `directories: true`，走 Electron 的目录对话框；老版本桌面端无该能力时会提示直接填路径
- 「导入全部插件」：`POST /api/plugins/plugin-importer/import`，返回逐条结果（两半状态、目标路径、启用失败、解析错误、忽略目录）

## 后端

`dashboard/plugin_api.py`：`POST /import` `{"directory": "..."}` → `{"ok": true, "data": {...}}` / `{"ok": false, "error": "..."}`。

启用 Python 半边调用了核心内部模块 `hermes_cli.plugins_cmd` / `hermes_cli.plugins_activation`（`hermes plugins validate` 会给 private import 警告，不阻断）。

## 测试

```bash
python plugin-importer/tests/test_importer.py     # 后端副本/扫描/启用链路（沙盒目录，不碰真实配置）
node tools/test-plugins.mjs plugin-importer       # 静态门
hermes plugins validate ./plugin-importer
```

## 限制

- 只识别 `plugin.yaml` 原生清单；Agent Plugins 的 `plugin.json` 便携包不在范围内。
- 不删除目标里多出来的旧文件（只覆盖同名文件）。
- Python 半边首次加载到运行中的网关依赖网关响应重载；若未响应，结果会提示重启网关后生效。
