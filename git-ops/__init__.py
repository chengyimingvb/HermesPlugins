"""git-ops — deterministic git tools for Hermes.

Ten tools, one repo per call. Discovery (`git_repos`) lists every work tree under a
root including submodules; commit/push/pull/discard act on the repo you name — a commit
also steps into a selected submodule to commit its work before recording the gitlink, and
a push sends a selected submodule's commits before the parent's gitlink. `git_operation`
finishes what a conflicted pull, merge, rebase or `git am` left in flight; every other verb
refuses while an operation is unfinished.
"""

from __future__ import annotations

import importlib
import json
import logging
import os

from . import gitops

logger = logging.getLogger(__name__)

# ── hot reload ────────────────────────────────────────────────────────────
# The dashboard half re-imports gitops.py per request (``plugin_api._load_gitops``); the
# tools have to agree with it, or an edit is live in the pane while the plugin host keeps
# calling the module it imported at start-up — until the host restarts. One stat per call;
# the file is compiled before it is swapped in, so a half-saved buffer keeps working.
_GITOPS_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), "gitops.py")


def _gitops_stamp():
    """``(mtime_ns, size)`` of gitops.py — same grain the dashboard reload uses."""
    try:
        st = os.stat(_GITOPS_PATH)
        return (st.st_mtime_ns, st.st_size)
    except OSError:
        return (0, 0)


_gitops_mtime = [_gitops_stamp()]
# Module state a reload must not throw away: live repo locks, both caches, and the sandbox
# hook tests and embedders use. They are aliases of gitops_state.py now — shared by every
# loaded copy of gitops.py — so this restore is a no-op for a current module and keeps a
# pre-state-module copy working.
_GITOPS_STATE = ("_REPO_LOCKS", "_LOCKS_GUARD", "_TOPLEVEL_CACHE", "_SCAN_CACHE",
                 "_SCAN_GUARD", "ENV_OVERRIDES", "_TRACE")


def _gitops_hot():
    """``gitops``, re-imported when gitops.py changed on disk."""
    stamp = _gitops_stamp()
    if stamp == _gitops_mtime[0]:
        return gitops
    _gitops_mtime[0] = stamp
    try:
        with open(_GITOPS_PATH, encoding="utf-8") as handle:
            compile(handle.read(), _GITOPS_PATH, "exec")
    except (OSError, SyntaxError) as exc:
        logger.warning("git-ops: gitops.py not reloadable yet (%s); keeping the loaded module", exc)
        return gitops
    keep = {name: getattr(gitops, name) for name in _GITOPS_STATE if hasattr(gitops, name)}
    reloaded = False
    try:
        importlib.reload(gitops)
        reloaded = True
    except Exception as exc:  # noqa: BLE001 - an import-time error must not disable the tools
        logger.warning("git-ops: gitops.py reload failed (%s); keeping the loaded module", exc)
    for name, value in keep.items():
        setattr(gitops, name, value)
    if reloaded:
        logger.info("git-ops: reloaded gitops.py")
    return gitops

# ── change notifications ─────────────────────────────────────────────────
# The desktop pane acts on one repo at a time and polls its status with a backoff. An
# agent-side commit/push/pull/discard would otherwise sit unseen until that poll came
# round. Every mutating tool therefore pushes ``plugin.git-ops.<kind>`` onto the running
# session's event stream (``ctx.emit_to_session``); the pane subscribes with
# ``ctx.onEvent`` and refreshes at once. Fire-and-forget: no viewer, no authority or a
# dead socket is never a tool failure.

_EVENT_KEYS = ("sha", "short", "header", "branch", "upstream", "pulled", "status", "scanned",
               "operation", "action")


def _session_id() -> str:
    """The runtime session id of the turn this tool call runs in, ``""`` outside one."""
    try:
        from gateway.session_context import get_session_env
        found = get_session_env("HERMES_SESSION_ID", "")
    except Exception:  # no gateway process (tests, CLI one-shot): env is the fallback
        found = ""
    return found or os.environ.get("HERMES_SESSION_ID", "")


