"""GUI launch bridge for the git-ops dashboard: TortoiseGit dialogs and the editor.

The desktop half of the plugin can only hand the OS a URL (``ctx.os.openExternal`` admits
web schemes), so opening a GUI has to happen in the plugin-host process. This module owns
exactly that: find the executable, spawn it detached, raise its window. Path policy
(resolve, escape guard, existence, trackedness) stays in ``plugin_api`` so these helpers
never decide what may be opened.

Failures raise ``RuntimeError``; the route layer turns that into the ``{"ok": false,
"error": ...}`` envelope the pane falls back from.
"""

from __future__ import annotations

import os
import shutil
import subprocess
import threading

# Windows-only: DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP — the child owns its window and
# outlives the request. On posix these names do not exist and the flags degrade to 0.
DETACHED = (getattr(subprocess, "DETACHED_PROCESS", 0)
            | getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0))
NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)
DEVNULL = getattr(subprocess, "DEVNULL", None)

# How long the raise worker waits for the window a launch is going to show. The wait runs
# on a daemon thread (``_start_raise``), so it never holds the HTTP answer open: VS Code's
# cold start measured ~1.4s to its first window, a slower machine or a big solution takes
# longer, and Visual Studio's caller asks for 30s explicitly.
RAISE_TIMEOUT = 10.0
# TortoiseGitProc's /command:diff window belongs to TortoiseGitMerge.exe — a new child pid
# while TortoiseGitProc itself has already exited — so the family is what identifies it.
TGIT_EXE_NAMES = ("tortoisegitproc.exe", "tortoisegitmerge.exe", "tortoisegitudiff.exe")
# How long a launch whose executable already had a window on screen gets to show one of its
# own before the raise settles for the window that was already there: VS Code's second
# Code.exe stays alive as an IPC client (measured alive >1s) without ever drawing a window.
REUSE_SETTLE = 0.8


def tgit_exe() -> str:
    """TortoiseGitProc.exe from PATH, else its default install locations."""
    found = shutil.which("TortoiseGitProc.exe")
    if found:
        return found
    for root in (os.environ.get("ProgramFiles", r"C:\Program Files"),
                 os.environ.get("ProgramFiles(x86)", r"C:\Program Files (x86)")):
        if not root:
            continue
        candidate = os.path.join(root, "TortoiseGit", "bin", "TortoiseGitProc.exe")
        if os.path.isfile(candidate):
            return candidate
    raise RuntimeError("TortoiseGit not installed (TortoiseGitProc.exe not found)")


def raise_window_to_front(pid: int, timeout: float = RAISE_TIMEOUT, names=(),
                           preexisting=frozenset()) -> None:
    """Best effort: the GUI is already open, so a failed raise must not fail its door.

    pywin32 may be absent or Windows may refuse the foreground change, and the caller has
    already spawned a working window by then — reporting an error there would have the UI
    fall through to the in-pane diff on top of a GUI that opened fine. Synchronous here;
    the spawn doors run it on a worker thread via ``_start_raise`` so a cold start's wait
    never holds the HTTP answer open.
    """
    try:
        _raise_window_impl(pid, timeout, names, preexisting)
    except Exception:  # noqa: BLE001 - cosmetic, see above
        pass


def _start_raise(pid: int, timeout: float = RAISE_TIMEOUT, names=(),
                 preexisting=frozenset()) -> None:
    """Schedule the bounded window raise for a process just spawned (Windows only).

    Returns at once: the spawned GUI builds its window on its own clock and the request
    that opened it must not wait for that. ``preexisting`` is the set of visible windows
    that existed before the spawn (see ``_preexisting_windows``). A missing pid (a stub or
    a dead handle) and non-Windows hosts schedule nothing.
    """
    if not pid or os.name != "nt":
        return
    thread = threading.Thread(target=raise_window_to_front,
                              args=(int(pid), timeout, tuple(names), frozenset(preexisting)),
                              name=f"git-ops-raise-{pid}", daemon=True)
    thread.start()


