"""Backend tests for plugin-importer (dashboard/plugin_api.py).

Run with any python that has fastapi/pyyaml installed:
  python tests/test_importer.py

No Hermes install path, no gateway, no live config: homes are sandboxed under a
temp dir and ``_enable_python`` is stubbed, so the real ``plugins.enabled`` is
never touched.
"""

from __future__ import annotations

import importlib.util
import json
import os
import shutil
import sys
import tempfile
import types
from pathlib import Path

PLUGIN_ROOT = Path(__file__).resolve().parents[1]

failures = 0


def check(name: str, condition: bool, detail: str = "") -> None:
    global failures
    if condition:
        print(f"  PASS {name}")
    else:
        failures += 1
        print(f"  FAIL {name}" + (f" — {detail}" if detail else ""))


def load_api():
    name = "hermes_plugin_importer_api"
    spec = importlib.util.spec_from_file_location(name, PLUGIN_ROOT / "dashboard" / "plugin_api.py")
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


api = load_api()


def write(path: Path, text: str) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")
    return path


def sandbox() -> tuple[Path, Path, Path, Path, Path]:
    base = Path(tempfile.mkdtemp(prefix="plugin-importer-"))
    root = base / "hermes"
    active = root / "profiles" / "fronter"
    src = base / "src"
    for p in (root / "plugins", active / "plugins", root / "desktop-plugins", src):
        p.mkdir(parents=True, exist_ok=True)
    return base, root, active, src, base / "other"


def add_plugin(src: Path, name: str, *, desktop: bool = True, python: bool = False) -> Path:
    d = src / name
    write(d / "plugin.yaml", f"name: {name}\nversion: 0.1.0\ndescription: test plugin {name}\n")
    if desktop:
        write(d / "desktop" / "plugin.js", f"export default {{ id: '{name}', register() {{}} }}\n")
    if python:
        write(d / "__init__.py", "def register(ctx):\n    return None\n")
        write(d / "helper.py", "VALUE = 1\n")
        write(d / "tests" / "test_x.py", "# not deployed\n")
        write(d / "__pycache__" / "junk.pyc", "junk")
    return d


def with_homes(root: Path, active: Path, enable_stub):
    original_homes, original_enable = api._hermes_homes, api._enable_python
    api._hermes_homes = lambda: (active, root)
    api._enable_python = enable_stub
    return original_homes, original_enable


def restore(original_homes, original_enable):
    api._hermes_homes, api._enable_python = original_homes, original_enable


# ── 1. both halves copied, same-named files overwritten ─────────────────────
def test_both_halves_and_overwrite():
    print("\n[both halves + overwrite]")
    base, root, active, src, _ = sandbox()
    calls: list[list[str]] = []
    try:
        add_plugin(src, "alpha", python=True)
        write(root / "desktop-plugins" / "alpha" / "plugin.js", "OLD DESKTOP\n")
        write(active / "plugins" / "alpha" / "__init__.py", "OLD PYTHON\n")
        original = with_homes(root, active, lambda names: calls.append(names) or {"enabled": list(names), "failed": [], "gateway_reloaded": True})
        try:
            res = api.import_directory({"directory": str(src)})
        finally:
            restore(*original)
        check("route ok envelope", res.get("ok") is True, str(res))
        data = res.get("data") or {}
        items = data.get("items") or []
        check("one item for alpha", len(items) == 1 and items[0].get("name") == "alpha", str(items))
        item = items[0]
        check("desktop half reported copied+overwritten", bool(item.get("desktop")) and item["desktop"]["copied"] and item["desktop"]["existed"], str(item.get("desktop")))
        check("desktop plugin.js overwritten", (root / "desktop-plugins" / "alpha" / "plugin.js").read_text(encoding="utf-8").startswith("export default"), "still old")
        check("python half reported copied", bool(item.get("python")) and item["python"]["copied"], str(item.get("python")))
        check("python __init__.py overwritten", (active / "plugins" / "alpha" / "__init__.py").read_text(encoding="utf-8").startswith("def register"), "still old")
        check("python helper copied", (active / "plugins" / "alpha" / "helper.py").is_file())
        check("tests/ skipped from python copy", not (active / "plugins" / "alpha" / "tests").exists())
        check("__pycache__/ skipped from python copy", not (active / "plugins" / "alpha" / "__pycache__").exists())
        check("enable stub received only python-half names", calls == [["alpha"]], str(calls))
        check("enable result carried in response", data.get("enable", {}).get("enabled") == ["alpha"], str(data.get("enable")))
    finally:
        shutil.rmtree(base, ignore_errors=True)


