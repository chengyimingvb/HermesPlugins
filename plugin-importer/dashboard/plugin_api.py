"""plugin-importer dashboard backend: mounted at /api/plugins/plugin-importer/.

GET /profiles
    列出可勾选的 profile（``default`` + 存活的命名 profile），标出当前请求所属的那个。

POST /import  {"directory": "<本地插件目录>", "profiles": ["<profile 名>", ...]}
    扫描该目录下每个含 ``plugin.yaml`` 的子目录，两半都导入、同名覆盖、自动启用：
      * 桌面半边 ``desktop/`` → ``<根 HERMES_HOME>/desktop-plugins/<name>/``
        （所有 profile 共用的全局目录，应用监听它，新目录/新文件自动加载；带
        ``.hermes-package.json`` 标记的目录把桌面文件同步写进标记指向的包内
        ``desktop/``，避免被覆盖回去）。
      * Python 半边（含 ``__init__.py``）→ **只在 ``profiles`` 勾选的那些** profile 的
        ``plugins/<name>/``，并逐个把 ``<name>`` 写进该 profile ``config.yaml`` 的
        ``plugins.enabled``、通知其运行中的网关重新发现插件。``profiles`` 缺省时沿用
        旧行为：当前请求作用域的 profile，默认根下已有同名包时再同步更新一份。
    返回 ``{"ok": true, "data": {...}}`` 或 ``{"ok": false, "error": "..."}``。

Python 半边的启用走核心的 ``plugins_cmd`` / ``plugins_activation``（内部模块，仅
validate 警告），与 `plugins.manage toggle` 是同一套事务写入；副本逻辑不依赖它们。
"""

from __future__ import annotations

import json
import logging
import os
import re
import shutil
import stat
import tempfile
import threading
from pathlib import Path
from typing import Any
from weakref import WeakValueDictionary

from fastapi import APIRouter, Body

router = APIRouter()
logger = logging.getLogger(__name__)

_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*$")
_WINDOWS_DEVICE = re.compile(r"^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|CLOCK\$|COM[0-9¹²³]|LPT[0-9¹²³])(?:\..*)?$", re.IGNORECASE)
_SKIP_DIRS = frozenset({"tests", "__pycache__", "node_modules", ".git", ".venv", ".mypy_cache", ".pytest_cache"})
_SKIP_DIRS_NORMCASE = frozenset(os.path.normcase(s) for s in _SKIP_DIRS)
# Python 3.12+ exposes Path.is_junction / os.path.isjunction; 3.11 has neither. Probed
# once at import so tests can simulate a 3.11 interpreter by flipping these off.
_HAS_PATH_IS_JUNCTION = callable(getattr(Path, "is_junction", None))
_HAS_OS_ISJUNCTION = callable(getattr(os.path, "isjunction", None))
_FILE_ATTRIBUTE_REPARSE_POINT = getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0x400)
_MARKER = ".hermes-package.json"
_SWAP_LOCKS: WeakValueDictionary[str, threading.RLock] = WeakValueDictionary()
_SWAP_LOCKS_GUARD = threading.Lock()


def _dst_lock(dst: Path) -> threading.RLock:
    """One lock per destination tree: concurrent imports of different plugins no longer wait on each other."""
    key = os.path.normcase(str(dst))
    with _SWAP_LOCKS_GUARD:
        lock = _SWAP_LOCKS.get(key)
        if lock is None:
            lock = threading.RLock()
            _SWAP_LOCKS[key] = lock
        return lock


def _hermes_homes() -> tuple[Path, Path]:
    """``(active profile home, default root home)``：请求作用域决定 active（``?profile=`` 绑定 HERMES_HOME）。"""
    from hermes_constants import get_default_hermes_root, get_hermes_home

    return Path(get_hermes_home()), Path(get_default_hermes_root())


def _profile_names() -> list[str]:
    """可勾选的 profile 名（``default`` + 存活的命名 profile）。"""
    from hermes_cli.profiles import list_profile_names

    return list(list_profile_names())


def _profile_home(name: str) -> Path:
    """profile 名 → 它的 HERMES_HOME 目录。"""
    from hermes_cli.profiles import get_profile_dir

    return Path(get_profile_dir(name))


