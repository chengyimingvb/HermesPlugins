"""git-ops core: discovery, status, commit, push, pull — all subprocess-based, no shell.

Every public function returns a dict; ``__init__`` wraps them in the tool JSON envelope.

Performance shape: one ``git status --porcelain=v2 --branch -z`` per repo supplies branch,
upstream, ahead/behind and the dirty list at once (4-8 calls collapsed into 1), and a scan
probes repositories through a thread pool (DgitWork, 48 repos: 19.2s -> ~1s of git time).
"""

from __future__ import annotations

import bisect
import contextlib
import hashlib
import importlib.util
import json
import logging
import os
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any, Iterable, Optional

SKIP_DIRS = {
    "Library", "Temp", "obj", "node_modules", ".git", ".vs", "Builds", "Logs",
    ".venv", "venv", "__pycache__", ".idea", ".next", ".nuxt", ".pytest_cache",
    ".mypy_cache", "coverage", ".gradle", "DerivedData", "Pods", "dist", "target",
}
GIT_TIMEOUT = {"status": 30, "commit": 120, "push": 300, "pull": 300, "scan": 120}
# How long one REST mutation may run: the desktop pane abandons a POST after POST_TIMEOUT
# (330s, plugin.js) and reports a failure, while git kept running and could still land — the
# pane then showed "failed" for a push that succeeded. The dashboard backend opens this
# budget around every mutating call and each git command clips its own timeout to what is
# left, so the answer always arrives before the client stops listening. Only that door is
# budgeted: an agent tool call has no HTTP client waiting on it.
REST_BUDGET = 300.0
# GET routes share the pane's GET_TIMEOUT (150s). Stay under that so a long scan answers
# before the client gives up, the same way REST_BUDGET stays under POST_TIMEOUT.
GET_BUDGET = 140.0
MAX_SCAN_DEPTH = 8
SCAN_WORKERS = 16
PULL_WORKERS = 8
SCAN_CACHE_MAX = 32
# A short-name resolve walks the whole session cwd (4.6s on a 56-repo tree, measured) on
# EVERY tool call, and the caller names its repo the same way each time. One short memo
# makes a burst of status/diff/commit calls pay for a single walk; a work tree created
# inside the window is not seen until it expires — pass a path to skip the scan entirely.
SCAN_CACHE_TTL = 30.0
DIFF_BUDGET = 12000
PROMPT_FILES_BUDGET = 3000
PROMPT_HISTORY_BUDGET = 3000
VALID_TYPES = ("feat", "fix", "docs", "style", "refactor", "perf", "test",
               "build", "ci", "chore", "revert")
HEADER_RE = re.compile(r"^(%s)(\([^)]+\))?!?: \S" % "|".join(VALID_TYPES))
# Han/Kana/Hangul: a subject carrying these is a translated sentence, not an English one, so
# the "lowercase first letter" rule (which targets English verbs) does not apply to it.
CJK_RE = re.compile(r"[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]")
SECRET_PATTERNS = (
    re.compile(r"sk-[A-Za-z0-9_\-]{16,}"),
    re.compile(r"ghp_[A-Za-z0-9]{20,}"),
    re.compile(r"github_pat_[A-Za-z0-9_]{20,}"),
    re.compile(r"AKIA[0-9A-Z]{16}"),
    re.compile(r"xox[baprs]-[A-Za-z0-9\-]{10,}"),
    # scheme://user:password@host — git prints this verbatim from `config --list` and from a
    # failed fetch. The patterns above only know vendor token SHAPES, so a remote URL with an
    # embedded credential sailed through; the userinfo (no slash, no whitespace) is the give-away.
    # A URL is not embedded in a word: the start is rejected when the previous character is a
    # word char, "." or "-", which is what made  start a doomed scan at every dot and dash
    # in a long run (48 KB of "aa.bb-" cost 43 s).
    # user:password@ — the password may itself hold ":" and "@" (git parses userinfo that
    # way), so the tail runs greedily to the LAST "@" before a "/". Both sides are BOUNDED:
    # an unbounded head re-triggered a full tail scan at every backtrack point ("https://"
    # followed by a run of ":" was quadratic), and the tail stops at a quote or brace so a
    # compact JSON blob does not lose two fields to one redaction.
    re.compile(r"(?i)(?<![\w.-])([a-z][a-z0-9+.\-]{0,15}://)[^/\s@]{1,1024}:[^/\s\"{}]{0,1024}@"),
    # ...or a long opaque username (a bare token), which carries no colon. A plain
    # "ssh://git@host" is a username, not a secret — masking it would make an ordinary
    # remote unreadable, so this one demands 16+ characters.
    re.compile(r"(?i)(?<![\w.-])([a-z][a-z0-9+.\-]{0,15}://)[^/\s@:]{16,512}@"),
    # PEM private-key blocks. A complete block is one credential; a block cut by the
    # trace/diff budget has no END line, so the header plus its base64 lines is the
    # second pattern (both bounded — a key file is a few KB, never a whole document).
    re.compile(r"-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----[\s\S]{0,8192}?-----END [A-Z0-9 ]{0,40}PRIVATE KEY-----"),
    re.compile(r"-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----(?:\r?\n[A-Za-z0-9+/=]{16,})*"),
)
# A credential HEADER: the scheme survives so the line still reads, the value is masked.
# The value class is bounded on both ends and the prefix demands the "authorization" word.
SECRET_HEADERS = re.compile(
    r"(?i)\b(authorization\s*:\s*(?:bearer|basic|token)\s+)[A-Za-z0-9._~+/=\-]{8,}"
)
# An assignment whose RIGHT side looks like a credential VALUE: a quoted literal or a long
# opaque token. The key and the '=' stay, so `const token = getToken()` survives — the old
# `\S+` rule ate that whole line and hid ordinary code from the message model.
# The key prefix is bounded: an unbounded `[a-z0-9_.-]*` rescanned the rest of the line from
# every '.' and '-' boundary, i.e. 48 KB of "aa.bb-" cost 43 s of backtracking.
SECRET_ASSIGNMENT = re.compile(
    r"(?i)(\b[a-z0-9_.-]{0,32}(?:password|passwd|secret|api[_-]?key|access[_-]?key|private[_-]?key|credential|token)"
    r"[a-z0-9_.-]{0,24}\b\s*[=:]\s*)"
    r"(\"[^\"]{4,}\"|'[^']{4,}'|[A-Za-z0-9+/_\-]{16,})")
# The value class above needs quotes or 16+ opaque chars, which misses a connection
# string's short punctuation-bearing value (`Password=S3cretPass!;User=…`). This rule
# takes such a value only when it runs to the ";" / end of line, so a code expression
# (`token = getToken()`) still stops at "(" and survives the redactor.
SECRET_INLINE = re.compile(
    r"(?i)(\b[a-z0-9_.-]{0,32}(?:password|passwd|secret|api[_-]?key|access[_-]?key|private[_-]?key|credential|token)"
    r"[a-z0-9_.-]{0,24}\s*[=:]\s*)"
    r"([^\s;'\"&()<>{},*]{4,})(?=\s*(?:;|\r|\n|$))"
)
# ── shared state ─────────────────────────────────────────────────────────
# Locks, caches and the trace live in gitops_state.py, executed once per process: this file
# is loaded twice in one gateway (plugin package + dashboard/plugin_api.py, which re-executes
# it by path for hot reload), and two tables would let a pane commit and an agent commit take
# different locks for one work tree. The names below stay module attributes so callers,
# tests and the hot-reload preservation in __init__ keep working; they are aliases, not copies.
def _state_file_stamp(path):
    """(mtime_ns, size) of gitops_state.py, or None when it cannot be stat'ed."""
    try:
        st = os.stat(path)
        return (st.st_mtime_ns, st.st_size)
    except OSError:
        return None


def _absorb_state_additions(module, path, stamp):
    """Add names a NEWER gitops_state.py defines to the state module already in use.

    gitops.py is re-executed on every edit (``plugin_api`` by mtime, the package by
    ``_gitops_hot``) while the state module lives once per process: a hot reload that
    ADDED a name (TOPLEVEL_GUARD) made the re-executed gitops.py read an attribute the
    already-loaded state module did not have, and every REST route answered 500 until the
    gateway restarted. Names the live module lacks are taken from the new file, so an
    additive edit now applies without a restart. A name the live module already has keeps
    its object: other loaded copies of gitops.py hold aliases to those locks / tables, and
    replacing them would split the one table this module exists to share — a CHANGED
    existing definition still needs a gateway restart.
    """
    if stamp is None or getattr(module, "_GITOPS_STATE_STAMP", None) == stamp:
        return
    lock = module.__dict__.setdefault("_GITOPS_STATE_LOCK", threading.Lock())
    with lock:
        if getattr(module, "_GITOPS_STATE_STAMP", None) == stamp:
            return
        try:
            with open(path, encoding="utf-8") as handle:
                source = handle.read()
            # Seed the new source's globals with the live module's names, and refuse writes to
            # names it already has: an additive edit like `ALIAS_LOCKS = REPO_LOCKS` must bind
            # the ALREADY-SHARED object, not a fresh copy the re-executed file would create.
            protected = {key for key in module.__dict__ if not key.startswith("__")}

            class _KeepExisting(dict):
                def __setitem__(self, key, value):
                    if key in protected:
                        return
                    super().__setitem__(key, value)

            fresh = _KeepExisting({key: value for key, value in module.__dict__.items()
                                   if key != "__builtins__"})
            fresh["__file__"] = path
            fresh["__name__"] = module.__name__
            exec(compile(source, path, "exec"), fresh)
        except Exception as exc:  # noqa: BLE001 - a half-saved state file must not break imports
            logging.getLogger(__name__).warning("git-ops: gitops_state.py not reloadable (%s)", exc)
            return
        added = sorted(key for key in fresh if not key.startswith("__") and key not in module.__dict__)
        for key in added:
            setattr(module, key, fresh[key])
        setattr(module, "_GITOPS_STATE_STAMP", stamp)
        if added:
            logging.getLogger(__name__).info("git-ops: shared state gained %s from gitops_state.py",
                                             ", ".join(added))


def _shared_state():
    """The process-wide state module, found in ``sys.modules`` or built exactly once.

    The insert is atomic and happens AFTER the file ran, so a racing first import cannot
    leave two states: the loser's module object is dropped and the winner's returned. No
    mutable table exists before that point, so discarding it is safe. A module loaded
    before a gitops_state.py edit gains the file's NEW names on the next gitops.py load
    (``_absorb_state_additions``) — an additive state edit stops needing a restart.
    """
    name = "hermes_gitops_state"
    path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "gitops_state.py")
    stamp = _state_file_stamp(path)
    found = sys.modules.get(name)
    if found is not None:
        _absorb_state_additions(found, path, stamp)
        return found
    spec = importlib.util.spec_from_file_location(name, path)
    if spec is None or spec.loader is None:  # the file vanished: fail loud, never run half a core
        raise RuntimeError(f"git-ops shared state is missing: {path}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    setattr(module, "_GITOPS_STATE_STAMP", stamp)
    return sys.modules.setdefault(name, module)


_SHARED = _shared_state()
ENV_OVERRIDES: dict[str, str] = _SHARED.ENV_OVERRIDES
_REPO_LOCKS: dict[str, threading.Lock] = _SHARED.REPO_LOCKS
_LOCKS_GUARD = _SHARED.LOCKS_GUARD
_TOPLEVEL_CACHE: dict[str, str] = _SHARED.TOPLEVEL_CACHE
_TOPLEVEL_CACHE_MAX = 256
_TOPLEVEL_GUARD = _SHARED.TOPLEVEL_GUARD
_SCAN_CACHE: dict[tuple, tuple[float, list[str]]] = _SHARED.SCAN_CACHE
_SCAN_GUARD = _SHARED.SCAN_GUARD
_TRACE = _SHARED.TRACE
_DEADLINE = _SHARED.DEADLINE


class GitOpsError(Exception):
    pass


def git_path() -> Optional[str]:
    found = shutil.which("git")
    if found:
        return found
    for candidate in (r"C:\Program Files\Git\cmd\git.exe",
                      r"C:\Program Files\Git\bin\git.exe",
                      "/usr/bin/git", "/usr/local/bin/git", "/opt/homebrew/bin/git"):
        if os.path.isfile(candidate):
            return candidate
    return None


GIT = git_path()

# Windows-only: keep every git.exe from flashing a console window in the GUI host.
NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)


def _env() -> dict:
    env = dict(os.environ)
    env.update({
        "GIT_TERMINAL_PROMPT": "0",
        "GIT_EDITOR": "true",
        "GIT_PAGER": "cat",
        "LC_ALL": "C",
        "LANG": "C",
    })
    env.update(ENV_OVERRIDES)
    return env


# ── command trace ─────────────────────────────────────────────────────────
# The desktop pane's log drawer shows what a mutation actually RAN: a result dict is a
# verdict, git's own output is the evidence ("why did the pull skip my submodule?"). A
# caller opens ``traced()`` around one public call and every ``_run`` inside it appends an
# entry. Thread-local, because the scan pool runs ``_run`` concurrently and a shared list
# would interleave two repos; with no scope open the hook costs one attribute read, so the
# hot path (a status poll every few seconds) pays nothing.
TRACE_LIMIT = 200
TRACE_TEXT = 1200
# Redaction runs over at most this much of a command's output: a 2 MB `git diff` would
# otherwise pay five regexes over the whole body to answer with 1200 characters.
REDACT_BUDGET = 16384

# Thread-local and shared across loaded copies (gitops_state.TRACE), so a trace opened by one
# door also collects the commands the other door's module object runs.
_MISSING = object()


def _restore_trace(previous: Any) -> None:
    """Put the collector back the way it was: absent stays absent, so no None husk lingers."""
    if previous is _MISSING:
        try:
            del _TRACE.entries
        except AttributeError:
            pass
    else:
        _TRACE.entries = previous


@contextlib.contextmanager
def traced():
    """Collect every git invocation made in THIS thread; yields the list, oldest first.

    A nested ``traced()`` SHADOWS the outer one: the inner list is what the inner block
    collects, and the outer collector sees nothing for the duration. One scope per public
    call is the intended use; ``_muted()`` is what suspends a scope on purpose.
    """
    previous = getattr(_TRACE, "entries", _MISSING)
    entries: list[dict] = []
    _TRACE.entries = entries
    try:
        yield entries
    finally:
        _restore_trace(previous)


@contextlib.contextmanager
def _muted():
    """Suspend this thread's trace for a stretch of work that is not the mutation itself.

    ``pull_many`` scans the whole tree first; those ``rev-parse`` probes are discovery, not
    the pull, and forty repos' worth of them would bury the commands that moved something.
    """
    previous = getattr(_TRACE, "entries", _MISSING)
    _TRACE.entries = None
    try:
        yield
    finally:
        _restore_trace(previous)


@contextlib.contextmanager
def budget(label: str, seconds: float = REST_BUDGET):
    """Answer inside the time a REST client waits — see REST_BUDGET.

    Every ``_run`` inside the block clips its own timeout to what is left, so a slow push or
    pull is CUT and reported here instead of outliving the request. A nested scope keeps the
    earliest deadline — an inner step can never buy more time — and the outer label.
    """
    previous = getattr(_DEADLINE, "scope", _MISSING)
    total = max(0.0, float(seconds))
    scope = {"at": time.monotonic() + total, "total": total, "label": label}
    if isinstance(previous, dict):
        scope["at"] = min(scope["at"], previous["at"])
        scope["total"] = previous["total"]
        scope["label"] = previous["label"]
    _DEADLINE.scope = scope
    try:
        yield scope
    finally:
        if previous is _MISSING:
            try:
                del _DEADLINE.scope
            except AttributeError:
                pass
        else:
            _DEADLINE.scope = previous


def _budget_note() -> str:
    """``"300s push budget"`` for an error message; empty outside a budget."""
    scope = getattr(_DEADLINE, "scope", None)
    if not isinstance(scope, dict):
        return ""
    return f"{scope['total']:.0f}s {scope['label']} budget"


def _clip_timeout(args: list, cwd: Optional[str], started: float,
                  timeout: float) -> tuple[float, bool]:
    """Clip one command's timeout to this thread's budget; ``(timeout, cut_by_budget)``.

    Out of time raises HERE, before git starts, so a budgeted call never spawns a command it
    cannot wait for. The refusal is traced like any other, so the pane's log drawer shows
    what was about to run when the budget ran out.
    """
    scope = getattr(_DEADLINE, "scope", None)
    if not isinstance(scope, dict):
        return timeout, False
    left = scope["at"] - time.monotonic()
    if left <= 0.05:
        message = (f"{scope['label']} ran out of its {scope['total']:.0f}s budget before "
                   f"'git {args[0]}' could start — retry to continue where it stopped")
        _record(args, cwd, started, error=message)
        raise GitOpsError(message)
    if left < timeout:
        return left, True
    return timeout, False


