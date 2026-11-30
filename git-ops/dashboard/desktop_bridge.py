"""GUI launch bridge for the git-ops dashboard: TortoiseGit's diff window and VS Code.

The desktop half of the plugin can only hand the OS a URL (``ctx.os.openExternal`` admits
web schemes), so opening a GUI has to happen in the plugin-host process. This module owns
exactly that: find the executable, spawn it detached, raise its window. Path policy
(resolve, escape guard, existence) stays in ``plugin_api`` so these helpers never decide
what may be opened.

Every function raises ``RuntimeError`` on failure; the route layer turns it into the
``{"ok": false, "error": ...}`` envelope the pane falls back from.
"""

from __future__ import annotations

import os
import shutil
import subprocess

# Windows-only: DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP — the child owns its window and
# outlives the request. On posix these names do not exist and the flags degrade to 0.
DETACHED = (getattr(subprocess, "DETACHED_PROCESS", 0)
            | getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0))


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


def raise_window_to_front(pid: int, timeout: float = 2.0) -> None:
    """Best effort: the GUI is already open, so a failed raise must not fail its door.

    pywin32 may be absent or SetForegroundWindow refused, and the caller has already
    spawned a working window by then — reporting an error there would have the UI fall
    through to the in-pane diff on top of a GUI that opened fine.
    """
    try:
        _raise_window_impl(pid, timeout)
    except Exception:  # noqa: BLE001 - cosmetic, see above
        pass


def _raise_window_impl(pid: int, timeout: float = 2.0) -> None:
    """Bring the spawned process's main window over Hermes once it appears.

    A DETACHED child builds its window in the background, so Hermes keeps the
    foreground and the diff opens behind it. While polling for the window we
    (a) attach to Hermes's foreground thread so SetForegroundWindow is allowed,
    (b) raise the window past every normal-height window via topmost-then-restore.
    """
    import ctypes
    import time

    import win32api
    import win32con
    import win32gui
    import win32process

    user32 = ctypes.windll.user32

    def _attach_input(src: int, dst: int, on: bool) -> bool:
        # AttachThreadInput is a User32 call pywin32 does not expose; route via ctypes.
        user32.AttachThreadInput.argtypes = [ctypes.c_uint, ctypes.c_uint, ctypes.c_bool]
        user32.AttachThreadInput.restype = ctypes.c_bool
        return bool(user32.AttachThreadInput(src, dst, on))

    pid = int(pid)
    window = None
    deadline = time.time() + timeout
    while time.time() < deadline:
        found = []

        def _windows(hwnd, _data):
            _t, wpid = win32process.GetWindowThreadProcessId(hwnd)
            if wpid == pid and win32gui.IsWindowVisible(hwnd):
                found.append(hwnd)
            return True

        win32gui.EnumWindows(_windows, None)
        if found:
            window = found[0]
            break
        time.sleep(0.05)
    if not window:
        return

    cur = win32api.GetCurrentThreadId()
    fg = win32gui.GetForegroundWindow()
    fg_thread = win32process.GetWindowThreadProcessId(fg)[0] if fg else 0
    attached = False
    if fg_thread and fg_thread != cur:
        attached = _attach_input(cur, fg_thread, True)
    try:
        win32gui.SetForegroundWindow(window)
        win32gui.SetWindowPos(window, win32con.HWND_TOPMOST, 0, 0, 0, 0,
                              win32con.SWP_NOMOVE | win32con.SWP_NOSIZE | win32con.SWP_SHOWWINDOW)
        win32gui.SetWindowPos(window, win32con.HWND_NOTOPMOST, 0, 0, 0, 0,
                              win32con.SWP_NOMOVE | win32con.SWP_NOSIZE)
    finally:
        if attached:
            _attach_input(cur, fg_thread, False)


def spawn_diff(exe: str, target: str) -> None:
    """Fire and forget: TortoiseGitProc owns its window and returns at once."""
    proc = subprocess.Popen([exe, "/command:diff", f"/path:{target}", "/closeonend:0"],
                            close_fds=True, creationflags=DETACHED)
    # Ensure the freshly opened window surfaces above Hermes (Windows-only path).
    pid = getattr(proc, "pid", None)
    if pid:
        raise_window_to_front(pid)


def spawn_file(exe: str, target: str, cwd: str) -> None:
    """``-g`` opens the file itself; the editor's own gutter shows what changed."""
    proc = subprocess.Popen([exe, "-g", target], cwd=cwd, close_fds=True,
                            creationflags=DETACHED)
    # A cold start builds its window behind Hermes; an already running VS Code is reused
    # and raises itself, so the poll below just finds no window and returns. Windows-only:
    # this helper imports pywin32, and the posix branch of code_exe must still report the
    # launch it actually performed.
    pid = getattr(proc, "pid", None)
    if pid and os.name == "nt":
        raise_window_to_front(pid)
