"""git-ops dashboard backend: mounted at /api/plugins/git-ops/.

Thin HTTP shell over the plugin's own ``gitops.py`` — one implementation, two doors
(agent tools and this UI). Every route answers ``{"ok": bool, "data"|"error": ...}``.

Mutating work (commit / push / pull / discard / launching a GUI) is POST only: a
GET has to stay safe to prefetch, or a link preview can create a commit or pop a window.
"""

from __future__ import annotations

import importlib.util
import logging
import os
import sys
import threading
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Body, Query

router = APIRouter()
logger = logging.getLogger(__name__)

PLUGIN_ROOT = Path(__file__).resolve().parents[1]

_MODULE_LOCK = threading.Lock()
_MODULE_CACHE: dict[str, tuple[tuple[int, int], Any]] = {}
# A broken save (same stamp as the failed attempt) answers from the last good module without
# re-compiling the file on every attribute read; the next real save changes the stamp.
_MODULE_BROKEN: dict[str, tuple[tuple[int, int], Any]] = {}


def _load_module(name: str, path: Path):
    """Import a module by path, re-executing it whenever the file changed on disk.

    The plugin dir name carries a hyphen, so neither half can be imported by name. Reloading
    on a (mtime, size) change is what keeps the dashboard live after a plugin update: this
    file is imported ONCE, when its router mounts, so a cached import would pin the old code
    until the gateway restarts. A half-saved file keeps the last good module answering (only
    the very first load has nothing to fall back to and raises).
    """
    st = path.stat()
    stamp = (st.st_mtime_ns, st.st_size)
    key = f"{name}:{path}"
    cached = _MODULE_CACHE.get(key)
    if cached and cached[0] == stamp:
        return cached[1]
    broken = _MODULE_BROKEN.get(key)
    if broken and broken[0] == stamp:
        return broken[1]
    with _MODULE_LOCK:
        cached = _MODULE_CACHE.get(key)
        if cached and cached[0] == stamp:
            return cached[1]
        broken = _MODULE_BROKEN.get(key)
        if broken and broken[0] == stamp:
            return broken[1]
        spec = importlib.util.spec_from_file_location(name, path)
        if spec is None or spec.loader is None:
            raise ImportError(f"cannot load {name} from {path}")
        module = importlib.util.module_from_spec(spec)
        previous = sys.modules.get(name)
        sys.modules[name] = module
        try:
            spec.loader.exec_module(module)
        except BaseException as exc:
            # A half-executed module must not stay installed under the name (later calls
            # would `sys.modules[name]` hit a husk whose classes and globals are missing).
            if previous is not None:
                sys.modules[name] = previous
            else:
                sys.modules.pop(name, None)
            if cached and isinstance(exc, Exception):
                _MODULE_BROKEN[key] = (stamp, cached[1])
                logger.warning("git-ops: %s not reloadable yet (%s); keeping the loaded module",
                               name, exc)
                return cached[1]
            raise
        _MODULE_CACHE[key] = (stamp, module)
        _MODULE_BROKEN.pop(key, None)
        return module


def _load_gitops(path: Path | None = None):
    return _load_module("hermes_gitops_core", Path(path or PLUGIN_ROOT / "gitops.py"))


class _Core:
    """Every attribute resolves through the newest gitops module on disk."""

    def __getattr__(self, name):
        return getattr(_load_gitops(), name)


gitops = _Core()


def _bridge():
    """The GUI half (TortoiseGit / editor) — its own module, reloaded the same way."""
    return _load_module("hermes_gitops_bridge", PLUGIN_ROOT / "dashboard" / "desktop_bridge.py")


def _llm():
    from agent.plugin_llm import PluginLlm
    return PluginLlm(plugin_id="git-ops")


def _reading(label: str, fn, *args, **kwargs) -> dict[str, Any]:
    """GET envelope with a budget under the pane's GET_TIMEOUT, so a long scan answers in time."""
    core = _load_gitops()
    with core.budget(label, getattr(core, "GET_BUDGET", 140.0)):
        return _envelope(fn, *args, _core=core, **kwargs)


def _envelope(fn, *args, _core=None, **kwargs) -> dict[str, Any]:
    core = _core or _load_gitops()
    try:
        return {"ok": True, "data": fn(*args, **kwargs)}
    except core.GitOpsError as exc:
        # The redactor is the one choke point for every string leaving the process: a
        # business error can still quote git's stderr (a credentialed remote URL).
        return {"ok": False, "error": core._redact(str(exc))[0]}
    except Exception as exc:  # noqa: BLE001 - the UI shows whatever went wrong
        return {"ok": False, "error": core._redact(f"{type(exc).__name__}: {exc}")[0]}