def _notify(ctx, kind: str, data: dict) -> None:
    """Tell the session's viewers that one repo changed. Never raises."""
    payload = {"kind": kind, "repo": str(data.get("path") or "")}
    for key in _EVENT_KEYS:
        if data.get(key) is not None:
            payload[key] = data[key]
    session_id = _session_id()
    delivered = False
    if session_id:
        try:
            delivered = bool(ctx.emit_to_session(session_id, kind, payload))
        except Exception as exc:  # noqa: BLE001 - a lost frame is not a failed commit
            logger.debug("git-ops: %s event not delivered: %s", kind, exc)
    if not delivered:
        _broadcast(kind, payload)


def _broadcast(kind: str, payload: dict) -> None:
    """Fallback when the session door is unavailable: ``plugins.isolation: host`` leaves the
    plugin process without the turn's session id, and a call outside a desktop session has no
    stream to land on. Fanning out to every connected window is then the only way the pane
    hears about it; the pane itself drops frames for another repo."""
    try:
        from hermes_cli.plugin_events import broadcast_plugin_event
        broadcast_plugin_event("git-ops", kind, payload)
    except Exception as exc:  # noqa: BLE001 - no gateway in this process (tests, CLI tooling)
        logger.debug("git-ops: %s broadcast not delivered: %s", kind, exc)


def _notifying(ctx, kind: str, fn, *args, **kwargs) -> str:
    """``envelope`` for one mutating call, plus the change event when it succeeded."""
    text = _gitops_hot().envelope(fn, *args, **kwargs)
    try:
        answer = json.loads(text)
    except ValueError:
        return text
    if answer.get("ok"):
        data = answer.get("data")
        _notify(ctx, kind, data if isinstance(data, dict) else {})
    return text


_REPO = {"type": "string",
         "description": "Repo: absolute path, path relative to the session cwd, or a short name "
                        "findable under the session cwd. Omit to use the cwd's own work tree."}
_PATHS = {"type": "array", "items": {"type": "string"},
          "description": "Explicit paths relative to the repo root. No '.', '-A' or globs."}