def _check_deadline(what: str) -> None:
    """Raise once this thread's REST budget is spent — for work between git calls.

    ``_clip_timeout`` only guards a spawn; a directory walk or a batch loop that never
    reaches ``_run`` used to outlive the budget (a ``roots=C:\\`` scan walked for minutes
    after the 300s REST deadline had passed, and the client had long given up at 330s).
    """
    scope = getattr(_DEADLINE, "scope", None)
    if isinstance(scope, dict) and scope["at"] - time.monotonic() <= 0.05:
        raise GitOpsError(
            f"{scope['label']} ran out of its {scope['total']:.0f}s budget during {what} — "
            "retry to continue where it stopped")


def _with_scope(scope: Any, fn):
    """Wrap ``fn(item)`` for a pool thread, which would otherwise lose the caller's budget.

    ``_DEADLINE`` is thread-local, so the scan/resolve pools ran every git call unclipped
    even inside a REST budget. The worker mirrors the caller's scope dict (read-only) for
    the length of one task.
    """
    def run(item):
        if isinstance(scope, dict):
            _DEADLINE.scope = scope
        try:
            return fn(item)
        finally:
            if isinstance(scope, dict):
                _DEADLINE.scope = None
    return run


def _trace_text(raw: str) -> str:
    """Bound, redact, then clip.

    Bounded so a 2 MB diff does not pay five regexes for 1200 characters of answer. Each window
    is redacted BEFORE ``_clip`` cuts it, so a credential sitting across the 600-character cut is
    still one whole match when the pattern runs. That safety leans on TRACE_TEXT being well
    under REDACT_BUDGET / 2, so a split lands in the discarded middle, not in the kept edges.
    """
    text = raw or ""
    if len(text) > REDACT_BUDGET:
        half = REDACT_BUDGET // 2
        text = text[:half] + "\n…\n" + text[-half:]
    text, _ = _redact(text)
    return _clip(text)


def _clip(text: str) -> str:
    """Head and tail: git prints its verdict first and the progress last."""
    text = (text or "").strip()
    if len(text) <= TRACE_TEXT:
        return text
    half = TRACE_TEXT // 2
    return text[:half] + "\n…\n" + text[-half:]


def _as_text(value: Any) -> str:
    """``TimeoutExpired`` hands back bytes on some Pythons even with ``text=True``."""
    if isinstance(value, bytes):
        return value.decode("utf-8", "replace")
    return value or ""


def _append_entry(entries: list, entry: dict) -> None:
    """Append one trace entry, dropping the OLDEST past TRACE_LIMIT (a leading marker counts).

    Shared by ``_record`` and ``pull_many``'s worker-merge so a pooled batch's entries
    respect the same bound as commands run in the calling thread.
    """
    marked = 1 if entries and entries[0].get("truncated") else 0
    if len(entries) - marked >= TRACE_LIMIT:
        del entries[marked]
        if marked:
            entries[0]["truncated"] += 1
        else:
            entries.insert(0, {"cmd": "…", "truncated": 1})
    entries.append(entry)


def _record(args: list, cwd: Optional[str], started: float,
            proc: Optional[subprocess.CompletedProcess] = None, error: str = "") -> None:
    """Append one invocation to this thread's open trace; a no-op outside ``traced()``.

    Past TRACE_LIMIT calls the OLDEST entry makes way, never the newest: a ``pull_many`` over
    forty repos runs several hundred commands and the ones worth reading are the LAST ones,
    where it failed. A leading marker carries the count of what was dropped and no
    ``ms``/``code``, so the drawer does not paint a fake 0ms row for it. Output is redacted
    with the same patterns the diff path uses — ``git config --list`` can print a URL with a
    credential in it.
    """
    entries = getattr(_TRACE, "entries", None)
    if entries is None:
        return
    # argv is user config too: a URL-valued `branch.<name>.pushRemote` lands here verbatim as
    # `git push -u https://user:token@host main`, so the command line is redacted like output.
    command, _ = _redact("git " + " ".join(str(a) for a in args))
    entry: dict[str, Any] = {"cmd": _clip(command),
                             "ms": int(round((time.monotonic() - started) * 1000))}
    if cwd:
        entry["cwd"] = cwd
    if proc is not None:
        entry["code"] = proc.returncode
        # `git config --list` prints every value in the repo, credentials included, and the
        # drawer needs the command and its exit code — not the dump. A FAILING config call
        # still shows its stderr, which is where the reason lives.
        if args[:1] != ["config"]:
            stdout = _trace_text(proc.stdout)
            if stdout:
                entry["out"] = stdout
        stderr = _trace_text(proc.stderr)
        if stderr:
            entry["err"] = stderr
    if error:
        entry["error"] = error
    _append_entry(entries, entry)


def _abandon(proc: subprocess.Popen) -> None:
    """Kill a timed-out command WITHOUT waiting for its pipes.

    ``subprocess.run`` kills the direct child and then reads both pipes to EOF. A killed
    git.exe can leave a transport child (ssh, git-remote-https) holding those pipes, so that
    read waited out the grandchild's own lifetime — a 5s alias measured 5.1s under a 1s
    timeout, and a wedged fetch could outlive its budget the same way. Closing the streams
    from here is no better: the reader thread holds them, and close() blocks behind that
    read. So: kill, reap the child, return. The readers are daemon threads that drain the
    leftovers in the background and are gone with the process.
    """
    with contextlib.suppress(Exception):
        proc.kill()
    with contextlib.suppress(Exception):
        proc.wait(timeout=5)


def _run(args: list, cwd: Optional[str] = None, timeout: int = 60) -> subprocess.CompletedProcess:
    if not GIT:
        raise GitOpsError("git executable not found")
    cmd = [GIT, *(["-C", cwd] if cwd else [])]
    if args[0] == "status":
        # Background polling must not take index.lock just to refresh cached stats.
        cmd.append("--no-optional-locks")
    elif "--" in args and args[0] in ("add", "restore", "reset", "rm", "diff", "ls-files"):
        # '--' stops option parsing, but git would still expand a path like a[x].txt
        # to ax.txt, even on restore. The pane and the tools select literal paths.
        cmd.append("--literal-pathspecs")
    cmd.extend(args)
    started = time.monotonic()
    run_timeout, cut = _clip_timeout(args, cwd, started, timeout)
    try:
        proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                # stdio on /dev/null: a credential helper that still asks gets
                                # EOF instead of hanging out the full timeout.
                                stdin=subprocess.DEVNULL, text=True, encoding="utf-8",
                                errors="replace", env=_env(),
                                # CREATE_NO_WINDOW: git.exe is a console program and the plugin
                                # host is a GUI process, so without it every call flashes a
                                # console window.
                                creationflags=NO_WINDOW)
    except OSError as exc:
        failure, _ = _redact(str(exc))
        _record(args, cwd, started, error=failure)
        raise
    try:
        stdout, stderr = proc.communicate(timeout=run_timeout)
    except subprocess.TimeoutExpired as exc:
        # Partial output is the only thing that explains a WEDGED fetch; a bare "timed out"
        # tells the reader nothing they did not already know. A call cut by the REST budget
        # says so: the retry continues from where this one stopped.
        _abandon(proc)
        message = (f"git {args[0]} hit the {_budget_note()} — retry to continue where it stopped"
                   if cut else f"git {args[0]} timed out after {timeout}s")
        _record(args, cwd, started,
                subprocess.CompletedProcess(args, -1, _as_text(exc.stdout), _as_text(exc.stderr)),
                error=message)
        raise GitOpsError(message) from exc
    done = subprocess.CompletedProcess(cmd, proc.returncode, stdout, stderr)
    _record(args, cwd, started, done)
    return done


def _failure(proc: subprocess.CompletedProcess, fallback: str) -> str:
    """git's own refusal, redacted: a failed fetch/push prints credentialed remote URLs."""
    text = (proc.stderr or proc.stdout or "").strip()
    return _redact(text)[0] if text else fallback


def _ok(repo: str, *args, timeout: int = 60) -> str:
    proc = _run(list(args), cwd=repo, timeout=timeout)
    if proc.returncode != 0:
        raise GitOpsError(_failure(proc, f"git {args[0]} failed"))
    return proc.stdout


def _work_tree_root(path: str) -> str:
    """``path`` itself is a work tree root, read off disk (empty string when it is not).

    A repo root, a submodule and a linked work tree all carry ``.git`` at the root (a dir or a
    ``gitdir:`` file) and the gitdir it names holds ``HEAD``; a stray empty ``.git`` directory
    holds neither, so it falls through to git's own refusal. A path reached through a symlink
    or junction resolves elsewhere for git but would echo itself here, so such a path is left
    to ``rev-parse`` too — its answer is the spelling every other caller keys on.
    """
    if not os.path.isdir(path):
        return ""
    if os.path.realpath(path) != os.path.abspath(path):
        return ""
    gitdir = _git_dir(path)
    if gitdir is None or not (gitdir / "HEAD").is_file():
        return ""
    return _canon(path)


def _has_git_marker(top: str) -> bool:
    return os.path.isdir(os.path.join(top, ".git")) or os.path.isfile(os.path.join(top, ".git"))


def _toplevel_cache_ok(path: str, cached: str) -> bool:
    """True when ``cached`` is still the work tree that owns ``path``.

    A hit used to check only that the cached root still had a ``.git``. After ``git init``
    inside a subdirectory, that root is still a repo, so status kept acting on the parent
    and listed the new work tree as an untracked folder. Walk from ``path`` up to the
    cached root: a closer ``.git`` means the cache is stale.
    """
    if not cached or not os.path.isdir(path) or not _has_git_marker(cached):
        return False
    own = _work_tree_root(path)
    if own:
        return os.path.normcase(os.path.normpath(own)) == os.path.normcase(os.path.normpath(cached))
    current = os.path.abspath(path)
    cached_key = os.path.normcase(os.path.normpath(cached))
    while True:
        here = os.path.normcase(os.path.normpath(current))
        if here == cached_key:
            return True
        if _work_tree_root(current):
            return False
        parent = os.path.dirname(current)
        if parent == current:
            return False
        current = parent


def toplevel(path: str) -> str:
    key = os.path.normcase(os.path.normpath(path))
    with _TOPLEVEL_GUARD:
        cached = _TOPLEVEL_CACHE.get(key)
    if cached and _toplevel_cache_ok(path, cached):
        return cached
    # A root needs no process: the probe above answers the one question `rev-parse
    # --show-toplevel` is asked here, and costs one stat instead of one git spawn (~34ms).
    top = _work_tree_root(path)
    if not top:
        proc = _run(["rev-parse", "--show-toplevel"], cwd=path, timeout=20)
        if proc.returncode != 0:
            raise GitOpsError(f"not a git work tree: {path}")
        top = proc.stdout.strip().replace("\\", "/")
    with _TOPLEVEL_GUARD:
        if len(_TOPLEVEL_CACHE) >= _TOPLEVEL_CACHE_MAX and key not in _TOPLEVEL_CACHE:
            _TOPLEVEL_CACHE.pop(next(iter(_TOPLEVEL_CACHE)))  # dicts keep insertion order
        _TOPLEVEL_CACHE[key] = top
    return top


def _git_dir(top: str) -> Optional[Path]:
    """The repository's git dir, resolved without a subprocess (a dir, or a ``gitdir:`` file)."""
    dot = os.path.join(top, ".git")
    if os.path.isdir(dot):
        return Path(dot)
    if os.path.isfile(dot):
        try:
            with open(dot, "r", encoding="utf-8", errors="replace") as fh:
                for line in fh:
                    if line.startswith("gitdir:"):
                        target = line.split(":", 1)[1].strip()
                        found = Path(target) if os.path.isabs(target) else (Path(top) / target)
                        # A submodule's gitdir is written as ../../.git/modules/<name>:
                        # normalise so the parent work tree is readable off the prefix.
                        return Path(os.path.normpath(str(found)))
        except OSError:
            return None
    return None


# ── repo resolution ───────────────────────────────────────────────────────

def _scan_roots(roots: Iterable[str], depth: int = 6) -> list[str]:
    """Every .git (dir or file) under each root, pruned of heavy dirs."""
    hits: list[str] = []
    roots = [os.path.abspath(os.path.expanduser(root)) for root in roots]
    explicit = {os.path.normcase(root) for root in roots}
    for root in roots:
        _check_deadline("the repository scan")
        if not os.path.isdir(root):
            continue
        if depth == 0:
            if _has_git_marker(root):
                hits.append(root)
            continue
        base_depth = root.rstrip("/\\").count(os.sep)
        for dirpath, dirnames, filenames in os.walk(root, topdown=True):
            # A budgeted caller (the REST door) must not watch a huge tree crawl past its
            # deadline between git spawns — the walk checks the same deadline per directory.
            _check_deadline("the repository scan")
            # The repo check runs BEFORE the depth prune: a work tree sitting exactly `depth`
            # levels below the root is in range, and used to be pruned before it was seen.
            if ".git" in dirnames or ".git" in filenames:
                hits.append(dirpath)
            if dirpath != root and dirpath.count(os.sep) - base_depth >= depth:
                dirnames[:] = []
                continue
            dirnames[:] = [d for d in dirnames if d not in SKIP_DIRS]
            # A nested explicit root will be walked with its own full depth.
            if len(explicit) > 1:
                dirnames[:] = [d for d in dirnames
                               if os.path.normcase(os.path.join(dirpath, d)) not in explicit]
    return hits


def _scan_cached(roots: list[str], depth: int, fresh: bool = False) -> list[str]:
    """``_scan_roots`` memoised for SCAN_CACHE_TTL.

    The walk is the expensive half of a short-name resolve (4.6s on a 56-repo tree) and a
    caller repeating one repo name asks the same question every call. Staleness is bounded
    by the TTL, and a moved/deleted work tree still fails on its own ``toplevel`` check.
    The table is bounded (SCAN_CACHE_MAX): the key carries caller-supplied roots, so an
    unpruned table was memory a REST caller could grow one ``roots=…`` at a time. ``fresh``
    is the explicit refresh: it skips the TTL hit but still writes the new table back under
    the same key, so the ordinary call right after sees the same fresh answer.
    """
    key = (tuple(roots), depth)
    now = time.monotonic()
    if not fresh:
        with _SCAN_GUARD:
            hit = _SCAN_CACHE.get(key)
            if hit and (now - hit[0]) < SCAN_CACHE_TTL:
                return hit[1]
    found = _scan_roots(roots, depth)
    now = time.monotonic()
    with _SCAN_GUARD:
        _SCAN_CACHE[key] = (now, found)
        for stale in [k for k, (stamp, _) in _SCAN_CACHE.items()
                      if k != key and now - stamp >= SCAN_CACHE_TTL]:
            _SCAN_CACHE.pop(stale, None)
        while len(_SCAN_CACHE) > SCAN_CACHE_MAX:
            oldest = min((k for k in _SCAN_CACHE if k != key),
                         key=lambda k: _SCAN_CACHE[k][0])
            _SCAN_CACHE.pop(oldest, None)
    return found


def _kind(top: str) -> dict:
    """main/submodule + parent, decided from .git on disk (no subprocess)."""
    dot = os.path.join(top, ".git")
    if not os.path.isfile(dot):  # a real .git dir (or nothing): an ordinary work tree
        return {"kind": "main", "parent": ""}
    gitdir = _git_dir(top)
    text = str(gitdir).replace("\\", "/") if gitdir else ""
    if "/.git/modules/" in text:  # submodule: the parent work tree is the gitdir's prefix
        return {"kind": "submodule", "parent": text.split("/.git/modules/")[0]}
    return {"kind": "main", "parent": ""}  # a linked work tree keeps its own branch


def _probe(top: str) -> dict:
    """One repo's light state: a single git call, plus a filesystem kind lookup.

    A work tree git cannot read is still a work tree: it comes back with ``error`` set
    instead of being dropped, so the pane can say why it is not answering.
    """
    try:
        state = _light_state(top, untracked=True)
    except GitOpsError as exc:
        return {"path": top.replace("\\", "/"), **_kind(top), "branch": "", "upstream": "",
                "ahead": None, "behind": None, "dirty": 0, "error": str(exc)}
    return {"path": top.replace("\\", "/"), **_kind(top), **state}


def _canon(path: str) -> str:
    """One spelling per repository: a scan hit and `rev-parse --show-toplevel` must not double-count."""
    return os.path.normpath(path).replace("\\", "/")


def _unprobed(top: str) -> dict:
    """One repo's row when a scan skipped status probing: the list paints before any git spawn."""
    return {"path": top.replace("\\", "/"), **_kind(top), "branch": "", "upstream": "",
            "ahead": None, "behind": None, "dirty": None, "pending": True}