def _announce(kind: str, data: Any) -> None:
    """Tell every connected window that one repo changed, after a REST mutation.

    A REST call emits no tool event, so without this only the window that clicked would
    learn about a commit — every other open window waits out its poll backoff instead.
    Fire-and-forget: no gateway in this process, or a wedged peer, must never fail the
    mutation it is only describing.
    """
    repo = str(data.get("path") or "") if isinstance(data, dict) else ""
    try:
        from hermes_cli.plugin_events import broadcast_plugin_event
        broadcast_plugin_event("git-ops", kind, {"kind": kind, "repo": repo})
    except Exception as exc:  # noqa: BLE001 - a lost frame is not a failed commit
        logger.debug("git-ops: %s event not broadcast: %s", kind, exc)


def _mutating(kind: str, name, *args, **kwargs) -> dict[str, Any]:
    """``_envelope`` for one mutating call, the trace of what git ran, and the change event.

    The core module is resolved ONCE: ``traced()`` and the function have to come from the
    same object, or a hot reload landing between the two lookups would collect into a
    thread-local the call never touches. The trace rides a FAILED answer too — a refusal
    ("diverged: ahead 1, behind 2") is a verdict, and the evidence is what the drawer is
    for. ``name`` may also be a zero-arg callable, so argument building that can fail
    (``_llm()``, parsing ``depth``) runs inside the envelope instead of raising a 500.
    """
    core = _load_gitops()
    fn = name if callable(name) else getattr(core, name, None)
    # The REST door is the only one with a client that gives up: the pane abandons a POST
    # after POST_TIMEOUT, so this call must answer inside REST_BUDGET instead of letting git
    # outlive the request and report a failure for work that then landed. An agent tool call
    # has no such client and stays unbudgeted.
    with core.budget(kind), core.traced() as log:
        # A name the core does not carry answers like any other refusal: a raw AttributeError
        # would escape the envelope and become a 500 with no body the pane can read.
        if callable(name):
            answer = _envelope(fn, *args, _core=core, **kwargs)
        else:
            answer = ({"ok": False, "error": f"git-ops core has no {name!r}"} if fn is None
                      else _envelope(fn, *args, _core=core, **kwargs))
    if log:
        answer["log"] = log
    if answer.get("ok"):
        _announce(kind, answer.get("data"))
    return answer


def _base(cwd: str | None) -> str:
    """The UI always sends its workspace; without one, act on the server's own cwd (never $HOME)."""
    return cwd or os.getcwd()


def _within(top: str, target: str) -> bool:
    """Lexical containment of two already-normalised paths; ValueError = different drives."""
    try:
        return (os.path.commonpath([os.path.normcase(os.path.normpath(top)),
                                    os.path.normcase(os.path.normpath(target))])
                == os.path.normcase(os.path.normpath(top)))
    except ValueError:
        return False


def _inside(top: str, path: str) -> str:
    """An absolute target inside ``top``, or a GitOpsError — one guard for every route.

    The lexical check alone let a symlinked directory inside the repo escape it: ``top``
    and the target are compared again after ``realpath`` (git itself refuses pathspecs
    through a symlink; the /open door reaches the OS without git, so it needs this one).
    """
    if not path:
        raise gitops.GitOpsError("path is required")
    target = os.path.normpath(os.path.join(top, path))
    inside = _within(top, target) and _within(os.path.realpath(top), os.path.realpath(target))
    if not inside:
        raise gitops.GitOpsError(f"path escapes the repository: {path}")
    return target


# Session rows the sidebar's per-profile tree read takes (its own default). The picker needs only
# project nodes, so previews stay off (preview_limit=0) while the session window stays at the
# sidebar's size: a smaller window would drop an older auto project the sidebar still lists.
_PROJECT_TREE_SESSION_LIMIT = 2000