# ── 2. JS-only plugin skips python half and enabling ─────────────────────────
def test_js_only_plugin():
    print("\n[js-only plugin]")
    base, root, active, src, _ = sandbox()
    calls: list[list[str]] = []
    try:
        add_plugin(src, "beta", python=False)
        original = with_homes(root, active, lambda names: calls.append(list(names)) or {"enabled": list(names), "failed": [], "gateway_reloaded": False})
        try:
            res = api.import_directory({"directory": str(src)})
        finally:
            restore(*original)
        check("route ok envelope", res.get("ok") is True, str(res))
        item = (res.get("data") or {}).get("items", [{}])[0]
        check("desktop half copied", bool(item.get("desktop")) and item["desktop"]["copied"], str(item.get("desktop")))
        check("python half absent", item.get("python") is None, str(item.get("python")))
        check("no plugins/beta directory created", not (active / "plugins" / "beta").exists())
        check("enable stub called with empty list", calls == [[]], str(calls))
        check("desktop file exists", (root / "desktop-plugins" / "beta" / "plugin.js").is_file())
    finally:
        shutil.rmtree(base, ignore_errors=True)


# ── 3. ignored dirs, invalid names, half-less manifests, hidden dirs ─────────
def test_scan_classification():
    print("\n[scan classification]")
    base, root, active, src, _ = sandbox()
    try:
        add_plugin(src, "good")
        write(src / "notes" / "readme.md", "not a plugin\n")
        write(src / "bad" / "plugin.yaml", "name: ../evil\nversion: 0.1.0\ndescription: x\n")
        write(src / "empty" / "plugin.yaml", "name: empty\nversion: 0.1.0\ndescription: x\n")
        write(src / ".hidden" / "plugin.yaml", "name: hidden\nversion: 0.1.0\ndescription: x\n")
        write(src / "broken" / "plugin.yaml", "name: [unclosed\n")
        original = with_homes(root, active, lambda names: {"enabled": list(names), "failed": [], "gateway_reloaded": False})
        try:
            res = api.import_directory({"directory": str(src)})
        finally:
            restore(*original)
        check("route ok envelope", res.get("ok") is True, str(res))
        data = res.get("data") or {}
        names = [i.get("name") for i in data.get("items", [])]
        check("good + empty are items (sorted)", names == ["empty", "good"], str(names))
        check("notes listed as ignored", "notes" in data.get("ignored", []), str(data.get("ignored")))
        check("hidden dir not listed anywhere", "hidden" not in names and ".hidden" not in data.get("ignored", []))
        error_dirs = [e.get("dir") for e in data.get("errors", [])]
        check("bad + broken are errors", error_dirs == ["bad", "broken"], str(data.get("errors")))
        empty_item = next(i for i in data["items"] if i["name"] == "empty")
        check("empty manifest gets a skip note", bool(empty_item.get("notes")) and not empty_item.get("desktop") and not empty_item.get("python"), str(empty_item))
        check("invalid name never created a path outside desktop-plugins", not (base / "evil").exists() and not (root / "desktop-plugins" / ".." / "evil").exists())
    finally:
        shutil.rmtree(base, ignore_errors=True)


