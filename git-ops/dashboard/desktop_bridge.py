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

# Windows-only: DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP — the child owns its window and
# outlives the request. On posix these names do not exist and the flags degrade to 0.
DETACHED = (getattr(subprocess, "DETACHED_PROCESS", 0)
            | getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0))
NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)
DEVNULL = getattr(subprocess, "DEVNULL", None)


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


def spawn_tgit(exe: str, command: str, target: str) -> None:
    """Fire and forget: TortoiseGitProc owns its window and returns at once.

    ``command`` is the ``/command:`` name (log, commit, repostatus, diff…) the caller
    has already validated; ``target`` is the absolute path TortoiseGit acts on.
    ``/closeonend:0`` keeps the dialog open even when it finishes without error.
    """
    proc = subprocess.Popen([exe, f"/command:{command}", f"/path:{target}", "/closeonend:0"],
                            close_fds=True, creationflags=DETACHED)
    # Ensure the freshly opened window surfaces above Hermes (Windows-only path).
    pid = getattr(proc, "pid", None)
    if pid:
        raise_window_to_front(pid)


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


def spawn_editor(exe: str, args: list[str], cwd: str, front: bool,
                 front_timeout: float = 2.0) -> None:
    """Fire and forget: the editor owns its window; the caller waits at most the bounded
    raise window below, and Winc's ``--launcher`` returns before any GUI exists.

    ``front_timeout`` is how long the raise polls: a cold Visual Studio start builds its
    first window many seconds later, so its door waits longer than VS Code's.
    """
    proc = subprocess.Popen([exe, *args], cwd=cwd, close_fds=True, creationflags=DETACHED)
    # A cold start builds its window behind Hermes; an already running editor is reused
    # and raises itself, so the poll below just finds no window and returns. Windows-only:
    # this helper imports pywin32, and the posix branch must still report the launch it
    # actually performed.
    pid = getattr(proc, "pid", None)
    if front and pid and os.name == "nt":
        raise_window_to_front(pid, front_timeout)