def scan(roots: Optional[list[str]], depth: int = 6, submodules: bool = True,
         workers: int = SCAN_WORKERS, fresh: bool = False, probe: bool = True,
         cwd: Optional[str] = None) -> dict:
    """``probe=False`` answers the list from disk alone: each row carries ``pending`` and the
    caller fills its branch/dirty in with its own status read, so a big tree paints at once."""
    if not roots:
        raise GitOpsError("no roots to scan")
    # Batch pull uses this same entry point. Never iterate a malformed string one
    # character at a time (a lone slash would expand the scan to the volume root).
    if not isinstance(roots, (list, tuple)):
        raise GitOpsError("roots must be a list of directories")
    unique = {}
    for root in roots:
        if not isinstance(root, (str, os.PathLike)) or not str(root).strip() or "\0" in str(root):
            raise GitOpsError("roots must contain non-empty directory names")
        path = os.path.abspath(os.path.join(cwd or "", os.path.expanduser(root)))
        unique.setdefault(os.path.normcase(path), path)
    roots = list(unique.values())
    depth = max(0, min(int(depth), MAX_SCAN_DEPTH))  # one clamp, every caller
    tops: dict[str, str] = {}

    def add(path: str) -> None:
        tops.setdefault(os.path.normcase(_canon(path)), _canon(path))

    # `fresh` is the manual-refresh door: the walk memo (SCAN_CACHE_TTL) exists for a
    # repeated short-name resolve, never to hide a repo the user just created from a
    # refresh they explicitly asked for. `fresh` still writes the new table back.
    for hit in _scan_cached(roots, depth, fresh):
        add(hit)
    for root in roots:  # a root inside a work tree still surfaces that repo
        try:
            add(toplevel(root))
        except GitOpsError:
            continue
    ordered = sorted(tops.values())
    if not submodules:
        # Excluded submodules can be the most expensive status calls in a workspace.
        ordered = [top for top in ordered if _kind(top)["kind"] != "submodule"]
    scope = getattr(_DEADLINE, "scope", None)
    if not probe:
        probed = [_unprobed(t) for t in ordered]
    elif len(ordered) <= 1:
        probed = [_probe(t) for t in ordered]
    else:
        with ThreadPoolExecutor(max_workers=max(1, min(workers, len(ordered)))) as pool:
            probed = list(pool.map(_with_scope(scope, _probe), ordered))
    return {"roots": roots, "count": len(probed), "repos": probed}


def resolve_repo(repo: Optional[str], cwd: str) -> str:
    """Absolute path, path relative to cwd, or a short name found under cwd."""
    if not repo or repo == ".":
        return toplevel(cwd)
    candidate = repo if os.path.isabs(repo) else os.path.join(cwd, repo)
    if os.path.exists(candidate):
        return toplevel(os.path.abspath(candidate))
    if os.path.isabs(repo):
        raise GitOpsError(f"repo not found: {repo}")
    wanted = repo.replace("\\", "/").strip("/")
    scan_root = os.path.abspath(os.path.expanduser(cwd))
    matches = [p for p in _scan_cached([scan_root], MAX_SCAN_DEPTH)
               if p.replace("\\", "/").endswith("/" + wanted) or os.path.basename(p) == wanted]
    if len(matches) <= 1:
        tops = sorted({toplevel(m) for m in matches})
    else:
        scope = getattr(_DEADLINE, "scope", None)
        with ThreadPoolExecutor(max_workers=min(SCAN_WORKERS, len(matches))) as pool:
            tops = sorted(set(pool.map(_with_scope(scope, toplevel), matches)))
    if not tops:
        raise GitOpsError(f"repo not found: {repo} (tried path under {cwd} and a scan of it)")
    if len(tops) > 1:
        raise GitOpsError(f"repo name {repo!r} is ambiguous: {', '.join(tops)}")
    return tops[0]


# ── concurrency ──────────────────────────────────────────────────────────
# The pane and the agent can reach one repo in the same second; a second `git commit` (or a
# rebase during a pull) then dies on index.lock. One lock per work tree serialises the
# mutating verbs instead of failing them. Submodules are their own key, so a parent commit
# that steps into one (``_commit_submodules``) locks two different repos, never the same.
# The table itself lives in gitops_state (see the shared-state block above): the pane's copy
# of this module and the agent's copy must hand out the SAME lock for one work tree.

LOCK_WAIT = 300  # a running push/pull may hold the repo this long


@contextlib.contextmanager
def _repo_lock(top: str):
    key = os.path.normcase(os.path.normpath(top))
    with _LOCKS_GUARD:
        lock = _REPO_LOCKS.setdefault(key, threading.Lock())
    # A budgeted REST call must answer inside its budget: an unbudgeted 300s lock wait on
    # top of a 300s REST budget is 600s, well past the pane's 330s client timeout.
    wait = LOCK_WAIT
    scope = getattr(_DEADLINE, "scope", None)
    clipped = False
    if isinstance(scope, dict):
        left = scope["at"] - time.monotonic()
        if left < wait:
            wait = max(0.05, left)
            clipped = True
    if not lock.acquire(timeout=wait):
        if clipped and isinstance(scope, dict):
            raise GitOpsError(
                f"{scope['label']} ran out of its {scope['total']:.0f}s budget waiting for the "
                f"repo lock on {top} — another git operation still holds it; retry shortly")
        raise GitOpsError(f"another git operation is still running on {top} after {LOCK_WAIT}s")
    try:
        yield
    finally:
        lock.release()


# ── state ────────────────────────────────────────────────────────────────

def _status_text(top: str, untracked: bool = True) -> str:
    """Read one ``status --porcelain=v2 -z`` snapshot.

    Untracked entries are always listed per FILE (``-uall``): git's normal walk collapses a
    new directory into one ``dir/`` entry, which no caller can act on — the pane drew it as a
    nameless row, and ``git add`` staged the files under it while the trailing-slash pathspec
    never matched them again, so the commit then refused its own selection. Enumerating costs
    ~15ms on a 20k-untracked-file tree, so every untracked read pays it.
    """
    return _ok(top, "status", "--porcelain=v2", "--branch", "-z",
               "-uall" if untracked else "-uno", timeout=GIT_TIMEOUT["status"])


def _porcelain(top: str, untracked: bool = True) -> dict:
    return _parse_porcelain(_status_text(top, untracked))


def _parse_porcelain(text: str, *, summary: bool = False) -> dict:
    """Read the branch headers and either count or decode the change records.

    Record shapes (NUL-terminated, so a path with spaces stays one path):
      1 <XY> ... <path>              ordinary change
      2 <XY> ... <path> NUL <origin> rename/copy: the original path is its own token
      u <XY> ... <path>              unmerged
      ? <path> / ! <path>            untracked / ignored
    """
    out = {"oid": "", "branch": "", "upstream": "", "ahead": None, "behind": None}
    if summary:
        out["dirty"] = 0
    else:
        out["files"] = []
    tokens = text.split("\0")
    i = 0
    while i < len(tokens):
        token = tokens[i]
        i += 1
        if not token:
            continue
        kind = token[0]
        if kind == "#":
            key, _, value = token[2:].partition(" ")
            if key == "branch.oid":
                out["oid"] = "" if value.startswith("(") else value
            elif key == "branch.head":
                out["branch"] = "" if value.startswith("(") else value
            elif key == "branch.upstream":
                out["upstream"] = value
            elif key == "branch.ab":
                for part in value.split():
                    if part.startswith("+"):
                        out["ahead"] = int(part[1:] or 0)
                    elif part.startswith("-"):
                        out["behind"] = int(part[1:] or 0)
        elif summary:
            # Background repo rows need a count, not a dict for every path. Skip
            # a rename's origin even if its name looks like a branch header.
            if kind in ("1", "2", "u", "?", "!"):
                out["dirty"] += 1
            if kind == "2":
                i += 1
        elif kind == "1":
            fields = token.split(" ", 8)
            if len(fields) > 8:
                out["files"].append(_change(fields[1], fields[3], fields[8]))
        elif kind == "2":
            fields = token.split(" ", 9)
            origin = tokens[i] if i < len(tokens) else ""
            i += 1
            if len(fields) > 9:
                out["files"].append(_change(fields[1], fields[3], fields[9], origin))
        elif kind == "u":
            fields = token.split(" ", 10)
            if len(fields) > 10:
                out["files"].append({"code": fields[1], "path": fields[10]})
        elif kind in ("?", "!"):
            out["files"].append({"code": "??" if kind == "?" else "!!", "path": token[2:]})
    return out


def _change(code: str, mode: str, path: str, origin: str = "") -> dict:
    """One status entry. ``submodule`` marks a gitlink: its uncommitted work lives in the
    submodule's own work tree, so ``git add`` here stages only a moved commit, never an edit
    — the flag lets staging leave that state alone instead of failing the commit."""
    entry: dict[str, Any] = {"code": code, "path": path}
    if origin:
        entry["from"] = origin
    if mode == "160000":
        entry["submodule"] = True
    return entry


def _dirty(top: str) -> list[dict]:
    return _porcelain(top)["files"]


def _light_state(top: str, *, untracked: bool = False) -> dict:
    state = _parse_porcelain(_status_text(top, untracked), summary=True)
    return {
        "branch": state["branch"] or "DETACHED",
        "upstream": state["upstream"],
        "ahead": state["ahead"],
        "behind": state["behind"],
        "dirty": state["dirty"],
    }


def _lock(top: str) -> str:
    gitdir = _git_dir(top)
    if not gitdir:
        return ""
    lock = gitdir / "index.lock"
    try:
        if not lock.exists():
            return ""
        return (f"stale? {lock} ({lock.stat().st_size} bytes) — "
                "check for a running git process before removing")
    except OSError:
        return ""


# ── in-progress operation ────────────────────────────────────────────────
# A conflicted rebase/merge leaves a work tree that reads as "DETACHED with one unmerged
# file": the pane drew that as an ordinary detached checkout, a second pull refused with
# the wrong reason, and `commit` — the one verb that must never fire there — succeeded onto
# the operation's throwaway HEAD (verified against a real conflicted rebase). The git dir
# names the operation, so one filesystem probe answers it before any caller decides.
OPERATION_MARKERS = (
    ("MERGE_HEAD", "merge"),
    ("CHERRY_PICK_HEAD", "cherry-pick"),
    ("REVERT_HEAD", "revert"),
    ("BISECT_LOG", "bisect"),
)
OPERATION_ACTIONS = ("continue", "abort", "skip")
# Operations that hold the repository hostage: each one parks the real branch somewhere the
# ordinary verbs would act on behind the caller's back. `bisect` is reported but never
# blocking — it can run for hours while normal work continues. `am` blocks like the rest: the
# patch series owns the branch until it is continued or aborted.
BLOCKING_OPERATIONS = ("rebase", "merge", "cherry-pick", "revert", "am")
# How a kind is named in a refusal: "git am in progress" reads better than "am in progress".
OPERATION_LABELS = {"am": "git am"}


def operation(top: str) -> str:
    """The operation the git dir says is unfinished, or ``""`` — a pure filesystem read.

    ``git am`` and ``git rebase --apply`` share ``.git/rebase-apply`` and each can only be
    finished by its OWN command ("It looks like 'git am' is in progress. Cannot rebase."),
    so the marker inside the directory decides which one it is: ``applying`` for am,
    ``rebasing`` for rebase (both verified against git). Anything else in there is reported
    as a rebase, which is what older git wrote.
    """
    gitdir = _git_dir(top)
    if not gitdir:
        return ""
    if (gitdir / "rebase-merge").exists():  # merge backend: interactive rebase, git >= 2.26 default
        return "rebase"
    applying = gitdir / "rebase-apply"
    if applying.exists():
        return "am" if (applying / "applying").exists() else "rebase"
    for marker, kind in OPERATION_MARKERS:
        if (gitdir / marker).exists():
            return kind
    return ""


def _refuse_in_flight(top: str, verb: str) -> None:
    """Refuse a verb an unfinished operation would corrupt, naming the way out.

    commit/push/pull/discard all write refs or the work tree; while a rebase holds the real
    branch in a throwaway HEAD, every one of them acts on the wrong state.
    """
    kind = operation(top)
    if kind not in BLOCKING_OPERATIONS:
        return
    raise GitOpsError(
        f"{OPERATION_LABELS.get(kind, kind)} in progress: '{verb}' is refused until it is finished — "
        "call git_operation with action='continue' or action='abort'")


def _operation_args(kind: str, action: str) -> list[str]:
    """git's own command for one continuation. A merge has no 'skip'.

    The kind IS the subcommand: rebase, merge, cherry-pick, revert and am all take
    ``--continue`` / ``--abort`` and (except merge) ``--skip``, so one shape covers them.
    """
    if kind == "bisect":
        raise GitOpsError("bisect in progress: finish it with 'git bisect reset' in a shell")
    if action == "skip" and kind not in ("rebase", "cherry-pick", "revert", "am"):
        raise GitOpsError(f"a {kind} has no 'skip' — use action='continue' or action='abort'")
    return [kind, f"--{action}"]


def _unmerged(top: str) -> list[str]:
    """Paths git still counts as conflicted ("<mode> <sha> <stage>\\t<path>" per token)."""
    proc = _run(["ls-files", "-u", "-z"], cwd=top, timeout=GIT_TIMEOUT["commit"])
    return list(dict.fromkeys(entry.split("\t", 1)[-1] for entry in proc.stdout.split("\0")
                              if entry))


def git_operation(repo: str, action: str, cwd: str) -> dict:
    """Finish the operation a conflicted pull, merge, rebase or `git am` left behind.

    ``continue`` requires the conflicts already resolved and STAGED: git refuses it
    otherwise, and auto-staging would turn a half-resolved file into a commit, so the
    unmerged paths are named instead. ``abort`` puts the branch back where it was and
    ``skip`` drops the one commit (or patch) being replayed. Each kind runs its OWN git
    command — a `git am` cannot be continued with `git rebase --continue`. The reply carries
    the state afterwards, so a caller can prove the operation is really gone.
    """
    if action not in OPERATION_ACTIONS:
        raise GitOpsError("action must be 'continue', 'abort' or 'skip'")
    top = resolve_repo(repo, cwd)
    with _repo_lock(top):
        kind = operation(top)
        if not kind:
            raise GitOpsError("no operation in progress — nothing to continue or abort")
        if action == "continue":
            unmerged = _unmerged(top)
            if unmerged:
                raise GitOpsError(
                    f"{kind} stopped on {len(unmerged)} unresolved path(s): "
                    + ", ".join(unmerged)
                    + " — resolve and stage them, then continue, or abort")
        proc = _run(_operation_args(kind, action), cwd=top, timeout=GIT_TIMEOUT["pull"])
        if proc.returncode != 0:
            text = _failure(proc, f"git {kind} --{action} failed")
            if operation(top):  # another conflict: the operation survives the attempt
                text += f" — the {kind} is still in progress; resolve it or abort"
            raise GitOpsError(text)
        after = _porcelain(top, untracked=False)
        return {"path": top, "operation": kind, "action": action,
                "done": not operation(top),
                "branch": after["branch"] or "DETACHED",
                "head": (after["oid"] or "")[:7]}


def status(repo: str, cwd: str, *, known_sig: str = "", summary: bool = False) -> dict:
    top = resolve_repo(repo, cwd)
    if summary:
        return {"path": top, **_light_state(top, untracked=True)}
    # Always ask Git. Matching the displayed snapshot before parsing avoids
    # building and sending thousands of file records on an unchanged poll.
    raw = _status_text(top)
    digest = hashlib.blake2b(raw.encode("utf-8", "replace"), digest_size=8).hexdigest()
    lock, in_flight = _lock(top), operation(top)
    # Both markers can appear while the porcelain output is byte-identical.
    sig = digest + f"|{in_flight}" + ("|lock" if lock else "")
    if known_sig == sig:
        return {"path": top, "sig": sig, "unchanged": True}
    state = _parse_porcelain(raw)
    branch = state["branch"] or "DETACHED"
    # One process, not two: `status --porcelain=v2 --branch` prints branch.upstream but no
    # branch.ab line when the upstream ref is missing (verified against a deleted remote
    # branch), so "upstream set + ahead unknown" IS the gone signal — no for-each-ref needed.
    gone = "[gone]" if (state["upstream"] and state["ahead"] is None) else ""
    return {"path": top, "branch": branch, "upstream": state["upstream"],
            "ahead": state["ahead"], "behind": state["behind"], "gone": gone,
            "files": state["files"], "lock": lock,
            "operation": in_flight, "sig": sig,
            "head": state["oid"][:7] if state["oid"] else ""}