def _home_label(home: Path) -> str:
    """展示用的 profile 名（判定不出时用 ``current``）。"""
    try:
        from hermes_constants import profile_name_for_home

        return profile_name_for_home(home) or "current"
    except Exception:  # noqa: BLE001 - 纯展示标签
        return "current"


def _selected_profiles(names: object) -> list[tuple[str, Path]]:
    """校验勾选的 profile 名并解析为 ``[(name, home)]``；未知/空选集抛 ``ValueError``。"""
    if not isinstance(names, list):
        raise ValueError("profiles 必须是 Profile 名数组")
    known = set(_profile_names())
    picked: list[tuple[str, Path]] = []
    seen: set[str] = set()
    for raw in names:
        if not isinstance(raw, str):
            raise ValueError(f"Profile 名必须是字符串: {raw!r}")
        name = raw.strip()
        if not name:
            raise ValueError("Profile 名不能为空")
        if name not in known:
            raise ValueError(f"未知的 Profile: {name}")
        if name in seen:
            continue
        seen.add(name)
        picked.append((name, _profile_home(name)))
    if not picked:
        raise ValueError("请至少勾选一个 Profile")
    return picked


def _push_home(home: Path | None):
    """把当前请求的 HERMES_HOME 临时指向 ``home``（context-local 覆盖，不改进程环境；None = 保持当前 profile）。"""
    if home is None:
        return None
    from hermes_constants import set_hermes_home_override

    return set_hermes_home_override(home)


def _pop_home(token) -> None:
    if token is None:
        return
    from hermes_constants import reset_hermes_home_override

    reset_hermes_home_override(token)


def _valid_name(raw: object) -> str:
    name = str(raw or "").strip()
    if (not name or not _NAME_RE.fullmatch(name) or name.endswith(".")
            or name.upper() in ("CON", "PRN", "AUX", "NUL") or _WINDOWS_DEVICE.match(name)):
        raise ValueError(f"无效的插件名: {raw!r}")
    return name


def _read_manifest(plugin_dir: Path) -> dict[str, Any]:
    text = (plugin_dir / "plugin.yaml").read_text(encoding="utf-8-sig")
    return _parse_manifest(text)


def _parse_manifest(text: str) -> dict[str, Any]:
    try:
        from hermes_yaml import safe_load
    except ImportError:  # pragma: no cover - only outside a Hermes checkout
        import yaml as _yaml

        safe_load = _yaml.safe_load
    data = safe_load(text)
    return data if isinstance(data, dict) else {}


def _is_reparse_link(path: Path) -> bool:
    """True for a symlink or a Windows directory junction (reparse point).

    ``Path.is_symlink()`` is False for an NTFS junction, so checking only symlinks let
    a junction carry an outside directory into the scan/copy path. ``Path.is_junction``
    and ``os.path.isjunction`` only exist on Python 3.12+; on 3.11 + Windows fall back
    to the reparse-point attribute from ``os.lstat`` (available since Python 3.5).
    """
    try:
        if path.is_symlink():
            return True
        if _HAS_PATH_IS_JUNCTION and path.is_junction():
            return True
        if _HAS_OS_ISJUNCTION and os.path.isjunction(path):
            return True
    except OSError:
        # Fall through to lstat: a transient error on is_symlink must not hide a
        # real directory from the scan, and a Windows reparse point is still
        # visible on the file attributes.
        pass
    if os.name == "nt":
        try:
            attrs = getattr(os.lstat(path), "st_file_attributes", 0)
        except OSError:
            return False
        if attrs & _FILE_ATTRIBUTE_REPARSE_POINT:
            return True
    return False


def _is_skipped_dir(name: str, skip: frozenset[str]) -> bool:
    """True when ``name`` is a junk directory; case-insensitive on Windows."""
    if not skip:
        return False
    if name in skip:
        return True
    if skip is _SKIP_DIRS:
        return os.path.normcase(name) in _SKIP_DIRS_NORMCASE
    return os.path.normcase(name) in {os.path.normcase(s) for s in skip}


def _check_target(home: Path, target: Path) -> None:
    """Never follow a link below a trusted home when reading or replacing a package."""
    current = home
    for part in target.relative_to(home).parts:
        if part == "..":
            raise ValueError(f"目标路径越界: {target}")
        current /= part
        if _is_reparse_link(current):
            raise ValueError(f"目标路径包含链接: {current}")