_TOOLS = [
    ("git_repos", {
        "name": "git_repos",
        "description": "List every git work tree under one or more roots, submodules included. "
                       "Each entry reports kind (main/submodule), parent, branch, upstream, "
                       "ahead/behind and dirty count; a work tree git cannot read comes back "
                       "with 'error' on the entry. Start here for multi-repo work.",
        "parameters": {"type": "object", "properties": {
            "roots": {"type": "array", "items": {"type": "string"},
                      "description": "Directories to scan, relative to the session cwd or absolute. "
                                     "Omit to scan the session cwd."},
            "depth": {"type": "integer", "description": "Max depth below each root (default 6)."},
            "submodules": {"type": "boolean", "description": "Include submodule work trees (default true)."},
        }},
    }, "📂"),
    ("git_status", {
        "name": "git_status",
        "description": "State of one repo: branch, detached flag, upstream, ahead/behind, gone "
                       "upstream, dirty files, index.lock. Read-only.",
        "parameters": {"type": "object", "properties": {"repo": _REPO}},
    }, "📊"),
    ("git_diff", {
        "name": "git_diff",
        "description": "Unified diff of one repo (or of explicit paths). Read-only; truncated at "
                       "12000 chars. Use 'staged' for the index instead of the work tree.",
        "parameters": {"type": "object", "properties": {
            "repo": _REPO,
            "paths": _PATHS,
            "staged": {"type": "boolean", "description": "Diff the index against HEAD."},
        }},
    }, "🔍"),
    ("git_log", {
        "name": "git_log",
        "description": "Recent commits of one repo as {sha, date, subject}. Read-only; "
                       "the quickest way to read the house commit style.",
        "parameters": {"type": "object", "properties": {
            "repo": _REPO,
            "limit": {"type": "integer", "description": "How many commits (default 20, max 200)."},
        }},
    }, "📜"),
    ("git_commit_info", {
        "name": "git_commit_info",
        "description": "Generate a Conventional Commits message from the selected diff, using the "
                       "user's own model. Nothing is staged or committed. Returns header/body/message.",
        "parameters": {"type": "object", "properties": {
            "repo": _REPO,
            "paths": _PATHS,
        }, "required": ["paths"]},
    }, "✍️"),
    ("git_commit", {
        "name": "git_commit",
        "description": "Stage explicit paths and commit. Omit 'message' to generate one automatically "
                       "(one extra model call). Message is validated before committing. Refuses when "
                       "the index already holds changes outside those paths. A selected submodule "
                       "whose work tree is dirty is committed inside itself first, then the parent "
                       "gitlink is committed (auto header 'chore(submodule): 更新 … 子模块指针' when "
                       "nothing but gitlinks staged AND the message was generated — an explicit "
                       "message is always the parent's); each inner commit is described from the "
                       "submodule's OWN diff, never from the parent's message, and is returned in "
                       "'submodules' as {path, repo, sha, short, files, message, generated}. "
                       "A detached submodule is refused.",
        "parameters": {"type": "object", "properties": {
            "repo": _REPO,
            "paths": _PATHS,
            "message": {"type": "string",
                        "description": "Full Conventional Commits message. Omit to auto-generate."},
        }, "required": ["paths"]},
    }, "✅"),
    ("git_push", {
        "name": "git_push",
        "description": "Push the current branch and prove it landed (HEAD == the pushed "
                       "remote branch). Picks the configured pushRemote on first push; "
                       "pass 'remote' to push there instead (validated against the repo's "
                       "remotes). Never forces.",
        "parameters": {"type": "object", "properties": {
            "repo": _REPO,
            "remote": {"type": "string",
                       "description": "Remote name to push to (default: the branch's push remote)."},
        }},
    }, "⬆️"),
    ("git_pull", {
        "name": "git_pull",
        "description": "Fetch, then fast-forward (default) or rebase the current branch, then sync "
                       "submodule URLs and initialise missing/detached submodules. A submodule "
                       "checked out on a branch stays on it. A diverged branch is refused unless "
                       "mode='rebase', which replays the local commits onto the upstream. A tag "
                       "force-moved on the remote is reported in 'warning' and never fails the pull. "
                       "Pass 'remote' to fetch and fast-forward onto <remote>/<branch> instead "
                       "of the branch's upstream (the upstream config is left untouched).",
        "parameters": {"type": "object", "properties": {
            "repo": _REPO,
            "remote": {"type": "string",
                       "description": "Remote name to pull from (default: the branch's upstream)."},
            "roots": {"type": "array", "items": {"type": "string"},
                      "description": "Batch mode: pull every repo under these roots (relative to "
                                     "session cwd or absolute), parents before their submodules."},
            "mode": {"type": "string", "enum": ["ff", "rebase"],
                     "description": "Default 'ff' (fast-forward only). 'rebase' also replays "
                                    "local commits when the branch has diverged."},
            "submodules": {"type": "boolean",
                                     "description": "Sync submodule URLs and init missing/detached ones; "
                                                    "on-branch submodules are left alone (default true)."},
            "depth": {"type": "integer",
                      "description": "Batch mode: how deep below each root to look (default 6, max 8)."},
        }},
    }, "⬇️"),
    ("git_operation", {
        "name": "git_operation",
        "description": "Finish the operation a conflicted pull, merge, rebase or `git am` left in flight. "
                       "action='continue' requires the conflicts already resolved and staged (git add) — "
                       "unresolved paths are refused by name; 'abort' restores the branch as it was before "
                       "the operation; 'skip' drops the single commit (or patch) being replayed "
                       "(rebase/cherry-pick/revert/am only). Each kind runs its own git command, so a "
                       "half-applied `git am` is finished with git am, not git rebase. "
                       "Until it is finished, git_commit / git_push / git_pull / git_discard all refuse.",
        "parameters": {"type": "object", "properties": {
            "repo": _REPO,
            "action": {"type": "string", "enum": ["continue", "abort", "skip"],
                       "description": "How to finish the operation."},
        }, "required": ["action"]},
    }, "🩹"),
    ("git_discard", {
        "name": "git_discard",
        "description": "Throw away work-tree changes for explicit paths (index and work tree back "
                       "to HEAD), and delete uncommitted new files picked with them (untracked, or "
                       "staged and never committed — unstaged first, then removed; files "
                       ".gitignore hides are not listed and never touched). Irreversible. A "
                       "selected directory expands to individual files, and directories the "
                       "deletion empties go too. A selected rename restores both sides. "
                       "'skipped' includes untracked nested repositories and unmatched paths. "
                       "'still_dirty' lists changes that could not be discarded.",
        "parameters": {"type": "object", "properties": {
            "repo": _REPO,
            "paths": _PATHS,
        }, "required": ["paths"]},
    }, "🧹"),
]