# ── branches ─────────────────────────────────────────────────────────────
# One `for-each-ref` run answers every LOCAL branch with its upstream and the drift git
# already computes: `%(upstream:track)` is the compact "[ahead 1, behind 2]" it prints,
# "[gone]" for a deleted upstream and empty when the branch tracks nothing.
# `%(refname:lstrip=2)` is the full branch name; `%(refname:short)` would answer the ambiguous
# `heads/main` for a branch that shares its name with a tag (verified against git 2.56).
BRANCH_FORMAT = "%(HEAD)%00%(refname:lstrip=2)%00%(upstream:short)%00%(upstream:track)"
TRACK_RE = re.compile(r"(ahead|behind) (\d+)")


def _branch_list(top: str) -> dict:
    """Local branches of one work tree, and which of them is checked out.

    A detached HEAD belongs to no ref, so no row carries ``*``: ``detached`` is that state.
    A repo with no commit yet (unborn HEAD) owns no ref either, but nothing can be detached
    there — it is a repo with no branch YET, and the answer says so instead of pretending.
    """
    proc = _run(["for-each-ref", f"--format={BRANCH_FORMAT}", "refs/heads"],
                cwd=top, timeout=GIT_TIMEOUT["status"])
    if proc.returncode != 0:
        raise GitOpsError(_failure(proc, "git for-each-ref failed"))
    rows: list[dict] = []
    current = ""
    # `split("\n")`, never `splitlines()`: Python ALSO breaks a line at U+0085/U+2028/U+2029, and
    # git lets a branch name carry those (verified: `refs/heads/line\\u2028sep` exists and
    # `splitlines()` tears its one record into two rows whose names cannot be switched to).
    for line in proc.stdout.split("\n"):
        if not line.strip():
            continue
        head, name, upstream, track = (line.split("\0") + ["", "", "", ""])[:4]
        ahead = behind = None
        for what, count in TRACK_RE.findall(track):
            if what == "ahead":
                ahead = int(count)
            else:
                behind = int(count)
        row: dict[str, Any] = {"name": name, "upstream": upstream,
                               "ahead": ahead, "behind": behind,
                               "gone": "[gone]" in track}
        if head.strip() == "*":
            current = name
            row["current"] = True
        rows.append(row)
    return {"path": top, "current": current, "detached": not current and bool(rows),
            "branches": rows}


def branches(repo: str, cwd: str) -> dict:
    """Every local branch (name / upstream / ahead-behind / which one is checked out)."""
    return _branch_list(resolve_repo(repo, cwd))


def switch_branch(repo: str, branch: str, cwd: str) -> dict:
    """Check out one EXISTING local branch, under git's own work-tree policy.

    The name is validated against the repo's own branch list before the switch process runs, and
    the command reaches git after a ``--`` that ends option parsing: plumbing can create a ref
    whose name begins with a dash (`refs/heads/-f` — verified), and that name must arrive as a
    branch name, never as a flag. Nothing here creates a branch, so no ``--guess`` can turn a
    remote tracking ref into one behind the caller's back.

    Uncommitted work follows git's normal rule (it comes along, and git refuses only where
    the switch would overwrite a local edit, naming the path): that refusal IS the answer,
    so nothing here discards, stashes or force-checks-out.
    """
    top = resolve_repo(repo, cwd)
    # The name is compared and passed VERBATIM: git's ref-format rules allow a ref name to begin
    # with — or consist entirely of — whitespace git itself accepts (`refs/heads/\xa0` is legal,
    # verified), and the listing hands back exactly the refname it read. So the gate is "empty
    # string", never `strip()`: trimming would turn `\xa0main` into `main` (switching a branch
    # nobody picked) and would refuse the NBSP-only branch the listing just offered. A non-string
    # payload (a JSON number or list) is treated as absent, not crashed on.
    name = branch if isinstance(branch, str) else ""
    if not name:
        raise GitOpsError("a branch name is required")
    with _repo_lock(top):
        _refuse_in_flight(top, "switch")
        listing = _branch_list(top)
        if name not in {row["name"] for row in listing["branches"]}:
            raise GitOpsError(f"no local branch {name!r} — this switcher only moves between "
                              "existing branches")
        proc = _run(["switch", "--", name], cwd=top, timeout=GIT_TIMEOUT["pull"])
        if proc.returncode != 0:
            raise GitOpsError(_failure(proc, f"git switch {name} failed"))
        after = _porcelain(top, untracked=False)
        return {"path": top, "branch": after["branch"] or "DETACHED", "previous": listing["current"],
                "head": (after["oid"] or "")[:7], "dirty": len(after["files"])}


# ── remote branches ──────────────────────────────────────────────────────
# One `for-each-ref` over refs/remotes answers every remote-tracking branch. The refname
# is split against the configured remote names (longest prefix first: a remote name may
# itself contain a slash), and a symbolic ref (origin/HEAD -> origin/main) is an alias,
# not a branch, so it is left out. The drift numbers come from the LOCAL branch whose
# upstream is that ref — a remote branch no local branch tracks has none, and nothing is
# invented for it.
REMOTE_REF_FORMAT = "%(refname:lstrip=2)%00%(symref)"


def _remote_branch_list(top: str) -> dict:
    """Every remote-tracking branch of one work tree, with its local twin's drift."""
    proc = _run(["for-each-ref", f"--format={REMOTE_REF_FORMAT}", "refs/remotes"],
                cwd=top, timeout=GIT_TIMEOUT["status"])
    if proc.returncode != 0:
        raise GitOpsError(_failure(proc, "git for-each-ref failed"))
    remotes = sorted(_remote_names(top), key=len, reverse=True)
    local_listing = _branch_list(top)
    by_upstream = {row["upstream"]: row for row in local_listing["branches"] if row["upstream"]}
    local_names = {row["name"] for row in local_listing["branches"]}
    current = next((row["upstream"] for row in local_listing["branches"] if row.get("current")), "")
    rows: list[dict] = []
    for line in proc.stdout.split("\n"):
        if not line.strip():
            continue
        name, symref = (line.split("\0") + ["", ""])[:2]
        if symref:
            continue
        remote = next((r for r in remotes if name.startswith(r + "/")), "")
        branch = name[len(remote) + 1:] if remote else name
        twin = by_upstream.get(name)
        rows.append({"name": name, "remote": remote, "branch": branch,
                     "local": branch in local_names, "current": name == current,
                     "ahead": twin["ahead"] if twin else None,
                     "behind": twin["behind"] if twin else None})
    return {"path": top, "current": current, "branches": rows}


def remote_branches(repo: str, cwd: str) -> dict:
    """Every remote-tracking branch (name / remote / branch / local twin / drift / current upstream)."""
    return _remote_branch_list(resolve_repo(repo, cwd))


# ── remotes ──────────────────────────────────────────────────────────────────────

def remotes(repo: str, cwd: str) -> dict:
    """The repo's configured remotes, and which one this branch uses to push and to pull.

    One config read + ``git remote`` + HEAD straight off disk: no status spawn, no network.
    ``active.push`` is what a push resolves to (pushRemote, pushDefault, branch.remote,
    origin, the only remote); ``active.pull`` is the upstream's remote. They differ exactly
    on the repo whose pushDefault contradicts its upstream — the case that made a push land
    on one remote while the pane quoted the other.
    """
    top = resolve_repo(repo, cwd)
    seen = _config_entries(top)
    names = _remote_names(top)
    branch = _head_branch(top)
    active_push = (_pick_remote(seen, branch, lambda: names, strict=False) or "") if branch else ""
    active_pull = seen.get(f"branch.{branch}.remote", "") if branch else ""
    rows = [{"name": name,
             "url": _redact(seen.get(f"remote.{name}.url", ""))[0],
             "push": name == active_push, "pull": name == active_pull} for name in names]
    return {"path": top, "branch": branch, "remotes": rows,
            "active": {"push": active_push, "pull": active_pull}}


def set_remote(repo: str, remote: str, cwd: str) -> dict:
    """Make one remote the branch's remote for BOTH push and pull — git's own config only.

    No plugin-private state: ``branch.<name>.pushRemote`` (which outranks ``remote.pushDefault``,
    the key that made a push land elsewhere while the pane quoted the upstream) plus the
    upstream itself through ``git branch --set-upstream-to=<remote>/<branch>``. The CLI and
    TortoiseGit therefore see the same answer. Every refusal that can be read up front fires
    before the first write: unknown remote, detached HEAD, an unfinished operation, or no
    ``<remote>/<branch>`` on that remote to track yet.
    """
    top = resolve_repo(repo, cwd)
    name = remote.strip() if isinstance(remote, str) else ""
    if not name:
        raise GitOpsError("a remote name is required")
    with _repo_lock(top):
        _refuse_in_flight(top, "set_remote")
        _check_remote(top, name)
        state = _light_state(top)
        branch = state["branch"]
        if branch == "DETACHED":
            raise GitOpsError("detached HEAD: check out a branch before picking its remote")
        # Same rule as _push: only the upstream's own remote names the merge branch
        # (master tracking origin/main picked on origin still tracks origin/main).
        # Any OTHER remote gets a same-named branch: master tracked onto backup is
        # backup/master, not backup/main.
        upstream_remote, merge = _upstream_target(top, branch, state["upstream"])
        track_branch = (merge or branch) if upstream_remote == name else branch
        target = f"{name}/{track_branch}"
        found = _run(["rev-parse", "--verify", "--quiet", f"refs/remotes/{target}"],
                     cwd=top, timeout=GIT_TIMEOUT["status"])
        if found.returncode != 0:
            raise GitOpsError(f"remote {name!r} has no branch {track_branch!r} to track ({target}); "
                              f"push it there first: git push -u {name} {track_branch}")
        proc = _run(["branch", f"--set-upstream-to={target}", branch], cwd=top,
                    timeout=GIT_TIMEOUT["status"])
        if proc.returncode != 0:
            raise GitOpsError(_failure(proc, f"git branch --set-upstream-to {target} failed"))
        _ok(top, "config", f"branch.{branch}.pushRemote", name)
        after = _light_state(top)
        return {"path": top, "branch": branch, "remote": name,
                "upstream": after["upstream"], "push_remote": name}


def switch_remote_branch(repo: str, remote_branch: str, cwd: str) -> dict:
    """Check out one remote-tracking branch.

    A local branch of the same name that already exists is switched to AS IT IS (no reset,
    no fast-forward: work on it is untouched). Otherwise a local tracking branch is created
    from the remote ref with ``git switch -c <branch> --track <remote>/<branch>``. Uncommitted
    work follows git's normal rule (it comes along, and git refuses only where the switch
    would overwrite a local edit, naming the path): that refusal IS the answer, so nothing
    here discards, stashes or force-checks-out.

    The name is validated against the repo's own remote-branch listing before the switch
    process runs; the reply says whether a local branch was created (``created``).
    """
    top = resolve_repo(repo, cwd)
    name = remote_branch if isinstance(remote_branch, str) else ""
    if not name:
        raise GitOpsError("a remote branch name is required")
    with _repo_lock(top):
        _refuse_in_flight(top, "switch")
        listing = _remote_branch_list(top)
        entry = next((row for row in listing["branches"] if row["name"] == name), None)
        if entry is None:
            raise GitOpsError(f"no remote branch {name!r}")
        local = entry["branch"]
        local_listing = _branch_list(top)
        exists = local in {row["name"] for row in local_listing["branches"]}
        if exists:
            proc = _run(["switch", "--", local], cwd=top, timeout=GIT_TIMEOUT["pull"])
        elif local.startswith("-"):
            # `git switch -c` / `git branch` refuse a name that looks like an option.
            # Plumbing can still create refs/heads/-f; then switch and set upstream.
            sha = _ok(top, "rev-parse", "--verify", f"refs/remotes/{name}").strip()
            created_ref = _run(["update-ref", f"refs/heads/{local}", sha], cwd=top,
                               timeout=GIT_TIMEOUT["status"])
            if created_ref.returncode != 0:
                raise GitOpsError(_failure(created_ref, f"git update-ref refs/heads/{local} failed"))
            proc = _run(["switch", "--", local], cwd=top, timeout=GIT_TIMEOUT["pull"])
            if proc.returncode == 0:
                track = _run(["branch", f"--set-upstream-to={name}"], cwd=top,
                             timeout=GIT_TIMEOUT["status"])
                if track.returncode != 0:
                    raise GitOpsError(_failure(track, f"git branch --set-upstream-to {name} failed"))
        else:
            proc = _run(["switch", "-c", local, "--track", "--", name],
                        cwd=top, timeout=GIT_TIMEOUT["pull"])
        if proc.returncode != 0:
            raise GitOpsError(_failure(proc, f"git switch {name} failed"))
        after = _porcelain(top, untracked=False)
        return {"path": top, "branch": after["branch"] or "DETACHED",
                "previous": local_listing["current"], "remote": name,
                "created": not exists, "head": (after["oid"] or "")[:7],
                "dirty": len(after["files"])}


# ── message validation ───────────────────────────────────────────────────

def validate_message(message: str) -> Optional[str]:
    lines = message.strip("\n").split("\n")
    header = lines[0].strip() if lines else ""
    if not header:
        return "empty commit message"
    if not HEADER_RE.match(header):
        return ("header must be '<type>(<scope>): <subject>' with type in "
                "%s" % "/".join(VALID_TYPES))
    if len(header) > 72:
        return f"header longer than 72 chars ({len(header)})"
    subject = header.split(": ", 1)[1]
    # The lowercase rule targets English sentences. A Chinese subject legitimately starts with
    # the identifier or proper noun it changes ("UTextVal 新增…"), which is not a capitalised
    # verb — rejecting it failed every commit whose diff was code in that module.
    if subject[:1].isupper() and not CJK_RE.search(subject):
        return "subject must start lowercase (lead with the native verb for non-Latin text)"
    if header.endswith("."):
        return "header must not end with a period"
    body = lines[1:]
    if body and body[0].strip():
        return "body must be separated from the header by a blank line"
    # Body line length is not validated: `wrap_body` repairs a long line before the message
    # is written, so an over-long generated line can never turn into a failed commit.
    return None


def wrap_body(message: str, width: int = 72) -> str:
    """Re-wrap the body at ``width``; the header and its blank separator stay untouched.

    Indented lines and fenced code are left alone — re-flowing a code sample would corrupt
    it, and a code block is the one place a long line is legitimate.
    """
    header, sep, body = message.strip("\n").partition("\n\n")
    if not sep or not body.strip():
        return header.strip()
    lines: list[str] = []
    for line in body.split("\n"):
        if len(line) <= width or line.startswith((" ", "\t", "```")):
            lines.append(line.rstrip())
            continue
        current = ""
        for word in line.split(" "):
            while len(word) > width:  # one unbreakable token: split it, keep the rest
                if current:
                    lines.append(current)
                    current = ""
                lines.append(word[:width])
                word = word[width:]
            if not current:
                current = word
            elif len(current) + 1 + len(word) <= width:
                current += " " + word
            else:
                lines.append(current)
                current = word
        if current:
            lines.append(current)
    return header.strip() + "\n\n" + "\n".join(lines).strip("\n")


# ── paths / staging ──────────────────────────────────────────────────────

SWEEPING = {"-A", "--all", ".", "-u", "--update", ":/*"}
# A selected directory expands to every file under it, and Windows refuses a command line
# past ~32k: restore runs in batches so one big directory cannot fail the whole discard.
RESTORE_BATCH = 200
# Reserve space for the executable, working directory, command options and quoting.
PATH_ARG_BUDGET = 24_000 if os.name == "nt" else 96_000


def _path_batches(paths: list[str], max_count: int = RESTORE_BATCH) -> Iterable[list[str]]:
    """Bound the command line as well as the file count (200 long names can exceed 32k).

    UTF-8 bytes upper-bound the UTF-16 units used by Windows. Each name can also need
    two quotes and a separator. Reads use max_count=0 to keep ordinary diffs one call.
    """
    start = used = 0
    for i, path in enumerate(paths):
        cost = len(os.fsencode(path)) + 3
        if i > start and (used + cost > PATH_ARG_BUDGET or (max_count and i - start >= max_count)):
            yield paths[start:i]
            start, used = i, 0
        used += cost
    if start < len(paths):
        yield paths[start:]


def _guard_paths(paths: list[str]) -> list[str]:
    """Use one repository-relative spelling for git and the in-memory selection."""
    if not paths:
        raise GitOpsError("paths is required: stage explicit paths (no 'add -A')")
    if not isinstance(paths, (list, tuple)):
        raise GitOpsError("paths must be a list of repository-relative paths")
    selected = {}
    for raw in paths:
        if not isinstance(raw, str) or not raw or "\0" in raw:
            raise GitOpsError("paths must contain non-empty file names")
        path = raw.replace(os.sep, "/")
        if path.startswith("/") or os.path.splitdrive(path)[0] or ".." in path.split("/"):
            raise GitOpsError(f"expected a repository-relative path: {raw}")
        path = os.path.normpath(path).replace(os.sep, "/")
        if path in SWEEPING:
            raise GitOpsError("refusing sweeping pathspecs; pass explicit file paths")
        selected[path] = None
    return list(selected)