def _collect_files(src: Path, skip: frozenset[str], *, destination: bool = False,
                   reserved: str | None = None) -> list[tuple[str, Path]]:
    """Scan without following links. An incomplete scan must never drive a replacement."""
    found: list[tuple[str, Path]] = []
    reserved = os.path.normcase(reserved) if reserved else None
    pending = [src]
    while pending:
        base = pending.pop()
        # Unlike os.walk's default behaviour, scandir propagates unreadable directories.
        # DirEntry also caches Windows file attributes, including the junction bit.
        with os.scandir(base) as entries:
            children = sorted(entries, key=lambda entry: entry.name)
        for entry in children:
            path = base / entry.name
            rel = path.relative_to(src).as_posix()
            if reserved and os.path.normcase(rel) == reserved:
                continue
            info = entry.stat(follow_symlinks=False)
            if stat.S_ISLNK(info.st_mode) or getattr(info, "st_file_attributes", 0) & _FILE_ATTRIBUTE_REPARSE_POINT:
                if destination:
                    raise ValueError(f"目标目录包含链接: {path}")
                logger.warning("skip link %s", path)
                continue
            if stat.S_ISDIR(info.st_mode):
                if not _is_skipped_dir(entry.name, skip):
                    pending.append(path)
            elif stat.S_ISREG(info.st_mode):
                found.append((rel, path))
    return found


def _same_bytes(source: Path, target: Path) -> bool:
    # filecmp.cmp caches by size + mtime even with shallow=False. Editors and
    # extracted archives can preserve both while changing the actual contents.
    with source.open("rb") as left, target.open("rb") as right:
        while True:
            chunk = left.read(128 * 1024)
            if chunk != right.read(128 * 1024):
                return False
            if not chunk:
                return True


def _sync_dir(src: Path, dst: Path, *, skip: frozenset[str] = frozenset(),
              preserve: tuple[str, ...] = (), files: list[tuple[str, Path]] | None = None) -> list[str]:
    """Make ``dst`` the exact contents of ``src`` with a staged swap; return the changed paths.

    The old loop copied file over file in place: the desktop half sits under the app's
    fs-watch, so a reload could fire while half the files were still the previous version,
    and a mid-copy exception left a mangled plugin with no way back. Everything is copied
    into a sibling staging directory first and swapped in with two renames; the previous
    directory is removed only after the new one is in place. ``preserve`` names files that
    live only in the destination (the package marker) and are carried across the swap.
    A destination already equal to the source (same file set, same bytes) is not touched,
    so a repeated import over the same directory triggers no reload at all.

    Compare + stage + swap for one destination run under that destination's lock so two
    concurrent imports of the same target cannot race the renames (Windows raises
    FileExistsError). Different plugins copy in parallel.
    On any failure the previous directory is rolled back when possible. The backup is
    removed in ``finally`` after a success or a completed rollback; if the rollback
    rename itself fails, the backup is kept because it is then the only copy of the old
    tree (never silently discarded).
    """
    with _dst_lock(dst):
        if _is_reparse_link(dst) or _is_reparse_link(src):
            raise ValueError(f"不能同步链接目录: {src} → {dst}")
        source_root, target_root = src.resolve(), dst.resolve()
        if source_root == target_root:
            return []
        if target_root in source_root.parents or source_root in target_root.parents:
            raise ValueError(f"源和目标目录重叠: {src} → {dst}")
        if files is None:
            files = _collect_files(src, skip)
        protected = {os.path.normcase(name) for name in preserve}
        if protected:
            files = [(rel, path) for rel, path in files if os.path.normcase(rel.split("/")[0]) not in protected]
        wanted = {rel for rel, _ in files}
        # The gateway regenerates __pycache__ on load. It alone must not trigger
        # another replacement and reload on an otherwise identical import.
        ignored = frozenset({"__pycache__"}) if "__pycache__" in skip else frozenset()
        existing = dict(_collect_files(dst, ignored, destination=True)) if dst.exists() else {}
        changed = [rel for rel, source in files
                   if rel not in existing or not _same_bytes(source, existing[rel])]
        stale = sorted(rel for rel in existing.keys() - wanted if os.path.normcase(rel) not in protected)
        if not changed and not stale:
            return []
        dst.parent.mkdir(parents=True, exist_ok=True)
        stage = Path(tempfile.mkdtemp(prefix=f".{dst.name}.staging-", dir=str(dst.parent)))
        backup = stage.with_name(stage.name.replace(".staging-", ".backup-"))
        moved_old = False
        swapped = False
        rolled_back = False
        try:
            for rel, source in files:
                target = stage / rel
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(source, target)
            for name in preserve:
                kept = dst / name
                if kept.is_file() and not (stage / name).exists():
                    shutil.copyfile(kept, stage / name)
            if dst.exists():
                os.rename(dst, backup)
                moved_old = True
            try:
                os.rename(stage, dst)
                swapped = True
            except OSError:
                if moved_old and not dst.exists():
                    os.rename(backup, dst)
                    rolled_back = True
                raise
        except BaseException:
            shutil.rmtree(stage, ignore_errors=True)
            raise
        finally:
            # Keep the backup only when a rollback was needed and failed: it is then the
            # sole copy of the previous tree. After success or a completed rollback the
            # backup is stale (or already renamed back) and is dropped.
            if moved_old and not swapped and not rolled_back and backup.exists():
                logger.warning("plugin-importer: rollback failed, keeping backup %s", backup)
            elif moved_old and swapped:
                shutil.rmtree(backup, ignore_errors=True)
        return changed + stale