def _preexisting_windows() -> frozenset:
    """Visible top-level window handles present before a launch.

    Passed to the raise so a window that was already on screen (a reused instance) can be
    told from one the launch created itself. A read, and empty where Win32 is unavailable.
    """
    if os.name != "nt":
        return frozenset()
    try:
        return frozenset(hwnd for hwnd, _pid in _visible_window_pids())
    except Exception:  # noqa: BLE001 - no baseline means no reuse fallback, still safe
        return frozenset()


def _process_table() -> dict:
    """``pid → (parent pid, lowercase image name)`` for every running process.

    One Toolhelp snapshot answers both questions the raise needs — "who descends from the
    launch" and "which executable owns that window". A parent's pid stays in its child's
    parent field after the parent exits, so a launcher that returns at once
    (TortoiseGitProc) still finds the child that drew the window (TortoiseGitMerge).
    """
    import ctypes

    class PROCESSENTRY32W(ctypes.Structure):
        _fields_ = [
            ("dwSize", ctypes.c_ulong),
            ("cntUsage", ctypes.c_ulong),
            ("th32ProcessID", ctypes.c_ulong),
            ("th32DefaultHeapID", ctypes.c_size_t),
            ("th32ModuleID", ctypes.c_ulong),
            ("cntThreads", ctypes.c_ulong),
            ("th32ParentProcessID", ctypes.c_ulong),
            ("pcPriClassBase", ctypes.c_long),
            ("dwFlags", ctypes.c_ulong),
            ("szExeFile", ctypes.c_wchar * 260),
        ]

    kernel = ctypes.windll.kernel32
    kernel.CreateToolhelp32Snapshot.restype = ctypes.c_void_p
    kernel.CreateToolhelp32Snapshot.argtypes = [ctypes.c_ulong, ctypes.c_ulong]
    kernel.Process32FirstW.argtypes = [ctypes.c_void_p, ctypes.POINTER(PROCESSENTRY32W)]
    kernel.Process32NextW.argtypes = [ctypes.c_void_p, ctypes.POINTER(PROCESSENTRY32W)]
    kernel.CloseHandle.argtypes = [ctypes.c_void_p]
    TH32CS_SNAPPROCESS = 0x2
    table = {}
    snap = kernel.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)
    if not snap or snap == ctypes.c_void_p(-1).value:
        return table
    try:
        entry = PROCESSENTRY32W()
        entry.dwSize = ctypes.sizeof(PROCESSENTRY32W)
        more = kernel.Process32FirstW(snap, ctypes.byref(entry))
        while more:
            table[int(entry.th32ProcessID)] = (
                int(entry.th32ParentProcessID), entry.szExeFile.lower())
            more = kernel.Process32NextW(snap, ctypes.byref(entry))
    finally:
        kernel.CloseHandle(snap)
    return table


def _visible_window_pids() -> list:
    """``(hwnd, pid)`` of every visible top-level window, in z-order (topmost first)."""
    import win32gui
    import win32process

    pairs = []

    def _each(hwnd, _data):
        if win32gui.IsWindowVisible(hwnd):
            pairs.append((hwnd, win32process.GetWindowThreadProcessId(hwnd)[1]))
        return True

    win32gui.EnumWindows(_each, None)
    return pairs


def _target_window(pid: int, names, table: dict, windows: list,
                   preexisting=frozenset(), reuse_ready: bool = True):
    """Pick the window a launch owns from ``(hwnd, pid)`` pairs (z-order first wins).

    Owned wins: a window of the spawned pid or of any process it started — a child's
    parent field outlives its parent, so this still matches after a launcher exits
    (TortoiseGitProc → TortoiseGitMerge). An app that was already running (VS Code, Visual
    Studio) hands the file over by IPC, so the new process either exits at once or stays
    alive as an IPC client while the window remains on the old process: such a window is
    identified by executable name ``names`` and was already visible before the spawn
    (``preexisting``), and is only accepted once ``reuse_ready`` says no own window is
    coming. A same-executable window created after the spawn counts at once.
    """
    children = {}
    for child, (parent, _exe) in table.items():
        children.setdefault(parent, []).append(child)
    descendants, queue = set(), list(children.get(pid, ()))
    while queue:
        child = queue.pop()
        if child not in descendants:
            descendants.add(child)
            queue.extend(children.get(child, ()))
    owned, family = [], []
    for hwnd, wpid in windows:
        if wpid == pid or wpid in descendants:
            owned.append(hwnd)
            continue
        entry = table.get(wpid)
        if entry and entry[1] in names and (hwnd not in preexisting or reuse_ready):
            family.append(hwnd)
    return (owned or family or [None])[0]