def _known_paths(top: str, files: Optional[list[dict]] = None) -> set[str]:
    """Every path status mentions (both sides of a rename), from ONE status call.

    An `ls-files` index dump is not needed: status already reports every staged, unstaged and
    deleted path, and a tracked-but-unchanged path is never a commit target — `git add` on it
    stages nothing, so it can only end in "nothing staged". One process instead of two.
    ``files`` is that status when the caller already paid for it (commit-info reads it for the
    diff's name list too), so the same question is never asked of git twice.
    """
    return {p for entry in (_dirty(top) if files is None else files)
            for p in (entry["path"], entry.get("from", "")) if p}


def check_paths(top: str, paths: list[str], files: Optional[list[dict]] = None) -> list[str]:
    """Every selected path must exist on disk or be named by status — directly, or as the
    directory a deleted file used to live in (``deep`` for a removed ``deep/a.txt``)."""
    paths = _guard_paths(paths)
    known = _known_index(_known_paths(top, files))
    missing = [p for p in paths
               if not os.path.lexists(os.path.join(top, p))
               and not _known_covers(known, p)]
    if missing:
        raise GitOpsError(f"path not present in work tree: {', '.join(missing)}")
    return paths


def _in_scope(path: str, paths: list[str]) -> bool:
    """True when ``path`` is one of ``paths`` or lives under one of them (a listed directory).

    A trailing slash is not a different path: ``dir/`` is how git spells a directory
    pathspec, and a selection written that way must still match the entry ``dir`` itself —
    a gitlink, a deleted file — not only the files under it.
    """
    candidate = path.rstrip("/") if path else path
    return any(candidate == p.rstrip("/") or candidate.startswith(p.rstrip("/") + "/")
               for p in paths if p)


def _scope_index(paths: Iterable[str]) -> set[str]:
    """Store the selected files and directory roots once."""
    return {p.rstrip("/") for p in paths if p}


def _in_any_scope(path: str, index: set[str]) -> bool:
    """Probe the path and its ancestors. A miss costs path depth, not selection size."""
    candidate = path.rstrip("/")
    while candidate not in index:
        end = candidate.rfind("/")
        if end < 0:
            return False
        candidate = candidate[:end]
    return True


def _known_index(paths: Iterable[str]) -> tuple[list[str], set[str]]:
    """Sorted spellings for the inverse question: does any listed path cover ``p``?"""
    values = sorted({p.rstrip("/") for p in paths if p})
    return values, set(values)


def _known_covers(index: tuple[list[str], set[str]], path: str) -> bool:
    """True when some path in ``index`` equals ``path`` or lives under it — O(log N).

    ``any(_in_scope(k, [p]) for k in known)`` asked the same question with one full pass
    over ``known`` per selected path; a binary search for the ``p + '/'`` range answers it
    without the N factor.
    """
    values, exact = index
    base = path.rstrip("/") if path else path
    if not base:
        return False
    if base in exact:
        return True
    at = bisect.bisect_left(values, base + "/")
    return at < len(values) and values[at].startswith(base + "/")


def _add_paths(top: str, paths: list[str]) -> None:
    """``git add -- <paths>`` in the same batches restore uses, for the Windows command-line cap."""
    for batch in _path_batches(paths):
        _ok(top, "add", "--", *batch)


def _restore(top: str, args: list[str], paths: list[str]) -> None:
    """Stop on the first refusal, before deleting anything from the work tree."""
    for batch in _path_batches(paths):
        _ok(top, *args, "--", *batch, timeout=GIT_TIMEOUT["commit"])


def _staged_paths(top: str) -> list[str]:
    """Every path the index holds a change for, including the source of a rename.

    ``diff --cached --name-only`` reports a rename as its destination alone. An
    unstaged rename (Unity / Explorer: delete the old file, write the new one)
    is still two status entries — ``.D old`` and ``?? new`` — so the post-add
    check would refuse ``old`` even though the index holds that deletion.
    ``--no-renames`` keeps both sides, which is the set the selection named.
    """
    text = _ok(top, "diff", "--cached", "--no-renames", "--name-only", "-z")
    return [p for p in text.split("\0") if p]


def _stage_gaps(top: str, paths: list[str], files: list[dict]) -> tuple[list[str], set[str]]:
    """(paths absent from the work tree, the ones whose removal the index still holds).

    A path missing from disk can still be stageable: an unstaged deletion (`rm file`) is in the
    index, and so is every file under a removed directory, so ``git add`` records the removal.
    A deletion already staged (`git rm`) has nothing left to add — whether the path is a file
    status names or a directory those entries live under; both are recognised by the same scope
    test, so a `git add` pathspec git would fatal on is never built. Anything left is a typo or
    an ignored path, and it is refused HERE so a caller can run this before writing.
    Read-only: one ``ls-files`` probe, and only when a selected path is gone.
    """
    missing = [p for p in paths if not os.path.lexists(os.path.join(top, p))]
    if not missing:
        return [], set()
    # `ls-files` matches a path and everything under it, so it answers both "an unstaged
    # deletion" (the blob is still indexed) and "a deleted directory" (its files are).
    indexed: set[str] = set()
    for batch in _path_batches(missing):
        indexed.update(p for p in _ok(top, "ls-files", "-z", "--", *batch).split("\0") if p)
    indexed_index = _known_index(indexed)
    gone = {p for p in missing if _known_covers(indexed_index, p)}
    known = {p for entry in files for p in (entry["path"], entry.get("from", "")) if p}
    known_index = _known_index(known)
    # Scope, not exact membership: a selected directory whose files all carry a staged
    # deletion is named by no status entry of its own (`d` vs `d/a.txt`).
    unknown = [p for p in missing
               if p not in gone and not _known_covers(known_index, p)]
    if unknown:
        raise GitOpsError(f"path not present in work tree: {', '.join(unknown)}")
    return missing, gone


def _addable(paths: list[str], missing: list[str], gone: set[str]) -> list[str]:
    """The selected paths ``git add`` can act on: present, or a removal the index still holds."""
    skip = set(missing) - gone
    return [p for p in paths if p not in skip]


def _index_holds_changes(files: list[dict]) -> bool:
    """True when the status says the index itself carries a change.

    The X column of a porcelain entry IS the index state: '.' in v2 means nothing is staged,
    and '?'/'!' are the untracked/ignored tokens. So a listing whose first column is blank
    everywhere proves the index is empty — the extra guard can then skip its own
    ``git diff --cached`` probe, which is the common case for a commit.
    """
    return any(entry["code"][:1] not in (".", " ", "?", "!") for entry in files)


def _refuse_index_extras(top: str, paths: list[str], files: list[dict],
                         staged: Optional[list[str]] = None) -> None:
    """Refuse when the index holds a change outside ``paths`` — never fold it into this commit."""
    renamed = {entry["from"]: entry["path"] for entry in files
               if entry.get("from") and "R" in entry["code"]}
    scope = _scope_index(paths)
    extras = sorted(p for p in (staged if staged is not None else _staged_paths(top))
                    if not _in_any_scope(p, scope)
                    and not (p in renamed and _in_any_scope(renamed[p], scope)))
    if extras:
        raise GitOpsError(
            "index already holds changes outside the selected paths: "
            + ", ".join(extras)
            + " — unstage them (git restore --staged <path>) or add them to paths")


def _inside_submodule(top: str, path: str, subs: Optional[list[str]] = None) -> bool:
    """True when ``path`` lies inside a submodule work tree — not at its gitlink root."""
    normalised = path.replace("\\", "/").rstrip("/")
    if subs is None:
        subs = _submodule_paths(top)
    return any(normalised.startswith(sub.rstrip("/") + "/") for sub in subs)


def _add_refusal(top: str, paths: list[str], err: GitOpsError) -> GitOpsError:
    """git's own "Pathspec ... is in submodule 'x'" names no way out; say the actionable one.

    Every other add failure is returned untouched, so the caller can re-raise it as it came.
    The submodule list is read ONCE for the whole selection: per path it spawned one
    ``git config --file .gitmodules`` even in a repo that has no .gitmodules at all.
    """
    subs = _submodule_paths(top)
    nested = [p for p in paths if _inside_submodule(top, p, subs)]
    if not nested:
        return err
    return GitOpsError(
        "path is inside submodule " + ", ".join(nested) + ": select the submodule "
        "directory itself (its gitlink), or commit inside the submodule first")


def _stage(top: str, paths: list[str], files: Optional[list[dict]] = None) -> list[str]:
    """Add the named paths and prove the index holds the changes asked for and nothing else.

    A path missing from the work tree can still be tracked: an unstaged deletion (`rm file`)
    is in the index and ``git add`` stages the removal, and a removed directory is known by
    the files the index still holds under it. A deletion that is ALREADY staged (`git rm`)
    is in neither place and ``git add`` fatals on that pathspec — it needs no add. Any change
    staged by the user outside ``paths`` is an error, never folded into this commit; a selected
    path that carries a change the index did not take is also an error, never a silent
    half-commit. ``_stage_gaps`` and ``_refuse_index_extras`` are separate because a commit
    that writes into submodules first runs them before its first write.

    A submodule is the exception: its edits and untracked files live in its own work tree,
    so ``git add <gitlink>`` stages nothing unless the submodule's HEAD moved. Its own commit
    is the caller's job (`_submodule_plan` + `_commit_submodules`, which run first); a gitlink
    still dirty here is named in the "nothing staged" error instead of failing silently.
    """
    scope = _scope_index(paths)
    files = _dirty(top) if files is None else files
    missing, gone = _stage_gaps(top, paths, files)
    # The index must not already hold a change outside the selection, and that refusal has to
    # come BEFORE the first write: `git add` ran first otherwise, so a refused commit left the
    # selection staged and the next attempt met its own leftovers. A status with a blank index
    # column everywhere proves the index is empty (the common case), so the guard only asks git
    # for the staged list when there is something to ask about.
    if _index_holds_changes(files):
        _refuse_index_extras(top, paths, files)
    addable = _addable(paths, missing, gone)
    if addable:
        try:
            _add_paths(top, addable)
        except GitOpsError as err:
            _rollback_failed_add(top, files, scope)
            refusal = _add_refusal(top, addable, err)
            if refusal is err:
                raise
            raise refusal from err
    staged = _staged_paths(top)
    staged_index = _scope_index(staged)
    if not staged:
        dirty_subs = sorted({entry["path"] for entry in files
                             if entry.get("submodule")
                             and _in_any_scope(entry["path"], scope)
                             and not _in_any_scope(entry["path"], staged_index)})
        if dirty_subs:
            raise GitOpsError(
                "nothing staged in the parent: the selected change lives inside submodule "
                + ", ".join(dirty_subs) + " and did not commit there")
        raise GitOpsError("nothing staged after 'git add' — paths matched no change")
    # An external client can stage more files while the model is writing a message.
    # Check the list we just read, without another git call. Never unstage its additions.
    try:
        _refuse_index_extras(top, paths, files, staged)
    except GitOpsError:
        _rollback_failed_add(top, files, scope)
        raise
    # The mirror of ``extras``: every change a selected path carries (the target of a
    # rename once status has paired it, and the old path while that rename is still an
    # unstaged deletion) must be in the index, so a selection can never be dropped
    # from the commit without an error. ``_staged_paths`` lists rename sources too
    # (``--no-renames``), otherwise the old path looks dropped after ``git add``.
    # Scope test, not equality: a selected directory —
    # ``dir`` or git's own ``dir/`` spelling — carries every change under it. Gitlinks are
    # out: a moved submodule commit is in ``staged`` above, its dirty work tree is refused
    # before any write by ``_submodule_plan`` — neither is a change this index lost.
    carrying = {entry["path"] for entry in files if not entry.get("submodule")}
    unstaged = sorted(c for c in carrying
                      if _in_any_scope(c, scope) and not _in_any_scope(c, staged_index))
    if unstaged:
        raise GitOpsError(
            "selected paths carry a change the index does not hold: "
            + ", ".join(unstaged))
    return staged


def _rollback_failed_add(top: str, files: list[dict], scope: set[str]) -> None:
    """Undo the partial staging a failed ``git add`` leaves behind.

    ``git add`` stages every valid pathspec before failing on an ignored/bad one, so the
    commit is refused while the index keeps those paths. Only the failure path pays: read
    the staged list now, keep whatever was staged BEFORE (the status snapshot's index
    column), and unstage the rest — ``reset --`` with a commit, ``rm --cached`` on an unborn
    HEAD (where some git versions cannot reset a path). Best effort: the caller re-raises
    the original add refusal.
    """
    def was_staged(entry: dict) -> bool:
        return entry.get("code", "")[:1] not in (" ", ".", "?", "!")

    pre_staged = {p for entry in files if was_staged(entry)
                  for p in (entry.get("path"), entry.get("from")) if p}
    try:
        newly = [p for p in _staged_paths(top) if p not in pre_staged and _in_any_scope(p, scope)]
        if not newly:
            return
        unborn = _run(["rev-parse", "--verify", "-q", "HEAD"], cwd=top).returncode != 0
        for batch in _path_batches(newly):
            args = (["rm", "--cached", "-q", "--", *batch] if unborn
                    else ["reset", "-q", "--", *batch])
            _run(args, cwd=top, timeout=GIT_TIMEOUT["commit"])
    except Exception:  # noqa: BLE001 - the original refusal is what the caller must see
        pass


def _preflight(top: str, paths: list[str], files: list[dict]) -> None:
    """Every parent-side refusal a commit can read up front — before it writes into a submodule.

    An inner commit cannot be undone, so the refusals that would otherwise surface at ``_stage``
    time (after those commits were made) are raised here: a missing path, an index holding
    changes outside the selection, and a pathspec ``git add`` itself rejects — a path inside a
    submodule, or an ignored file. The last one is a dry-run add: same pathspecs as the real
    one, and it writes nothing.
    """
    missing, gone = _stage_gaps(top, paths, files)
    if _index_holds_changes(files):
        _refuse_index_extras(top, paths, files)
    addable = _addable(paths, missing, gone)
    if not addable:
        return
    for batch in _path_batches(addable):
        proc = _run(["add", "--dry-run", "--", *batch],
                    cwd=top, timeout=GIT_TIMEOUT["commit"])
        if proc.returncode != 0:
            raise _add_refusal(top, addable, GitOpsError(_failure(proc, "git add failed")))


def _gitlink_header(paths: list[str]) -> str:
    """The formulaic header for a commit that only bumps gitlinks — the work is elsewhere."""
    if len(paths) == 1:
        return f"chore(submodule): 更新 {paths[0].rstrip('/').rsplit('/', 1)[-1]} 子模块指针"
    return f"chore(submodule): 更新 {len(paths)} 个子模块指针"


def _paths_of(files: list[dict]) -> list[str]:
    """Every path a status entry carries (a rename's both sides); ignored entries dropped — an
    ignored file cannot be staged without ``-f``, so it is never a commit target."""
    return [p for entry in files if entry["code"] != "!!"
            for p in (entry["path"], entry.get("from", "")) if p]


def _submodule_plan(top: str, paths: list[str], files: list[dict]) -> list[tuple[str, str, list[str]]]:
    """Selected gitlinks that need their own commit first, as (path, work tree, inner paths).

    Every refusal a submodule commit can run into is raised HERE, for all of them, before the
    first write lands: an inner commit cannot be undone, so one module found detached halfway
    would leave the modules before it committed and the parent unchanged. A gitlink whose work
    tree is already clean is on the list with no paths (only its pointer moved); a detached
    submodule with work inside is refused because its commit would be reachable from no branch.
    A module's own index needs no extra check: ``inner`` is every path its status mentions, so
    nothing staged there can fall outside the selection the inner commit makes.
    """
    plan: list[tuple[str, str, list[str]]] = []
    scope = _scope_index(paths)
    for entry in files:
        if not entry.get("submodule") or not _in_any_scope(entry["path"], scope):
            continue
        path, sub = entry["path"], os.path.join(top, entry["path"])
        if not os.path.isdir(sub):
            raise GitOpsError(f"submodule {path} is not checked out — "
                              "run 'git submodule update --init' first")
        state = _porcelain(sub)  # one read: inner paths, its index, its HEAD
        inner = _paths_of(state["files"])
        if not inner:  # the commit already exists inside; nothing to write there
            plan.append((path, sub, []))
            continue
        if os.path.normcase(toplevel(sub)) != os.path.normcase(sub):
            raise GitOpsError(f"submodule {path} is not its own repository — its .git is "
                              "missing or broken; run 'git submodule update --init'")
        if not state["branch"]:
            raise GitOpsError(f"submodule {path} is on a detached HEAD — "
                              f"check out a branch in it first (git -C {path} switch <branch>)")
        plan.append((path, sub, inner))
    return plan