def _sidebar_projects() -> list[dict[str, Any]]:
    """Project nodes as the desktop's all-profiles sidebar draws them, from Hermes core itself.

    ``get_profiles_projects_tree`` is the handler behind ``GET /api/profiles/projects/tree`` — the
    one call that sidebar makes — so the picker lists the same set instead of a second, narrower
    reading of one ``projects.db``: every profile's declared projects AND the auto projects a
    session's own repo root implies (``isAuto``, id = that root), folded by folder across
    profiles, archived projects excluded. Reading that list carries the handler's own store
    behaviour: it opens each profile's ``projects.db`` through Hermes' store opener, so a missing
    or older store is created / migrated exactly as the sidebar's own refresh does. A private
    core API on purpose (no public one exists); the caller falls back to an empty list when it
    moves or fails, and the pane still has the focused chat's workspace. The answer is NOT cached:
    the picker asks on every menu open, so a project created or renamed a moment ago must appear
    immediately (a short TTL memo hid new projects until it expired).
    """
    from hermes_cli.web_routers.profiles import get_profiles_projects_tree
    payload = get_profiles_projects_tree(preview_limit=0, session_limit=_PROJECT_TREE_SESSION_LIMIT)
    projects = payload.get("projects") if isinstance(payload, dict) else None
    return projects if isinstance(projects, list) else []


def _owner_prefix(at: str, folders: list[tuple[str, str]]) -> str:
    """Longest folder in ``folders`` (path, project id) equal to or containing ``at``, else ``""``.

    A folder that is itself a filesystem root already ends with a separator, so the descendant
    prefix must not append a second one there.
    """
    target = os.path.normcase(os.path.normpath(at))
    best, best_len = "", -1
    for folder, pid in folders:
        path = os.path.normcase(os.path.normpath(folder)) if folder else ""
        if not path:
            continue
        prefix = path if path.endswith(os.sep) else path + os.sep
        if (target == path or target.startswith(prefix)) and len(path) > best_len:
            best, best_len = pid, len(path)
    return best


def _owner_id(projects: list[dict[str, Any]], at: str) -> str:
    """Id of the project owning ``at``: the longest folder equal to or containing it (the sidebar's
    own folder-index rule). A path no folder claims is retried as its main clone when it sits in a
    linked git worktree, so a worktree outside every folder still resolves to its project (Hermes
    core's ``projects_db.project_for_path`` rule). ``""`` when nothing claims it.
    """
    if not at:
        return ""
    folders = [(folder, project["id"]) for project in projects
               for folder in (project["path"], *project["folders"]) if folder]
    owner = _owner_prefix(at, folders)
    if owner:
        return owner
    try:
        from agent.session_worktrees import git_toplevel, main_checkout
    except Exception as exc:  # noqa: BLE001 - a moved core module costs the worktree lookup only
        logger.debug("git-ops: worktree lookup unavailable: %s", exc)
        return ""
    top = git_toplevel(at)
    if not top:
        return ""
    main = main_checkout(top, folders=[folder for folder, _ in folders])
    if os.path.normcase(main) == os.path.normcase(top):
        return ""
    rel = os.path.relpath(os.path.realpath(at), top)
    mapped = main if rel == os.curdir else os.path.join(main, rel)
    return _owner_prefix(mapped, [(os.path.realpath(folder), pid) for folder, pid in folders])


def _read_projects(at: str = "") -> dict[str, Any]:
    """Hermes projects for the pane's picker — the desktop sidebar's own project set, flattened.

    One row per sidebar project: ``{id, name, path, folders}`` (a declared ``p_<hex>`` project or
    an auto one whose id is its repo root). The pane acts on one directory per project — the
    project's path, else its first folder — and the sidebar's synthetic Home bucket has no folder,
    so it is dropped. ``at`` answers which project owns that directory as ``active_id``. A core
    builder that throws, or answers anything other than a list of project nodes, degrades to an
    empty list instead of a 500 and never fails the pane's mount.
    """
    try:
        nodes = _sidebar_projects()
    except Exception as exc:  # noqa: BLE001 - a moved core module is a missing list, not a crash
        logger.debug("git-ops: sidebar project tree unavailable: %s", exc)
        nodes = []
    out = []
    for node in nodes:
        if not isinstance(node, dict):
            continue
        raw_folders = node.get("folders")
        if isinstance(raw_folders, str):
            raw_folders = [raw_folders]
        elif not isinstance(raw_folders, (list, tuple)):
            raw_folders = []
        folders = []
        for folder in raw_folders:
            if isinstance(folder, dict):
                folder = folder.get("path")
            if isinstance(folder, (str, os.PathLike)) and str(folder).strip():
                folders.append(str(folder))
        path = str(node.get("path") or "") or (folders[0] if folders else "")
        if not path:
            continue
        out.append({"id": str(node.get("id") or path), "name": str(node.get("label") or path),
                    "path": path, "folders": folders or [path]})
    return {"projects": out, "active_id": _owner_id(out, at)}


