"""Process-wide state for :mod:`gitops` — executed ONCE per process, never reloaded.

``gitops.py`` is loaded twice in one gateway: as part of the plugin package (the agent
tools) and again by ``dashboard/plugin_api.py``, which re-executes the file by path so the
pane stays live across edits. Two module objects would each own their own lock table, so a
pane commit and an agent commit could take two different locks for one work tree and
collide on ``index.lock`` — the exact failure the lock exists to prevent. Every mutable
table therefore lives here, and both copies bind the same objects out of ``sys.modules``.

A reload of ``gitops.py`` (hot reload, ``importlib.reload``) does not touch this module:
the objects below survive it by design.
"""

from __future__ import annotations

import threading

# One lock per work tree, so two mutating verbs never share an index. Guarded by
# LOCKS_GUARD only while a lock object is looked up, never while it is held.
REPO_LOCKS: dict[str, threading.Lock] = {}
LOCKS_GUARD = threading.Lock()

# Absolute path -> toplevel cache. Keyed by normcase so drive-letter case drift folds back
# to one spelling; a live .git check keeps a re-created repo from serving a stale answer.
# Bounded by gitops._TOPLEVEL_CACHE_MAX: a long-lived gateway asks about every repo it ever
# sees, one key each. Guarded: resolve_repo() probes through a thread pool and used to
# pop the eviction victim outside any lock (check-then-act → KeyError on a full table).
TOPLEVEL_CACHE: dict[str, str] = {}
TOPLEVEL_GUARD = threading.Lock()

# (roots, depth) -> (monotonic stamp, hits). Bounded by gitops.SCAN_CACHE_MAX: the key
# carries caller-supplied roots, so an unbounded table is a memory leak a REST caller
# can grow. Entries expire after SCAN_CACHE_TTL and are pruned on insert.
SCAN_CACHE: dict[tuple, tuple[float, list[str]]] = {}
SCAN_GUARD = threading.Lock()

# Tests and embedders point git at a sandboxed config without touching os.environ.
ENV_OVERRIDES: dict[str, str] = {}

# The desktop pane's command trace (gitops.traced). Thread-local, shared so a trace opened
# by one copy of gitops.py records the commands run by the other.
TRACE = threading.local()

# The REST door's deadline for one mutating call (gitops.budget), thread-local for the same
# reason: a call is one thread, and the budget must be visible to every `_run` inside it.
DEADLINE = threading.local()