def _submodule_message(path: str, sub: str, inner: list[str], llm) -> dict:
    """The message an inner commit carries: the submodule's OWN diff, never the parent's.

    A parent message describes the parent's selection — for a pure-gitlink bump it describes
    nothing at all — so reusing it made the submodule's history claim work it never did. With a
    model the message comes from the submodule's own diff and its own recent history; the
    mechanical fallback covers a caller with no model and a change nothing can describe (a
    binary-only edit), so a description problem never blocks the commit it belongs to.
    """
    mechanical = "chore(submodule): 同步 " + path.rstrip("/").rsplit("/", 1)[-1] + " 改动"
    if llm is None:
        return {"message": mechanical, "generated": False}
    try:
        return {"message": commit_info(sub, inner, sub, llm)["message"], "generated": True}
    except GitOpsError as err:
        return {"message": mechanical, "generated": False, "description_error": str(err)}


def _commit_submodules(plan: list[tuple[str, str, list[str]]], llm) -> list[dict]:
    """Commit each planned submodule's work in its own work tree, before the parent's gitlink.

    A gitlink records a submodule commit and nothing else, so the work itself has to land in the
    submodule's own index first. Its paths come from its own status (one entry per file, renames
    included — never ``add -A``) and a nested gitlink recurses through the same rule.
    Every message is built BEFORE the first write: describing a module is a read, and a failure
    halfway through would leave the modules before it committed with the parent unchanged.
    Refusals are all checked by ``_submodule_plan`` first; a git failure here (a lock, a hook)
    cannot roll back the inner commits already made, so their SHAs ride in the error.
    """
    described = [(path, sub, inner, _submodule_message(path, sub, inner, llm))
                 for path, sub, inner in plan if inner]
    done: list[dict] = []
    for path, sub, inner, described_message in described:
        try:
            result = commit(sub, inner, described_message["message"], sub, llm)
        except GitOpsError as err:
            made = ", ".join(f"{d['path']} {d['short']}" for d in done)
            raise GitOpsError(f"{err} (already committed inside: {made})" if made else str(err))
        entry = {"path": path, "repo": result["path"], "sha": result["sha"],
                 "short": result["short"], "files": result["files"]}
        entry.update(described_message)
        done.append(entry)
    return done


def commit(repo: str, paths: list[str], message: str, cwd: str, llm=None) -> dict:
    """Commit the selected paths, stepping into a selected submodule first.

    A selected submodule whose work tree is dirty is committed inside itself, then the parent
    records its new HEAD — a gitlink cannot hold that work. Every refusal that can be read up
    front (a missing path, a pathspec `git add` would reject, an index holding changes outside
    the selection, a submodule that is detached or not its own repository) fires BEFORE the first
    inner commit, because that write cannot be taken back. Each commit is described by its own
    diff: an inner commit carries the
    submodule's generated message (``_submodule_message``), never the caller's. ``message`` may
    be empty when ``llm`` can describe the selection; a selection made of gitlinks alone needs
    no description at all, because the formulaic pointer header replaces a GENERATED message.
    An explicit ``message`` is always the parent's message, gitlink-only selection included.
    """
    top = resolve_repo(repo, cwd)
    message = wrap_body(message or "")  # an over-long line is repaired, never fatal
    if message:
        problem = validate_message(message)
        if problem:
            raise GitOpsError(f"invalid commit message: {problem}")
    with _repo_lock(top):
        return _commit_locked(top, paths, message, llm)


def _commit_locked(top: str, paths: list[str], message: str, llm) -> dict:
    # A commit mid-rebase lands on the operation's throwaway HEAD and the pending rebase
    # then drops or duplicates it; the guard comes before any write, message generation
    # included.
    _refuse_in_flight(top, "commit")
    paths = _guard_paths(paths)
    # A message the caller wrote is never replaced: only a generated one can be swapped for
    # the formulaic gitlink header below. Silently rewriting an explicit message made a
    # `git_commit` call commit text nobody chose.
    explicit = bool(message)
    # One status for the planning below; a two-step commit re-reads it after the inner commits,
    # because those move gitlink HEADs and `_stage` must prove the index against the new truth.
    files = _dirty(top)
    plan = _submodule_plan(top, paths, files)
    gitlinks = {path for path, _sub, _inner in plan}
    if not message:
        # A selection that is nothing but gitlinks has no parent-side change to describe, so a
        # model call there would be spent on two SHAs. Anything else is described from the
        # parent's own diff — before the first write, not after it.
        if paths and all(p.rstrip("/") in gitlinks for p in paths):
            message = _gitlink_header(sorted(gitlinks))
        elif llm is None:
            raise GitOpsError("message is empty; call git_commit_info to generate one")
        else:
            message = wrap_body(_describe(top, paths, llm, files)["message"])
    if plan:
        # Writing into a submodule cannot be undone, so every parent-side refusal that can be
        # read up front fires here — before the first inner commit, not after it.
        _preflight(top, paths, files)
    submodules = _commit_submodules(plan, llm)
    if plan:
        files = _dirty(top)
    try:
        staged = _stage(top, paths, files)
    except GitOpsError as err:
        # A preflight covers what git refuses on a pathspec; a hook, a lock taken by another
        # process or a vanished file can still fail here. That must never hide what landed.
        if not submodules:
            raise
        made = ", ".join(f"{entry['path']} {entry['short']}" for entry in submodules)
        raise GitOpsError(f"{err} (already committed inside: {made})") from err
    header = message
    if not explicit and all(p in gitlinks for p in staged):
        # Auto-generated only: a pointer-only commit has no parent-side change to describe,
        # but a caller's own words are its own decision.
        header = _gitlink_header(sorted(gitlinks))
    handle = tempfile.NamedTemporaryFile("w", suffix=".txt", delete=False, encoding="utf-8")
    try:
        handle.write(header.rstrip() + "\n")
        handle.close()
        _ok(top, "commit", "-F", handle.name, timeout=GIT_TIMEOUT["commit"])
    finally:
        os.unlink(handle.name)
    # One call for short+subject instead of rev-parse + log.
    meta = _ok(top, "log", "-1", "--format=%H%x1f%s").strip()
    sha, _, landed = meta.partition("\x1f")
    result = {"path": top, "sha": sha, "short": sha[:8], "header": landed, "files": staged}
    if submodules:  # committed inside first; this commit records their new HEADs
        result["submodules"] = submodules
    return result


# ── commit message generation ────────────────────────────────────────────

def _redact(text: str) -> tuple[str, int]:
    """Mask credential VALUES and leave the surrounding code readable for the model."""
    hits = 0
    for pattern in SECRET_PATTERNS:
        text, n = pattern.subn("***REDACTED***", text)
        hits += n
    text, n = SECRET_HEADERS.subn(lambda m: m.group(1) + "***REDACTED***", text)
    hits += n
    text, n = SECRET_ASSIGNMENT.subn(lambda m: m.group(1) + "***REDACTED***", text)
    hits += n
    text, n = SECRET_INLINE.subn(lambda m: m.group(1) + "***REDACTED***", text)
    return text, hits + n


def _direct_entry(root: str, path: str) -> str:
    """Return a file directly below a real work-tree root, never via a linked parent.

    A restore can turn an ordinary parent directory into a symlink between status and
    deletion. Resolve the parent at the point of use, including Windows junctions.
    The leaf may itself be a symlink: unlinking that entry does not touch its target.
    """
    full = os.path.abspath(os.path.join(root, path))
    parent = os.path.dirname(full)
    if (full == root or not full.startswith(os.path.join(root, ""))
            or os.path.normcase(os.path.realpath(parent, strict=True)) != os.path.normcase(parent)):
        raise OSError(f"path is not directly in the work tree: {path}")
    return full


def _untracked_text(top: str, path: str, limit: int) -> Optional[str]:
    """Never read a symlink target, device or pipe into the commit prompt or pane."""
    try:
        full = _direct_entry(os.path.realpath(top), path)
        if not stat.S_ISREG(os.lstat(full).st_mode):
            return None
        with open(full, "r", encoding="utf-8", errors="replace") as fh:
            content = fh.read(limit)
    except OSError:
        return None
    return None if "\x00" in content else content


def _diff_batches(paths: list[str]) -> Iterable[list[str]]:
    """Path arguments for each batch, or one unrestricted diff without a selection."""
    if not paths:
        yield []
        return
    for batch in _path_batches(paths, max_count=0):
        yield ["--", *batch]


def _diff(repo: str, paths: list[str],
          files: Optional[list[dict]] = None) -> tuple[str, list[str], bool]:
    """Every change the selected paths carry — staged, unstaged (edits and deletions), untracked.

    Status already names the files, even when the body is clipped. Its two columns also
    tell us which diff commands to skip, including both for wholly untracked selections.
    """
    pick = _scope_index(paths)
    named = {}
    untracked = []
    staged = unstaged = False
    entries = _dirty(repo) if files is None else files
    for entry in entries:
        code = entry["code"]
        if code == "!!":
            continue
        for path in (entry["path"], entry.get("from")):
            if not path or (paths and not _in_any_scope(path, pick)):
                continue
            named[path] = None
            if code == "??":
                untracked.append(path)
            else:
                staged |= code[0] != "."
                unstaged |= code[1] != "."
    body = ""
    truncated = False
    limit = DIFF_BUDGET * 3 // 4 if untracked else DIFF_BUDGET
    for needed, base in ((staged, ["diff", "--cached"]), (unstaged, ["diff"])):
        if not needed or truncated:
            continue
        for batch in _diff_batches(paths):
            chunk = _ok(repo, *base, *batch)
            room = limit - len(body)
            body += chunk[:room]
            if len(chunk) > room:
                truncated = True
                break
    room = DIFF_BUDGET - len(body)
    for path in untracked[:10]:
        header = f"\n--- new file: {path}\n"
        if len(header) >= room:
            truncated = True
            break
        take = min(4000, room - len(header))
        content = _untracked_text(repo, path, take + 1)
        if content is None:
            continue
        if len(content) > take:
            truncated = True
        piece = header + content[:take]
        body += piece
        room -= len(piece)
    if len(untracked) > 10:
        truncated = True
    return body, list(named), truncated


def file_diff(top: str, path: str, untracked: bool = False) -> tuple[str, bool]:
    """One path's net change against HEAD, in ONE git call — the pane's per-row click.

    A viewer only needs the net change, so ``diff HEAD`` folds staged into unstaged.
    ``untracked`` comes from the porcelain code the pane already
    holds: an untracked path has no diff at all, so read the file instead of asking git.
    """
    if not untracked:
        proc = _run(["diff", "HEAD", "--", path], cwd=top, timeout=60)
        text = proc.stdout
        if proc.returncode != 0:
            # No HEAD yet (a fresh `git init`): the index against the empty tree is all
            # there is, and a staged new file still has its body to show.
            text = _run(["diff", "--cached", "--", path], cwd=top, timeout=60).stdout
        if text.strip():
            return text[:DIFF_BUDGET], len(text) > DIFF_BUDGET
        # Empty against HEAD: unchanged, binary-free no-op, or a path git never tracked.
        if _run(["ls-files", "--error-unmatch", "-z", "--", path], cwd=top).returncode == 0:
            return "", False
    content = _untracked_text(top, path, DIFF_BUDGET + 1)
    if content is None:
        return "", False
    body = f"--- new file: {path}\n{content}"
    return body[:DIFF_BUDGET], len(body) > DIFF_BUDGET


def commit_info(repo: str, paths: list[str], cwd: str, llm) -> dict:
    return _describe(resolve_repo(repo, cwd), paths, llm)


def _prompt_files(files: list[str]) -> tuple[str, bool]:
    """Keep the complete paths in the result, but bound the model's metadata."""
    room = PROMPT_FILES_BUDGET
    for i, name in enumerate(files):
        room -= len(name) + (2 if i else 0)
        if room < 0:
            prefix = ", ".join(files[:i])
            return f"{prefix} … ({len(files) - i} more files)", True
    return ", ".join(files) or "(unknown)", False


def _describe(top: str, paths: list[str], llm, status: Optional[list[dict]] = None) -> dict:
    # ONE status: it validates the selection AND names every path the diff covers, so
    # ``_diff`` needs neither of its two ``--name-only`` probes. ``status`` is a status the
    # caller already read (``_commit_locked`` plans its submodules from one): asking git
    # again cost an extra spawn (~34ms) on every auto-message commit for the same answer.
    state = _dirty(top) if status is None else status
    if paths:
        paths = check_paths(top, paths, state)
    diff, files, truncated = _diff(top, paths, state)
    if not diff.strip():
        raise GitOpsError("no changes to describe")
    diff, redactions = _redact(diff)
    # `git log` fails on a repo with no commits yet; the history is only a style hint, so an
    # unborn HEAD reads as an empty history instead of failing the first commit's message.
    log = _run(["log", "-20", "--oneline", "--no-decorate"], cwd=top, timeout=20)
    history = log.stdout.strip() if log.returncode == 0 else ""
    filenames, names_clipped = _prompt_files(files)
    filenames, name_hits = _redact(filenames)
    history, history_hits = _redact(history)
    if len(history) > PROMPT_HISTORY_BUDGET:
        history = history[:PROMPT_HISTORY_BUDGET] + "…"
        truncated = True
    truncated |= names_clipped
    redactions += history_hits + name_hits
    instructions = (
        "Write one Git commit message for the diff below.\n"
        "Format: '<type>(<scope>): <subject>' then a blank line then an optional body wrapped at 72 chars.\n"
        f"type is one of: {', '.join(VALID_TYPES)}.\n"
        "subject: imperative, no trailing period, <= 72 chars total header. "
        "English subject starts lowercase; a Chinese subject starts with the verb "
        "('新增 X', '修复 Y'), not with the identifier X. "
        "Match the language of the recent commit history (Chinese history -> Chinese subject).\n"
        "Output only the message, no code fences, no commentary."
    )
    prompt = (f"Recent history (language/style reference):\n{history or '(empty repo)'}\n\n"
              f"Files: {filenames}\n\nDiff:\n{diff}")
    result = llm.complete([
        {"role": "system", "content": instructions},
        {"role": "user", "content": prompt},
    ], max_tokens=400, timeout=60)
    message = (result.text or "").strip()
    message = re.sub(r"^```[a-zA-Z]*\n?|```$", "", message).strip()
    problem = validate_message(message)
    if problem:
        raise GitOpsError(f"generated message is invalid ({problem}); raw: {message[:200]}")
    message = wrap_body(message)
    header, _, body = message.partition("\n")
    return {"path": top, "header": header.strip(), "body": body.strip(), "message": message,
            "files": files, "truncated": truncated, "redactions": redactions,
            "model": getattr(result, "model", "")}


def auto_commit(repo: str, paths: list[str], message: str, cwd: str, llm) -> dict:
    """Commit with the given message, or with one generated from each selection's own diff.

    The generation lives in ``commit``: a selection made of gitlinks alone needs none (the
    formulaic pointer header is the parent's message), and an inner submodule commit is always
    described from the submodule's own diff — never from the parent's message.
    """
    return commit(repo, paths, message, cwd, llm)


# ── read-only helpers ────────────────────────────────────────────────────

def is_tracked(top: str, path: str) -> bool:
    """True when ``path`` is in the index — the one question the GUI bridge asks git."""
    return _run(["ls-files", "--error-unmatch", "--", path], cwd=top,
                timeout=20).returncode == 0


def _patch_header(text: str) -> tuple[list[str], Optional[int]]:
    """Paths and patch offset from git diff --raw -z --patch.

    The raw table ends with a double NUL. Even a binary file, a mode change or
    a pure rename has a record. Match Git's --name-only choice for copies and
    renames (the destination), without guessing from user-controlled patch lines.
    """
    if not text:
        return [], 0
    end = text.find("\0\0")
    if end < 0 and not text.endswith("\0"):
        raise GitOpsError("git diff returned an incomplete raw header")
    offset = end + 2 if end >= 0 else None
    fields = iter(text[:end].split("\0"))
    names = []
    for record in fields:
        # Combined (unmerged) records suppress their own patch under --raw, even
        # when the other files in the same batch have a normal patch section.
        if record.startswith("::"):
            offset = None
        status = record.rsplit(" ", 1)[-1]
        name = next(fields, "")
        if status.startswith(("R", "C")):
            name = next(fields, "")
        if not record.startswith(":") or not name:
            raise GitOpsError("git diff returned an invalid raw record")
        names.append(name)
    return names, offset


