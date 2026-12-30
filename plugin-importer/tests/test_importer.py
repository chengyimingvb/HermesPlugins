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
import subprocess
import sys
import tempfile
import threading
import types
from pathlib import Path
from unittest.mock import patch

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


def make_junction(link: Path, target: Path) -> bool:
    """Create an NTFS directory junction ``link`` -> ``target``; False if unsupported."""
    if os.name != "nt":
        return False
    try:
        import _winapi

        _winapi.CreateJunction(str(target), str(link))
        return True
    except (ImportError, AttributeError, OSError):
        pass
    try:
        result = subprocess.run(
            ["cmd", "/c", "mklink", "/J", str(link), str(target)],
            capture_output=True, text=True,
        )
        return result.returncode == 0 and link.exists()
    except OSError:
        return False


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
        original = with_homes(root, active, lambda names, *args, **kwargs: calls.append(names) or {"enabled": list(names), "failed": [], "gateway_reloaded": True})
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
        original = with_homes(root, active, lambda names, *args, **kwargs: calls.append(list(names)) or {"enabled": list(names), "failed": [], "gateway_reloaded": False})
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
        original = with_homes(root, active, lambda names, *args, **kwargs: {"enabled": list(names), "failed": [], "gateway_reloaded": False})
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


def test_malformed_manifests_never_select_an_install_target():
    print("\n[manifest shape and name types]")
    base, root, active, src, _ = sandbox()
    try:
        cases = {"empty": "", "array": "- test\n", "boolean": "name: true\n",
                 "numeric": "name: 123\n", "nullname": "name: null\n", "blank": "name: ' '\n"}
        for folder, manifest in cases.items():
            write(add_plugin(src, folder, python=True) / "plugin.yaml", manifest)
        write(add_plugin(src, "fallback") / "plugin.yaml", "version: 1.0\n")
        data = api._import_directory(src, active, root)
        check("invalid manifests are reported without deriving names from their values",
              [err["dir"] for err in data["errors"]] == sorted(cases)
              and [item["name"] for item in data["items"]] == ["fallback"], str(data))
        check("only an omitted name uses the folder name; malformed packages leave no copies",
              [p.name for p in (root / "desktop-plugins").iterdir()] == ["fallback"]
              and not list((active / "plugins").iterdir()))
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
        original = with_homes(root, active, lambda names, *args, **kwargs: {"enabled": list(names), "failed": [], "gateway_reloaded": False})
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
        original = with_homes(root, active, lambda names, *args, **kwargs: {"enabled": list(names), "failed": [], "gateway_reloaded": False})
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
        original = with_homes(root, active, lambda names, *args, **kwargs: {"enabled": list(names), "failed": [], "gateway_reloaded": False})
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
    calls: dict = {"activated": [], "reloads": 0, "raise": False, "activate": True}

    def resolve_key(name):
        return name

    def activate_key(key, *, enable):
        if calls["raise"]:
            raise RuntimeError("boom")
        calls["activated"].append((key, enable))
        return calls["activate"]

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
        check("changed true when a key was newly enabled", res.get("changed") is True, str(res))
        check("reload_needed true when config changed", res.get("reload_needed") is True, str(res))

        # Already enabled: _activate_key returns False -> no config write, no reload nudge.
        calls.update({"activated": [], "reloads": 0, "activate": False})
        res = api._enable_python(["alpha"])
        check("already-enabled key still listed as enabled", res.get("enabled") == ["alpha"], str(res))
        check("all enabled -> changed false", res.get("changed") is False, str(res))
        check("all enabled, nothing copied -> reload_needed false", res.get("reload_needed") is False, str(res))
        check("all enabled -> gateway_reloaded false and no reload attempted",
              res.get("gateway_reloaded") is False and calls["reloads"] == 0, str(res))

        # Already enabled but fresh Python files were copied in: reload is still needed.
        calls["reloads"] = 0
        res = api._enable_python(["alpha"], files_changed=True)
        check("already enabled + copied files -> changed false, reload_needed true",
              res.get("changed") is False and res.get("reload_needed") is True, str(res))
        check("copied files alone still nudge the gateway",
              calls["reloads"] == 1 and res.get("gateway_reloaded") is True, str(res))

        calls["activate"] = True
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
        api._enable_python = lambda names, home=None, *args, **kwargs: calls.append((list(names), str(home))) or {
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
        original = with_homes(root, active, lambda names, home=None, *args, **kwargs: {"enabled": list(names), "failed": [], "gateway_reloaded": True})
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
        check("scoped enable reports reload_needed", res.get("reload_needed") is True, str(res))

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
        check("aggregate changed true when a profile changed", total.get("changed") is True, str(total))
        check("aggregate reload_needed true when a profile changed", total.get("reload_needed") is True, str(total))

        # Every checked profile already enabled: nothing changed, no pending reload.
        saved_activate = cmd_mod._activate_key
        setattr(cmd_mod, "_activate_key", lambda key, *, enable: False)
        calls.update({"activated": [], "reloads": [], "pushed": [], "popped": []})
        total = api._enable_for_profiles(items, [("a", home_a), ("slow", home_slow)])
        setattr(cmd_mod, "_activate_key", saved_activate)
        check("unchanged profiles -> aggregate changed false", total.get("changed") is False, str(total))
        check("unchanged profiles -> aggregate reload_needed false", total.get("reload_needed") is False, str(total))
        check("unchanged profiles -> nothing pending and no reload attempted",
              total.get("pendingReload") == [] and total.get("gateway_reloaded") is False and calls["reloads"] == [],
              str(total))

        # Already enabled, but the Python half files were freshly copied into one profile.
        copied_items = [{"name": "alpha", "python": {"profiles": [
            {"name": "a", "copied": True, "files": 2},
            {"name": "slow", "copied": False, "files": 0},
        ]}}]
        calls.update({"activated": [], "reloads": [], "pushed": [], "popped": []})
        saved_activate = cmd_mod._activate_key
        setattr(cmd_mod, "_activate_key", lambda key, *, enable: False)
        total = api._enable_for_profiles(copied_items, [("a", home_a), ("slow", home_slow)])
        setattr(cmd_mod, "_activate_key", saved_activate)
        check("copied-only profile keeps changed false", total.get("changed") is False, str(total))
        check("copied-only profile sets reload_needed true", total.get("reload_needed") is True, str(total))
        check("copied-only profile still nudges the gateway",
              calls["reloads"] == [str(home_a)] and total.get("gateway_reloaded") is True
              and total.get("pendingReload") == [], f"{calls['reloads']} {total}")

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
        original = with_homes(root, active, lambda names, *args, **kwargs: {"enabled": list(names), "failed": [], "gateway_reloaded": False})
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


# ── 13. scan skips symlinks, junk dirs, and duplicate plugin names ──────────
def test_scan_symlinks_junk_and_duplicates():
    print("\n[scan safety: symlinks / junk / duplicates]")
    base, root, active, src, _ = sandbox()
    try:
        outside_plugin = add_plugin(base / "outside", "escaped", desktop=True)
        outside_desktop = base / "outside-desktop"
        write(outside_desktop / "plugin.js", "export default { id: 'escape' }\n")
        outside_manifest = write(base / "outside-yaml" / "plugin.yaml", "name: yaml_escape\nversion: 0.1.0\ndescription: x\n")
        linked_dir = linked_yaml = linked_desktop = False
        try:
            os.symlink(outside_plugin, src / "linked", target_is_directory=True)
            linked_dir = True
        except (OSError, NotImplementedError):
            pass
        write(src / "manifest_link" / "desktop" / "plugin.js", "export default { id: 'manifest_link' }\n")
        try:
            os.symlink(outside_manifest, src / "manifest_link" / "plugin.yaml")
            linked_yaml = True
        except (OSError, NotImplementedError):
            pass
        write(src / "desktop_link" / "plugin.yaml", "name: desktop_link\nversion: 0.1.0\ndescription: x\n")
        try:
            os.symlink(outside_desktop, src / "desktop_link" / "desktop", target_is_directory=True)
            linked_desktop = True
        except (OSError, NotImplementedError):
            pass

        for junk in ("tests", "__pycache__", "node_modules"):
            write(src / junk / "plugin.yaml", f"name: junk_{junk}\nversion: 0.1.0\ndescription: x\n")
            write(src / junk / "desktop" / "plugin.js", "export default { id: 'junk' }\n")

        write(src / "dup-a" / "plugin.yaml", "name: dup\nversion: 0.1.0\ndescription: first\n")
        write(src / "dup-a" / "desktop" / "plugin.js", "export default { id: 'dup-first' }\n")
        write(src / "dup-b" / "plugin.yaml", "name: dup\nversion: 0.1.0\ndescription: second\n")
        write(src / "dup-b" / "desktop" / "plugin.js", "export default { id: 'dup-second' }\n")

        original = with_homes(root, active, lambda names, *args, **kwargs: {"enabled": list(names), "failed": [], "changed": False, "gateway_reloaded": False})
        try:
            res = api.import_directory({"directory": str(src)})
        finally:
            restore(*original)
        check("route ok envelope", res.get("ok") is True, str(res))
        data = res.get("data") or {}
        items = data.get("items") or []
        names = [i.get("name") for i in items]
        errors = data.get("errors") or []
        ignored = data.get("ignored") or []

        if linked_dir:
            check("symlinked plugin directory is not imported", "escaped" not in names and not (root / "desktop-plugins" / "escaped").exists(), str(names))
        if linked_yaml:
            check("symlinked plugin.yaml is not accepted", "yaml_escape" not in names and "manifest_link" in ignored, f"names={names} ignored={ignored}")
        if linked_desktop:
            dlink = next((i for i in items if i.get("name") == "desktop_link"), None)
            check("symlinked desktop/ half is not accepted",
                  dlink is not None and dlink.get("desktop") is None and not (root / "desktop-plugins" / "desktop_link").exists(),
                  str(dlink))
        check("junk directories (tests/__pycache__/node_modules) are not imported",
              not any(n in names for n in ("junk_tests", "junk___pycache__", "junk_node_modules"))
              and not (root / "desktop-plugins" / "junk_tests").exists(),
              str(names))
        check("junk directories are not listed as ignored either",
              not any(j in ignored for j in ("tests", "__pycache__", "node_modules")), str(ignored))
        check("duplicate plugin name listed once in items", names.count("dup") == 1, str(names))
        dup_item = next((i for i in items if i.get("name") == "dup"), None)
        check("first directory of the duplicate pair wins",
              dup_item is not None and dup_item.get("dir") == "dup-a"
              and (root / "desktop-plugins" / "dup" / "plugin.js").read_text(encoding="utf-8").strip().endswith("dup-first' }"),
              str(dup_item))
        dup_errors = [e for e in errors if e.get("dir") == "dup-b"]
        check("duplicate second directory reported in errors with both dir names",
              len(dup_errors) == 1 and "dup-a" in dup_errors[0].get("error", "") and "dup-b" in dup_errors[0].get("error", "")
              and "dup" in dup_errors[0].get("error", ""),
              str(errors))
    finally:
        shutil.rmtree(base, ignore_errors=True)


# ── 14. concurrent _sync_dir on one existing target: serialized, no leftovers ─
def test_sync_dir_concurrent_swap():
    print("\n[_sync_dir concurrent swap]")
    base, root, active, src, _ = sandbox()
    try:
        source = src / "concurrent-src"
        write(source / "plugin.js", "export default { id: 'concurrent' }\n")
        write(source / "lib" / "helper.js", "VALUE = 2\n")
        target = root / "desktop-plugins" / "conc"
        iter_errors: list[BaseException] = []
        stuck: list[int] = []
        for i in range(8):
            write(target / "plugin.js", "OLD\n")
            write(target / "stale.js", f"OLD {i}\n")
            barrier = threading.Barrier(2)
            failures: list[BaseException] = []

            def worker(barrier=barrier, failures=failures):
                try:
                    barrier.wait(timeout=5)
                    api._sync_dir(source, target)
                except BaseException as exc:  # noqa: BLE001
                    failures.append(exc)

            threads = [threading.Thread(target=worker, daemon=True) for _ in range(2)]
            for thread in threads:
                thread.start()
            for thread in threads:
                thread.join(10)
            if any(thread.is_alive() for thread in threads):
                stuck.append(i)
            iter_errors.extend(failures)
        check("concurrent _sync_dir raises in neither thread", iter_errors == [], repr(iter_errors))
        check("no concurrent worker thread is still alive after join", stuck == [], str(stuck))
        files = sorted(p.relative_to(target).as_posix() for p in target.rglob("*") if p.is_file())
        check("target holds exactly the source files (no duplicates, stale removed)",
              files == ["lib/helper.js", "plugin.js"], str(files))
        check("target plugin.js has the source bytes",
              (target / "plugin.js").read_text(encoding="utf-8") == "export default { id: 'concurrent' }\n")
        leftovers = [p.name for p in target.parent.iterdir() if ".staging-" in p.name or ".backup-" in p.name]
        check("no staging/backup directories left behind after concurrent swap", leftovers == [], str(leftovers))
    finally:
        shutil.rmtree(base, ignore_errors=True)


# ── 15. Windows directory junctions are reparse links, never followed ────────
def test_junction_reparse_points_rejected():
    print("\n[junction reparse points]")
    base, root, active, src, _ = sandbox()
    try:
        outside_plugin = add_plugin(base / "outside", "junc_escape", desktop=True)
        outside_desktop = base / "outside-desktop"
        write(outside_desktop / "plugin.js", "export default { id: 'junc_desktop' }\n")
        outside_manifest = write(base / "outside-yaml" / "plugin.yaml",
                                 "name: junc_yaml\nversion: 0.1.0\ndescription: x\n")
        outside_tree = base / "outside-tree"
        write(outside_tree / "secret.txt", "TOPSECRET-JUNCTION\n")
        write(outside_tree / "nested" / "deep.txt", "DEEP\n")

        j_linked_dir = make_junction(src / "linked_junc", outside_plugin)
        write(src / "desktop_junc" / "plugin.yaml",
              "name: desktop_junc\nversion: 0.1.0\ndescription: x\n")
        j_desktop = make_junction(src / "desktop_junc" / "desktop", outside_desktop)
        (src / "manifest_junc").mkdir(parents=True, exist_ok=True)
        j_manifest = make_junction(src / "manifest_junc" / "plugin.yaml", outside_manifest)

        scan_root = base / "scan-root"
        write(scan_root / "a.txt", "A\n")
        write(scan_root / "child" / "ok.txt", "OK\n")
        j_collect = make_junction(scan_root / "child" / "jdir", outside_tree)

        if j_linked_dir:
            check("junction is detected as a reparse link",
                  api._is_reparse_link(src / "linked_junc") is True)
        else:
            print("  SKIP junction creation (unsupported on this platform/FS)")
        if os.name == "nt":
            check("at least one Windows junction was created for the test",
                  any((j_linked_dir, j_desktop, j_manifest, j_collect)),
                  repr((j_linked_dir, j_desktop, j_manifest, j_collect)))

        rels = sorted(rel for rel, _ in api._collect_files(scan_root, frozenset()))
        check("_collect_files does not descend into a subdirectory junction",
              rels == ["a.txt", "child/ok.txt"], str(rels))
        if j_collect:
            check("junction bytes are never pulled out of the selection",
                  all("secret" not in rel and "deep" not in rel for rel in rels), str(rels))

        original = with_homes(root, active, lambda names, *args, **kwargs: {"enabled": list(names), "failed": [], "gateway_reloaded": False})
        try:
            res = api.import_directory({"directory": str(src)})
        finally:
            restore(*original)
        check("route ok envelope", res.get("ok") is True, str(res))
        data = res.get("data") or {}
        items = data.get("items") or []
        ignored = data.get("ignored") or []
        names = [i.get("name") for i in items]

        if j_linked_dir:
            check("top-level junction plugin directory is not imported",
                  "junc_escape" not in names and not (root / "desktop-plugins" / "junc_escape").exists(),
                  str(names))
        if j_manifest:
            check("junction plugin.yaml is not accepted",
                  "junc_yaml" not in names and "manifest_junc" in ignored,
                  f"names={names} ignored={ignored}")
        if j_desktop:
            dlink = next((i for i in items if i.get("name") == "desktop_junc"), None)
            check("junction desktop/ half is not accepted",
                  dlink is not None and dlink.get("desktop") is None
                  and not (root / "desktop-plugins" / "desktop_junc").exists(),
                  str(dlink))
    finally:
        shutil.rmtree(base, ignore_errors=True)


# ── 16. plugin names differing only by case collide like the Windows target ──
def test_case_insensitive_duplicate_names():
    print("\n[case-insensitive duplicate names]")
    base, root, active, src, _ = sandbox()
    try:
        write(src / "case-a" / "plugin.yaml", "name: CaseDup\nversion: 0.1.0\ndescription: first\n")
        write(src / "case-a" / "desktop" / "plugin.js", "export default { id: 'CaseDup' }\n")
        write(src / "case-b" / "plugin.yaml", "name: casedup\nversion: 0.1.0\ndescription: second\n")
        write(src / "case-b" / "desktop" / "plugin.js", "export default { id: 'casedup' }\n")
        original = with_homes(root, active, lambda names, *args, **kwargs: {"enabled": list(names), "failed": [], "gateway_reloaded": False})
        try:
            res = api.import_directory({"directory": str(src)})
        finally:
            restore(*original)
        check("route ok envelope", res.get("ok") is True, str(res))
        data = res.get("data") or {}
        items = data.get("items") or []
        errors = data.get("errors") or []
        names = [i.get("name") for i in items]
        check("case-variant duplicate listed once in items", names == ["CaseDup"], str(names))
        plugin_js = root / "desktop-plugins" / "CaseDup" / "plugin.js"
        check("case-variant first directory wins",
              plugin_js.is_file() and "id: 'CaseDup'" in plugin_js.read_text(encoding="utf-8"),
              str(items))
        dup_errors = [e for e in errors if e.get("dir") == "case-b"]
        check("case-variant second directory reported in errors",
              len(dup_errors) == 1 and "casedup" in dup_errors[0].get("error", "")
              and "case-a" in dup_errors[0].get("error", "")
              and "case-b" in dup_errors[0].get("error", ""),
              str(errors))
    finally:
        shutil.rmtree(base, ignore_errors=True)


# ── 17. a half-less or failed first directory does not reserve the name ──────
def test_seen_recorded_only_after_successful_import():
    print("\n[seen recorded only after a real import]")
    base, root, active, src, _ = sandbox()
    try:
        write(src / "nohalf-a" / "plugin.yaml", "name: shared\nversion: 0.1.0\ndescription: first\n")
        write(src / "nohalf-b" / "plugin.yaml", "name: shared\nversion: 0.1.0\ndescription: second\n")
        write(src / "nohalf-b" / "desktop" / "plugin.js", "export default { id: 'shared-second' }\n")
        write(src / "boom-a" / "plugin.yaml", "name: boomdup\nversion: 0.1.0\ndescription: first\n")
        write(src / "boom-a" / "desktop" / "plugin.js", "export default { id: 'boom-a' }\n")
        write(src / "boom-b" / "plugin.yaml", "name: boomdup\nversion: 0.1.0\ndescription: second\n")
        write(src / "boom-b" / "desktop" / "plugin.js", "export default { id: 'boom-b' }\n")

        original_sync = api._sync_dir

        def failing_sync(src_arg, dst_arg, **kwargs):
            if "boom-a" in Path(src_arg).parts:
                raise OSError("boom from boom-a")
            return original_sync(src_arg, dst_arg, **kwargs)

        api._sync_dir = failing_sync
        original = with_homes(root, active, lambda names, *args, **kwargs: {"enabled": list(names), "failed": [], "gateway_reloaded": False})
        try:
            res = api.import_directory({"directory": str(src)})
        finally:
            restore(*original)
            api._sync_dir = original_sync
        check("route ok envelope", res.get("ok") is True, str(res))
        data = res.get("data") or {}
        items = data.get("items") or []
        errors = data.get("errors") or []
        shared = [i for i in items if i.get("name") == "shared"]
        check("half-less first directory does not reserve the name",
              len(shared) == 2 and shared[0].get("desktop") is None
              and shared[1].get("dir") == "nohalf-b" and shared[1].get("desktop") is not None
              and "shared-second" in (root / "desktop-plugins" / "shared" / "plugin.js").read_text(encoding="utf-8"),
              str(shared))
        check("half-less first directory produces no duplicate error",
              [e for e in errors if "重复" in e.get("error", "")] == [], str(errors))
        boom = [i for i in items if i.get("name") == "boomdup"]
        check("failed first directory does not reserve the name",
              len(boom) == 1 and boom[0].get("dir") == "boom-b"
              and "boom-b" in (root / "desktop-plugins" / "boomdup" / "plugin.js").read_text(encoding="utf-8"),
              str(boom))
        check("failed first directory reported in errors",
              any(e.get("dir") == "boom-a" and "boom from boom-a" in e.get("error", "") for e in errors),
              str(errors))
    finally:
        shutil.rmtree(base, ignore_errors=True)


# ── 18. failed rollback keeps the backup (old version is not destroyed) ──────
def test_sync_dir_keeps_backup_when_rollback_fails():
    print("\n[_sync_dir backup kept when rollback fails]")
    base, root, active, src, _ = sandbox()
    try:
        source = src / "rollback-src"
        write(source / "plugin.js", "NEW VERSION\n")
        target = root / "desktop-plugins" / "rollback"
        write(target / "plugin.js", "OLD VERSION\n")
        original_rename = api.os.rename
        calls: list[tuple[str, str]] = []

        def failing_rename(a, b):
            calls.append((str(a), str(b)))
            if len(calls) == 1:
                return original_rename(a, b)
            raise OSError("simulated rename failure")

        api.os.rename = failing_rename
        raised = None
        try:
            api._sync_dir(source, target)
        except BaseException as exc:  # noqa: BLE001
            raised = exc
        finally:
            api.os.rename = original_rename
        check("_sync_dir raises when swap and rollback renames fail", isinstance(raised, OSError), repr(raised))
        check("first rename moved the old tree into a backup",
              len(calls) >= 2 and ".backup-" in calls[0][1], str(calls))
        backups = sorted(p for p in target.parent.iterdir()
                         if p.is_dir() and ".backup-" in p.name)
        check("backup directory preserved after failed rollback",
              len(backups) == 1
              and (backups[0] / "plugin.js").read_text(encoding="utf-8") == "OLD VERSION\n",
              str([p.name for p in target.parent.iterdir()]))
        check("rollback error reports the recovery path to the caller",
              bool(backups) and str(backups[0]) in str(raised), repr(raised))
        check("staging directory still cleaned up after failure",
              [p.name for p in target.parent.iterdir() if ".staging-" in p.name] == [],
              str([p.name for p in target.parent.iterdir()]))
    finally:
        shutil.rmtree(base, ignore_errors=True)


def test_reparse_link_311_lstat_fallback():
    print("\n[reparse link Py3.11 lstat fallback]")
    base, root, active, src, _ = sandbox()
    try:
        candidate = write(base / "plain.txt", "x\n")
        saved = api.os

        class ReparseStat:
            st_file_attributes = api._FILE_ATTRIBUTE_REPARSE_POINT

        class PlainStat:
            st_file_attributes = 0x20
            st_mode = candidate.stat().st_mode

        def missing(_path):
            raise FileNotFoundError("gone")

        try:
            api.os = types.SimpleNamespace(name="nt", lstat=lambda _path: ReparseStat())
            check("simulated 3.11: reparse attribute detected via lstat fallback",
                  api._is_reparse_link(candidate) is True)
            api.os = types.SimpleNamespace(name="nt", lstat=lambda _path: PlainStat())
            check("simulated 3.11: ordinary file is not a reparse link",
                  api._is_reparse_link(candidate) is False)
            api.os = types.SimpleNamespace(name="nt", lstat=missing)
            check("simulated 3.11: missing path is not a link",
                  api._is_reparse_link(candidate) is False)
        finally:
            api.os = saved
        check("ordinary sandbox directory is not a reparse link",
              api._is_reparse_link(base) is False, str(base))
    finally:
        shutil.rmtree(base, ignore_errors=True)


def test_reload_needed_on_copied_python_files():
    print("\n[reload_needed vs changed]")
    base, root, active, src, _ = sandbox()
    saved = {name: sys.modules.get(name) for name in (
        "hermes_cli", "hermes_cli.plugins_cmd", "hermes_cli.plugins_activation", "hermes_constants")}
    state = {"activate": True, "reloaded": True, "reloads": 0}
    try:
        plugin = add_plugin(src, "omega", python=True)
        pkg = types.ModuleType("hermes_cli")
        cmd_mod = types.ModuleType("hermes_cli.plugins_cmd")
        setattr(cmd_mod, "_resolve_plugin_key", lambda name: name)
        setattr(cmd_mod, "_activate_key", lambda key, *, enable: state["activate"])
        act_mod = types.ModuleType("hermes_cli.plugins_activation")

        def reload_gateway():
            state["reloads"] += 1
            return {"reloaded": state["reloaded"]}

        setattr(act_mod, "reload_running_gateway", reload_gateway)
        setattr(pkg, "plugins_cmd", cmd_mod)
        setattr(pkg, "plugins_activation", act_mod)
        constants_mod = types.ModuleType("hermes_constants")
        setattr(constants_mod, "set_hermes_home_override", lambda home: object())
        setattr(constants_mod, "reset_hermes_home_override", lambda token: None)
        sys.modules["hermes_cli"] = pkg
        sys.modules["hermes_cli.plugins_cmd"] = cmd_mod
        sys.modules["hermes_cli.plugins_activation"] = act_mod
        sys.modules["hermes_constants"] = constants_mod

        restore_profiles = _stub_profiles([("fronter", active)])
        original_homes = api._hermes_homes
        api._hermes_homes = lambda: (active, root)
        try:
            # c) first enable: config written -> changed true, reload_needed true.
            res = api.import_directory({"directory": str(src), "profiles": ["fronter"]})
            data = res.get("data") or {}
            enable = data.get("enable") or {}
            check("c) first enable writes config: changed and reload_needed true",
                  enable.get("changed") is True and enable.get("reload_needed") is True, str(enable))
            check("c) first enable nudges the gateway once",
                  state["reloads"] == 1 and enable.get("gateway_reloaded") is True
                  and enable.get("pendingReload") == [], str(enable))

            # b) already enabled, source python changed -> copied, reload needed, changed false.
            state["activate"] = False
            write(plugin / "helper.py", "VALUE = 42\n")
            res = api.import_directory({"directory": str(src), "profiles": ["fronter"]})
            data = res.get("data") or {}
            enable = data.get("enable") or {}
            item = (data.get("items") or [{}])[0]
            row = next((r for r in (item.get("python") or {}).get("profiles", []) if r.get("name") == "fronter"), {})
            check("b) changed python half is copied into the profile", row.get("copied") is True, str(row))
            check("b) already enabled + copied -> changed false, reload_needed true",
                  enable.get("changed") is False and enable.get("reload_needed") is True, str(enable))
            check("b) copied files still nudge the gateway and report reloaded",
                  state["reloads"] == 2 and enable.get("gateway_reloaded") is True
                  and enable.get("pendingReload") == [], f"{state} {enable}")

            # a) already enabled, target already current -> no copy, no config write, no reload.
            res = api.import_directory({"directory": str(src), "profiles": ["fronter"]})
            data = res.get("data") or {}
            enable = data.get("enable") or {}
            item = (data.get("items") or [{}])[0]
            row = next((r for r in (item.get("python") or {}).get("profiles", []) if r.get("name") == "fronter"), {})
            check("a) unchanged python half is not copied", row.get("copied") is False, str(row))
            check("a) unchanged + already enabled -> changed false, reload_needed false",
                  enable.get("changed") is False and enable.get("reload_needed") is False, str(enable))
            check("a) unchanged + already enabled -> no gateway reload",
                  state["reloads"] == 2 and enable.get("gateway_reloaded") is False
                  and enable.get("pendingReload") == [], f"{state} {enable}")

            # Copied-only with a gateway that does not confirm: reload_needed true, pending listed.
            state["reloaded"] = False
            write(plugin / "helper.py", "VALUE = 43\n")
            res = api.import_directory({"directory": str(src), "profiles": ["fronter"]})
            enable = (res.get("data") or {}).get("enable") or {}
            check("copied-only + unconfirmed reload -> reload_needed true, pending listed",
                  enable.get("changed") is False and enable.get("reload_needed") is True
                  and enable.get("gateway_reloaded") is False
                  and enable.get("pendingReload") == ["fronter"],
                  f"{state} {enable}")
        finally:
            api._hermes_homes = original_homes
            restore_profiles()
    finally:
        for name, module in saved.items():
            if module is None:
                sys.modules.pop(name, None)
            else:
                sys.modules[name] = module
        shutil.rmtree(base, ignore_errors=True)


def test_skip_dirs_case_insensitive_on_windows():
    print("\n[_SKIP_DIRS case-insensitive]")
    if os.path.normcase("Tests") != os.path.normcase("tests"):
        print("  SKIP case-insensitive directory skip (case-sensitive filesystem)")
        return
    base, root, active, src, _ = sandbox()
    try:
        for junk, pname in (("Tests", "junk_Tests"), ("Node_Modules", "junk_Node_Modules"),
                            ("__PYCACHE__", "junk___PYCACHE__")):
            write(src / junk / "plugin.yaml", f"name: {pname}\nversion: 0.1.0\ndescription: x\n")
            write(src / junk / "desktop" / "plugin.js", "export default { id: 'junk_upper' }\n")
        write(src / "mixed" / "plugin.yaml", "name: mixed\nversion: 0.1.0\ndescription: x\n")
        write(src / "mixed" / "__init__.py", "def register(ctx):\n    return None\n")
        write(src / "mixed" / "Tests" / "test_x.py", "# skip\n")
        write(src / "mixed" / "Node_Modules" / "pkg.js", "x\n")
        write(src / "mixed" / "Keep.py", "OK = 1\n")
        original = with_homes(root, active, lambda names, *args, **kwargs: {
            "enabled": list(names), "failed": [], "gateway_reloaded": False})
        try:
            res = api.import_directory({"directory": str(src)})
        finally:
            restore(*original)
        data = res.get("data") or {}
        names = [i.get("name") for i in data.get("items", [])]
        check("uppercase junk dirs are not imported",
              not any(n in names for n in ("junk_Tests", "junk_Node_Modules", "junk___PYCACHE__")),
              str(names))
        check("uppercase junk dirs are not listed as ignored",
              not any(j in data.get("ignored", []) for j in ("Tests", "Node_Modules", "__PYCACHE__")),
              str(data.get("ignored")))
        dest = active / "plugins" / "mixed"
        check("uppercase Tests/Node_Modules skipped in python copy",
              (dest / "Keep.py").is_file() and not (dest / "Tests").exists()
              and not (dest / "Node_Modules").exists(),
              str(sorted(p.name for p in dest.iterdir())) if dest.exists() else str(dest))
    finally:
        shutil.rmtree(base, ignore_errors=True)


def test_reserved_markers_and_destination_links():
    print("\n[trusted targets and reserved package markers]")
    base, root, active, src, other = sandbox()
    try:
        plugin = add_plugin(src, "guard", python=True)
        desktop = root / "desktop-plugins" / "guard"
        package = root / "plugins" / "guard" / "desktop"
        sentinel = write(package / "plugin.js", "original")
        marker = desktop / api._MARKER
        source_marker = write(plugin / "desktop" / api._MARKER, json.dumps({"source": str(package)}))
        data = api._import_directory(src, active, root, [("active", active)])
        check("source cannot install a marker or redirect desktop writes",
              not data["errors"] and not marker.exists() and sentinel.read_text() == "original"
              and not (active / "plugins" / "guard" / "desktop" / api._MARKER).exists(), str(data))

        write(marker, json.dumps({"source": str(package), "version": 3}))
        unrelated = root / "unrelated" / "guard" / "desktop"
        keep = write(unrelated / "keep", "unchanged")
        write(source_marker, json.dumps({"source": str(unrelated)}))
        write(plugin / "desktop" / "plugin.js", "updated")
        api._import_directory(src, active, root, [("active", active)])
        check("host marker survives conflicting input, only its own package is updated",
              json.loads(marker.read_text())["version"] == 3 and sentinel.read_text() == "updated"
              and keep.read_text() == "unchanged")

        write(marker, json.dumps({"source": str(unrelated)}))
        write(plugin / "desktop" / "plugin.js", "new version")
        data = api._import_directory(src, active, root, [("active", active)])
        check("malformed host target blocks desktop replacement and reports a partial error",
              bool(data["items"][0].get("desktopError")) and keep.exists()
              and (desktop / "plugin.js").read_text() == "updated", str(data))

        outside = write(other / "plugin.js", "protected")
        link = desktop / "linked"
        if os.name == "nt":
            linked = make_junction(link, other)
        else:
            link.symlink_to(other, target_is_directory=True)
            linked = True
        if linked:
            marker.unlink()
            data = api._import_directory(src, active, root, [("active", active)])
            check("a destination link cannot be traversed or replaced",
                  bool(data["items"][0].get("desktopError")) and link.exists()
                  and outside.read_text() == "protected" and (desktop / "plugin.js").read_text() == "updated",
                  str(data))
    finally:
        shutil.rmtree(base, ignore_errors=True)


def test_exact_reimport_and_incomplete_scan():
    print("\n[re-import accuracy and incomplete scan]")
    base, root, active, src, _ = sandbox()
    try:
        plugin = add_plugin(src, "warm", desktop=False, python=True)
        source = write(plugin / "lib" / "part.py", "one")
        target = active / "plugins" / "warm"
        selected = [("active", active), ("default", root)]
        with patch.object(api, "_collect_files", wraps=api._collect_files) as collect:
            data = api._import_directory(src, active, root, selected)
        check("the Python source is scanned once for two profiles",
              sum(call.args[0] == plugin for call in collect.call_args_list) == 1
              and len(data["items"][0]["python"]["profiles"]) == 2, str(collect.call_args_list))
        cache = write(target / "__pycache__" / "part.pyc", "generated")
        data = api._import_directory(src, active, root, selected)
        check("generated bytecode alone triggers no replacement",
              not data["items"][0]["python"]["copied"] and cache.exists(), str(data))
        before = source.stat()
        write(source, "two")
        os.utime(source, ns=(before.st_atime_ns, before.st_mtime_ns))
        data = api._import_directory(src, active, root, selected)
        check("same-size edit with restored mtime reaches every profile",
              (target / "lib" / "part.py").read_text() == "two"
              and (root / "plugins" / "warm" / "lib" / "part.py").read_text() == "two"
              and data["items"][0]["python"]["files"] == 2, str(data))

        scan = os.scandir

        def deny_lib(path):
            if Path(path) == source.parent:
                raise PermissionError("source denied")
            return scan(path)

        with patch.object(api.os, "scandir", deny_lib):
            data = api._import_directory(src, active, root, selected)
        check("a read failure aborts the incomplete package without deleting installed files",
              not data["items"] and "source denied" in data["errors"][0]["error"]
              and (target / "lib" / "part.py").read_text() == "two", str(data))

        try:
            api._sync_dir(plugin / "lib", plugin)
        except ValueError:
            rejected = True
        else:
            rejected = False
        check("nested source cannot replace its parent directory", rejected and source.exists())
    finally:
        shutil.rmtree(base, ignore_errors=True)


def test_failed_target_does_not_enable_or_reserve_name():
    print("\n[partial profile failures]")
    base, root, active, src, _ = sandbox()
    try:
        first = add_plugin(src, "first", desktop=False, python=True)
        write(first / "plugin.yaml", "name: shared\n")
        write(root / "plugins" / "shared" / "helper.py", "old")
        sync = api._sync_dir

        def deny_first(source, target, **kwargs):
            if source == first and target == active / "plugins" / "shared":
                raise PermissionError("denied")
            return sync(source, target, **kwargs)

        with patch.object(api, "_sync_dir", deny_first), patch.object(api, "_hermes_homes", return_value=(active, root)), \
                patch.object(api, "_enable_python", return_value={}) as enable:
            response = api.import_directory({"directory": str(src)})
            check("a successful default mirror never activates a failed active-profile copy",
                  response.get("ok") and enable.call_args.args == ([],)
                  and not enable.call_args.kwargs.get("files_changed")
                  and (root / "plugins" / "shared" / "helper.py").read_text().startswith("VALUE"), str(response))
            second = add_plugin(src, "second", desktop=False, python=True)
            write(second / "plugin.yaml", "name: shared\n")
            data = api._import_directory(src, active, root, [("active", active)])
            check("fully failed Python copy does not reserve the name",
                  [item["dir"] for item in data["items"]] == ["second"]
                  and [err["dir"] for err in data["errors"]] == ["first"], str(data))
    finally:
        shutil.rmtree(base, ignore_errors=True)


def test_profile_ancestor_checks():
    print("\n[profile path checks]")
    base, root, active, src, outside = sandbox()
    try:
        add_plugin(src, "guard", python=True)
        link = root / "linked-profiles"
        old = write(outside / "bad" / "plugins" / "guard" / "helper.py", "untouched")
        if os.name == "nt":
            if not make_junction(link, outside):
                print("  SKIP junction creation (unsupported on this filesystem)")
                return
        else:
            link.symlink_to(outside, target_is_directory=True)
        selected = [("bad", link / "bad"), ("ok", active)]
        data = api._import_directory(src, active, root, selected)
        bad, good = data["items"][0]["python"]["profiles"]
        check("linked profile ancestor blocks only that target",
              "链接" in bad.get("error", "") and old.read_text() == "untouched"
              and good["copied"] and (active / "plugins" / "guard" / "helper.py").exists(), str(data))

        previous = write(root / "desktop-plugins" / "guard" / "plugin.js", "keep")
        lstat = api.os.lstat

        def deny_marker(path, *args, **kwargs):
            if Path(path) == previous.parent / api._MARKER:
                raise PermissionError("marker denied")
            return lstat(path, *args, **kwargs)

        with patch.object(api.os, "lstat", deny_marker):
            data = api._import_directory(src, active, root, [("ok", active)])
        check("permission errors are never classified as an absent marker",
              "marker denied" in data["items"][0].get("desktopError", "")
              and previous.read_text() == "keep", str(data))
    finally:
        shutil.rmtree(base, ignore_errors=True)


def main() -> int:
    test_both_halves_and_overwrite()
    test_js_only_plugin()
    test_scan_classification()
    test_malformed_manifests_never_select_an_install_target()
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
    test_scan_symlinks_junk_and_duplicates()
    test_sync_dir_concurrent_swap()
    test_junction_reparse_points_rejected()
    test_case_insensitive_duplicate_names()
    test_seen_recorded_only_after_successful_import()
    test_sync_dir_keeps_backup_when_rollback_fails()
    test_reparse_link_311_lstat_fallback()
    test_reload_needed_on_copied_python_files()
    test_skip_dirs_case_insensitive_on_windows()
    test_reserved_markers_and_destination_links()
    test_exact_reimport_and_incomplete_scan()
    test_failed_target_does_not_enable_or_reserve_name()
    test_profile_ancestor_checks()
    print(f"\n{'FAILED: ' + str(failures) if failures else 'ALL PASS'}")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