@router.get("/projects")
def projects(path: str = Query("", description="Resolve the project owning this directory")) -> dict[str, Any]:
    """Hermes projects the sidebar shows (name + path + folders) plus the one owning ``path``."""
    return _reading("projects", _read_projects, path)


@router.get("/repos")
def repos(roots: str = Query("", description="Comma-separated roots"),
          depth: int = Query(6), submodules: bool = Query(True),
          fresh: bool = Query(False, description="Walk the roots now, not the memo"),
          probe: bool = Query(True, description="False lists repos before reading any status"),
          cwd: str = Query("")) -> dict[str, Any]:
    # The pane passes its one workspace as both roots and cwd. A comma in its
    # directory name is part of that path, even if the directory has disappeared.
    root_list = ["."] if roots == cwd else [r.strip() for r in roots.split(",") if r.strip()]
    return _reading("scan", lambda: gitops.scan(root_list or ["."], depth, submodules,
                                               fresh=fresh, probe=probe, cwd=_base(cwd)))


@router.get("/status")
def status(repo: str = Query("."), cwd: str = Query(""),
           known_sig: str = Query("", description="Omit files if this snapshot is still current"),
           summary: bool = Query(False, description="Branch and dirty count only")) -> dict[str, Any]:
    return _reading("status", gitops.status, repo, _base(cwd), known_sig=known_sig, summary=summary)


@router.get("/files")
def files(repo: str = Query("."), include_untracked: bool = Query(True),
          cwd: str = Query("")) -> dict[str, Any]:
    """Every non-ignored file in the repo, as paths relative to its root (read-only)."""
    return _reading("files", gitops.list_files, repo, _base(cwd), include_untracked)


@router.get("/diff")
def diff(repo: str = Query("."), path: str = Query(""), untracked: bool = Query(False),
         cwd: str = Query("")) -> dict[str, Any]:
    def _one() -> dict[str, Any]:
        top = gitops.resolve_repo(repo, _base(cwd))
        _inside(top, path)
        # One git call, not the five `_diff` needs: the pane sends the porcelain code it
        # already has, so an untracked path costs no git process at all.
        text, truncated = gitops.file_diff(top, path, untracked)
        if not text.strip():
            raise gitops.GitOpsError(f"no diff for {path} (unchanged, or binary)")
        return {"path": path, "diff": text, "truncated": truncated}
    return _reading("diff", _one)


@router.post("/commit-info")
def commit_info(payload: dict = Body(...)) -> dict[str, Any]:
    repo = payload.get("repo") or "."
    paths = payload.get("paths") or []
    cwd = _base(payload.get("cwd"))
    return _envelope(lambda: gitops.commit_info(repo, paths, cwd, _llm()))


@router.post("/commit")
def commit(payload: dict = Body(...)) -> dict[str, Any]:
    repo = payload.get("repo") or "."
    paths = payload.get("paths") or []
    message = payload.get("message") or ""
    cwd = _base(payload.get("cwd"))
    # A caller-written message needs no model at all: build the assistant only for an auto
    # message (inside the envelope, so an unavailable model is ok:false, never a 500).
    return _mutating("commit", lambda: gitops.auto_commit(
        repo, paths, message, cwd, None if message.strip() else _llm()))


@router.post("/push")
def push(payload: dict = Body(...)) -> dict[str, Any]:
    """Push to the named remote, or the branch's configured push remote when omitted."""
    return _mutating("push", "push", payload.get("repo") or ".", _base(payload.get("cwd")),
                     payload.get("remote") or "")


@router.post("/pull")
def pull(payload: dict = Body(...)) -> dict[str, Any]:
    mode = payload.get("mode") or "ff"
    submodules = bool(payload.get("submodules", True))
    cwd = _base(payload.get("cwd"))
    if payload.get("roots") is not None:
        def _pull_many():
            value = 6 if payload.get("depth") is None else payload["depth"]
            try:
                depth = int(value)
            except (TypeError, ValueError) as exc:
                raise gitops.GitOpsError(f"depth must be an integer, got {value!r}") from exc
            return gitops.pull_many(payload["roots"], cwd, mode, submodules, depth)
        # scan() owns the clamp (MAX_SCAN_DEPTH); a second one here only drifted from it.
        return _mutating("pull", _pull_many)
    return _mutating("pull", "pull", payload.get("repo") or ".", cwd, mode, submodules,
                     payload.get("remote") or "")