def text_diff(repo: str, paths: Optional[list[str]] = None, cwd: str = ".",
              staged: bool = False) -> dict:
    """The unified diff of the selected paths (work tree, or the index when staged)."""
    top = resolve_repo(repo, cwd)
    paths = _guard_paths(paths) if paths else []
    base = ["diff", "--patch", "--no-color"]
    if staged:
        base.append("--cached")
    names = {}
    body = ""
    truncated = False
    for batch in _diff_batches(paths):
        chunk = _ok(top, *base, "--raw", "-z", *batch)
        files, start = _patch_header(chunk)
        names.update(dict.fromkeys(files))
        if start is None:
            chunk = _ok(top, *base, *batch)
            start = 0
        end = start + DIFF_BUDGET - len(body)
        body += chunk[start:end]
        truncated |= len(chunk) > end
    return {"path": top, "files": list(names), "diff": body,
            "truncated": truncated, "staged": staged}


def log(repo: str, limit: int = 20, cwd: str = ".") -> dict:
    """Recent commits as {sha, date, subject}."""
    top = resolve_repo(repo, cwd)
    limit = max(1, min(int(limit or 20), 200))
    out = _ok(top, "log", f"-{limit}", "--date=short", "--format=%h%x1f%ad%x1f%s")
    commits = []
    # `split("\n")`, never `splitlines()`: Python also breaks at U+0085/U+2028/U+2029, which a
    # commit subject may legally carry, and that tore one record in two (dropping its tail).
    for line in out.split("\n"):
        if not line:
            continue
        parts = line.split("\x1f")
        if len(parts) == 3:
            commits.append({"sha": parts[0], "date": parts[1], "subject": parts[2]})
    return {"path": top, "count": len(commits), "commits": commits}


def list_files(repo: str, cwd: str, include_untracked: bool = True) -> dict:
    """Every non-ignored file in the work tree, as paths relative to the repo root.

    Ignore filtering is git's own job: tracked files can never be ignored, and
    ``--exclude-standard`` applies .gitignore (plus core.excludesfile and
    $GIT_DIR/info/exclude) to the untracked set. ``-z`` keeps a path with spaces
    whole, matching the rest of this module.

    ``--cached`` and ``--others`` ride ONE invocation (tracked first, then untracked):
    a second process here costs ~100ms on a 20k-file repo for no extra information.
    """
    top = resolve_repo(repo, cwd)
    args = ["ls-files", "-z", "--exclude-standard"]
    args += ["--cached", "--others"] if include_untracked else ["--cached"]
    files = list(dict.fromkeys(p for p in _ok(top, *args).split("\0") if p))
    return {"path": top, "count": len(files), "files": files}


def discard(repo: str, paths: list[str], cwd: str) -> dict:
    """Throw work-tree changes away for the selected paths (index and work tree back to HEAD).

    A selected directory expands to the individual files Git reports. An opaque nested
    repository (one untracked directory entry) is skipped. A TRACKED path is
    restored from HEAD. A path HEAD has never seen — untracked, staged but never committed
    ('A'), intent-to-add, or a copy — is a NEW file: it is unstaged (when it was staged) and
    deleted from disk, so a new file picked beside real edits is thrown away with them
    instead of outliving the discard. Files .gitignore hides are never listed by status, so
    they are neither reported nor deleted. A selected rename row carries two paths, and both
    are restored: acting on the target alone deletes it and leaves the source's staged
    deletion behind. Directories a deletion empties are removed, up to the work-tree root.
    A path counts as discardable when git's own status names it — either column of a staged
    change: an index dump would misread a staged deletion (gone from the index, still in
    HEAD) as untracked and refuse a restore git handles fine.

    ``discarded`` lists the paths that are clean once this returns (restored or deleted).
    A refusal while restoring the index stops the discard before any file deletion.
    """
    top = resolve_repo(repo, cwd)
    with _repo_lock(top):
        return _discard(top, paths)


def _discard(top: str, paths: list[str]) -> dict:
    _refuse_in_flight(top, "discard")
    paths = _guard_paths(paths)
    entries = _dirty(top)
    known = {p for entry in entries for p in (entry["path"], entry.get("from", "")) if p}
    known_index = _known_index(known)
    scope = _scope_index(paths)
    # A selected path may name a directory (``git_commit`` takes one), so the status entries
    # it covers are expanded first. Matching whole paths alone made a discarded directory a
    # silent no-op: ``sub`` is never a file status names, so nothing was restored and the
    # call still answered ok.
    selected = []
    skipped = [p for p in paths if not _known_covers(known_index, p)]
    for entry in entries:
        path = entry["path"]
        if entry["code"] == "!!" or not _in_any_scope(path, scope):
            continue
        # Git reports an untracked nested repository as a single directory. Its
        # contents (including ignored files and history) were never selected.
        if path.endswith("/") or (not entry.get("submodule") and os.path.isdir(os.path.join(top, path))
                                  and not os.path.islink(os.path.join(top, path))):
            skipped.append(path)
        else:
            selected.append(entry)
    # A staged deletion followed by a new file at the same path yields BOTH "D." and
    # "??". HEAD owns that path, so restore its contents and never delete it afterwards.
    tracked = {entry["path"] for entry in selected
               if entry["code"] != "??" and "A" not in entry["code"][:2]
               and not entry["code"].startswith("C")}
    # 'A' in either column is an added path (staged, or intent-to-add), 'C' a copy: HEAD has
    # never seen them, so they are unstaged and deleted instead of restored.
    fresh = {entry["path"] for entry in selected
             if "A" in entry["code"][:2] or entry["code"][:1] == "C"}
    # Restore both ends of a rename. A copy also has a "from", but its source is
    # independent and may contain unrelated work.
    wanted = {}
    for entry in selected:
        wanted[entry["path"]] = None
        if entry.get("from") and "R" in entry["code"]:
            wanted[entry["from"]] = None
            tracked.add(entry["from"])
    new_files = [p for p in wanted if p not in tracked]
    # A path-limited reset also works before the first commit, unlike restore --staged.
    _restore(top, ["reset", "-q"], [p for p in new_files if p in fresh])
    _restore(top, ["restore", "--source=HEAD", "--staged", "--worktree"],
             [p for p in wanted if p in tracked])
    protected = _remove_new_files(top, new_files)
    for path in protected:
        wanted.pop(path, None)
    skipped.extend(protected)
    dirty_after = {f["path"].rstrip("/") for f in _dirty(top)}
    return {"path": top,
            "discarded": [p for p in wanted if p.rstrip("/") not in dirty_after],
            "skipped": list(dict.fromkeys(skipped)),
            "still_dirty": [p for p in wanted if p.rstrip("/") in dirty_after]}


def _remove_new_files(top: str, paths: list[str]) -> list[str]:
    """Unlink only individually listed entries. Never recursively delete a directory.

    A missing file is already gone. A protected path goes in ``skipped``; an unlink
    failure (e.g. a locked file) is checked by the final status read.
    """
    root = os.path.realpath(top)
    protected = []
    for path in paths:
        try:
            full = _direct_entry(root, path)
            if stat.S_ISDIR(os.lstat(full).st_mode):
                protected.append(path)
                continue
        except FileNotFoundError:
            continue
        except OSError:
            protected.append(path)
            continue
        try:
            os.remove(full)
        except OSError:
            continue
        _prune_empty_parents(root, os.path.dirname(full))
    return protected


def _prune_empty_parents(root: str, start: str) -> None:
    """Remove directories a deletion left empty, stopping at the work-tree root."""
    current = os.path.abspath(start)
    while current != root and current.startswith(root + os.sep):
        try:
            os.rmdir(current)
        except OSError:  # a tracked or ignored file still lives here — stop climbing
            return
        current = os.path.dirname(current)


# ── push ─────────────────────────────────────────────────────────────────

def _config_entries(top: str) -> dict[str, str]:
    """Every config key of one work tree, last occurrence winning, variable name lowercased.

    ONE ``config --list -z`` reads every scope in exactly the order git itself resolves them.
    Only the VARIABLE name is case-insensitive; a subsection (``branch.<name>``) is not, so
    folding the whole key would merge ``branch.Main.remote`` into ``branch.main.remote``.
    """
    proc = _run(["config", "--list", "-z"], cwd=top, timeout=20)
    seen: dict[str, str] = {}
    for entry in proc.stdout.split("\0"):
        key, _, value = entry.partition("\n")
        if key and value.strip():
            head, _, var = key.rpartition(".")
            seen[f"{head}.{var.lower()}"] = value.strip()
    return seen


def _remote_names(top: str) -> list[str]:
    """The configured remote names (git's own list, one call)."""
    return [r for r in _run(["remote"], cwd=top, timeout=20).stdout.splitlines() if r.strip()]


def _looks_like_remote_url(remote: str) -> bool:
    """True when ``remote`` is a URL or filesystem path, not a configured remote name."""
    text = (remote or "").strip()
    if not text:
        return False
    if "://" in text or text.startswith("git@") or text.startswith("\\\\"):
        return True
    return os.path.isabs(text)


def _remote_from_upstream(top: str, upstream: str, branch: str = "") -> str:
    """The remote an upstream ref belongs to.

    ``branch.<name>.remote`` is authoritative. Otherwise the configured remote names are
    matched longest-first, so ``foo/bar/main`` resolves to ``foo/bar`` rather than ``foo``.
    """
    if branch:
        configured = _config_entries(top).get(f"branch.{branch}.remote", "")
        if configured:
            return configured
    names = sorted(_remote_names(top), key=len, reverse=True)
    for name in names:
        if upstream == name or upstream.startswith(name + "/"):
            return name
    return upstream.split("/", 1)[0] if upstream else ""


def _head_branch(top: str) -> str:
    """The checked-out branch, read off the git dir's HEAD file — no subprocess ('' detached)."""
    gitdir = _git_dir(top)
    if gitdir is None:
        return ""
    try:
        text = (gitdir / "HEAD").read_text(encoding="utf-8", errors="replace").strip()
    except OSError:
        return ""
    prefix = "ref: refs/heads/"
    return text[len(prefix):] if text.startswith(prefix) else ""


def _pick_remote(seen: dict[str, str], branch: str, names, strict: bool = True) -> Optional[str]:
    """branch.<name>.pushRemote, then remote.pushDefault, then branch.<name>.remote, then a guess.

    ``names`` is called only when no configured key answered: the old ladder spent up to three
    processes (one key at a time) before ``git remote`` even ran, and a caller that already
    holds the remote list passes it instead of spawning again. One anchored ``--get-regexp``
    cannot express the three keys (git drops the branch alternative — a test pins the
    precedence). ``strict`` raises where a push must name its destination; ``remotes()`` reads
    the same ladder to show what it resolves to.
    """
    for key in (f"branch.{branch}.pushRemote", "remote.pushDefault", f"branch.{branch}.remote"):
        head, _, var = key.rpartition(".")
        found = seen.get(f"{head}.{var.lower()}")
        if found:
            return found
    remotes = names()
    if "origin" in remotes:
        return "origin"
    if len(remotes) == 1:
        return remotes[0]
    if not strict:
        return None
    if not remotes:
        raise GitOpsError("no remote configured; add one with 'git remote add origin <url>'")
    raise GitOpsError(f"cannot pick a remote among {', '.join(remotes)}; "
                      "set branch.<name>.remote or an upstream first")


def _remote_for(top: str, branch: str) -> str:
    """The remote a push to ``branch`` targets (the ladder git itself resolves)."""
    picked = _pick_remote(_config_entries(top), branch, lambda: _remote_names(top))
    if not picked:
        raise GitOpsError("no remote configured; add one with 'git remote add origin <url>'")
    return picked


def _check_remote(top: str, name: str) -> None:
    """Refuse a remote the repo does not configure, before it can reach git's argv."""
    if not name or name.startswith("-"):
        # A remote may be configured with a name shaped like an option; git refuses such
        # names itself, but a hand-edited config could still hold one, so every caller
        # refuses it here (and every argv site also closes options with `--`).
        raise GitOpsError(f"invalid remote name {name!r}: a remote name cannot start with '-'")
    names = _remote_names(top)
    if name not in names:
        configured = f"; configured: {', '.join(names)}" if names else ""
        raise GitOpsError(f"no remote named {name!r}{configured}")


def push(repo: str, cwd: str, remote: str = "") -> dict:
    """Push the current branch to ``remote`` (default: the configured push remote)."""
    top = resolve_repo(repo, cwd)
    with _repo_lock(top):
        return _push(top, remote)


def _push_submodules(top: str, remote: str = "") -> list[dict]:
    """Push every submodule whose commit the parent's gitlink names.

    A parent push alone leaves a gitlink pointing at a commit no remote has: whoever clones
    the parent gets a broken submodule. The pane already pushed submodules first; the tool
    did not, so the same commit shipped from an agent was unfetchable. Only a module that is
    on a branch, has a remote and is ahead (or has no upstream yet) is pushed — a detached
    module is reported and left alone, and a module with no remote is skipped by name. A
    module with nothing to send answers from the status read alone: its ``git remote`` probe
    used to run first, so a tree of forty published submodules paid forty process launches
    on every push for an answer nobody needs.
    An explicit ``remote`` is honoured only in a module that configures that same name; a
    module with its own remote names keeps its own default (the parent's name means nothing
    to it, and the gitlink commit must land where the module's clones fetch from).
    Runs under the parent's lock: nesting a per-submodule lock would let two pushes take a
    parent/child pair in opposite orders.
    """
    if not os.path.isfile(os.path.join(top, ".gitmodules")):
        return []
    out: list[dict] = []
    for path in _submodule_paths(top):
        sub = os.path.join(top, path)
        if not os.path.isdir(sub) or not os.path.exists(os.path.join(sub, ".git")):
            out.append({"path": path, "skipped": "not checked out"})
            continue
        try:
            state = _light_state(sub)  # one read: branch, upstream, ahead, dirty
        except GitOpsError as err:  # a corrupt gitdir must name the module, not just fail
            out.append({"path": path, "error": f"cannot read the submodule: {err}"})
            continue
        entry: dict[str, Any] = {"path": path, "branch": state["branch"]}
        if state["branch"] == "DETACHED":
            out.append({**entry, "skipped": "detached HEAD"})
            continue
        if state["upstream"] and state["ahead"] == 0:
            out.append(entry)  # already published: nothing to send, and no remote probe needed
            continue
        names = [r for r in _run(["remote"], cwd=sub, timeout=20).stdout.split() if r]
        if not names:
            out.append({**entry, "skipped": "no remote"})
            continue
        try:
            # The same `git remote` answer decides both the skip and the explicit-name match.
            use = remote if (remote and remote in names) else ""
            # Hold the submodule's own lock: a concurrent commit in that work tree would
            # otherwise race this push on index.lock. Parent is already locked; children
            # never take the parent lock, so the order cannot deadlock.
            with _repo_lock(toplevel(sub)):
                pushed = _push(sub, use)
        except GitOpsError as err:
            out.append({**entry, "error": str(err)})
            continue
        entry.update({key: pushed[key] for key in ("sha", "short", "verified")})
        out.append(entry)
    return out


def _upstream_target(top: str, branch: str, upstream: str) -> tuple[str, str]:
    """(remote, destination branch) the branch's upstream config names.

    ``branch.<name>.merge`` is the ref an upstream push must update: a local branch whose
    name differs from its upstream (local ``master`` tracking ``origin/main``) pushed to
    ``<remote> <branch>`` would CREATE ``origin/master`` and leave the upstream behind.
    Falls back to the local name for a config git itself would refuse.
    """
    if not upstream:
        return "", branch
    seen = _config_entries(top)
    remote = seen.get(f"branch.{branch}.remote", "") or _remote_from_upstream(top, upstream)
    merge = seen.get(f"branch.{branch}.merge", "")
    if merge.startswith("refs/heads/"):
        merge = merge[len("refs/heads/"):]
    return remote, merge or branch