def _package_desktop_target(marker: Path, name: str, root: Path) -> Path | None:
    """``.hermes-package.json`` 指向的包内 ``desktop/`` 目录（仅当它是 ``<root>/.../plugins/<name>/desktop``）。"""
    _check_target(root, marker)
    try:
        info = json.loads(marker.read_text(encoding="utf-8-sig"))
    except FileNotFoundError:
        return None
    except (OSError, ValueError) as exc:
        raise ValueError(f"{_MARKER} 读取失败: {exc}") from exc
    source = info.get("source") if isinstance(info, dict) else None
    candidate = Path(source) if isinstance(source, str) else None
    if (candidate is None or not candidate.is_absolute() or not candidate.is_relative_to(root)
            or Path(*candidate.relative_to(root).parts[-3:]) != Path("plugins") / name / "desktop"):
        raise ValueError(f"{_MARKER} 的 source 不是本机插件包目录: {source!r}")
    _check_target(root, candidate)
    if not candidate.is_dir():
        raise ValueError(f"{_MARKER} 的 source 目录不存在: {candidate}")
    return candidate


def _python_targets(name: str, active: Path, root: Path,
                    selected: list[tuple[str, Path]] | None) -> list[tuple[str, Path]]:
    """Python 半边的目标 ``[(profile 名, profile home)]``。

    ``selected`` 给出时就是勾选的那些 profile（只装这些）；否则沿用旧行为：当前 profile，
    外加默认根下已有同名包时同步更新一份。
    """
    if selected:
        return list(selected)
    targets = [(_home_label(active), active)]
    root_pkg = root / "plugins" / name
    if root_pkg.resolve(strict=False) != (active / "plugins" / name).resolve(strict=False) and root_pkg.exists():
        targets.append(("default", root))
    return targets