@router.get("/branches")
def branches(repo: str = Query("."), cwd: str = Query("")) -> dict[str, Any]:
    """Every local branch of the repo (name / upstream / ahead-behind / which is out)."""
    return _reading("branches", gitops.branches, repo, _base(cwd))


@router.post("/branch")
def switch_branch(payload: dict = Body(...)) -> dict[str, Any]:
    """Check out one existing local branch; uncommitted work follows git's own policy."""
    return _mutating("branch", "switch_branch", payload.get("repo") or ".",
                     payload.get("branch") or "", _base(payload.get("cwd")))


@router.get("/remote-branches")
def remote_branches(repo: str = Query("."), cwd: str = Query("")) -> dict[str, Any]:
    """Every remote-tracking branch of the repo, with its local twin's drift."""
    return _reading("remote-branches", gitops.remote_branches, repo, _base(cwd))


@router.post("/remote-branch")
def switch_remote_branch(payload: dict = Body(...)) -> dict[str, Any]:
    """Check out a remote-tracking branch: a local twin if it exists, else a new tracking branch."""
    return _mutating("branch", "switch_remote_branch", payload.get("repo") or ".",
                     payload.get("remote_branch") or "", _base(payload.get("cwd")))


@router.get("/remotes")
def remotes(repo: str = Query("."), cwd: str = Query("")) -> dict[str, Any]:
    """Configured remotes, and which one this branch pushes to and pulls from."""
    return _reading("remotes", gitops.remotes, repo, _base(cwd))


@router.post("/remote")
def set_remote(payload: dict = Body(...)) -> dict[str, Any]:
    """Make one remote the branch's remote for both push and pull (writes git's own config)."""
    return _mutating("branch", "set_remote", payload.get("repo") or ".",
                     payload.get("remote") or "", _base(payload.get("cwd")))


@router.post("/operation")
def operation(payload: dict = Body(...)) -> dict[str, Any]:
    """Finish a conflicted pull or merge: continue (conflicts already staged), abort or skip."""
    return _mutating("operation", "git_operation", payload.get("repo") or ".",
                     payload.get("action") or "", _base(payload.get("cwd")))


@router.post("/discard")
def discard(payload: dict = Body(...)) -> dict[str, Any]:
    """Throw away work-tree changes for the selected paths — tracked ones restore, new ones
    are deleted (UI asks first)."""
    return _mutating("discard", "discard", payload.get("repo") or ".",
                     payload.get("paths") or [], _base(payload.get("cwd")))


# ── external GUI bridge (TortoiseGit / editor) ───────────────────────────
# Path policy (resolve, escape guard, existence, trackedness) lives here; finding the
# executable, spawning it detached and raising its window is ``desktop_bridge.py``. The
# split is what lets a posix host answer these routes without importing pywin32.


# Repo-level TortoiseGit dialog commands: each takes ``/path:<work tree>`` and opens its
# own window (Show Log, check-for-modifications...). ``diff`` is not here — it needs a
# FILE path and has its own /tgit door. Every name was checked against TortoiseGit's
# automation table (tgit-automation.html).
TGIT_COMMANDS = frozenset({
    "log", "repostatus", "revisiongraph", "fetch", "pull", "rebase", "stashsave", "settings",
})


def launch_tgit_diff(repo: str, path: str, cwd: str) -> dict[str, Any]:
    """Open TortoiseGit's diff window for one tracked working-tree file."""
    if os.name != "nt":
        raise gitops.GitOpsError("TortoiseGit is a Windows-only client")
    top = gitops.resolve_repo(repo, cwd)
    target = _inside(top, path)
    if not os.path.exists(target):
        raise gitops.GitOpsError(f"no such file on disk: {path}")
    if not gitops.is_tracked(top, path):
        raise gitops.GitOpsError(f"untracked file, no diff to show: {path}")
    bridge = _bridge()
    exe = bridge.tgit_exe()
    bridge.spawn_tgit(exe, "diff", target)
    return {"launched": True, "exe": exe, "path": target}