def _push(top: str, remote: str = "") -> dict:
    _refuse_in_flight(top, "push")
    explicit = remote.strip() if isinstance(remote, str) else ""
    if explicit:
        # A name the caller typed is validated BEFORE any submodule push: a typo must refuse
        # with nothing written, and an unchecked string must never reach git's argv.
        _check_remote(top, explicit)
    state = _light_state(top)
    if state["branch"] == "DETACHED":
        raise GitOpsError("detached HEAD: check out a branch before pushing")
    branch = state["branch"]
    remote = explicit or _remote_for(top, branch)
    upstream_remote, upstream_branch = _upstream_target(top, branch, state["upstream"])
    # Pushing to the upstream's remote updates the upstream's own branch; any OTHER remote
    # (pushDefault, or an explicit one) gets a same-named branch and leaves upstream alone.
    dest = upstream_branch if upstream_remote == remote else branch
    # The submodules go first: a gitlink may only be published once its commit exists on the
    # submodule's own remote. A module that failed stops the parent push — the pointer would
    # be fetchable by nobody — and its error rides in the refusal.
    submodules = _push_submodules(top, explicit)
    broken = [s for s in submodules if s.get("error")]
    if broken:
        raise GitOpsError("submodule push failed, parent not pushed: " + "; ".join(
            f"{s['path']}: {s['error']}" for s in broken))
    if not state["upstream"]:
        # `--` ends option parsing: a branch named `-f` is a refspec here, never --force.
        _ok(top, "push", "-u", "--", remote, branch, timeout=GIT_TIMEOUT["push"])
    else:
        # The destination is named explicitly, so git's own implicit default (pushRemote /
        # pushDefault) can never send the commit where the caller did not ask for. When the
        # destination differs from the local name it goes as `local:remote`.
        refspec = branch if dest == branch else f"{branch}:{dest}"
        proc = _run(["push", "--", remote, refspec], cwd=top, timeout=GIT_TIMEOUT["push"])
        if proc.returncode != 0:
            raise GitOpsError(_failure(proc, "git push failed"))
    after = _porcelain(top, untracked=False)  # only oid/branch/upstream/ahead are read here
    head = after["oid"] or _ok(top, "rev-parse", "HEAD").strip()
    # Prove the commit on the ref that was ACTUALLY pushed (the destination branch, which may
    # differ from the local name). An URL-shaped remote has no refs/remotes entry; @{u} is a
    # fallback only when that destination IS the upstream — with pushRemote/pushDefault
    # contradicting the upstream it points at another remote and proved nothing.
    pushed = ""
    if not _looks_like_remote_url(remote):
        pushed = _run(["rev-parse", "--verify", "--quiet", f"refs/remotes/{remote}/{dest}"],
                      cwd=top).stdout.strip()
    if not pushed and state["upstream"] and upstream_remote == remote and dest == upstream_branch:
        pushed = _run(["rev-parse", "@{u}"], cwd=top).stdout.strip()
    if not pushed:
        # A URL-valued pushRemote never updates refs/remotes/<name>/…; ask the remote itself.
        listed = _run(["ls-remote", "--heads", "--", remote, dest],
                      cwd=top, timeout=GIT_TIMEOUT["push"])
        if listed.returncode == 0:
            for line in listed.stdout.splitlines():
                sha, _, ref = line.partition("\t")
                if sha.strip() and (not ref.strip()
                                    or ref.strip() in (f"refs/heads/{dest}", dest)):
                    pushed = sha.strip()
                    break
    verified = bool(head) and head == pushed
    # How many local commits are NOT on the pushed destination: measured against that ref,
    # not against @{u}, which is another branch when the destination is not the upstream.
    ahead_after = after["ahead"]
    if pushed:
        ahead_after = 0 if pushed == head else int(_run(
            ["rev-list", "--count", f"{pushed}..HEAD"], cwd=top).stdout.strip() or 0)
    result = {"path": top, "branch": after["branch"] or branch,
              "upstream": after["upstream"] or state["upstream"], "remote": remote,
              "sha": head, "short": head[:8], "verified": verified,
              "ahead_after": ahead_after}
    if submodules:  # pushed before this branch; reported so a caller sees what shipped
        result["submodules"] = submodules
    return result


# ── pull ─────────────────────────────────────────────────────────────────

def _submodule_branches(top: str) -> dict[str, str]:
    """Submodule path -> checked-out branch, or 'DETACHED'. One git call for the whole tree."""
    proc = _run(["submodule", "foreach", "--quiet",
                 'printf "%s|%s\\n" "$displaypath" "$(git symbolic-ref -q --short HEAD || echo DETACHED)"'],
                cwd=top, timeout=GIT_TIMEOUT["pull"])
    branches: dict[str, str] = {}
    # split("\n") only: a submodule path may hold U+2028/U+0085/U+2029, which splitlines()
    # would tear into two records and truncate the path.
    for line in proc.stdout.split("\n"):
        path, _, branch = line.partition("|")
        if path.strip():
            branches[path.strip().replace("\\", "/")] = branch.strip() or "DETACHED"
    return branches


def _submodule_paths(top: str) -> list[str]:
    """Every submodule path in .gitmodules (-z: git must not quote a path holding spaces)."""
    gitmodules = os.path.join(top, ".gitmodules")
    if not os.path.isfile(gitmodules):
        return []  # no file, no submodules: never spawn `git config` for it
    proc = _run(["config", "-z", "--file", gitmodules,
                 "--get-regexp", r"^submodule\..*\.path$"], cwd=top,
                timeout=GIT_TIMEOUT["pull"])
    paths: list[str] = []
    for entry in proc.stdout.split("\0"):
        _, _, path = entry.strip().partition("\n")
        if path:
            paths.append(path.strip().replace("\\", "/"))
    return paths


def _sync_submodules(top: str) -> Optional[dict]:
    """Sync submodule URLs, then check out only where there is no branch to lose.

    ``git submodule update`` resets a submodule to the parent's recorded gitlink, which
    detaches a submodule sitting on a branch and hides that branch's commits. So it runs
    only for submodules that are not cloned yet and for detached ones; a submodule on a
    branch is left alone and reported (``on_branch`` / ``needs_attention``).
    """
    if not os.path.isfile(os.path.join(top, ".gitmodules")):
        return None
    _run(["submodule", "sync", "--recursive"], cwd=top, timeout=GIT_TIMEOUT["pull"])
    branches = _submodule_branches(top)
    targets = [p for p in _submodule_paths(top)
               if branches.get(p) == "DETACHED"
               or not os.path.exists(os.path.join(top, p, ".git"))]
    if targets:
        sub = _run(["submodule", "update", "--init", "--recursive", "--", *targets],
                   cwd=top, timeout=GIT_TIMEOUT["pull"])
        if sub.returncode != 0:
            raise GitOpsError("pull landed but submodule update failed: "
                              + _failure(sub, "git submodule update failed"))
    # split("\n") only (like _branch_list): a submodule path holding U+2028/U+0085/U+2029 must
    # stay one record, and only the trailing blank line is dropped (no whitespace strip, which
    # would eat the first line's leading status marker).
    after = [ln for ln in _ok(top, "submodule", "status", "--recursive").split("\n") if ln.strip()]
    return {"count": len(after),
            # '+' = the submodule is ahead/behind its gitlink: expected on a kept branch.
            "needs_attention": [ln for ln in after if ln[:1] in ("-", "U", "+")],
            "on_branch": sorted(p for p, b in branches.items() if b != "DETACHED")}


# A tag force-moved on the remote makes `git fetch --tags` exit 1 ("would clobber existing
# tag") AFTER the branch refs are updated: treating that as a failed pull stranded every repo
# with a retagged release, on every later attempt, with git's output as the only reason.
TAG_CONFLICT_RE = re.compile(r"\[rejected\]|would clobber", re.I)


def _fetch(top: str, remote: Optional[str]) -> str:
    """Fetch refs; return a warning when only the tags could not be updated.

    ``--tags`` is what keeps local tags current, so it stays in the one call a healthy repo
    makes. A refusal it causes is retried without it — the branch refs are already fetched by
    then, and a stale tag must not fail the pull. That retry runs only on the tag signature:
    a dead network must not cost two timeouts. A remote name containing a slash defeats the
    first-segment guess, so any remaining failure still falls back to ``--all``.
    """
    # `--` ends option parsing: a remote name is a repository argument, never an option.
    scope = ["--", remote] if remote else ["--all"]
    proc = _run(["fetch", "--prune", "--tags", *scope], cwd=top, timeout=GIT_TIMEOUT["pull"])
    if proc.returncode == 0:
        return ""
    failure = proc
    text = (proc.stderr or proc.stdout or "").strip()
    if TAG_CONFLICT_RE.search(text):
        retry = _run(["fetch", "--prune", *scope], cwd=top, timeout=GIT_TIMEOUT["pull"])
        if retry.returncode == 0:
            line = next((_redact(ln.strip())[0] for ln in text.splitlines()
                         if TAG_CONFLICT_RE.search(ln)),
                        "git fetch --tags failed")
            return f"tags were not updated: {line}"
        failure = retry
    if remote and remote not in _remote_names(top) and not _looks_like_remote_url(remote):
        # Widening is only for a bad remote guess. A configured remote that failed (auth,
        # network, a sibling remote that is down) must not be retried as fetch --all: that
        # doubles the wait, and one dead remote then sinks a pull whose real remote landed.
        wide = _run(["fetch", "--prune", "--all"], cwd=top, timeout=GIT_TIMEOUT["pull"])
        if wide.returncode == 0:
            return ""
        failure = wide
    raise GitOpsError(_failure(failure, "git fetch failed"))


def pull(repo: str, cwd: str, mode: str = "ff", submodules: bool = True,
         remote: str = "") -> dict:
    """Fetch a remote (default: the upstream's) and fast-forward or rebase onto it."""
    top = resolve_repo(repo, cwd)
    if mode not in ("ff", "rebase"):
        raise GitOpsError("mode must be 'ff' or 'rebase'")
    with _repo_lock(top):
        return _pull(top, mode, submodules, remote)


def _remote_counts(top: str, remote: str, branch: str) -> tuple[int, int]:
    """Ahead/behind of HEAD against ``<remote>/<branch>`` when that is not the upstream."""
    base = f"{remote}/{branch}"
    ref = f"refs/remotes/{base}"
    proc = _run(["rev-list", "--left-right", "--count", f"HEAD...{ref}"],
                cwd=top, timeout=GIT_TIMEOUT["status"])
    parts = proc.stdout.split()
    if proc.returncode != 0 or len(parts) != 2:
        # Only a missing ref means "no such branch on the remote"; another rev-list failure
        # (corrupt object, unborn HEAD) is reported as itself instead of as a bad guess.
        exists = _run(["rev-parse", "--verify", "--quiet", ref], cwd=top,
                      timeout=GIT_TIMEOUT["status"]).returncode == 0
        if not exists:
            raise GitOpsError(f"remote branch {base} does not exist on the remote; "
                              f"push it first: git push -u {remote} {branch}")
        raise GitOpsError(_failure(proc, f"git rev-list failed against {base}"))
    return int(parts[0]), int(parts[1])


def _pull(top: str, mode: str, submodules: bool, remote: str = "") -> dict:
    # Checked before the detached test: a rebase leaves HEAD detached, and "detached HEAD"
    # is the wrong reason to give for a repo whose real problem is the rebase.
    _refuse_in_flight(top, "pull")
    remote = remote.strip() if isinstance(remote, str) else ""
    if remote:
        _check_remote(top, remote)
    state = _light_state(top)
    if state["branch"] == "DETACHED":
        raise GitOpsError("detached HEAD: refuse to pull")
    if not remote and not state["upstream"]:
        raise GitOpsError("no upstream for this branch; set one with 'git branch -u <remote>/<branch>'")
    branch = state["branch"]
    upstream_remote, merge_branch = _upstream_target(top, branch, state["upstream"])
    # Same rule as _push: only the upstream's own remote names the merge branch; any
    # OTHER remote gets a same-named branch (master tracking origin/main pulled from
    # backup is backup/master, not backup/main). Without an explicit remote base is @{u}.
    pull_branch = (merge_branch or branch) if (remote and upstream_remote == remote) else branch
    base = f"{remote}/{pull_branch}" if remote else "@{u}"
    fetch_remote = remote or _remote_from_upstream(top, state["upstream"], branch)
    warning = _fetch(top, fetch_remote)
    counts = _porcelain(top, untracked=False)  # ahead/behind/oid only: skip the untracked walk
    # An explicit remote that is not this branch's upstream: every ahead/behind quoted below
    # — up-to-date and after a merge/rebase alike — counts against the ref the fetch just
    # moved, and the upstream config stays untouched.
    explicit_base = bool(remote) and counts["upstream"] != base
    if explicit_base:
        ahead, behind = _remote_counts(top, remote, pull_branch)
    else:
        if counts["behind"] is None:
            # A fresh fetch left no branch.ab: @{u} is gone, i.e. the remote branch was deleted.
            # Reporting "already up to date" here hid a broken upstream.
            raise GitOpsError(
                f"upstream {state['upstream']} no longer exists on the remote; "
                f"set a new one with 'git branch -u <remote>/<branch>'")
        ahead, behind = counts["ahead"] or 0, counts["behind"]
    old = (counts["oid"] or _ok(top, "rev-parse", "HEAD").strip())[:7]
    if behind == 0:
        result = {"path": top, "branch": branch, "pulled": 0, "old": old, "new": old,
                  "ahead": ahead, "behind": 0, "remote": fetch_remote,
                  "submodules": _sync_submodules(top) if submodules else None,
                  "note": "already up to date"}
        if warning:
            result["warning"] = warning
        return result
    if ahead and behind and mode != "rebase":
        # Only an explicit rebase replays local commits; the default never rewrites history.
        raise GitOpsError(f"diverged: ahead {ahead}, behind {behind} — pass mode='rebase' to "
                          "replay the local commits, or resolve by hand")
    # The fetch above already moved the ref, so merge/rebase it directly: a second `git pull`
    # would repeat the network round trip and widen the race window for nothing.
    # No local commits: a plain fast-forward, even when the caller asked for rebase.
    command = ["rebase", base] if mode == "rebase" and ahead else ["merge", "--ff-only", base]
    proc = _run(command, cwd=top, timeout=GIT_TIMEOUT["pull"])
    if proc.returncode != 0:
        advice = (" — resolve by hand (git rebase --continue / --abort)"
                  if command[0] == "rebase" else "")
        raise GitOpsError(_failure(proc, f"git {command[0]} failed after fetch") + advice)
    final = _porcelain(top, untracked=False)
    new = (final["oid"] or _ok(top, "rev-parse", "HEAD").strip())[:7]
    if explicit_base:
        # Same base as the counts reported above: pulling an explicit remote must not
        # answer ahead/behind against the branch's (untouched) upstream.
        ahead_after, behind_after = _remote_counts(top, remote, pull_branch)
    else:
        ahead_after, behind_after = final["ahead"] or 0, final["behind"] or 0
    result = {"path": top, "branch": branch, "pulled": behind, "old": old, "new": new,
              "ahead": ahead_after, "behind": behind_after,
              "remote": fetch_remote,
              "submodules": _sync_submodules(top) if submodules else None}
    if warning:
        result["warning"] = warning
    return result


def pull_many(roots: list[str], cwd: str, mode: str = "ff", submodules: bool = True,
              depth: int = 6) -> dict:
    """Pull every repo under the roots, parents before their submodules (``depth`` bounds it).

    Two waves (mains, then submodules — a parent pull may initialise or sync its module)
    with independent repos in a pool: one sequential pass over 48 repos could not fit a
    300s REST budget once each fetch took a few seconds, and every repo left after the
    deadline answered "ran out of budget". Each repo keeps its own lock; workers carry the
    caller's budget and a per-task trace collector, whose entries merge back in repo order.
    """
    # Reuse scan's disk-only mode so its depth bounds (including 0) apply here too.
    with _muted():
        listing = scan(roots, depth, probe=False, cwd=cwd)["repos"]
    subs = {r["path"] for r in listing if r["kind"] == "submodule"}
    waves = (sorted(r["path"] for r in listing if r["kind"] == "main"), sorted(subs))
    outer = getattr(_TRACE, "entries", None)  # the calling thread's collector, if traced()
    scope = getattr(_DEADLINE, "scope", None)
    results: list[dict[str, Any]] = []

    def one(path: str):
        local = [] if outer is not None else None
        if outer is not None:
            _TRACE.entries = local
        if isinstance(scope, dict):
            _DEADLINE.scope = scope
        entry: dict[str, Any] = {"kind": "submodule" if path in subs else "main"}
        try:
            entry.update(pull(path, cwd, mode, submodules))
        except GitOpsError as exc:
            entry.update({"path": path, "error": str(exc)})
        finally:
            if outer is not None:
                _TRACE.entries = None
            if isinstance(scope, dict):
                _DEADLINE.scope = None
        return entry, local

    for wave in waves:
        if not wave:
            continue
        with ThreadPoolExecutor(max_workers=min(PULL_WORKERS, len(wave))) as pool:
            pairs = list(pool.map(one, wave))  # preserves wave order
        for entry, local in pairs:
            results.append(entry)
            if outer is not None and local:
                for item in local:
                    _append_entry(outer, item)
    failed = [r for r in results if "error" in r]
    state = "failed" if failed and len(failed) == len(results) else "partial" if failed else "ok"
    return {"status": state, "scanned": len(results), "results": results}


def envelope(fn, *args, **kwargs) -> str:
    try:
        return json.dumps({"ok": True, "data": fn(*args, **kwargs)}, ensure_ascii=False)
    except GitOpsError as exc:
        return json.dumps({"ok": False, "error": _redact(str(exc))[0]}, ensure_ascii=False)
    except Exception as exc:  # noqa: BLE001 - tool handlers must never raise
        return json.dumps({"ok": False, "error": _redact(f"{type(exc).__name__}: {exc}")[0]},
                          ensure_ascii=False)