def _raise_window_impl(pid: int, timeout: float = RAISE_TIMEOUT, names=(),
                       preexisting=frozenset()) -> None:
    """Bring the window a just-spawned launch shows over Hermes once it appears.

    A DETACHED child builds its window in the background, so Hermes keeps the foreground
    and the app opens behind it. Looking up windows of the spawned pid alone is wrong in
    three measured ways: the window may belong to a descendant (TortoiseGitProc →
    TortoiseGitMerge), the spawned process may have exited before its window appears, and
    an already running app's window stays on the old process while the new one exits or
    lingers as an IPC client. ``_target_window`` applies those rules; once a window is
    found it is restored if minimized and forced forward until it really is the
    foreground window.
    """
    import time

    pid = int(pid)
    wanted = tuple(str(name).lower() for name in names if name)
    start = time.time()
    deadline = start + max(0.0, timeout)
    settle = min(REUSE_SETTLE, max(0.0, timeout))
    window = None
    while time.time() < deadline:
        table = _process_table()
        reuse_ready = pid not in table or time.time() - start >= settle
        window = _target_window(pid, wanted, table, _visible_window_pids(), preexisting,
                                reuse_ready)
        if window:
            break
        time.sleep(0.05)
    if not window:
        return
    _activate_window(window)


def _activate_window(window, grace: float = 1.5) -> None:
    """Make ``window`` the foreground window, restoring it first when it is minimized.

    SetForegroundWindow does not touch a minimized window, and the foreground lock can
    refuse it outright; a fresh window's own startup can also re-steal the foreground a
    moment after the first attempt. So restore, try the activation again for a short
    grace period, and stop as soon as the window really is in front.
    """
    import time
    import win32con
    import win32gui

    deadline = time.time() + grace
    while True:
        if win32gui.IsIconic(window):
            win32gui.ShowWindow(window, win32con.SW_RESTORE)
        if win32gui.GetForegroundWindow() != window:
            try:
                _force_foreground(window)
            except Exception:  # noqa: BLE001 - keep trying the next method or round
                pass
        if win32gui.GetForegroundWindow() == window or time.time() >= deadline:
            return
        time.sleep(0.1)


def _force_foreground(window) -> None:
    """One activation attempt: attached input + BringWindowToTop + SetForegroundWindow,
    then the undocumented SwitchToThisWindow when the foreground lock still refuses, and a
    topmost round-trip as the last resort so the window is at least above every normal
    window even when the system refuses to call it the foreground one."""
    import ctypes
    import win32api
    import win32con
    import win32gui
    import win32process

    user32 = ctypes.windll.user32
    cur = win32api.GetCurrentThreadId()
    fg = win32gui.GetForegroundWindow()
    fg_thread = win32process.GetWindowThreadProcessId(fg)[0] if fg else 0
    attached = False
    if fg_thread and fg_thread != cur:
        # AttachThreadInput is a User32 call pywin32 does not expose; route via ctypes.
        user32.AttachThreadInput.argtypes = [ctypes.c_uint, ctypes.c_uint, ctypes.c_bool]
        user32.AttachThreadInput.restype = ctypes.c_bool
        attached = bool(user32.AttachThreadInput(cur, fg_thread, True))
    try:
        win32gui.BringWindowToTop(window)
        win32gui.SetForegroundWindow(window)
        if win32gui.GetForegroundWindow() != window:
            user32.SwitchToThisWindow(window, True)
        if win32gui.GetForegroundWindow() != window:
            win32gui.SetWindowPos(window, win32con.HWND_TOPMOST, 0, 0, 0, 0,
                                  win32con.SWP_NOMOVE | win32con.SWP_NOSIZE
                                  | win32con.SWP_SHOWWINDOW)
            win32gui.SetWindowPos(window, win32con.HWND_NOTOPMOST, 0, 0, 0, 0,
                                  win32con.SWP_NOMOVE | win32con.SWP_NOSIZE)
    finally:
        if attached:
            user32.AttachThreadInput(cur, fg_thread, False)