@router.post("/tgit")
def tgit(payload: dict = Body(...)) -> dict[str, Any]:
    """Launch TortoiseGit's diff window for one file (POST only)."""
    return _envelope(launch_tgit_diff, payload.get("repo") or ".", payload.get("path") or "",
                     _base(payload.get("cwd")))


def launch_tgit_command(repo: str, command: str, cwd: str) -> dict[str, Any]:
    """Open one TortoiseGit dialog for the repository root (Show Log and friends)."""
    if os.name != "nt":
        raise gitops.GitOpsError("TortoiseGit is a Windows-only client")
    if command not in TGIT_COMMANDS:
        raise gitops.GitOpsError(f"unsupported TortoiseGit command: {command!r}")
    top = gitops.resolve_repo(repo, cwd)
    bridge = _bridge()
    exe = bridge.tgit_exe()
    bridge.spawn_tgit(exe, command, os.path.normpath(top))
    return {"launched": True, "exe": exe, "command": command, "path": top}


@router.post("/tgit-command")
def tgit_command(payload: dict = Body(...)) -> dict[str, Any]:
    """Launch one whitelisted TortoiseGit dialog at the repo root (POST only)."""
    return _envelope(launch_tgit_command, payload.get("repo") or ".",
                     str(payload.get("command") or ""), _base(payload.get("cwd")))


def launch_editor(repo: str, path: str, cwd: str, editor: str = "auto") -> dict[str, Any]:
    """Open one work-tree file in the editor the pane asked for.

    ``editor`` is the Settings ▸ Plugins choice: ``"winc"`` and the default ``"auto"``
    both try Winc first, ``"visualstudio"`` tries Visual Studio first, and ``"vscode"``
    skips both. Every choice falls back to VS Code when its editor is absent — or
    registered but unable to start — so one preference can never leave a click with no
    editor.

    No tracking check: this door exists for the paths TortoiseGit refuses (untracked,
    binary) and for files whose diff is empty. A deleted file has nothing on disk to
    open, so it stays an error and the UI shows the deletion diff instead.
    """
    top = gitops.resolve_repo(repo, cwd)
    target = _inside(top, path)
    if not os.path.isfile(target):
        raise gitops.GitOpsError(f"no such file on disk: {path}")
    bridge = _bridge()
    if editor in ("auto", "winc"):
        winc = bridge.winc_exe()
        # A registered Winc that cannot start (corrupt, blocked by AV) is still no editor,
        # so this door hands the file to VS Code rather than reporting a failure. The
        # spawner schedules the raise: --launcher starts winc.exe as its child, which the
        # raise finds as a descendant of the launcher pid.
        if winc:
            try:
                bridge.spawn_editor(winc, ["--launcher", target], top)
                return {"launched": True, "editor": "winc", "exe": winc, "path": target}
            except OSError:
                pass
    elif editor == "visualstudio":
        devenv = bridge.devenv_exe()
        # /edit opens the file in the instance that is already running (inside the solution
        # it has), and starts one when there is none. A cold start takes far longer than VS
        # Code's, so the raise waits 30s for devenv's window instead of the default.
        if devenv:
            try:
                bridge.spawn_editor(devenv, ["/edit", target], top,
                                    front_timeout=30.0)
                return {"launched": True, "editor": "visualstudio", "exe": devenv,
                        "path": target}
            except OSError:
                pass
    exe = bridge.code_exe()
    bridge.spawn_editor(exe, ["-g", target], top)
    return {"launched": True, "editor": "vscode", "exe": exe, "path": target}


@router.post("/open")
def open_file(payload: dict = Body(...)) -> dict[str, Any]:
    """Open the path in the chosen editor (Winc unless VS Code or Visual Studio is picked).
    Any error here means the UI falls back to ``/diff``."""
    # An unknown value resolves to "auto": a hand-written body must never be able to pick
    # a fourth door, and the pane's stored pref is validated in the same spirit.
    editor = payload.get("editor")
    if editor not in ("winc", "vscode", "visualstudio"):
        editor = "auto"
    return _envelope(launch_editor, payload.get("repo") or ".", payload.get("path") or "",
                     _base(payload.get("cwd")), editor)


@router.post("/vscode")
def vscode_alias(payload: dict = Body(...)) -> dict[str, Any]:
    """Deprecated alias of ``/open``: a pane shipped before the rename still calls it.

    Routes mount once per plugin name, so the two revisions of this file and of the desktop
    half can meet; both names reach the same editor door, Winc first.
    """
    return open_file(payload)
