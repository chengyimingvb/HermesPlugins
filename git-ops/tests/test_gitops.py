"""Fixture tests for git-ops. Run: python tests/test_gitops.py"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest.mock import patch

PLUGIN_DIR = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(PLUGIN_DIR))
import importlib.util  # noqa: E402

import gitops  # noqa: E402

GIT = gitops.GIT


def load_plugin():
    """Load the plugin as a package (its dir name contains a hyphen, so not importable by name)."""
    name = "git_ops_plugin"
    if name in sys.modules:
        return sys.modules[name]
    spec = importlib.util.spec_from_file_location(
        name, PLUGIN_DIR / "__init__.py", submodule_search_locations=[str(PLUGIN_DIR)])
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


def run(*args, cwd=None, check=True, env=None):
    proc = subprocess.run([GIT, *args], cwd=cwd, capture_output=True, text=True,
                          encoding="utf-8", errors="replace", env=env or os.environ.copy())
    if check and proc.returncode != 0:
        raise AssertionError(f"git {' '.join(args)} failed: {proc.stderr or proc.stdout}")
    return proc


class Fixture:
    """bare origin + clone (+ submodule origin/clone), all under one temp dir."""

    def __init__(self):
        self.root = Path(tempfile.mkdtemp(prefix="gitops-"))
        self.cfg = self.root / "empty.gitconfig"
        self.cfg.write_text("", encoding="utf-8")
        self.env = {**os.environ,
                    "GIT_CONFIG_GLOBAL": str(self.cfg),
                    "GIT_CONFIG_SYSTEM": str(self.cfg),
                    "GIT_AUTHOR_NAME": "T", "GIT_AUTHOR_EMAIL": "t@example.com",
                    "GIT_COMMITTER_NAME": "T", "GIT_COMMITTER_EMAIL": "t@example.com",
                    "GIT_TERMINAL_PROMPT": "0",
                    "GIT_CONFIG_COUNT": "1",
                    "GIT_CONFIG_KEY_0": "protocol.file.allow",
                    "GIT_CONFIG_VALUE_0": "always"}
        # Hand the sandbox to gitops through its own override hook: os.environ is global
        # state and mutating it here leaks into every other test in this process.
        self._saved_overrides = dict(gitops.ENV_OVERRIDES)
        gitops.ENV_OVERRIDES.update({
            key: value for key, value in self.env.items() if key.startswith("GIT_")
        })
        self.origin = self._bare("origin.git")
        self.work = self._clone(self.origin, "work")
        self._initial_commit(self.work, "readme.txt")

        self.sub_origin = self._bare("sub-origin.git")
        self.sub_work = self._clone(self.sub_origin, "sub-work")
        self._initial_commit(self.sub_work, "sub.txt")
        run("push", "origin", "HEAD", cwd=self.sub_work, env=self.env)

        sub = run("-c", "protocol.file.allow=always", "submodule", "add",
                  str(self.sub_origin), "subs/lib", cwd=self.work, env=self.env)
        assert sub.returncode == 0, sub.stderr
        run("commit", "-m", "chore: add submodule", cwd=self.work, env=self.env)
        run("push", "origin", "HEAD", cwd=self.work, env=self.env)

    def _bare(self, name):
        path = self.root / name
        run("init", "--bare", "-b", "main", str(path), env=self.env)
        return path

    def _clone(self, origin, name):
        path = self.root / name
        run("clone", str(origin), str(path), env=self.env)
        run("checkout", "-B", "main", cwd=path, env=self.env)
        return path

    def _initial_commit(self, repo, filename):
        (repo / filename).write_text("hello\n", encoding="utf-8")
        run("add", filename, cwd=repo, env=self.env)
        run("commit", "-m", "feat: initial commit", cwd=repo, env=self.env)

    def write(self, repo, name, text):
        path = repo / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")
        return name

    def close(self):
        gitops.ENV_OVERRIDES.clear()
        gitops.ENV_OVERRIDES.update(self._saved_overrides)
        shutil.rmtree(self.root, ignore_errors=True)


class FakeLlm:
    def __init__(self, reply="fix(core): 修正空引用\n\n补充守卫，避免空指针。"):
        self.reply, self.prompt = reply, ""

    def complete(self, messages, **kwargs):
        self.prompt = messages[-1]["content"]
        return type("R", (), {"text": self.reply, "model": "fake"})()


class GitOpsTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.fx = Fixture()

    @classmethod
    def tearDownClass(cls):
        cls.fx.close()

    def test_submodule_paths_keep_spaces(self):
        """.gitmodules 里带空格的路径不能被 git config 输出拆开或加引号。"""
        probe = self.fx.root / "paths-probe"
        probe.mkdir()
        (probe / ".gitmodules").write_text(
            '[submodule "a"]\n\tpath = subs/my lib\n\turl = ../s.git\n', encoding="utf-8")
        self.assertEqual(gitops._submodule_paths(str(probe)), ["subs/my lib"])

    def test_validate_message(self):
        ok = "feat(core): 增加跳过空引用的守卫"
        self.assertIsNone(gitops.validate_message(ok))
        self.assertIn("lowercase", gitops.validate_message("feat(core): Upper case subject"))
        self.assertIn("period", gitops.validate_message("feat: ends with period."))
        self.assertIn("type", gitops.validate_message("update: not a type"))
        self.assertIn("72", gitops.validate_message("feat: " + "x" * 80))
        self.assertIn("blank line", gitops.validate_message("feat: x\nbody right after"))

    def test_validator_accepts_a_chinese_subject_starting_with_an_identifier(self):
        """中文 subject 以被改动的标识符开头是正常写法，不能按英文首字母大写拒绝。"""
        self.assertIsNone(gitops.validate_message(
            "feat(ui): UTextVal 新增 Adt2 附加文本并支持刷新显示"))
        self.assertIsNone(gitops.validate_message("fix: UI 按钮在窄屏错位"))
        # 纯英文 subject 仍要求小写开头：放宽只针对非拉丁文本
        self.assertIn("lowercase",
                      str(gitops.validate_message("feat: UI button misaligned on narrow screen")))

    def test_branches_lists_local_refs_with_the_checked_out_marker(self):
        """一个 for-each-ref 调用给出全部本地分支、upstream 与当前分支标记。"""
        run("branch", "probe/one", cwd=self.fx.work, env=self.fx.env)
        listing = gitops.branches(".", str(self.fx.work))
        names = {b["name"] for b in listing["branches"]}
        self.assertIn("main", names)
        self.assertIn("probe/one", names)
        self.assertEqual(listing["current"], "main")
        self.assertFalse(listing["detached"])
        main = next(b for b in listing["branches"] if b["name"] == "main")
        self.assertEqual(main["upstream"], "origin/main")
        probe = next(b for b in listing["branches"] if b["name"] == "probe/one")
        self.assertEqual(probe["upstream"], "")
        self.assertIsNone(probe["ahead"])

    def test_branches_reports_a_detached_head_without_inventing_a_name(self):
        """游离 HEAD 不属于任何 ref：detached 说明它，current 留空而不是编一个名字。"""
        run("checkout", "--detach", "HEAD", cwd=self.fx.work, env=self.fx.env)
        try:
            listing = gitops.branches(".", str(self.fx.work))
            self.assertTrue(listing["detached"])
            self.assertEqual(listing["current"], "")
            self.assertFalse(any(b.get("current") for b in listing["branches"]))
        finally:
            run("checkout", "main", cwd=self.fx.work, env=self.fx.env)

    def test_switch_branch_moves_the_head_and_carries_uncommitted_work(self):
        """脏工作区照 git 的默认策略带过去，切完回报新的 branch / previous / dirty。"""
        run("branch", "probe/two", cwd=self.fx.work, env=self.fx.env)
        readme = self.fx.work / "readme.txt"
        readme.write_text("hello\ncarried\n", encoding="utf-8")
        try:
            out = gitops.switch_branch(".", "probe/two", str(self.fx.work))
            self.assertEqual(out["branch"], "probe/two")
            self.assertEqual(out["previous"], "main")
            # -uno: untracked paths are not counted, so this is the carried EDIT itself
            self.assertGreaterEqual(out["dirty"], 1)
            self.assertIn("carried", readme.read_text(encoding="utf-8"))
        finally:
            gitops.switch_branch(".", "main", str(self.fx.work))
            run("checkout", "--", "readme.txt", cwd=self.fx.work, env=self.fx.env)

    def test_switch_branch_refuses_a_name_that_is_not_a_local_branch(self):
        """名字先对着本地分支表校验：任何字符串都不能当选项或 revspec 送进 git。"""
        for bad in ["nope", "--orphan", "-f", "origin/main", "  "]:
            with self.assertRaises(gitops.GitOpsError):
                gitops.switch_branch(".", bad, str(self.fx.work))
        self.assertEqual(gitops.status(".", str(self.fx.work))["branch"], "main")

    def test_switch_branch_refuses_while_an_operation_is_in_flight(self):
        """在途 merge 持有分支，切分支必须被拒（并指明用 git_operation 收尾）。"""
        marker = self.fx.work / ".git" / "MERGE_HEAD"
        marker.write_text("0" * 40 + "\n", encoding="utf-8")
        try:
            with self.assertRaises(gitops.GitOpsError) as ctx:
                gitops.switch_branch(".", "main", str(self.fx.work))
            self.assertIn("merge in progress", str(ctx.exception))
        finally:
            marker.unlink()

    def test_switch_branch_reaches_a_ref_whose_name_begins_with_a_dash(self):
        """plumbing 能建出 refs/heads/-f：名字必须经 `--` 送达 git，不能变成选项。"""
        sha = run("rev-parse", "HEAD", cwd=self.fx.work, env=self.fx.env).stdout.strip()
        run("update-ref", "refs/heads/-f", sha, cwd=self.fx.work, env=self.fx.env)
        try:
            names = {b["name"] for b in gitops.branches(".", str(self.fx.work))["branches"]}
            self.assertIn("-f", names)
            out = gitops.switch_branch(".", "-f", str(self.fx.work))
            self.assertEqual(out["branch"], "-f")
        finally:
            gitops.switch_branch(".", "main", str(self.fx.work))
            run("update-ref", "-d", "refs/heads/-f", cwd=self.fx.work, env=self.fx.env)

    def test_remote_branches_list_remote_refs_and_skip_the_symbolic_head(self):
        """refs/remotes 列远程分支：origin/HEAD 是符号别名不列；当前上游被标记；
        没有本地同名分支就不编造 drift。"""
        run("push", "origin", "HEAD:refs/heads/remote-probe", cwd=self.fx.work, env=self.fx.env)
        try:
            run("fetch", "origin", cwd=self.fx.work, env=self.fx.env)
            listing = gitops.remote_branches(".", str(self.fx.work))
            names = [b["name"] for b in listing["branches"]]
            self.assertIn("origin/main", names)
            self.assertIn("origin/remote-probe", names)
            self.assertNotIn("origin/HEAD", names)
            self.assertEqual(listing["current"], "origin/main")
            main = next(b for b in listing["branches"] if b["name"] == "origin/main")
            self.assertTrue(main["local"])
            self.assertTrue(main["current"])
            self.assertEqual(main["remote"], "origin")
            self.assertEqual(main["branch"], "main")
            probe = next(b for b in listing["branches"] if b["name"] == "origin/remote-probe")
            self.assertFalse(probe["local"])
            self.assertFalse(probe["current"])
            self.assertIsNone(probe["ahead"])
            self.assertIsNone(probe["behind"])
        finally:
            run("push", "origin", "--delete", "remote-probe", cwd=self.fx.work, env=self.fx.env)
            run("fetch", "--prune", "origin", cwd=self.fx.work, env=self.fx.env)

    def test_remote_branches_split_a_remote_name_that_contains_a_slash(self):
        """远端名本身可以带 `/`：按最长的已配置远端前缀切，不能按第一个 `/` 猜。"""
        repo = self.fx.root / "remote-slash-probe"
        run("init", "-b", "main", str(repo), env=self.fx.env)
        self.fx.write(repo, "f.txt", "x\n")
        run("add", "f.txt", cwd=repo, env=self.fx.env)
        run("commit", "-m", "feat: seed", cwd=repo, env=self.fx.env)
        run("remote", "add", "foo/bar", str(self.fx.origin), cwd=repo, env=self.fx.env)
        sha = run("rev-parse", "HEAD", cwd=repo, env=self.fx.env).stdout.strip()
        run("update-ref", "refs/remotes/foo/bar/x", sha, cwd=repo, env=self.fx.env)
        listing = gitops.remote_branches(".", str(repo))
        row = next(b for b in listing["branches"] if b["name"] == "foo/bar/x")
        self.assertEqual(row["remote"], "foo/bar")
        self.assertEqual(row["branch"], "x")

    def test_switch_remote_branch_creates_a_tracking_branch_then_reuses_the_local_twin(self):
        """本地无同名分支 → 建跟踪分支并切过去（created）；已有同名分支 → 原样切过去不 reset。"""
        run("push", "origin", "HEAD:refs/heads/remote-switch", cwd=self.fx.work, env=self.fx.env)
        try:
            run("fetch", "origin", cwd=self.fx.work, env=self.fx.env)
            out = gitops.switch_remote_branch(".", "origin/remote-switch", str(self.fx.work))
            self.assertEqual(out["branch"], "remote-switch")
            self.assertEqual(out["remote"], "origin/remote-switch")
            self.assertEqual(out["previous"], "main")
            self.assertTrue(out["created"])
            local = next(b for b in gitops.branches(".", str(self.fx.work))["branches"]
                         if b["name"] == "remote-switch")
            self.assertEqual(local["upstream"], "origin/remote-switch")
            # A local commit on the new branch survives picking the same remote ref again:
            # `created=False` must mean `git switch --`, never a reset back to the remote ref.
            self.fx.write(self.fx.work, "remote-probe.txt", "x\n")
            run("add", "remote-probe.txt", cwd=self.fx.work, env=self.fx.env)
            run("commit", "-m", "feat: local twin work", cwd=self.fx.work, env=self.fx.env)
            local_head = run("rev-parse", "HEAD", cwd=self.fx.work, env=self.fx.env).stdout.strip()
            gitops.switch_branch(".", "main", str(self.fx.work))
            again = gitops.switch_remote_branch(".", "origin/remote-switch", str(self.fx.work))
            self.assertFalse(again["created"])
            self.assertEqual(again["branch"], "remote-switch")
            self.assertEqual(again["head"], local_head[:7])
            self.assertEqual(run("rev-parse", "HEAD", cwd=self.fx.work, env=self.fx.env).stdout.strip(),
                             local_head)
            self.assertTrue((self.fx.work / "remote-probe.txt").exists())
        finally:
            gitops.switch_branch(".", "main", str(self.fx.work))
            run("branch", "-D", "remote-switch", cwd=self.fx.work, env=self.fx.env)
            run("push", "origin", "--delete", "remote-switch", cwd=self.fx.work, env=self.fx.env)
            run("fetch", "--prune", "origin", cwd=self.fx.work, env=self.fx.env)

    def test_switch_remote_branch_refuses_a_name_that_is_not_a_remote_branch(self):
        """名字先对着远程分支表校验：本地分支名、`origin` 本身或任何垃圾都不能送进 git。"""
        for bad in ["nope", "origin", "--orphan", "", "main", 5]:
            with self.assertRaises(gitops.GitOpsError):
                gitops.switch_remote_branch(".", bad, str(self.fx.work))
        self.assertEqual(gitops.status(".", str(self.fx.work))["branch"], "main")

    def test_branches_names_a_branch_that_shares_its_name_with_a_tag(self):
        """同名 tag 存在时 %(refname:short) 会答 heads/main，必须用完整的分支名。"""
        repo = self.fx.root / "refname-probe"
        run("init", "-b", "main", str(repo), env=self.fx.env)
        self.fx.write(repo, "f.txt", "x\n")
        run("add", "f.txt", cwd=repo, env=self.fx.env)
        run("commit", "-m", "feat: seed", cwd=repo, env=self.fx.env)
        run("tag", "main", cwd=repo, env=self.fx.env)  # ambiguity only `short` would report
        listing = gitops.branches(".", str(repo))
        names = {b["name"] for b in listing["branches"]}
        self.assertEqual(names, {"main"}, names)
        self.assertEqual(listing["current"], "main")

    def test_branches_reports_a_repo_with_no_commit_as_having_no_branch(self):
        """未提交的空仓库（unborn HEAD）没有分支可游离，detached 不能为真。"""
        repo = self.fx.root / "unborn-probe"
        run("init", "-b", "main", str(repo), env=self.fx.env)
        listing = gitops.branches(".", str(repo))
        self.assertEqual(listing["branches"], [])
        self.assertEqual(listing["current"], "")
        self.assertFalse(listing["detached"])

    def test_branches_keeps_a_name_a_unicode_line_break_would_split(self):
        """git 允许分支名含 U+2028：按 splitlines 解析会把一条记录拆成两行。"""
        repo = self.fx.root / "unicode-probe"
        run("init", "-b", "main", str(repo), env=self.fx.env)
        self.fx.write(repo, "f.txt", "x\n")
        run("add", "f.txt", cwd=repo, env=self.fx.env)
        run("commit", "-m", "feat: seed", cwd=repo, env=self.fx.env)
        sha = run("rev-parse", "HEAD", cwd=repo, env=self.fx.env).stdout.strip()
        name = "line\u2028sep"
        run("update-ref", "refs/heads/" + name, sha, cwd=repo, env=self.fx.env)
        listing = gitops.branches(".", str(repo))
        self.assertEqual([row["name"] for row in listing["branches"]], [name, "main"])

    def test_switch_branch_uses_the_listed_name_verbatim(self):
        """分支名可带前导 NBSP（ref-format 允许）：列表给的名字必须原样切换，不能被 strip 改写。"""
        repo = self.fx.root / "verbatim-probe"
        run("init", "-b", "main", str(repo), env=self.fx.env)
        self.fx.write(repo, "f.txt", "x\n")
        run("add", "f.txt", cwd=repo, env=self.fx.env)
        run("commit", "-m", "feat: seed", cwd=repo, env=self.fx.env)
        run("branch", "other", cwd=repo, env=self.fx.env)  # so the switch really moves HEAD
        sha = run("rev-parse", "main", cwd=repo, env=self.fx.env).stdout.strip()
        name = "\u00a0main"
        run("update-ref", "refs/heads/" + name, sha, cwd=repo, env=self.fx.env)
        self.assertIn(name, [row["name"] for row in gitops.branches(".", str(repo))["branches"]])
        out = gitops.switch_branch(".", name, str(repo))
        self.assertEqual(out["branch"], name)
        # A name that only differs by leading whitespace is NOT a branch of this repo.
        with self.assertRaises(gitops.GitOpsError):
            gitops.switch_branch(".", " main", str(repo))
        self.assertEqual(gitops.status(".", str(repo))["branch"], name)
        # A branch whose WHOLE name is whitespace is legal too: the listing must report it and
        # the switch must reach it, so neither the row guard nor the name gate may trim.
        blank = "\u00a0"
        run("update-ref", "refs/heads/" + blank, sha, cwd=repo, env=self.fx.env)
        self.assertIn(blank, [row["name"] for row in gitops.branches(".", str(repo))["branches"]])
        self.assertEqual(gitops.switch_branch(".", blank, str(repo))["branch"], blank)

    def test_status(self):
        st = gitops.status(".", str(self.fx.work))
        self.assertEqual(st["branch"], "main")
        self.assertEqual(st["upstream"], "origin/main")
        # Parity with git itself: earlier tests leave local commits unpushed.
        expected = run("rev-list", "--left-right", "--count", "HEAD...@{u}",
                       cwd=self.fx.work, env=self.fx.env).stdout.split()
        self.assertEqual(st["ahead"], int(expected[0]))
        self.assertEqual(st["behind"], int(expected[1]))
        self.assertTrue(st["head"])
        self.fx.write(self.fx.work, "status-probe.txt", "p\n")
        codes = [f["path"] for f in gitops.status(".", str(self.fx.work))["files"]]
        self.assertIn("status-probe.txt", codes)
        os.remove(self.fx.work / "status-probe.txt")

    def test_status_costs_one_git_status_call(self):
        """One `status --porcelain=v2 --branch` supplies branch/upstream/ahead/behind/files/gone."""
        calls = []
        real = gitops._run

        def spy(args, cwd=None, timeout=60):
            calls.append(args[0])
            return real(args, cwd, timeout)

        gitops._run = spy
        try:
            gitops.status(".", str(self.fx.work))
        finally:
            gitops._run = real
        self.assertNotIn("symbolic-ref", calls)
        self.assertNotIn("rev-list", calls)
        self.assertNotIn("for-each-ref", calls)  # gone is derived from the status header
        self.assertEqual(calls.count("status"), 1, calls)
        # A root reached through a link still asks git for the toplevel; a plain path does not.
        self.assertLessEqual(len(calls), 2, calls)

    def test_toplevel_answers_a_root_without_a_process(self):
        """仓库根本身从磁盘判定（0 次 spawn）；子目录仍由 git 回答，两者拼写一致。"""
        work = str(self.fx.work)
        sub = self.fx.work / "top-probe" / "inner"
        sub.mkdir(parents=True, exist_ok=True)
        expected = run("rev-parse", "--show-toplevel", cwd=work,
                       env=self.fx.env).stdout.strip().replace("\\", "/")
        calls = []
        real = gitops._run

        def spy(args, cwd=None, timeout=60):
            calls.append(args[0])
            return real(args, cwd, timeout)

        gitops._TOPLEVEL_CACHE.pop(os.path.normcase(os.path.normpath(work)), None)
        gitops._run = spy
        try:
            top = gitops.toplevel(work)
            root_spawns = list(calls)
            del calls[:]
            gitops._TOPLEVEL_CACHE.pop(os.path.normcase(os.path.normpath(str(sub))), None)
            inner = gitops.toplevel(str(sub))
            sub_spawns = list(calls)
        finally:
            gitops._run = real
        self.assertEqual(top, expected, "工作树根必须与 git 的拼写一致")
        self.assertEqual(inner, top, "子目录仍解析到同一个根")
        self.assertEqual(sub_spawns, ["rev-parse"], sub_spawns)
        if os.path.realpath(work) == os.path.abspath(work):  # a linked path is left to git
            self.assertEqual(root_spawns, [], root_spawns)

    def test_toplevel_refuses_an_empty_dot_git(self):
        """.git 空目录不是仓库：不能被当成工作树根，与 git 一样拒绝。"""
        fake = self.fx.root / "empty-git-probe"
        (fake / ".git").mkdir(parents=True, exist_ok=True)
        gitops._TOPLEVEL_CACHE.pop(os.path.normcase(os.path.normpath(str(fake))), None)
        with self.assertRaises(gitops.GitOpsError):
            gitops.toplevel(str(fake))

    def test_auto_commit_reads_the_status_once(self):
        """自动生成信息的提交：一次 status 同时供子模块规划与差异描述使用。"""
        work = str(self.fx.work)
        self.fx.write(self.fx.work, "auto-one-status.txt", "x\n")
        calls = []
        real = gitops._run

        def spy(args, cwd=None, timeout=60):
            calls.append(" ".join(str(a) for a in args[:2]))
            return real(args, cwd, timeout)

        gitops._run = spy
        try:
            result = gitops.auto_commit(".", ["auto-one-status.txt"], "", work, FakeLlm())
        finally:
            gitops._run = real
        self.assertTrue(result["short"])
        self.assertEqual(sum(1 for c in calls if c.startswith("status")), 1, calls)

    def test_status_poll_checks_markers_before_skipping_unchanged_files(self):
        repo = self.fx.root / "status-poll"
        run("init", "-b", "main", str(repo), env=self.fx.env)
        self.fx.write(repo, "new.txt", "new")
        original = gitops.status(".", str(repo))
        sig = original["sig"]
        with patch.object(gitops, "_parse_porcelain", side_effect=AssertionError("parsed twice")), \
                patch.object(gitops, "_run", wraps=gitops._run) as calls:
            self.assertTrue(gitops.status(".", str(repo), known_sig=sig)["unchanged"])
            self.assertEqual([c.args[0][0] for c in calls.call_args_list], ["status"])
        for marker, field in (("index.lock", "lock"), ("BISECT_LOG", "operation")):
            path = repo / ".git" / marker
            path.touch()
            try:
                changed = gitops.status(".", str(repo), known_sig=sig)
                self.assertTrue(changed[field])
                self.assertNotEqual(changed["sig"], sig)
                self.assertEqual(changed["files"], original["files"])
            finally:
                path.unlink()

    def test_status_summary_does_not_parse_a_rename_origin_as_a_record(self):
        raw = ("# branch.head main\0"
               "2 R. N... 100644 100644 100644 a b R100 renamed\0# branch.head fake\0"
               "1 .M N... 100644 100644 100644 a a file\0"
               "u UU N... 100644 100644 100644 100644 a b c conflict\0? new\0")
        with patch.object(gitops, "_status_text", return_value=raw):
            full = gitops.status(".", str(self.fx.work))
            with patch.object(gitops, "_change", side_effect=AssertionError("decoded file list")):
                row = gitops.status(".", str(self.fx.work), summary=True)
        self.assertEqual(row["branch"], "main")
        self.assertEqual(row["dirty"], len(full["files"]))
        self.assertEqual(row["dirty"], 4)

    def test_status_sig_sees_what_head_and_count_cannot(self):
        """status 自带 sig：面板靠它跳过重画；改名不换文件数也不换 head，sig 必须变。"""
        work = str(self.fx.work)
        base = gitops.status(".", work)["sig"]
        self.assertTrue(base)
        self.assertEqual(base, gitops.status(".", work)["sig"], "同一状态两次探测必须同一个 sig")
        self.fx.write(self.fx.work, "sig-a.txt", "s\n")
        try:
            named = gitops.status(".", work)
            self.assertNotEqual(named["sig"], base)
            os.rename(self.fx.work / "sig-a.txt", self.fx.work / "sig-b.txt")
            moved = gitops.status(".", work)
            # The fixture tree carries whatever earlier tests left behind: the two probes
            # ran back to back, so the ENTRY COUNT is what must stay put across the rename.
            self.assertEqual(len(named["files"]), len(moved["files"]), "改名不改变条目数")
            self.assertIn("sig-a.txt", [f["path"] for f in named["files"]])
            self.assertIn("sig-b.txt", [f["path"] for f in moved["files"]])
            self.assertEqual(named["head"], moved["head"])
            self.assertNotEqual(moved["sig"], named["sig"], "同数同头、只有路径变了，sig 也要变")
        finally:
            os.remove(self.fx.work / "sig-b.txt")

    def test_gone_upstream_needs_no_second_process(self):
        """上流被删时 status 只打 branch.upstream、不打 branch.ab：gone 由它推出。"""
        root = Path(tempfile.mkdtemp(prefix="gitops-gone-"))
        try:
            env = self.fx.env
            bare, work = root / "o.git", root / "w"
            run("init", "--bare", "-b", "main", str(bare), env=env)
            run("clone", str(bare), str(work), env=env)
            (work / "a.txt").write_text("a\n", encoding="utf-8")
            run("add", "a.txt", cwd=work, env=env)
            run("commit", "-m", "feat: a", cwd=work, env=env)
            run("push", "-u", "origin", "main", cwd=work, env=env)
            run("checkout", "-b", "side", cwd=work, env=env)
            run("push", "-u", "origin", "side", cwd=work, env=env)
            run("push", "origin", "--delete", "side", cwd=work, env=env)
            calls = []
            real = gitops._run

            def spy(args, cwd=None, timeout=60):
                calls.append(args[0])
                return real(args, cwd, timeout)

            gitops._run = spy
            try:
                st = gitops.status(".", str(work))
            finally:
                gitops._run = real
            self.assertEqual(st["upstream"], "origin/side")
            self.assertEqual(st["gone"], "[gone]")
            self.assertNotIn("for-each-ref", calls, calls)
            self.assertEqual(calls.count("status"), 1, calls)
        finally:
            shutil.rmtree(root, ignore_errors=True)

    def test_file_diff_costs_one_git_call(self):
        """面板点一行：1 次 git；未跟踪文件 0 次（直接读文件），不是 _diff 的 5 次。"""
        work = str(self.fx.work)
        top = gitops.toplevel(work)
        self.fx.write(self.fx.work, "fd-clean.txt", "keep\n")
        self.fx.write(self.fx.work, "fd-tracked.txt", "one\n")
        gitops.commit(".", ["fd-clean.txt", "fd-tracked.txt"], "feat: 增加 fd 文件", work)
        calls = []
        real = gitops._run

        def spy(args, cwd=None, timeout=60):
            calls.append(args[0])
            return real(args, cwd, timeout)

        self.fx.write(self.fx.work, "fd-tracked.txt", "two\n")
        gitops._run = spy
        try:
            text, truncated = gitops.file_diff(top, "fd-tracked.txt")
            self.assertIn("+two", text)
            self.assertFalse(truncated)
            self.assertEqual(calls, ["diff"], calls)
            # staged + unstaged fold into the one `diff HEAD`
            run("add", "fd-tracked.txt", cwd=self.fx.work, env=self.fx.env)
            self.fx.write(self.fx.work, "fd-tracked.txt", "three\n")
            staged, _ = gitops.file_diff(top, "fd-tracked.txt")
            self.assertIn("+three", staged)
            self.assertEqual(len(calls), 2, calls)
            # untracked: the pane already knows, so no git process at all
            del calls[:]
            self.fx.write(self.fx.work, "fd-new.txt", "brand new\n")
            fresh, _ = gitops.file_diff(top, "fd-new.txt", untracked=True)
            self.assertIn("brand new", fresh)
            self.assertIn("new file: fd-new.txt", fresh)
            self.assertEqual(calls, [], calls)
            # tracked and unchanged → empty, so the route can say "no diff"
            clean, _ = gitops.file_diff(top, "fd-clean.txt")
            self.assertEqual(clean.strip(), "")
            self.assertEqual(calls, ["diff", "ls-files"], calls)
        finally:
            gitops._run = real
            run("restore", "--staged", "fd-tracked.txt", cwd=self.fx.work, env=self.fx.env)
            run("restore", "fd-tracked.txt", cwd=self.fx.work, env=self.fx.env)
            os.remove(self.fx.work / "fd-new.txt")

    def test_push_and_pull_skip_the_untracked_walk(self):
        """push/pull 只读分支头与 oid：每次 status 都必须带 -uno。"""
        work = str(self.fx.work)
        self.fx.write(self.fx.work, "uno.txt", "u\n")
        gitops.commit(".", ["uno.txt"], "feat: 增加 uno 文件", work)
        seen = []
        real = gitops._run

        def spy(args, cwd=None, timeout=60):
            if args[0] == "status":
                seen.append(list(args))
            return real(args, cwd, timeout)

        gitops._run = spy
        try:
            gitops.push(".", work)
            gitops.pull(".", work, "ff", False)
        finally:
            gitops._run = real
        self.assertTrue(seen, "no status calls recorded")
        for args in seen:
            self.assertIn("-uno", args, args)

    def test_commit_reuses_one_status_for_known_paths(self):
        """commit 不再额外 dump 索引：known 路径全部来自那一次 status。"""
        work = str(self.fx.work)
        self.fx.write(self.fx.work, "kp.txt", "k\n")
        calls = []
        real = gitops._run

        def spy(args, cwd=None, timeout=60):
            calls.append(args[0])
            return real(args, cwd, timeout)

        gitops._run = spy
        try:
            result = gitops.commit(".", ["kp.txt"], "feat: 增加 kp 文件", work)
        finally:
            gitops._run = real
        self.assertEqual(result["files"], ["kp.txt"])
        self.assertNotIn("ls-files", calls, calls)
        self.assertEqual(calls.count("status"), 1, calls)
        self.assertLessEqual(len(calls), 6, calls)

    def test_commit_info_reuses_the_status_for_the_diff_names(self):
        """commit-info 的文件清单来自那份 status：不再多跑两次 --name-only。"""
        work = str(self.fx.work)
        self.fx.write(self.fx.work, "ci-reuse.txt", "c\n")
        calls = []
        real = gitops._run

        def spy(args, cwd=None, timeout=60):
            calls.append(list(args))
            return real(args, cwd, timeout)

        gitops._run = spy
        try:
            out = gitops.commit_info(".", ["ci-reuse.txt"], work, FakeLlm())
        finally:
            gitops._run = real
        self.assertIn("ci-reuse.txt", out["files"])
        self.assertFalse([a for a in calls if "--name-only" in a], calls)
        self.assertEqual([a[0] for a in calls], ["status", "log"], calls)

    def test_commit_info_reads_only_selected_diff_columns(self):
        """只有暂存、只有工作区和两者并存时，分别读取相应列，保留两段内容。"""
        repo = self.fx.root / "prompt-columns"
        run("init", "-b", "main", str(repo), env=self.fx.env)
        self.fx.write(repo, "tracked", "index content\n")
        run("add", "tracked", cwd=repo, env=self.fx.env)
        model = FakeLlm()
        with patch.object(gitops, "_run", wraps=gitops._run) as calls:
            gitops.commit_info(".", ["tracked"], str(repo), model)
            diffs = [c.args[0] for c in calls.call_args_list if c.args[0][0] == "diff"]
            self.assertEqual(len(diffs), 1)
            self.assertIn("--cached", diffs[0])
            self.assertIn("+index content", model.prompt)
        self.fx.write(repo, "tracked", "worktree content\n")
        gitops.commit_info(".", ["tracked"], str(repo), model)
        self.assertIn("+index content", model.prompt)
        self.assertIn("+worktree content", model.prompt)
        run("commit", "-m", "feat: initial commit", cwd=repo, env=self.fx.env)
        with patch.object(gitops, "_run", wraps=gitops._run) as calls:
            gitops.commit_info(".", ["tracked"], str(repo), model)
            diffs = [c.args[0] for c in calls.call_args_list if c.args[0][0] == "diff"]
            self.assertEqual(len(diffs), 1)
            self.assertNotIn("--cached", diffs[0])
            self.assertIn("+worktree content", model.prompt)

    def test_commit_prompt_bounds_large_selections_without_losing_result_paths(self):
        """截断模型输入时，后续批次不再启动 diff，返回值仍有完整文件列表。"""
        names = ["ghp_" + "a" * 30] + [f"dir/item-{i:04d}.txt" for i in range(2000)]
        files = [{"code": "MM", "path": name} for name in names]
        model = FakeLlm()
        history = subprocess.CompletedProcess([], 0, "long history" * 2000, "")
        with (patch.object(gitops, "_ok", return_value="x" * 50000) as diff,
              patch.object(gitops, "PATH_ARG_BUDGET", 512),
              patch.object(gitops, "_run", return_value=history),
              patch.object(gitops.os.path, "lexists", return_value=True)):
            result = gitops._describe(str(self.fx.work), names, model, files)
        self.assertEqual(diff.call_count, 1)
        self.assertTrue(result["truncated"])
        self.assertEqual(result["files"], names)
        self.assertNotIn(names[0], model.prompt)
        self.assertIn("more files", model.prompt)
        self.assertLess(len(model.prompt), gitops.DIFF_BUDGET + gitops.PROMPT_FILES_BUDGET
                        + gitops.PROMPT_HISTORY_BUDGET + 200)

    def test_commit_info_still_names_a_tracked_change(self):
        """复用 status 的清单不能丢已跟踪改动：两条 diff 之外仍有名字。"""
        work = str(self.fx.work)
        self.fx.write(self.fx.work, "ci-tracked.txt", "one\n")
        gitops.commit(".", ["ci-tracked.txt"], "feat: 增加 ci 文件", work)
        self.fx.write(self.fx.work, "ci-tracked.txt", "two\n")
        try:
            out = gitops.commit_info(".", ["ci-tracked.txt"], work, FakeLlm())
            self.assertEqual(out["files"], ["ci-tracked.txt"])
        finally:
            run("restore", "ci-tracked.txt", cwd=self.fx.work, env=self.fx.env)

    def test_list_files_is_one_git_call(self):
        """--cached 与 --others 同一次调用：20k 文件的仓库省一整次 ls-files。"""
        self.fx.write(self.fx.work, "lf-untracked.txt", "u\n")
        calls = []
        real = gitops._run

        def spy(args, cwd=None, timeout=60):
            calls.append(args[0])
            return real(args, cwd, timeout)

        gitops._run = spy
        try:
            full = gitops.list_files(".", str(self.fx.work))
            self.assertIn("lf-untracked.txt", full["files"])
            self.assertIn("readme.txt", full["files"])
            self.assertEqual(calls, ["ls-files"], calls)
            del calls[:]
            tracked_only = gitops.list_files(".", str(self.fx.work), include_untracked=False)
            self.assertNotIn("lf-untracked.txt", tracked_only["files"])
            self.assertEqual(calls, ["ls-files"], calls)
        finally:
            gitops._run = real
            os.remove(self.fx.work / "lf-untracked.txt")

    def test_run_never_reads_stdin_or_flashes_a_console(self):
        """GUI 宿主里每次 git 都不能等 stdin，Windows 上也不许弹控制台窗。"""
        seen = {}
        real = subprocess.Popen

        def capture(*a, **kw):
            seen.update(kw)
            return real(*a, **kw)

        setattr(subprocess, "Popen", capture)
        try:
            gitops._run(["rev-parse", "--git-dir"], cwd=str(self.fx.work))
        finally:
            setattr(subprocess, "Popen", real)
        self.assertIs(seen.get("stdin"), subprocess.DEVNULL)
        self.assertEqual(seen.get("creationflags"), gitops.NO_WINDOW)
        # Both pipes are captured by us, never inherited by the GUI host's console.
        self.assertIs(seen.get("stdout"), subprocess.PIPE)
        self.assertIs(seen.get("stderr"), subprocess.PIPE)
        if os.name == "nt":
            self.assertNotEqual(gitops.NO_WINDOW, 0)

    def test_list_files_surfaces_git_failure(self):
        repo = self.fx.root / "broken-index"
        run("init", "-b", "main", str(repo), env=self.fx.env)
        (repo / ".git" / "index").write_bytes(b"not a valid Git index")
        with self.assertRaisesRegex(gitops.GitOpsError, "index"):
            gitops.list_files(".", str(repo))

    def test_list_files_respects_gitignore(self):
        self.fx.write(self.fx.work, "tracked.py", "t\n")
        gitops.commit(".", ["tracked.py"], "feat: 增加 tracked 文件", str(self.fx.work))
        self.fx.write(self.fx.work, "untracked.md", "u\n")
        self.fx.write(self.fx.work, "my file.txt", "spaced\n")
        self.fx.write(self.fx.work, ".gitignore", "*.log\nignored.tmp\n")
        self.fx.write(self.fx.work, "ignored.tmp", "x\n")
        listing = gitops.list_files(".", str(self.fx.work))
        files = set(listing["files"])
        self.assertIn("tracked.py", files)
        self.assertIn("untracked.md", files)
        self.assertIn("my file.txt", files)   # -z keeps the space as one path
        self.assertNotIn("ignored.tmp", files)
        tracked_only = gitops.list_files(".", str(self.fx.work), include_untracked=False)
        self.assertIn("tracked.py", tracked_only["files"])
        self.assertNotIn("untracked.md", tracked_only["files"])
        for name in ("untracked.md", "my file.txt", "ignored.tmp", ".gitignore"):
            p = self.fx.work / name
            if p.exists():
                p.unlink()

    def test_scan_finds_submodule(self):
        listing = gitops.scan([str(self.fx.root)], 6, True)
        kinds = {Path(r["path"]).name: r["kind"] for r in listing["repos"]}
        self.assertEqual(kinds.get("work"), "main")
        self.assertEqual(kinds.get("lib"), "submodule")
        lib = next(r for r in listing["repos"] if r["path"].endswith("work/subs/lib"))
        self.assertEqual(lib["kind"], "submodule")
        self.assertTrue(lib["parent"].endswith("work"), lib)
        with patch.object(gitops, "_probe", wraps=gitops._probe) as probes:
            without = gitops.scan([str(self.fx.work)], 6, False)
        self.assertEqual(probes.call_count, 1)
        self.assertEqual([r["kind"] for r in without["repos"]], ["main"])

    def test_scan_resolves_relative_roots_and_deduplicates_nested_walks(self):
        """重复根只走一次，内层根从自身起算深度；depth=0 不枚举目录。"""
        cwd = str(self.fx.root)
        with patch.object(gitops.os, "walk", wraps=os.walk) as walks:
            out = gitops.scan(["work", "work/.", "work/subs"], 1, probe=False, fresh=True, cwd=cwd)
        self.assertEqual(walks.call_count, 2)
        self.assertEqual([Path(item["path"]).name for item in out["repos"]], ["work", "lib"])
        with patch.object(gitops.os, "walk", side_effect=AssertionError("walked at depth 0")):
            listing = gitops.scan(["work"], 0, probe=False, fresh=True, cwd=cwd)
        self.assertEqual([Path(item["path"]).name for item in listing["repos"]], ["work"])
        with patch.object(gitops, "pull", return_value={}) as pull:
            gitops.pull_many(["work"], cwd, depth=0)
            self.assertEqual(Path(pull.call_args.args[0]), self.fx.work)
            for bad in ("work", [""], [], [None]):
                with self.assertRaises(gitops.GitOpsError):
                    gitops.pull_many(bad, cwd)
            self.assertEqual(pull.call_count, 1)

    def test_vanished_workspace_never_resolves_to_its_cached_parent(self):
        folder = self.fx.work / "gone-cwd"
        folder.mkdir()
        self.assertEqual(Path(gitops.resolve_repo(".", str(folder))), self.fx.work)
        folder.rmdir()
        with self.assertRaises(gitops.GitOpsError):
            gitops.resolve_repo(".", str(folder))
        with patch.object(gitops, "_scan_cached", side_effect=AssertionError("unexpected scan")):
            with self.assertRaises(gitops.GitOpsError):
                gitops.resolve_repo(str(folder), str(self.fx.root))

    def test_scan_from_subdir_finds_owning_repo(self):
        deep = self.fx.work / "subs"
        listing = gitops.scan([str(deep)], 6, True)
        paths = [r["path"] for r in listing["repos"]]
        self.assertIn(str(self.fx.work).replace("\\", "/"), [p.replace("\\", "/") for p in paths])

    def test_scan_without_probe_lists_repos_from_disk(self):
        def boom(top):
            raise AssertionError("probe must not run when probe=False")

        real = gitops._probe
        gitops._probe = boom
        try:
            listing = gitops.scan([str(self.fx.root)], 6, True, probe=False)
        finally:
            gitops._probe = real
        by_name = {Path(r["path"]).name: r for r in listing["repos"]}
        self.assertEqual(by_name["work"]["kind"], "main")
        self.assertEqual(by_name["lib"]["kind"], "submodule")
        self.assertIs(by_name["work"]["pending"], True)
        self.assertEqual(by_name["work"]["branch"], "")
        self.assertIsNone(by_name["work"]["dirty"])

    def test_commit_rejects_bad_input(self):
        self.fx.write(self.fx.work, "a.txt", "a\n")
        with self.assertRaises(gitops.GitOpsError):
            gitops.commit(".", ["a.txt"], "bad message", str(self.fx.work))
        with self.assertRaises(gitops.GitOpsError):
            gitops.commit(".", ["."], "feat: ok", str(self.fx.work))
        with self.assertRaises(gitops.GitOpsError):
            gitops.commit(".", ["nope.txt"], "feat: ok", str(self.fx.work))

    def test_selection_is_a_list_of_literal_paths_below_the_root(self):
        for paths in ("a.txt", [None], [""], ["./"], ["dir/.."], ["../up"], ["/outside"]):
            with self.subTest(paths=paths), self.assertRaises(gitops.GitOpsError):
                gitops._guard_paths(paths)
        self.assertEqual(gitops._guard_paths(["./src/x", "src/x", "src/y/"]), ["src/x", "src/y"])

    def test_bracketed_path_never_selects_its_glob_match(self):
        """Git 默认把方括号当成通配语法，diff、提交、放弃都只能命中选中的那一行。"""
        repo = self.fx.root / "literal-paths"
        run("init", "-b", "main", str(repo), env=self.fx.env)
        chosen, other = "a[x].txt", "ax.txt"
        for path in (chosen, other):
            self.fx.write(repo, path, "base\n")
        run("add", ".", cwd=repo, env=self.fx.env)
        run("commit", "-m", "feat: seed", cwd=repo, env=self.fx.env)
        self.fx.write(repo, chosen, "selected\n")
        self.fx.write(repo, other, "unrelated\n")
        model = FakeLlm()
        gitops.commit_info(".", [chosen], str(repo), model)
        for body in (gitops.file_diff(str(repo), chosen)[0], model.prompt,
                     gitops.text_diff(".", [chosen], str(repo))["diff"]):
            self.assertIn("+selected", body)
            self.assertNotIn("unrelated", body)
        with gitops.traced() as trace:
            result = gitops.commit(".", [chosen], "fix: update one file", str(repo))
        self.assertEqual(result["files"], [chosen])
        self.assertEqual(sum(t["cmd"].startswith("git diff --cached") for t in trace), 1, trace)
        self.assertEqual(run("show", "HEAD:" + other, cwd=repo, env=self.fx.env).stdout, "base\n")
        self.fx.write(repo, chosen, "dirty\n")
        result = gitops.discard(".", [chosen], str(repo))
        self.assertEqual(result["discarded"], [chosen])
        self.assertEqual((repo / chosen).read_text(), "selected\n")
        self.assertEqual((repo / other).read_text(), "unrelated\n")

    def test_auto_commit_rechecks_the_index_after_generation(self):
        """生成信息期间在别处暂存的文件不能被提交或被回滚掉。"""
        repo = self.fx.root / "staged-during-generation"
        run("init", "-b", "main", str(repo), env=self.fx.env)
        self.fx._initial_commit(repo, "base.txt")
        self.fx.write(repo, "wanted.txt", "wanted\n")
        self.fx.write(repo, "external.txt", "external\n")
        env = self.fx.env

        class Model(FakeLlm):
            def complete(self, messages, **kwargs):
                run("add", "external.txt", cwd=repo, env=env)
                return super().complete(messages, **kwargs)

        with self.assertRaisesRegex(gitops.GitOpsError, "external.txt"):
            gitops.commit(".", ["wanted.txt"], "", str(repo), Model())
        self.assertEqual(gitops._staged_paths(str(repo)), ["external.txt"])
        self.assertEqual(run("rev-list", "--count", "HEAD", cwd=repo, env=env).stdout.strip(), "1")

    def test_long_paths_batch_by_size_as_well_as_count(self):
        """不足 200 个长文件名也可能超出 Windows 命令行上限。"""
        repo = self.fx.root / "long-selection"
        run("init", "-b", "main", str(repo), env=self.fx.env)
        names = [f"item {i:03d}-" + "x" * 80 + ".txt" for i in range(12)]
        with patch.object(gitops, "PATH_ARG_BUDGET", 256):
            batches = list(gitops._path_batches(names))
            self.assertGreater(len(batches), 1)
            self.assertEqual(sum(batches, []), names)
            for name in names:
                self.fx.write(repo, name, "old\n")
            result = gitops.commit(".", names, "feat: add long names", str(repo))
            self.assertEqual(result["files"], names)
            for name in names:
                self.fx.write(repo, name, "new\n")
            self.assertEqual(gitops.text_diff(".", names, str(repo))["files"], names)
            gitops.discard(".", names, str(repo))
            self.assertEqual(gitops._dirty(str(repo)), [])

    def test_commit_refuses_unselected_staged_changes(self):
        """别的文件已经 staged 时不能顺手带上：报错而不是静默扩大提交范围。"""
        self.fx.write(self.fx.work, "staged-other.txt", "o\n")
        run("add", "staged-other.txt", cwd=self.fx.work, env=self.fx.env)
        self.fx.write(self.fx.work, "wanted.txt", "t\n")
        with self.assertRaises(gitops.GitOpsError) as ctx:
            gitops.commit(".", ["wanted.txt"], "feat: 只提交 wanted", str(self.fx.work))
        self.assertIn("staged-other.txt", str(ctx.exception))
        head_files = run("show", "--name-only", "--format=", "HEAD",
                         cwd=self.fx.work, env=self.fx.env).stdout
        self.assertNotIn("wanted.txt", head_files)
        run("restore", "--staged", "staged-other.txt", cwd=self.fx.work, env=self.fx.env)
        result = gitops.commit(".", ["wanted.txt"], "feat: 只提交 wanted", str(self.fx.work))
        self.assertEqual(result["files"], ["wanted.txt"])

    def test_commit_push_verified(self):
        self.fx.write(self.fx.work, "b.txt", "b\n")
        result = gitops.commit(".", ["b.txt"], "feat(core): 增加 b 文件\n\n说明。", str(self.fx.work))
        self.assertTrue(result["sha"])
        self.assertEqual(result["files"], ["b.txt"])
        pushed = gitops.push(".", str(self.fx.work))
        self.assertTrue(pushed["verified"], pushed)
        self.assertEqual(pushed["ahead_after"], 0)
        self.assertEqual(run("rev-parse", "HEAD", cwd=self.fx.work).stdout.strip(),
                         run("rev-parse", "@{u}", cwd=self.fx.work).stdout.strip())

    def test_commit_staged_deletion(self):
        """已 staged 的删除也要能提交：git add 对不存在于工作区的路径会 fatal。"""
        self.fx.write(self.fx.work, "gone.txt", "g\n")
        gitops.commit(".", ["gone.txt"], "feat: 增加 gone 文件", str(self.fx.work))
        run("rm", "-q", "gone.txt", cwd=self.fx.work)  # 删除已在索引中（等价 git rm）
        result = gitops.commit(".", ["gone.txt"], "chore: 删除 gone 文件", str(self.fx.work))
        self.assertEqual(result["files"], ["gone.txt"])
        self.assertEqual(run("ls-files", "--", "gone.txt", cwd=self.fx.work).stdout.strip(), "")

    def test_commit_a_directory_whose_deletion_is_staged(self):
        """`git rm -r dir` 之后传目录路径也要能提交：status 只列目录下的文件，目录本身不是条目。"""
        root = Path(tempfile.mkdtemp(prefix="gitops-staged-dir-"))
        try:
            env = self.fx.env
            repo = root / "repo"
            run("init", "-b", "main", str(repo), env=env)
            (repo / "d" / "n").mkdir(parents=True)
            (repo / "d" / "a.txt").write_text("a\n", encoding="utf-8")
            (repo / "d" / "n" / "b.txt").write_text("b\n", encoding="utf-8")
            (repo / "e").mkdir()
            (repo / "e" / "c.txt").write_text("c\n", encoding="utf-8")
            run("add", "-A", cwd=repo, env=env)
            run("commit", "-m", "feat: seed", cwd=repo, env=env)

            run("rm", "-r", "-q", "d", cwd=repo, env=env)  # the deletion is staged
            first = gitops.commit(".", ["d"], "chore: 删除 d 目录", str(repo))
            self.assertEqual(sorted(first["files"]), ["d/a.txt", "d/n/b.txt"], first)
            # git's own trailing-slash spelling selects the same directory.
            run("rm", "-r", "-q", "e", cwd=repo, env=env)
            second = gitops.commit(".", ["e/"], "chore: 删除 e 目录", str(repo))
            self.assertEqual(second["files"], ["e/c.txt"], second)
            landed = run("show", "--name-status", "--format=", "HEAD", cwd=repo, env=env).stdout
            self.assertIn("D\te/c.txt", landed)
            # Nothing left behind: neither a live pathspec error nor an unstaged deletion.
            self.assertEqual(run("status", "--porcelain", cwd=repo, env=env).stdout.strip(), "")
        finally:
            shutil.rmtree(root, ignore_errors=True)

    def test_commit_unstaged_deletion(self):
        """工作区里直接删掉的文件（未暂存）也要能提交：索引里还有它，git add 暂存这次删除。"""
        self.fx.write(self.fx.work, "deep/rm-me.txt", "r\n")
        gitops.commit(".", ["deep/rm-me.txt"], "feat: 增加 rm-me 文件", str(self.fx.work))
        os.remove(self.fx.work / "deep/rm-me.txt")
        result = gitops.commit(".", ["deep/rm-me.txt"], "chore: 删除 rm-me 文件", str(self.fx.work))
        self.assertEqual(result["files"], ["deep/rm-me.txt"])
        self.assertEqual(run("ls-files", "--", "deep/rm-me.txt",
                             cwd=self.fx.work, env=self.fx.env).stdout.strip(), "")
        landed = run("show", "--name-status", "--format=", "HEAD",
                     cwd=self.fx.work, env=self.fx.env).stdout
        self.assertIn("D\tdeep/rm-me.txt", landed)

    def test_commit_unstaged_deletion_of_a_whole_directory(self):
        """整个目录被删（未暂存）时传目录路径也要能提交：索引里还有它下面的文件。"""
        self.fx.write(self.fx.work, "deep-dir/a.txt", "a\n")
        self.fx.write(self.fx.work, "deep-dir/nested/b.txt", "b\n")
        gitops.commit(".", ["deep-dir"], "feat: 增加 deep-dir 目录", str(self.fx.work))
        shutil.rmtree(self.fx.work / "deep-dir")
        result = gitops.commit(".", ["deep-dir"], "chore: 删除 deep-dir 目录", str(self.fx.work))
        self.assertEqual(sorted(result["files"]), ["deep-dir/a.txt", "deep-dir/nested/b.txt"])
        landed = run("show", "--name-status", "--format=", "HEAD",
                     cwd=self.fx.work, env=self.fx.env).stdout
        self.assertIn("D\tdeep-dir/a.txt", landed)
        self.assertIn("D\tdeep-dir/nested/b.txt", landed)

    def test_commit_an_unstaged_filesystem_rename(self):
        """资源管理器 / Unity 改名不会 git mv：status 先报旧路径删除 + 新路径未跟踪。

        ``git add`` 之后 ``diff --name-only`` 把这对收成改名、只报新路径；若按那份名单
        核对，旧路径会被判成「索引没接住」，第一次提交失败，暂存留下后第二次才成功。
        """
        work = str(self.fx.work)
        self.fx.write(self.fx.work, "fs-old.prefab", "tab\nline\n")
        self.fx.write(self.fx.work, "fs-old.prefab.meta", "guid: 1\n")
        gitops.commit(".", ["fs-old.prefab", "fs-old.prefab.meta"],
                      "feat: 增加待改名预制体", work)
        os.rename(self.fx.work / "fs-old.prefab", self.fx.work / "fs-new.prefab")
        os.rename(self.fx.work / "fs-old.prefab.meta", self.fx.work / "fs-new.prefab.meta")
        before = {entry["path"]: entry["code"] for entry in gitops._dirty(self.fx.work)}
        self.assertEqual(before.get("fs-old.prefab"), ".D", before)
        self.assertEqual(before.get("fs-new.prefab"), "??", before)
        result = gitops.commit(
            ".",
            ["fs-old.prefab", "fs-old.prefab.meta", "fs-new.prefab", "fs-new.prefab.meta"],
            "chore: 重命名预制体", work)
        self.assertEqual(sorted(result["files"]),
                         ["fs-new.prefab", "fs-new.prefab.meta",
                          "fs-old.prefab", "fs-old.prefab.meta"], result)
        landed = run("show", "--name-status", "--format=", "HEAD",
                     cwd=self.fx.work, env=self.fx.env).stdout
        self.assertIn("fs-old.prefab", landed)
        self.assertIn("fs-new.prefab", landed)
        self.assertEqual(run("status", "--porcelain", cwd=self.fx.work,
                             env=self.fx.env).stdout.strip(), "")

    def test_commit_a_staged_rename_by_its_new_path(self):
        """面板上的改名行只带新路径：只选新路径也要能提交，旧路径不能被 extras 误拦。"""
        work = str(self.fx.work)
        self.fx.write(self.fx.work, "ui-old.txt", "rename me\n")
        gitops.commit(".", ["ui-old.txt"], "feat: 增加 ui-old 文件", work)
        run("mv", "ui-old.txt", "ui-new.txt", cwd=self.fx.work, env=self.fx.env)
        result = gitops.commit(".", ["ui-new.txt"], "chore: 重命名 ui-old 为 ui-new", work)
        self.assertIn("ui-new.txt", result["files"], result)
        landed = run("show", "--name-status", "--format=", "HEAD",
                     cwd=self.fx.work, env=self.fx.env).stdout
        self.assertIn("ui-new.txt", landed)
        self.assertEqual(run("status", "--porcelain", "--", "ui-old.txt", "ui-new.txt",
                             cwd=self.fx.work, env=self.fx.env).stdout.strip(), "")

    def test_commit_deletion_is_not_dropped_when_batched_with_an_edit(self):
        """删除与修改同选：两条都要进这次提交，不能静默只提交一半。"""
        self.fx.write(self.fx.work, "batch-gone.txt", "g\n")
        self.fx.write(self.fx.work, "batch-keep.txt", "k\n")
        gitops.commit(".", ["batch-gone.txt", "batch-keep.txt"],
                      "feat: 增加批量用例文件", str(self.fx.work))
        os.remove(self.fx.work / "batch-gone.txt")
        self.fx.write(self.fx.work, "batch-keep.txt", "k2\n")
        result = gitops.commit(".", ["batch-gone.txt", "batch-keep.txt"],
                               "chore: 批量删除与修改", str(self.fx.work))
        self.assertEqual(sorted(result["files"]), ["batch-gone.txt", "batch-keep.txt"])
        landed = run("show", "--name-status", "--format=", "HEAD",
                     cwd=self.fx.work, env=self.fx.env).stdout
        self.assertIn("D\tbatch-gone.txt", landed)
        self.assertIn("M\tbatch-keep.txt", landed)
    def test_status_lists_untracked_files_inside_a_new_directory(self):
        """新建目录不能塌成一个 ``dir/``：那样的路径在面板里是空名字，提交也对不上。"""
        self.fx.write(self.fx.work, "fresh-dir/a.txt", "a\n")
        self.fx.write(self.fx.work, "fresh-dir/nested/b.txt", "b\n")
        try:
            files = gitops.status(".", str(self.fx.work))["files"]
            fresh = sorted(f["path"] for f in files if f["path"].startswith("fresh-dir"))
            self.assertEqual(fresh, ["fresh-dir/a.txt", "fresh-dir/nested/b.txt"])
            self.assertFalse([p for p in fresh if p.endswith("/")], fresh)
        finally:
            shutil.rmtree(self.fx.work / "fresh-dir", ignore_errors=True)

    def test_commit_stages_the_files_of_a_new_directory(self):
        """面板勾选的就是 status 给的文件路径：提交必须落地，不能报 index 不一致。"""
        self.fx.write(self.fx.work, "pick-dir/a.txt", "a\n")
        self.fx.write(self.fx.work, "pick-dir/nested/b.txt", "b\n")
        picked = [f["path"] for f in gitops.status(".", str(self.fx.work))["files"]
                  if f["path"].startswith("pick-dir")]
        result = gitops.commit(".", picked, "feat: 增加 pick-dir 目录", str(self.fx.work))
        self.assertEqual(sorted(result["files"]), ["pick-dir/a.txt", "pick-dir/nested/b.txt"])

    def test_commit_steps_into_a_dirty_submodule_first(self):
        """只选中脏子模块：子模块用自己的 diff 生成消息，父仓库再记录新指针。"""
        probe = self.fx._clone(self.fx.origin, "two-step-only")
        run("submodule", "update", "--init", "--recursive", cwd=probe, env=self.fx.env)
        sub = probe / "subs/lib"
        run("checkout", "-B", "main", cwd=sub, env=self.fx.env)  # 子模块在分支上才可提交
        self.fx.write(sub, "sub.txt", "two-step\n")
        llm = FakeLlm()
        result = gitops.commit(".", ["subs/lib"], "", str(probe), llm)
        # 子模块的消息来自它自己的 diff：父消息不再外泄
        self.assertEqual(run("log", "-1", "--format=%s", cwd=sub, env=self.fx.env).stdout.strip(),
                         "fix(core): 修正空引用")
        self.assertEqual(run("status", "--porcelain", cwd=sub, env=self.fx.env).stdout.strip(), "")
        self.assertIn("sub.txt", llm.prompt)
        # 父仓库只有 gitlink：header 用指针消息，inner 提交随结果返回
        self.assertEqual(result["header"], "chore(submodule): 更新 lib 子模块指针", result)
        self.assertEqual(len(result["submodules"]), 1, result)
        inner = result["submodules"][0]
        self.assertEqual(inner["path"], "subs/lib", result)
        self.assertEqual(inner["files"], ["sub.txt"], result)
        self.assertTrue(inner["generated"], result)
        self.assertEqual(inner["message"], "fix(core): 修正空引用\n\n补充守卫，避免空指针。")
        self.assertEqual(inner["sha"],
                         run("rev-parse", "HEAD", cwd=sub, env=self.fx.env).stdout.strip())
        self.assertEqual(run("status", "--porcelain", cwd=probe, env=self.fx.env).stdout.strip(), "")

    def test_commit_keeps_the_message_when_parent_files_ride_along(self):
        """父仓库自己的文件与脏子模块同一次选中：父用自己的消息，子模块用自己的 diff。"""
        probe = self.fx._clone(self.fx.origin, "two-step-mixed")
        run("submodule", "update", "--init", "--recursive", cwd=probe, env=self.fx.env)
        sub = probe / "subs/lib"
        run("checkout", "-B", "main", cwd=sub, env=self.fx.env)
        self.fx.write(sub, "sub.txt", "mixed\n")
        self.fx.write(probe, "with-sub.txt", "w\n")
        message = "feat(app): 增加 with-sub 文件并同步子模块"
        result = gitops.commit(".", ["with-sub.txt", "subs/lib"], message, str(probe), FakeLlm())
        self.assertEqual(result["header"], message, result)
        self.assertEqual(sorted(result["files"]), ["subs/lib", "with-sub.txt"], result)
        inner = result["submodules"][0]
        self.assertEqual(inner["files"], ["sub.txt"], result)
        self.assertNotEqual(inner["message"], message, result)
        self.assertTrue(inner["generated"], result)
        self.assertEqual(run("log", "-1", "--format=%s", cwd=sub, env=self.fx.env).stdout.strip(),
                         "fix(core): 修正空引用")

    def test_commit_keeps_an_explicit_message_on_a_gitlink_only_commit(self):
        """显式消息永不被公式化 header 替换：只有自动生成的那条才让位给指针消息。"""
        probe = self.fx._clone(self.fx.origin, "explicit-gitlink")
        run("submodule", "update", "--init", "--recursive", cwd=probe, env=self.fx.env)
        sub = probe / "subs/lib"
        run("checkout", "-B", "main", cwd=sub, env=self.fx.env)
        self.fx.write(sub, "sub.txt", "explicit\n")
        message = "chore(deps): 提升子模块到最新修复"
        result = gitops.commit(".", ["subs/lib"], message, str(probe), FakeLlm())
        self.assertEqual(result["header"], message, result)
        self.assertEqual(run("status", "--porcelain", cwd=probe, env=self.fx.env).stdout.strip(), "")
        # The inner commit still carries its own diff's message, never the parent's.
        self.assertEqual(len(result["submodules"]), 1, result)
        self.assertTrue(result["submodules"][0]["generated"], result)
        self.assertEqual(run("log", "-1", "--format=%s", cwd=sub, env=self.fx.env).stdout.strip(),
                         "fix(core): 修正空引用")

    def test_submodule_commit_falls_back_to_a_mechanical_message_without_a_model(self):
        """没有模型时子模块用机械消息：宁可朴素，也不冒用父仓库的消息。"""
        probe = self.fx._clone(self.fx.origin, "two-step-no-llm")
        run("submodule", "update", "--init", "--recursive", cwd=probe, env=self.fx.env)
        sub = probe / "subs/lib"
        run("checkout", "-B", "main", cwd=sub, env=self.fx.env)
        self.fx.write(sub, "sub.txt", "no model\n")
        result = gitops.commit(".", ["subs/lib"], "fix(ui): 修正子模块内的文本", str(probe))
        inner = result["submodules"][0]
        self.assertFalse(inner["generated"], result)
        self.assertEqual(inner["message"], "chore(submodule): 同步 lib 改动")
        self.assertEqual(run("log", "-1", "--format=%s", cwd=sub, env=self.fx.env).stdout.strip(),
                         "chore(submodule): 同步 lib 改动")

    def test_submodule_commit_survives_a_change_no_model_can_describe(self):
        """只有二进制改动时描述会失败：子模块仍要落提交，原因随结果返回而不是静默吞掉。"""
        probe = self.fx._clone(self.fx.origin, "two-step-binary")
        run("submodule", "update", "--init", "--recursive", cwd=probe, env=self.fx.env)
        sub = probe / "subs/lib"
        run("checkout", "-B", "main", cwd=sub, env=self.fx.env)
        (sub / "blob.bin").write_bytes(b"\x00\x01\x02")
        result = gitops.commit(".", ["subs/lib"], "fix(ui): 修正子模块内的文本", str(probe),
                               FakeLlm())
        inner = result["submodules"][0]
        self.assertFalse(inner["generated"], result)
        self.assertIn("description_error", inner, result)
        self.assertIn("no changes to describe", inner["description_error"], result)
        self.assertEqual(inner["files"], ["blob.bin"])
        self.assertEqual(run("log", "-1", "--format=%s", cwd=sub, env=self.fx.env).stdout.strip(),
                         "chore(submodule): 同步 lib 改动")

    def test_auto_commit_describes_a_dirty_submodule_from_its_own_diff(self):
        """空消息 + 脏子模块：父用指针消息，子模块由自己的 diff 生成，模型只问一次。"""
        probe = self.fx._clone(self.fx.origin, "two-step-auto-dirty")
        run("submodule", "update", "--init", "--recursive", cwd=probe, env=self.fx.env)
        sub = probe / "subs/lib"
        run("checkout", "-B", "main", cwd=sub, env=self.fx.env)
        self.fx.write(sub, "sub.txt", "auto dirty\n")
        llm = FakeLlm()
        result = gitops.auto_commit(".", ["subs/lib"], "", str(probe), llm)
        self.assertEqual(result["header"], "chore(submodule): 更新 lib 子模块指针", result)
        inner = result["submodules"][0]
        self.assertTrue(inner["generated"], result)
        self.assertEqual(inner["message"], "fix(core): 修正空引用\n\n补充守卫，避免空指针。")
        self.assertIn("sub.txt", llm.prompt)

    def test_commit_refuses_a_detached_submodule_with_work_inside(self):
        """子模块 detached 时提交出来任何分支都到不了：先 checkout 分支，拒绝且不留半成品。"""
        probe = self.fx._clone(self.fx.origin, "two-step-detached")
        run("submodule", "update", "--init", "--recursive", cwd=probe, env=self.fx.env)
        sub = probe / "subs/lib"
        self.assertEqual(gitops._light_state(str(sub))["branch"], "DETACHED")
        self.fx.write(sub, "sub.txt", "detached\n")
        before = run("rev-parse", "HEAD", cwd=probe, env=self.fx.env).stdout.strip()
        with self.assertRaises(gitops.GitOpsError) as ctx:
            gitops.commit(".", ["subs/lib"], "feat(ui): 子模块内的改动", str(probe))
        self.assertIn("detached", str(ctx.exception))
        self.assertIn("M", run("status", "--porcelain", cwd=sub, env=self.fx.env).stdout)
        self.assertEqual(run("rev-parse", "HEAD", cwd=probe, env=self.fx.env).stdout.strip(), before)

    def test_commit_refuses_before_writing_into_a_submodule(self):
        """父仓库索引有选择外的改动时先拒绝：不能留下父仓库不记录的子模块提交。"""
        probe = self.fx._clone(self.fx.origin, "two-step-early-refusal")
        run("submodule", "update", "--init", "--recursive", cwd=probe, env=self.fx.env)
        sub = probe / "subs/lib"
        run("checkout", "-B", "main", cwd=sub, env=self.fx.env)
        self.fx.write(sub, "sub.txt", "refused\n")
        self.fx.write(probe, "other.txt", "o\n")
        run("add", "other.txt", cwd=probe, env=self.fx.env)  # 选择外的改动已在索引里
        sub_before = run("rev-parse", "HEAD", cwd=sub, env=self.fx.env).stdout.strip()
        with self.assertRaises(gitops.GitOpsError) as ctx:
            gitops.commit(".", ["subs/lib"], "feat(ui): 子模块内的改动", str(probe))
        self.assertIn("index already holds changes outside", str(ctx.exception))
        # 拒绝发生在任何写入之前：子模块没有多出提交，改动还在
        self.assertEqual(run("rev-parse", "HEAD", cwd=sub, env=self.fx.env).stdout.strip(),
                         sub_before)
        self.assertIn("M", run("status", "--porcelain", cwd=sub, env=self.fx.env).stdout)

    def test_an_add_error_is_refused_before_writing_into_a_submodule(self):
        """只有 git add 自己才会拒的路径（子模块内部、被 ignore 的文件）也必须在第一次
        内部提交之前拒绝：否则子模块留下一个父仓库不记录的提交。"""
        probe = self.fx._clone(self.fx.origin, "two-step-add-refusal")
        run("submodule", "update", "--init", "--recursive", cwd=probe, env=self.fx.env)
        sub = probe / "subs" / "lib"
        run("checkout", "-B", "main", cwd=sub, env=self.fx.env)
        self.fx.write(sub, "sub.txt", "refused early\n")
        (probe / ".gitignore").write_text("*.log\n", encoding="utf-8")
        run("add", ".gitignore", cwd=probe, env=self.fx.env)
        run("commit", "-m", "chore: ignore logs", cwd=probe, env=self.fx.env)
        (probe / "trace.log").write_text("x\n", encoding="utf-8")

        before = run("rev-parse", "HEAD", cwd=sub, env=self.fx.env).stdout.strip()
        for paths, expected in ((["subs/lib", "subs/lib/sub.txt"], "inside submodule"),
                                (["subs/lib", "trace.log"], "ignored")):
            with self.assertRaises(gitops.GitOpsError) as ctx:
                gitops.commit(".", paths, "feat(ui): 子模块内的改动", str(probe))
            self.assertIn(expected, str(ctx.exception), paths)
            # The refusal came before the first write: the submodule HEAD did not move...
            self.assertEqual(run("rev-parse", "HEAD", cwd=sub, env=self.fx.env).stdout.strip(),
                             before, paths)
            self.assertIn("M", run("status", "--porcelain", cwd=sub, env=self.fx.env).stdout)
        # ...and the parent index stayed empty, so nothing half-staged is left behind either.
        self.assertEqual(run("diff", "--cached", "--name-only", cwd=probe,
                             env=self.fx.env).stdout.strip(), "")

    def test_gitlink_header_names_one_submodule_and_counts_many(self):
        """指针消息：单个用名字，多个只报数量，不能出现「个子模块 子模块指针」。"""
        self.assertEqual(gitops._gitlink_header(["subs/lib"]),
                         "chore(submodule): 更新 lib 子模块指针")
        self.assertEqual(gitops._gitlink_header(["subs/a", "subs/b"]),
                         "chore(submodule): 更新 2 个子模块指针")

    def test_commit_refuses_a_missing_path_before_writing_into_a_submodule(self):
        """选择里带不存在的路径时同样要先拒绝：不能先落一个父仓库不记录的子模块提交。"""
        probe = self.fx._clone(self.fx.origin, "two-step-missing")
        run("submodule", "update", "--init", "--recursive", cwd=probe, env=self.fx.env)
        sub = probe / "subs/lib"
        run("checkout", "-B", "main", cwd=sub, env=self.fx.env)
        self.fx.write(sub, "sub.txt", "missing path\n")
        before = run("rev-parse", "HEAD", cwd=sub, env=self.fx.env).stdout.strip()
        with self.assertRaises(gitops.GitOpsError) as ctx:
            gitops.commit(".", ["subs/lib", "nope.txt"], "feat(ui): 子模块内的改动", str(probe))
        self.assertIn("not present in work tree", str(ctx.exception))
        self.assertEqual(run("rev-parse", "HEAD", cwd=sub, env=self.fx.env).stdout.strip(), before)

    def test_auto_commit_uses_the_header_for_a_pointer_only_gitlink(self):
        """指针已提交过时 generate 无 diff 可描述：直接用指针消息，不调模型、不报错。"""
        probe = self.fx._clone(self.fx.origin, "two-step-auto")
        run("submodule", "update", "--init", "--recursive", cwd=probe, env=self.fx.env)
        sub = probe / "subs/lib"
        run("checkout", "-B", "main", cwd=sub, env=self.fx.env)
        self.fx.write(sub, "sub.txt", "auto pointer\n")
        run("commit", "-am", "feat(ui): 子模块内已提交", cwd=sub, env=self.fx.env)
        llm = FakeLlm()
        result = gitops.auto_commit(".", ["subs/lib"], "", str(probe), llm)
        self.assertEqual(result["header"], "chore(submodule): 更新 lib 子模块指针", result)
        self.assertEqual(llm.prompt, "", "指针提交不该再问模型")

    def test_commit_records_a_moved_submodule_gitlink(self):
        """子模块自己提交后，父仓库仍要能提交这条 gitlink（跳过逻辑不能连它一起丢）。"""
        probe = self.fx._clone(self.fx.origin, "gitlink-probe")
        run("submodule", "update", "--init", "--recursive", cwd=probe, env=self.fx.env)
        sub = probe / "subs/lib"
        self.fx.write(sub, "sub.txt", "moved\n")
        run("commit", "-am", "feat: 子模块内提交", cwd=sub, env=self.fx.env)
        result = gitops.commit(".", ["subs/lib"], "feat: 更新子模块指针", str(probe))
        self.assertEqual(result["files"], ["subs/lib"], result)
        self.assertNotIn("submodules", result, result)
        landed = run("show", "--name-status", "--format=", "HEAD", cwd=probe, env=self.fx.env).stdout
        self.assertIn("M\tsubs/lib", landed)

    def test_commit_accepts_a_directory_pathspec_with_a_trailing_slash(self):
        """``dir/``（git 自己的写法）与 ``dir`` 等价：整目录提交两种写法都要能过。"""
        for spelling, name in (("spell-a", "spell-a"), ("spell-b/", "spell-b")):
            self.fx.write(self.fx.work, f"{name}/inner/c.txt", "c\n")
            result = gitops.commit(".", [spelling], "feat: 新增 " + name + " 目录",
                                   str(self.fx.work))
            self.assertEqual(result["files"], [f"{name}/inner/c.txt"], spelling)

    def test_pull_advances_detached_submodule_to_its_gitlink(self):
        """detached 的子模块仍跟父级 gitlink 前进：修复不能削弱原来的建树语义。"""
        consumer = self.fx._clone(self.fx.origin, "consumer-detached")
        run("submodule", "update", "--init", "--recursive", cwd=consumer, env=self.fx.env)
        lib = consumer / "subs/lib"
        before = run("rev-parse", "HEAD", cwd=lib, env=self.fx.env).stdout.strip()

        sub = self.fx.sub_work
        self.fx.write(sub, "next.txt", "n\n")
        run("add", "next.txt", cwd=sub, env=self.fx.env)
        run("commit", "-m", "feat: 子模块新提交", cwd=sub, env=self.fx.env)
        run("push", "origin", "HEAD", cwd=sub, env=self.fx.env)
        target = run("rev-parse", "HEAD", cwd=sub, env=self.fx.env).stdout.strip()

        work_lib = self.fx.work / "subs/lib"
        run("fetch", "origin", cwd=work_lib, env=self.fx.env)
        run("checkout", target, cwd=work_lib, env=self.fx.env)
        run("add", "subs/lib", cwd=self.fx.work, env=self.fx.env)
        run("commit", "-m", "chore: 提升子模块指针", cwd=self.fx.work, env=self.fx.env)
        run("push", "origin", "HEAD", cwd=self.fx.work, env=self.fx.env)

        result = gitops.pull(".", str(consumer))
        self.assertNotEqual(before, target)
        self.assertEqual(result["submodules"]["needs_attention"], [], result)
        self.assertEqual(run("rev-parse", "HEAD", cwd=lib,
                             env=self.fx.env).stdout.strip(), target)
        self.assertEqual(run("symbolic-ref", "-q", "--short", "HEAD", cwd=lib,
                             env=self.fx.env, check=False).returncode, 1)  # 仍然 detached

    def test_pull_ff_and_diverged(self):
        consumer = self.fx._clone(self.fx.origin, "consumer")
        self.fx.write(self.fx.work, "c.txt", "c\n")
        gitops.commit(".", ["c.txt"], "feat: 增加 c 文件", str(self.fx.work))
        gitops.push(".", str(self.fx.work))
        pulled = gitops.pull(".", str(consumer))
        self.assertGreaterEqual(pulled["pulled"], 1, pulled)
        self.assertNotEqual(pulled["old"], pulled["new"])
        self.assertEqual(pulled["behind"], 0)
        self.assertEqual(pulled["submodules"]["count"], 1)
        self.assertEqual(pulled["submodules"]["needs_attention"], [])

        # diverge: local commit on consumer, remote commit on work
        self.fx.write(consumer, "local.txt", "l\n")
        gitops.commit(".", ["local.txt"], "feat: 消费端本地提交", str(consumer))
        self.fx.write(self.fx.work, "remote.txt", "r\n")
        gitops.commit(".", ["remote.txt"], "feat: 远端提交", str(self.fx.work))
        gitops.push(".", str(self.fx.work))
        with self.assertRaises(gitops.GitOpsError) as ctx:
            gitops.pull(".", str(consumer))
        self.assertIn("diverged", str(ctx.exception))
        self.assertEqual(run("status", "--short", cwd=consumer,
                             env=self.fx.env).returncode, 0)

    def test_pull_up_to_date_still_syncs_submodules(self):
        self.fx.write(self.fx.work, "u.txt", "u\n")
        gitops.commit(".", ["u.txt"], "feat: 增加 u 文件", str(self.fx.work))
        gitops.push(".", str(self.fx.work))
        result = gitops.pull(".", str(self.fx.work))
        self.assertEqual(result["pulled"], 0)
        self.assertIsNotNone(result["submodules"], result)
        self.assertEqual(result["submodules"]["needs_attention"], [])

    def test_traced_collects_the_pull_commands_and_stops_at_the_scope(self):
        """日志抽屉的数据源：trace 内每个 git 调用一条，出了作用域一条都不再记。

        不管父仓库是否落后，pull 都会 sync + init 子模块，所以这里不需要制造一次真实的
        fast-forward —— 更不需要往共享的 origin 推提交（那会把 fixture 推离其他用例）。
        """
        consumer = self.fx._clone(self.fx.origin, "trace-fresh")  # 子模块尚未 clone
        with gitops.traced() as log:
            pulled = gitops.pull(".", str(consumer))
        commands = [entry["cmd"] for entry in log]
        self.assertTrue(commands, "pull 必须留下调用记录")
        self.assertIn("git fetch --prune --tags -- origin", commands)
        self.assertTrue(any(c.startswith("git submodule sync") for c in commands), commands)
        self.assertTrue(any(c.startswith("git submodule update --init") for c in commands),
                        commands)
        self.assertTrue(all(entry.get("code") == 0 for entry in log), log)
        self.assertTrue(all("ms" in entry for entry in log), log)
        self.assertEqual(pulled["behind"], 0, pulled)

        seen = len(log)
        gitops.status(".", str(consumer))
        self.assertEqual(len(log), seen, "作用域关闭后不能再记录")

    def test_traced_keeps_the_failing_command_of_a_refused_pull(self):
        """失败的那一次也要留下证据：diverged 的 pull 必须能说出它跑过什么。

        Divergence is built in a private bare repo, never in the shared fixture: a local
        commit there would leave ``self.fx.work`` behind its origin and break every later
        test that pushes from it.
        """
        bare = self.fx._bare("trace-diverged.git")
        seed = self.fx._clone(bare, "trace-seed")
        self.fx.write(seed, "seed.txt", "s\n")
        run("add", "seed.txt", cwd=seed, env=self.fx.env)
        run("commit", "-m", "feat: 初提交", cwd=seed, env=self.fx.env)
        run("push", "origin", "HEAD", cwd=seed, env=self.fx.env)

        consumer = self.fx._clone(bare, "trace-behind")
        self.fx.write(consumer, "local.txt", "l\n")
        run("add", "local.txt", cwd=consumer, env=self.fx.env)
        run("commit", "-m", "feat: 本地提交", cwd=consumer, env=self.fx.env)
        self.fx.write(seed, "remote.txt", "r\n")
        run("add", "remote.txt", cwd=seed, env=self.fx.env)
        run("commit", "-m", "feat: 远端提交", cwd=seed, env=self.fx.env)
        run("push", "origin", "HEAD", cwd=seed, env=self.fx.env)

        with gitops.traced() as log:
            with self.assertRaises(gitops.GitOpsError) as ctx:
                gitops.pull(".", str(consumer))
        self.assertIn("diverged", str(ctx.exception))
        self.assertTrue(any(entry.get("cmd") == "git fetch --prune --tags -- origin"
                            for entry in log), log)

    def test_trace_ring_keeps_the_newest_calls_and_counts_the_dropped_ones(self):
        """满上限时丢最旧的，而不是丢最后失败的几条；丢弃数量记在首条标记上。"""
        with gitops.traced() as log:
            for i in range(gitops.TRACE_LIMIT + 3):
                gitops._record(["rev-parse", str(i)], str(self.fx.work), time.monotonic())
        self.assertEqual(len(log), gitops.TRACE_LIMIT + 1, "标记 + 上限")
        self.assertEqual(log[0]["truncated"], 3, log[0])
        self.assertEqual(log[1]["cmd"], "git rev-parse 3")
        self.assertEqual(log[-1]["cmd"], f"git rev-parse {gitops.TRACE_LIMIT + 2}")
        self.assertNotIn("ms", log[0], "标记条目不能伪装成一次真实调用")

    def test_muted_suspends_the_trace_for_discovery(self):
        """scan 之类的探测调用不该混进本次变更的日志。"""
        with gitops.traced() as log:
            gitops._run(["rev-parse", "--show-toplevel"], cwd=str(self.fx.work))
            with gitops._muted():
                gitops._run(["rev-parse", "--show-toplevel"], cwd=str(self.fx.work))
            gitops._run(["rev-parse", "--show-toplevel"], cwd=str(self.fx.work))
        self.assertEqual(len(log), 2, log)

    def test_tool_envelope_never_carries_the_trace_even_inside_a_scope(self):
        """agent 工具走 envelope：同一线程开着 trace，工具 JSON 里也不能出现 log。"""
        with gitops.traced() as log:
            text = gitops.envelope(gitops.status, ".", str(self.fx.work))
        self.assertTrue(log, "scope 里应当有记录")
        answer = json.loads(text)
        self.assertTrue(answer.get("ok"), answer)
        self.assertNotIn("log", answer, answer)
        self.assertNotIn("log", answer.get("data") or {})

    def test_trace_never_ships_a_credentialed_remote_url(self):
        """`git config --list` 会把带凭据的 remote URL 原样打出来：日志不能带出去。"""
        repo = self.fx.root / "cred-repo"
        repo.mkdir()
        run("init", "-q", str(repo), env=self.fx.env)
        run("-C", str(repo), "remote", "add", "origin",
            "https://deploy:supersecret1234@127.0.0.1:1/x.git", env=self.fx.env)

        with gitops.traced() as log:
            gitops._remote_for(str(repo), "main")

        self.assertNotIn("supersecret1234", json.dumps(log, ensure_ascii=False))
        config_entry = next(e for e in log if e["cmd"].startswith("git config"))
        self.assertNotIn("out", config_entry, "config --list 的正文不进日志")
        self.assertEqual(config_entry["code"], 0)

    def test_trace_never_ships_a_url_valued_push_remote_in_argv(self):
        """pushRemote 填 URL 时命令行走 argv 泄漏凭据 —— cmd 也必须脱敏。"""
        repo = self.fx.root / "argv-repo"
        repo.mkdir()
        run("init", "-q", "-b", "main", str(repo), env=self.fx.env)
        run("-C", str(repo), "config", "branch.main.pushRemote",
            "https://deploy:supersecret1234@127.0.0.1:1/x.git", env=self.fx.env)
        self.fx.write(repo, "a.txt", "a\n")
        run("add", "a.txt", cwd=repo, env=self.fx.env)
        run("commit", "-qm", "feat: seed", cwd=repo, env=self.fx.env)

        with gitops.traced() as log:
            with self.assertRaises(gitops.GitOpsError):
                gitops.push(".", str(repo))

        self.assertNotIn("supersecret1234", json.dumps(log, ensure_ascii=False))
        self.assertTrue(any(e["cmd"].startswith("git push") for e in log), log)

    def test_url_redaction_stays_linear_on_a_long_scheme_run(self):
        """URL 模式不能在一次调用上二次回溯：脱敏跑的是未截断的输出。"""
        for text in [("aa.bb-" * 17000)[:100000],
                     "https://" + ":" * 100000,
                     "a://" + "x" * 600 + ":" + "y" * 600 + "/" * 1]:
            started = time.monotonic()
            _, hits = gitops._redact(text)
            spent = time.monotonic() - started
            self.assertEqual(hits, 0, text[:20])
            self.assertLess(spent, 1.0, f"{text[:12]!r} 100KB 花了 {spent:.2f}s，模式又变回二次回溯")

    def test_redaction_matrix_covers_the_credential_shapes_git_can_print(self):
        """掩码矩阵：git 能从配置/报错里打印出的凭据形态都要盖住，普通 URL 不能误伤。"""
        secret = "zzzzsecret1234"
        for text in [
            f"remote.origin.url=https://deploy:{secret}@host/x.git",   # user:pass@
            f"https://deploy:sec:{secret}@host/x.git",                 # 口令里带冒号
            f"https://u:p@{secret}@host/x.git",                        # 口令里带 @
            "https://" + "z" * 32 + "@host/x.git",                     # 裸 token 当用户名
            "https://host/p?private_token=" + "z" * 20,                # 显式键
            "https://host/p?x_secret=" + "z" * 20,                     # 只有键前缀能盖住
            f"failed to push some refs to 'https://u:{secret}@h/x.git'",
        ]:
            out, hits = gitops._redact(text)
            self.assertTrue(hits, text)
            self.assertNotIn(secret, out, text)
        for text in ["ssh://git@github.com/a/b.git", "git@github.com:a/b.git",
                     "https://github.com/a/b.git", "http://host:8080/p",
                     "https://example.com/avatar@2x.png",
                     '{"url":"http://localhost:3000","email":"me@x.com"}']:
            self.assertEqual(gitops._redact(text), (text, 0), text)

    def test_redaction_covers_pem_headers_and_connection_strings(self):
        """补上的形态：PEM 私钥、Authorization 头、复合键赋值、连接串短口令；代码引用不动。"""
        shapes = {
            "pem": "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAx\n-----END RSA PRIVATE KEY-----",
            "pem-cut": "-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAABG5vbmU",
            "bearer": "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.abc.def",
            "aws": 'aws_secret_access_key = "wJalrXUtnFEMI/K7MDENG"',
            "dsn": "Server=db;Password=S3cretPass!;User=admin",
        }
        leaked = {"pem": "MIIEowIBAAKCAQEAx", "pem-cut": "b3BlbnNzaC1rZXktdjE",
                  "bearer": "eyJhbGciOiJIUzI1NiJ9", "aws": "wJalrXUtnFEMI", "dsn": "S3cretPass!"}
        for name, text in shapes.items():
            out, hits = gitops._redact(text)
            self.assertTrue(hits, name)
            self.assertNotIn(leaked[name], out, name)
        for text in ["const token = getToken()", 'password: ""', "tokens: Map<string, number>"]:
            self.assertEqual(gitops._redact(text), (text, 0), text)

    def test_envelope_and_failure_redact_an_error_quoting_git(self):
        """git 报错原文里的凭据 URL 不能从工具 envelope 或 _failure 漏出去。"""
        raw = "fatal: unable to access 'https://deploy:supersecret1234@127.0.0.1/x.git/'"
        answer = json.loads(gitops.envelope(
            lambda: (_ for _ in ()).throw(gitops.GitOpsError(raw))))
        self.assertFalse(answer["ok"])
        self.assertNotIn("supersecret1234", answer["error"])
        proc = subprocess.CompletedProcess(["git", "fetch"], 128, "", raw)
        self.assertNotIn("supersecret1234", gitops._failure(proc, "git fetch failed"))

    def test_scan_cache_is_bounded(self):
        """roots 是调用方可控的键：扫描缓存必须在 SCAN_CACHE_MAX 封顶。"""
        gitops._SCAN_CACHE.clear()
        try:
            for index in range(gitops.SCAN_CACHE_MAX + 6):
                gitops._scan_cached([f"/nonexistent-gitops-probe/{index}"], 6)
            self.assertLessEqual(len(gitops._SCAN_CACHE), gitops.SCAN_CACHE_MAX)
        finally:
            gitops._SCAN_CACHE.clear()

    def test_scope_helpers_match_in_scope(self):
        """索引版包含判断必须与 _in_scope 对每个输入给出同一答案。"""
        known_paths = ["subs/lib", "subs/lib/a.txt", "a.txt", "dir/x"]
        for paths in (["subs/lib", "a.txt"], ["subs/lib/"], ["dir/x", "dir/y"], []):
            scope = gitops._scope_index(paths)
            for probe in ("subs/lib", "subs/lib/", "subs/lib/a.txt", "subs/libx",
                          "a.txt", "dir", "dir/x", "dir/y/z", ""):
                self.assertEqual(gitops._in_any_scope(probe, scope),
                                 gitops._in_scope(probe, paths), (paths, probe))
        known = gitops._known_index(known_paths)
        for probe in ("subs/lib", "subs/lib/", "subs/lib/a.txt", "subs/libx", "a.txt",
                      "dir", "dir/x", "dir/x/y", ""):
            expected = any(gitops._in_scope(k, [probe]) for k in known_paths)
            self.assertEqual(gitops._known_covers(known, probe), expected, probe)

    def test_pull_keeps_submodule_on_its_branch(self):
        """父仓库 pull 不能把在分支上的子模块 reset 到 gitlink：那会 detach 并藏掉它的提交。"""
        consumer = self.fx._clone(self.fx.origin, "consumer-branch")
        run("submodule", "update", "--init", "--recursive", cwd=consumer, env=self.fx.env)
        lib = consumer / "subs/lib"
        run("checkout", "-B", "main", cwd=lib, env=self.fx.env)
        self.fx.write(lib, "wip.txt", "w\n")
        run("add", "wip.txt", cwd=lib, env=self.fx.env)
        run("commit", "-m", "feat: 子模块本地提交", cwd=lib, env=self.fx.env)
        local = run("rev-parse", "HEAD", cwd=lib, env=self.fx.env).stdout.strip()

        self.fx.write(self.fx.work, "after.txt", "a\n")
        gitops.commit(".", ["after.txt"], "feat: 父仓库提交", str(self.fx.work))
        gitops.push(".", str(self.fx.work))
        result = gitops.pull(".", str(consumer))

        self.assertGreaterEqual(result["pulled"], 1, result)
        self.assertEqual(run("symbolic-ref", "--short", "HEAD", cwd=lib,
                             env=self.fx.env).stdout.strip(), "main")
        self.assertEqual(run("rev-parse", "HEAD", cwd=lib,
                             env=self.fx.env).stdout.strip(), local)
        self.assertIn("subs/lib", result["submodules"]["on_branch"], result)

    def test_commit_info_accepts_a_deleted_directory(self):
        """被删目录（未暂存）也要能生成信息：commit 一直收它，check_paths 不能先拒。"""
        work = str(self.fx.work)
        self.fx.write(self.fx.work, "info-del/a.txt", "a\n")
        self.fx.write(self.fx.work, "info-del/b.txt", "b\n")
        gitops.commit(".", ["info-del"], "feat: 增加 info-del 目录", work)
        shutil.rmtree(self.fx.work / "info-del")
        info = gitops.commit_info(".", ["info-del"], work, FakeLlm())
        self.assertTrue(info["header"])
        # Land the deletion: leaving the fixture dirty would leak into later tests.
        gitops.commit(".", ["info-del"], "chore: 删除 info-del 目录", work)

    def test_commit_info_works_before_the_first_commit(self):
        """Unborn HEAD（新 init 的仓库）也要能生成首次提交的信息：git log 失败即空历史。"""
        root = Path(tempfile.mkdtemp(prefix="gitops-unborn-"))
        try:
            env = self.fx.env
            repo = root / "fresh"
            run("init", "-b", "main", str(repo), env=env)
            (repo / "a.txt").write_text("hello\n", encoding="utf-8")
            run("add", "a.txt", cwd=repo, env=env)
            info = gitops.commit_info(".", ["a.txt"], str(repo), FakeLlm())
            self.assertTrue(info["header"], info)
            landed = gitops.auto_commit(".", ["a.txt"], "", str(repo), FakeLlm())
            self.assertTrue(landed["sha"], landed)
            self.assertEqual(run("log", "-1", "--format=%s", cwd=repo, env=env).stdout.strip(),
                             "fix(core): 修正空引用")
        finally:
            shutil.rmtree(root, ignore_errors=True)

    def test_file_diff_shows_a_staged_file_without_head(self):
        """没有 HEAD 时 `git diff HEAD` 会失败：退回索引对比，已暂存文件仍有正文。"""
        root = Path(tempfile.mkdtemp(prefix="gitops-nodiff-"))
        try:
            env = self.fx.env
            repo = root / "fresh"
            run("init", "-b", "main", str(repo), env=env)
            (repo / "a.txt").write_text("hello\n", encoding="utf-8")
            run("add", "a.txt", cwd=repo, env=env)
            top = gitops.toplevel(str(repo))
            text, truncated = gitops.file_diff(top, "a.txt")
            self.assertIn("+hello", text, text)
            self.assertFalse(truncated)
        finally:
            shutil.rmtree(root, ignore_errors=True)

    def test_discard_deletes_a_staged_new_file(self):
        """只 add 过、还没提交的新文件：HEAD 没有它可还原，放弃就取消暂存并把文件删掉。"""
        work = str(self.fx.work)
        name = "gone-new.txt"
        self.fx.write(self.fx.work, name, "brand new\n")
        run("add", name, cwd=self.fx.work, env=self.fx.env)
        result = gitops.discard(".", [name], work)
        self.assertEqual(result["discarded"], [name], result)
        self.assertEqual(result["skipped"], [], result)
        self.assertEqual(result["still_dirty"], [], result)
        self.assertFalse((self.fx.work / name).exists())
        self.assertEqual(run("status", "--porcelain", "--", name, cwd=self.fx.work,
                             env=self.fx.env).stdout.strip(), "")

    def test_discard_restores_a_staged_deletion_recreated_at_the_same_path(self):
        repo = self.fx.root / "recreated-file"
        run("init", "-b", "main", str(repo), env=self.fx.env)
        self.fx._initial_commit(repo, "a.txt")
        run("rm", "a.txt", cwd=repo, env=self.fx.env)
        self.fx.write(repo, "a.txt", "new contents\n")
        result = gitops.discard(".", ["a.txt"], str(repo))
        self.assertEqual(result["discarded"], ["a.txt"])
        self.assertEqual((repo / "a.txt").read_text(), "hello\n")
        self.assertEqual(gitops._dirty(str(repo)), [])

    def test_discard_unborn_head_and_index_lock(self):
        """取消暂存失败时不能继续删文件。首个提交前只撤销选中的文件。"""
        repo = self.fx.root / "discard-unborn"
        run("init", "-b", "main", str(repo), env=self.fx.env)
        for path in ("a.txt", "b.txt"):
            self.fx.write(repo, path, "hello\n")
        run("add", ".", cwd=repo, env=self.fx.env)
        lock = repo / ".git" / "index.lock"
        lock.touch()
        with self.assertRaises(gitops.GitOpsError):
            gitops.discard(".", ["a.txt"], str(repo))
        self.assertTrue((repo / "a.txt").is_file())
        lock.unlink()
        result = gitops.discard(".", ["a.txt"], str(repo))
        self.assertEqual(result["discarded"], ["a.txt"])
        self.assertFalse((repo / "a.txt").exists())
        self.assertEqual(gitops._staged_paths(str(repo)), ["b.txt"])

    def test_discard_skips_an_untracked_nested_repository_directory(self):
        """Git 不展开的嵌套仓库未逐个选中文件，保留其历史和被忽略文件。"""
        repo = self.fx.root / "nested-probe"
        run("init", "-b", "main", str(repo), env=self.fx.env)
        nested = repo / "outer" / "nested"
        run("init", "-b", "main", str(nested), env=self.fx.env)
        self.fx._initial_commit(nested, "x.txt")
        self.fx.write(nested, ".gitignore", "*.log\n")
        self.fx.write(nested, "kept.log", "keep\n")
        self.fx.write(repo, "outer/temp.txt", "discard\n")
        result = gitops.discard(".", ["outer"], str(repo))
        self.assertEqual(result["skipped"], ["outer/nested/"], result)
        self.assertEqual(result["discarded"], ["outer/temp.txt"], result)
        self.assertEqual(result["still_dirty"], [], result)
        self.assertFalse((repo / "outer" / "temp.txt").exists())
        self.assertTrue((nested / ".git" / "HEAD").is_file())
        self.assertEqual((nested / "kept.log").read_text(), "keep\n")

    def test_untracked_file_operations_never_follow_a_replaced_parent(self):
        """父目录在读完 status 后变成链接，不得读取或删除它指向的内容。"""
        repo = self.fx.root / "link-probe"
        repo.mkdir()
        destination = self.fx.root / "link-target"
        self.fx.write(destination, "keep.txt", "outside\n")
        link = repo / "link"
        if os.name == "nt":
            import _winapi
            _winapi.CreateJunction(str(destination), str(link))
        else:
            link.symlink_to(destination, target_is_directory=True)
        try:
            name = "link/keep.txt"
            self.assertEqual(gitops.file_diff(str(repo), name, untracked=True), ("", False))
            self.assertEqual(gitops._remove_new_files(str(repo), [name]), [name])
            self.assertEqual((destination / "keep.txt").read_text(), "outside\n")
        finally:
            link.rmdir() if os.name == "nt" else link.unlink()

    def test_discard_undoes_a_staged_rename(self):
        """选中改名行放弃：目标删掉、源恢复，整体回到 HEAD——只动目标会留下 ``D 源``。"""
        work = str(self.fx.work)
        self.fx.write(self.fx.work, "ren-src.txt", "keep me\n")
        gitops.commit(".", ["ren-src.txt"], "feat: 增加改名源文件", work)
        run("mv", "ren-src.txt", "ren-dst.txt", cwd=self.fx.work, env=self.fx.env)
        result = gitops.discard(".", ["ren-dst.txt"], work)
        self.assertEqual(sorted(result["discarded"]), ["ren-dst.txt", "ren-src.txt"], result)
        self.assertEqual(result["still_dirty"], [], result)
        self.assertTrue((self.fx.work / "ren-src.txt").exists())
        self.assertFalse((self.fx.work / "ren-dst.txt").exists())
        self.assertEqual(run("status", "--porcelain", "--", "ren-src.txt", "ren-dst.txt",
                             cwd=self.fx.work, env=self.fx.env).stdout.strip(), "")

    def test_discard_accepts_a_directory_path(self):
        """目录路径要展开成它下面的每个文件：#1 之前只比整条路径，目录变成静默空操作。"""
        work = str(self.fx.work)
        base = self.fx.work / "discard-dir"
        self.fx.write(self.fx.work, "discard-dir/tracked.txt", "v1\n")
        self.fx.write(self.fx.work, "discard-dir/gone.txt", "bye\n")
        gitops.commit(".", ["discard-dir/tracked.txt", "discard-dir/gone.txt"],
                      "feat: 增加 discard 目录", work)
        try:
            self.fx.write(self.fx.work, "discard-dir/tracked.txt", "v2\n")
            os.remove(base / "gone.txt")
            self.fx.write(self.fx.work, "discard-dir/fresh.txt", "new\n")
            self.fx.write(self.fx.work, "discard-dir/staged-new.txt", "staged\n")
            run("add", "discard-dir/staged-new.txt", cwd=self.fx.work, env=self.fx.env)
            result = gitops.discard(".", ["discard-dir"], work)
            self.assertEqual(sorted(result["discarded"]),
                             ["discard-dir/fresh.txt", "discard-dir/gone.txt",
                              "discard-dir/staged-new.txt", "discard-dir/tracked.txt"], result)
            self.assertEqual(result["skipped"], [], result)
            self.assertEqual(result["still_dirty"], [], result)
            self.assertEqual((base / "tracked.txt").read_text(encoding="utf-8"), "v1\n")
            self.assertEqual((base / "gone.txt").read_text(encoding="utf-8"), "bye\n")
            # New files under a selected directory go with the tracked work.
            self.assertFalse((base / "fresh.txt").exists())
            self.assertFalse((base / "staged-new.txt").exists())
            self.assertEqual(run("status", "--porcelain", "--", "discard-dir", cwd=self.fx.work,
                                 env=self.fx.env).stdout.strip(), "")
            # A trailing slash is the same selection.
            self.fx.write(self.fx.work, "discard-dir/tracked.txt", "v3\n")
            result = gitops.discard(".", ["discard-dir/"], work)
            self.assertEqual(result["discarded"], ["discard-dir/tracked.txt"], result)
            self.assertEqual((base / "tracked.txt").read_text(encoding="utf-8"), "v1\n")
        finally:
            shutil.rmtree(base, ignore_errors=True)

    def test_discard_deletes_new_files_and_prunes_their_empty_directory(self):
        """目录里全是新文件：删掉后留下的空目录一起清掉；被忽略的文件不列不删。"""
        work = str(self.fx.work)
        self.fx.write(self.fx.work, ".gitignore", "kept.log\n")
        try:
            self.fx.write(self.fx.work, "only-new/a.txt", "a\n")
            self.fx.write(self.fx.work, "only-new/deep/b.txt", "b\n")
            self.fx.write(self.fx.work, "only-new/kept.log", "ignored\n")
            result = gitops.discard(".", ["only-new"], work)
            self.assertEqual(sorted(result["discarded"]),
                             ["only-new/a.txt", "only-new/deep/b.txt"], result)
            self.assertEqual(result["skipped"], [], result)
            self.assertTrue((self.fx.work / "only-new" / "kept.log").exists())
            self.assertFalse((self.fx.work / "only-new" / "a.txt").exists())
            self.assertFalse((self.fx.work / "only-new" / "deep").exists())
        finally:
            os.remove(self.fx.work / ".gitignore")
            shutil.rmtree(self.fx.work / "only-new", ignore_errors=True)

    def test_pull_rebase_replays_local_commits_when_diverged(self):
        """mode='rebase' 才是 diverge 的出口：ff 拒绝，rebase 把本地提交重放到上游之上。"""
        origin = self.fx._bare("rebase-origin.git")
        one = self.fx._clone(origin, "rebase-one")
        self.fx.write(one, "seed.txt", "s\n")
        run("add", "seed.txt", cwd=one, env=self.fx.env)
        run("commit", "-m", "feat: seed", cwd=one, env=self.fx.env)
        run("push", "-u", "origin", "main", cwd=one, env=self.fx.env)
        two = self.fx._clone(origin, "rebase-two")
        self.fx.write(one, "remote.txt", "r\n")
        run("add", "remote.txt", cwd=one, env=self.fx.env)
        run("commit", "-m", "feat: remote", cwd=one, env=self.fx.env)
        run("push", cwd=one, env=self.fx.env)
        self.fx.write(two, "local.txt", "l\n")
        gitops.commit(".", ["local.txt"], "feat: 本地提交", str(two))
        with self.assertRaises(gitops.GitOpsError) as ctx:
            gitops.pull(".", str(two))
        self.assertIn("mode='rebase'", str(ctx.exception))
        result = gitops.pull(".", str(two), "rebase")
        self.assertEqual(result["pulled"], 1, result)
        self.assertEqual(result["behind"], 0, result)
        self.assertEqual(result["ahead"], 1, result)  # 重放的本地提交，push 前领先 1
        subjects = run("log", "--format=%s", "-5", cwd=two, env=self.fx.env).stdout
        self.assertIn("feat: 本地提交", subjects)
        self.assertIn("feat: remote", subjects)
        self.assertTrue((two / "local.txt").exists())

    def test_scan_reports_a_work_tree_it_cannot_read(self):
        """读不了的仓库也要在列表里带 error 报出，不能静默消失。"""
        root = Path(tempfile.mkdtemp(prefix="gitops-broken-"))
        try:
            broken = root / "broken"
            broken.mkdir()
            (broken / ".git").write_text("gitdir: /nonexistent/place\n", encoding="utf-8")
            listing = gitops.scan([str(root)], 3, True)
            entry = next((r for r in listing["repos"] if r["path"].endswith("/broken")), None)
            self.assertIsNotNone(entry, listing)
            self.assertIn("error", entry or {})
        finally:
            shutil.rmtree(root, ignore_errors=True)

    def test_commit_info_redacts_secrets(self):
        self.fx.write(self.fx.work, "secret.txt", "token = ghp_" + "a" * 30 + "\n")
        llm = FakeLlm()
        info = gitops.commit_info(".", ["secret.txt"], str(self.fx.work), llm)
        self.assertNotIn("ghp_" + "a" * 10, llm.prompt)
        self.assertIn("REDACTED", llm.prompt)
        self.assertEqual(info["header"].split("(")[0].split(":")[0], "fix")
        self.assertIsNone(gitops.validate_message(info["message"]))
        os.remove(self.fx.work / "secret.txt")

    def test_auto_commit_without_message(self):
        self.fx.write(self.fx.work, "auto.txt", "auto\n")
        result = gitops.auto_commit(".", ["auto.txt"], "", str(self.fx.work), FakeLlm())
        self.assertTrue(result["sha"])
        header = run("log", "-1", "--format=%s", cwd=self.fx.work).stdout.strip()
        self.assertTrue(header.startswith("fix(core):"), header)

    def test_register_contract(self):
        plugin = load_plugin()
        calls = {}
        work = str(self.fx.work)

        class FakeCtx:
            llm = FakeLlm()

            def session_cwd(self):
                return work

            def register_tool(self, **kwargs):
                calls[kwargs["name"]] = kwargs

        plugin.register(FakeCtx())
        self.assertEqual(sorted(calls), sorted([
            "git_repos", "git_status", "git_diff", "git_log", "git_commit_info",
            "git_commit", "git_push", "git_pull", "git_operation", "git_discard"]))
        for name, kwargs in calls.items():
            self.assertEqual(kwargs["schema"]["name"], name)
            self.assertEqual(kwargs["toolset"], "git-ops")
            self.assertTrue(callable(kwargs["handler"]))
        import json
        payload = json.loads(calls["git_status"]["handler"]({"repo": "."}))
        self.assertTrue(payload["ok"], payload)
        self.assertEqual(payload["data"]["branch"], "main")
        resources = json.loads(calls["git_repos"]["handler"]({}))
        self.assertTrue(resources["ok"], resources)
        self.assertGreaterEqual(resources["data"]["count"], 1)
        for tool, args in (("git_repos", {"depth": "bad"}), ("git_log", {"limit": "bad"}),
                           ("git_pull", {"roots": []}), ("git_pull", {"roots": ["."], "depth": "bad"})):
            refusal = json.loads(calls[tool]["handler"](args))
            self.assertFalse(refusal["ok"], refusal)
            self.assertTrue(refusal["error"])

    def test_pull_many_ordering_and_status(self):
        out = gitops.pull_many([str(self.fx.root)], str(self.fx.root), "ff", False)
        self.assertEqual(out["scanned"], len(out["results"]))
        self.assertIn(out["status"], {"ok", "partial", "failed"})
        paths = [r["path"].replace("\\", "/") for r in out["results"]]
        sub = next(i for i, p in enumerate(paths) if p.endswith("work/subs/lib"))
        parent = paths.index(next(p for p in paths if p.endswith("/work")))
        self.assertLess(parent, sub, paths)

    def test_push_picks_the_configured_remote(self):
        """首次推送不能写死 origin：只有 upstream 远端时要推它，并报出真实上游。"""
        mirror = self.fx._bare("mirror.git")
        solo = self.fx.root / "solo"
        run("init", "-b", "main", str(solo), env=self.fx.env)
        run("remote", "add", "upstream", str(mirror), cwd=solo, env=self.fx.env)
        (solo / "x.txt").write_text("x\n", encoding="utf-8")
        gitops.commit(".", ["x.txt"], "feat: 增加 x 文件", str(solo))
        pushed = gitops.push(".", str(solo))
        self.assertTrue(pushed["verified"], pushed)
        self.assertEqual(pushed["upstream"], "upstream/main")
        self.assertEqual(run("rev-parse", "--abbrev-ref", "@{u}", cwd=solo,
                             env=self.fx.env).stdout.strip(), "upstream/main")

    def test_push_remote_precedence_in_one_call(self):
        """pushRemote > remote.pushDefault > branch.remote：一次 config 读完，优先级不变。"""
        solo = self.fx.root / "remote-order"
        solo.mkdir()
        run("init", "-b", "main", str(solo), env=self.fx.env)
        run("remote", "add", "origin", str(self.fx._bare("ro-origin.git")), cwd=solo, env=self.fx.env)
        run("remote", "add", "mirror", str(self.fx._bare("ro-mirror.git")), cwd=solo, env=self.fx.env)
        run("config", "remote.pushDefault", "mirror", cwd=solo, env=self.fx.env)
        self.assertEqual(gitops._remote_for(str(solo), "main"), "mirror")
        run("config", "branch.main.pushRemote", "origin", cwd=solo, env=self.fx.env)
        self.assertEqual(gitops._remote_for(str(solo), "main"), "origin")
        run("config", "--unset", "branch.main.pushRemote", cwd=solo, env=self.fx.env)
        run("config", "--unset", "remote.pushDefault", cwd=solo, env=self.fx.env)
        run("config", "branch.main.remote", "mirror", cwd=solo, env=self.fx.env)
        self.assertEqual(gitops._remote_for(str(solo), "main"), "mirror")

    def _remote_fixture(self, name):
        """Two remotes on one branch: github = upstream, origin = remote.pushDefault.

        That is the shape that made a push land on one remote while the pane quoted the other.
        """
        repo = self.fx.root / name
        repo.mkdir()
        run("init", "-b", "main", str(repo), env=self.fx.env)
        github = self.fx._bare(f"{name}-github.git")
        origin = self.fx._bare(f"{name}-origin.git")
        run("remote", "add", "github", str(github), cwd=repo, env=self.fx.env)
        run("remote", "add", "origin", str(origin), cwd=repo, env=self.fx.env)
        (repo / "a.txt").write_text("a\n", encoding="utf-8")
        run("add", "a.txt", cwd=repo, env=self.fx.env)
        run("commit", "-m", "feat: seed", cwd=repo, env=self.fx.env)
        run("push", "-u", "github", "main", cwd=repo, env=self.fx.env)
        run("push", "origin", "main", cwd=repo, env=self.fx.env)
        run("config", "remote.pushDefault", "origin", cwd=repo, env=self.fx.env)
        return repo

    def test_remotes_names_the_push_and_pull_remotes_in_two_git_calls(self):
        """远端下拉的数据：配置读一次 + git remote 一次；push 与 pull 各自解析到哪个远端。"""
        repo = self._remote_fixture("remotes-probe")
        calls = []
        real = gitops._run

        def spy(args, cwd=None, timeout=60):
            calls.append(args[0])
            return real(args, cwd, timeout)

        gitops._run = spy
        try:
            listing = gitops.remotes(".", str(repo))
        finally:
            gitops._run = real
        self.assertEqual(calls, ["config", "remote"], calls)
        self.assertEqual(listing["branch"], "main")
        self.assertEqual(sorted(r["name"] for r in listing["remotes"]), ["github", "origin"])
        self.assertEqual(listing["active"], {"push": "origin", "pull": "github"})
        rows = {r["name"]: r for r in listing["remotes"]}
        self.assertTrue(rows["origin"]["push"])
        self.assertFalse(rows["origin"]["pull"])
        self.assertTrue(rows["github"]["pull"])
        self.assertFalse(rows["github"]["push"])
        self.assertTrue(rows["github"]["url"].endswith("remotes-probe-github.git"), rows["github"])

    def test_set_remote_unifies_push_and_pull_then_push_verifies(self):
        """选一次远端：pushRemote 与 upstream 同时改；之后推送就落在该远端且 verified 为真。"""
        repo = self._remote_fixture("set-remote-probe")
        out = gitops.set_remote(".", "origin", str(repo))
        self.assertEqual(out["remote"], "origin")
        self.assertEqual(out["upstream"], "origin/main")
        self.assertEqual(out["push_remote"], "origin")
        self.assertEqual(run("config", "branch.main.pushRemote", cwd=repo,
                             env=self.fx.env).stdout.strip(), "origin")
        self.assertEqual(run("rev-parse", "--abbrev-ref", "@{u}", cwd=repo,
                             env=self.fx.env).stdout.strip(), "origin/main")
        self.assertEqual(gitops.remotes(".", str(repo))["active"],
                         {"push": "origin", "pull": "origin"})
        self.fx.write(repo, "b.txt", "b\n")
        gitops.commit(".", ["b.txt"], "feat: 增加 b 文件", str(repo))
        pushed = gitops.push(".", str(repo))
        self.assertEqual(pushed["remote"], "origin")
        self.assertTrue(pushed["verified"], pushed)
        self.assertEqual(pushed["ahead_after"], 0)

    def test_push_explicit_remote_lands_there_and_verifies_against_that_remote(self):
        """显式 remote：提交落在该远端并对着它校验；默认梯子选到 pushDefault 时同样如实校验。"""
        repo = self._remote_fixture("push-explicit-probe")
        self.fx.write(repo, "c.txt", "c\n")
        gitops.commit(".", ["c.txt"], "feat: 增加 c 文件", str(repo))
        head = run("rev-parse", "HEAD", cwd=repo, env=self.fx.env).stdout.strip()
        pushed = gitops.push(".", str(repo), "github")
        self.assertEqual(pushed["remote"], "github")
        self.assertTrue(pushed["verified"], pushed)
        self.assertEqual(pushed["ahead_after"], 0)
        self.assertEqual(run("rev-parse", "refs/remotes/github/main", cwd=repo,
                             env=self.fx.env).stdout.strip(), head)
        # 不传 remote：梯子给出 pushDefault=origin，显式推它并按 origin/main 校验（upstream 仍是 github）
        again = gitops.push(".", str(repo))
        self.assertEqual(again["remote"], "origin")
        self.assertTrue(again["verified"], again)
        self.assertEqual(again["upstream"], "github/main")
        self.assertEqual(run("rev-parse", "refs/remotes/origin/main", cwd=repo,
                             env=self.fx.env).stdout.strip(), head)
        with self.assertRaises(gitops.GitOpsError) as ctx:
            gitops.push(".", str(repo), "nowhere")
        self.assertIn("no remote named", str(ctx.exception))

    def test_set_remote_refuses_before_writing_anything(self):
        """未知远端 / 该远端还没有同名分支：都在第一次写之前拒绝，配置原样不动。"""
        repo = self._remote_fixture("set-remote-refuse")
        with self.assertRaises(gitops.GitOpsError) as ctx:
            gitops.set_remote(".", "nowhere", str(repo))
        self.assertIn("no remote named", str(ctx.exception))
        empty = self.fx._bare("set-remote-empty.git")
        run("remote", "add", "empty", str(empty), cwd=repo, env=self.fx.env)
        with self.assertRaises(gitops.GitOpsError) as ctx2:
            gitops.set_remote(".", "empty", str(repo))
        self.assertIn("has no branch", str(ctx2.exception))
        self.assertNotEqual(run("config", "--get", "branch.main.pushRemote", cwd=repo,
                                env=self.fx.env, check=False).returncode, 0)
        self.assertEqual(run("rev-parse", "--abbrev-ref", "@{u}", cwd=repo,
                             env=self.fx.env).stdout.strip(), "github/main")
        self.assertEqual(gitops.remotes(".", str(repo))["active"],
                         {"push": "origin", "pull": "github"})

    def test_pull_with_an_explicit_remote_ffs_that_remote_and_keeps_the_upstream(self):
        """显式 remote 拉取：fetch 该远端并按 <remote>/<branch> 快进，upstream 配置不动。"""
        repo = self._remote_fixture("pull-remote-probe")
        other = self.fx.root / "pull-other-probe"
        run("clone", str(self.fx.root / "pull-remote-probe-origin.git"), str(other), env=self.fx.env)
        (other / "d.txt").write_text("d\n", encoding="utf-8")
        run("add", "d.txt", cwd=other, env=self.fx.env)
        run("commit", "-m", "feat: origin 上的新提交", cwd=other, env=self.fx.env)
        run("push", "origin", "main", cwd=other, env=self.fx.env)
        pulled = gitops.pull(".", str(repo), "ff", False, "origin")
        self.assertEqual(pulled["pulled"], 1, pulled)
        self.assertEqual(pulled["remote"], "origin")
        self.assertEqual(run("rev-parse", "HEAD", cwd=repo, env=self.fx.env).stdout.strip(),
                         run("rev-parse", "main", cwd=other, env=self.fx.env).stdout.strip())
        self.assertEqual(run("rev-parse", "--abbrev-ref", "@{u}", cwd=repo,
                             env=self.fx.env).stdout.strip(), "github/main")
        with self.assertRaises(gitops.GitOpsError) as ctx:
            gitops.pull(".", str(repo), "ff", False, "nowhere")
        self.assertIn("no remote named", str(ctx.exception))

    def test_pull_reports_ahead_behind_against_the_explicit_remote_it_pulled(self):
        """显式 remote 拉取：快进后的 ahead/behind 仍按该 remote 计，而不是未改动的 upstream。"""
        repo = self._remote_fixture("pull-explicit-base")
        other = self.fx.root / "pull-explicit-base-other"
        run("clone", str(self.fx.root / "pull-explicit-base-origin.git"), str(other),
            env=self.fx.env)
        (other / "o.txt").write_text("o\n", encoding="utf-8")
        run("add", "o.txt", cwd=other, env=self.fx.env)
        run("commit", "-m", "feat: origin 上的新提交", cwd=other, env=self.fx.env)
        run("push", "origin", "main", cwd=other, env=self.fx.env)
        self.fx.write(repo, "l.txt", "l\n")
        run("add", "l.txt", cwd=repo, env=self.fx.env)
        run("commit", "-m", "feat: 本地提交", cwd=repo, env=self.fx.env)

        pulled = gitops.pull(".", str(repo), "rebase", False, "origin")
        self.assertEqual(pulled["pulled"], 1, pulled)
        # 相对 origin/main：本地重放 1 个提交（相对未改动的 upstream github 是 2 个）。
        self.assertEqual((pulled["ahead"], pulled["behind"]), (1, 0), pulled)
        self.assertEqual(run("rev-parse", "--abbrev-ref", "@{u}", cwd=repo,
                             env=self.fx.env).stdout.strip(), "github/main")
        again = gitops.pull(".", str(repo), "ff", False, "origin")
        self.assertEqual((again["ahead"], again["behind"]), (1, 0), again)
        self.assertEqual(again["note"], "already up to date")

    def test_a_remote_name_shaped_like_an_option_never_reaches_git(self):
        """以 - 开头的远端名/显式 remote 必须被拒，fetch 的远端参数前有 --。"""
        probe = self.fx.root / "dash-remote"
        probe.mkdir()
        run("init", "-b", "main", str(probe), env=self.fx.env)
        with self.assertRaises(gitops.GitOpsError) as ctx:
            gitops._check_remote(str(probe), "--upload-pack=evil")
        self.assertIn("cannot start with '-'", str(ctx.exception))
        with self.assertRaises(gitops.GitOpsError) as ctx2:
            gitops.pull(".", str(probe), "ff", False, "--upload-pack=evil")
        self.assertIn("cannot start with '-'", str(ctx2.exception))

        calls = []
        real = gitops._run

        def spy(args, cwd=None, timeout=60):
            calls.append(list(args))
            return real(args, cwd, timeout)

        gitops._run = spy
        try:
            gitops._fetch(str(probe), "--upload-pack=evil")
        finally:
            gitops._run = real
        self.assertEqual(calls[0], ["fetch", "--prune", "--tags", "--", "--upload-pack=evil"], calls)

    def test_push_updates_the_upstream_branch_when_the_local_name_differs(self):
        """本地 master 跟踪 origin/main：推送要更新 origin/main，不能另建 origin/master。"""
        bare = self.fx._bare("merge-name-origin.git")
        seed = self.fx._clone(bare, "merge-name-seed")
        self.fx.write(seed, "m.txt", "m\n")
        run("add", "m.txt", cwd=seed, env=self.fx.env)
        run("commit", "-m", "feat: seed", cwd=seed, env=self.fx.env)
        run("push", "-u", "origin", "main", cwd=seed, env=self.fx.env)

        local = self.fx._clone(bare, "merge-name-local")
        run("branch", "-m", "master", cwd=local, env=self.fx.env)  # config follows: master -> origin/main
        self.assertEqual(run("rev-parse", "--abbrev-ref", "@{u}", cwd=local,
                             env=self.fx.env).stdout.strip(), "origin/main")
        self.fx.write(local, "n.txt", "n\n")
        gitops.commit(".", ["n.txt"], "feat: 本地提交", str(local))
        head = run("rev-parse", "HEAD", cwd=local, env=self.fx.env).stdout.strip()

        pushed = gitops.push(".", str(local))
        self.assertTrue(pushed["verified"], pushed)
        self.assertEqual(pushed["ahead_after"], 0, pushed)
        self.assertEqual(run("rev-parse", "refs/heads/main", cwd=bare,
                             env=self.fx.env).stdout.strip(), head)
        missing = run("rev-parse", "--verify", "--quiet", "refs/heads/master", cwd=bare,
                      env=self.fx.env, check=False)
        self.assertNotEqual(missing.returncode, 0, "推送不能另建 origin/master")
        self.assertEqual(run("rev-parse", "refs/remotes/origin/main", cwd=local,
                             env=self.fx.env).stdout.strip(), head)

    def test_push_submodules_use_an_explicit_remote_when_the_module_configures_it(self):
        """父仓库显式推遥远端：子模块配了同名远端就推它，而不是只推自己的默认远端。"""
        sub_default = self.fx._bare("sub-remote-default.git")
        sub_named = self.fx._bare("sub-remote-named.git")
        seed = self.fx._clone(sub_default, "sub-remote-seed")
        self.fx.write(seed, "s.txt", "s\n")
        run("add", "s.txt", cwd=seed, env=self.fx.env)
        run("commit", "-m", "chore: seed", cwd=seed, env=self.fx.env)
        run("push", "-u", "origin", "main", cwd=seed, env=self.fx.env)

        parent = self.fx.root / "sub-remote-parent"
        run("init", "-b", "main", str(parent), env=self.fx.env)
        run("remote", "add", "origin", str(self.fx._bare("sub-parent-origin.git")),
            cwd=parent, env=self.fx.env)
        run("remote", "add", "github", str(self.fx._bare("sub-parent-github.git")),
            cwd=parent, env=self.fx.env)
        run("-c", "protocol.file.allow=always", "submodule", "add", str(sub_default), "lib",
            cwd=parent, env=self.fx.env)
        run("commit", "-m", "chore: add submodule", cwd=parent, env=self.fx.env)

        sub = parent / "lib"
        run("checkout", "-B", "main", cwd=sub, env=self.fx.env)
        run("remote", "add", "github", str(sub_named), cwd=sub, env=self.fx.env)
        self.fx.write(sub, "inner.txt", "i\n")
        run("add", "inner.txt", cwd=sub, env=self.fx.env)
        run("commit", "-m", "feat: 子模块改动", cwd=sub, env=self.fx.env)
        run("add", "lib", cwd=parent, env=self.fx.env)
        run("commit", "-m", "chore: 指针", cwd=parent, env=self.fx.env)
        head = run("rev-parse", "HEAD", cwd=sub, env=self.fx.env).stdout.strip()

        pushed = gitops.push(".", str(parent), "github")
        self.assertEqual(pushed["remote"], "github", pushed)
        entry = {e["path"]: e for e in pushed.get("submodules", [])}["lib"]
        self.assertTrue(entry.get("verified"), pushed)
        self.assertEqual(run("rev-parse", "refs/heads/main", cwd=sub_named,
                             env=self.fx.env).stdout.strip(), head)
        self.assertNotEqual(run("rev-parse", "refs/heads/main", cwd=sub_default,
                                env=self.fx.env).stdout.strip(), head,
                            "显式远端推送不该落到子模块的默认远端")

    def test_an_unpublished_submodule_probes_its_remotes_once(self):
        """子模块推送：「有没有远端」和「父仓库显式远端是否匹配」共用一次 git remote。"""
        sub_bare = self.fx._bare("sub-remote-once.git")
        seed = self.fx._clone(sub_bare, "sub-remote-once-seed")
        self.fx.write(seed, "s.txt", "s\n")
        run("add", "s.txt", cwd=seed, env=self.fx.env)
        run("commit", "-m", "chore: seed", cwd=seed, env=self.fx.env)
        run("push", "-u", "origin", "main", cwd=seed, env=self.fx.env)
        sub_named = self.fx._bare("sub-remote-once-named.git")

        parent = self.fx.root / "sub-remote-once-parent"
        run("init", "-b", "main", str(parent), env=self.fx.env)
        run("remote", "add", "origin", str(self.fx._bare("sub-remote-once-parent-origin.git")),
            cwd=parent, env=self.fx.env)
        run("remote", "add", "github", str(self.fx._bare("sub-remote-once-parent-github.git")),
            cwd=parent, env=self.fx.env)
        run("-c", "protocol.file.allow=always", "submodule", "add", str(sub_bare), "lib",
            cwd=parent, env=self.fx.env)
        run("commit", "-m", "chore: add submodule", cwd=parent, env=self.fx.env)
        sub = parent / "lib"
        run("checkout", "main", cwd=sub, env=self.fx.env)
        run("branch", "--set-upstream-to=origin/main", "main", cwd=sub, env=self.fx.env)
        run("remote", "add", "github", str(sub_named), cwd=sub, env=self.fx.env)
        self.fx.write(sub, "inner.txt", "i\n")
        run("add", "inner.txt", cwd=sub, env=self.fx.env)
        run("commit", "-m", "feat: 子模块改动", cwd=sub, env=self.fx.env)
        head = run("rev-parse", "HEAD", cwd=sub, env=self.fx.env).stdout.strip()

        calls = []
        real = gitops._run

        def spy(args, cwd=None, timeout=60):
            if args and args[0] == "remote":
                calls.append((os.path.normcase(str(cwd or "")), list(args)))
            return real(args, cwd, timeout)

        gitops._run = spy
        try:
            out = gitops._push_submodules(str(parent), "github")
        finally:
            gitops._run = real
        mine = [c for c in calls if c[0] == os.path.normcase(str(sub))]
        # 一次决定「有没有远端 / 显式远端是否匹配」，余下一次是 _push 自己的远端校验。
        self.assertEqual(len(mine), 2, calls)
        entry = {e["path"]: e for e in out}["lib"]
        self.assertTrue(entry.get("verified"), out)
        self.assertEqual(run("rev-parse", "refs/heads/main", cwd=sub_named,
                             env=self.fx.env).stdout.strip(), head)

    def test_remote_counts_blames_a_missing_ref_only_when_the_ref_is_missing(self):
        """rev-list 失败不等于「远端无此分支」：ref 还在时报出真实失败。"""
        bare = self.fx._bare("missing-ref.git")
        seed = self.fx._clone(bare, "missing-ref-seed")
        self.fx.write(seed, "a.txt", "a\n")
        run("add", "a.txt", cwd=seed, env=self.fx.env)
        run("commit", "-m", "feat: seed", cwd=seed, env=self.fx.env)
        run("push", "-u", "origin", "main", cwd=seed, env=self.fx.env)

        fresh = self.fx.root / "missing-ref-fresh"
        run("init", "-b", "main", str(fresh), env=self.fx.env)
        run("remote", "add", "origin", str(bare), cwd=fresh, env=self.fx.env)
        run("fetch", "origin", cwd=fresh, env=self.fx.env)  # origin/main 在，HEAD 还是未出生
        with self.assertRaises(gitops.GitOpsError) as ctx:
            gitops._remote_counts(str(fresh), "origin", "main")
        self.assertNotIn("does not exist", str(ctx.exception))
        with self.assertRaises(gitops.GitOpsError) as ctx2:
            gitops._remote_counts(str(fresh), "origin", "nowhere")
        self.assertIn("does not exist", str(ctx2.exception))

    def test_dirty_rename_shape(self):
        self.fx.write(self.fx.work, "old.txt", "x\n")
        gitops.commit(".", ["old.txt"], "feat: 增加待改名文件", str(self.fx.work))
        run("mv", "old.txt", "new.txt", cwd=self.fx.work)
        files = gitops.status(".", str(self.fx.work))["files"]
        moved = [f for f in files if f["code"].startswith("R")]
        self.assertTrue(moved, files)
        self.assertEqual(moved[0]["path"], "new.txt")
        self.assertEqual(moved[0]["from"], "old.txt")
        # Land the rename: a staged rename left behind would make every later test's
        # commit fail the "index holds nothing outside the selected paths" guard.
        gitops.commit(".", ["new.txt", "old.txt"], "chore: 重命名 old 为 new", str(self.fx.work))

    def test_path_with_spaces_is_one_path(self):
        """`--name-only` 输出按空白切分会把 "my file.txt" 拆成两项并丢掉正文（-z 才行）。"""
        self.fx.write(self.fx.work, "my file.txt", "hello\n")
        diff, files, _truncated = gitops._diff(str(self.fx.work), [])
        self.assertIn("my file.txt", files, files)
        self.assertNotIn("file.txt", files, files)
        self.assertIn("new file: my file.txt", diff)
        self.assertIn("hello", diff)
        os.remove(self.fx.work / "my file.txt")

    def test_text_diff_and_log(self):
        self.fx.write(self.fx.work, "prof.txt", "one\n")
        gitops.commit(".", ["prof.txt"], "feat: 增加 prof 文件", str(self.fx.work))
        self.fx.write(self.fx.work, "prof.txt", "two\n")
        calls = []
        real = gitops._run

        def spy(args, cwd=None, timeout=60):
            calls.append(args[0] if args else "")
            return real(args, cwd, timeout)

        gitops._run = spy
        try:
            walked = gitops.text_diff(".", ["prof.txt"], str(self.fx.work))
        finally:
            gitops._run = real
        self.assertIn("+two", walked["diff"])
        self.assertEqual(walked["files"], ["prof.txt"])
        self.assertFalse(walked["truncated"])
        self.assertEqual(calls, ["diff"], calls)
        commits = gitops.log(".", 3, str(self.fx.work))
        self.assertLessEqual(commits["count"], 3)
        self.assertTrue(commits["commits"][0]["subject"].startswith("feat: 增加 prof"))
        self.assertTrue(commits["commits"][0]["sha"])

    def test_mutating_tool_emits_change_event(self):
        """commit/push/pull/discard 成功后要往会话事件流推 plugin.git-ops.<kind>。"""
        import json
        plugin = load_plugin()
        work = str(self.fx.work)
        events, calls = [], {}

        class FakeCtx:
            llm = FakeLlm()

            def session_cwd(self):
                return work

            def register_tool(self, **kwargs):
                calls[kwargs["name"]] = kwargs

            def emit_to_session(self, session_id, event, payload=None):
                events.append((session_id, event, payload))
                return True

        plugin.register(FakeCtx())
        saved = os.environ.get("HERMES_SESSION_ID")
        os.environ["HERMES_SESSION_ID"] = "session-under-test"
        try:
            self.fx.write(self.fx.work, "ev.txt", "e\n")
            answer = json.loads(calls["git_commit"]["handler"](
                {"repo": work, "paths": ["ev.txt"], "message": "feat: 增加 ev 文件"}))
            self.assertTrue(answer["ok"], answer)
            self.assertEqual(len(events), 1, events)
            session_id, event, payload = events[0]
            self.assertEqual(session_id, "session-under-test")
            self.assertEqual(event, "commit")
            self.assertEqual(payload["kind"], "commit")
            self.assertEqual(payload["repo"], gitops.resolve_repo(work, work))
            self.assertEqual(payload["sha"], answer["data"]["sha"])
            # A failed call must stay silent, or the pane refreshes on nothing. A sweeping
            # pathspec is the cheapest real refusal (an untracked path is no longer one: it
            # now succeeds with a 'skipped' list), and it touches no file.
            events.clear()
            failed = json.loads(calls["git_discard"]["handler"](
                {"repo": work, "paths": ["."]}))
            self.assertFalse(failed["ok"], failed)
            self.assertEqual(events, [])
        finally:
            if saved is None:
                os.environ.pop("HERMES_SESSION_ID", None)
            else:
                os.environ["HERMES_SESSION_ID"] = saved

    def test_change_event_falls_back_to_broadcast(self):
        """会话门不通（isolation: host 无 session id）时退化成全局广播，面板照样刷新。"""
        import json
        plugin = load_plugin()
        work = str(self.fx.work)
        events, calls, broadcasts = [], {}, []
        original = getattr(plugin, "_broadcast")
        setattr(plugin, "_broadcast", lambda kind, payload: broadcasts.append((kind, payload)))

        class FakeCtx:
            llm = FakeLlm()

            def session_cwd(self):
                return work

            def register_tool(self, **kwargs):
                calls[kwargs["name"]] = kwargs

            def emit_to_session(self, session_id, event, payload=None):
                events.append((session_id, event, payload))
                return False  # no live viewer on that session stream

        saved = os.environ.pop("HERMES_SESSION_ID", None)
        try:
            plugin.register(FakeCtx())
            self.fx.write(self.fx.work, "bc.txt", "b\n")
            answer = json.loads(calls["git_commit"]["handler"](
                {"repo": work, "paths": ["bc.txt"], "message": "feat: 增加 bc 文件"}))
            self.assertTrue(answer["ok"], answer)
            self.assertEqual(events, [], "no session id -> the session door is skipped")
            self.assertEqual(len(broadcasts), 1, broadcasts)
            self.assertEqual(broadcasts[0][0], "commit")
            self.assertEqual(broadcasts[0][1]["repo"], gitops.resolve_repo(work, work))
        finally:
            setattr(plugin, "_broadcast", original)
            if saved is not None:
                os.environ["HERMES_SESSION_ID"] = saved

    def test_discard(self):
        self.fx.write(self.fx.work, "keep.txt", "v1\n")
        gitops.commit(".", ["keep.txt"], "feat: 增加 keep 文件", str(self.fx.work))
        self.fx.write(self.fx.work, "keep.txt", "v2\n")
        result = gitops.discard(".", ["keep.txt"], str(self.fx.work))
        self.assertEqual(result["discarded"], ["keep.txt"])
        self.assertEqual(result["still_dirty"], [])
        self.assertEqual(result["skipped"], [])
        self.assertEqual((self.fx.work / "keep.txt").read_text(encoding="utf-8"), "v1\n")
        # An untracked path is deleted with the tracked paths picked beside it...
        self.fx.write(self.fx.work, "fresh.txt", "f\n")
        self.fx.write(self.fx.work, "keep.txt", "v3\n")
        result = gitops.discard(".", ["keep.txt", "fresh.txt"], str(self.fx.work))
        self.assertEqual(sorted(result["discarded"]), ["fresh.txt", "keep.txt"])
        self.assertEqual(result["skipped"], [])
        self.assertEqual(result["still_dirty"], [])
        self.assertEqual((self.fx.work / "keep.txt").read_text(encoding="utf-8"), "v1\n")
        self.assertFalse((self.fx.work / "fresh.txt").exists())
        # ... and an untracked-only selection discards it just the same.
        self.fx.write(self.fx.work, "fresh.txt", "f\n")
        result = gitops.discard(".", ["fresh.txt"], str(self.fx.work))
        self.assertEqual(result["discarded"], ["fresh.txt"])
        self.assertEqual(result["skipped"], [])
        self.assertFalse((self.fx.work / "fresh.txt").exists())
        # A staged deletion is tracked (it is gone from the index but lives in HEAD), so it
        # restores instead of being misread as untracked.
        run("rm", "-q", "keep.txt", cwd=self.fx.work, env=self.fx.env)
        result = gitops.discard(".", ["keep.txt"], str(self.fx.work))
        self.assertEqual(result["discarded"], ["keep.txt"], result)
        self.assertEqual((self.fx.work / "keep.txt").read_text(encoding="utf-8"), "v1\n")

    def test_scan_depth_is_inclusive(self):
        """恰在 depth 层的仓库必须在结果里：剪枝测试原本跑在 .git 检查之前，漏掉了这一层。"""
        root = Path(tempfile.mkdtemp(prefix="gitops-depth-"))
        try:
            for name in ("one/repo", "two/x/repo", "three/x/y/repo"):
                target = root / name
                target.mkdir(parents=True)
                run("init", "-b", "main", str(target), env=self.fx.env)
            names = lambda depth: sorted(  # noqa: E731 - one-line helper for the assertion
                Path(r["path"]).relative_to(root).as_posix()
                for r in gitops.scan([str(root)], depth, True)["repos"])
            # `depth` counts directory levels below the root, inclusive: one/repo sits at 2.
            self.assertEqual(names(1), [])
            self.assertEqual(names(2), ["one/repo"])
            self.assertEqual(names(3), ["one/repo", "two/x/repo"])
            self.assertEqual(names(4), ["one/repo", "three/x/y/repo", "two/x/repo"])
        finally:
            shutil.rmtree(root, ignore_errors=True)

    def test_is_tracked_helper(self):
        """GUI 桥只该问 git 一个问题：这个路径在索引里吗。"""
        self.fx.write(self.fx.work, "tracked-probe.txt", "t\n")
        gitops.commit(".", ["tracked-probe.txt"], "feat: 增加 tracked 探针", str(self.fx.work))
        self.fx.write(self.fx.work, "untracked-probe.txt", "u\n")
        top = gitops.toplevel(str(self.fx.work))
        self.assertTrue(gitops.is_tracked(top, "tracked-probe.txt"))
        self.assertFalse(gitops.is_tracked(top, "untracked-probe.txt"))
        os.remove(self.fx.work / "untracked-probe.txt")

    def test_redact_masks_values_not_code(self):
        """脱敏只动值：`const token = getToken()` 是代码，不能被当成密钥整行吃掉。"""
        text, hits = gitops._redact(
            '+  const token = getToken()\n'
            '+  password: "hunter2"\n'
            '+  api_key=abcdefgh12345678')
        self.assertIn("const token = getToken()", text)
        self.assertNotIn("hunter2", text)
        self.assertNotIn("abcdefgh12345678", text)
        self.assertEqual(hits, 2)

    def test_commit_wraps_a_long_body_line(self):
        """生成信息里超长的一行只该被折行，不该让整次提交失败。"""
        self.fx.write(self.fx.work, "wrap.txt", "w\n")
        message = "feat(core): 折行提交\n\n" + "word " * 40
        result = gitops.commit(".", ["wrap.txt"], message, str(self.fx.work))
        self.assertTrue(result["sha"])
        body = run("log", "-1", "--format=%B", cwd=self.fx.work, env=self.fx.env).stdout
        over = [line for line in body.splitlines() if len(line) > 72]
        self.assertEqual(over, [], body)
        self.assertIn("feat(core): 折行提交", body)

    def test_commit_refuses_a_path_inside_a_submodule(self):
        """子模块内部的路径不是父仓库的提交目标：报出选择 gitlink，而不是 git 的原文。"""
        with self.assertRaises(gitops.GitOpsError) as ctx:
            gitops.commit(".", ["subs/lib/sub.txt"], "feat: 子模块内部路径", str(self.fx.work))
        self.assertIn("inside submodule", str(ctx.exception))
        self.assertIn("subs/lib", str(ctx.exception))

    def test_commit_reports_a_busy_repo_lock(self):
        """同一仓库正被别的 git 操作占着时，报错而不是撞 index.lock。"""
        self.fx.write(self.fx.work, "busy.txt", "b\n")
        top = gitops.toplevel(str(self.fx.work))
        key = os.path.normcase(os.path.normpath(top))
        lock = gitops._REPO_LOCKS.setdefault(key, threading.Lock())
        lock.acquire()
        saved = gitops.LOCK_WAIT
        gitops.LOCK_WAIT = 0.2
        try:
            with self.assertRaises(gitops.GitOpsError) as ctx:
                gitops.commit(".", ["busy.txt"], "feat: 撞锁", str(self.fx.work))
            self.assertIn("still running", str(ctx.exception))
        finally:
            gitops.LOCK_WAIT = saved
            lock.release()
        self.assertFalse((self.fx.work / "busy.txt").name in
                         run("show", "--name-only", "--format=", "HEAD",
                             cwd=self.fx.work, env=self.fx.env).stdout)
        result = gitops.commit(".", ["busy.txt"], "feat: 释放后提交", str(self.fx.work))
        self.assertTrue(result["sha"])

    def test_pull_refuses_a_deleted_upstream(self):
        """上游分支被删后 pull 必须报错：曾经把 behind=None 当成 0，回了「已是最新」。"""
        root = Path(tempfile.mkdtemp(prefix="gitops-pull-gone-"))
        try:
            env = self.fx.env
            bare, work = root / "o.git", root / "w"
            run("init", "--bare", "-b", "main", str(bare), env=env)
            run("clone", str(bare), str(work), env=env)
            (work / "a.txt").write_text("a\n", encoding="utf-8")
            run("add", "a.txt", cwd=work, env=env)
            run("commit", "-m", "feat: a", cwd=work, env=env)
            run("push", "-u", "origin", "main", cwd=work, env=env)
            run("checkout", "-b", "side", cwd=work, env=env)
            run("push", "-u", "origin", "side", cwd=work, env=env)
            run("push", "origin", "--delete", "side", cwd=work, env=env)
            with self.assertRaises(gitops.GitOpsError) as ctx:
                gitops.pull(".", str(work))
            self.assertIn("no longer exists", str(ctx.exception))
            self.assertIn("origin/side", str(ctx.exception))
        finally:
            shutil.rmtree(root, ignore_errors=True)

    def test_pull_survives_a_force_moved_tag(self):
        """远端 tag 被强移后 `fetch --tags` 退出 1：分支已更新，pull 不能因此永久失败。"""
        root = Path(tempfile.mkdtemp(prefix="gitops-retag-"))
        try:
            env = self.fx.env
            bare, one, two = root / "o.git", root / "one", root / "two"
            run("init", "--bare", "-b", "main", str(bare), env=env)
            run("clone", str(bare), str(one), env=env)
            (one / "a.txt").write_text("a\n", encoding="utf-8")
            run("add", "a.txt", cwd=one, env=env)
            run("commit", "-m", "feat: a", cwd=one, env=env)
            run("tag", "-a", "v1", "-m", "v1", cwd=one, env=env)
            run("push", "-u", "origin", "main", "--tags", cwd=one, env=env)
            run("clone", str(bare), str(two), env=env)  # carries v1 at its old commit
            old_tag = run("rev-parse", "v1", cwd=two, env=env).stdout.strip()
            (one / "b.txt").write_text("b\n", encoding="utf-8")
            run("add", "b.txt", cwd=one, env=env)
            run("commit", "-m", "feat: b", cwd=one, env=env)
            run("tag", "-f", "-a", "v1", "-m", "v1 moved", cwd=one, env=env)
            run("push", "-f", "origin", "refs/tags/v1", cwd=one, env=env)
            run("push", cwd=one, env=env)
            head = run("rev-parse", "HEAD", cwd=one, env=env).stdout.strip()

            out = gitops.pull(".", str(two))
            self.assertEqual(out["pulled"], 1, out)
            self.assertEqual(run("rev-parse", "HEAD", cwd=two, env=env).stdout.strip(), head, out)
            self.assertIn("tags were not updated", out.get("warning", ""), out)
            self.assertIn("v1", out["warning"], out)
            # Reported stale, never silently rewritten under the user.
            self.assertEqual(run("rev-parse", "v1", cwd=two, env=env).stdout.strip(), old_tag)

            # The conflict is permanent: the next pull has nothing to fetch, still no failure.
            again = gitops.pull(".", str(two))
            self.assertEqual(again["pulled"], 0, again)
            self.assertEqual(again["note"], "already up to date", again)
            self.assertIn("tags were not updated", again.get("warning", ""), again)
        finally:
            shutil.rmtree(root, ignore_errors=True)

    def test_pull_rebase_fast_forwards_when_no_local_commits(self):
        """没有本地提交时 mode='rebase' 也只是快进，不该真的开一次 rebase。"""
        root = Path(tempfile.mkdtemp(prefix="gitops-ff-"))
        try:
            env = self.fx.env
            bare, work, other = root / "o.git", root / "w", root / "other"
            run("init", "--bare", "-b", "main", str(bare), env=env)
            run("clone", str(bare), str(work), env=env)
            (work / "a.txt").write_text("a\n", encoding="utf-8")
            run("add", "a.txt", cwd=work, env=env)
            run("commit", "-m", "feat: a", cwd=work, env=env)
            run("push", "-u", "origin", "main", cwd=work, env=env)
            # A second clone, taken AFTER the first push: its history must share the base.
            run("clone", str(bare), str(other), env=env)
            (other / "b.txt").write_text("b\n", encoding="utf-8")
            run("add", "b.txt", cwd=other, env=env)
            run("commit", "-m", "feat: b", cwd=other, env=env)
            run("push", cwd=other, env=env)
            result = gitops.pull(".", str(work), "rebase")
            self.assertEqual(result["pulled"], 1, result)
            self.assertEqual(result["ahead"], 0, result)
        finally:
            shutil.rmtree(root, ignore_errors=True)

    def test_short_name_resolve_reuses_one_walk_until_the_ttl_expires(self):
        """短名解析每次全盘 walk（56 个仓库实测 4.6s）：TTL 内复用同一次扫描。"""
        calls = []
        real_scan = gitops._scan_roots

        def counting(roots, depth=6):
            calls.append((list(roots), depth))
            return real_scan(roots, depth)

        root = Path(tempfile.mkdtemp(prefix="gitops-cache-"))
        try:
            repo = root / "deep" / "thing" / "app"
            repo.mkdir(parents=True)
            run("init", "-b", "main", str(repo), env=self.fx.env)
            gitops._SCAN_CACHE.clear()
            gitops._scan_roots = counting
            try:
                first = gitops.resolve_repo("app", str(root))
                second = gitops.resolve_repo("app", str(root))
            finally:
                gitops._scan_roots = real_scan
            self.assertEqual(first, second)
            self.assertEqual(first.replace("\\", "/").endswith("/deep/thing/app"), True, first)
            self.assertEqual(len(calls), 1, calls)
        finally:
            gitops._SCAN_CACHE.clear()
            shutil.rmtree(root, ignore_errors=True)

    def test_scan_depth_is_capped_at_the_documented_maximum(self):
        """depth 不封顶会按调用方给的数字一路走穿：scan 在入口夹到 MAX_SCAN_DEPTH。"""
        root = Path(tempfile.mkdtemp(prefix="gitops-cap-"))
        try:
            deep = root / "a" / "b" / "c"
            deep.mkdir(parents=True)
            run("init", "-b", "main", str(deep), env=self.fx.env)
            gitops._SCAN_CACHE.clear()
            self.assertEqual(gitops.scan([str(root)], 999, True)["count"], 1)
            self.assertEqual(gitops.scan([str(root)], gitops.MAX_SCAN_DEPTH, True)["count"], 1)
            # A depth of 1 stops above the repo, so the clamp did not silently widen it.
            self.assertEqual(gitops.scan([str(root)], 1, True)["count"], 0)
        finally:
            gitops._SCAN_CACHE.clear()
            shutil.rmtree(root, ignore_errors=True)

    def test_scan_fresh_walks_again_inside_the_ttl(self):
        """刷新按钮传 fresh：walk memo 还在有效期内也重走一次盘，新仓库才会出现。"""
        root = Path(tempfile.mkdtemp(prefix="gitops-fresh-"))
        try:
            first = root / "app"
            first.mkdir()
            run("init", "-b", "main", str(first), env=self.fx.env)
            gitops._SCAN_CACHE.clear()
            self.assertEqual(gitops.scan([str(root)], 6, True)["count"], 1)
            later = root / "later" / "app2"
            later.mkdir(parents=True)
            run("init", "-b", "main", str(later), env=self.fx.env)
            self.assertEqual(gitops.scan([str(root)], 6, True)["count"], 1, "TTL 内沿用缓存")
            self.assertEqual(gitops.scan([str(root)], 6, True, fresh=True)["count"], 2)
        finally:
            gitops._SCAN_CACHE.clear()
            shutil.rmtree(root, ignore_errors=True)

    def test_conflicted_rebase_is_named_and_blocks_every_verb(self):
        """rebase 冲突后 status 报 operation，四个写动词一律拒绝；abort 把分支复原。"""
        origin = self.fx._bare("conflict-origin.git")
        one = self.fx._clone(origin, "conflict-one")
        self.fx.write(one, "f.txt", "a\nb\n")
        run("add", "f.txt", cwd=one, env=self.fx.env)
        run("commit", "-m", "feat: seed", cwd=one, env=self.fx.env)
        run("push", "-u", "origin", "main", cwd=one, env=self.fx.env)
        two = self.fx._clone(origin, "conflict-two")
        self.fx.write(one, "f.txt", "a\nREMOTE\n")
        run("commit", "-am", "feat: remote 改写", cwd=one, env=self.fx.env)
        run("push", cwd=one, env=self.fx.env)
        self.fx.write(two, "f.txt", "a\nLOCAL\n")
        gitops.commit(".", ["f.txt"], "feat: 本地改写", str(two))
        with self.assertRaises(gitops.GitOpsError):
            gitops.pull(".", str(two), "rebase")  # leaves the rebase half-done

        self.assertEqual(gitops.status(".", str(two))["operation"], "rebase")
        diff = gitops.text_diff(".", ["f.txt"], str(two))
        self.assertEqual(diff["files"], ["f.txt"])
        self.assertIn("<<<<<<<", diff["diff"])
        for verb in (lambda: gitops.commit(".", ["f.txt"], "feat: 冲突里提交", str(two)),
                     lambda: gitops.push(".", str(two)),
                     lambda: gitops.pull(".", str(two), "ff"),
                     lambda: gitops.discard(".", ["f.txt"], str(two))):
            with self.assertRaises(gitops.GitOpsError) as ctx:
                verb()
            self.assertIn("rebase in progress", str(ctx.exception))
        # 半解的冲突不能被提交：continue 指出还差哪些路径。
        with self.assertRaises(gitops.GitOpsError) as ctx:
            gitops.git_operation(".", "continue", str(two))
        self.assertIn("f.txt", str(ctx.exception))

        aborted = gitops.git_operation(".", "abort", str(two))
        self.assertTrue(aborted["done"], aborted)
        self.assertEqual(aborted["operation"], "rebase")
        self.assertEqual(gitops.status(".", str(two))["operation"], "")
        self.assertEqual((two / "f.txt").read_text(encoding="utf-8").replace("\r\n", "\n"),
                         "a\nLOCAL\n")
        self.assertEqual(run("symbolic-ref", "--short", "HEAD", cwd=two,
                             env=self.fx.env).stdout.strip(), "main")

    def test_operation_continues_after_the_conflict_is_staged(self):
        """冲突手工解决并 git add 之后，continue 把本地提交重放上去并收尾。"""
        origin = self.fx._bare("continue-origin.git")
        one = self.fx._clone(origin, "continue-one")
        self.fx.write(one, "f.txt", "a\nb\n")
        run("add", "f.txt", cwd=one, env=self.fx.env)
        run("commit", "-m", "feat: seed", cwd=one, env=self.fx.env)
        run("push", "-u", "origin", "main", cwd=one, env=self.fx.env)
        two = self.fx._clone(origin, "continue-two")
        self.fx.write(one, "f.txt", "a\nREMOTE\n")
        run("commit", "-am", "feat: remote 改写", cwd=one, env=self.fx.env)
        run("push", cwd=one, env=self.fx.env)
        self.fx.write(two, "f.txt", "a\nLOCAL\n")
        gitops.commit(".", ["f.txt"], "feat: 本地改写", str(two))
        with self.assertRaises(gitops.GitOpsError):
            gitops.pull(".", str(two), "rebase")

        self.fx.write(two, "f.txt", "a\nBOTH\n")  # resolved by hand
        run("add", "f.txt", cwd=two, env=self.fx.env)
        done = gitops.git_operation(".", "continue", str(two))
        self.assertTrue(done["done"], done)
        self.assertEqual(done["branch"], "main")
        self.assertEqual(gitops.status(".", str(two))["operation"], "")
        subjects = run("log", "--format=%s", "-2", cwd=two, env=self.fx.env).stdout.splitlines()
        self.assertEqual(subjects[0], "feat: 本地改写", subjects)
        self.assertEqual(subjects[1], "feat: remote 改写", subjects)

    def test_operation_with_nothing_in_flight_refuses(self):
        """没有进行中的操作时 continue/abort 要明说，而不是跑一条空命令。"""
        with self.assertRaises(gitops.GitOpsError) as ctx:
            gitops.git_operation(".", "abort", str(self.fx.work))
        self.assertIn("no operation in progress", str(ctx.exception))
        with self.assertRaises(gitops.GitOpsError) as ctx:
            gitops.git_operation(".", "explode", str(self.fx.work))
        self.assertIn("action must be", str(ctx.exception))

    def test_push_ships_an_ahead_submodule_before_the_parent(self):
        """父仓库 push 之前先推子模块，否则 gitlink 指向远端没有的提交。"""
        probe = self.fx._clone(self.fx.origin, "push-sub")
        run("submodule", "update", "--init", "--recursive", cwd=probe, env=self.fx.env)
        sub = probe / "subs" / "lib"
        run("checkout", "-B", "main", cwd=sub, env=self.fx.env)
        self.fx.write(sub, "inside.txt", "i\n")
        gitops.commit(".", ["subs/lib"], "feat: 子模块改动", str(probe))

        pushed = gitops.push(".", str(probe))
        self.assertTrue(pushed["verified"], pushed)
        entries = {entry["path"]: entry for entry in pushed.get("submodules", [])}
        self.assertIn("subs/lib", entries, pushed)
        self.assertTrue(entries["subs/lib"].get("verified"), entries)
        # 父仓库 gitlink 指向的那个提交，确实已经在子模块自己的远端上。
        head = run("rev-parse", "HEAD", cwd=sub, env=self.fx.env).stdout.strip()
        on_remote = run("rev-parse", "main", cwd=self.fx.sub_origin, env=self.fx.env).stdout.strip()
        self.assertEqual(on_remote, head)

    def test_pane_depth_cap_matches_the_core(self):
        """面板的扫描深度上限必须等于 MAX_SCAN_DEPTH：更大的数字只会被核心静默夹掉。"""
        import re
        js = (PLUGIN_DIR / "desktop" / "plugin.js").read_text(encoding="utf-8")
        found = int(re.findall(r"^const DEPTH_MAX = (\d+)", js, re.M)[0])
        self.assertEqual(found, gitops.MAX_SCAN_DEPTH)

    def test_manifests_agree_on_the_version(self):
        """plugin.yaml（插件宿主）与 manifest.json（面板列表）的版本号必须一致。"""
        import json
        import re
        yaml_text = (PLUGIN_DIR / "plugin.yaml").read_text(encoding="utf-8")
        version = re.findall(r"""^version:\s*["']?([^"'\s#]+)""", yaml_text, re.M)[0]
        manifest = json.loads(
            (PLUGIN_DIR / "dashboard" / "manifest.json").read_text(encoding="utf-8"))
        self.assertEqual(manifest["version"], version)

    def test_pane_blocks_exactly_the_operations_the_core_blocks(self):
        """面板禁用哪些写动词必须等于核心的 BLOCKING_OPERATIONS（bisect 只报不禁）。"""
        import re
        js = (PLUGIN_DIR / "desktop" / "plugin.js").read_text(encoding="utf-8")
        literal = re.findall(r"^const BLOCKING_OPERATIONS = \[([^\]]*)\]", js, re.M)[0]
        found = sorted(part.strip().strip("'\"") for part in literal.split(",") if part.strip())
        self.assertEqual(found, sorted(gitops.BLOCKING_OPERATIONS))

    def test_bisect_is_reported_but_never_blocks(self):
        """bisect 可能挂很久：status 要报出来，但普通写动词照常可用。"""
        repo = self.fx.root / "bisect-probe"
        run("init", "-b", "main", str(repo), env=self.fx.env)
        (repo / "b.txt").write_text("b\n", encoding="utf-8")
        run("add", "b.txt", cwd=repo, env=self.fx.env)
        run("commit", "-m", "feat: seed", cwd=repo, env=self.fx.env)
        run("bisect", "start", cwd=repo, env=self.fx.env)
        try:
            self.assertEqual(gitops.status(".", str(repo))["operation"], "bisect")
            gitops._refuse_in_flight(str(repo), "commit")  # must not raise
        finally:
            run("bisect", "reset", cwd=repo, env=self.fx.env)

    def test_hot_reload_keeps_the_loaded_core_when_the_file_is_half_saved(self):
        """编辑器保存到一半不该让工具失效：语法错误时保留已加载模块，不抛。"""
        plugin = load_plugin()
        real_path, real_mtime = plugin._GITOPS_PATH, plugin._gitops_mtime[0]
        broken = self.fx.root / "broken-core.py"
        broken.write_text("def broken(:\n", encoding="utf-8")
        try:
            setattr(plugin, "_GITOPS_PATH", str(broken))
            plugin._gitops_mtime[0] = (0, 0)
            core = plugin._gitops_hot()
            self.assertTrue(hasattr(core, "scan"), "工具仍指向已加载的核心模块")
            self.assertTrue(hasattr(core, "status"))
        finally:
            setattr(plugin, "_GITOPS_PATH", real_path)
            plugin._gitops_mtime[0] = real_mtime

    def test_hot_reload_picks_up_the_rewritten_core_and_keeps_module_state(self):
        """改完 gitops.py 不该等插件宿主重启：下一次调用换新模块，锁与缓存延续。"""
        plugin = load_plugin()
        real_path, real_mtime = plugin._GITOPS_PATH, plugin._gitops_mtime[0]
        plugin.gitops.ENV_OVERRIDES["GIT_TERMINAL_PROMPT"] = "0"
        locks_before = plugin.gitops._REPO_LOCKS
        scan_cache_before = plugin.gitops._SCAN_CACHE
        try:
            setattr(plugin, "_GITOPS_PATH", str(Path(PLUGIN_DIR) / "gitops.py"))
            plugin._gitops_mtime[0] = (0, 0)
            core = plugin._gitops_hot()
            self.assertIs(core, plugin.gitops)
            self.assertIs(core._REPO_LOCKS, locks_before, "锁表必须跨 reload 延续")
            self.assertIs(core._SCAN_CACHE, scan_cache_before, "扫描缓存必须跨 reload 延续")
            self.assertEqual(core.ENV_OVERRIDES.get("GIT_TERMINAL_PROMPT"), "0")
            # The reload happened: a fresh module object answers as usual.
            self.assertTrue(callable(core.scan))
        finally:
            setattr(plugin, "_GITOPS_PATH", real_path)
            plugin._gitops_mtime[0] = real_mtime

    def test_reload_absorbs_new_state_names_without_a_restart(self):
        """gitops_state.py 新增的属性要补进已加载的 state 模块：热重载 gitops.py 不能 500 到重启。"""
        sandbox = Path(tempfile.mkdtemp(prefix="gitops-state-"))
        saved = sys.modules.pop("hermes_gitops_state", None)
        try:
            shutil.copyfile(PLUGIN_DIR / "gitops.py", sandbox / "gitops.py")
            state = sandbox / "gitops_state.py"
            shutil.copyfile(PLUGIN_DIR / "gitops_state.py", state)
            spec = importlib.util.spec_from_file_location("gitops_state_probe_a", sandbox / "gitops.py")
            first = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(first)
            shared = sys.modules["hermes_gitops_state"]
            locks = shared.REPO_LOCKS
            self.assertFalse(hasattr(shared, "EXTRA_GUARD"))
            state.write_text(state.read_text(encoding="utf-8")
                             + "\nEXTRA_GUARD = object()\nALIAS_LOCKS = REPO_LOCKS\n",
                             encoding="utf-8")
            os.utime(state, ns=(state.stat().st_atime_ns, state.stat().st_mtime_ns + 1_000_000_000))
            spec = importlib.util.spec_from_file_location("gitops_state_probe_b", sandbox / "gitops.py")
            second = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(second)
            self.assertTrue(hasattr(shared, "EXTRA_GUARD"), "新增的 state 名字必须补进已在用的 state 模块")
            self.assertIs(shared.REPO_LOCKS, locks, "既有锁表必须是同一对象，不能随热重载换新")
            self.assertIs(shared.ALIAS_LOCKS, shared.REPO_LOCKS,
                          "新增别名必须绑定共享的既有对象，不能绑到 re-exec 出来的副本")
            self.assertIs(second._SHARED, shared)
            self.assertIs(second._TOPLEVEL_GUARD, shared.TOPLEVEL_GUARD)
        finally:
            sys.modules.pop("hermes_gitops_state", None)
            if saved is not None:
                sys.modules["hermes_gitops_state"] = saved
            shutil.rmtree(sandbox, ignore_errors=True)

    # ── regression: the four bugs a full read found ────────────────────────

    def test_a_conflicted_git_am_is_named_and_aborted_with_its_own_command(self):
        """`git am` 冲突不是 rebase：报 am，并且只有 git am --abort 能收尾。"""
        repo = self._am_conflict_repo("am-abort")
        self.assertEqual(gitops.status(".", str(repo))["operation"], "am")
        for verb in (lambda: gitops.commit(".", ["f.txt"], "fix: mid-am", str(repo)),
                     lambda: gitops.push(".", str(repo)),
                     lambda: gitops.pull(".", str(repo), "ff"),
                     lambda: gitops.discard(".", ["f.txt"], str(repo))):
            with self.assertRaises(gitops.GitOpsError) as ctx:
                verb()
            self.assertIn("git am in progress", str(ctx.exception))
        # 补丁还没解决时 continue 会被 git 拒绝，操作仍在 —— `git am` 失败不产生 unmerged
        # 索引项，所以这里不能像 rebase 那样按名字报路径，git 自己的 hint 就是理由。
        with self.assertRaises(gitops.GitOpsError) as ctx:
            gitops.git_operation(".", "continue", str(repo))
        self.assertIn("still in progress", str(ctx.exception))
        self.assertEqual(gitops.status(".", str(repo))["operation"], "am")

        aborted = gitops.git_operation(".", "abort", str(repo))
        self.assertTrue(aborted["done"], aborted)
        self.assertEqual(aborted["operation"], "am")
        self.assertEqual(gitops.status(".", str(repo))["operation"], "")
        self.assertEqual((repo / "f.txt").read_text(encoding="utf-8").replace("\r\n", "\n"),
                         "main\n")

    def test_a_conflicted_git_am_continues_after_the_patch_is_resolved(self):
        """冲突解决并 git add 之后，git am --continue 把补丁应用完。"""
        repo = self._am_conflict_repo("am-continue")
        self.fx.write(repo, "f.txt", "both\n")
        run("add", "f.txt", cwd=repo, env=self.fx.env)
        done = gitops.git_operation(".", "continue", str(repo))
        self.assertTrue(done["done"], done)
        self.assertEqual(gitops.status(".", str(repo))["operation"], "")
        self.assertEqual(run("log", "-1", "--format=%s", cwd=repo, env=self.fx.env).stdout.strip(),
                         "feat: topic")

    def _am_conflict_repo(self, name):
        """A repo stopped mid-`git am` by a patch that touches an already-changed line."""
        repo = self.fx.root / name
        run("init", "-b", "main", str(repo), env=self.fx.env)
        self.fx.write(repo, "f.txt", "base\n")
        run("add", "f.txt", cwd=repo, env=self.fx.env)
        run("commit", "-m", "feat: seed", cwd=repo, env=self.fx.env)
        run("checkout", "-b", "topic", cwd=repo, env=self.fx.env)
        self.fx.write(repo, "f.txt", "topic\n")
        run("commit", "-am", "feat: topic", cwd=repo, env=self.fx.env)
        patches = self.fx.root / f"{name}-patches"
        patches.mkdir(parents=True, exist_ok=True)
        run("format-patch", "-1", "-o", str(patches), cwd=repo, env=self.fx.env)
        run("checkout", "main", cwd=repo, env=self.fx.env)
        self.fx.write(repo, "f.txt", "main\n")
        run("commit", "-am", "feat: main", cwd=repo, env=self.fx.env)
        patch = next(patches.glob("*.patch"))
        stopped = run("am", str(patch), cwd=repo, env=self.fx.env, check=False)
        self.assertNotEqual(stopped.returncode, 0, stopped.stdout + stopped.stderr)
        return repo

    def test_a_refused_commit_leaves_the_index_untouched(self):
        """拒绝必须发生在第一次写之前：失败的提交不许把选中的路径暂存掉。"""
        repo = self.fx.root / "index-guard"
        run("init", "-b", "main", str(repo), env=self.fx.env)
        self.fx.write(repo, "a.txt", "one\n")
        self.fx.write(repo, "b.txt", "one\n")
        run("add", ".", cwd=repo, env=self.fx.env)
        run("commit", "-m", "feat: seed", cwd=repo, env=self.fx.env)
        self.fx.write(repo, "a.txt", "a changed\n")
        self.fx.write(repo, "b.txt", "b changed\n")
        run("add", "b.txt", cwd=repo, env=self.fx.env)  # staged by hand, outside the selection
        before = [(entry["code"], entry["path"]) for entry in gitops._dirty(repo)]
        before_staged = gitops._staged_paths(repo)
        with self.assertRaises(gitops.GitOpsError) as ctx:
            gitops.commit(".", ["a.txt"], "fix(a): 改 a", str(repo))
        self.assertIn("outside the selected paths", str(ctx.exception))
        self.assertEqual([(entry["code"], entry["path"]) for entry in gitops._dirty(repo)], before,
                         "被拒绝的提交改动了索引")
        self.assertEqual(gitops._staged_paths(repo), before_staged)

    def test_a_trailing_slash_is_the_same_selection(self):
        """`dir/` 是 git 的目录写法：它同样要匹配 `dir` 这个条目本身，不只是它下面的文件。"""
        self.assertTrue(gitops._in_scope("subs/lib", ["subs/lib/"]))
        self.assertTrue(gitops._in_scope("subs/lib/a.txt", ["subs/lib/"]))
        self.assertTrue(gitops._in_scope("subs/lib/", ["subs/lib"]))
        self.assertFalse(gitops._in_scope("subs/libx", ["subs/lib/"]))

    def test_commit_a_gitlink_selected_with_a_trailing_slash(self):
        """尾斜杠的 gitlink 选择也要先提交子模块，再记录父指针。"""
        probe = self.fx._clone(self.fx.origin, "slash-gitlink")
        run("submodule", "update", "--init", "--recursive", cwd=probe, env=self.fx.env)
        sub = probe / "subs" / "lib"
        run("checkout", "-B", "main", cwd=sub, env=self.fx.env)
        self.fx.write(sub, "sub.txt", "slash\n")
        result = gitops.commit(".", ["subs/lib/"], "", str(probe), FakeLlm())
        self.assertEqual(result["header"], "chore(submodule): 更新 lib 子模块指针")
        self.assertEqual([entry["path"] for entry in result["submodules"]], ["subs/lib"], result)
        self.assertEqual(run("status", "--porcelain", cwd=sub, env=self.fx.env).stdout.strip(), "")
        self.assertEqual(run("status", "--porcelain", cwd=probe, env=self.fx.env).stdout.strip(), "")

    def test_every_loaded_copy_shares_one_repo_lock_table(self):
        """面板后端按路径再执行一次 gitops.py：锁表必须是同一份，否则并发提交照样撞 index.lock。"""
        spec = importlib.util.spec_from_file_location(
            "hermes_gitops_core_probe", Path(PLUGIN_DIR) / "gitops.py")
        assert spec is not None and spec.loader is not None
        second = importlib.util.module_from_spec(spec)
        sys.modules[spec.name] = second
        spec.loader.exec_module(second)
        self.assertIs(second._REPO_LOCKS, gitops._REPO_LOCKS)
        self.assertIs(second._SCAN_CACHE, gitops._SCAN_CACHE)
        self.assertIs(second.ENV_OVERRIDES, gitops.ENV_OVERRIDES)

        top, claimed = str(self.fx.work), []

        def contend():
            try:
                with second._repo_lock(top):
                    claimed.append("acquired")
            except gitops.GitOpsError:
                claimed.append("refused")

        with gitops._repo_lock(top):
            worker = threading.Thread(target=contend)
            worker.start()
            worker.join(0.4)
            self.assertEqual(claimed, [], "第二份模块必须等同一把锁")
        worker.join(5)
        self.assertEqual(claimed, ["acquired"])

    # ── regression: the two remaining findings (push probe, REST budget) ──

    def test_a_published_submodule_never_asks_for_its_remote(self):
        """已发布的子模块没有东西可推：不该再为它付一个 `git remote` 探测（N 个模块 × 每次推送）。"""
        work = str(self.fx.work)
        run("submodule", "update", "--init", "--recursive", cwd=work, env=self.fx.env)
        sub = self.fx.work / "subs" / "lib"
        run("checkout", "main", cwd=sub, env=self.fx.env)
        run("branch", "--set-upstream-to=origin/main", "main", cwd=sub, env=self.fx.env)

        calls = []
        real = gitops._run

        def spy(args, cwd=None, timeout=60):
            calls.append(args[0])
            return real(args, cwd, timeout)

        gitops._run = spy
        try:
            out = gitops._push_submodules(work)
        finally:
            gitops._run = real
        entry = [e for e in out if e["path"] == "subs/lib"][0]
        # already published: answered from the status read alone
        self.assertEqual(entry, {"path": "subs/lib", "branch": "main"}, out)
        self.assertNotIn("remote", calls, calls)

    def test_a_rest_budget_never_starts_a_command_it_cannot_wait_for(self):
        """REST 门有总预算：时间用完就不再起新的 git 进程，而是返回一个能读懂的失败。"""
        work = str(self.fx.work)
        gitops.status(".", work)  # warm the toplevel cache, so the refusal comes from the budget
        with self.assertRaises(gitops.GitOpsError) as ctx:
            with gitops.budget("status", 0.01):
                gitops.status(".", work)
        self.assertIn("budget", str(ctx.exception))
        self.assertIn("retry", str(ctx.exception))

    def test_a_budgeted_command_returns_when_the_budget_expires(self):
        """预算到点就要返回：杀掉 git 后不能等管道 EOF，否则一个卡住的传输子进程会把调用拖过期限。"""
        repo = self.fx.root / "budget-return"
        run("init", "-b", "main", str(repo), env=self.fx.env)
        self.fx.write(repo, "f.txt", "x\n")
        run("add", "f.txt", cwd=repo, env=self.fx.env)
        run("commit", "-m", "feat: seed", cwd=repo, env=self.fx.env)
        run("config", "alias.slow", "!sleep 5", cwd=repo, env=self.fx.env)  # a grandchild holds the pipes
        started = time.monotonic()
        with self.assertRaises(gitops.GitOpsError) as ctx:
            with gitops.budget("push", 0.6):
                gitops._run(["slow"], cwd=str(repo), timeout=60)
        spent = time.monotonic() - started
        self.assertIn("budget", str(ctx.exception))
        self.assertLess(spent, 3.0, f"预算到点后必须马上返回（实际 {spent:.1f}s）")

    def test_a_nested_budget_never_extends_the_outer_one(self):
        """嵌套的作用域只能收紧期限：内层拿到更长的秒数也不能把外层延后。"""
        with gitops.budget("outer", 5):
            deadline = gitops._DEADLINE.scope["at"]
            with gitops.budget("inner", 60):
                self.assertEqual(gitops._DEADLINE.scope["at"], deadline)
                self.assertEqual(gitops._DEADLINE.scope["label"], "outer")
        self.assertIsNone(getattr(gitops._DEADLINE, "scope", None))

    def test_the_pane_waits_longer_than_the_rest_budget(self):
        """面板的 POST 超时是后端预算的兜底：必须严格更长，否则又会把还在跑的操作报成失败。"""
        import re
        js = (PLUGIN_DIR / "desktop" / "plugin.js").read_text(encoding="utf-8")
        post_ms = int(re.findall(r"^const POST_TIMEOUT = (\d+)$", js, re.M)[0])
        self.assertGreater(post_ms, gitops.REST_BUDGET * 1000)
        self.assertGreaterEqual(post_ms - gitops.REST_BUDGET * 1000, 10_000,
                                "留出回程与 JSON 的余量")
        get_ms = int(re.findall(r"^const GET_TIMEOUT = (\d+)$", js, re.M)[0])
        self.assertGreater(get_ms, gitops.GET_BUDGET * 1000)
        self.assertGreaterEqual(get_ms - gitops.GET_BUDGET * 1000, 5_000,
                                "GET 也要留出回程余量")

    def test_hot_reload_does_not_log_success_when_reload_fails(self):
        """reload 抛错时只保留 warning，不能再声称 reloaded。"""
        from unittest import mock
        plugin = load_plugin()
        real_path, real_mtime = plugin._GITOPS_PATH, plugin._gitops_mtime[0]
        try:
            setattr(plugin, "_GITOPS_PATH", str(PLUGIN_DIR / "gitops.py"))
            plugin._gitops_mtime[0] = (0, 0)
            with mock.patch.object(plugin.importlib, "reload",
                                   side_effect=ImportError("boom")) as reload_mock:
                with mock.patch.object(plugin.logger, "info") as info:
                    with mock.patch.object(plugin.logger, "warning") as warning:
                        core = plugin._gitops_hot()
            self.assertIs(core, plugin.gitops)
            self.assertTrue(reload_mock.called)
            self.assertTrue(warning.called, "reload 失败必须保留 warning")
            self.assertFalse([c for c in info.call_args_list if "reloaded" in str(c)],
                             info.call_args_list)
        finally:
            setattr(plugin, "_GITOPS_PATH", real_path)
            plugin._gitops_mtime[0] = real_mtime

    def test_scan_fresh_writes_its_new_table_back_to_the_walk_cache(self):
        """fresh 刷新后紧接着的普通 scan / resolve 必须看到新仓库（新表写回同 key）。"""
        root = Path(tempfile.mkdtemp(prefix="gitops-fresh-cache-"))
        try:
            first = root / "app"
            first.mkdir()
            run("init", "-b", "main", str(first), env=self.fx.env)
            gitops._SCAN_CACHE.clear()
            self.assertEqual(gitops.scan([str(root)], 6, True)["count"], 1)
            later = root / "later" / "app2"
            later.mkdir(parents=True)
            run("init", "-b", "main", str(later), env=self.fx.env)
            self.assertEqual(gitops.scan([str(root)], 6, True, fresh=True)["count"], 2)
            self.assertEqual(gitops.scan([str(root)], 6, True)["count"], 2,
                             "fresh 之后普通 scan 必须看到新仓库")
            resolved = gitops.resolve_repo("app2", str(root))
            self.assertTrue(resolved.replace(os.sep, "/").endswith("/app2"), resolved)
        finally:
            gitops._SCAN_CACHE.clear()
            shutil.rmtree(root, ignore_errors=True)

    def test_resolve_repo_reuses_the_scan_cache_across_cwd_spellings(self):
        """resolve_repo 的短名扫描用归一化 cwd 作键：尾部斜杠不能二次全盘 walk。"""
        root = Path(tempfile.mkdtemp(prefix="gitops-resolve-cache-"))
        calls = []
        real_scan = gitops._scan_roots
        try:
            repo = root / "deep" / "app"
            repo.mkdir(parents=True)
            run("init", "-b", "main", str(repo), env=self.fx.env)
            gitops._SCAN_CACHE.clear()

            def counting(roots, depth=6):
                calls.append((list(roots), depth))
                return real_scan(roots, depth)

            gitops._scan_roots = counting
            try:
                self.assertEqual(
                    gitops.scan([str(root)], gitops.MAX_SCAN_DEPTH, True)["count"], 1)
                self.assertEqual(len(calls), 1, calls)
                resolved = gitops.resolve_repo("app", str(root) + os.sep)
                self.assertTrue(resolved.replace(os.sep, "/").endswith("/deep/app"), resolved)
                self.assertEqual(len(calls), 1, "resolve_repo 必须复用 scan 的 walk 结果")
            finally:
                gitops._scan_roots = real_scan
        finally:
            gitops._SCAN_CACHE.clear()
            shutil.rmtree(root, ignore_errors=True)

    def test_add_refusal_reads_submodules_once_for_many_paths(self):
        """30 个路径 + 被忽略文件 add 失败时，.gitmodules 探测不能每条路径 spawn 一次。"""
        root = Path(tempfile.mkdtemp(prefix="gitops-subcount-"))
        try:
            repo = root / "r"
            run("init", "-b", "main", str(repo), env=self.fx.env)
            self.fx.write(repo, ".gitignore", "*.ignored\n")
            run("add", ".gitignore", cwd=repo, env=self.fx.env)
            run("commit", "-m", "chore: ignore", cwd=repo, env=self.fx.env)
            names = []
            for i in range(30):
                name = f"f{i}.txt"
                self.fx.write(repo, name, f"{i}\n")
                names.append(name)
            self.fx.write(repo, "skip.ignored", "x\n")
            calls = []
            real = gitops._run

            def spy(args, cwd=None, timeout=60):
                calls.append(list(args))
                return real(args, cwd, timeout)

            gitops._run = spy
            try:
                with self.assertRaises(gitops.GitOpsError) as ctx:
                    gitops.commit(".", names + ["skip.ignored"], "feat: 批量提交", str(repo))
            finally:
                gitops._run = real
            self.assertIn("ignored", str(ctx.exception).lower())
            configs = [a for a in calls if a and a[0] == "config"]
            self.assertLessEqual(len(configs), 1, configs)
        finally:
            shutil.rmtree(root, ignore_errors=True)

    def test_pull_many_discovery_runs_no_status_probes(self):
        """pull_many 发现阶段只 walk + 磁盘判定：N 个仓库只付 pull 自己的 N 次 status。"""
        root = Path(tempfile.mkdtemp(prefix="gitops-pull-many-"))
        try:
            for name in ("one", "two", "three"):
                repo = root / name
                run("init", "-b", "main", str(repo), env=self.fx.env)
                self.fx.write(repo, "a.txt", "a\n")
                run("add", "a.txt", cwd=repo, env=self.fx.env)
                run("commit", "-m", "feat: seed", cwd=repo, env=self.fx.env)
            gitops._SCAN_CACHE.clear()
            calls = []
            real = gitops._run

            def spy(args, cwd=None, timeout=60):
                calls.append(args[0])
                return real(args, cwd, timeout)

            gitops._run = spy
            try:
                out = gitops.pull_many([str(root)], str(root), "ff", False)
            finally:
                gitops._run = real
            self.assertEqual(out["scanned"], 3, out)
            self.assertEqual(calls.count("status"), 3, calls)
            self.assertEqual(out["status"], "failed", out)
            with self.assertRaises(gitops.GitOpsError) as ctx:
                gitops.pull_many([], str(root))
            self.assertIn("no roots", str(ctx.exception))
        finally:
            gitops._SCAN_CACHE.clear()
            shutil.rmtree(root, ignore_errors=True)

    def test_failed_add_rolls_back_partial_staging(self):
        """git add 先暂存合法路径再对被忽略路径报错：提交被拒后索引必须恢复原样。"""
        root = Path(tempfile.mkdtemp(prefix="gitops-rollback-"))
        try:
            repo = root / "r"
            run("init", "-b", "main", str(repo), env=self.fx.env)
            self.fx.write(repo, ".gitignore", "*.ignored\n")
            self.fx.write(repo, "a.txt", "a\n")
            self.fx.write(repo, "b.txt", "b\n")
            run("add", ".", cwd=repo, env=self.fx.env)
            run("commit", "-m", "feat: seed", cwd=repo, env=self.fx.env)
            self.fx.write(repo, "a.txt", "a changed\n")
            self.fx.write(repo, "b.txt", "b changed\n")
            self.fx.write(repo, "skip.ignored", "x\n")
            with self.assertRaises(gitops.GitOpsError):
                gitops.commit(".", ["a.txt", "b.txt", "skip.ignored"],
                              "fix: 改两个文件", str(repo))
            status_lines = run("status", "--porcelain", cwd=repo,
                               env=self.fx.env).stdout.splitlines()
            self.assertTrue(status_lines, "two modified files must still be dirty")
            self.assertTrue(all(line[0] == " " for line in status_lines), status_lines)
            self.assertEqual(gitops._staged_paths(str(repo)), [])
        finally:
            shutil.rmtree(root, ignore_errors=True)

    def test_failed_add_keeps_changes_staged_before_the_commit(self):
        """失败回滚只撤销这次 add 新暂存的路径，原先已暂存的改动不能被清掉。"""
        root = Path(tempfile.mkdtemp(prefix="gitops-rollback-pre-"))
        try:
            repo = root / "r"
            run("init", "-b", "main", str(repo), env=self.fx.env)
            self.fx.write(repo, ".gitignore", "*.ignored\n")
            self.fx.write(repo, "a.txt", "a\n")
            self.fx.write(repo, "b.txt", "b\n")
            run("add", ".", cwd=repo, env=self.fx.env)
            run("commit", "-m", "feat: seed", cwd=repo, env=self.fx.env)
            self.fx.write(repo, "a.txt", "staged a\n")
            run("add", "a.txt", cwd=repo, env=self.fx.env)
            self.fx.write(repo, "b.txt", "b changed\n")
            self.fx.write(repo, "skip.ignored", "x\n")
            with self.assertRaises(gitops.GitOpsError):
                gitops.commit(".", ["a.txt", "b.txt", "skip.ignored"],
                              "fix: 尝试提交", str(repo))
            self.assertEqual(gitops._staged_paths(str(repo)), ["a.txt"])
            status_lines = run("status", "--porcelain", cwd=repo,
                               env=self.fx.env).stdout.splitlines()
            self.assertIn("M  a.txt", status_lines)
            self.assertIn(" M b.txt", status_lines)
        finally:
            shutil.rmtree(root, ignore_errors=True)

    def test_log_keeps_a_subject_with_unicode_line_separators(self):
        """commit subject 里的 U+2028/U+0085 不能被 splitlines 拆行截断。"""
        root = Path(tempfile.mkdtemp(prefix="gitops-log-uleb-"))
        try:
            repo = root / "r"
            run("init", "-b", "main", str(repo), env=self.fx.env)
            self.fx.write(repo, "a.txt", "a\n")
            run("add", "a.txt", cwd=repo, env=self.fx.env)
            run("commit", "-m", "feat: seed", cwd=repo, env=self.fx.env)
            self.fx.write(repo, "a.txt", "a changed\n")
            subject = "feat: 保留\u2028与\u0085分隔"
            gitops.commit(".", ["a.txt"], subject, str(repo))
            out = gitops.log(".", 5, str(repo))
            self.assertEqual(out["commits"][0]["subject"], subject, out)
        finally:
            shutil.rmtree(root, ignore_errors=True)

    def test_submodule_branches_keeps_a_path_with_unicode_line_separator(self):
        """submodule foreach 的输出按换行切：路径里的 U+2028 不能把一行撕成两行。"""
        real = gitops._run
        path = "subs/line\u2028sep"
        output = f"{path}|main\n"
        gitops._run = lambda args, cwd=None, timeout=60: subprocess.CompletedProcess(
            ["git"], 0, output, "")
        try:
            branches = gitops._submodule_branches(str(self.fx.work))
        finally:
            gitops._run = real
        self.assertEqual(branches, {path: "main"}, branches)

    def test_toplevel_cache_notices_a_nested_init(self):
        """子目录先被缓存成父仓库后，在那里 git init 必须立刻解析到新根。"""
        root = Path(tempfile.mkdtemp(prefix="gitops-nested-cache-"))
        try:
            parent = root / "parent"
            parent.mkdir()
            run("init", "-b", "main", str(parent), env=self.fx.env)
            nested = parent / "nested"
            nested.mkdir()
            (nested / "b.txt").write_text("b\n", encoding="utf-8")
            gitops._TOPLEVEL_CACHE.pop(os.path.normcase(os.path.normpath(str(nested))), None)
            self.assertEqual(os.path.normcase(gitops.toplevel(str(nested))),
                             os.path.normcase(gitops._canon(str(parent))))
            run("init", "-b", "main", str(nested), env=self.fx.env)
            self.assertEqual(os.path.normcase(gitops.toplevel(str(nested))),
                             os.path.normcase(gitops._canon(str(nested))))
            status = gitops.status(str(nested), str(root))
            self.assertEqual(os.path.normcase(status["path"]),
                             os.path.normcase(gitops._canon(str(nested))))
        finally:
            shutil.rmtree(root, ignore_errors=True)

    def test_text_diff_uses_git_paths_for_mixed_binary_rename_and_patch_lines(self):
        """文件名由 Git 输出，中文、纯重命名、二进制和貌似文件头的正文都不会误判。"""
        repo = self.fx.root / "mixed-diff"
        run("init", "-b", "main", str(repo), env=self.fx.env)
        self.fx.write(repo, "文件.txt", "original\n")
        self.fx.write(repo, "old", "rename me\n")
        self.fx.write(repo, "a and b.bin", "\0before")
        run("add", "文件.txt", "old", "a and b.bin", cwd=repo, env=self.fx.env)
        run("commit", "-m", "feat: original files", cwd=repo, env=self.fx.env)
        run("mv", "old", "new name", cwd=repo, env=self.fx.env)
        self.fx.write(repo, "文件.txt", "++ b/phantom\n")
        self.fx.write(repo, "a and b.bin", "\0after")
        run("add", "文件.txt", "a and b.bin", cwd=repo, env=self.fx.env)
        self.assertEqual(gitops.text_diff(".", [], str(repo))["files"], [])
        with patch.object(gitops, "_run", wraps=gitops._run) as calls:
            result = gitops.text_diff(".", [], str(repo), staged=True)
        self.assertEqual(calls.call_count, 1)
        self.assertEqual(set(result["files"]), {"文件.txt", "new name", "a and b.bin"})
        self.assertEqual(result["diff"], run("diff", "--cached", cwd=repo, env=self.fx.env).stdout)
        self.assertIn("+++ b/phantom", result["diff"])
        with (patch.object(gitops, "PATH_ARG_BUDGET", 12),
              patch.object(gitops, "DIFF_BUDGET", 40)):
            clipped = gitops.text_diff(".", ["文件.txt", "a and b.bin"], str(repo), staged=True)
        self.assertEqual(clipped["files"], ["文件.txt", "a and b.bin"])
        self.assertEqual(len(clipped["diff"]), 40)
        self.assertTrue(clipped["truncated"])

    def test_pull_resolves_a_remote_name_that_contains_a_slash(self):
        """upstream 为 foo/bar/main 时必须 fetch foo/bar，不能猜成 foo；旁边一个坏远端也不能拖死 pull。"""
        origin = self.fx._bare("slash-remote-origin.git")
        seed = self.fx._clone(self.fx.origin, "slash-remote-seed")
        run("remote", "set-url", "origin", str(origin), cwd=seed, env=self.fx.env)
        run("push", "-u", "origin", "main", cwd=seed, env=self.fx.env)
        repo = self.fx._clone(origin, "slash-remote-work")
        run("remote", "rename", "origin", "foo/bar", cwd=repo, env=self.fx.env)
        run("remote", "add", "dead", str(self.fx.root / "missing-slash.git"),
            cwd=repo, env=self.fx.env)
        self.fx.write(seed, "slash.txt", "2\n")
        run("add", "slash.txt", cwd=seed, env=self.fx.env)
        run("commit", "-m", "feat: slash remote", cwd=seed, env=self.fx.env)
        run("push", "origin", "HEAD", cwd=seed, env=self.fx.env)
        pulled = gitops.pull(".", str(repo), "ff", False)
        self.assertEqual(pulled["remote"], "foo/bar", pulled)
        self.assertGreaterEqual(pulled["pulled"], 1, pulled)
        self.assertEqual((repo / "slash.txt").read_text(encoding="utf-8"), "2\n")

    def test_push_verifies_a_url_valued_push_remote(self):
        """pushRemote 填 URL 时没有 refs/remotes 项，必须向该 URL ls-remote 校验。"""
        origin = self.fx._bare("url-push-origin.git")
        repo = self.fx._clone(self.fx.origin, "url-pushremote")
        run("remote", "set-url", "origin", str(origin), cwd=repo, env=self.fx.env)
        run("push", "-u", "origin", "main", cwd=repo, env=self.fx.env)
        self.fx.write(repo, "url-push.txt", "u\n")
        gitops.commit(".", ["url-push.txt"], "feat: url push", str(repo))
        url = str(origin).replace("\\", "/")
        run("config", "branch.main.pushRemote", url, cwd=repo, env=self.fx.env)
        pushed = gitops.push(".", str(repo))
        self.assertTrue(pushed["verified"], pushed)
        self.assertEqual(pushed["ahead_after"], 0, pushed)

    def test_explicit_pull_and_set_remote_follow_the_upstream_branch_name(self):
        """本地 master 跟踪 origin/main：显式 pull / set_remote 必须对着 main，不能找 master。"""
        repo = self.fx._clone(self.fx.origin, "rename-track")
        run("branch", "-m", "master", cwd=repo, env=self.fx.env)
        run("branch", "-u", "origin/main", cwd=repo, env=self.fx.env)
        pulled = gitops.pull(".", str(repo), "ff", False, "origin")
        self.assertEqual(pulled["remote"], "origin", pulled)
        switched = gitops.set_remote(".", "origin", str(repo))
        self.assertEqual(switched["upstream"], "origin/main", switched)

    def test_pull_and_set_remote_on_another_remote_use_the_local_branch_name(self):
        """本地 master 跟踪 origin/main：pull / set_remote 另一个远端 backup 用同名 master（同 _push 规则）。"""
        repo = self.fx._clone(self.fx.origin, "other-remote-name")
        run("branch", "-m", "master", cwd=repo, env=self.fx.env)
        run("branch", "-u", "origin/main", cwd=repo, env=self.fx.env)
        backup = self.fx._bare("other-remote-name-backup.git")
        run("remote", "add", "backup", str(backup), cwd=repo, env=self.fx.env)
        run("push", "backup", "master", cwd=repo, env=self.fx.env)
        other = self.fx.root / "other-remote-name-other"
        run("clone", "-b", "master", str(backup), str(other), env=self.fx.env)
        # The shared origin already has b.txt after test_commit_push_verified.
        (other / "backup-only.txt").write_text("b\n", encoding="utf-8")
        run("add", "backup-only.txt", cwd=other, env=self.fx.env)
        run("commit", "-m", "feat: backup 上的新提交", cwd=other, env=self.fx.env)
        run("push", "origin", "master", cwd=other, env=self.fx.env)
        pulled = gitops.pull(".", str(repo), "ff", False, "backup")
        self.assertEqual(pulled["pulled"], 1, pulled)
        self.assertEqual(run("rev-parse", "--abbrev-ref", "@{u}", cwd=repo,
                             env=self.fx.env).stdout.strip(), "origin/main")
        switched = gitops.set_remote(".", "backup", str(repo))
        self.assertEqual(switched["upstream"], "backup/master", switched)
        self.assertEqual(switched["push_remote"], "backup", switched)

    def test_switch_remote_branch_creates_a_local_name_that_starts_with_a_dash(self):
        """远程分支 origin/-f 必须能建成同名本地分支，-f 不能被当成 git 选项。"""
        repo = self.fx._clone(self.fx.origin, "dash-remote-create")
        sha = run("rev-parse", "HEAD", cwd=repo, env=self.fx.env).stdout.strip()
        run("update-ref", "refs/remotes/origin/-f", sha, cwd=repo, env=self.fx.env)
        try:
            out = gitops.switch_remote_branch(".", "origin/-f", str(repo))
            self.assertEqual(out["branch"], "-f", out)
            self.assertTrue(out["created"], out)
        finally:
            run("switch", "--", "main", cwd=repo, env=self.fx.env, check=False)
            run("update-ref", "-d", "refs/heads/-f", cwd=repo, env=self.fx.env, check=False)

    def test_tool_depth_zero_is_not_rewritten_to_the_default(self):
        """depth=0 是合法扫描深度，不能被 `or 6` 改成默认值。"""
        plugin = load_plugin()
        seen = []
        real = plugin.gitops.scan

        def spy(roots, depth=6, submodules=True, **kwargs):
            seen.append(depth)
            return {"roots": roots, "count": 0, "repos": []}

        plugin.gitops.scan = spy
        try:
            plugin.register(_RegisterCtx())
            handler = _RegisterCtx.last["git_repos"]
            handler({"roots": [str(self.fx.work)], "depth": 0})
        finally:
            plugin.gitops.scan = real
        self.assertEqual(seen, [0], seen)


class _RegisterCtx:
    last = {}

    def session_cwd(self):
        return "."

    def register_tool(self, name, **kwargs):
        _RegisterCtx.last[name] = kwargs["handler"]

    def emit_to_session(self, *args, **kwargs):
        return False


if __name__ == "__main__":
    unittest.main(verbosity=2)