def spawn_tgit(exe: str, command: str, target: str) -> None:
    """Fire and forget: TortoiseGitProc owns its window and returns at once.

    ``command`` is the ``/command:`` name (log, commit, repostatus, diff…) the caller
    has already validated; ``target`` is the absolute path TortoiseGit acts on.
    ``/closeonend:0`` keeps the dialog open even when it finishes without error. The raise
    is scheduled on its own thread, so a dialog that takes seconds to draw never delays
    the HTTP answer.
    """
    existing = _preexisting_windows()
    proc = subprocess.Popen([exe, f"/command:{command}", f"/path:{target}", "/closeonend:0"],
                            close_fds=True, creationflags=DETACHED)
    _start_raise(getattr(proc, "pid", None), RAISE_TIMEOUT, TGIT_EXE_NAMES, existing)


_UNINSTALL = r"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall"
_UNINSTALL_WOW = r"SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall"


def winc_install_dirs():
    """Directories Winc's uninstall registration points at (Windows only)."""
    import winreg
    for hive, sub in ((winreg.HKEY_CURRENT_USER, _UNINSTALL),
                      (winreg.HKEY_LOCAL_MACHINE, _UNINSTALL),
                      (winreg.HKEY_LOCAL_MACHINE, _UNINSTALL_WOW)):
        try:
            with winreg.OpenKey(hive, sub) as root:
                index = 0
                while True:
                    try:
                        name = winreg.EnumKey(root, index)
                    except OSError:
                        break
                    index += 1
                    if "winc" not in name.lower():
                        continue
                    try:
                        with winreg.OpenKey(hive, f"{sub}\\{name}") as entry:
                            for field in ("UninstallString", "DisplayIcon"):
                                try:
                                    value = winreg.QueryValueEx(entry, field)[0]
                                except OSError:
                                    continue
                                # A REG_MULTI_SZ/REG_BINARY value is no path at all, and a bare
                                # command (MsiExec.exe /X{...}) has no directory: neither may
                                # fall through to a cwd-relative probe, and a TypeError here
                                # would take the VS Code fallback down with it.
                                if not isinstance(value, str):
                                    continue
                                path = os.path.expandvars(value.strip().strip('"'))
                                # Both fields name a file in practice, but a registration that
                                # points straight at the install directory loses a level to
                                # dirname and dead-ends, so take an existing dir as it is.
                                folder = path if os.path.isdir(path) else os.path.dirname(path)
                                if os.path.isabs(folder):
                                    yield folder
                    except OSError:
                        continue
        except OSError:
            continue


def winc_exe() -> str | None:
    """Winc's binary, or ``None`` so the caller opens VS Code instead.

    Winc writes no App Paths entry and may be installed on any drive (``D:\\Program
    Files\\winc`` here), so its uninstall registration is the only reliable anchor; PATH
    is not consulted, where a ``winc`` shell shim would be unusable to Popen.
    """
    if os.name != "nt":
        return None  # Winc ships for Windows only
    roots = list(winc_install_dirs()) + [
        os.path.join(os.environ.get("ProgramFiles") or r"C:\Program Files", "winc"),
        os.path.join(os.environ.get("ProgramFiles(x86)") or r"C:\Program Files (x86)", "winc"),
        os.path.join(os.environ.get("LOCALAPPDATA") or os.path.expanduser("~"), "Programs", "winc")]
    for root in roots:
        candidate = os.path.join(root, "winc.exe")
        if os.path.isfile(candidate):
            return candidate
    return None


