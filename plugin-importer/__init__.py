"""plugin-importer — 从本地目录批量导入插件（桌面半边 + Python 半边）。

功能全部在 dashboard/plugin_api.py（POST /import）与 desktop/plugin.js
（Settings ▸ Plugins 页）两半里；register() 不注册工具、钩子或提供者。
"""

from __future__ import annotations


def register(ctx) -> None:  # noqa: ARG001 - dashboard + desktop halves only
    return None
