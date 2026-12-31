"""Backend route tests for the git-ops dashboard half.

Run with any python that has fastapi installed:
  python tests/test_api.py

No Hermes install path and no model call are needed: the LLM door is stubbed, so this
file cannot drift onto one machine's install layout.
"""

from __future__ import annotations

import importlib.util
import os
import sys
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

PLUGIN_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(Path(__file__).resolve().parent))

from fastapi import FastAPI  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

from test_gitops import Fixture, FakeLlm, run, gitops  # noqa: E402  (its sys.path insert loads the core)

BASE = "/api/plugins/git-ops"


def load_api():
    name = "hermes_gitops_api"
    spec = importlib.util.spec_from_file_location(name, PLUGIN_ROOT / "dashboard" / "plugin_api.py")
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


def main() -> int:
    api = load_api()
    api._llm = lambda: FakeLlm()  # never reach the real model/config here
    # The dashboard loads gitops.py by path; the tools load it with the package. One lock
    # table must serve both, or a pane commit and an agent commit take different locks.
    check_shared = api.gitops._REPO_LOCKS is gitops._REPO_LOCKS
    app = FastAPI()
    app.include_router(api.router, prefix=BASE)
    client = TestClient(app)
    fx = Fixture()
    failures = []

    def check(label, cond, detail=""):
        print(("PASS " if cond else "FAIL ") + label + ("" if cond else f" :: {detail}"))
        if not cond:
            failures.append(label)

    try:
        check("the dashboard core shares the tool core's repo locks", check_shared)
        work = str(fx.work)
        r = client.get(f"{BASE}/repos", params={"roots": str(fx.root), "cwd": work}).json()
        check("GET /repos ok", r.get("ok"), r)
        kinds = {Path(x["path"]).name: x["kind"] for x in r["data"]["repos"]}
        check("scan sees submodule", kinds.get("lib") == "submodule", kinds)
        check("scan lists each repo once",
              len(r["data"]["repos"]) == len({x["path"].lower() for x in r["data"]["repos"]}), kinds)

        r = client.get(f"{BASE}/repos", params={"roots": str(fx.root), "cwd": work,
                                                "probe": "false"}).json()
        pending = {Path(x["path"]).name: x for x in r["data"]["repos"]} if r.get("ok") else {}
        check("GET /repos?probe=0 answers from disk with pending rows",
              r.get("ok") and pending.get("work", {}).get("pending") is True
              and pending.get("lib", {}).get("kind") == "submodule", r)

        comma = fx.root / "app, mobile"
        run("init", "-b", "main", str(comma), env=fx.env)
        r = client.get(f"{BASE}/repos", params={"roots": str(comma), "cwd": str(comma),
                                               "probe": 0, "depth": 0}).json()
        check("GET /repos treats a comma in the workspace as a literal path",
              r.get("ok") and [Path(x["path"]) for x in r["data"]["repos"]] == [comma], r)
        r = client.get(f"{BASE}/repos", params={"roots": "work,sub-work", "cwd": str(fx.root),
                                               "probe": 0, "depth": 0}).json()
        check("GET /repos resolves comma-separated relative roots against the workspace",
              r.get("ok") and {Path(x["path"]) for x in r["data"]["repos"]} == {fx.work, fx.sub_work}, r)

        r = client.get(f"{BASE}/status", params={"repo": ".", "cwd": work}).json()
        check("GET /status branch", r["ok"] and r["data"]["branch"] == "main", r)
        check("GET /status carries the sig the pane skips renders with",
              bool(r["ok"] and r["data"].get("sig")), r)

        current = r["data"]
        poll = {"repo": ".", "cwd": work, "known_sig": current["sig"]}
        r = client.get(f"{BASE}/status", params=poll).json()
        check("GET /status skips unchanged file lists",
              r.get("ok") and r["data"] == {"path": current["path"], "sig": current["sig"],
                                            "unchanged": True}, r)
        extra = fx.write(fx.work, "status probe.tmp", "new")
        try:
            r = client.get(f"{BASE}/status", params=poll).json()
            check("GET /status returns full changes for a stale signature",
                  r.get("ok") and r["data"]["sig"] != current["sig"]
                  and {"code": "??", "path": extra} in r["data"].get("files", []), r)
            full = r["data"]
            r = client.get(f"{BASE}/status", params={"cwd": work, "summary": 1}).json()
            row = {key: full[key] for key in ("path", "branch", "upstream", "ahead", "behind")}
            check("GET /status?summary=1 counts untracked files without sending them",
                  r.get("ok") and r["data"] == {**row, "dirty": len(full["files"])}, r)
        finally:
            (fx.work / extra).unlink()

        # 状态栏分支菜单：列本地分支 + 切换，两条路由各一条断言。
        r = client.get(f"{BASE}/branches", params={"repo": ".", "cwd": work}).json()
        names = {b["name"] for b in r["data"]["branches"]} if r.get("ok") else set()
        check("GET /branches lists the local branches", r.get("ok") and "main" in names, r)
        check("GET /branches marks the checked-out one",
              bool(r.get("ok")) and r["data"]["current"] == "main", r)
        run("branch", "api-probe", cwd=fx.work, env=fx.env)
        r = client.post(f"{BASE}/branch", json={"repo": work, "branch": "api-probe",
                                               "cwd": work}).json()
        check("POST /branch switches", r.get("ok") and r["data"]["branch"] == "api-probe", r)
        r = client.post(f"{BASE}/branch", json={"repo": work, "branch": "nope",
                                               "cwd": work}).json()
        check("POST /branch refuses a name it does not have", not r.get("ok"), r)
        r = client.post(f"{BASE}/branch", json={"repo": work, "branch": 5,
                                               "cwd": work}).json()
        check("POST /branch refuses a non-string name", not r.get("ok")
              and "branch name is required" in r.get("error", ""), r)
        r = client.post(f"{BASE}/branch", json={"repo": work, "branch": "main",
                                               "cwd": work}).json()
        check("POST /branch switches back", r.get("ok") and r["data"]["branch"] == "main", r)

        # 远程分支行：列 refs/remotes，以及「本地无同名分支则建跟踪分支」的切换。
        run("push", "origin", "HEAD:refs/heads/api-remote", cwd=fx.work, env=fx.env)
        run("fetch", "origin", cwd=fx.work, env=fx.env)
        r = client.get(f"{BASE}/remote-branches", params={"repo": ".", "cwd": work}).json()
        rnames = {b["name"] for b in r["data"]["branches"]} if r.get("ok") else set()
        check("GET /remote-branches lists the remote branches",
              r.get("ok") and "origin/main" in rnames and "origin/api-remote" in rnames, r)
        check("GET /remote-branches marks the checked-out branch's upstream",
              bool(r.get("ok")) and r["data"]["current"] == "origin/main", r)
        r = client.post(f"{BASE}/remote-branch",
                        json={"repo": work, "remote_branch": "origin/api-remote",
                              "cwd": work}).json()
        check("POST /remote-branch creates and switches to a tracking branch",
              r.get("ok") and r["data"]["branch"] == "api-remote"
              and r["data"]["created"] is True, r)
        r = client.post(f"{BASE}/remote-branch",
                        json={"repo": work, "remote_branch": "origin/nope",
                              "cwd": work}).json()
        check("POST /remote-branch refuses a name it does not have", not r.get("ok"), r)
        r = client.post(f"{BASE}/branch", json={"repo": work, "branch": "main",
                                               "cwd": work}).json()
        check("POST /branch switches back after the remote pick",
              r.get("ok") and r["data"]["branch"] == "main", r)
        run("branch", "-D", "api-remote", cwd=fx.work, env=fx.env)
        run("push", "origin", "--delete", "api-remote", cwd=fx.work, env=fx.env)
        run("fetch", "--prune", "origin", cwd=fx.work, env=fx.env)

        # 远端下拉：/remotes 报出活跃的推送 / 拉取远端；/remote 一次写 pushRemote 与 upstream。
        mirror = fx._bare("api-mirror.git")
        run("remote", "add", "mirror", str(mirror), cwd=fx.work, env=fx.env)
        r = client.get(f"{BASE}/remotes", params={"repo": ".", "cwd": work}).json()
        rnames = [x["name"] for x in r["data"]["remotes"]] if r.get("ok") else []
        check("GET /remotes lists the configured remotes",
              r.get("ok") and "origin" in rnames and "mirror" in rnames, r)
        check("GET /remotes names the active push/pull remotes",
              bool(r.get("ok")) and r["data"]["active"] == {"push": "origin", "pull": "origin"}, r)
        r = client.post(f"{BASE}/remote",
                        json={"repo": ".", "remote": "mirror", "cwd": work}).json()
        check("POST /remote refuses a remote with no branch to track yet",
              not r.get("ok") and "has no branch" in r.get("error", ""), r)
        run("push", "mirror", "main", cwd=fx.work, env=fx.env)
        announced = []
        real_announce = api._announce
        api._announce = lambda kind, data: announced.append((kind, (data or {}).get("path")))
        try:
            r = client.post(f"{BASE}/remote",
                            json={"repo": ".", "remote": "mirror", "cwd": work}).json()
        finally:
            api._announce = real_announce
        check("POST /remote unifies push and pull on one remote",
              r.get("ok") and r["data"]["remote"] == "mirror"
              and r["data"]["upstream"] == "mirror/main", r)
        check("POST /remote announces a branch change",
              [k for k, _ in announced] == ["branch"], announced)
        r = client.get(f"{BASE}/remotes", params={"repo": ".", "cwd": work}).json()
        check("GET /remotes reports the unified active remote",
              bool(r.get("ok")) and r["data"]["active"] == {"push": "mirror", "pull": "mirror"}, r)
        r = client.post(f"{BASE}/remote",
                        json={"repo": ".", "remote": "nowhere", "cwd": work}).json()
        check("POST /remote refuses an unknown remote",
              not r.get("ok") and "no remote named" in r.get("error", ""), r)
        r = client.post(f"{BASE}/remote",
                        json={"repo": ".", "remote": "origin", "cwd": work}).json()
        check("POST /remote switches the unified remote back to origin",
              r.get("ok") and r["data"]["upstream"] == "origin/main", r)

        # 刷新按钮走 fresh=1：walk memo 还在有效期内也要重新走盘，否则新建的仓库看不见。
        r = client.get(f"{BASE}/repos", params={"roots": str(fx.root), "cwd": work,
                                                "fresh": "true"}).json()
        check("GET /repos?fresh=1 answers the same list",
              r.get("ok") and r["data"]["count"] >= 2, r)

        # 面板拉取靠这一条：plugin_api.py 只在挂载时 import 一次，所以两次请求之间
        # 修改 gitops.py 也必须生效，否则部署后仍跑旧代码直到 gateway 重启。
        probe = fx.root / "core-probe"
        probe.mkdir()
        core = probe / "gitops.py"
        core.write_text("VALUE = 'v1'\n", encoding="utf-8")
        check("core reload v1", api._load_gitops(core).VALUE == "v1")
        core.write_text("VALUE = 'v2'\n", encoding="utf-8")
        os.utime(core, (1, 1))  # 保证 mtime 与第一次不同
        check("core reload follows the file on disk", api._load_gitops(core).VALUE == "v2", core.stat().st_mtime_ns)

        # 半保存的核心文件不能让所有 REST 路由 500：保留上一版可用模块，只在首次加载时抛。
        broken_dir = fx.root / "core-broken-probe"
        broken_dir.mkdir()
        broken_file = broken_dir / "gitops.py"
        broken_file.write_text("VALUE = 'good'\n", encoding="utf-8")
        loaded_name = "hermes_gitops_broken_probe"
        loaded = api._load_module(loaded_name, broken_file)
        broken_file.write_text("def broken(:\n", encoding="utf-8")
        os.utime(broken_file, ns=(broken_file.stat().st_atime_ns,
                                  broken_file.stat().st_mtime_ns + 1_000_000_000))
        kept = api._load_module(loaded_name, broken_file)
        check("a half-saved module keeps the last good module (no 500 from every route)",
              loaded.VALUE == "good" and kept is loaded and kept.VALUE == "good")

        # 同 mtime 但 size 变了（原子写常见）也必须重载。
        same_dir = fx.root / "core-same-mtime-probe"
        same_dir.mkdir()
        same_file = same_dir / "gitops.py"
        same_file.write_text("VALUE = 'a'\n", encoding="utf-8")
        stamp_before = same_file.stat()
        same_loaded = api._load_module("hermes_gitops_same_mtime_probe", same_file)
        same_file.write_text("VALUE = 'bb'\n", encoding="utf-8")
        os.utime(same_file, ns=(stamp_before.st_atime_ns, stamp_before.st_mtime_ns))
        same_reloaded = api._load_module("hermes_gitops_same_mtime_probe", same_file)
        check("a same-mtime size change still reloads the module",
              same_loaded.VALUE == "a" and same_reloaded.VALUE == "bb",
              (same_loaded.VALUE, same_reloaded.VALUE))

        r = client.get(f"{BASE}/status", params={"repo": ".", "cwd": ""}).json()
        check("GET /status without cwd does not scan $HOME", r.get("ok") is False or r["data"]["path"], r)

        r = client.get(f"{BASE}/files", params={"repo": ".", "cwd": work}).json()
        check("GET /files ok", r.get("ok") and r["data"]["count"] >= 1, r)
        fx.write(fx.work, "ignored-by-api.tmp", "x\n")
        r = client.get(f"{BASE}/files", params={"repo": ".", "cwd": work,
                                                "include_untracked": "false"}).json()
        check("GET /files include_untracked=false drops untracked",
              r.get("ok") and "ignored-by-api.tmp" not in r["data"]["files"], r)
        (fx.work / "ignored-by-api.tmp").unlink()

        fx.write(fx.work, "api.txt", "x\n")
        r = client.get(f"{BASE}/diff", params={"repo": ".", "path": "api.txt", "cwd": work}).json()
        check("GET /diff (new file)", r.get("ok") and "api.txt" in r["data"]["diff"], r)

        fx.write(fx.work, "api-fresh.txt", "fresh body\n")
        r = client.get(f"{BASE}/diff", params={"repo": ".", "path": "api-fresh.txt", "cwd": work,
                                              "untracked": "true"}).json()
        check("GET /diff untracked=true reads the file, no git call",
              r.get("ok") and "fresh body" in r["data"]["diff"], r)
        (fx.work / "api-fresh.txt").unlink()

        (fx.work / "readme.txt").write_text("hello\nchanged\n", encoding="utf-8")
        r = client.get(f"{BASE}/diff", params={"repo": ".", "path": "readme.txt", "cwd": work}).json()
        check("GET /diff (tracked) has +++ b/ header",
              r.get("ok") and "+++ b/readme.txt" in r["data"]["diff"], r)

        r = client.get(f"{BASE}/diff",
                       params={"repo": ".", "path": "../escape.txt", "cwd": work}).json()
        check("GET /diff refuses a path outside the repo",
              r.get("ok") is False and "escapes" in r["error"], r)

        # An absolute path on another drive: commonpath raises there, the guard must still
        # answer "escapes" rather than leaking a ValueError.
        r = client.get(f"{BASE}/diff",
                       params={"repo": ".", "path": "/outside/escape.txt", "cwd": work}).json()
        check("GET /diff refuses an absolute path outside the repo",
              r.get("ok") is False and "escapes" in r["error"], r)

        fx.write(fx.work, "my file.txt", "spaced\n")
        r = client.get(f"{BASE}/diff", params={"repo": ".", "path": "my file.txt", "cwd": work}).json()
        check("GET /diff handles a path with a space",
              r.get("ok") and "my file.txt" in r["data"]["diff"] and "spaced" in r["data"]["diff"], r)

        r = client.post(f"{BASE}/commit-info",
                        json={"repo": ".", "paths": ["api.txt"], "cwd": work}).json()
        check("POST /commit-info", r.get("ok") and r["data"]["header"], r)
        message = r["data"]["message"] if r.get("ok") else ""

        # REST 变更也要像 agent 工具那样广播出去：其他窗口否则只能等自己的轮询退避。
        announced = []
        real_announce = api._announce
        api._announce = lambda kind, data: announced.append((kind, (data or {}).get("path")))
        try:
            r = client.post(f"{BASE}/commit",
                            json={"repo": ".", "paths": ["api.txt"], "message": message,
                                  "cwd": work}).json()
            failed_r = client.post(f"{BASE}/commit",
                                   json={"repo": ".", "paths": ["nope.txt"], "cwd": work}).json()
        finally:
            api._announce = real_announce
        check("POST /commit", r.get("ok") and r["data"]["sha"], r)
        check("a REST mutation announces its change to every window",
              [kind for kind, _ in announced] == ["commit"], announced)
        check("a refused REST mutation announces nothing",
              failed_r.get("ok") is False and [kind for kind, _ in announced] == ["commit"],
              announced)

        r = client.post(f"{BASE}/push", json={"repo": ".", "cwd": work}).json()
        check("POST /push verified", r.get("ok") and r["data"]["verified"], r)

        r = client.post(f"{BASE}/push",
                        json={"repo": ".", "cwd": work, "remote": "mirror"}).json()
        check("POST /push with an explicit remote pushes there and verifies",
              r.get("ok") and r["data"]["remote"] == "mirror" and r["data"]["verified"], r)
        r = client.post(f"{BASE}/push",
                        json={"repo": ".", "cwd": work, "remote": "nowhere"}).json()
        check("POST /push refuses an unknown remote",
              not r.get("ok") and "no remote named" in r.get("error", ""), r)
        run("remote", "remove", "mirror", cwd=fx.work, env=fx.env)

        r = client.post(f"{BASE}/pull",
                        json={"repo": ".", "cwd": work, "submodules": False}).json()
        check("POST /pull no-op", r.get("ok") and r["data"]["behind"] == 0, r)

        # /operation is the way out of a conflicted pull; with nothing in flight it must say
        # so rather than run an empty git command.
        r = client.post(f"{BASE}/operation",
                        json={"repo": ".", "action": "abort", "cwd": work}).json()
        check("POST /operation with nothing in flight refuses",
              r.get("ok") is False and "no operation in progress" in r["error"], r)
        r = client.post(f"{BASE}/operation",
                        json={"repo": ".", "action": "nope", "cwd": work}).json()
        check("POST /operation rejects an unknown action",
              r.get("ok") is False and "action must be" in r["error"], r)

        r = client.post(f"{BASE}/commit",
                        json={"repo": ".", "paths": ["missing.txt"], "cwd": work}).json()
        check("POST /commit rejects bad path", r.get("ok") is False and "not present" in r["error"], r)
        check("a refused mutation still carries the git trace it ran",
              isinstance(r.get("log"), list) and bool(r["log"]), r)

        # 显式 message 不需要模型：_llm 不可用也不该构造它（路径拒绝照旧、不含 ImportError）；
        # 自动生成 message 时才建模型，且 _llm() 与 depth 解析都在信封内（不是 500）。
        real_llm = api._llm
        api._llm = lambda: (_ for _ in ()).throw(ImportError("no agent plugin_llm"))
        try:
            try:
                r = client.post(f"{BASE}/commit",
                                json={"repo": ".", "paths": ["missing.txt"],
                                      "message": "feat(api): 显式信息", "cwd": work}).json()
            except Exception as exc:  # old route raised outside the envelope -> 500
                r = {"ok": True, "error": "", "_raised": repr(exc)}
        finally:
            api._llm = real_llm
        check("POST /commit with an explicit message never builds the model",
              r.get("ok") is False and "not present" in r.get("error", "")
              and "ImportError" not in r.get("error", ""), r)

        api._llm = lambda: (_ for _ in ()).throw(ImportError("no agent plugin_llm"))
        try:
            try:
                r = client.post(f"{BASE}/commit",
                                json={"repo": ".", "paths": ["api.txt"], "cwd": work}).json()
            except Exception as exc:
                r = {"ok": True, "error": "", "_raised": repr(exc)}
        finally:
            api._llm = real_llm
        check("POST /commit reports an _llm import failure (auto message) as an ok:false envelope",
              r.get("ok") is False and "ImportError" in r.get("error", ""), r)

        try:
            r = client.post(f"{BASE}/pull",
                            json={"repo": ".", "cwd": work, "roots": [work],
                                  "depth": "abc"}).json()
        except Exception as exc:
            r = {"ok": True, "error": "", "_raised": repr(exc)}
        check("POST /pull refuses a non-integer depth inside the envelope",
              r.get("ok") is False and "depth" in r.get("error", ""), r)
        for roots in ([], "work", [""]):
            r = client.post(f"{BASE}/pull", json={"roots": roots, "cwd": work}).json()
            check(f"POST /pull rejects malformed roots {roots!r} without running git",
                  r.get("ok") is False and "roots" in r.get("error", "") and not r.get("log"), r)
        r = client.post(f"{BASE}/pull", json={"roots": [work], "cwd": work, "depth": 0,
                                              "submodules": False}).json()
        check("POST /pull depth=0 only pulls the named root, not nested repositories",
              r.get("ok") and r["data"]["scanned"] == 1
              and Path(r["data"]["results"][0]["path"]) == fx.work, r)

        # 日志抽屉:每次变更调用都把 git 调用轨迹带回来，成功和失败都一样。
        r = client.post(f"{BASE}/pull",
                        json={"repo": ".", "cwd": work, "submodules": True}).json()
        commands = [entry.get("cmd") for entry in (r.get("log") or [])]
        check("POST /pull carries the git trace for the log drawer",
              r.get("ok") and "git fetch --prune --tags -- origin" in commands, commands)
        check("the trace keeps the submodule sync a pull really ran",
              any(c.startswith("git submodule sync") for c in commands), commands)
        r = client.get(f"{BASE}/status", params={"repo": ".", "cwd": work}).json()
        check("a read-only route never grows a log key",
              r.get("ok") and "log" not in r, list(r.keys()))

        r = client.get(f"{BASE}/commit", params={"repo": ".", "cwd": work})
        check("POST-only routes reject GET", r.status_code == 405, r.status_code)

        # discard: tracked paths restore, and a new file picked beside them is deleted too.
        (fx.work / "readme.txt").write_text("dirty\n", encoding="utf-8")
        r = client.post(f"{BASE}/discard", json={"repo": ".", "paths": ["readme.txt"],
                                                 "cwd": work}).json()
        check("POST /discard restores a tracked file",
              r.get("ok") and r["data"]["still_dirty"] == [] and r["data"]["skipped"] == [], r)
        fx.write(fx.work, "api-untracked.txt", "u\n")
        (fx.work / "readme.txt").write_text("dirty again\n", encoding="utf-8")
        r = client.post(f"{BASE}/discard",
                        json={"repo": ".", "paths": ["readme.txt", "api-untracked.txt"],
                              "cwd": work}).json()
        check("POST /discard deletes the untracked path and restores the tracked one",
              r.get("ok") and sorted(r["data"]["discarded"]) == ["api-untracked.txt", "readme.txt"]
              and r["data"]["skipped"] == []
              and r["data"]["still_dirty"] == []
              and not (fx.work / "api-untracked.txt").exists(), r)
        fx.write(fx.work, "api-untracked.txt", "u\n")
        r = client.post(f"{BASE}/discard", json={"repo": ".", "paths": ["api-untracked.txt"],
                                                 "cwd": work}).json()
        check("POST /discard on untracked only deletes it",
              r.get("ok") and r["data"]["discarded"] == ["api-untracked.txt"]
              and r["data"]["skipped"] == []
              and not (fx.work / "api-untracked.txt").exists(), r)

        # A selected directory expands to the files under it: the tracked changes restore and
        # the new files under it are deleted one by one (never reported as the directory).
        fx.write(fx.work, "api-dir/tracked.txt", "v1\n")
        r = client.post(f"{BASE}/commit", json={"repo": ".", "paths": ["api-dir/tracked.txt"],
                                                "message": "feat(api): 增加目录用例",
                                                "cwd": work}).json()
        check("POST /commit inside a new directory", r.get("ok"), r)
        fx.write(fx.work, "api-dir/tracked.txt", "v2\n")
        fx.write(fx.work, "api-dir/new.txt", "n\n")
        run("add", "api-dir/new.txt", cwd=fx.work, env=fx.env)
        r = client.post(f"{BASE}/discard", json={"repo": ".", "paths": ["api-dir"],
                                                 "cwd": work}).json()
        check("POST /discard accepts a directory and restores its tracked changes",
              r.get("ok") and sorted(r["data"]["discarded"]) == ["api-dir/new.txt", "api-dir/tracked.txt"]
              and (fx.work / "api-dir/tracked.txt").read_text(encoding="utf-8") == "v1\n"
              and r["data"]["still_dirty"] == [], r)
        check("POST /discard deletes the new files under that directory",
              r.get("ok") and r["data"]["skipped"] == []
              and not (fx.work / "api-dir/new.txt").exists(), r)

        # A staged-but-never-committed file is a NEW file too: unstaged and deleted.
        fx.write(fx.work, "api-staged-new.txt", "n\n")
        run("add", "api-staged-new.txt", cwd=fx.work, env=fx.env)
        r = client.post(f"{BASE}/discard", json={"repo": ".", "paths": ["api-staged-new.txt"],
                                                 "cwd": work}).json()
        check("POST /discard deletes a staged new file",
              r.get("ok") and r["data"]["discarded"] == ["api-staged-new.txt"]
              and r["data"]["skipped"] == []
              and r["data"]["still_dirty"] == []
              and not (fx.work / "api-staged-new.txt").exists(), r)

        # GUI bridges (TortoiseGit + editor): stub the process so no window opens.
        bridge = api._bridge()
        calls = []
        real_subprocess, real_exe, real_code = bridge.subprocess, bridge.tgit_exe, bridge.code_exe
        real_winc = bridge.winc_exe
        real_devenv = bridge.devenv_exe

        class FakePopen:
            def __init__(self, args, **kwargs):
                calls.append(list(args))
                self.pid = 4242  # a real Popen has one; the window-raise reads it

        class FakeSubprocess:
            # Only the bridge module's binding is shadowed: gitops keeps the real
            # module, so its own git subprocesses still run.
            Popen = FakePopen
            DETACHED_PROCESS = getattr(real_subprocess, "DETACHED_PROCESS", 0)
            CREATE_NEW_PROCESS_GROUP = getattr(real_subprocess, "CREATE_NEW_PROCESS_GROUP", 0)

        raised = []
        raise_timeouts = []
        raise_names = []

        def record(pid, timeout=bridge.RAISE_TIMEOUT, names=(), preexisting=()):
            raised.append(pid)
            raise_timeouts.append(timeout)
            raise_names.append(tuple(names))

        real_raise, real_os = bridge._start_raise, bridge.os
        bridge._start_raise = record
        bridge.subprocess = FakeSubprocess
        bridge.tgit_exe = lambda: r"C:\Program Files\TortoiseGit\bin\TortoiseGitProc.exe"
        try:
            r = client.post(f"{BASE}/tgit",
                            json={"repo": ".", "path": "readme.txt", "cwd": work}).json()
            check("POST /tgit launches", r.get("ok") and r["data"]["launched"], r)
            args = calls[0] if calls else []
            check("POST /tgit asks for /command:diff with an absolute path",
                  len(args) == 4 and args[1] == "/command:diff" and args[2].startswith("/path:")
                  and args[2].lower().replace("\\", "/").endswith("readme.txt"), args)
            check("POST /tgit raises the window it opened", raised == [4242], raised)
            check("the TortoiseGit raise names TortoiseGitMerge, the window's real owner",
                  "tortoisegitmerge.exe" in raise_names[-1] and raise_timeouts[-1] == 10.0,
                  f"names={raise_names} timeout={raise_timeouts}")
            check("GET /tgit is gone (no side effect on prefetch)",
                  client.get(f"{BASE}/tgit", params={"repo": ".", "path": "readme.txt"}).status_code == 405)

            fx.write(fx.work, "tgit-untracked.txt", "x\n")
            r = client.post(f"{BASE}/tgit",
                            json={"repo": ".", "path": "tgit-untracked.txt", "cwd": work}).json()
            check("POST /tgit refuses untracked", r.get("ok") is False and "untracked" in r["error"], r)

            r = client.post(f"{BASE}/tgit",
                            json={"repo": ".", "path": "../escape.txt", "cwd": work}).json()
            check("POST /tgit refuses a path outside the repo",
                  r.get("ok") is False and "escapes" in r["error"], r)

            bridge.tgit_exe = lambda: (_ for _ in ()).throw(api.gitops.GitOpsError("not installed"))
            r = client.post(f"{BASE}/tgit",
                            json={"repo": ".", "path": "readme.txt", "cwd": work}).json()
            check("POST /tgit reports a missing TortoiseGit",
                  r.get("ok") is False and "not installed" in r["error"], r)

            # TortoiseGit repo-level dialogs (Show Log, check-for-modifications...): one
            # whitelisted command door; the pane's Log button calls it with command="log".
            bridge.tgit_exe = lambda: r"C:\Program Files\TortoiseGit\bin\TortoiseGitProc.exe"
            calls.clear()
            raised.clear()
            r = client.post(f"{BASE}/tgit-command",
                            json={"repo": ".", "command": "log", "cwd": work}).json()
            args = calls[0] if calls else []
            check("POST /tgit-command opens Show Log at the repo root",
                  r.get("ok") and r["data"]["command"] == "log"
                  and len(args) == 4 and args[1] == "/command:log"
                  and args[2].lower().replace("\\", "/").endswith(work.replace("\\", "/").lower())
                  and raised == [4242], (r, args, raised))
            check("GET /tgit-command is gone (no side effect on prefetch)",
                  client.get(f"{BASE}/tgit-command",
                             params={"repo": ".", "cwd": work}).status_code == 405)
            r = client.post(f"{BASE}/tgit-command",
                            json={"repo": ".", "command": "delete-everything", "cwd": work}).json()
            check("POST /tgit-command refuses a command outside the whitelist",
                  r.get("ok") is False and "unsupported" in r["error"], r)
            bridge.tgit_exe = lambda: (_ for _ in ()).throw(RuntimeError("TortoiseGit not installed"))
            r = client.post(f"{BASE}/tgit-command",
                            json={"repo": ".", "command": "log", "cwd": work}).json()
            check("POST /tgit-command reports a missing TortoiseGit",
                  r.get("ok") is False and "not installed" in r["error"], r)
            bridge.tgit_exe = lambda: r"C:\Program Files\TortoiseGit\bin\TortoiseGitProc.exe"

            # Editor door: Winc first, VS Code as the fallback. Same stub, so no editor
            # window opens. This is the door for the paths TortoiseGit refuses and for a
            # file with no diff.
            calls.clear()
            raised.clear()
            bridge.winc_exe = lambda: r"D:\Program Files\winc\winc.exe"
            # Asked for VS Code at all on the Winc path -> the request fails the checks below.
            bridge.code_exe = lambda: (_ for _ in ()).throw(AssertionError("VS Code must not be asked"))
            r = client.post(f"{BASE}/open",
                            json={"repo": ".", "path": "readme.txt", "cwd": work}).json()
            check("POST /open prefers Winc when it is installed",
                  r.get("ok") and r["data"]["launched"] and r["data"]["editor"] == "winc", r)
            args = calls[0] if calls else []
            check("POST /open hands Winc --launcher and an absolute path",
                  len(args) == 3 and args[1] == "--launcher"
                  and os.path.isabs(args[2])
                  and args[2].lower().replace("\\", "/").endswith("readme.txt"), args)
            check("POST /open also schedules a raise for Winc (the launcher's child owns the window)",
                  len(calls) == 1 and raised == [4242] and raise_names[-1] == ("winc.exe",),
                  f"calls={calls} raised={raised} names={raise_names}")

            # Settings ▸ Plugins ▸ Open files with: an explicit VS Code choice must skip the
            # Winc probe entirely, or that setting only pretends to be honoured.
            calls.clear()
            raised.clear()
            bridge.code_exe = lambda: r"C:\Program Files\Microsoft VS Code\Code.exe"
            bridge.winc_exe = lambda: (_ for _ in ()).throw(AssertionError("Winc must not be asked"))
            r = client.post(f"{BASE}/open",
                            json={"repo": ".", "path": "readme.txt", "cwd": work,
                                  "editor": "vscode"}).json()
            check("POST /open with editor=vscode never probes Winc",
                  r.get("ok") and r["data"]["editor"] == "vscode", r)
            args = calls[0] if calls else []
            check("POST /open with editor=vscode still asks for -g", args[1:2] == ["-g"], args)

            # Settings ▸ Plugins ▸ Visual Studio: its own door. Neither Winc nor VS Code may
            # be probed before devenv, or the choice would only pretend to be honoured.
            devenv = r"C:\Program Files\Microsoft Visual Studio\2022\Community\Common7\IDE\devenv.exe"
            calls.clear()
            raised.clear()
            raise_timeouts.clear()
            bridge.devenv_exe = lambda: devenv
            bridge.winc_exe = lambda: (_ for _ in ()).throw(AssertionError("Winc must not be asked"))
            r = client.post(f"{BASE}/open",
                            json={"repo": ".", "path": "readme.txt", "cwd": work,
                                  "editor": "visualstudio"}).json()
            check("POST /open with editor=visualstudio launches Visual Studio",
                  r.get("ok") and r["data"]["launched"] and r["data"]["editor"] == "visualstudio",
                  r)
            args = calls[0] if calls else []
            check("POST /open hands Visual Studio /edit and an absolute path",
                  len(args) == 3 and args[1] == "/edit"
                  and os.path.isabs(args[2])
                  and args[2].lower().replace("\\", "/").endswith("readme.txt"), args)
            # A cold Visual Studio builds its window far later than VS Code: the raise has to
            # poll longer, or a first-open lands behind Hermes.
            check("POST /open waits longer for devenv's cold window than for VS Code's",
                  raise_timeouts == [30.0] and raise_names[-1] == ("devenv.exe",),
                  f"{raise_timeouts} {raise_names}")

            # No Visual Studio on this machine is no dead end: same door, VS Code.
            calls.clear()
            bridge.devenv_exe = lambda: None
            bridge.code_exe = lambda: r"C:\Program Files\Microsoft VS Code\Code.exe"
            r = client.post(f"{BASE}/open",
                            json={"repo": ".", "path": "readme.txt", "cwd": work,
                                  "editor": "visualstudio"}).json()
            check("POST /open with editor=visualstudio falls back to VS Code when VS is absent",
                  r.get("ok") and r["data"]["editor"] == "vscode", r)

            # A devenv that is installed but cannot start (corrupt, blocked by AV) is still
            # no editor, exactly like the Winc case above.
            class _BrokenDevenv(FakePopen):
                def __init__(self, args, **kwargs):
                    if args and str(args[0]).lower().endswith("devenv.exe"):
                        raise OSError(193, "%1 is not a valid Win32 application")
                    super().__init__(args, **kwargs)

            class _BrokenDevenvSubprocess(FakeSubprocess):
                Popen = _BrokenDevenv

            calls.clear()
            bridge.subprocess = _BrokenDevenvSubprocess
            bridge.devenv_exe = lambda: devenv
            r = client.post(f"{BASE}/open",
                            json={"repo": ".", "path": "readme.txt", "cwd": work,
                                  "editor": "visualstudio"}).json()
            bridge.subprocess = FakeSubprocess
            check("POST /open falls back to VS Code when devenv cannot start",
                  r.get("ok") and r["data"]["editor"] == "vscode", r)
            args = calls[0] if calls else []
            check("the failed devenv launch still opens the file with -g", args[1:2] == ["-g"], args)
            bridge.devenv_exe = real_devenv

            # An explicit Winc choice is not a hard wall: a missing Winc still opens the file
            # with VS Code, exactly like 'auto'.
            calls.clear()
            bridge.winc_exe = lambda: None
            r = client.post(f"{BASE}/open",
                            json={"repo": ".", "path": "readme.txt", "cwd": work,
                                  "editor": "winc"}).json()
            check("POST /open with editor=winc falls back to VS Code when Winc is absent",
                  r.get("ok") and r["data"]["editor"] == "vscode", r)

            # An unknown value resolves to 'auto': a hand-written body must never pick a
            # third door.
            calls.clear()
            bridge.winc_exe = lambda: r"D:\Program Files\winc\winc.exe"
            r = client.post(f"{BASE}/open",
                            json={"repo": ".", "path": "readme.txt", "cwd": work,
                                  "editor": "emacs"}).json()
            check("POST /open treats an unknown editor as auto (Winc preferred)",
                  r.get("ok") and r["data"]["editor"] == "winc", r)
            # The checks below count window raises from an EMPTY start: VSCode-forced opens
            # above raised the stub pid, so hand them a clean list.
            raised.clear()

            calls.clear()
            bridge.winc_exe = lambda: None
            bridge.code_exe = lambda: r"C:\Program Files\Microsoft VS Code\Code.exe"
            r = client.post(f"{BASE}/open",
                            json={"repo": ".", "path": "readme.txt", "cwd": work}).json()
            check("POST /open falls back to VS Code when Winc is absent",
                  r.get("ok") and r["data"]["editor"] == "vscode", r)
            args = calls[0] if calls else []
            check("POST /open asks VS Code for -g with an absolute path",
                  len(args) == 3 and args[1] == "-g"
                  and os.path.isabs(args[2])
                  and args[2].lower().replace("\\", "/").endswith("readme.txt"), args)
            check("POST /open raises the VS Code window it opened", raised == [4242], raised)
            check("the VS Code raise waits the cold-start timeout and names the executable",
                  raise_timeouts[-1] == 10.0 and raise_names[-1] == ("code.exe",),
                  f"{raise_timeouts} {raise_names}")

            # A Winc that is installed but cannot start (corrupt, blocked by AV) is still
            # no editor: the same door must hand the file to VS Code, not report a failure.
            class _BrokenWinc(FakePopen):
                def __init__(self, args, **kwargs):
                    if args and str(args[0]).lower().endswith("winc.exe"):
                        raise OSError(193, "%1 is not a valid Win32 application")
                    super().__init__(args, **kwargs)

            class _BrokenWincSubprocess(FakeSubprocess):
                Popen = _BrokenWinc

            calls.clear()
            bridge.subprocess = _BrokenWincSubprocess
            bridge.winc_exe = lambda: r"D:\Program Files\winc\winc.exe"
            r = client.post(f"{BASE}/open",
                            json={"repo": ".", "path": "readme.txt", "cwd": work}).json()
            bridge.subprocess = FakeSubprocess
            check("POST /open falls back to VS Code when Winc cannot start",
                  r.get("ok") and r["data"]["editor"] == "vscode", r)
            args = calls[0] if calls else []
            check("the failed Winc launch still opens the file with -g", args[1:2] == ["-g"], args)
            check("GET /open is gone (no side effect on prefetch)",
                  client.get(f"{BASE}/open",
                             params={"repo": ".", "path": "readme.txt"}).status_code == 405)

            fx.write(fx.work, "open-untracked.txt", "x\n")
            r = client.post(f"{BASE}/open",
                            json={"repo": ".", "path": "open-untracked.txt",
                                   "cwd": work}).json()
            check("POST /open opens an untracked file (no tracking check)",
                  r.get("ok") and r["data"]["launched"], r)
            (fx.work / "open-untracked.txt").unlink()

            # A tracked file that is gone from disk: there is nothing to open, so the
            # UI must stay able to show the deletion diff instead.
            (fx.work / "readme.txt").unlink()
            r = client.post(f"{BASE}/open",
                            json={"repo": ".", "path": "readme.txt", "cwd": work}).json()
            check("POST /open refuses a deleted tracked file",
                  r.get("ok") is False and "no such file" in r["error"], r)
            fx.write(fx.work, "readme.txt", "hello\n")

            r = client.post(f"{BASE}/open",
                            json={"repo": ".", "path": "../escape.txt", "cwd": work}).json()
            check("POST /open refuses a path outside the repo",
                  r.get("ok") is False and "escapes" in r["error"], r)

            bridge.winc_exe = lambda: None
            bridge.code_exe = lambda: (_ for _ in ()).throw(api.gitops.GitOpsError("VS Code not installed"))
            r = client.post(f"{BASE}/open",
                            json={"repo": ".", "path": "readme.txt", "cwd": work}).json()
            check("POST /open reports a missing editor when neither editor exists",
                  r.get("ok") is False and "not installed" in r["error"], r)

            # The window-raise is the Windows half of the bridge: a posix spawn must
            # still report the launch it performed, not fail after opening the editor
            # (which would make the UI show a diff dialog over a working editor).
            class _PosixOs:
                name = "posix"

                def __getattr__(self, item):
                    return getattr(os, item)

            calls.clear()
            raised.clear()
            bridge.os = _PosixOs()
            bridge.winc_exe = lambda: None
            bridge.code_exe = lambda: "/usr/bin/code"
            # A real _start_raise, not the recording stub: on posix it must schedule nothing.
            bridge._start_raise = real_raise
            r = {}
            try:
                r = client.post(f"{BASE}/open",
                                json={"repo": ".", "path": "readme.txt", "cwd": work}).json()
            finally:
                bridge.os, bridge._start_raise = real_os, record
            check("POST /open on posix reports the launch without scheduling a raise",
                  r.get("ok") and r["data"]["launched"] and len(calls) == 1 and raised == [], r)

            # 窗口归属（实测根因）：raise 按启动 pid 找窗口会在三种情况下落空，_target_window
            # 必须覆盖它们；纯函数注入进程表与窗口列表即可验证，不弹任何窗口。
            pick = bridge._target_window
            # TortoiseGitProc (100) 已退出，diff 窗口在它启动的 TortoiseGitMerge (200) 下。
            table = {100: (1, "tortoisegitproc.exe"), 200: (100, "tortoisegitmerge.exe"),
                     500: (1, "other.exe")}
            check("a window of the launch's child process is picked after the launcher exits",
                  pick(100, ("tortoisegitproc.exe", "tortoisegitmerge.exe"), table,
                       [(900, 500), (200, 100)]) == 200)
            # VS Code 复用已运行实例：新进程 (300) 已退出且无子进程，窗口属于旧的 Code.exe (400)。
            table2 = {400: (1, "code.exe"), 500: (1, "other.exe")}
            check("an exited launcher falls back to the running instance of the same exe",
                  pick(300, ("code.exe",), table2, [(900, 500), (800, 400)],
                       frozenset({800})) == 800)
            check("an exited launcher never raises a window of another executable",
                  pick(300, ("code.exe",), table2, [(900, 500)]) is None)
            # 复用实例的第二个 Code.exe 实测会活着（IPC 客户端）而不建窗口：当同 exe 的旧窗口在
            # 启动前就可见时，经过 settle 就选它；没到 settle 或窗口是启动后新建的另说。
            table3 = {300: (1, "code.exe"), 400: (1, "code.exe")}
            check("a still-running launcher does not fall back to a pre-existing window too early",
                  pick(300, ("code.exe",), table3, [(800, 400)], frozenset({800}), False) is None)
            check("a still-running launcher settles for the pre-existing same-exe window once ready",
                  pick(300, ("code.exe",), table3, [(800, 400)], frozenset({800}), True) == 800)
            check("a still-running launcher still matches its own window before settling",
                  pick(300, ("code.exe",), table3, [(800, 400), (700, 300)], frozenset({800}),
                       False) == 700)
            check("a same-exe window created after the spawn counts immediately",
                  pick(300, ("code.exe",), table3, [(800, 400)], frozenset(), False) == 800)

            # 唤醒在工作线程里等窗口：HTTP 请求不能为冷启动的等待买单。
            import threading as _threading
            import time as _time
            started = _threading.Event()
            release = _threading.Event()
            seen_threads = []
            real_foreground_raise = bridge.raise_window_to_front

            def slow_raise(pid, timeout=0, names=(), preexisting=()):
                seen_threads.append(_threading.current_thread().name)
                started.set()
                release.wait(2)

            bridge.raise_window_to_front = slow_raise
            try:
                t0 = _time.time()
                real_raise(4242, 1.0, ("code.exe",))
                elapsed = _time.time() - t0
                started_before_return = elapsed < 0.5
            finally:
                release.set()
                bridge.raise_window_to_front = real_foreground_raise
            check("_start_raise returns before the raise worker finishes",
                  started_before_return and started.wait(2), f"elapsed={elapsed:.2f}")
            check("_start_raise runs the raise on a background thread",
                  bool(seen_threads) and seen_threads[0] != _threading.current_thread().name,
                  seen_threads)

            # The resolver must take the installer's own registration, never a `code`
            # from PATH: a VS Code fork (Qoder, Cursor) usually owns that name.
            if os.name == "nt":
                import winreg

                class _Key:
                    def __enter__(self):
                        return self

                    def __exit__(self, *exc):
                        return False

                real_open, real_query = winreg.OpenKey, winreg.QueryValueEx
                os.environ["GITOPS_TEST_CODE"] = str(fx.work)
                winreg.OpenKey = lambda hive, sub: _Key()
                winreg.QueryValueEx = lambda key, name: (r"%GITOPS_TEST_CODE%\readme.txt", 1)
                try:
                    registered = real_code()
                finally:
                    winreg.OpenKey, winreg.QueryValueEx = real_open, real_query
                    os.environ.pop("GITOPS_TEST_CODE", None)
                check("_code_exe expands the registered path and prefers it over PATH's code",
                      os.path.normcase(registered) == os.path.normcase(str(fx.work / "readme.txt")),
                      registered)

            # The Visual Studio resolver trusts vswhere — the installer's own locator — and
            # nothing else: a guessed Program Files path would pick a stale version on a
            # machine that keeps its IDE on another drive. Every failure (no vswhere, an
            # empty answer, a blocked vswhere) is "no Visual Studio", so the door falls back
            # to VS Code instead of raising where the caller cannot catch it.
            if os.name == "nt":
                ide = fx.work / "Common7" / "IDE"
                ide.mkdir(parents=True, exist_ok=True)
                fx.write(ide, "devenv.exe", "stub\n")
                real_vswhere, real_run = bridge.vswhere_exe, bridge.subprocess

                class _Answer:
                    def __init__(self, out):
                        self.stdout = out

                class _VsWhere:
                    # The bridge's `except (OSError, subprocess.SubprocessError)` reads this
                    # off whatever module is bound, so the fake must carry it.
                    SubprocessError = real_subprocess.SubprocessError

                    @staticmethod
                    def run(args, **kwargs):
                        return _Answer(str(ide.parent.parent) + "\r\n")

                class _Silent(_VsWhere):
                    @staticmethod
                    def run(args, **kwargs):
                        return _Answer("\r\n")

                class _Blocked(_VsWhere):
                    @staticmethod
                    def run(args, **kwargs):
                        raise OSError(5, "access denied")

                class _Counting(_VsWhere):
                    calls = 0
                    last_kwargs = {}

                    @classmethod
                    def run(cls, args, **kwargs):
                        cls.calls += 1
                        cls.last_kwargs = kwargs
                        return _VsWhere.run(args, **kwargs)

                cache = getattr(bridge, "_DEVENV_CACHE", None)
                if cache is not None:
                    cache.clear()

                try:
                    bridge.vswhere_exe = lambda: "C:/vswhere.exe"
                    bridge.subprocess = _VsWhere
                    found = real_devenv()
                    check("devenv_exe resolves the instance vswhere names",
                          found is not None
                          and os.path.normcase(found) == os.path.normcase(str(ide / "devenv.exe")),
                          found or "")
                    # 同一 vswhere 路径只 spawn 一次，且子进程不弹控制台、不读 stdin。
                    if cache is not None:
                        cache.clear()
                    _Counting.calls = 0
                    _Counting.last_kwargs = {}
                    bridge.subprocess = _Counting
                    first = real_devenv()
                    second = real_devenv()
                    check("devenv_exe memoises vswhere (two calls, one spawn, no console/stdin)",
                          first == found and second == found and _Counting.calls == 1
                          and _Counting.last_kwargs.get("stdin") == real_subprocess.DEVNULL
                          and _Counting.last_kwargs.get("creationflags")
                          == getattr(real_subprocess, "CREATE_NO_WINDOW", 0),
                          (_Counting.calls, _Counting.last_kwargs))
                    if cache is not None:
                        cache.clear()
                    bridge.subprocess = _Silent
                    check("devenv_exe returns None when vswhere names no instance",
                          real_devenv() is None)
                    if cache is not None:
                        cache.clear()
                    bridge.subprocess = _Blocked
                    check("devenv_exe survives a vswhere that cannot run", real_devenv() is None)
                    # 异常不缓存：下一次真实回答仍能解析出来。
                    bridge.subprocess = _VsWhere
                    check("devenv_exe does not cache a vswhere failure", real_devenv() == found)
                    if cache is not None:
                        cache.clear()
                    bridge.vswhere_exe = lambda: None
                    check("devenv_exe returns None without vswhere", real_devenv() is None)
                finally:
                    if cache is not None:
                        cache.clear()
                    bridge.vswhere_exe, bridge.subprocess = real_vswhere, real_run
                    (ide / "devenv.exe").unlink()
                    ide.rmdir()
                    ide.parent.rmdir()

            # The Winc resolver answers with a path or None, never raise: an uninstall walk
            # meets non-string values, bare commands and denied keys on real machines, and
            # an exception there would cost the user the VS Code fallback too.
            if os.name == "nt":
                import types as _types

                def fake_winreg(values, subkeys=("winc",), deny=False):
                    class _Fake:
                        def __init__(self, sub):
                            self.sub = sub

                        def __enter__(self):
                            return self

                        def __exit__(self, *exc):
                            return False

                    def _open(hive, sub):
                        if deny or "Uninstall" not in sub:
                            raise OSError(2, "key not found")
                        return _Fake(sub)

                    def _enum(key, index):
                        if index < len(subkeys) and key.sub.lower().endswith("uninstall"):
                            return subkeys[index]
                        raise OSError(259, "no more data")

                    def _query(key, name):
                        if name in values:
                            return values[name], 1
                        raise OSError(2, "value not found")

                    mod = _types.ModuleType("winreg")
                    mod.__dict__.update(HKEY_CURRENT_USER=1, HKEY_LOCAL_MACHINE=2,
                                        OpenKey=_open, EnumKey=_enum, QueryValueEx=_query)
                    return mod
                real_winreg, real_env = sys.modules.get("winreg"), {}
                for key in ("ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA"):
                    real_env[key] = os.environ.get(key)
                    os.environ[key] = str(fx.root / "no-editors-here")
                try:
                    def resolve(values, **kwargs):
                        sys.modules["winreg"] = fake_winreg(values, **kwargs)
                        return real_winc()

                    check("_winc_exe returns None when nothing is installed", resolve({}) is None)
                    check("_winc_exe survives a non-string uninstall value",
                          resolve({"UninstallString": ["D:\\bogus\\uninstall.exe"]}) is None)
                    check("_winc_exe ignores a bare command",
                          resolve({"DisplayIcon": "winc.ico"}) is None)
                    check("_winc_exe survives a denied uninstall key",
                          resolve({}, deny=True) is None)
                    fx.write(fx.work, "winc.exe", "stub\n")
                    found = resolve({"DisplayIcon": str(fx.work / "winc.ico")})
                    (fx.work / "winc.exe").unlink()
                    check("_winc_exe resolves the directory its uninstall entry names",
                          found is not None
                          and os.path.normcase(found) == os.path.normcase(str(fx.work / "winc.exe")),
                          found or "")
                    # A registration that names the install directory itself must not lose a
                    # level to dirname and dead-end in the parent.
                    nested = fx.work / "winc-dir"
                    nested.mkdir()
                    fx.write(nested, "winc.exe", "stub\n")
                    by_dir = resolve({"DisplayIcon": str(nested)})
                    (nested / "winc.exe").unlink()
                    nested.rmdir()
                    check("_winc_exe takes a directory-valued registration as it is",
                          by_dir is not None
                          and os.path.normcase(by_dir) == os.path.normcase(str(nested / "winc.exe")),
                          by_dir or "")
                finally:
                    for key, value in real_env.items():
                        if value is None:
                            os.environ.pop(key, None)
                        else:
                            os.environ[key] = value
                    if real_winreg is None:
                        sys.modules.pop("winreg", None)
                    else:
                        sys.modules["winreg"] = real_winreg
        finally:
            bridge.subprocess, bridge.tgit_exe, bridge.code_exe = real_subprocess, real_exe, real_code
            bridge.winc_exe = real_winc
            bridge.devenv_exe = real_devenv
            bridge._start_raise, bridge.os = real_raise, real_os
        # Hermes 项目下拉：GET /projects 与桌面侧栏同源 —— 调 core 自己的侧栏项目树
        # （get_profiles_projects_tree，即 GET /api/profiles/projects/tree 的处理函数），
        # 聚合所有 profile 的声明项目 + 会话派生的自动项目，按文件夹合并；这里把它 stub 掉，
        # 断言扁平化（{id,name,path,folders} / 无文件夹的 Home 桶不列）、`?path=` 最长前缀归属、
        # core 抛错时回空列表而不是 500。
        alpha = str(fx.root / "alpha")
        alpha_extra = str(fx.root / "alpha" / "extra")
        beta = str(fx.root / "beta")
        tree_calls = []
        fake_tree = {
            "projects": [
                {"id": "p_a", "label": "Alpha", "path": alpha, "isAuto": False, "isNoProject": False,
                 "folders": [alpha]},
                {"id": "p_n", "label": "AlphaNested", "path": None, "folders": [alpha_extra]},
                {"id": beta, "label": "beta", "path": beta, "isAuto": True, "isNoProject": False},
                {"id": "__no_project__", "label": "Home", "path": None, "isNoProject": True},
            ],
            "active_id": None,
        }

        def _fake_tree(**kwargs):
            tree_calls.append(kwargs)
            return fake_tree

        _wprof = SimpleNamespace(get_profiles_projects_tree=_fake_tree)

        def main_checkout(top, *, folders):
            common = run("rev-parse", "--path-format=absolute", "--git-common-dir",
                         cwd=top, env=fx.env).stdout.strip()
            return str(Path(common).parent)

        worktrees = SimpleNamespace(
            git_toplevel=lambda at: gitops.toplevel(at) if os.path.isdir(at) else "",
            main_checkout=main_checkout,
        )
        with patch.dict(sys.modules, {"hermes_cli.web_routers.profiles": _wprof,
                                      "agent.session_worktrees": worktrees}):
            r = client.get(f"{BASE}/projects").json()
            items = r["data"]["projects"] if r.get("ok") else []
            check("GET /projects lists the sidebar's projects, flattened, Home dropped",
                  r.get("ok") and [i["name"] for i in items] == ["Alpha", "AlphaNested", "beta"]
                  and items[0]["path"] == alpha and items[0]["folders"] == [alpha]
                  and items[1]["path"] == alpha_extra and items[2]["path"] == beta, r)
            check("GET /projects asks the sidebar builder for nodes only (previews off, sidebar window)",
                  tree_calls == [{"preview_limit": 0,
                                  "session_limit": api._PROJECT_TREE_SESSION_LIMIT}], tree_calls)
            tree_calls.clear()
            added_project = {"id": "p_new", "label": "Newly Added",
                             "path": str(fx.root / "new"), "folders": [str(fx.root / "new")]}
            fake_tree["projects"].append(added_project)
            r1 = client.get(f"{BASE}/projects").json()
            r2 = client.get(f"{BASE}/projects").json()
            fake_tree["projects"].remove(added_project)
            check("GET /projects re-reads the sidebar builder on every open (new project visible)",
                  len(tree_calls) == 2 and r1.get("ok") and r2.get("ok")
                  and any(i["id"] == "p_new" for i in r2["data"]["projects"]),
                  (tree_calls, r2))
            r = client.get(f"{BASE}/projects", params={"path": alpha_extra}).json()
            check("GET /projects?path= picks the longest folder (nested project wins)",
                  r.get("ok") and r["data"]["active_id"] == "p_n", r)
            r = client.get(f"{BASE}/projects", params={"path": alpha}).json()
            check("GET /projects?path= names the folder's own project",
                  r.get("ok") and r["data"]["active_id"] == "p_a", r)
            r = client.get(f"{BASE}/projects", params={"path": str(fx.root / "nowhere")}).json()
            check("GET /projects?path= answers no owner for a directory no project claims",
                  r.get("ok") and r["data"]["active_id"] == "", r)

            r = client.get(f"{BASE}/projects", params={"path": alpha + os.sep}).json()
            check("GET /projects?path= tolerates a trailing separator",
                  r.get("ok") and r["data"]["active_id"] == "p_a", r)
            drive = os.path.splitdrive(alpha)[0]
            root_folder = (drive + os.sep) if drive else os.sep
            _wprof.get_profiles_projects_tree = lambda **kw: {"projects": [
                {"id": "p_root", "label": "Root", "path": root_folder, "folders": [root_folder]}]}
            r = client.get(f"{BASE}/projects", params={"path": alpha}).json()
            check("GET /projects?path= matches a project whose folder is a filesystem root",
                  r.get("ok") and r["data"]["active_id"] == "p_root", r)

            # 链接 worktree 不在任何已登记文件夹里：按其主克隆归属（core project_for_path 的规则）
            wt = fx.root / "wt-probe"
            made = run("worktree", "add", "-b", "wt-probe", str(wt), cwd=fx.work, env=fx.env)
            check("fixture: linked worktree created", made.returncode == 0, made.stderr)
            _wprof.get_profiles_projects_tree = lambda **kw: {"projects": [
                {"id": "p_wt", "label": "Work", "path": str(fx.work), "folders": [str(fx.work)]}]}
            r = client.get(f"{BASE}/projects", params={"path": str(wt)}).json()
            check("GET /projects?path= resolves a linked worktree through its main clone",
                  r.get("ok") and r["data"]["active_id"] == "p_wt", r)

            # 畸形载荷：非列表 projects、非 dict 节点、字符串 / 错误类型的 folders 都被消化，不 500
            _wprof.get_profiles_projects_tree = lambda **kw: {"projects": "nope"}
            r = client.get(f"{BASE}/projects").json()
            check("GET /projects answers ok with no projects for a non-list payload",
                  r.get("ok") and r["data"] == {"projects": [], "active_id": ""}, r)
            _wprof.get_profiles_projects_tree = lambda **kw: {"projects": [
                "not-a-node",
                {"id": "p_s", "label": "StrFolders", "path": None, "folders": alpha},
                {"id": "p_e", "label": "BadFolders", "path": None, "folders": 7},
                {"id": "p_d", "label": "DictFolders", "path": None, "folders": [{"path": beta}, 5]},
            ]}
            r = client.get(f"{BASE}/projects").json()
            items = r["data"]["projects"] if r.get("ok") else []
            check("GET /projects survives malformed nodes (bad types dropped / tolerated)",
                  r.get("ok") and [(i["name"], i["path"]) for i in items]
                  == [("StrFolders", alpha), ("DictFolders", beta)]
                  and all(i["folders"] == [i["path"]] for i in items), r)

            def _boom(**_kwargs):
                raise RuntimeError("core builder moved")

            _wprof.get_profiles_projects_tree = _boom
            r = client.get(f"{BASE}/projects", params={"path": alpha_extra}).json()
            check("GET /projects answers an empty list when the core builder fails",
                  r.get("ok") and r["data"] == {"projects": [], "active_id": ""}, r)

    finally:
        fx.close()
    print(f"\nSUMMARY: {len(failures)} failed")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