def _import_one(src: Path, name: str, active: Path, root: Path, desktop_root: Path,
                selected: list[tuple[str, Path]] | None = None) -> dict[str, Any]:
    item: dict[str, Any] = {"name": name, "dir": src.name, "desktop": None, "python": None, "notes": []}
    desktop_dir = src / "desktop"
    plugin_js = desktop_dir / "plugin.js"
    init_py = src / "__init__.py"
    # A linked half (symlink or Windows junction) is not accepted either (README
    # promises links are never followed); check the link BEFORE is_dir()/is_file().
    has_desktop = (not _is_reparse_link(desktop_dir) and desktop_dir.is_dir()
                   and not _is_reparse_link(plugin_js) and plugin_js.is_file())
    has_python = not _is_reparse_link(init_py) and init_py.is_file()
    if not has_desktop and not has_python:
        item["notes"].append("既没有 desktop/plugin.js 也没有 __init__.py，已跳过")
        return item

    if has_desktop:
        target = desktop_root / name
        try:
            # Only trust the marker already installed by the host. Never deploy one
            # from an import, even into a fresh desktop directory.
            pkg_desktop = _package_desktop_target(target / _MARKER, name, root)
            existed = target.is_dir()
            files = _collect_files(desktop_dir, frozenset(), reserved=_MARKER)
            if not any(path == plugin_js for _, path in files):
                raise ValueError("扫描期间 desktop/plugin.js 已消失")
            copied = _sync_dir(desktop_dir, target, preserve=(_MARKER,), files=files)
            desktop_info: dict[str, Any] = {
                "copied": bool(copied),
                "existed": existed,
                "files": len(copied),
                "target": str(target),
            }
            item["desktop"] = desktop_info
            if pkg_desktop is not None:
                synced = _sync_dir(desktop_dir, pkg_desktop, files=files)
                if synced:
                    desktop_info["packageSynced"] = len(synced)
        except Exception as exc:  # noqa: BLE001 - keep the Python half going
            stage = "包内 desktop 同步" if item["desktop"] else "桌面半边复制"
            item["desktopError"] = f"{stage}失败: {type(exc).__name__}: {exc}"
            item["notes"].append(item["desktopError"])

    report: list[dict[str, Any]] = []
    if has_python:
        copied_total = 0
        skipped_targets: list[str] = []
        python_files = None
        source_root = src.resolve()
        for label, home in _python_targets(name, active, root, selected):
            t = home / "plugins" / name
            try:
                _check_target(home, t)
                existed = t.is_dir()
                if source_root == t.resolve():
                    skipped_targets.append(str(t))
                    report.append({"name": label, "target": str(t), "copied": False, "files": 0,
                                   "existed": existed, "inPlace": True})
                    continue
                if python_files is None:
                    # Reuse the source inventory for all checked profiles. Only
                    # target comparisons and copies depend on the chosen profile.
                    inventory = _collect_files(src, _SKIP_DIRS, reserved=f"desktop/{_MARKER}")
                    if not {init_py, src / "plugin.yaml"}.issubset(path for _, path in inventory):
                        raise ValueError("扫描期间 __init__.py 或 plugin.yaml 已消失")
                    python_files = inventory
                copied = len(_sync_dir(src, t, skip=_SKIP_DIRS, files=python_files))
                copied_total += copied
                report.append({"name": label, "target": str(t), "copied": copied > 0, "files": copied,
                               "existed": existed, "inPlace": False})
            except Exception as exc:  # noqa: BLE001 - one profile must not abort the rest
                report.append({"name": label, "target": str(t), "copied": False, "files": 0,
                               "existed": False, "inPlace": False,
                               "error": f"{type(exc).__name__}: {exc}"})
                item["notes"].append(f"Python 半边写入 {label} 失败: {type(exc).__name__}: {exc}")
        if report:
            item["python"] = {
                "copied": copied_total > 0,
                "files": copied_total,
                "target": report[0]["target"],
                "targets": [r["target"] for r in report],
                "profiles": report,
            }
            if skipped_targets:
                item["python"]["alreadyInPlace"] = skipped_targets
    if item["desktop"] is None and all(row.get("error") for row in report):
        raise RuntimeError("; ".join(item["notes"]))
    return item