# ── 4. app-managed marker: package desktop copy synced too ───────────────────
def test_package_marker_sync():
    print("\n[package marker desktop sync]")
    base, root, active, src, _ = sandbox()
    try:
        add_plugin(src, "gamma", python=False)
        write(root / "plugins" / "gamma" / "desktop" / "plugin.js", "OLD PKG DESKTOP\n")
        marker = write(
            root / "desktop-plugins" / "gamma" / ".hermes-package.json",
            json.dumps({"package": "gamma", "source": str(root / "plugins" / "gamma" / "desktop"), "sourceMtimeMs": 1, "version": "0.1.0"}),
        )
        original = with_homes(root, active, lambda names: {"enabled": list(names), "failed": [], "gateway_reloaded": False})
        try:
            res = api.import_directory({"directory": str(src)})
        finally:
            restore(*original)
        check("route ok envelope", res.get("ok") is True, str(res))
        item = (res.get("data") or {}).get("items", [{}])[0]
        check("desktop synced into marked package source", item.get("desktop", {}).get("packageSynced") == 1, str(item.get("desktop")))
        check("app-root plugin.js updated", (root / "desktop-plugins" / "gamma" / "plugin.js").read_text(encoding="utf-8").startswith("export default"))
        check("package desktop/plugin.js updated", (root / "plugins" / "gamma" / "desktop" / "plugin.js").read_text(encoding="utf-8").startswith("export default"))
        check("marker itself left intact", json.loads(marker.read_text(encoding="utf-8")).get("package") == "gamma")
    finally:
        shutil.rmtree(base, ignore_errors=True)


# ── 5. existing root package copy updated alongside the active profile copy ──
def test_root_package_mirrored():
    print("\n[root package mirror]")
    base, root, active, src, _ = sandbox()
    try:
        add_plugin(src, "delta", python=True)
        write(root / "plugins" / "delta" / "helper.py", "OLD\n")
        original = with_homes(root, active, lambda names: {"enabled": list(names), "failed": [], "gateway_reloaded": False})
        try:
            res = api.import_directory({"directory": str(src)})
        finally:
            restore(*original)
        check("route ok envelope", res.get("ok") is True, str(res))
        item = (res.get("data") or {}).get("items", [{}])[0]
        check("two python targets", len(item.get("python", {}).get("targets", [])) == 2, str(item.get("python")))
        check("active profile copy written", (active / "plugins" / "delta" / "helper.py").read_text(encoding="utf-8") == "VALUE = 1\n")
        check("existing root copy updated", (root / "plugins" / "delta" / "helper.py").read_text(encoding="utf-8") == "VALUE = 1\n")
    finally:
        shutil.rmtree(base, ignore_errors=True)


# ── 6. source inside the plugins dir is not copied onto itself ───────────────
def test_self_copy_guard():
    print("\n[self-copy guard]")
    base, root, active, _, _ = sandbox()
    try:
        src = add_plugin(active / "plugins", "selfy", python=True)
        original = with_homes(root, active, lambda names: {"enabled": list(names), "failed": [], "gateway_reloaded": False})
        try:
            res = api.import_directory({"directory": str(src.parent)})
        finally:
            restore(*original)
        check("route ok envelope", res.get("ok") is True, str(res))
        item = (res.get("data") or {}).get("items", [{}])[0]
        check("python target recorded as already in place", bool(item.get("python", {}).get("alreadyInPlace")), str(item.get("python")))
        check("source files untouched", (src / "helper.py").read_text(encoding="utf-8") == "VALUE = 1\n")
        check("desktop half still copied", (root / "desktop-plugins" / "selfy" / "plugin.js").is_file())
    finally:
        shutil.rmtree(base, ignore_errors=True)


# ── 7. route argument validation ─────────────────────────────────────────────
def test_bad_arguments():
    print("\n[bad arguments]")
    res = api.import_directory({"directory": ""})
    check("empty directory rejected", res.get("ok") is False and "directory" in res.get("error", ""), str(res))
    res = api.import_directory({"directory": str(Path(tempfile.gettempdir()) / "plugin-importer-missing-dir-xyz")})
    check("missing directory rejected", res.get("ok") is False and "不是目录" in res.get("error", ""), str(res))