def register(ctx) -> None:
    if not gitops.GIT:
        logger.warning("git-ops: git executable not found; tools not registered")
        return

    def cwd() -> str:
        return ctx.session_cwd()

    def h_repos(args, **_kw):
        core = _gitops_hot()
        roots = args.get("roots") or ["."]
        depth = 6 if args.get("depth") is None else args["depth"]
        return core.envelope(core.scan, roots, depth,
                             bool(args.get("submodules", True)), cwd=cwd())

    def h_status(args, **_kw):
        core = _gitops_hot()
        return core.envelope(core.status, args.get("repo") or ".", cwd())

    def h_diff(args, **_kw):
        core = _gitops_hot()
        return core.envelope(core.text_diff, args.get("repo") or ".", args.get("paths") or [],
                             cwd(), bool(args.get("staged", False)))

    def h_log(args, **_kw):
        core = _gitops_hot()
        limit = 20 if args.get("limit") is None else args["limit"]
        return core.envelope(core.log, args.get("repo") or ".", limit, cwd())

    def h_info(args, **_kw):
        core = _gitops_hot()
        return core.envelope(core.commit_info, args.get("repo") or ".", args.get("paths") or [],
                             cwd(), ctx.llm)

    def h_commit(args, **_kw):
        core = _gitops_hot()
        return _notifying(ctx, "commit", core.auto_commit, args.get("repo") or ".",
                          args.get("paths") or [], args.get("message") or "", cwd(), ctx.llm)

    def h_push(args, **_kw):
        core = _gitops_hot()
        return _notifying(ctx, "push", core.push, args.get("repo") or ".", cwd(),
                          args.get("remote") or "")

    def h_pull(args, **_kw):
        core = _gitops_hot()
        mode = args.get("mode") or "ff"
        submodules = bool(args.get("submodules", True))
        if args.get("roots") is not None:
            return _notifying(ctx, "pull", core.pull_many, args["roots"], cwd(), mode,
                              submodules, 6 if args.get("depth") is None else args["depth"])
        return _notifying(ctx, "pull", core.pull, args.get("repo") or ".", cwd(), mode, submodules,
                          args.get("remote") or "")

    def h_discard(args, **_kw):
        core = _gitops_hot()
        return _notifying(ctx, "discard", core.discard, args.get("repo") or ".",
                          args.get("paths") or [], cwd())

    def h_operation(args, **_kw):
        core = _gitops_hot()
        return _notifying(ctx, "operation", core.git_operation, args.get("repo") or ".",
                          args.get("action") or "", cwd())

    handlers = {"git_repos": h_repos, "git_status": h_status, "git_diff": h_diff,
                "git_log": h_log, "git_commit_info": h_info, "git_commit": h_commit,
                "git_push": h_push, "git_pull": h_pull, "git_discard": h_discard,
                "git_operation": h_operation}
    for name, schema, emoji in _TOOLS:
        ctx.register_tool(name=name, toolset="git-ops", schema=schema,
                          handler=handlers[name], check_fn=lambda: bool(_gitops_hot().GIT),
                          emoji=emoji)