def _import_directory(directory: Path, active: Path, root: Path,
                      selected: list[tuple[str, Path]] | None = None) -> dict[str, Any]:
    """扫描 ``directory`` 并把每个插件子目录的两半复制到位（不写配置、不通知网关）。"""
    desktop_root = root / "desktop-plugins"
    items: list[dict[str, Any]] = []
    ignored: list[str] = []
    errors: list[dict[str, str]] = []

    # Symlinked/junction top-level directories are never followed (untrusted input);
    # check the link BEFORE is_dir() so the target directory is never touched.
    candidates = [p for p in directory.iterdir() if not _is_reparse_link(p)]
    found: list[Path] = []
    for path in candidates:
        try:
            if path.is_dir():
                found.append(path)
        except OSError as exc:
            errors.append({"dir": path.name, "error": f"{type(exc).__name__}: {exc}"})
    entries = sorted(found, key=lambda p: (p.name.lower(), p.name))
    seen: dict[str, str] = {}
    for entry in entries:
        # Hidden and junk folder names are not plugins, even if they carry a plugin.yaml.
        if entry.name.startswith(".") or _is_skipped_dir(entry.name, _SKIP_DIRS):
            continue
        manifest_path = entry / "plugin.yaml"
        try:
            manifest = (_read_manifest(entry)
                        if (not _is_reparse_link(manifest_path) and manifest_path.is_file())
                        else None)
        except OSError as exc:
            errors.append({"dir": entry.name, "error": f"plugin.yaml 读取失败: {type(exc).__name__}: {exc}"})
            continue
        except Exception as exc:  # noqa: BLE001 - 报给界面，继续处理其它目录
            errors.append({"dir": entry.name, "error": f"plugin.yaml 解析失败: {type(exc).__name__}: {exc}"})
            continue
        if manifest is None:
            ignored.append(entry.name)
            continue
        try:
            name = _valid_name(manifest.get("name") or entry.name)
        except ValueError as exc:
            errors.append({"dir": entry.name, "error": str(exc)})
            continue
        key = name.casefold()
        if key in seen:
            errors.append({"dir": entry.name,
                           "error": f"插件名重复: {name!r} 在目录 {seen[key]!r} 与 {entry.name!r} 重复，跳过此目录"})
            continue
        try:
            # Hold one plugin lock across all halves: an app-managed desktop/
            # can itself be nested inside a profile package being replaced.
            with _dst_lock(desktop_root / name):
                item = _import_one(entry, name, active, root, desktop_root, selected)
        except Exception as exc:  # noqa: BLE001
            errors.append({"dir": entry.name, "error": f"{type(exc).__name__}: {exc}"})
            continue
        items.append(item)
        # Only a directory that actually contributed a half claims the name: a skipped
        # (half-less) or failed import must not block a later same-named directory.
        if item.get("desktop") is not None or item.get("python") is not None:
            seen[key] = entry.name

    return {
        "directory": str(directory),
        "desktopRoot": str(desktop_root),
        "items": items,
        "ignored": ignored,
        "errors": errors,
    }


def _enable_python(names: list[str], home: Path | None = None, *,
                   files_changed: bool = False) -> dict[str, Any]:
    """把 ``names`` 写进 ``home``（None = 当前 profile）的 ``plugins.enabled``，并尽量让运行中的网关重新发现插件。

    核心的启用事务读的是 ``get_hermes_home()``，所以 ``home`` 给出时用
    ``set_hermes_home_override`` 把它临时指向该 profile（结束后复位）。

    ``files_changed`` 表示调用方刚把新的 Python 半边文件拷进了这个 profile：即使
    插件早已启用（``changed`` 为 False，配置无需写入），运行中的网关仍跑着旧模块，
    必须重载；``reload_needed`` 把这两种情况合并，前端提示也以它为准。
    """
    result: dict[str, Any] = {"enabled": [], "failed": [], "changed": False,
                              "reload_needed": False, "gateway_reloaded": False}
    if not names and not files_changed:
        return result
    try:
        token = _push_home(home)
    except Exception as exc:  # noqa: BLE001 - 例如托管 scope 拒绝切换 profile
        result["failed"] = [{"name": n, "error": f"{type(exc).__name__}: {exc}"} for n in names]
        result["reload_needed"] = bool(files_changed)
        return result
    try:
        changed = False
        try:
            from hermes_cli import plugins_cmd
        except Exception as exc:  # noqa: BLE001
            result["failed"] = [{"name": n, "error": f"{type(exc).__name__}: {exc}"} for n in names]
        else:
            for name in names:
                try:
                    key = plugins_cmd._resolve_plugin_key(name) or name
                    if plugins_cmd._activate_key(key, enable=True):
                        changed = True
                    result["enabled"].append(key)
                except Exception as exc:  # noqa: BLE001
                    result["failed"].append({"name": name, "error": f"{type(exc).__name__}: {exc}"})
        result["changed"] = changed
        reload_needed = bool(changed or files_changed)
        result["reload_needed"] = reload_needed
        if reload_needed:
            try:
                from hermes_cli.plugins_activation import reload_running_gateway

                answer = reload_running_gateway()
                result["gateway_reloaded"] = bool(answer and answer.get("reloaded"))
            except Exception:  # noqa: BLE001 - 配置/文件已落地，重载只是尽力而为
                logger.debug("plugin-importer: gateway reload nudge failed", exc_info=True)
        return result
    finally:
        _pop_home(token)