# ── 8. _enable_python plumbing (fake core modules) ───────────────────────────
def test_enable_python_plumbing():
    print("\n[_enable_python plumbing]")
    saved = {name: sys.modules.get(name) for name in ("hermes_cli", "hermes_cli.plugins_cmd", "hermes_cli.plugins_activation")}
    calls: dict = {"activated": [], "reloads": 0, "raise": False}

    def resolve_key(name):
        return name

    def activate_key(key, *, enable):
        if calls["raise"]:
            raise RuntimeError("boom")
        calls["activated"].append((key, enable))
        return True

    def reload_gateway():
        calls["reloads"] += 1
        return {"reloaded": True}

    try:
        pkg = types.ModuleType("hermes_cli")
        cmd_mod = types.ModuleType("hermes_cli.plugins_cmd")
        setattr(cmd_mod, "_resolve_plugin_key", resolve_key)
        setattr(cmd_mod, "_activate_key", activate_key)
        act_mod = types.ModuleType("hermes_cli.plugins_activation")
        setattr(act_mod, "reload_running_gateway", reload_gateway)
        setattr(pkg, "plugins_cmd", cmd_mod)
        setattr(pkg, "plugins_activation", act_mod)
        sys.modules["hermes_cli"] = pkg
        sys.modules["hermes_cli.plugins_cmd"] = cmd_mod
        sys.modules["hermes_cli.plugins_activation"] = act_mod

        res = api._enable_python(["alpha", "beta"])
        check("both keys enabled", res.get("enabled") == ["alpha", "beta"], str(res))
        check("activation called with enable=True", calls["activated"] == [("alpha", True), ("beta", True)], str(calls["activated"]))
        check("gateway reload nudged once", calls["reloads"] == 1 and res.get("gateway_reloaded") is True, str(res))
        check("no failures", res.get("failed") == [], str(res))

        calls["raise"] = True
        res = api._enable_python(["gamma"])
        check("activation exception reported as failure", res.get("enabled") == [] and res.get("failed", [{}])[0].get("name") == "gamma", str(res))
    finally:
        for name, module in saved.items():
            if module is None:
                sys.modules.pop(name, None)
            else:
                sys.modules[name] = module


# ── 9. profiles route: lists every profile, flags the request's own ──────────
def _stub_profiles(entries):
    """Patch the two profile helpers; returns a restore callable."""
    original_names, original_home = api._profile_names, api._profile_home
    table = dict(entries)
    api._profile_names = lambda: list(table)
    api._profile_home = lambda name: table[name]

    def restore_profiles():
        api._profile_names, api._profile_home = original_names, original_home

    return restore_profiles


def test_profiles_route():
    print("\n[profiles route]")
    base, root, active, _, _ = sandbox()
    other = root / "profiles" / "other"
    other.mkdir(parents=True, exist_ok=True)
    try:
        restore_profiles = _stub_profiles([("default", root), ("fronter", active), ("other", other)])
        original_homes = api._hermes_homes
        api._hermes_homes = lambda: (active, root)
        try:
            res = api.list_profiles()
        finally:
            api._hermes_homes = original_homes
            restore_profiles()
        check("route ok envelope", res.get("ok") is True, str(res))
        data = res.get("data") or {}
        names = [p.get("name") for p in data.get("profiles", [])]
        check("all profiles listed", names == ["default", "fronter", "other"], str(names))
        check("active profile named", data.get("active") == "fronter", str(data.get("active")))
        flags = {p["name"]: p.get("active") for p in data["profiles"]}
        check("active flag only on the request's profile", flags == {"default": False, "fronter": True, "other": False}, str(flags))
    finally:
        shutil.rmtree(base, ignore_errors=True)