def code_exe() -> str:
    """VS Code's binary on Windows, where a bare ``code`` must not be trusted.

    A VS Code fork (Qoder, Cursor) usually owns the ``code`` name, so PATH would launch
    the wrong editor: the Microsoft installer's per-user registration is authoritative,
    and its default install dirs are the fallback.
    """
    if os.name != "nt":
        found = shutil.which("code") or shutil.which("code-insiders")
        if found:
            return found
        raise RuntimeError("VS Code CLI (code) not found on PATH")
    import winreg
    try:
        with winreg.OpenKey(
                winreg.HKEY_CURRENT_USER,
                r"SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\Code.exe") as key:
            candidate = winreg.QueryValueEx(key, "")[0]
        # The installer writes REG_SZ, but a REG_EXPAND_SZ value comes back unexpanded,
        # and CreateProcess would receive a literal %VAR%: hand back the expanded path.
        provider = os.path.expandvars(candidate)
        if os.path.isfile(provider):
            return provider
    except OSError:
        pass
    for root in (os.path.join(os.environ.get("LOCALAPPDATA") or os.path.expanduser("~"), "Programs"),
                 os.environ.get("ProgramFiles") or r"C:\Program Files",
                 os.environ.get("ProgramFiles(x86)") or r"C:\Program Files (x86)"):
        candidate = os.path.join(root, "Microsoft VS Code", "Code.exe")
        if os.path.isfile(candidate):
            return candidate
    raise RuntimeError("VS Code not installed (Code.exe not found)")


def vswhere_exe() -> str | None:
    """The Visual Studio installer's own locator, wherever the installer put it.

    vswhere ships with every VS 2017+ installer and lives under the x86 Program Files even
    for an x64 or per-user install, so both roots are probed in that order.
    """
    for root in (os.environ.get("ProgramFiles(x86)") or r"C:\Program Files (x86)",
                 os.environ.get("ProgramFiles") or r"C:\Program Files"):
        candidate = os.path.join(root, "Microsoft Visual Studio", "Installer", "vswhere.exe")
        if os.path.isfile(candidate):
            return candidate
    return None


_DEVENV_CACHE: dict = {}


def devenv_exe() -> str | None:
    """Visual Studio's IDE binary, or ``None`` so the caller opens VS Code instead.

    Several versions may be installed and any drive may hold them (``C:\\Program
    Files`` 2022 and ``D:\\Program Files`` 2026 here), so no path is guessed: vswhere's
    ``-latest`` names the newest instance that has the core editor, and its
    ``installationPath`` is the only anchor needed. vswhere is a synchronous child process,
    so the answer is memoised per vswhere path (including "nothing installed"); an exception
    is not cached, since a transient failure can recover on the next call.
    """
    if os.name != "nt":
        return None  # Visual Studio ships for Windows only
    where = vswhere_exe()
    if where in _DEVENV_CACHE:
        return _DEVENV_CACHE[where]
    if not where:
        _DEVENV_CACHE[where] = None
        return None
    try:
        proc = subprocess.run([where, "-latest", "-products", "*", "-property",
                               "installationPath"],
                              capture_output=True, text=True, encoding="utf-8",
                              errors="replace", timeout=20, stdin=DEVNULL,
                              creationflags=NO_WINDOW)
    except (OSError, subprocess.SubprocessError):
        return None  # a blocked or corrupt vswhere is no Visual Studio either; not cached
    lines = (proc.stdout or "").strip().splitlines()
    if not lines:
        _DEVENV_CACHE[where] = None
        return None  # no instance answers: an empty install, not a path
    candidate = os.path.join(lines[0].strip(), "Common7", "IDE", "devenv.exe")
    found = candidate if os.path.isfile(candidate) else None
    _DEVENV_CACHE[where] = found
    return found


def spawn_editor(exe: str, args: list[str], cwd: str,
                 front_timeout: float = RAISE_TIMEOUT) -> None:
    """Fire and forget: the editor owns its window; the raise is scheduled on its own
    thread, so a cold start never holds the request that opened it.

    ``front_timeout`` is how long the raise worker waits for the window: a cold Visual
    Studio build takes far longer than the default, so its door passes 30s. An already
    running editor takes the file over IPC and exits its new process at once — the raise
    finds the existing window by the executable name (see ``_target_window``) or by the
    process it started (Winc's ``--launcher`` starts winc.exe as a child).
    """
    existing = _preexisting_windows()
    proc = subprocess.Popen([exe, *args], cwd=cwd, close_fds=True, creationflags=DETACHED)
    _start_raise(getattr(proc, "pid", None), front_timeout,
                 (os.path.basename(exe).lower(),), existing)