def _enable_for_profiles(items: list[dict[str, Any]],
                         selected: list[tuple[str, Path]]) -> dict[str, Any]:
    """逐个勾选的 profile 启用它那份 Python 半边；合并结果 + 逐 profile 明细。"""
    total: dict[str, Any] = {"enabled": [], "failed": [], "changed": False,
                             "reload_needed": False, "gateway_reloaded": False,
                             "pendingReload": [], "profiles": {}}
    any_changed = False
    any_reload_needed = False
    by_profile: dict[str, list[str]] = {name: [] for name, _ in selected}
    updated: set[str] = set()
    for item in items:
        info = item.get("python") or {}
        for row in info.get("profiles", []):
            profile = row.get("name")
            if profile not in by_profile or row.get("error"):
                continue
            by_profile[profile].append(item["name"])
            if row.get("copied", info.get("copied")):
                updated.add(profile)
    for pname, home in selected:
        names = by_profile[pname]
        copied = pname in updated
        result = _enable_python(names, home, files_changed=True) if copied else _enable_python(names, home)
        total["profiles"][pname] = result
        total["enabled"].extend(result["enabled"])
        total["failed"].extend({**failure, "profile": pname} for failure in result["failed"])
        if result.get("changed"):
            any_changed = True
        needs_reload = result.get("reload_needed")
        if needs_reload is None:
            needs_reload = bool(result.get("changed") or copied)
        if needs_reload:
            any_reload_needed = True
            if not result.get("gateway_reloaded"):
                total["pendingReload"].append(pname)
    total["changed"] = any_changed
    total["reload_needed"] = any_reload_needed
    total["gateway_reloaded"] = bool(any_reload_needed and not total["pendingReload"])
    return total


@router.get("/profiles")
def list_profiles() -> dict[str, Any]:
    """可勾选的 profile 列表（名字 + 路径 + 是否当前请求所属）。"""
    try:
        active, _root = _hermes_homes()
        active = active.resolve(strict=False)
        entries: list[dict[str, Any]] = []
        active_name = ""
        for name in _profile_names():
            home = _profile_home(name)
            is_active = home.resolve(strict=False) == active
            if is_active:
                active_name = name
            entries.append({"name": name, "path": str(home), "active": is_active})
        return {"ok": True, "data": {"profiles": entries, "active": active_name}}
    except Exception as exc:  # noqa: BLE001 - 界面显示具体原因
        logger.warning("plugin-importer: profile listing failed", exc_info=True)
        return {"ok": False, "error": f"{type(exc).__name__}: {exc}"}


@router.post("/import")
def import_directory(payload: dict = Body(...)) -> dict[str, Any]:
    body = payload or {}
    raw = str(body.get("directory") or "").strip()
    if not raw:
        return {"ok": False, "error": "缺少 directory 参数"}
    try:
        directory = Path(raw).expanduser()
        if not directory.is_dir():
            return {"ok": False, "error": f"不是目录: {raw}"}
        directory = directory.resolve()
    except (OSError, ValueError, RuntimeError) as exc:
        return {"ok": False, "error": f"{type(exc).__name__}: {exc}"}
    try:
        active, root = _hermes_homes()
        selected: list[tuple[str, Path]] | None = None
        if body.get("profiles") is not None:
            try:
                selected = _selected_profiles(body.get("profiles"))
            except ValueError as exc:
                return {"ok": False, "error": str(exc)}
        data = _import_directory(directory, active, root, selected)
        if selected:
            data["enable"] = _enable_for_profiles(data["items"], selected)
            data["profiles"] = [name for name, _home in selected]
        else:
            # Legacy requests activate the current profile only. A successful
            # mirror in the default home says nothing about the active copy.
            python_names = []
            copied = False
            for item in data["items"]:
                info = item.get("python")
                if info:
                    current = (info.get("profiles") or [info])[0]
                    if not current.get("error"):
                        python_names.append(item["name"])
                        copied |= bool(current.get("copied"))
            data["enable"] = (_enable_python(python_names, files_changed=True) if copied
                              else _enable_python(python_names))
        return {"ok": True, "data": data}
    except Exception as exc:  # noqa: BLE001 - 界面显示具体原因
        logger.warning("plugin-importer: import failed for %s", raw, exc_info=True)
        return {"ok": False, "error": f"{type(exc).__name__}: {exc}"}