# ── 10. multi-profile import installs the python half into checked profiles only ──
def test_multi_profile_import_targets_checked_only():
    print("\n[multi-profile import]")
    base, root, active, src, _ = sandbox()
    other = root / "profiles" / "other"
    (other / "plugins").mkdir(parents=True, exist_ok=True)
    calls: list[tuple[list[str], str]] = []
    try:
        add_plugin(src, "omega", python=True)
        write(root / "plugins" / "omega" / "helper.py", "OLD DEFAULT\n")
        restore_profiles = _stub_profiles([("default", root), ("fronter", active), ("other", other)])
        original = with_homes(root, active, None)
        api._enable_python = lambda names, home=None: calls.append((list(names), str(home))) or {
            "enabled": list(names), "failed": [], "gateway_reloaded": True}
        try:
            res = api.import_directory({"directory": str(src), "profiles": ["other"]})
        finally:
            restore(*original)
            restore_profiles()
        check("route ok envelope", res.get("ok") is True, str(res))
        data = res.get("data") or {}
        check("selected profile echoed back", data.get("profiles") == ["other"], str(data.get("profiles")))
        item = (data.get("items") or [{}])[0]
        rows = (item.get("python") or {}).get("profiles") or []
        check("python half has exactly the checked target", [r.get("name") for r in rows] == ["other"], str(rows))
        check("checked profile received the python half", (other / "plugins" / "omega" / "helper.py").read_text(encoding="utf-8") == "VALUE = 1\n")
        check("active profile left untouched", not (active / "plugins" / "omega").exists(), str(active))
        check("root default package left untouched", (root / "plugins" / "omega" / "helper.py").read_text(encoding="utf-8") == "OLD DEFAULT\n")
        check("desktop half still copied globally", (root / "desktop-plugins" / "omega" / "plugin.js").is_file())
        check("enable ran for the checked profile only", calls == [(["omega"], str(other))], str(calls))
        check("existed flag false for a fresh target", rows[0].get("existed") is False, str(rows))
    finally:
        shutil.rmtree(base, ignore_errors=True)


# ── 11. profile argument validation ──────────────────────────────────────────
def test_profile_argument_validation():
    print("\n[profile argument validation]")
    base, root, active, src, _ = sandbox()
    try:
        add_plugin(src, "alpha", python=True)
        restore_profiles = _stub_profiles([("default", root), ("fronter", active)])
        original = with_homes(root, active, lambda names, home=None: {"enabled": list(names), "failed": [], "gateway_reloaded": True})
        try:
            res = api.import_directory({"directory": str(src), "profiles": "fronter"})
            check("non-list profiles rejected", res.get("ok") is False and "数组" in res.get("error", ""), str(res))
            res = api.import_directory({"directory": str(src), "profiles": []})
            check("empty selection rejected", res.get("ok") is False and "至少勾选" in res.get("error", ""), str(res))
            res = api.import_directory({"directory": str(src), "profiles": ["nope"]})
            check("unknown profile rejected", res.get("ok") is False and "未知的 Profile" in res.get("error", ""), str(res))
            res = api.import_directory({"directory": str(src), "profiles": [123]})
            check("non-string profile rejected", res.get("ok") is False and "字符串" in res.get("error", ""), str(res))
            res = api.import_directory({"directory": str(src), "profiles": ["  "]})
            check("blank profile rejected", res.get("ok") is False and "不能为空" in res.get("error", ""), str(res))
            check("nothing copied on rejected arguments", not (active / "plugins" / "alpha").exists())
            res = api.import_directory({"directory": str(src), "profiles": ["fronter", "fronter"]})
            check("duplicate profiles collapse to one target", res.get("ok") is True and (res.get("data") or {}).get("profiles") == ["fronter"], str(res))
        finally:
            restore(*original)
            restore_profiles()
    finally:
        shutil.rmtree(base, ignore_errors=True)


# ── 12. _enable_python scopes core activation to the target profile home ─────
def test_enable_python_home_override():
    print("\n[_enable_python home override]")
    saved = {name: sys.modules.get(name) for name in (
        "hermes_cli", "hermes_cli.plugins_cmd", "hermes_cli.plugins_activation", "hermes_constants")}
    calls = {"activated": [], "reloads": [], "pushed": [], "popped": [], "home": None, "raise": False}

    class Token:
        def __init__(self, home):
            self.home = str(home)

    def push(home):
        calls["home"] = str(home)
        token = Token(home)
        calls["pushed"].append(token)
        return token

    def reset(token):
        calls["popped"].append(token)
        calls["home"] = None

    def activate_key(key, *, enable):
        if calls["raise"]:
            raise RuntimeError("boom")
        calls["activated"].append((key, calls["home"]))
        return True

    def reload_gateway():
        calls["reloads"].append(calls["home"])
        return {"reloaded": not str(calls["home"]).endswith("slow")}

    try:
        pkg = types.ModuleType("hermes_cli")
        cmd_mod = types.ModuleType("hermes_cli.plugins_cmd")
        setattr(cmd_mod, "_resolve_plugin_key", lambda name: name)
        setattr(cmd_mod, "_activate_key", activate_key)
        act_mod = types.ModuleType("hermes_cli.plugins_activation")
        setattr(act_mod, "reload_running_gateway", reload_gateway)
        setattr(pkg, "plugins_cmd", cmd_mod)
        setattr(pkg, "plugins_activation", act_mod)
        constants_mod = types.ModuleType("hermes_constants")
        setattr(constants_mod, "set_hermes_home_override", push)
        setattr(constants_mod, "reset_hermes_home_override", reset)
        sys.modules["hermes_cli"] = pkg
        sys.modules["hermes_cli.plugins_cmd"] = cmd_mod
        sys.modules["hermes_cli.plugins_activation"] = act_mod
        sys.modules["hermes_constants"] = constants_mod

        home_a = Path(tempfile.gettempdir()) / "plugin-importer-profile-a"
        home_slow = Path(tempfile.gettempdir()) / "plugin-importer-profile-slow"

        res = api._enable_python(["alpha", "beta"], home_a)
        check("scoped enable reports both keys", res.get("enabled") == ["alpha", "beta"], str(res))
        check("activation ran under the target home", calls["activated"] == [("alpha", str(home_a)), ("beta", str(home_a))], str(calls["activated"]))
        check("override pushed once and the same token reset once",
              len(calls["pushed"]) == 1 and calls["popped"] == calls["pushed"] and calls["popped"][0].home == str(home_a), str(calls))
        check("gateway reload ran under the target home", calls["reloads"] == [str(home_a)], str(calls["reloads"]))
        check("gateway_reloaded true", res.get("gateway_reloaded") is True, str(res))

        calls.update({"activated": [], "reloads": [], "pushed": [], "popped": []})
        items = [{"name": "alpha", "python": {"profiles": [{"name": "a"}, {"name": "slow"}]}},
                 {"name": "js-only", "python": None}]
        total = api._enable_for_profiles(items, [("a", home_a), ("slow", home_slow)])
        check("each checked profile enabled its own copy",
              calls["activated"] == [("alpha", str(home_a)), ("alpha", str(home_slow))], str(calls["activated"]))
        check("override reset between profiles with the exact pushed tokens",
              calls["popped"] == calls["pushed"] and [t.home for t in calls["popped"]] == [str(home_a), str(home_slow)], str(calls["popped"]))
        check("js-only plugin never enabled", total.get("enabled") == ["alpha", "alpha"], str(total.get("enabled")))
        check("unreloaded profile listed as pending", total.get("pendingReload") == ["slow"], str(total.get("pendingReload")))
        check("aggregate gateway_reloaded false while one profile pending", total.get("gateway_reloaded") is False, str(total))

        calls.update({"activated": [], "reloads": [], "pushed": [], "popped": [], "raise": True})
        res = api._enable_python(["alpha"], home_a)
        check("activation failure reported", res.get("failed", [{}])[0].get("name") == "alpha", str(res))
        check("override still reset after a failure",
              len(calls["popped"]) == 1 and calls["popped"] == calls["pushed"], str(calls["popped"]))

        calls["raise"] = False

        def refuse(home):
            raise RuntimeError("ScopeSwitchRefused")

        setattr(constants_mod, "set_hermes_home_override", refuse)
        res = api._enable_python(["alpha"], home_a)
        check("refused profile switch reported as enable failure",
              res.get("failed", [{}])[0].get("name") == "alpha" and "ScopeSwitchRefused" in res["failed"][0].get("error", ""),
              str(res))
        check("no activation attempted when the switch is refused", calls["activated"] == [], str(calls["activated"]))
    finally:
        for name, module in saved.items():
            if module is None:
                sys.modules.pop(name, None)
            else:
                sys.modules[name] = module


def test_atomic_swap_stale_symlinks_and_device_names():
    print("\n[atomic swap / symlink skip / device names]")
    base, root, active, src, _ = sandbox()
    try:
        add_plugin(src, "zeta", desktop=True, python=True)
        write(root / "desktop-plugins" / "zeta" / "stale.js", "OLD\n")
        write(active / "plugins" / "zeta" / "stale.py", "OLD\n")
        outside = base / "outside-secret.txt"
        write(outside, "TOPSECRET\n")
        link = src / "zeta" / "desktop" / "leak.js"
        linked = False
        try:
            os.symlink(outside, link)
            linked = True
        except (OSError, NotImplementedError):
            pass
        original = with_homes(root, active, lambda names: {"enabled": list(names), "failed": [], "gateway_reloaded": False})
        try:
            res = api.import_directory({"directory": str(src)})
        finally:
            restore(*original)
        check("route ok envelope", res.get("ok") is True, str(res))
        check("stale desktop file removed by the swap", not (root / "desktop-plugins" / "zeta" / "stale.js").exists())
        check("stale python file removed by the swap", not (active / "plugins" / "zeta" / "stale.py").exists())
        check("new desktop file in place", (root / "desktop-plugins" / "zeta" / "plugin.js").is_file())
        if linked:
            check("symlinked source file is not copied", not (root / "desktop-plugins" / "zeta" / "leak.js").exists())
            blobs = "".join(p.read_text(encoding="utf-8", errors="replace")
                            for p in (root / "desktop-plugins" / "zeta").rglob("*") if p.is_file())
            check("symlink bytes never reach the target tree", "TOPSECRET" not in blobs)
        leftovers = [p.name for parent in (root / "desktop-plugins", active / "plugins")
                     for p in parent.iterdir() if ".staging-" in p.name or ".backup-" in p.name]
        check("no staging/backup directories left behind", leftovers == [], str(leftovers))
        rejected = []
        for bad in ("CON.txt", "nul.log", "aux", "prn.1", "com1.txt", "tail."):
            try:
                api._valid_name(bad)
            except ValueError:
                rejected.append(bad)
        check("Windows device names (any extension) and trailing dots are rejected",
              rejected == ["CON.txt", "nul.log", "aux", "prn.1", "com1.txt", "tail."], str(rejected))
    finally:
        shutil.rmtree(base, ignore_errors=True)


def main() -> int:
    test_both_halves_and_overwrite()
    test_js_only_plugin()
    test_scan_classification()
    test_package_marker_sync()
    test_root_package_mirrored()
    test_self_copy_guard()
    test_bad_arguments()
    test_enable_python_plumbing()
    test_profiles_route()
    test_multi_profile_import_targets_checked_only()
    test_profile_argument_validation()
    test_enable_python_home_override()
    test_atomic_swap_stale_symlinks_and_device_names()
    print(f"\n{'FAILED: ' + str(failures) if failures else 'ALL PASS'}")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
